// Settings → MCX (MCX M8): the master switch, the entry window with the RESOLVED clock times for today and
// the next US daylight-saving switch date (MCX's close moves 23:55 ↔ 23:30, and Angel's square-off and
// ours move with it), the expiry rule, the basis bound, the MCX order prices and the MCX margin budget.
//
// Every value is the trader's decision and is stored on PUT /api/futures-settings (the core checks the same
// bounds again). The switch applies at once (the page asks before turning MCX on); the rest saves with the
// button. Times come from the core (GET /api/mcx: M2's MCX calendar), so a holiday, an evening-only day or
// an option-expiry day shows the times the system will really use.

import { useEffect, useMemo, useState } from "react";
import { CircleAlert, CircleCheck, Factory } from "lucide-react";
import type { CoreFuturesSettings, CoreMcxDay, CoreMcxOverview } from "@/server/core-data";
import type { FuturesSettingsPatch } from "@/server/core-mutations";
import { Card, CardContent, CardDescription, CardHeader, CardTitle } from "@/components/ui/card";
import { Alert, AlertDescription, AlertTitle } from "@/components/ui/alert";
import { Badge } from "@/components/ui/badge";
import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import { Switch } from "@/components/ui/switch";
import { Field, FieldDescription, FieldError, FieldLabel } from "@/components/ui/field";
import { Spinner } from "@/components/ui/spinner";
import { Table, TableBody, TableCell, TableHead, TableHeader, TableRow } from "@/components/ui/table";
import {
  dayLabel,
  effectiveMcxWindow,
  MCX_DEFAULTS,
  MCX_EXPIRY_RULE,
  MCX_FIELDS,
  mcxDayNotes,
  mcxOffReasons,
  mcxRangeText,
  mcxWindowError,
  parseMcxField,
  type McxField,
  type McxFieldKey,
} from "@/lib/mcx";
import { cn } from "@/lib/utils";

type FormState = Record<McxFieldKey, string>;

function toForm(s: CoreFuturesSettings): FormState {
  const out = {} as FormState;
  for (const f of MCX_FIELDS) {
    const v = s[f.key];
    out[f.key] = v === undefined || v === null ? "" : String(v);
  }
  return out;
}

export interface McxSettingsCardProps {
  settings: CoreFuturesSettings;
  /** GET /api/mcx (null: an older core, or not loaded). */
  overview: CoreMcxOverview | null;
  maxDailyLoss: number | null;
  saving: boolean;
  /** The switch is being changed. */
  toggling: boolean;
  error: string | null;
  onSave: (patch: FuturesSettingsPatch) => void;
  /** The master switch (the page confirms turning it on). */
  onToggleEnabled: (next: boolean) => void;
}

const GROUPS: ReadonlyArray<{ title: string; keys: McxFieldKey[] }> = [
  { title: "Money", keys: ["mcxMarginBudget", "mcxMaxBasisPct"] },
  { title: "Order prices", keys: ["mcxEntryLimitBufferPct", "mcxExitLimitBufferPct", "mcxStopLimitGapPct", "mcxEntryTtlS"] },
];

