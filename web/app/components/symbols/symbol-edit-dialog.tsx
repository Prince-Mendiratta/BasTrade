// Add / edit a symbol (Batch 5; Wave 2 F6 adds index futures and the "Add symbol" flow).
//
// The core's upsert (POST /api/symbols) takes a FULL SymbolConfig, so the form pre-fills from the
// symbol's current config and submits the whole config. The core keeps the lane (paper / live) and
// the side switches of an existing symbol; a new symbol starts on paper.
//
// Equity: product, shares, SL% / target%, band%. CNC is off-limits while Short is on.
// Index future (F6): the index, the lots, the band reference (REQUIRED — no default: it depends on
// the trader's TradingView chart), exits in % or index points, the roll days, intraday (MIS) only —
// carry-forward is shown disabled. A live panel turns lots and exits into rupees (FuturesHints).
//
// The kind and the name are fixed once a symbol exists. Client-side checks mirror the core's
// validator so an obviously bad value is caught before the round-trip; the core's own error (if
// any) arrives via the `error` prop.

import { useEffect, useState } from "react";
import {
  Dialog,
  DialogContent,
  DialogDescription,
  DialogFooter,
  DialogHeader,
  DialogTitle,
} from "@/components/ui/dialog";
import { Alert, AlertDescription } from "@/components/ui/alert";
import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import {
  Field,
  FieldDescription,
  FieldError,
  FieldGroup,
  FieldLabel,
} from "@/components/ui/field";
import { Spinner } from "@/components/ui/spinner";
import { Badge } from "@/components/ui/badge";
import { ToggleGroup, ToggleGroupItem } from "@/components/ui/toggle-group";
import { FuturesHints } from "@/components/symbols/futures-hints";
import { BAND_REF_OPTIONS, UNDERLYINGS } from "@/lib/futures";
import { cn } from "@/lib/utils";
import type { BandRef, CoreSymbol } from "@/server/core-data";
import type { SymbolConfigInput } from "@/server/core-mutations";

interface FormState {
  symbol: string;
  kind: "EQ" | "FUT";
  product: "MIS" | "CNC";
  qty: string;
  slPct: string;
  targetPct: string;
  bandLowerPct: string;
  bandUpperPct: string;
  // futures
  underlying: string;
  lots: string;
  bandRef: BandRef | "";
  exitMode: "pct" | "points";
  slPoints: string;
  targetPoints: string;
  rollDays: string;
}

/** Why CNC is off-limits while Short is on (also the trader wording for the core's 400). */
export const CNC_NEEDS_SHORT_OFF = "Turn Short off first — shorts are intraday (MIS) only.";

const EMPTY: FormState = {
  symbol: "",
  kind: "EQ",
  product: "MIS",
  qty: "",
  slPct: "1",
  targetPct: "2",
  bandLowerPct: "1",
  bandUpperPct: "1",
  underlying: "",
  lots: "1",
  bandRef: "",
  exitMode: "pct",
  slPoints: "",
  targetPoints: "",
  rollDays: "0",
};

function toForm(s: CoreSymbol | null): FormState {
  if (!s) return EMPTY;
  return {
    symbol: s.symbol,
    kind: s.kind,
    product: s.product,
    qty: String(s.qty),
    slPct: String(s.slPct),
    targetPct: String(s.targetPct),
    bandLowerPct: String(s.bandLowerPct),
    bandUpperPct: String(s.bandUpperPct),
    underlying: s.underlying ?? "",
    lots: s.lots !== undefined ? String(s.lots) : "1",
    bandRef: s.bandRef ?? "",
    exitMode: s.exitMode,
    slPoints: s.slPoints !== undefined ? String(s.slPoints) : "",
    targetPoints: s.targetPoints !== undefined ? String(s.targetPoints) : "",
    rollDays: String(s.rollDaysBeforeExpiry ?? 0),
  };
}

type Errors = Partial<Record<keyof FormState, string>>;

const SPOT_UNDERLYINGS = new Set(["NIFTY", "BANKNIFTY"]);

