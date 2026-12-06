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
// Trading rules v3: the signal mode (entry only, or GO LONG / GO SHORT / EXIT with reversal). A v3
// symbol's exits are a broker stop in POINTS (default 30) and no target unless one is set in points;
// they replace the % (or futures points) exit fields.
//
// MCX M8: a commodity future (MCX). The trader types the TradingView ticker (CRUDEOIL1!); it is saved as
// "MCX:CRUDEOIL1!" (the key an MCX alert reaches). The commodity comes from the core's table (GET /api/mcx),
// the roll is in trading days (≥ 1) before expiry or before Angel's pre-delivery block, the band reference
// has no spot, and the ₹ hints use the contract's ₹ per point.
//
// The kind and the name are fixed once a symbol exists. Client-side checks mirror the core's
// validator so an obviously bad value is caught before the round-trip; the core's own error (if
// any) arrives via the `error` prop.

import { useEffect, useRef, useState } from "react";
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
import { Switch } from "@/components/ui/switch";
import { Disclosure } from "@/components/disclosure";
import { defaultAllowShort, defaultBandRef, defaultSignalMode, underlyingFromTicker } from "@/lib/symbol-presets";
import { ToggleGroup, ToggleGroupItem } from "@/components/ui/toggle-group";
import { FuturesHints } from "@/components/symbols/futures-hints";
import { BAND_REF_OPTIONS, UNDERLYINGS } from "@/lib/futures";
import { continuousTicker, isMcxKey, MCX_GROUP_LABELS, mcxKeyOf, normaliseMcxTicker, parseMcxTicker, rollText, tickerMeaning } from "@/lib/mcx";
import { useMcxOverview } from "@/lib/queries";
import { Skeleton } from "@/components/ui/skeleton";
import { cn } from "@/lib/utils";
import { formatInr, formatNumber } from "@/lib/format";
import type { BandRef, CoreMcxSpec, CoreSymbol, SignalMode } from "@/server/core-data";
import type { SymbolConfigInput } from "@/server/core-mutations";

/** What a symbol trades: shares, an index future (NFO) or a commodity future (MCX M8). */
export type SymbolKindChoice = "EQ" | "FUT" | "MCX";

interface FormState {
  /** EQ / FUT: the TradingView symbol. MCX: the TradingView ticker (saved as "MCX:" + it). */
  symbol: string;
  kind: SymbolKindChoice;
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
  // trading rules v3
  signalMode: SignalMode;
  targetMode: "none" | "fixed";
  v3Stop: string;
  v3Target: string;
  /** Review MED-2 — a price to show an equity stop as a % (not saved). */
  v3RefPrice: string;
  /** Simple-UX — the side switches, in the dialog (a new symbol saves them; an edit sends a change). */
  allowLong: boolean;
  allowShort: boolean;
}

/** Review MED-2 — the dialog warns above this % (the core refuses more than 10% of the live price). */
export const V3_STOP_WARN_PCT = 3;

/** The broker stop of a v3 symbol when it sets none (the core's DEFAULT_V3_STOP_POINTS). */
export const V3_DEFAULT_STOP_POINTS = 30;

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
  signalMode: "v2_entry_only",
  targetMode: "none",
  v3Stop: String(V3_DEFAULT_STOP_POINTS),
  v3Target: "",
  v3RefPrice: "",
  allowLong: true,
  allowShort: false,
};

function toForm(s: CoreSymbol | null): FormState {
  if (!s) return EMPTY;
  return {
    symbol: s.symbol,
    kind: s.kind === "FUT" && isMcxKey(s.symbol) ? "MCX" : s.kind,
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
    // MCX M8 — an MCX symbol rolls at least 1 trading day ahead (the core reads 0 as its default, 1).
    rollDays: String(s.kind === "FUT" && isMcxKey(s.symbol) ? Math.max(1, s.rollDaysBeforeExpiry ?? 1) : (s.rollDaysBeforeExpiry ?? 0)),
    signalMode: s.signalMode === "v3_long_short_exit" ? "v3_long_short_exit" : "v2_entry_only",
    targetMode: s.targetMode === "fixed" ? "fixed" : "none",
    v3Stop: String(s.signalMode === "v3_long_short_exit" && s.slPoints !== undefined ? s.slPoints : V3_DEFAULT_STOP_POINTS),
    v3Target: s.signalMode === "v3_long_short_exit" && s.targetPoints !== undefined ? String(s.targetPoints) : "",
    v3RefPrice: "",
    allowLong: s.allowLong !== false,
    allowShort: s.allowShort === true,
  };
}