export function McxSettingsCard({ settings, overview, maxDailyLoss, saving, toggling, error, onSave, onToggleEnabled }: McxSettingsCardProps) {
  const [form, setForm] = useState<FormState>(() => toForm(settings));
  const [errors, setErrors] = useState<Partial<Record<McxFieldKey | "window", string>>>({});
  const [nothing, setNothing] = useState(false);

  useEffect(() => {
    setForm(toForm(settings));
    setErrors({});
  }, [settings]);

  const enabled = settings.mcxEnabled === true;
  const off = useMemo(() => mcxOffReasons(settings, { maxDailyLoss }), [settings, maxDailyLoss]);
  const field = (k: McxFieldKey) => MCX_FIELDS.find((f) => f.key === k)!;

  function submit(e: React.FormEvent) {
    e.preventDefault();
    setNothing(false);
    const found: Partial<Record<McxFieldKey | "window", string>> = {};
    const patch: Record<string, unknown> = {};
    for (const f of MCX_FIELDS) {
      const parsed = parseMcxField(f, form[f.key]);
      if ("error" in parsed) {
        found[f.key] = parsed.error;
        continue;
      }
      if (parsed.value !== (settings[f.key] ?? null)) patch[f.key] = parsed.value;
    }
    if (!found.mcxEntryStart && !found.mcxLastEntry) {
      const w = mcxWindowError(form.mcxEntryStart.trim() || null, form.mcxLastEntry.trim() || null);
      if (w) found.mcxLastEntry = w;
    }
    setErrors(found);
    if (Object.keys(found).length > 0) return;
    if (Object.keys(patch).length === 0) {
      setNothing(true);
      return;
    }
    onSave(patch as FuturesSettingsPatch);
  }

  const trader = { entryStart: form.mcxEntryStart.trim(), lastEntry: form.mcxLastEntry.trim() };
  const defaults = overview?.defaults ?? MCX_DEFAULTS;

  return (
    <Card className="lg:col-span-2" role="region" aria-label="MCX settings">
      <CardHeader>
        <CardTitle className="flex items-center gap-2 text-base">
          <Factory className="size-4 text-muted-foreground" aria-hidden="true" />
          MCX (commodity futures)
        </CardTitle>
        <CardDescription>Crude oil, natural gas, gold, silver and metals on MCX. Intraday only: every MCX trade is closed the same evening.</CardDescription>
      </CardHeader>
      <CardContent>
        <form onSubmit={submit} noValidate aria-label="MCX settings form" className="flex flex-col gap-6">
          <div className="flex items-center justify-between gap-4 rounded-xl border p-4">
            <div className="flex flex-col gap-0.5">
              <span id="mcx-switch-label" className="text-sm font-medium">
                MCX trading
              </span>
              <span className="text-xs text-muted-foreground">
                {enabled ? "On: MCX alerts can open trades (on paper or live, as each symbol is set)." : "Off: every MCX alert is skipped."}
              </span>
            </div>
            <div className="flex items-center gap-3">
              <Badge variant="outline" className={cn("font-semibold", enabled ? "border-profit/40 text-profit" : "text-muted-foreground")}>
                {enabled ? "ON" : "OFF"}
              </Badge>
              <Switch id="mcx-enabled" aria-labelledby="mcx-switch-label" checked={enabled} disabled={toggling} onCheckedChange={(next) => onToggleEnabled(next)} />
            </div>
          </div>

          {off.length > 0 ? (
            <Alert role="status" className="border-warning/50 bg-warning/10">
              <CircleAlert aria-hidden="true" />
              <AlertTitle>MCX does not trade until these are set</AlertTitle>
              <AlertDescription>
                <ul className="mt-1 list-disc pl-5">
                  {off.map((r) => (
                    <li key={r}>{r}</li>
                  ))}
                </ul>
              </AlertDescription>
            </Alert>
          ) : (
            <Alert role="status" className="border-profit/40 bg-profit/10">
              <CircleCheck aria-hidden="true" className="text-profit" />
              <AlertTitle>MCX settings are complete</AlertTitle>
              <AlertDescription>Each MCX symbol still needs to be added and switched on (Symbols).</AlertDescription>
            </Alert>
          )}

          <section aria-label="MCX entry times" className="flex flex-col gap-4">
            <h3 className="text-sm font-semibold">Entry times</h3>
            <div className="grid gap-6 sm:grid-cols-2">
              {(["mcxEntryStart", "mcxLastEntry"] as const).map((k) => (
                <McxFieldRow key={k} field={field(k)} value={form[k]} stored={settings[k] !== undefined} error={errors[k]} onChange={(v) => setForm((x) => ({ ...x, [k]: v }))} />
              ))}
            </div>
            <ResolvedTimes overview={overview} trader={trader} defaults={defaults} />
          </section>

          <section aria-label="Expiry rule" className="flex flex-col gap-1.5">
            <h3 className="text-sm font-semibold">Expiry and roll</h3>
            <p className="text-sm text-muted-foreground">{MCX_EXPIRY_RULE}</p>
            <p className="text-xs text-muted-foreground">How many trading days ahead each symbol rolls is set on the symbol (Symbols → Edit).</p>
          </section>

          {GROUPS.map((g) => (
            <section key={g.title} aria-label={g.title} className="flex flex-col gap-4">
              <h3 className="text-sm font-semibold">{g.title}</h3>
              <div className="grid gap-6 sm:grid-cols-2">
                {g.keys.map((k) => (
                  <McxFieldRow key={k} field={field(k)} value={form[k]} stored={settings[k] !== undefined} error={errors[k]} onChange={(v) => setForm((x) => ({ ...x, [k]: v }))} />
                ))}
              </div>
            </section>
          ))}

          {error ? (
            <Alert variant="destructive">
              <AlertDescription>{error}</AlertDescription>
            </Alert>
          ) : null}
          {nothing ? <p className="text-sm text-muted-foreground">Nothing changed.</p> : null}

          <div className="flex justify-end">
            <Button type="submit" disabled={saving}>
              {saving ? <Spinner data-icon="inline-start" /> : null}
              Save MCX settings
            </Button>
          </div>
        </form>
      </CardContent>
    </Card>
  );
}

