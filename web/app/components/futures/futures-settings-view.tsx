// The Futures settings page (Wave 2 F6) over GET / PUT /api/futures-settings. Every value is the
// trader's decision and starts "not set": the four risk values must be set (plus today's futures
// margin budget on Setup and a daily max-loss) before any futures trade — until then the page says
// "Futures are OFF". The order buffers and watchdog numbers fall back to the code defaults (shown
// as placeholders). Each field shows its allowed range and one line on what it does. An emptied
// field is cleared (sent as null). The core re-checks every value and its cross-field rules.

import { useEffect, useMemo, useState } from "react";
import { CircleCheck, CircleAlert } from "lucide-react";
import { Link } from "@tanstack/react-router";
import type { CoreFuturesSettings } from "@/server/core-data";
import type { FuturesSettingsPatch } from "@/server/core-mutations";
import { Card, CardContent, CardDescription, CardHeader, CardTitle } from "@/components/ui/card";
import { Alert, AlertDescription, AlertTitle } from "@/components/ui/alert";
import { Badge } from "@/components/ui/badge";
import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import { Field, FieldDescription, FieldError, FieldLabel } from "@/components/ui/field";
import { Spinner } from "@/components/ui/spinner";
import { ToggleGroup, ToggleGroupItem } from "@/components/ui/toggle-group";
import {
  FUTURES_FIELDS,
  FUTURES_GROUPS,
  futuresOffReasons,
  parseFuturesField,
  rangeText,
  type FuturesField,
  type FuturesFieldKey,
} from "@/lib/futures";
import { cn } from "@/lib/utils";

type FormState = Record<FuturesFieldKey, string>;

function toForm(s: CoreFuturesSettings): FormState {
  const out = {} as FormState;
  for (const f of FUTURES_FIELDS) {
    const v = s[f.key];
    out[f.key] = v === undefined || v === null ? "" : String(v);
  }
  return out;
}

export interface FuturesSettingsViewProps {
  settings: CoreFuturesSettings;
  /** The futures margin budget in force today (today's, else the standing one); null = none. */
  futMarginBudget: number | null;
  /** The global daily max-loss (Settings). */
  maxDailyLoss: number | null;
  saving: boolean;
  error: string | null;
  onSave: (patch: FuturesSettingsPatch) => void;
}

export function FuturesSettingsView({ settings, futMarginBudget, maxDailyLoss, saving, error, onSave }: FuturesSettingsViewProps) {
  const [form, setForm] = useState<FormState>(() => toForm(settings));
  const [errors, setErrors] = useState<Partial<Record<FuturesFieldKey, string>>>({});
  const [nothing, setNothing] = useState(false);

  useEffect(() => {
    setForm(toForm(settings));
    setErrors({});
  }, [settings]);

  const off = useMemo(() => futuresOffReasons(settings, { futMarginBudget, maxDailyLoss }), [settings, futMarginBudget, maxDailyLoss]);

  function submit(e: React.FormEvent) {
    e.preventDefault();
    setNothing(false);
    const found: Partial<Record<FuturesFieldKey, string>> = {};
    const patch: Record<string, unknown> = {};
    for (const f of FUTURES_FIELDS) {
      const parsed = parseFuturesField(f, form[f.key]);
      if ("error" in parsed) {
        found[f.key] = parsed.error;
        continue;
      }
      const before = settings[f.key] ?? null;
      if (parsed.value !== before) patch[f.key] = parsed.value;
    }
    setErrors(found);
    if (Object.keys(found).length > 0) return;
    if (Object.keys(patch).length === 0) {
      setNothing(true);
      return;
    }
    onSave(patch as FuturesSettingsPatch);
  }

  return (
    <form onSubmit={submit} noValidate aria-label="Futures settings" className="flex flex-col gap-6">
      {off.length > 0 ? (
        <Alert role="status" className="border-warning/50 bg-warning/10">
          <CircleAlert aria-hidden="true" />
          <AlertTitle>Futures are OFF until these are set</AlertTitle>
          <AlertDescription>
            <ul className="mt-1 list-disc pl-5">
              {off.map((r) => (
                <li key={r}>{r}</li>
              ))}
            </ul>
            <p className="mt-2">
              Every futures alert is skipped until then. The futures margin budget and the max loss per trade are under{" "}
              <Link to="/settings" hash="money" className="font-medium underline underline-offset-2">
                Money &amp; risk
              </Link>
              .
            </p>
          </AlertDescription>
        </Alert>
      ) : (
        <Alert role="status" className="border-profit/40 bg-profit/10">
          <CircleCheck aria-hidden="true" className="text-profit" />
          <AlertTitle>Futures are ON</AlertTitle>
          <AlertDescription>
            Every required value is set. Futures trade intraday only; carry-forward (overnight) stays off until overnight protection is built.
          </AlertDescription>
        </Alert>
      )}

      <div className="grid gap-6 lg:grid-cols-2">
        {FUTURES_GROUPS.map((g) => (
          <Card key={g.id}>
            <CardHeader>
              <CardTitle className="text-base">{g.title}</CardTitle>
              <CardDescription>{g.description}</CardDescription>
            </CardHeader>
            <CardContent className="flex flex-col gap-6">
              {g.fields.map((f) => (
                <FuturesFieldRow
                  key={f.key}
                  field={f}
                  value={form[f.key]}
                  stored={settings[f.key] !== undefined}
                  error={errors[f.key]}
                  onChange={(v) => setForm((x) => ({ ...x, [f.key]: v }))}
                />
              ))}
            </CardContent>
          </Card>
        ))}
      </div>

      {error ? (
        <Alert variant="destructive">
          <AlertDescription>{error}</AlertDescription>
        </Alert>
      ) : null}
      {nothing ? <p className="text-sm text-muted-foreground">Nothing changed.</p> : null}

      <div className="flex justify-end">
        <Button type="submit" disabled={saving}>
          {saving ? <Spinner data-icon="inline-start" /> : null}
          Save futures settings
        </Button>
      </div>
    </form>
  );
}