/** What the trader has set by hand (an automatic default never overrides it). */
interface Touched {
  signal: boolean;
  sides: boolean;
  bandRef: boolean;
  underlying: boolean;
}

/**
 * Simple-UX — the automatic defaults after a change: futures default to long / short / exit, which turns
 * short on; a continuous ticker (NIFTY1!) names its index and is charted as the near-month future; CNC
 * cannot short. A value the trader set by hand is kept.
 */
export function withDefaults(f: FormState, key: keyof FormState, creating: boolean, t: Touched): FormState {
  const out = { ...f };
  if (creating && key === "kind" && !t.signal) out.signalMode = defaultSignalMode(out.kind);
  if (creating && out.kind === "FUT" && (key === "symbol" || key === "kind")) {
    const u = underlyingFromTicker(out.symbol);
    if (u && !t.underlying) out.underlying = u;
    const b = defaultBandRef(out.symbol);
    if (b && !t.bandRef) out.bandRef = b;
  }
  if ((key === "signalMode" || (creating && key === "kind")) && !t.sides) {
    const short = defaultAllowShort(out.signalMode, out.kind === "EQ" ? out.product : "MIS");
    // A new symbol follows the default both ways; an edit only ever turns short ON automatically.
    if (creating || short) out.allowShort = short;
  }
  if (key === "product" && out.product === "CNC") out.allowShort = false;
  return out;
}

/** v3 — the broker stop in points, and the target (none, or points). */
function validateV3(form: FormState, errors: Errors): void {
  const stop = Number(form.v3Stop);
  if (form.v3Stop.trim() === "" || !Number.isFinite(stop) || stop <= 0) errors.v3Stop = "Enter the stop in points (more than 0).";
  if (form.targetMode === "fixed") {
    const t = Number(form.v3Target);
    if (form.v3Target.trim() === "" || !Number.isFinite(t) || t <= 0) errors.v3Target = "Enter the target in points (more than 0).";
  }
}

type Errors = Partial<Record<keyof FormState, string>>;

const SPOT_UNDERLYINGS = new Set(["NIFTY", "BANKNIFTY"]);

