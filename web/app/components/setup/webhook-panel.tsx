// Read-only TradingView wiring panel (Batch 5.4). Shows the public webhook URL
// (Caddy routes /webhook to the core) and the alert-message JSON template the
// operator pastes into their TradingView alert. Read-only: no inputs — just the
// values and copy buttons.
//
// The alert JSON mirrors the core's Signal contract (src/engine/types.ts):
//   { secret, symbol, price, barTime, action, strategyId? }
// using TradingView's {{...}} placeholders. The `secret` is shown as a
// placeholder, never the real value (the operator fills it from Settings).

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

/** The alert-message template (TradingView placeholders preserved verbatim). */
function alertTemplate(): string {
  return JSON.stringify(
    {
      secret: "<your webhook secret>",
      symbol: "{{ticker}}",
      price: "{{close}}",
      barTime: "{{timenow}}",
      action: "BUY",
      strategyId: "ema-cross",
    },
    null,
    2,
  );
}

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
  const template = alertTemplate();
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
          <div className="flex items-center justify-between gap-3">
            <span className="text-sm font-medium">Alert message (JSON)</span>
            <CopyButton value={template} label="Copy alert message" />
          </div>
          <pre className="overflow-x-auto rounded-md border bg-muted/40 p-3 font-mono text-xs leading-relaxed">
            {template}
          </pre>
          <p className="text-xs text-muted-foreground">
            Replace <code>&lt;your webhook secret&gt;</code> with the secret from Settings and{" "}
            <code>strategyId</code> with your indicator&apos;s tag (or remove it for the default
            bucket). <code>{"{{ticker}}"}</code>, <code>{"{{close}}"}</code>, and{" "}
            <code>{"{{timenow}}"}</code> are TradingView placeholders.
          </p>
        </div>
      </CardContent>
    </Card>
  );
}