function FuturesFieldRow({
  field: f,
  value,
  stored,
  error,
  onChange,
}: {
  field: FuturesField;
  value: string;
  stored: boolean;
  error?: string;
  onChange: (v: string) => void;
}) {
  const id = `fut-${f.key}`;
  const range = rangeText(f);
  const status = !stored ? (
    f.required ? (
      <Badge variant="outline" className="border-warning/60 text-warning-foreground dark:text-warning">
        Not set
      </Badge>
    ) : (
      <span className="text-xs text-muted-foreground">Default {f.defaultText}</span>
    )
  ) : null;

  if (f.kind === "select") {
    return (
      <Field>
        <div className="flex items-center justify-between gap-2">
          <FieldLabel id={`${id}-label`}>{f.label}</FieldLabel>
          {status}
        </div>
        <ToggleGroup
          type="single"
          variant="outline"
          value={value === "" ? "daily" : value}
          onValueChange={(v) => {
            if (v === "daily" || v === "off") onChange(v);
          }}
          aria-labelledby={`${id}-label`}
          aria-describedby={`${id}-help`}
        >
          <ToggleGroupItem value="daily">On</ToggleGroupItem>
          <ToggleGroupItem value="off">Off</ToggleGroupItem>
        </ToggleGroup>
        <FieldDescription id={`${id}-help`}>{f.help}</FieldDescription>
      </Field>
    );
  }

  return (
    <Field data-invalid={error ? true : undefined}>
      <div className="flex items-center justify-between gap-2">
        <FieldLabel htmlFor={id}>{f.label}</FieldLabel>
        {status}
      </div>
      <div className="relative">
        <Input
          id={id}
          type={f.kind === "time" ? "time" : "number"}
          inputMode={f.kind === "int" ? "numeric" : f.kind === "number" ? "decimal" : undefined}
          step={f.step}
          min={f.kind === "time" ? "09:15" : f.min}
          max={f.max}
          placeholder={f.required ? "Not set" : `Default ${f.defaultText}`}
          value={value}
          aria-invalid={error ? true : undefined}
          aria-describedby={`${id}-help`}
          className={cn(f.unit && f.kind !== "time" && "pr-10")}
          onChange={(e) => onChange(e.target.value)}
        />
        {f.unit && f.kind !== "time" ? (
          <span aria-hidden="true" className="pointer-events-none absolute inset-y-0 right-3 flex items-center text-sm text-muted-foreground">
            {f.unit}
          </span>
        ) : null}
      </div>
      <FieldDescription id={`${id}-help`}>
        {f.help}
        {range ? <span className="mt-0.5 block text-xs">{range}. Leave empty for {f.required ? "not set" : "the default"}.</span> : null}
      </FieldDescription>
      {error ? <FieldError>{error}</FieldError> : null}
    </Field>
  );
}

/** The core's 400 for a futures setting, in the trader's words (the raw text otherwise). */
export function friendlyFuturesError(raw: string): string {
  const label = (key: string) => FUTURES_FIELDS.find((f) => f.key === key)?.label ?? key;
  const m = /^(\w+) must be (.*)$/.exec(raw);
  if (m && FUTURES_FIELDS.some((f) => f.key === m[1])) return `${label(m[1]!)}: must be ${m[2]}`;
  if (/futLastEntry .* must not be after futSquareOffTime/i.test(raw)) return "The last futures entry must be at or before the futures square-off time (Settings → Day-end times).";
  if (/LimitBufferPct|stopLimitGapPct/i.test(raw)) return `Order prices: ${raw}`;
  return raw;
}
