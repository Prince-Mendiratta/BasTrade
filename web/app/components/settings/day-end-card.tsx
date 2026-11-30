// Day-end times (Wave 2 R3b settings, F6 screen): the last equity entry, our own intraday equity
// square-off and our own intraday futures square-off. Angel closes intraday positions itself
// (equity 15:10, F&O 15:20) and refuses orders 15:15–15:20, so ours must run first: the core caps
// the square-offs at 15:08 and 15:13 (the deadline minus a 60 s margin) and refuses anything later.
// This form checks the same caps first; the core stays the authority.

import { useEffect, useState } from "react";
import { Clock } from "lucide-react";
import { Card, CardContent, CardDescription, CardHeader, CardTitle } from "@/components/ui/card";
import { Alert, AlertDescription } from "@/components/ui/alert";
import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import { Field, FieldDescription, FieldError, FieldGroup, FieldLabel } from "@/components/ui/field";
import { Spinner } from "@/components/ui/spinner";
import { EQ_SQUAREOFF_LATEST, FUT_SQUAREOFF_LATEST, validateEodTimes, type EodTimes } from "@/lib/futures";

/** The core's proposals when a value was never stored (src/execution/eodTimes.ts). */
const DEFAULTS: EodTimes = { lastEntryTime: "14:55", squareOffTime: "15:00", futSquareOffTime: "15:10" };

export interface DayEndCardProps {
  times: Partial<EodTimes>;
  /** The stored last futures entry (Futures page) — the futures square-off must not be before it. */
  futLastEntry?: string;
  saving: boolean;
  error: string | null;
  onSave: (t: EodTimes) => void;
}

const FIELDS: ReadonlyArray<{ key: keyof EodTimes; label: string; help: string }> = [
  { key: "lastEntryTime", label: "Last equity entry", help: "No new share trade after this time. Must be before the equity square-off." },
  { key: "squareOffTime", label: "Equity square-off", help: `Intraday share positions are closed at this time. Latest ${EQ_SQUAREOFF_LATEST}.` },
  { key: "futSquareOffTime", label: "Futures square-off", help: `Intraday futures positions are closed at this time. Latest ${FUT_SQUAREOFF_LATEST}.` },
];

export function DayEndCard({ times, futLastEntry, saving, error, onSave }: DayEndCardProps) {
  const seed = (): EodTimes => ({ ...DEFAULTS, ...strip(times) });
  const [form, setForm] = useState<EodTimes>(seed);
  const [errors, setErrors] = useState<Partial<Record<keyof EodTimes, string>>>({});

  useEffect(() => {
    setForm(seed());
    setErrors({});
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [times.lastEntryTime, times.squareOffTime, times.futSquareOffTime]);

  function submit(e: React.FormEvent) {
    e.preventDefault();
    const found = validateEodTimes(form, futLastEntry);
    setErrors(found);
    if (Object.keys(found).length > 0) return;
    onSave(form);
  }

  return (
    <Card className="lg:col-span-2">
      <CardHeader>
        <CardTitle className="flex items-center gap-2 text-base">
          <Clock className="size-4 text-muted-foreground" aria-hidden="true" />
          Day-end times
        </CardTitle>
        <CardDescription>
          Angel closes intraday positions on its own — shares at 15:10 (₹20 per order) and futures at 15:20 — and refuses
          new orders from 15:15 to 15:20. Our own square-off has to finish first, so the latest you can set is{" "}
          <strong className="font-semibold text-foreground">{EQ_SQUAREOFF_LATEST}</strong> for shares and{" "}
          <strong className="font-semibold text-foreground">{FUT_SQUAREOFF_LATEST}</strong> for futures.
        </CardDescription>
      </CardHeader>
      <CardContent>
        <form onSubmit={submit} noValidate aria-label="Day-end times">
          <FieldGroup>
            <div className="grid grid-cols-1 gap-7 sm:grid-cols-3">
              {FIELDS.map((f) => (
                <Field key={f.key} data-invalid={errors[f.key] ? true : undefined}>
                  <FieldLabel htmlFor={`eod-${f.key}`}>{f.label}</FieldLabel>
                  <Input
                    id={`eod-${f.key}`}
                    type="time"
                    value={form[f.key]}
                    aria-invalid={errors[f.key] ? true : undefined}
                    aria-describedby={`eod-${f.key}-help`}
                    onChange={(e) => setForm((x) => ({ ...x, [f.key]: e.target.value }))}
                  />
                  <FieldDescription id={`eod-${f.key}-help`}>{f.help}</FieldDescription>
                  {errors[f.key] ? <FieldError>{errors[f.key]}</FieldError> : null}
                </Field>
              ))}
            </div>
            {error ? (
              <Alert variant="destructive">
                <AlertDescription>{error}</AlertDescription>
              </Alert>
            ) : null}
            <div className="flex justify-end">
              <Button type="submit" disabled={saving}>
                {saving ? <Spinner data-icon="inline-start" /> : null}
                Save day-end times
              </Button>
            </div>
          </FieldGroup>
        </form>
      </CardContent>
    </Card>
  );
}

function strip(t: Partial<EodTimes>): Partial<EodTimes> {
  const out: Partial<EodTimes> = {};
  for (const k of ["lastEntryTime", "squareOffTime", "futSquareOffTime"] as const) if (t[k]) out[k] = t[k];
  return out;
}

/** The core's 400 for a day-end time, in the trader's words (the raw text otherwise). */
export function friendlyEodError(raw: string): string {
  if (/squareOffTime must be on\/before/i.test(raw) && raw.startsWith("squareOffTime")) {
    return `The equity square-off must be ${EQ_SQUAREOFF_LATEST} or earlier — Angel squares off intraday shares at 15:10.`;
  }
  if (/futSquareOffTime must be on\/before/i.test(raw)) {
    return `The futures square-off must be ${FUT_SQUAREOFF_LATEST} or earlier — Angel refuses orders from 15:15.`;
  }
  if (/must be before Angel/i.test(raw) || /must be before 15:15/i.test(raw)) {
    return raw.startsWith("futSquareOffTime")
      ? `The futures square-off must be ${FUT_SQUAREOFF_LATEST} or earlier — Angel refuses orders from 15:15.`
      : `The equity square-off must be ${EQ_SQUAREOFF_LATEST} or earlier — Angel squares off intraday shares at 15:10.`;
  }
  if (/lastEntryTime .* must be before squareOffTime/i.test(raw)) return "The last equity entry must be before the equity square-off.";
  if (/futLastEntry .* must not be after futSquareOffTime/i.test(raw)) return "The futures square-off must be at or after the last futures entry (Futures page).";
  if (/must be on\/after 09:15/i.test(raw)) return "Day-end times must be 09:15 or later.";
  return raw;
}