/** Today's and the next US-DST date's MCX clock times, with the (unsaved) entry window applied. */
function ResolvedTimes({
  overview,
  trader,
  defaults,
}: {
  overview: CoreMcxOverview | null;
  trader: { entryStart: string; lastEntry: string };
  defaults: { entryStart: string; lastEntry: string };
}) {
  if (!overview) return <p className="text-sm text-muted-foreground">MCX clock times are not available from the core right now.</p>;
  const cols: Array<{ id: string; title: string; day: CoreMcxDay | null; closedText: string }> = [
    { id: "today", title: overview.today ? `Today, ${dayLabel(overview.today.date)}` : "Today", day: overview.today, closedText: "MCX is closed today." },
  ];
  if (overview.nextSwitch) {
    cols.push({
      id: "switch",
      title: `From ${dayLabel(overview.nextSwitch.date)} (US clocks change)`,
      day: overview.nextSwitch.day,
      closedText: `MCX closes at ${overview.nextSwitch.close} from then.`,
    });
  }
  const view = (d: CoreMcxDay) => effectiveMcxWindow(d, trader, defaults);
  const rows: Array<{ label: string; value: (d: CoreMcxDay) => string }> = [
    { label: "MCX open", value: (d) => d.sessions.map((s) => `${s.open}–${s.close}`).join(", ") },
    { label: "New trades", value: (d) => (!d.covered ? "None (calendar not confirmed)" : view(d).noEntries ? "None" : `${view(d).entryStart}–${view(d).lastEntry}`) },
    { label: "Our square-off", value: (d) => d.squareOffAt },
    { label: "Angel's square-off", value: (d) => d.brokerCutoff },
  ];
  return (
    <div className="flex flex-col gap-2">
      <Table aria-label="MCX clock times">
        <TableHeader>
          <TableRow>
            <TableHead>IST</TableHead>
            {cols.map((c) => (
              <TableHead key={c.id}>{c.title}</TableHead>
            ))}
          </TableRow>
        </TableHeader>
        <TableBody>
          {rows.map((r) => (
            <TableRow key={r.label}>
              <TableCell className="text-muted-foreground">{r.label}</TableCell>
              {cols.map((c) => (
                <TableCell key={c.id} className="tabular-nums">
                  {c.day ? r.value(c.day) : r.label === "MCX open" ? c.closedText : "—"}
                </TableCell>
              ))}
            </TableRow>
          ))}
        </TableBody>
      </Table>
      {cols.map((c) => {
        const notes = c.day ? mcxDayNotes(c.day) : [];
        const v = c.day ? view(c.day) : null;
        if (v?.lastCapped) notes.unshift(`Your last entry is later than this day allows: new trades stop at ${v.lastEntry} (70 minutes before Angel's square-off).`);
        if (v?.startCapped) notes.unshift(`New trades cannot start before ${v.entryStart} this day.`);
        return notes.length > 0 ? (
          <ul key={c.id} className="list-disc pl-5 text-xs text-muted-foreground" aria-label={`Notes: ${c.title}`}>
            {notes.map((n) => (
              <li key={n}>
                <span className="font-medium">{c.id === "today" ? "Today" : "After the change"}:</span> {n}
              </li>
            ))}
          </ul>
        ) : null;
      })}
      <p className="text-xs text-muted-foreground">
        Our square-off runs 40 minutes before Angel&apos;s (Angel closes MCX intraday trades 15 minutes before MCX closes, or 45 minutes on an option-expiry day).
      </p>
    </div>
  );
}

function McxFieldRow({ field: f, value, stored, error, onChange }: { field: McxField; value: string; stored: boolean; error?: string; onChange: (v: string) => void }) {
  const id = `mcx-${f.key}`;
  return (
    <Field data-invalid={error ? true : undefined}>
      <div className="flex items-center justify-between gap-2">
        <FieldLabel htmlFor={id}>{f.label}</FieldLabel>
        {!stored ? (
          f.defaultText === null ? (
            <Badge variant="outline" className="border-warning/60 text-warning-foreground dark:text-warning">
              Not set
            </Badge>
          ) : (
            <span className="text-xs text-muted-foreground">Default {f.defaultText}</span>
          )
        ) : null}
      </div>
      <div className="relative">
        <Input
          id={id}
          type={f.kind === "time" ? "time" : "number"}
          inputMode={f.kind === "number" ? "decimal" : undefined}
          step={f.step}
          min={f.kind === "time" ? (f.min as string) : undefined}
          max={f.kind === "time" ? (f.max as string) : undefined}
          placeholder={f.defaultText === null ? "Not set" : `Default ${f.defaultText}`}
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
        <span className="mt-0.5 block text-xs">
          {mcxRangeText(f)}. Leave empty for {f.defaultText === null ? "not set" : "the default"}.
        </span>
      </FieldDescription>
      {error ? <FieldError>{error}</FieldError> : null}
    </Field>
  );
}
