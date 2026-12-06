// The TradingView alert messages Settings → Trading hands out (docs/specs/tradingview-alert-setup.md).
// No React, no I/O. Every message is pinned by web/tests/alert-templates.test.tsx to its source:
//   • KK v9           → contracts/tv-alert.{buy,sell,exit}.json, byte for byte;
//   • Anjana Reversal → pine/scripts/s1-alerts.md (one line each, with the extra sl / reason /
//                       interval fields the webhook ignores);
//   • another one     → the contract format with a strategyId placeholder the trader replaces.
// The fields the webhook relies on: barTime = {{time}} (the candle: v3's earlier-bar rule and the
// dedup key), exchange = {{exchange}} (a delayed chart's _DLY; MCX routing), firedAt = {{timenow}}.

export type AlertSignal = "BUY" | "SELL" | "EXIT";
export type AlertIndicator = "kk-v9" | "anjana-rev" | "other";

export const ALERT_SIGNALS: readonly AlertSignal[] = ["BUY", "SELL", "EXIT"];

/** The secret placeholder: a forgotten one is refused (401), so nothing trades on a guess. */
export const SECRET_PLACEHOLDER = "PASTE-YOUR-WEBHOOK-SECRET-HERE";

/**
 * The strategyId placeholder for another indicator. It passes the webhook's strategyId rule (letters,
 * digits, - and _, up to 32), so a forgotten one still trades instead of being refused.
 */
export const OTHER_STRATEGY_PLACEHOLDER = "YOUR-INDICATOR-NAME";

export const SIGNAL_LABELS: Readonly<Record<AlertSignal, string>> = {
  BUY: "GO LONG (BUY)",
  SELL: "GO SHORT (SELL)",
  EXIT: "EXIT",
};

export interface AlertIndicatorInfo {
  id: AlertIndicator;
  label: string;
  /** The TradingView alert condition to pick, per signal; null = the indicator's own. */
  conditions: Readonly<Record<AlertSignal, string | null>>;
}

export const ALERT_INDICATORS: readonly AlertIndicatorInfo[] = [
  {
    id: "kk-v9",
    label: "KK v9",
    conditions: { BUY: "BUY — Breakout Retest Confirmed (Condition 3)", SELL: "SELL — Breakdown Retest Confirmed (Condition 4)", EXIT: null },
  },
  {
    id: "anjana-rev",
    label: "Anjana Reversal (s1)",
    conditions: { BUY: "1a - BUY signal (with SL)", SELL: "1b - SELL signal (with SL)", EXIT: "3 - Exit / book profit" },
  },
  { id: "other", label: "Another indicator", conditions: { BUY: null, SELL: null, EXIT: null } },
];

/** The contract format (contracts/tv-alert.*.json): one field per line. */
function contractMessage(signal: AlertSignal, strategyId: string): string {
  return [
    "{",
    `  "secret": "${SECRET_PLACEHOLDER}",`,
    `  "symbol": "{{ticker}}",`,
    `  "exchange": "{{exchange}}",`,
    `  "price": {{close}},`,
    `  "barTime": "{{time}}",`,
    `  "action": "${signal}",`,
    `  "strategyId": "${strategyId}",`,
    `  "firedAt": "{{timenow}}"`,
    "}",
  ].join("\n");
}

/** The Anjana Reversal messages (pine/scripts/s1-alerts.md): one line, plus the indicator's plots. */
function s1Message(signal: AlertSignal): string {
  const extra = signal === "EXIT" ? `"reason":{{plot("Exit code")}}` : `"sl":{{plot("Stop loss")}}`;
  return (
    `{"secret":"${SECRET_PLACEHOLDER}","symbol":"{{ticker}}","exchange":"{{exchange}}","price":{{close}},` +
    `"barTime":"{{time}}","action":"${signal}","strategyId":"anjana-rev","firedAt":"{{timenow}}",${extra},"interval":"{{interval}}"}`
  );
}

/** The exact text to paste into the TradingView alert's Message box. */
export function alertMessage(indicator: AlertIndicator, signal: AlertSignal): string {
  if (indicator === "anjana-rev") return s1Message(signal);
  return contractMessage(signal, indicator === "kk-v9" ? "kk-v9" : OTHER_STRATEGY_PLACEHOLDER);
}

// ── One alert for a strategy (docs/specs/tradingview-alert-setup.md "One alert for a strategy") ──
// The strategy (Anju V3 Reversal, pine/scripts/s2.pine) holds four broker commands in its settings;
// ONE TradingView alert ("Order fills only") sends the command of the order that filled.

/** The whole alert Message box: TradingView replaces it with the filled order's command. */
export const STRATEGY_ALERT_MESSAGE = "{{strategy.order.alert_message}}";

/** The strategyId the four commands carry (an EXIT closes only this strategy's trade). */
export const STRATEGY_ALERT_ID = "anju-v3";

/** The four boxes under the strategy's "Broker commands (for alerts)", in order. */
export const STRATEGY_COMMAND_BOXES: ReadonlyArray<{ box: string; signal: AlertSignal }> = [
  { box: "Open BUY", signal: "BUY" },
  { box: "Open SELL (short)", signal: "SELL" },
  { box: "Exit a BUY", signal: "EXIT" },
  { box: "Exit a SELL", signal: "EXIT" },
];

/** One command (one line), exactly as the setup guide prints it. */
export function strategyCommand(signal: AlertSignal): string {
  return (
    `{"secret":"${SECRET_PLACEHOLDER}","symbol":"{{ticker}}","exchange":"{{exchange}}","price":{{close}},` +
    `"barTime":"{{time}}","action":"${signal}","strategyId":"${STRATEGY_ALERT_ID}","firedAt":"{{timenow}}"}`
  );
}
