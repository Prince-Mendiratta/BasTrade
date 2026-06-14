// Global settings view (interactive — Batch 5.2). Edits the global rules
// (max-open, daily-loss, trading window, webhook secret) and the two safety
// toggles (global paper mode + kill switch). Mirrors GET /api/settings
// (redactedSettings): the webhook secret is NEVER shown — the field is empty and
// only sent when the operator types a NEW one.
//
// Presentational: the route owns the mutation hooks + the confirm modals for the
// two dangerous toggle directions (kill-switch OFF = disarm; global-paper OFF =
// go live). This view just reflects state and emits request callbacks.

import { useEffect, useState } from "react";
import { KeyRound, ShieldCheck, ShieldAlert } from "lucide-react";
import type { CoreSettings } from "@/server/core-data";
import type { SettingsPatchInput } from "@/server/core-mutations";
import { Card, CardContent, CardDescription, CardHeader, CardTitle } from "@/components/ui/card";
import { Alert, AlertDescription } from "@/components/ui/alert";
import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import { Switch } from "@/components/ui/switch";
import {
  Field,
  FieldDescription,
  FieldError,
  FieldGroup,
  FieldLabel,
} from "@/components/ui/field";
import { Spinner } from "@/components/ui/spinner";
import { cn } from "@/lib/utils";
import { formatInr } from "@/lib/format";

const HHMM_RE = /^([01][0-9]|2[0-3]):[0-5][0-9]$/;

interface RulesForm {
  maxOpenPositions: string;
  maxDailyLoss: string;
  tradingStart: string;
  tradingEnd: string;
  webhookSecret: string;
}

function toForm(s: CoreSettings): RulesForm {
  return {
    maxOpenPositions: String(s.maxOpenPositions),
    maxDailyLoss: String(s.maxDailyLoss),
    tradingStart: s.tradingStart,
    tradingEnd: s.tradingEnd,
    webhookSecret: "",
  };
}

type RuleErrors = Partial<Record<keyof RulesForm, string>>;

function validate(form: RulesForm): RuleErrors {
  const errors: RuleErrors = {};
  const maxOpen = Number(form.maxOpenPositions);
  if (!Number.isInteger(maxOpen) || maxOpen <= 0) {
    errors.maxOpenPositions = "Must be a positive whole number.";
  }
  const loss = Number(form.maxDailyLoss);
  if (!Number.isFinite(loss) || loss < 0) errors.maxDailyLoss = "Must be a number ≥ 0.";
  if (!HHMM_RE.test(form.tradingStart)) errors.tradingStart = "Use HH:MM (24h).";
  if (!HHMM_RE.test(form.tradingEnd)) errors.tradingEnd = "Use HH:MM (24h).";
  // webhookSecret is optional: empty = leave unchanged. A non-empty value is fine.
  return errors;
}

export interface SettingsViewProps {
  settings: CoreSettings;
  savingRules: boolean;
  rulesError: string | null;
  togglingPaper: boolean;
  togglingKill: boolean;
  onSaveRules: (patch: SettingsPatchInput) => void;
  onToggleGlobalPaper: (next: boolean) => void;
  onToggleKillSwitch: (next: boolean) => void;
}