export function validate(form: FormState, creating: boolean, existing: readonly string[] = []): Errors {
  const errors: Errors = {};
  if (creating) {
    const name = form.symbol.trim();
    const taken = existing.find((s) => s.toUpperCase() === name.toUpperCase());
    if (name.length === 0) errors.symbol = "Enter the symbol exactly as your TradingView alert sends it.";
    else if (name.length > 32 || /\s/.test(name)) errors.symbol = "One word, up to 32 characters (e.g. RELIANCE or NIFTY1!).";
    else if (taken) errors.symbol = `${taken} already exists. Use Edit.`;
  }
  for (const key of ["bandLowerPct", "bandUpperPct"] as const) {
    const v = Number(form[key]);
    if (form[key].trim() === "" || !Number.isFinite(v) || v < 0) errors[key] = "Enter a number of 0 or more.";
  }
  if (form.kind === "EQ") {
    const qty = Number(form.qty);
    if (!Number.isInteger(qty) || qty <= 0) errors.qty = "Quantity must be a positive whole number.";
    for (const key of ["slPct", "targetPct"] as const) {
      const v = Number(form[key]);
      if (form[key].trim() === "" || !Number.isFinite(v) || v < 0) errors[key] = "Enter a number of 0 or more.";
    }
    return errors;
  }
  // Index future.
  if (!/^[A-Z0-9&-]{1,32}$/.test(form.underlying)) errors.underlying = "Choose the index this future is on.";
  const lots = Number(form.lots);
  if (!Number.isInteger(lots) || lots < 1 || lots > 100) errors.lots = "Lots must be a whole number from 1 to 100.";
  if (form.bandRef === "") errors.bandRef = "Choose which price your TradingView chart shows. There is no default.";
  else if (form.bandRef === "spot" && form.underlying && !SPOT_UNDERLYINGS.has(form.underlying)) {
    errors.bandRef = "Spot works only for NIFTY and BANKNIFTY. Choose another option.";
  }
  if (form.exitMode === "pct") {
    for (const key of ["slPct", "targetPct"] as const) {
      const v = Number(form[key]);
      if (!Number.isFinite(v) || v <= 0) errors[key] = key === "slPct" ? "Enter the stop-loss % (more than 0)." : "Enter the target % (more than 0).";
    }
  } else {
    for (const key of ["slPoints", "targetPoints"] as const) {
      const v = Number(form[key]);
      if (form[key].trim() === "" || !Number.isFinite(v) || v <= 0) {
        errors[key] = key === "slPoints" ? "Enter the stop-loss in index points (more than 0)." : "Enter the target in index points (more than 0).";
      }
    }
  }
  const roll = Number(form.rollDays);
  if (!Number.isInteger(roll) || roll < 0 || roll > 20) errors.rollDays = "A whole number from 0 to 20.";
  return errors;
}

function toConfig(form: FormState, enabled: boolean): SymbolConfigInput {
  const base = {
    symbol: form.symbol.trim(),
    enabled,
    bandLowerPct: Number(form.bandLowerPct),
    bandUpperPct: Number(form.bandUpperPct),
  };
  if (form.kind === "EQ") {
    return { ...base, product: form.product, qty: Number(form.qty), slPct: Number(form.slPct), targetPct: Number(form.targetPct) };
  }
  // The core needs slPct / targetPct ≥ 0 on every symbol; in points mode they are not used.
  const pct = (v: string) => (Number.isFinite(Number(v)) && Number(v) >= 0 ? Number(v) : 0);
  return {
    ...base,
    product: "MIS",
    qty: 0,
    slPct: pct(form.slPct),
    targetPct: pct(form.targetPct),
    kind: "FUT",
    underlying: form.underlying,
    lots: Number(form.lots),
    bandRef: form.bandRef as BandRef,
    exitMode: form.exitMode,
    ...(form.exitMode === "points" ? { slPoints: Number(form.slPoints), targetPoints: Number(form.targetPoints) } : {}),
    rollDaysBeforeExpiry: Number(form.rollDays),
  };
}

function NumberField({
  id,
  label,
  value,
  error,
  help,
  step = "0.1",
  min = 0,
  inputMode = "decimal",
  onChange,
}: {
  id: string;
  label: string;
  value: string;
  error?: string;
  help?: string;
  step?: string | number;
  min?: number;
  inputMode?: "decimal" | "numeric";
  onChange: (v: string) => void;
}) {
  return (
    <Field data-invalid={error ? true : undefined}>
      <FieldLabel htmlFor={id}>{label}</FieldLabel>
      <Input
        id={id}
        type="number"
        inputMode={inputMode}
        step={step}
        min={min}
        value={value}
        aria-invalid={error ? true : undefined}
        aria-describedby={help ? `${id}-help` : undefined}
        onChange={(e) => onChange(e.target.value)}
      />
      {help ? <FieldDescription id={`${id}-help`}>{help}</FieldDescription> : null}
      {error ? <FieldError>{error}</FieldError> : null}
    </Field>
  );
}

