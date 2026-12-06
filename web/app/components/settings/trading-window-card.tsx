// Settings → Advanced: the trading window (no new entry outside it). Moved from the old Risk rules card.

import { useEffect, useState } from "react";
import { Card, CardContent, CardDescription, CardHeader, CardTitle } from "@/components/ui/card";
import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import { Field, FieldError, FieldLabel } from "@/components/ui/field";
import { Spinner } from "@/components/ui/spinner";

const HHMM_RE = /^([01][0-9]|2[0-3]):[0-5][0-9]$/;

export function TradingWindowCard({
  start,
  end,
  saving,
  onSave,
}: {
  start: string;
  end: string;
  saving: boolean;
  onSave: (patch: { tradingStart?: string; tradingEnd?: string }) => void;
}) {
  const [s, setS] = useState(start);
  const [e, setE] = useState(end);
  const [err, setErr] = useState<string | null>(null);
  useEffect(() => {
    setS(start);
    setE(end);
  }, [start, end]);

  function submit(ev: React.FormEvent) {
    ev.preventDefault();
    if (!HHMM_RE.test(s) || !HHMM_RE.test(e)) return setErr("Use HH:MM (24-hour).");
    if (s >= e) return setErr("The start must be before the end.");
    setErr(null);
    const patch: { tradingStart?: string; tradingEnd?: string } = {};
    if (s !== start) patch.tradingStart = s;
    if (e !== end) patch.tradingEnd = e;
    if (Object.keys(patch).length > 0) onSave(patch);
  }

  return (
    <Card>
      <CardHeader>
        <CardTitle className="text-base">Trading hours</CardTitle>
        <CardDescription>Alerts outside these hours (IST) are skipped. The last-entry and square-off times are under Day-end times.</CardDescription>
      </CardHeader>
      <CardContent>
        <form onSubmit={submit} noValidate className="flex flex-col gap-4">
          <div className="grid grid-cols-2 gap-6">
            <Field>
              <FieldLabel htmlFor="trading-start">From</FieldLabel>
              <Input id="trading-start" type="time" value={s} onChange={(x) => setS(x.target.value)} />
            </Field>
            <Field>
              <FieldLabel htmlFor="trading-end">Until</FieldLabel>
              <Input id="trading-end" type="time" value={e} onChange={(x) => setE(x.target.value)} />
            </Field>
          </div>
          {err ? <FieldError>{err}</FieldError> : null}
          <div className="flex justify-end">
            <Button type="submit" variant="outline" disabled={saving}>
              {saving ? <Spinner data-icon="inline-start" /> : null}
              Save trading hours
            </Button>
          </div>
        </form>
      </CardContent>
    </Card>
  );
}
