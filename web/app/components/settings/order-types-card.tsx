// Settings → Share order types (docs/runbooks/order-types.md): the ONE switch between "LIMIT entry +
// stop-limit" (the default; NSE refuses algo MARKET orders) and "MARKET + stop-market" (the fallback if
// Angel refuses the LIMIT / stop-limit orders), plus the LIMIT buffers and the entry time limit. Over the
// core's GET / PUT /api/order-settings: re-read on every order, so a switch needs no restart. The switch
// applies at once (the page confirms it); positions already open keep their order types.

import { useEffect, useState } from "react";
import { ListOrdered } from "lucide-react";
import type { CoreOrderSettings, EquityOrderPolicy } from "@/server/core-data";
import type { OrderSettingsPatch } from "@/server/core-mutations";
import { Card, CardContent, CardDescription, CardHeader, CardTitle } from "@/components/ui/card";
import { Alert, AlertDescription } from "@/components/ui/alert";
import { Badge } from "@/components/ui/badge";
import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import { Field, FieldDescription, FieldError, FieldLabel } from "@/components/ui/field";
import { Spinner } from "@/components/ui/spinner";
import { ORDER_FIELDS, ORDER_POLICY_LABELS, orderRangeText, parseOrderField, type OrderFieldKey } from "@/lib/order-types";
import { cn } from "@/lib/utils";

type FormState = Record<OrderFieldKey, string>;

function toForm(s: CoreOrderSettings["settings"]): FormState {
  const out = {} as FormState;
  for (const f of ORDER_FIELDS) out[f.key] = s[f.key] === undefined ? "" : String(s[f.key]);
  return out;
}

export interface OrderTypesCardProps {
  /** null: the core does not offer the order settings (an older core). */
  data: CoreOrderSettings | null;
  saving: boolean;
  switching: boolean;
  error: string | null;
  onSave: (patch: OrderSettingsPatch) => void;
  /** Ask to switch the order types (the page confirms). */
  onSwitch: (to: EquityOrderPolicy) => void;
}

export function OrderTypesCard({ data, saving, switching, error, onSave, onSwitch }: OrderTypesCardProps) {
  const [form, setForm] = useState<FormState>(() => toForm(data?.settings ?? {}));
  const [errors, setErrors] = useState<Partial<Record<OrderFieldKey, string>>>({});
  const [nothing, setNothing] = useState(false);

  useEffect(() => {
    setForm(toForm(data?.settings ?? {}));
    setErrors({});
  }, [data]);

  if (!data) {
    return (
      <Card className="lg:col-span-2" role="region" aria-label="Share order types">
        <CardHeader>
          <CardTitle className="text-base">Share order types</CardTitle>
          <CardDescription>This core does not report its order types.</CardDescription>
        </CardHeader>
      </Card>
    );
  }
  const current = data.effective.orderPolicy;

  function submit(e: React.FormEvent) {
    e.preventDefault();
    setNothing(false);
    const found: Partial<Record<OrderFieldKey, string>> = {};
    const patch: Record<string, unknown> = {};
    for (const f of ORDER_FIELDS) {
      const parsed = parseOrderField(f, form[f.key]);
      if ("error" in parsed) {
        found[f.key] = parsed.error;
        continue;
      }
      if (parsed.value !== (data!.settings[f.key] ?? null)) patch[f.key] = parsed.value;
    }
    setErrors(found);
    if (Object.keys(found).length > 0) return;
    if (Object.keys(patch).length === 0) {
      setNothing(true);
      return;
    }
    onSave(patch as OrderSettingsPatch);
  }

  return (
    <Card className="lg:col-span-2" role="region" aria-label="Share order types">
      <CardHeader>
        <CardTitle className="flex items-center gap-2 text-base">
          <ListOrdered className="size-4 text-muted-foreground" aria-hidden="true" />
          Share order types
        </CardTitle>
        <CardDescription>
          How share (equity) trades are sent to Angel. Index and MCX futures always use LIMIT and stop-limit. A switch applies to trades
          opened after it, with no restart.
        </CardDescription>
      </CardHeader>
      <CardContent>
        <form onSubmit={submit} noValidate aria-label="Share order types form" className="flex flex-col gap-6">
          <fieldset className="flex flex-col gap-2">
            <legend className="mb-1 text-sm font-medium">Order types in use</legend>
            {(["limit_sll", "market_slm"] as const).map((p) => (
              <label
                key={p}
                className={cn(
                  "flex cursor-pointer items-start gap-3 rounded-xl border p-3 transition-colors",
                  current === p && "border-primary bg-primary/10",
                  switching && "cursor-wait opacity-70",
                )}
              >
                <input
                  type="radio"
                  name="order-policy"
                  value={p}
                  className="mt-1 accent-current"
                  checked={current === p}
                  disabled={switching}
                  onChange={() => {
                    if (p !== current) onSwitch(p);
                  }}
                />
                <span className="flex flex-col">
                  <span className="flex items-center gap-2 text-sm font-medium">
                    {ORDER_POLICY_LABELS[p].label}
                    {current === p ? (
                      <Badge variant="outline" className="border-profit/40 text-profit">
                        In use
                      </Badge>
                    ) : null}
                  </span>
                  <span className="text-xs text-muted-foreground">{ORDER_POLICY_LABELS[p].help}</span>
                </span>
              </label>
            ))}
          </fieldset>

          <div className={cn("grid gap-6 sm:grid-cols-2", current === "market_slm" && "opacity-70")}>
            {ORDER_FIELDS.map((f) => {
              const id = `order-${f.key}`;
              return (
                <Field key={f.key} data-invalid={errors[f.key] ? true : undefined}>
                  <div className="flex items-center justify-between gap-2">
                    <FieldLabel htmlFor={id}>{f.label}</FieldLabel>
                    {data.settings[f.key] === undefined ? <span className="text-xs text-muted-foreground">Default {f.defaultText}</span> : null}
                  </div>
                  <div className="relative">
                    <Input
                      id={id}
                      type="number"
                      inputMode="decimal"
                      step={f.step}
                      placeholder={`Default ${f.defaultText}`}
                      value={form[f.key]}
                      aria-invalid={errors[f.key] ? true : undefined}
                      aria-describedby={`${id}-help`}
                      className="pr-10"
                      onChange={(e) => setForm((x) => ({ ...x, [f.key]: e.target.value }))}
                    />
                    <span aria-hidden="true" className="pointer-events-none absolute inset-y-0 right-3 flex items-center text-sm text-muted-foreground">
                      {f.unit}
                    </span>
                  </div>
                  <FieldDescription id={`${id}-help`}>
                    {f.help}
                    <span className="mt-0.5 block text-xs">{orderRangeText(f)}. Leave empty for the default.</span>
                  </FieldDescription>
                  {errors[f.key] ? <FieldError>{errors[f.key]}</FieldError> : null}
                </Field>
              );
            })}
          </div>
          {current === "market_slm" ? (
            <p className="text-xs text-muted-foreground">These apply when LIMIT + stop-limit is in use (the time limit applies to LIMIT entries only).</p>
          ) : null}

          {error ? (
            <Alert variant="destructive">
              <AlertDescription>{error}</AlertDescription>
            </Alert>
          ) : null}
          {nothing ? <p className="text-sm text-muted-foreground">Nothing changed.</p> : null}

          <div className="flex justify-end">
            <Button type="submit" disabled={saving}>
              {saving ? <Spinner data-icon="inline-start" /> : null}
              Save order prices
            </Button>
          </div>
        </form>
      </CardContent>
    </Card>
  );
}