export function SymbolEditDialog({
  open,
  symbol,
  pending,
  error,
  onSubmit,
  onOpenChange,
  existingSymbols = [],
}: {
  open: boolean;
  /** null = add a new symbol. */
  symbol: CoreSymbol | null;
  /** Names already configured: Add refuses them ("… already exists. Use Edit."). */
  existingSymbols?: readonly string[];
  pending: boolean;
  error: string | null;
  onSubmit: (cfg: SymbolConfigInput) => void;
  onOpenChange: (open: boolean) => void;
}) {
  const creating = symbol === null;
  const [form, setForm] = useState<FormState>(() => toForm(symbol));
  const [errors, setErrors] = useState<Errors>({});
  const [refPrice, setRefPrice] = useState("");

  // Re-seed the form whenever the dialog opens for a (possibly different) symbol.
  useEffect(() => {
    if (open) {
      setForm(toForm(symbol));
      setErrors({});
      setRefPrice("");
    }
  }, [open, symbol]);

  function set<K extends keyof FormState>(key: K, value: FormState[K]) {
    setForm((f) => ({ ...f, [key]: value }));
  }

  function handleSubmit(e: React.FormEvent) {
    e.preventDefault();
    const found = validate(form, creating, existingSymbols);
    setErrors(found);
    if (Object.keys(found).length > 0) return;
    onSubmit(toConfig(form, symbol?.enabled ?? true));
  }

  const fut = form.kind === "FUT";
  const title = creating ? "Add a symbol" : `Edit ${symbol.symbol}`;

  return (
    <Dialog open={open} onOpenChange={onOpenChange}>
      <DialogContent className={cn(fut && "sm:max-w-5xl")}>
        <DialogHeader>
          <DialogTitle>
            {title}{" "}
            {!creating ? (
              <Badge variant="secondary" className="ml-1 align-middle">
                {fut ? "Index future" : symbol.product}
              </Badge>
            ) : null}
          </DialogTitle>
          <DialogDescription>
            {creating
              ? "New symbols start in paper mode. Promote one to live from the table when you are ready."
              : "Update the per-symbol trading parameters. The symbol name is fixed."}
          </DialogDescription>
        </DialogHeader>

        <form onSubmit={handleSubmit} noValidate className="max-h-[70vh] overflow-y-auto pr-1">
          <div className={cn("grid gap-8", fut && "md:grid-cols-[minmax(0,1fr)_minmax(0,25rem)]")}>
            <FieldGroup>
              {creating ? (
                <>
                  <Field>
                    <FieldLabel id="kind-label">What does it trade?</FieldLabel>
                    <ToggleGroup
                      type="single"
                      variant="outline"
                      value={form.kind}
                      onValueChange={(v) => {
                        if (v === "EQ" || v === "FUT") set("kind", v);
                      }}
                      aria-labelledby="kind-label"
                    >
                      <ToggleGroupItem value="EQ">Shares</ToggleGroupItem>
                      <ToggleGroupItem value="FUT">Index future</ToggleGroupItem>
                    </ToggleGroup>
                  </Field>
                  <Field data-invalid={errors.symbol ? true : undefined}>
                    <FieldLabel htmlFor="edit-symbol">TradingView symbol</FieldLabel>
                    <Input
                      id="edit-symbol"
                      autoComplete="off"
                      placeholder={fut ? "e.g. NIFTY1!" : "e.g. RELIANCE"}
                      value={form.symbol}
                      aria-invalid={errors.symbol ? true : undefined}
                      aria-describedby="edit-symbol-help"
                      onChange={(e) => set("symbol", e.target.value)}
                    />
                    <FieldDescription id="edit-symbol-help">Exactly as your alert sends it.</FieldDescription>
                    {errors.symbol ? <FieldError>{errors.symbol}</FieldError> : null}
                  </Field>
                </>
              ) : null}

              {fut ? (
                <FuturesFields form={form} errors={errors} set={set} />
              ) : (
                <EquityFields form={form} errors={errors} set={set} allowShort={symbol?.allowShort === true} />
              )}

              <div className="grid grid-cols-1 gap-7 sm:grid-cols-2">
                <NumberField id="edit-band-lower" label="Price band − %" value={form.bandLowerPct} error={errors.bandLowerPct} onChange={(v) => set("bandLowerPct", v)} />
                <NumberField id="edit-band-upper" label="Price band + %" value={form.bandUpperPct} error={errors.bandUpperPct} onChange={(v) => set("bandUpperPct", v)} />
              </div>

              <FieldDescription>Changes take effect on the symbol's next entry signal.</FieldDescription>

              {error ? (
                <Alert variant="destructive">
                  <AlertDescription>{error}</AlertDescription>
                </Alert>
              ) : null}
            </FieldGroup>

            {fut ? (
              <aside className="flex flex-col gap-3 rounded-2xl border bg-card p-5 md:sticky md:top-0 md:self-start">
                <h3 className="text-sm font-semibold">What this means in rupees</h3>
                <FuturesHints
                  underlying={/^[A-Z0-9&-]{1,32}$/.test(form.underlying) ? form.underlying : ""}
                  rollDays={Number.isInteger(Number(form.rollDays)) && Number(form.rollDays) >= 0 && Number(form.rollDays) <= 20 ? Number(form.rollDays) : 0}
                  lots={Number(form.lots)}
                  exitMode={form.exitMode}
                  slPct={Number(form.slPct)}
                  targetPct={Number(form.targetPct)}
                  slPoints={Number(form.slPoints)}
                  targetPoints={Number(form.targetPoints)}
                  refPrice={refPrice}
                  onRefPriceChange={setRefPrice}
                />
              </aside>
            ) : null}
          </div>

          <DialogFooter className="mt-6">
            <Button type="button" variant="outline" disabled={pending} onClick={() => onOpenChange(false)}>
              Cancel
            </Button>
            <Button type="submit" disabled={pending}>
              {pending ? <Spinner data-icon="inline-start" /> : null}
              {creating ? "Add symbol" : "Save changes"}
            </Button>
          </DialogFooter>
        </form>
      </DialogContent>
    </Dialog>
  );
}

