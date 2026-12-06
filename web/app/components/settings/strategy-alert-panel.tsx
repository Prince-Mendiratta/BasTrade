// Settings → Trading: the ONE strategy alert (recommended for NIFTY; docs/specs/tradingview-alert-setup.md
// "One alert for a strategy"). Read-only: the webhook URL, the four broker commands for the strategy's
// settings (copy buttons), and the alert's one-line message. The secret is always a placeholder.

import { useCallback, useState } from "react";
import { Check, Copy, Workflow } from "lucide-react";
import { Card, CardContent, CardDescription, CardHeader, CardTitle } from "@/components/ui/card";
import { Button } from "@/components/ui/button";
import { SECRET_PLACEHOLDER, STRATEGY_ALERT_ID, STRATEGY_ALERT_MESSAGE, STRATEGY_COMMAND_BOXES, strategyCommand } from "@/lib/alert-templates";

export function CopyButton({ value, label }: { value: string; label: string }) {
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

function CopyLine({ title, value, label }: { title: string; value: string; label: string }) {
  return (
    <div className="flex flex-col gap-1.5">
      <div className="flex items-center justify-between gap-3">
        <span className="text-sm font-medium">{title}</span>
        <CopyButton value={value} label={label} />
      </div>
      <pre className="overflow-x-auto rounded-md border bg-muted/40 p-3 font-mono text-xs leading-relaxed break-all whitespace-pre-wrap">{value}</pre>
    </div>
  );
}

export function StrategyAlertPanel({ webhookUrl, bare = false }: { webhookUrl: string; bare?: boolean }) {
  const content = (
    <div className="flex flex-col gap-5">
      <p className="text-sm text-muted-foreground">
        The Anju V3 strategy sends a long, a short and every exit through ONE TradingView alert. Its symbol must be set to
        &quot;Long / short / exit&quot; on Symbols (Add NIFTY futures does this).
      </p>
      <ol className="flex list-decimal flex-col gap-1.5 pl-5 text-sm">
        <li>
          On a <span className="font-medium">real-time</span> NIFTY1! chart, open the strategy&apos;s settings → Inputs →{" "}
          <span className="font-medium">Broker commands (for alerts)</span>. Tick <span className="font-medium">Reverse in one order on opposite signal</span>.
        </li>
        <li>
          Paste the four commands below into the four boxes, in order. In each, replace <code>{SECRET_PLACEHOLDER}</code> with the webhook
          secret (keep the quote marks).
        </li>
        <li>
          Create the alert: Condition <span className="font-medium">Anju V3 Reversal Strategy (Backtest)</span> →{" "}
          <span className="font-medium">Order fills only</span>. Message: only <code>{STRATEGY_ALERT_MESSAGE}</code>. Tick{" "}
          <span className="font-medium">Webhook URL</span> and paste the URL below.
        </li>
        <li>After changing any strategy setting, delete the alert and create it again.</li>
      </ol>

      <CopyLine title="Webhook URL" value={webhookUrl} label="Copy webhook URL" />
      <CopyLine title="Alert message (the whole Message box)" value={STRATEGY_ALERT_MESSAGE} label="Copy the alert message" />

      <div className="flex flex-col gap-4">
        {STRATEGY_COMMAND_BOXES.map(({ box, signal }, i) => (
          <CopyLine key={box} title={box} value={strategyCommand(signal)} label={`Copy the command for box ${i + 1}: ${box}`} />
        ))}
        <p className="text-xs text-muted-foreground">
          All four carry <code>&quot;strategyId&quot;:&quot;{STRATEGY_ALERT_ID}&quot;</code>: an EXIT closes only this strategy&apos;s trade. Do not
          add separate GO LONG / GO SHORT / EXIT alerts on the same chart.
        </p>
      </div>
    </div>
  );
  if (bare) return content;
  return (
    <Card>
      <CardHeader>
        <CardTitle className="flex items-center gap-2 text-base">
          <Workflow className="size-4 text-muted-foreground" aria-hidden="true" />
          One strategy alert (recommended for NIFTY)
        </CardTitle>
        <CardDescription>One TradingView alert for longs, shorts and exits.</CardDescription>
      </CardHeader>
      <CardContent>{content}</CardContent>
    </Card>
  );
}
