// Settings → Trading (Simple-UX): paper or live, trading on / paused (the kill switch), and the webhook
// secret. Presentational: the route owns the mutations and the confirm modals for the two dangerous
// directions (going live; pausing trading).

import { useState } from "react";
import { KeyRound, ShieldAlert, ShieldCheck } from "lucide-react";
import type { CoreSettings } from "@/server/core-data";
import { Card, CardContent, CardDescription, CardHeader, CardTitle } from "@/components/ui/card";
import { Alert, AlertDescription } from "@/components/ui/alert";
import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import { Switch } from "@/components/ui/switch";
import { Field, FieldDescription, FieldLabel } from "@/components/ui/field";
import { ToggleGroup, ToggleGroupItem } from "@/components/ui/toggle-group";
import { Spinner } from "@/components/ui/spinner";
import { cn } from "@/lib/utils";
import { CopyButton } from "@/components/settings/strategy-alert-panel";

export interface TradingSectionProps {
  settings: CoreSettings;
  /** Where TradingView sends alerts (shown with a copy button). */
  webhookUrl?: string;
  switchingMode: boolean;
  togglingKill: boolean;
  savingSecret: boolean;
  secretError: string | null;
  /** next = true → paper; false → live (the route confirms going live). */
  onSetPaper: (paper: boolean) => void;
  /** next = true → trading on (armed); false → paused (the route confirms). */
  onSetTradingOn: (on: boolean) => void;
  onSaveSecret: (secret: string) => void;
}

export function TradingSection(p: TradingSectionProps) {
  const { settings } = p;
  const [secret, setSecret] = useState("");
  const [secretLocal, setSecretLocal] = useState<string | null>(null);

  function saveSecret(e: React.FormEvent) {
    e.preventDefault();
    if (secret.length === 0) {
      setSecretLocal("Type the new secret first.");
      return;
    }
    setSecretLocal(null);
    p.onSaveSecret(secret);
    setSecret("");
  }

  return (
    <Card>
      <CardHeader>
        <CardTitle className="text-base">Trading</CardTitle>
        <CardDescription>Changes apply to the next alert. Open positions are not affected.</CardDescription>
      </CardHeader>
      <CardContent className="flex flex-col gap-6">
        <div className="flex flex-col gap-2 sm:flex-row sm:items-center sm:justify-between">
          <div className="flex flex-col gap-0.5">
            <span id="mode-label" className="text-sm font-medium">
              Paper or live
            </span>
            <span className="text-xs text-muted-foreground">
              {settings.globalPaperMode
                ? "Paper: every order is simulated. No real money is used."
                : "Live: symbols not set to paper trade real money."}
            </span>
          </div>
          <ToggleGroup
            type="single"
            variant="outline"
            aria-labelledby="mode-label"
            value={settings.globalPaperMode ? "paper" : "live"}
            disabled={p.switchingMode}
            onValueChange={(v) => {
              if (v === "paper" && !settings.globalPaperMode) p.onSetPaper(true);
              if (v === "live" && settings.globalPaperMode) p.onSetPaper(false);
            }}
          >
            <ToggleGroupItem value="paper">Paper</ToggleGroupItem>
            <ToggleGroupItem value="live" className="data-[state=on]:text-loss">
              Live
            </ToggleGroupItem>
          </ToggleGroup>
        </div>

        <div className="flex items-center justify-between gap-4">
          <div className="flex flex-col gap-0.5">
            <label htmlFor="trading-on-switch" className="inline-flex items-center gap-1.5 text-sm font-medium">
              {settings.killSwitch ? <ShieldCheck className="size-4 text-profit" aria-hidden="true" /> : <ShieldAlert className="size-4 text-loss" aria-hidden="true" />}
              Take new trades
            </label>
            <span className="text-xs text-muted-foreground">
              {settings.killSwitch ? "On: alerts open trades." : "Paused (kill switch): every new trade is blocked."}
            </span>
          </div>
          <Switch
            id="trading-on-switch"
            aria-label="Take new trades"
            checked={settings.killSwitch}
            disabled={p.togglingKill}
            onCheckedChange={(next) => p.onSetTradingOn(next)}
          />
        </div>

        {p.webhookUrl ? (
          <div className="flex flex-col gap-1.5">
            <span className="text-sm font-medium">Webhook URL</span>
            <div className="flex items-center justify-between gap-3 rounded-md border bg-muted/40 px-3 py-2">
              <code className="truncate font-mono text-sm">{p.webhookUrl}</code>
              <CopyButton value={p.webhookUrl} label="Copy webhook URL" />
            </div>
            <span className="text-xs text-muted-foreground">Paste it into every TradingView alert (Notifications → Webhook URL).</span>
          </div>
        ) : null}

        <form onSubmit={saveSecret} noValidate className="flex flex-col gap-2">
          <Field data-invalid={secretLocal || p.secretError ? true : undefined}>
            <FieldLabel htmlFor="webhook-secret" className="inline-flex items-center gap-1.5">
              <KeyRound className="size-4 text-muted-foreground" aria-hidden="true" />
              Webhook secret
              <span className={cn("ml-2 text-xs font-medium", settings.webhookSecretSet ? "text-profit" : "text-loss")}>
                {settings.webhookSecretSet ? "Set" : "Not set"}
              </span>
            </FieldLabel>
            <div className="flex flex-col gap-2 sm:flex-row">
              <Input
                id="webhook-secret"
                type="password"
                autoComplete="off"
                placeholder={settings.webhookSecretSet ? "Type a new secret to replace it" : "Choose a secret"}
                value={secret}
                aria-invalid={secretLocal || p.secretError ? true : undefined}
                onChange={(e) => setSecret(e.target.value)}
              />
              <Button type="submit" variant="outline" disabled={p.savingSecret || secret.length === 0}>
                {p.savingSecret ? <Spinner data-icon="inline-start" /> : null}
                Save secret
              </Button>
            </div>
            <FieldDescription>Every TradingView alert must carry it. It is never shown here; changing it means updating your alerts.</FieldDescription>
          </Field>
          {secretLocal || p.secretError ? (
            <Alert variant="destructive">
              <AlertDescription>{secretLocal ?? p.secretError}</AlertDescription>
            </Alert>
          ) : null}
        </form>
      </CardContent>
    </Card>
  );
}