type SetFn = <K extends keyof FormState>(key: K, value: FormState[K]) => void;

function EquityFields({ form, errors, set, allowShort }: { form: FormState; errors: Errors; set: SetFn; allowShort: boolean }) {
  return (
    <>
      <Field>
        <FieldLabel id="edit-product-label">Product</FieldLabel>
        <ToggleGroup
          type="single"
          variant="outline"
          value={form.product}
          onValueChange={(v) => {
            if (v === "MIS" || v === "CNC") set("product", v);
          }}
          aria-labelledby="edit-product-label"
        >
          <ToggleGroupItem value="MIS">MIS (intraday)</ToggleGroupItem>
          <ToggleGroupItem value="CNC" disabled={allowShort} aria-describedby={allowShort ? "edit-product-why" : undefined}>
            CNC (delivery)
          </ToggleGroupItem>
        </ToggleGroup>
        {allowShort ? <FieldDescription id="edit-product-why">{CNC_NEEDS_SHORT_OFF}</FieldDescription> : null}
      </Field>

      <NumberField id="edit-qty" label="Quantity (shares)" value={form.qty} error={errors.qty} step={1} min={1} inputMode="numeric" onChange={(v) => set("qty", v)} />

      <div className="grid grid-cols-1 gap-7 sm:grid-cols-2">
        <NumberField id="edit-sl" label="Stop-loss %" value={form.slPct} error={errors.slPct} onChange={(v) => set("slPct", v)} />
        <NumberField id="edit-target" label="Target %" value={form.targetPct} error={errors.targetPct} onChange={(v) => set("targetPct", v)} />
      </div>
    </>
  );
}