export function SettingsView({
  settings,
  savingRules,
  rulesError,
  togglingPaper,
  togglingKill,
  onSaveRules,
  onToggleGlobalPaper,
  onToggleKillSwitch,
}: SettingsViewProps) {
  const [form, setForm] = useState<RulesForm>(() => toForm(settings));
  const [errors, setErrors] = useState<RuleErrors>({});

  // Re-seed when the underlying settings change (e.g. after a refetch), but keep
  // the secret field empty (we never echo the redacted secret).
  useEffect(() => {
    setForm(toForm(settings));
    setErrors({});
  }, [settings]);

  function set<K extends keyof RulesForm>(key: K, value: string) {
    setForm((f) => ({ ...f, [key]: value }));
  }

  function handleSubmit(e: React.FormEvent) {
    e.preventDefault();
    const found = validate(form);
    setErrors(found);
    if (Object.keys(found).length > 0) return;
    const patch: SettingsPatchInput = {
      maxOpenPositions: Number(form.maxOpenPositions),
      maxDailyLoss: Number(form.maxDailyLoss),
      tradingStart: form.tradingStart,
      tradingEnd: form.tradingEnd,
    };
    // Only send a NEW webhook secret if the operator typed one (don't clobber).
    if (form.webhookSecret.length > 0) patch.webhookSecret = form.webhookSecret;
    onSaveRules(patch);
  }

  return (
    <div className="grid gap-6 lg:grid-cols-2">
      <Card>
        <CardHeader>
          <CardTitle className="text-base">Risk rules</CardTitle>
          <CardDescription>Global gauntlet limits.</CardDescription>
        </CardHeader>
        <CardContent>
          <form onSubmit={handleSubmit} noValidate>
            <FieldGroup>
              <div className="grid grid-cols-1 gap-7 sm:grid-cols-2">
                <Field data-invalid={errors.maxOpenPositions ? true : undefined}>
                  <FieldLabel htmlFor="max-open">Max open positions</FieldLabel>
                  <Input
                    id="max-open"
                    type="number"
                    inputMode="numeric"
                    step={1}
                    min={1}
                    value={form.maxOpenPositions}
                    aria-invalid={errors.maxOpenPositions ? true : undefined}
                    onChange={(e) => set("maxOpenPositions", e.target.value)}
                  />
                  {errors.maxOpenPositions ? <FieldError>{errors.maxOpenPositions}</FieldError> : null}
                </Field>

                <Field data-invalid={errors.maxDailyLoss ? true : undefined}>
                  <FieldLabel htmlFor="daily-loss">Daily max-loss (₹)</FieldLabel>
                  <Input
                    id="daily-loss"
                    type="number"
                    inputMode="numeric"
                    step={100}
                    min={0}
                    value={form.maxDailyLoss}
                    aria-invalid={errors.maxDailyLoss ? true : undefined}
                    onChange={(e) => set("maxDailyLoss", e.target.value)}
                  />
                  <FieldDescription>0 = off.</FieldDescription>
                  {errors.maxDailyLoss ? <FieldError>{errors.maxDailyLoss}</FieldError> : null}
                </Field>

                <Field data-invalid={errors.tradingStart ? true : undefined}>
                  <FieldLabel htmlFor="trading-start">Trading start</FieldLabel>
                  <Input
                    id="trading-start"
                    type="time"
                    value={form.tradingStart}
                    aria-invalid={errors.tradingStart ? true : undefined}
                    onChange={(e) => set("tradingStart", e.target.value)}
                  />
                  {errors.tradingStart ? <FieldError>{errors.tradingStart}</FieldError> : null}
                </Field>

                <Field data-invalid={errors.tradingEnd ? true : undefined}>
                  <FieldLabel htmlFor="trading-end">Trading end</FieldLabel>
                  <Input
                    id="trading-end"
                    type="time"
                    value={form.tradingEnd}
                    aria-invalid={errors.tradingEnd ? true : undefined}
                    onChange={(e) => set("tradingEnd", e.target.value)}
                  />
                  {errors.tradingEnd ? <FieldError>{errors.tradingEnd}</FieldError> : null}
                </Field>
              </div>

              <Field>
                <FieldLabel htmlFor="webhook-secret">Webhook secret</FieldLabel>
                <Input
                  id="webhook-secret"
                  type="password"
                  autoComplete="off"
                  placeholder={
                    settings.webhookSecretSet
                      ? "•••••••• (configured — type to replace)"
                      : "Not set — enter a secret"
                  }
                  value={form.webhookSecret}
                  onChange={(e) => set("webhookSecret", e.target.value)}
                />
                <FieldDescription>
                  {settings.webhookSecretSet
                    ? "A secret is already set. Leave blank to keep it; type a new value to replace it."
                    : "No secret is set. Enter one to gate the webhook."}
                </FieldDescription>
              </Field>

              <div className="grid gap-1 text-sm text-muted-foreground">
                <div className="flex items-center justify-between">
                  <span>Live capital cap (set on Setup)</span>
                  <span className="tabular-nums">{formatInr(settings.totalCapital)}</span>
                </div>
                <div className="flex items-center justify-between">
                  <span>Paper capital cap (set on Setup)</span>
                  <span className="tabular-nums">{formatInr(settings.paperTotalCapital)}</span>
                </div>
              </div>

              {rulesError ? (
                <Alert variant="destructive">
                  <AlertDescription>{rulesError}</AlertDescription>
                </Alert>
              ) : null}

              <div className="flex justify-end">
                <Button type="submit" disabled={savingRules}>
                  {savingRules ? <Spinner data-icon="inline-start" /> : null}
                  Save rules
                </Button>
              </div>
            </FieldGroup>
          </form>
        </CardContent>
      </Card>

      <Card>
        <CardHeader>
          <CardTitle className="text-base">Safety &amp; routing</CardTitle>
          <CardDescription>Mode and kill-switch. Changes apply on the next signal.</CardDescription>
        </CardHeader>
        <CardContent className="flex flex-col gap-1">
          <ToggleRow
            id="global-paper-switch"
            label="Global paper mode"
            description={
              settings.globalPaperMode
                ? "On — every symbol routes to paper (no real orders)."
                : "Off — LIVE armed. Symbols not flagged paper trade real money."
            }
            ariaLabel="Global paper mode"
            checked={settings.globalPaperMode}
            disabled={togglingPaper}
            onCheckedChange={(next) => onToggleGlobalPaper(next)}
          />

          <ToggleRow
            id="kill-switch-switch"
            label="Kill switch"
            description={
              settings.killSwitch
                ? "Armed — trading allowed."
                : "Disarmed — all new entries are blocked."
            }
            ariaLabel="Kill switch"
            checked={settings.killSwitch}
            disabled={togglingKill}
            icon={
              settings.killSwitch ? (
                <ShieldCheck className="size-4 text-profit" aria-hidden="true" />
              ) : (
                <ShieldAlert className="size-4 text-loss" aria-hidden="true" />
              )
            }
            onCheckedChange={(next) => onToggleKillSwitch(next)}
          />

          <div className="mt-3 flex items-center justify-between gap-4 border-t border-border/60 pt-3 text-sm">
            <span className="inline-flex items-center gap-1.5 text-muted-foreground">
              <KeyRound className="size-4" aria-hidden="true" />
              Webhook secret
            </span>
            <span
              className={cn(
                "text-sm font-medium",
                settings.webhookSecretSet ? "text-profit" : "text-loss",
              )}
            >
              {settings.webhookSecretSet ? "Configured" : "Not set"}
            </span>
          </div>
        </CardContent>
      </Card>
    </div>
  );
}

function ToggleRow({
  id,
  label,
  description,
  ariaLabel,
  checked,
  disabled,
  icon,
  onCheckedChange,
}: {
  id: string;
  label: string;
  description: string;
  ariaLabel: string;
  checked: boolean;
  disabled: boolean;
  icon?: React.ReactNode;
  onCheckedChange: (next: boolean) => void;
}) {
  return (
    <div className="flex items-center justify-between gap-4 border-b border-border/60 py-3 last:border-0">
      <div className="flex flex-col gap-0.5">
        <label htmlFor={id} className="inline-flex items-center gap-1.5 text-sm font-medium">
          {icon}
          {label}
        </label>
        <span className="text-xs text-muted-foreground">{description}</span>
      </div>
      <Switch
        id={id}
        aria-label={ariaLabel}
        checked={checked}
        disabled={disabled}
        onCheckedChange={onCheckedChange}
      />
    </div>
  );
}
