// Read-only TradingView wiring panel (Batch 5.4). Shows the public webhook URL
// (Caddy routes /webhook to the core) and the alert message the trader pastes
// into a TradingView alert. No text inputs: a choice of indicator and signal,
// the values and copy buttons.
//
// The messages come from web/app/lib/alert-templates.ts, pinned by
// web/tests/alert-templates.test.tsx to contracts/tv-alert.*.json and
// pine/scripts/s1-alerts.md. The `secret` is always a placeholder, never the
// real value.

import { useCallback, useState } from "react";
import { Webhook, Copy, Check, TriangleAlert } from "lucide-react";
import {
  Card,
  CardContent,
  CardDescription,
  CardHeader,
  CardTitle,
} from "@/components/ui/card";
import { Alert, AlertDescription } from "@/components/ui/alert";
import { Button } from "@/components/ui/button";
import { ToggleGroup, ToggleGroupItem } from "@/components/ui/toggle-group";
import {
  ALERT_INDICATORS,
  ALERT_SIGNALS,
  OTHER_STRATEGY_PLACEHOLDER,
  SECRET_PLACEHOLDER,
  SIGNAL_LABELS,
  alertMessage,
  type AlertIndicator,
  type AlertSignal,
} from "@/lib/alert-templates";

function CopyButton({ value, label }: { value: string; label: string }) {
  const [copied, setCopied] = useState(false);
  const onCopy = useCallback(() => {
    void navigator.clipboard?.writeText(value).then(
      () => {
        setCopied(true);
        setTimeout(() => setCopied(false), 1500);
      },
      () => {
        /* clipboard unavailable — no-op */
      },
    );
  }, [value]);
  return (
    <Button variant="outline" size="sm" onClick={onCopy} aria-label={label}>
      {copied ? <Check data-icon="inline-start" /> : <Copy data-icon="inline-start" />}
      {copied ? "Copied" : "Copy"}
    </Button>
  );
}

export function WebhookPanel({
  webhookUrl,
  webhookSecretSet,
}: {
  webhookUrl: string;
  webhookSecretSet: boolean;
}) {
  const [indicator, setIndicator] = useState<AlertIndicator>("kk-v9");
  const [signal, setSignal] = useState<AlertSignal>("BUY");
  const message = alertMessage(indicator, signal);
  const info = ALERT_INDICATORS.find((i) => i.id === indicator)!;
  const condition = info.conditions[signal];

  return (
    <Card>
      <CardHeader>
        <CardTitle className="flex items-center gap-2 text-base">
          <Webhook className="size-4 text-muted-foreground" aria-hidden="true" />
          TradingView webhook
        </CardTitle>
        <CardDescription>
          Point your TradingView alert&apos;s webhook URL here and paste the message below.
        </CardDescription>
      </CardHeader>
      <CardContent className="flex flex-col gap-4">
        {!webhookSecretSet ? (
          <Alert variant="destructive">
            <TriangleAlert />
            <AlertDescription>
              No webhook secret is set. Configure one under Settings before wiring the alert —
              an unset secret leaves the webhook ungated.
            </AlertDescription>
          </Alert>
        ) : null}

        <div className="flex flex-col gap-1.5">
          <span className="text-sm font-medium">Webhook URL</span>
          <div className="flex items-center justify-between gap-3 rounded-md border bg-muted/40 px-3 py-2">
            <code className="truncate font-mono text-sm">{webhookUrl}</code>
            <CopyButton value={webhookUrl} label="Copy webhook URL" />
          </div>
        </div>

        <div className="flex flex-col gap-1.5">
          <span id="alert-indicator-label" className="text-sm font-medium">
            Indicator
          </span>
          <ToggleGroup
            type="single"
            variant="outline"
            value={indicator}
            onValueChange={(v) => {
              if (ALERT_INDICATORS.some((i) => i.id === v)) setIndicator(v as AlertIndicator);
            }}
            aria-labelledby="alert-indicator-label"
            className="flex-wrap"
          >
            {ALERT_INDICATORS.map((i) => (
              <ToggleGroupItem key={i.id} value={i.id}>
                {i.label}
              </ToggleGroupItem>
            ))}
          </ToggleGroup>
        </div>

        <div className="flex flex-col gap-1.5">
          <span id="alert-signal-label" className="text-sm font-medium">
            Signal
          </span>
          <ToggleGroup
            type="single"
            variant="outline"
            value={signal}
            onValueChange={(v) => {
              if ((ALERT_SIGNALS as readonly string[]).includes(v)) setSignal(v as AlertSignal);
            }}
            aria-labelledby="alert-signal-label"
            className="flex-wrap"
          >
            {ALERT_SIGNALS.map((s) => (
              <ToggleGroupItem key={s} value={s}>
                {SIGNAL_LABELS[s]}
              </ToggleGroupItem>
            ))}
          </ToggleGroup>
        </div>

        <div className="flex flex-col gap-1.5">
          <div className="flex items-center justify-between gap-3">
            <span className="text-sm font-medium">Alert message (JSON)</span>
            <CopyButton value={message} label="Copy alert message" />
          </div>
          <pre
            data-testid="alert-message"
            className="overflow-x-auto whitespace-pre-wrap break-all rounded-md border bg-muted/40 p-3 font-mono text-xs leading-relaxed"
          >
            {message}
          </pre>
          <ul className="list-disc pl-5 text-xs text-muted-foreground">
            <li>
              Condition:{" "}
              {condition ? (
                <span className="font-medium text-foreground">{condition}</span>
              ) : (
                <span>the indicator&apos;s {signal === "EXIT" ? "exit" : signal} condition</span>
              )}
              . Trigger: <span className="font-medium text-foreground">Once Per Bar Close</span>.
            </li>
            <li>
              Replace <code>{SECRET_PLACEHOLDER}</code> with the webhook secret (ask Prince; it is never shown
              here). Keep the quote marks. Change nothing inside <code>{"{{ }}"}</code>.
            </li>
            {indicator === "other" ? (
              <li>
                Replace <code>{OTHER_STRATEGY_PLACEHOLDER}</code> with a short name for the indicator (letters,
                digits, - or _; up to 32), the same on its GO LONG, GO SHORT and EXIT alerts: an EXIT closes only a
                trade its own indicator opened.
              </li>
            ) : null}
            {signal === "EXIT" ? (
              <li>EXIT is acted on only for symbols set to &quot;Long / short / exit&quot; on Symbols; elsewhere it is ignored.</li>
            ) : null}
          </ul>
        </div>
      </CardContent>
    </Card>
  );
}