function FuturesFields({ form, errors, set }: { form: FormState; errors: Errors; set: SetFn }) {
  return (
    <>
      <Field data-invalid={errors.underlying ? true : undefined}>
        <FieldLabel id="fut-underlying-label">Index</FieldLabel>
        <ToggleGroup
          type="single"
          variant="outline"
          value={form.underlying}
          onValueChange={(v) => {
            if (v) set("underlying", v);
          }}
          aria-labelledby="fut-underlying-label"
          className="flex-wrap"
        >
          {UNDERLYINGS.map((u) => (
            <ToggleGroupItem key={u} value={u}>
              {u}
            </ToggleGroupItem>
          ))}
        </ToggleGroup>
        {errors.underlying ? <FieldError>{errors.underlying}</FieldError> : null}
      </Field>

      <div className="grid grid-cols-1 gap-7 sm:grid-cols-2">
        <NumberField
          id="fut-lots"
          label="Lots per trade"
          value={form.lots}
          error={errors.lots}
          step={1}
          min={1}
          inputMode="numeric"
          help="Every trade uses this many lots."
          onChange={(v) => set("lots", v)}
        />
        <Field>
          <FieldLabel id="fut-holding-label">Holding</FieldLabel>
          <ToggleGroup type="single" variant="outline" value="MIS" aria-labelledby="fut-holding-label">
            <ToggleGroupItem value="MIS">Intraday (MIS)</ToggleGroupItem>
            <ToggleGroupItem value="NRML" disabled aria-describedby="fut-nrml-why">
              Carry-forward (NRML)
            </ToggleGroupItem>
          </ToggleGroup>
          <FieldDescription id="fut-nrml-why">Carry-forward comes later. Every futures position closes the same day.</FieldDescription>
        </Field>
      </div>

      <fieldset className="flex flex-col gap-3" aria-describedby="fut-bandref-help" data-invalid={errors.bandRef ? true : undefined}>
        <legend className="text-sm font-medium">Which price does your TradingView chart show?</legend>
        <p id="fut-bandref-help" className="text-sm text-muted-foreground">
          The alert's price is checked against this before trading. Required — there is no default.
        </p>
        <div className="grid gap-2">
          {BAND_REF_OPTIONS.map((o) => {
            const disabled = o.value === "spot" && form.underlying !== "" && !SPOT_UNDERLYINGS.has(form.underlying);
            return (
              <label
                key={o.value}
                className={cn(
                  "flex cursor-pointer gap-3 rounded-xl border p-3 transition-colors has-[:checked]:border-primary has-[:checked]:bg-primary/10",
                  disabled && "cursor-not-allowed opacity-50",
                )}
              >
                <input
                  type="radio"
                  name="fut-band-ref"
                  value={o.value}
                  className="mt-1 accent-current"
                  checked={form.bandRef === o.value}
                  disabled={disabled}
                  aria-invalid={errors.bandRef ? true : undefined}
                  onChange={() => set("bandRef", o.value)}
                />
                <span className="flex flex-col">
                  <span className="text-sm font-medium">{o.label}</span>
                  <span className="text-xs text-muted-foreground">{o.help}</span>
                </span>
              </label>
            );
          })}
        </div>
        {errors.bandRef ? <FieldError>{errors.bandRef}</FieldError> : null}
      </fieldset>

      <Field>
        <FieldLabel id="fut-exit-label">Stop-loss and target in</FieldLabel>
        <ToggleGroup
          type="single"
          variant="outline"
          value={form.exitMode}
          onValueChange={(v) => {
            if (v === "pct" || v === "points") set("exitMode", v);
          }}
          aria-labelledby="fut-exit-label"
        >
          <ToggleGroupItem value="pct">% of the price</ToggleGroupItem>
          <ToggleGroupItem value="points">Index points</ToggleGroupItem>
        </ToggleGroup>
      </Field>

      {form.exitMode === "pct" ? (
        <div className="grid grid-cols-1 gap-7 sm:grid-cols-2">
          <NumberField id="edit-sl" label="Stop-loss %" value={form.slPct} error={errors.slPct} onChange={(v) => set("slPct", v)} />
          <NumberField id="edit-target" label="Target %" value={form.targetPct} error={errors.targetPct} onChange={(v) => set("targetPct", v)} />
        </div>
      ) : (
        <div className="grid grid-cols-1 gap-7 sm:grid-cols-2">
          <NumberField id="fut-sl-points" label="Stop-loss (points)" value={form.slPoints} error={errors.slPoints} step={1} onChange={(v) => set("slPoints", v)} />
          <NumberField id="fut-target-points" label="Target (points)" value={form.targetPoints} error={errors.targetPoints} step={1} onChange={(v) => set("targetPoints", v)} />
        </div>
      )}

      <NumberField
        id="fut-roll-days"
        label="Move to next month's contract"
        value={form.rollDays}
        error={errors.rollDays}
        step={1}
        inputMode="numeric"
        help="Trading days before expiry when new trades switch to next month. 0 = stay on this month until its expiry day."
        onChange={(v) => set("rollDays", v)}
      />
    </>
  );
}