export function validate(form: FormState, creating: boolean, existing: readonly string[] = [], mcxSpecs: readonly CoreMcxSpec[] | null = null): Errors {
  const errors: Errors = {};
  if (form.kind === "MCX") return validateMcx(form, creating, existing, mcxSpecs);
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
  const v3 = form.signalMode === "v3_long_short_exit";
  if (v3) validateV3(form, errors);
  if (form.kind === "EQ") {
    const qty = Number(form.qty);
    if (!Number.isInteger(qty) || qty <= 0) errors.qty = "Quantity must be a positive whole number.";
    if (!v3) {
      for (const key of ["slPct", "targetPct"] as const) {
        const v = Number(form[key]);
        if (form[key].trim() === "" || !Number.isFinite(v) || v < 0) errors[key] = "Enter a number of 0 or more.";
      }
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
  if (v3) {
    // The v3 stop / target replace the futures exit fields.
  } else if (form.exitMode === "pct") {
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

/** MCX M8 — a commodity future: the ticker, an in-scope commodity, lots, the band (no spot), roll days ≥ 1. */
function validateMcx(form: FormState, creating: boolean, existing: readonly string[], specs: readonly CoreMcxSpec[] | null): Errors {
  const errors: Errors = {};
  const t = parseMcxTicker(form.symbol);
  if (creating) {
    const key = mcxKeyOf(form.symbol);
    if (normaliseMcxTicker(form.symbol) === "") errors.symbol = "Enter the ticker from your TradingView chart, e.g. CRUDEOIL1!.";
    else if (!t) errors.symbol = "Use the chart's ticker: CRUDEOIL1! (front month), CRUDEOIL2!, or one contract like GOLDMF2027.";
    else if (existing.some((s) => s.toUpperCase() === key)) errors.symbol = `${normaliseMcxTicker(form.symbol)} (MCX) already exists. Use Edit.`;
  }
  if (specs === null) errors.underlying = "The MCX commodity list could not be loaded. Try again in a moment.";
  else if (!specs.some((s) => s.underlying === form.underlying)) errors.underlying = "Choose the commodity this future is on.";
  else if (t && t.root !== form.underlying) errors.underlying = `The ticker is for ${t.root}, not ${form.underlying}.`;
  for (const key of ["bandLowerPct", "bandUpperPct"] as const) {
    const v = Number(form[key]);
    if (form[key].trim() === "" || !Number.isFinite(v) || v < 0) errors[key] = "Enter a number of 0 or more.";
  }
  const lots = Number(form.lots);
  if (!Number.isInteger(lots) || lots < 1 || lots > 100) errors.lots = "Lots must be a whole number from 1 to 100.";
  if (form.bandRef === "") errors.bandRef = "Choose which price your TradingView chart shows. There is no default.";
  else if (form.bandRef === "spot") errors.bandRef = "A commodity has no spot price. Choose another option.";
  if (form.signalMode === "v3_long_short_exit") validateV3(form, errors);
  else if (form.exitMode === "pct") {
    for (const key of ["slPct", "targetPct"] as const) {
      const v = Number(form[key]);
      if (!Number.isFinite(v) || v <= 0) errors[key] = key === "slPct" ? "Enter the stop-loss % (more than 0)." : "Enter the target % (more than 0).";
    }
  } else {
    for (const key of ["slPoints", "targetPoints"] as const) {
      const v = Number(form[key]);
      if (form[key].trim() === "" || !Number.isFinite(v) || v <= 0) {
        errors[key] = key === "slPoints" ? "Enter the stop-loss in price points (more than 0)." : "Enter the target in price points (more than 0).";
      }
    }
  }
  const roll = Number(form.rollDays);
  if (!Number.isInteger(roll) || roll < 1 || roll > 20) errors.rollDays = "A whole number from 1 to 20.";
  return errors;
}

function toConfig(form: FormState, enabled: boolean, storedMode: SignalMode): SymbolConfigInput {
  const base = {
    symbol: form.kind === "MCX" ? mcxKeyOf(form.symbol) : form.symbol.trim(),
    enabled,
    bandLowerPct: Number(form.bandLowerPct),
    bandUpperPct: Number(form.bandUpperPct),
  };
  // The core needs slPct / targetPct ≥ 0 on every symbol; in points / v3 mode they are not used.
  const pct = (v: string) => (Number.isFinite(Number(v)) && Number(v) >= 0 ? Number(v) : 0);
  const v3 = form.signalMode === "v3_long_short_exit";
  // v3 — its exits; v2 says so explicitly only when it switches a v3 symbol back (the core keeps the
  // stored mode when the field is omitted, so an untouched v2 save is byte-for-byte as before).
  const signal: Partial<SymbolConfigInput> = v3
    ? {
        signalMode: "v3_long_short_exit",
        slPoints: Number(form.v3Stop),
        targetMode: form.targetMode,
        ...(form.targetMode === "fixed" ? { targetPoints: Number(form.v3Target) } : {}),
      }
    : storedMode === "v3_long_short_exit"
      ? { signalMode: "v2_entry_only" }
      : {};
  if (form.kind === "EQ") {
    return { ...base, product: form.product, qty: Number(form.qty), slPct: pct(form.slPct), targetPct: pct(form.targetPct), ...signal };
  }
  // FUT (NFO) and MCX: the same futures fields; MCX's key carries the exchange.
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
    // v3 — the stop / target travel as the v3 fields; the futures exit mode is not used.
    exitMode: v3 ? "pct" : form.exitMode,
    ...(!v3 && form.exitMode === "points" ? { slPoints: Number(form.slPoints), targetPoints: Number(form.targetPoints) } : {}),
    rollDaysBeforeExpiry: Number(form.rollDays),
    ...signal,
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
  /** `sides`: an EDIT's changed side switches (a new symbol carries them in `cfg`). */
  onSubmit: (cfg: SymbolConfigInput, sides?: { allowLong?: boolean; allowShort?: boolean }) => void;
  onOpenChange: (open: boolean) => void;
}) {
  const creating = symbol === null;
  const [form, setForm] = useState<FormState>(() => toForm(symbol));
  // MCX M8 — the commodity table: fetched (by McxOverviewProbe) only while the dialog is on a commodity
  // future, so a dialog for shares / an index future needs no query client for it.
  const [mcxData, setMcxData] = useState<McxOverviewData>(MCX_DATA_LOADING);
  const mcxSpecs = mcxData.specs;
  const [errors, setErrors] = useState<Errors>({});
  const [refPrice, setRefPrice] = useState("");

  // Re-seed the form whenever the dialog opens for a (possibly different) symbol.
  useEffect(() => {
    if (open) {
      setForm(toForm(symbol));
      setErrors({});
      setRefPrice("");
      touched.current = { signal: false, sides: false, bandRef: false, underlying: false };
    }
  }, [open, symbol]);

  const touched = useRef<Touched>({ signal: false, sides: false, bandRef: false, underlying: false });
  function set<K extends keyof FormState>(key: K, value: FormState[K]) {
    if (key === "signalMode") touched.current.signal = true;
    if (key === "allowLong" || key === "allowShort") touched.current.sides = true;
    if (key === "bandRef") touched.current.bandRef = true;
    if (key === "underlying") touched.current.underlying = true;
    setForm((f) => withDefaults({ ...f, [key]: value }, key, creating, touched.current));
  }


  function handleSubmit(e: React.FormEvent) {
    e.preventDefault();
    const found = validate(form, creating, existingSymbols, mcxSpecs);
    setErrors(found);
    if (Object.keys(found).length > 0) return;
    const cfg = toConfig(form, symbol?.enabled ?? true, symbol?.signalMode ?? "v2_entry_only");
    if (creating) {
      onSubmit({ ...cfg, allowLong: form.allowLong, allowShort: form.allowShort });
      return;
    }
    // An edit: the side switches go through the audited sides route, only when changed.
    const sides: { allowLong?: boolean; allowShort?: boolean } = {};
    if (form.allowLong !== (symbol.allowLong !== false)) sides.allowLong = form.allowLong;
    if (form.allowShort !== (symbol.allowShort === true)) sides.allowShort = form.allowShort;
    if (Object.keys(sides).length > 0) onSubmit(cfg, sides);
    else onSubmit(cfg);
  }

  const advancedError = (["product", "underlying", "bandRef", "rollDays", "bandLowerPct", "bandUpperPct"] as const).some((k) => errors[k] !== undefined);

  const mcx = form.kind === "MCX";
  const fut = form.kind === "FUT" || mcx;
  const title = creating ? "Add a symbol" : `Edit ${symbol.symbol}`;
  const mcxSpec = mcx ? (mcxSpecs?.find((s) => s.underlying === form.underlying) ?? null) : null;
  const rollDaysNum = Number(form.rollDays);
  const rollOk = Number.isInteger(rollDaysNum) && rollDaysNum >= 0 && rollDaysNum <= 20;

  return (
    <Dialog open={open} onOpenChange={onOpenChange}>
      <DialogContent className={cn(fut && "sm:max-w-5xl")}>
        <DialogHeader>
          <DialogTitle>
            {title}{" "}
            {!creating ? (
              <Badge variant="secondary" className="ml-1 align-middle">
                {mcx ? "Commodity future (MCX)" : fut ? "Index future" : symbol.product}
              </Badge>
            ) : null}
          </DialogTitle>
          <DialogDescription>
            {creating
              ? "New symbols start in paper mode. Promote one to live from the table when you are ready."
              : "Update the per-symbol trading parameters. The symbol name is fixed."}
          </DialogDescription>
        </DialogHeader>

        {mcx ? <McxOverviewProbe onChange={setMcxData} /> : null}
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
                        if (v === "EQ" || v === "FUT" || v === "MCX") {
                          set("kind", v);
                          // MCX rolls at least one trading day before expiry / Angel's block.
                          if (v === "MCX" && Number(form.rollDays) < 1) set("rollDays", "1");
                          if (v === "MCX" && form.bandRef === "spot") set("bandRef", "");
                        }
                      }}
                      aria-labelledby="kind-label"
                      className="flex-wrap"
                    >
                      <ToggleGroupItem value="EQ">Shares</ToggleGroupItem>
                      <ToggleGroupItem value="FUT">Index future</ToggleGroupItem>
                      <ToggleGroupItem value="MCX">Commodity future (MCX)</ToggleGroupItem>
                    </ToggleGroup>
                  </Field>
                  {mcx ? (
                    <Field data-invalid={errors.symbol ? true : undefined}>
                      <FieldLabel htmlFor="edit-symbol">TradingView ticker</FieldLabel>
                      <div className="flex items-center gap-2">
                        <span className="rounded-md border bg-muted px-2 py-1.5 font-mono text-sm text-muted-foreground" aria-hidden="true">
                          MCX:
                        </span>
                        <Input
                          id="edit-symbol"
                          autoComplete="off"
                          placeholder="e.g. CRUDEOIL1!"
                          value={form.symbol}
                          aria-invalid={errors.symbol ? true : undefined}
                          aria-describedby="edit-symbol-help"
                          onChange={(e) => {
                            const v = e.target.value;
                            set("symbol", v);
                            // The ticker names the commodity: pick it when it is one we trade.
                            const t = parseMcxTicker(v);
                            if (t && mcxSpecs?.some((s) => s.underlying === t.root)) set("underlying", t.root);
                          }}
                        />
                      </div>
                      <FieldDescription id="edit-symbol-help">
                        As on your TradingView chart: CRUDEOIL1! (front month), CRUDEOIL2!, or one contract like GOLDMF2027.
                        {parseMcxTicker(form.symbol) ? ` Saved as ${mcxKeyOf(form.symbol)}. ${tickerMeaning(parseMcxTicker(form.symbol)!)}` : ""}
                      </FieldDescription>
                      {errors.symbol ? <FieldError>{errors.symbol}</FieldError> : null}
                    </Field>
                  ) : (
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
                  )}
                </>
              ) : null}

              <SignalModeField form={form} set={set} />

              {mcx ? (
                <McxFields
                  form={form}
                  errors={errors}
                  set={set}
                  specs={mcxSpecs}
                  loading={mcxData.loading}
                  spec={mcxSpec}
                  creating={creating}
                  blockDays={mcxData.blockDays}
                />
              ) : fut ? (
                <FuturesFields form={form} errors={errors} set={set} />
              ) : (
                <EquityFields form={form} errors={errors} set={set} />
              )}

              {form.signalMode === "v3_long_short_exit" ? <V3ExitFields form={form} errors={errors} set={set} /> : null}

              <SidesField form={form} set={set} />

              <Disclosure title="More settings" hint={fut && !mcx ? "index, chart price, roll, price band" : mcx ? "price band" : "product, price band"} defaultOpen={advancedError}>
                {fut && !mcx ? <FuturesAdvancedFields form={form} errors={errors} set={set} /> : null}
                {!fut ? <EquityAdvancedFields form={form} set={set} /> : null}
                <div className="grid grid-cols-1 gap-7 sm:grid-cols-2">
                  <NumberField id="edit-band-lower" label="Price band − %" value={form.bandLowerPct} error={errors.bandLowerPct} help="How far below the live price an alert price may be." onChange={(v) => set("bandLowerPct", v)} />
                  <NumberField id="edit-band-upper" label="Price band + %" value={form.bandUpperPct} error={errors.bandUpperPct} help="How far above the live price an alert price may be." onChange={(v) => set("bandUpperPct", v)} />
                </div>
              </Disclosure>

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
                  underlying={/^[A-Z0-9&-]{1,32}$/.test(form.underlying) && (!mcx || mcxSpec !== null) ? form.underlying : ""}
                  rollDays={rollOk ? rollDaysNum : mcx ? 1 : 0}
                  {...(mcx
                    ? { mcx: { ticker: parseMcxTicker(form.symbol) ? normaliseMcxTicker(form.symbol) : continuousTicker(form.underlying), spec: mcxSpec } }
                    : {})}
                  lots={Number(form.lots)}
                  exitMode={form.signalMode === "v3_long_short_exit" ? "points" : form.exitMode}
                  slPct={Number(form.slPct)}
                  targetPct={Number(form.targetPct)}
                  slPoints={Number(form.signalMode === "v3_long_short_exit" ? form.v3Stop : form.slPoints)}
                  targetPoints={Number(form.signalMode === "v3_long_short_exit" ? (form.targetMode === "fixed" ? form.v3Target : 0) : form.targetPoints)}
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

function EquityFields({ form, errors, set }: { form: FormState; errors: Errors; set: SetFn }) {
  return (
    <>
      <NumberField id="edit-qty" label="Quantity (shares)" value={form.qty} error={errors.qty} step={1} min={1} inputMode="numeric" onChange={(v) => set("qty", v)} />

      {form.signalMode === "v3_long_short_exit" ? null : (
        <div className="grid grid-cols-1 gap-7 sm:grid-cols-2">
          <NumberField id="edit-sl" label="Stop-loss %" value={form.slPct} error={errors.slPct} onChange={(v) => set("slPct", v)} />
          <NumberField id="edit-target" label="Target %" value={form.targetPct} error={errors.targetPct} onChange={(v) => set("targetPct", v)} />
        </div>
      )}
    </>
  );
}

/** Shares: intraday or delivery (under "More settings"). CNC is off-limits while Short is on. */
function EquityAdvancedFields({ form, set }: { form: FormState; set: SetFn }) {
  return (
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
        <ToggleGroupItem value="CNC" disabled={form.allowShort} aria-describedby={form.allowShort ? "edit-product-why" : undefined}>
          CNC (delivery)
        </ToggleGroupItem>
      </ToggleGroup>
      {form.allowShort ? <FieldDescription id="edit-product-why">{CNC_NEEDS_SHORT_OFF}</FieldDescription> : null}
    </Field>
  );
}

/** Simple-UX — Long (BUY) / Short (SELL) in the dialog, not only in the table. Shorts are MIS only. */
function SidesField({ form, set }: { form: FormState; set: SetFn }) {
  const cnc = form.kind === "EQ" && form.product === "CNC";
  return (
    <fieldset className="flex flex-col gap-2">
      <legend className="mb-1 text-sm font-medium">Trades</legend>
      <div className="flex flex-wrap gap-x-8 gap-y-3">
        <label className="inline-flex items-center gap-2 text-sm">
          <Switch checked={form.allowLong} onCheckedChange={(v) => set("allowLong", v)} aria-label="Long (BUY)" />
          Long (BUY)
        </label>
        <label className="inline-flex items-center gap-2 text-sm">
          <Switch checked={form.allowShort} disabled={cnc} onCheckedChange={(v) => set("allowShort", v)} aria-label="Short (SELL)" />
          Short (SELL)
        </label>
      </div>
      <p className="text-xs text-muted-foreground">
        {cnc
          ? "Shorts are intraday (MIS) only."
          : form.signalMode === "v3_long_short_exit" && !form.allowShort
            ? "With Short off, GO SHORT alerts are skipped."
            : "A switched-off side's alerts are skipped."}
      </p>
    </fieldset>
  );
}

/** Trading rules v3 — which alerts the symbol acts on. */
function SignalModeField({ form, set }: { form: FormState; set: SetFn }) {
  return (
    <Field>
      <FieldLabel id="signal-mode-label">Signals</FieldLabel>
      <ToggleGroup
        type="single"
        variant="outline"
        value={form.signalMode}
        onValueChange={(v) => {
          if (v === "v2_entry_only" || v === "v3_long_short_exit") set("signalMode", v);
        }}
        aria-labelledby="signal-mode-label"
        aria-describedby="signal-mode-help"
      >
        <ToggleGroupItem value="v2_entry_only">Entry only</ToggleGroupItem>
        <ToggleGroupItem value="v3_long_short_exit">Long / short / exit</ToggleGroupItem>
      </ToggleGroup>
      <FieldDescription id="signal-mode-help">
        {form.signalMode === "v3_long_short_exit"
          ? "For the one strategy alert (or GO LONG / GO SHORT / EXIT alerts). An opposite alert closes the trade, then opens the other side. Profit is taken by the EXIT."
          : "BUY opens a long, SELL a short; the trade closes at its stop-loss, target or the end of the day."}
      </FieldDescription>
    </Field>
  );
}

/** Trading rules v3 — the broker stop in points (default 30) and the target (none, or points). */
function V3ExitFields({ form, errors, set }: { form: FormState; errors: Errors; set: SetFn }) {
  return (
    <>
      <NumberField
        id="v3-stop"
        label="Safety-net stop (points)"
        value={form.v3Stop}
        error={errors.v3Stop}
        step={1}
        help={`A stop-loss at the broker, this many points from the entry (${V3_DEFAULT_STOP_POINTS} by default). It protects the trade if an EXIT alert is late.`}
        onChange={(v) => set("v3Stop", v)}
      />
      <Field>
        <FieldLabel id="v3-target-label">Target</FieldLabel>
        <ToggleGroup
          type="single"
          variant="outline"
          value={form.targetMode}
          onValueChange={(v) => {
            if (v === "none" || v === "fixed") set("targetMode", v);
          }}
          aria-labelledby="v3-target-label"
        >
          <ToggleGroupItem value="none">No target</ToggleGroupItem>
          <ToggleGroupItem value="fixed">Target in points</ToggleGroupItem>
        </ToggleGroup>
      </Field>
      {form.targetMode === "fixed" ? (
        <NumberField id="v3-target" label="Target (points)" value={form.v3Target} error={errors.v3Target} step={1} onChange={(v) => set("v3Target", v)} />
      ) : null}
      {form.kind === "EQ" ? <EquityStopHint form={form} set={set} /> : null}
    </>
  );
}

/**
 * Review MED-2 — an equity v3 stop in rupees (points × shares) and, given a price, as a % of it: a
 * points stop that suits an index can be absurd on a cheap stock (the core refuses more than 10%).
 */
function EquityStopHint({ form, set }: { form: FormState; set: SetFn }) {
  const stop = Number(form.v3Stop);
  const qty = Number(form.qty);
  const price = Number(form.v3RefPrice);
  const known = Number.isFinite(stop) && stop > 0;
  const pct = known && form.v3RefPrice.trim() !== "" && Number.isFinite(price) && price > 0 ? (stop / price) * 100 : null;
  return (
    <>
      {known && Number.isInteger(qty) && qty > 0 ? (
        <FieldDescription>{`Loss at the stop: ${formatInr(stop * qty)} (${formatNumber(stop)} points × ${formatNumber(qty)} shares)`}</FieldDescription>
      ) : null}
      <NumberField
        id="v3-ref-price"
        label="Reference price (₹)"
        value={form.v3RefPrice}
        help="Optional, not saved: the share's price, to see the stop as a % of it."
        onChange={(v) => set("v3RefPrice", v)}
      />
      {pct !== null ? <FieldDescription>{`= ${pct.toFixed(1)}% of ${formatInr(price)}`}</FieldDescription> : null}
      {pct !== null && pct > V3_STOP_WARN_PCT ? (
        <Alert variant="destructive">
          <AlertDescription>
            {`Wide stop: ${pct.toFixed(1)}% of the price. A points stop that suits an index can be far too wide for a share; the core refuses more than 10%.`}
          </AlertDescription>
        </Alert>
      ) : null}
    </>
  );
}

function FuturesFields({ form, errors, set }: { form: FormState; errors: Errors; set: SetFn }) {
  return (
    <>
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
      {form.signalMode === "v3_long_short_exit" ? null : (
      <>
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
      </>
      )}

    </>
  );
}

/** Simple-UX — the futures fields with sensible automatic defaults (under "More settings"). */
function FuturesAdvancedFields({ form, errors, set }: { form: FormState; errors: Errors; set: SetFn }) {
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
      <fieldset className="flex flex-col gap-3" aria-describedby="fut-bandref-help" data-invalid={errors.bandRef ? true : undefined}>
        <legend className="text-sm font-medium">Which price does your TradingView chart show?</legend>
        <p id="fut-bandref-help" className="text-sm text-muted-foreground">
          The alert's price is checked against this before trading. A continuous ticker like NIFTY1! is the near-month future.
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

/** MCX M8 — the fields of a commodity future (MCX): the commodity, lots, the band (no spot), exits, roll days. */
function McxFields({
  form,
  errors,
  set,
  specs,
  loading,
  spec,
  creating,
  blockDays,
}: {
  form: FormState;
  errors: Errors;
  set: SetFn;
  specs: readonly CoreMcxSpec[] | null;
  loading: boolean;
  spec: CoreMcxSpec | null;
  creating: boolean;
  blockDays: number;
}) {
  const groups = (["energy", "bullion", "base_metal"] as const).map((g) => ({ g, items: (specs ?? []).filter((s) => s.group === g) }));
  const roll = Number(form.rollDays);
  return (
    <>
      <Field data-invalid={errors.underlying ? true : undefined}>
        <FieldLabel id="mcx-underlying-label">Commodity</FieldLabel>
        {loading ? (
          <Skeleton className="h-9 w-full" />
        ) : specs === null ? (
          <FieldDescription>The MCX commodity list could not be loaded.</FieldDescription>
        ) : (
          <div className="flex flex-col gap-2">
            {groups.map(({ g, items }) =>
              items.length === 0 ? null : (
                <div key={g} className="flex flex-col gap-1">
                  <span className="text-xs text-muted-foreground">{MCX_GROUP_LABELS[g]}</span>
                  <ToggleGroup
                    type="single"
                    variant="outline"
                    value={form.underlying}
                    disabled={!creating}
                    onValueChange={(v) => {
                      if (!v) return;
                      set("underlying", v);
                      // A new symbol follows the commodity with its front-month ticker unless one was typed for it.
                      const t = parseMcxTicker(form.symbol);
                      if (creating && (!t || t.root !== v)) set("symbol", continuousTicker(v));
                    }}
                    aria-labelledby="mcx-underlying-label"
                    className="flex-wrap"
                  >
                    {items.map((s) => (
                      <ToggleGroupItem key={s.underlying} value={s.underlying}>
                        {s.underlying}
                      </ToggleGroupItem>
                    ))}
                  </ToggleGroup>
                </div>
              ),
            )}
          </div>
        )}
        {spec ? (
          <FieldDescription>
            {`1 lot = ${formatNumber(spec.lotSize)} ${spec.lotUnit}; a 1-point move is ${formatInr(spec.pointValuePerLot)} per lot (price is ₹ per ${spec.quotation}). ${spec.settlement === "cash" ? "Settled in cash." : "Delivered at expiry: never held into the delivery period."}`}
          </FieldDescription>
        ) : null}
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
          help={spec ? `Every trade uses this many lots (MCX allows up to ${formatNumber(spec.maxLotsPerOrder)} per order).` : "Every trade uses this many lots."}
          onChange={(v) => set("lots", v)}
        />
        <Field>
          <FieldLabel id="fut-holding-label">Holding</FieldLabel>
          <ToggleGroup type="single" variant="outline" value="MIS" aria-labelledby="fut-holding-label">
            <ToggleGroupItem value="MIS">Intraday (MIS)</ToggleGroupItem>
            <ToggleGroupItem value="NRML" disabled aria-describedby="mcx-nrml-why">
              Carry-forward (NRML)
            </ToggleGroupItem>
          </ToggleGroup>
          <FieldDescription id="mcx-nrml-why">MCX trades are intraday only: squared off the same evening.</FieldDescription>
        </Field>
      </div>

      <fieldset className="flex flex-col gap-3" aria-describedby="mcx-bandref-help" data-invalid={errors.bandRef ? true : undefined}>
        <legend className="text-sm font-medium">Which price does your TradingView chart show?</legend>
        <p id="mcx-bandref-help" className="text-sm text-muted-foreground">
          The alert&apos;s price is checked against this before trading. Required — there is no default. A commodity has no spot price.
        </p>
        <div className="grid gap-2">
          {MCX_BAND_REF_OPTIONS.map((o) => (
            <label
              key={o.value}
              className="flex cursor-pointer gap-3 rounded-xl border p-3 transition-colors has-[:checked]:border-primary has-[:checked]:bg-primary/10"
            >
              <input
                type="radio"
                name="mcx-band-ref"
                value={o.value}
                className="mt-1 accent-current"
                checked={form.bandRef === o.value}
                aria-invalid={errors.bandRef ? true : undefined}
                onChange={() => set("bandRef", o.value)}
              />
              <span className="flex flex-col">
                <span className="text-sm font-medium">{o.label}</span>
                <span className="text-xs text-muted-foreground">{o.help}</span>
              </span>
            </label>
          ))}
        </div>
        {errors.bandRef ? <FieldError>{errors.bandRef}</FieldError> : null}
      </fieldset>

      {form.signalMode === "v3_long_short_exit" ? null : (
        <>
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
              <ToggleGroupItem value="points">Price points</ToggleGroupItem>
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
        </>
      )}

      <NumberField
        id="fut-roll-days"
        label="Move to next month's contract (trading days)"
        value={form.rollDays}
        error={errors.rollDays}
        step={1}
        min={1}
        inputMode="numeric"
        help={
          spec && Number.isInteger(roll) && roll >= 1
            ? rollText(spec, roll, blockDays)
            : "Trading days before expiry (crude, natural gas) or before Angel's pre-delivery block (gold, silver, metals). At least 1."
        }
        onChange={(v) => set("rollDays", v)}
      />
    </>
  );
}

/** MCX M8 — the band references a commodity can use (no spot). */
const MCX_BAND_REF_OPTIONS: ReadonlyArray<{ value: "chart_contract" | "traded"; label: string; help: string }> = [
  { value: "chart_contract", label: "The chart's contract", help: "Your chart is the continuous future (e.g. CRUDEOIL1!): checked against the month the chart shows." },
  { value: "traded", label: "The traded contract", help: "Check the alert price against the exact contract we trade." },
];

interface McxOverviewData {
  specs: readonly CoreMcxSpec[] | null;
  loading: boolean;
  blockDays: number;
}

const MCX_DATA_LOADING: McxOverviewData = { specs: null, loading: true, blockDays: 5 };

/** MCX M8 — reads GET /api/mcx (the commodity table) and hands it to the dialog; mounted only for MCX. */
function McxOverviewProbe({ onChange }: { onChange: (d: McxOverviewData) => void }) {
  const q = useMcxOverview();
  const specs = q.data?.specs ?? null;
  const loading = q.isPending;
  const blockDays = q.data?.defaults.blockDaysBeforeTender ?? 5;
  useEffect(() => {
    onChange({ specs, loading, blockDays });
  }, [specs, loading, blockDays, onChange]);
  return null;
}
