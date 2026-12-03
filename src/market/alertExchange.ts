// MCX M5 — the alert contract's `exchange` field (TradingView `{{exchange}}`) and the CONFIG KEY it
// selects. Pure: no I/O (the webhook's hot path calls it). docs/research/2026-12-03-mcx/03 §3.7.
//
//   • Accepted values, trimmed and upper-cased: absent / "" / NSE / BSE / MCX, each optionally with
//     TradingView's delayed-data suffix "_DL" or "_DLY" (02 §8.2 [M33]). Anything else is INVALID: the
//     webhook answers 400 invalid_exchange before any idempotency key is burned (fail closed: an
//     exchange we do not trade must never be read as one we do).
//   • The config key: "MCX:" + the ticker for an MCX alert (MCX, MCX_DL, MCX_DLY — a delayed chart's
//     EXIT must still reach the MCX position); the bare ticker for every other alert, which is exactly
//     the key — and idempotency key `key:action:barTime` — every alert had before M5. The key is the
//     symbol row, the inbox row, the idempotency key and the position's `symbol`.
//   • NO FALL-BACK: an MCX alert never reaches a bare row (its key is always prefixed), and a non-MCX
//     alert never reaches an "MCX:" row — `keyMatchesAlert` is false and the worker SKIPs
//     symbol_not_allowed (a bare alert whose ticker is literally "MCX:…" would otherwise hit it).
//   • An "MCX:" key IS an MCX symbol (`symbolExchangeOfKey`): the symbols table has no exchange column,
//     so the key alone decides the row's exchange — the two can never disagree.

/** The config-key prefix of an MCX symbol ("MCX:CRUDEOIL1!"). Feed labels are "MCX:<digits>": no clash. */
export const MCX_KEY_PREFIX = "MCX:";

/** The exchanges an alert may name (before the delayed-data suffix). */
export type AlertBaseExchange = "NSE" | "BSE" | "MCX";

const ALERT_EXCHANGE_RE = /^(NSE|BSE|MCX)(_DLY?)?$/;

export type AlertExchangeParse = { kind: "absent" } | { kind: "ok"; value: string } | { kind: "invalid" };

/** Parse the wire `exchange`: absent (undefined / null / blank), a normalised known value, or invalid. */
export function parseAlertExchange(raw: unknown): AlertExchangeParse {
  if (raw === undefined || raw === null) return { kind: "absent" };
  if (typeof raw !== "string") return { kind: "invalid" };
  const v = raw.trim().toUpperCase();
  if (v.length === 0) return { kind: "absent" };
  return ALERT_EXCHANGE_RE.test(v) ? { kind: "ok", value: v } : { kind: "invalid" };
}

/** The exchange an accepted value names, without the delayed suffix; null when absent / unknown. */
export function alertBaseExchange(exchange: string | null | undefined): AlertBaseExchange | null {
  const m = typeof exchange === "string" ? ALERT_EXCHANGE_RE.exec(exchange) : null;
  return m ? (m[1] as AlertBaseExchange) : null;
}

/** Is this (normalised) alert exchange MCX — real-time or delayed? */
export function isMcxAlertExchange(exchange: string | null | undefined): boolean {
  return alertBaseExchange(exchange) === "MCX";
}

/** The config key an alert reaches: "MCX:" + symbol for an MCX alert, else the symbol unchanged. */
export function configKeyOf(symbol: string, exchange: string | null | undefined): string {
  return isMcxAlertExchange(exchange) ? MCX_KEY_PREFIX + symbol : symbol;
}

/** Does this config key name an MCX symbol? */
export function isMcxConfigKey(key: string): boolean {
  return typeof key === "string" && key.startsWith(MCX_KEY_PREFIX);
}

/** The exchange a symbol row's key implies: "MCX" for an "MCX:" key; undefined = today's meaning. */
export function symbolExchangeOfKey(key: string): "MCX" | undefined {
  return isMcxConfigKey(key) ? "MCX" : undefined;
}

/**
 * MCX M5 review — a ':' is allowed in an MCX alert's ticker only (where it can only make a key no row
 * has). In any other alert it would let the bare ticker spell an MCX key ("MCX:CRUDEOIL1!") and burn
 * the real MCX alert's idempotency key: the webhook refuses it (400 invalid_symbol) before storing.
 * TradingView's `{{ticker}}` never contains one.
 */
export function tickerAllowed(symbol: string, exchange: string | null | undefined): boolean {
  return isMcxAlertExchange(exchange) || !symbol.includes(":");
}

/**
 * No fall-back: an "MCX:" key may only be reached by an MCX alert, and a bare key only by a non-MCX one.
 * False → the alert is refused (symbol_not_allowed), whatever row the key would have found.
 */
export function keyMatchesAlert(key: string, exchange: string | null | undefined): boolean {
  return isMcxConfigKey(key) === isMcxAlertExchange(exchange);
}
