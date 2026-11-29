// Edit-a-symbol dialog (Batch 5): change product / qty / SL% / target% / band%.
// v2 (L1): the product can be changed, but CNC is disabled while Short is on
// (shorts are intraday / MIS only) and the reason is shown next to it.
//
// The core's upsert is a FULL SymbolConfig (POST /api/symbols), so the form
// pre-fills from the symbol's current config and submits the whole config with
// the edited fields. Symbol + product are read-only here (changing the identity
// is out of scope for an edit). Client-side validation mirrors the core's
// validator (qty > 0 integer; percentages finite and >= 0) so an obviously bad
// value is caught before the round-trip; the core's own validation error (if any)
// is surfaced via the `error` prop.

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
import type { CoreSymbol } from "@/server/core-data";
import type { SymbolConfigInput } from "@/server/core-mutations";

interface FormState {
  product: "MIS" | "CNC";
  qty: string;
  slPct: string;
  targetPct: string;
  bandLowerPct: string;
  bandUpperPct: string;
}

/** Why CNC is off-limits while Short is on (also the trader wording for the core's 400). */
export const CNC_NEEDS_SHORT_OFF = "Turn Short off first — shorts are intraday (MIS) only.";

function toForm(s: CoreSymbol): FormState {
  return {
    product: s.product,
    qty: String(s.qty),
    slPct: String(s.slPct),
    targetPct: String(s.targetPct),
    bandLowerPct: String(s.bandLowerPct),
    bandUpperPct: String(s.bandUpperPct),
  };
}

type Errors = Partial<Record<Exclude<keyof FormState, "product">, string>>;

function validate(form: FormState): Errors {
  const errors: Errors = {};
  const qty = Number(form.qty);
  if (!Number.isInteger(qty) || qty <= 0) {
    errors.qty = "Quantity must be a positive whole number.";
  }
  for (const key of ["slPct", "targetPct", "bandLowerPct", "bandUpperPct"] as const) {
    const v = Number(form[key]);
    if (!Number.isFinite(v) || v < 0) errors[key] = "Must be a number ≥ 0.";
  }
  return errors;
}

