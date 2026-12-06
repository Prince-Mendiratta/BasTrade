// Settings → Money & risk (Simple-UX): the capital, the futures margin budget, the loss limits and the
// position cap, on ONE form. Standing values: nothing here is typed again each morning (Start the day
// on Today confirms the live capital from them in one click; paper confirms itself).

import { useEffect, useState } from "react";
import { CircleAlert, CircleCheck } from "lucide-react";
import type { CoreFuturesSettings, CoreSettings } from "@/server/core-data";
import type { FuturesSettingsPatch, SettingsPatchInput } from "@/server/core-mutations";
import { Card, CardContent, CardDescription, CardHeader, CardTitle } from "@/components/ui/card";
import { Alert, AlertDescription } from "@/components/ui/alert";
import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import { Field, FieldDescription, FieldError, FieldLabel } from "@/components/ui/field";
import { Spinner } from "@/components/ui/spinner";
import { futuresOffReasons } from "@/lib/futures";
import { moneyFormOf, parseMoneyForm, type MoneyErrors, type MoneyForm } from "@/lib/money-risk";

export interface MoneyRiskFormProps {
  settings: CoreSettings;
  futures: CoreFuturesSettings;
  /** The futures margin budget in force today (status.futMarginBudget). */
  futMarginBudgetInForce: number | null;
  /** Any futures symbol is enabled (shows the futures on/off line). */
  tradesFutures: boolean;
  saving: boolean;
  error: string | null;
  onSave: (patch: { settings: SettingsPatchInput; futures: FuturesSettingsPatch }) => void;
}

const FIELDS: ReadonlyArray<{ key: keyof MoneyForm; label: string; help: string; unit: "₹" | null; placeholder?: string }> = [
  { key: "paperTotalCapital", label: "Paper capital", help: "Pretend money for paper trades. Confirmed automatically every day.", unit: "₹", placeholder: "e.g. 5,00,000" },
  { key: "totalCapital", label: "Live capital", help: "The real money BasTrade may use. Start the day confirms it each morning in one click.", unit: "₹", placeholder: "Not set" },
  { key: "futMarginBudgetStanding", label: "Futures margin budget", help: "The most margin all open futures trades may use at once. Used every day.", unit: "₹", placeholder: "e.g. 4,00,000 (not set)" },
  { key: "maxRiskPerTrade", label: "Max loss per futures trade", help: "A futures trade is skipped if its loss at the stop-loss would be more than this.", unit: "₹", placeholder: "e.g. 7,000 (not set)" },
  { key: "maxDailyLoss", label: "Daily loss limit", help: "Trading stops for the day after this much loss. 0 turns it off (futures need it on).", unit: "₹" },
  { key: "maxOpenPositions", label: "Max open positions", help: "Across all symbols, paper and live together.", unit: null },
];

export function MoneyRiskForm(p: MoneyRiskFormProps) {
  const [form, setForm] = useState<MoneyForm>(() => moneyFormOf(p.settings, p.futures));
  const [errors, setErrors] = useState<MoneyErrors>({});
  const [nothing, setNothing] = useState(false);

  useEffect(() => {
    setForm(moneyFormOf(p.settings, p.futures));
    setErrors({});
  }, [p.settings, p.futures]);

  function submit(e: React.FormEvent) {
    e.preventDefault();
    setNothing(false);
    const r = parseMoneyForm(form, p.settings, p.futures);
    setErrors(r.errors);
    if (Object.keys(r.errors).length > 0) return;
    if (Object.keys(r.settings).length === 0 && Object.keys(r.futures).length === 0) {
      setNothing(true);
      return;
    }
    p.onSave({ settings: r.settings, futures: r.futures });
  }

  const off = futuresOffReasons(p.futures, { futMarginBudget: p.futMarginBudgetInForce, maxDailyLoss: p.settings.maxDailyLoss });

  return (
    <Card>
      <CardHeader>
        <CardTitle className="text-base">Money &amp; risk</CardTitle>
        <CardDescription>Saved once, used every day.</CardDescription>
      </CardHeader>
      <CardContent>
        <form onSubmit={submit} noValidate aria-label="Money and risk" className="flex flex-col gap-6">
          <div className="grid grid-cols-1 gap-x-8 gap-y-6 sm:grid-cols-2">
            {FIELDS.map((f) => {
              const id = `money-${f.key}`;
              const err = errors[f.key];
              return (
                <Field key={f.key} data-invalid={err ? true : undefined}>
                  <FieldLabel htmlFor={id}>
                    {f.label}
                    {f.unit ? <span className="font-normal text-muted-foreground"> ({f.unit})</span> : null}
                  </FieldLabel>
                  <Input
                    id={id}
                    inputMode="numeric"
                    placeholder={f.placeholder}
                    value={form[f.key]}
                    aria-invalid={err ? true : undefined}
                    aria-describedby={`${id}-help`}
                    onChange={(e) => setForm((x) => ({ ...x, [f.key]: e.target.value }))}
                  />
                  <FieldDescription id={`${id}-help`}>{f.help}</FieldDescription>
                  {err ? <FieldError>{err}</FieldError> : null}
                </Field>
              );
            })}
          </div>

          {p.tradesFutures ? (
            off.length > 0 ? (
              <p role="status" className="flex items-start gap-2 text-sm">
                <CircleAlert className="mt-0.5 size-4 shrink-0 text-warning-foreground dark:text-warning" aria-hidden="true" />
                <span>
                  <span className="font-medium">Futures are off.</span> Still to set: {off.join("; ")}. The leverage cap and entry times are under Advanced.
                </span>
              </p>
            ) : (
              <p role="status" className="flex items-center gap-2 text-sm text-profit">
                <CircleCheck className="size-4 shrink-0" aria-hidden="true" />
                Futures are on.
              </p>
            )
          ) : null}

          {p.error ? (
            <Alert variant="destructive">
              <AlertDescription>{p.error}</AlertDescription>
            </Alert>
          ) : null}
          {nothing ? <p className="text-sm text-muted-foreground">Nothing changed.</p> : null}
          <div className="flex justify-end">
            <Button type="submit" disabled={p.saving}>
              {p.saving ? <Spinner data-icon="inline-start" /> : null}
              Save money &amp; risk
            </Button>
          </div>
        </form>
      </CardContent>
    </Card>
  );
}
