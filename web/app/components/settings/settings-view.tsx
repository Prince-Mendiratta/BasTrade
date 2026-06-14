// Global settings view (READ-ONLY in Batch 3 — editing + the kill-switch control
// land in Batch 5). Mirrors GET /api/settings (redactedSettings): the webhook
// secret is NEVER shown — only whether one is configured (webhookSecretSet).

import { KeyRound, ShieldCheck, ShieldAlert } from "lucide-react";
import type { CoreSettings } from "@/server/core-data";
import { Card, CardContent, CardDescription, CardHeader, CardTitle } from "@/components/ui/card";
import { Badge } from "@/components/ui/badge";
import { cn } from "@/lib/utils";
import { formatInr, formatNumber } from "@/lib/format";

/** A labelled read-only value row. */
function Row({ label, children }: { label: string; children: React.ReactNode }) {
  return (
    <div className="flex items-center justify-between gap-4 border-b border-border/60 py-2.5 last:border-0">
      <span className="text-sm text-muted-foreground">{label}</span>
      <span className="text-sm font-medium tabular-nums">{children}</span>
    </div>
  );
}

function StatePill({
  on,
  onText,
  offText,
  tone = "ok",
}: {
  on: boolean;
  onText: string;
  offText: string;
  /** "ok" = on is good (green); "warn" = on leans live/red. */
  tone?: "ok" | "warn";
}) {
  const live = on && tone === "warn";
  return (
    <Badge
      variant="outline"
      className={cn(
        "font-medium",
        on && tone === "ok" && "border-profit/40 text-profit",
        live && "border-loss/40 text-loss",
        !on && "border-border text-muted-foreground",
      )}
    >
      {on ? onText : offText}
    </Badge>
  );
}

export function SettingsView({ settings }: { settings: CoreSettings }) {
  return (
    <div className="grid gap-6 lg:grid-cols-2">
      <Card>
        <CardHeader>
          <CardTitle className="text-base">Risk rules</CardTitle>
          <CardDescription>Global gauntlet limits. Read-only.</CardDescription>
        </CardHeader>
        <CardContent className="pt-0">
          <Row label="Max open positions">{formatNumber(settings.maxOpenPositions)}</Row>
          <Row label="Daily max-loss">
            {settings.maxDailyLoss > 0 ? formatInr(settings.maxDailyLoss) : "Off"}
          </Row>
          <Row label="Live capital cap">{formatInr(settings.totalCapital)}</Row>
          <Row label="Paper capital cap">{formatInr(settings.paperTotalCapital)}</Row>
          <Row label="Trading window">
            {settings.tradingStart} – {settings.tradingEnd}
          </Row>
        </CardContent>
      </Card>

      <Card>
        <CardHeader>
          <CardTitle className="text-base">Safety &amp; routing</CardTitle>
          <CardDescription>Mode, kill-switch, and webhook secret.</CardDescription>
        </CardHeader>
        <CardContent className="pt-0">
          <Row label="Global paper mode">
            <StatePill
              on={settings.globalPaperMode}
              onText="On (paper everywhere)"
              offText="Off (live armed)"
              tone="ok"
            />
          </Row>
          <Row label="Kill switch">
            <span className="inline-flex items-center gap-1.5">
              {settings.killSwitch ? (
                <ShieldCheck className="size-4 text-profit" aria-hidden="true" />
              ) : (
                <ShieldAlert className="size-4 text-loss" aria-hidden="true" />
              )}
              <StatePill
                on={settings.killSwitch}
                onText="Armed"
                offText="Disarmed"
                tone="ok"
              />
            </span>
          </Row>
          <Row label="Webhook secret">
            <span className="inline-flex items-center gap-1.5">
              <KeyRound className="size-4 text-muted-foreground" aria-hidden="true" />
              <StatePill
                on={settings.webhookSecretSet}
                onText="Configured"
                offText="Not set"
                tone="ok"
              />
            </span>
          </Row>
        </CardContent>
      </Card>
    </div>
  );
}