export function SymbolEditDialog({
  open,
  symbol,
  pending,
  error,
  onSubmit,
  onOpenChange,
}: {
  open: boolean;
  symbol: CoreSymbol;
  pending: boolean;
  error: string | null;
  onSubmit: (cfg: SymbolConfigInput) => void;
  onOpenChange: (open: boolean) => void;
}) {
  const [form, setForm] = useState<FormState>(() => toForm(symbol));
  const [errors, setErrors] = useState<Errors>({});

  // Re-seed the form whenever the dialog opens for a (possibly different) symbol.
  useEffect(() => {
    if (open) {
      setForm(toForm(symbol));
      setErrors({});
    }
  }, [open, symbol]);

  function set<K extends keyof FormState>(key: K, value: FormState[K]) {
    setForm((f) => ({ ...f, [key]: value }));
  }

  function handleSubmit(e: React.FormEvent) {
    e.preventDefault();
    const found = validate(form);
    setErrors(found);
    if (Object.keys(found).length > 0) return;
    onSubmit({
      symbol: symbol.symbol,
      enabled: symbol.enabled,
      product: form.product,
      qty: Number(form.qty),
      slPct: Number(form.slPct),
      targetPct: Number(form.targetPct),
      bandLowerPct: Number(form.bandLowerPct),
      bandUpperPct: Number(form.bandUpperPct),
    });
  }

  return (
    <Dialog open={open} onOpenChange={onOpenChange}>
      <DialogContent>
        <DialogHeader>
          <DialogTitle>
            Edit {symbol.symbol}{" "}
            <Badge variant="secondary" className="ml-1 align-middle">
              {symbol.product}
            </Badge>
          </DialogTitle>
          <DialogDescription>
            Update the per-symbol trading parameters. The symbol name is fixed.
          </DialogDescription>
        </DialogHeader>

        <form onSubmit={handleSubmit} noValidate>
          <FieldGroup>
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
                <ToggleGroupItem
                  value="CNC"
                  disabled={symbol.allowShort}
                  aria-describedby={symbol.allowShort ? "edit-product-why" : undefined}
                >
                  CNC (delivery)
                </ToggleGroupItem>
              </ToggleGroup>
              {symbol.allowShort ? (
                <FieldDescription id="edit-product-why">{CNC_NEEDS_SHORT_OFF}</FieldDescription>
              ) : null}
            </Field>

            <Field data-invalid={errors.qty ? true : undefined}>
              <FieldLabel htmlFor="edit-qty">Quantity (shares)</FieldLabel>
              <Input
                id="edit-qty"
                type="number"
                inputMode="numeric"
                step={1}
                min={1}
                value={form.qty}
                aria-invalid={errors.qty ? true : undefined}
                onChange={(e) => set("qty", e.target.value)}
              />
              {errors.qty ? <FieldError>{errors.qty}</FieldError> : null}
            </Field>

            <div className="grid grid-cols-1 gap-7 sm:grid-cols-2">
              <Field data-invalid={errors.slPct ? true : undefined}>
                <FieldLabel htmlFor="edit-sl">Stop-loss %</FieldLabel>
                <Input
                  id="edit-sl"
                  type="number"
                  inputMode="decimal"
                  step="0.1"
                  min={0}
                  value={form.slPct}
                  aria-invalid={errors.slPct ? true : undefined}
                  onChange={(e) => set("slPct", e.target.value)}
                />
                {errors.slPct ? <FieldError>{errors.slPct}</FieldError> : null}
              </Field>

              <Field data-invalid={errors.targetPct ? true : undefined}>
                <FieldLabel htmlFor="edit-target">Target %</FieldLabel>
                <Input
                  id="edit-target"
                  type="number"
                  inputMode="decimal"
                  step="0.1"
                  min={0}
                  value={form.targetPct}
                  aria-invalid={errors.targetPct ? true : undefined}
                  onChange={(e) => set("targetPct", e.target.value)}
                />
                {errors.targetPct ? <FieldError>{errors.targetPct}</FieldError> : null}
              </Field>

              <Field data-invalid={errors.bandLowerPct ? true : undefined}>
                <FieldLabel htmlFor="edit-band-lower">Price band − %</FieldLabel>
                <Input
                  id="edit-band-lower"
                  type="number"
                  inputMode="decimal"
                  step="0.1"
                  min={0}
                  value={form.bandLowerPct}
                  aria-invalid={errors.bandLowerPct ? true : undefined}
                  onChange={(e) => set("bandLowerPct", e.target.value)}
                />
                {errors.bandLowerPct ? <FieldError>{errors.bandLowerPct}</FieldError> : null}
              </Field>

              <Field data-invalid={errors.bandUpperPct ? true : undefined}>
                <FieldLabel htmlFor="edit-band-upper">Price band + %</FieldLabel>
                <Input
                  id="edit-band-upper"
                  type="number"
                  inputMode="decimal"
                  step="0.1"
                  min={0}
                  value={form.bandUpperPct}
                  aria-invalid={errors.bandUpperPct ? true : undefined}
                  onChange={(e) => set("bandUpperPct", e.target.value)}
                />
                {errors.bandUpperPct ? <FieldError>{errors.bandUpperPct}</FieldError> : null}
              </Field>
            </div>

            <FieldDescription>
              Changes take effect on the symbol's next entry signal.
            </FieldDescription>

            {error ? (
              <Alert variant="destructive">
                <AlertDescription>{error}</AlertDescription>
              </Alert>
            ) : null}
          </FieldGroup>

          <DialogFooter className="mt-6">
            <Button
              type="button"
              variant="outline"
              disabled={pending}
              onClick={() => onOpenChange(false)}
            >
              Cancel
            </Button>
            <Button type="submit" disabled={pending}>
              {pending ? <Spinner data-icon="inline-start" /> : null}
              Save changes
            </Button>
          </DialogFooter>
        </form>
      </DialogContent>
    </Dialog>
  );
}
