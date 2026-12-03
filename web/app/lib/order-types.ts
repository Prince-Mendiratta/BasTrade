// The equity order types on the dashboard (docs/runbooks/order-types.md): the ONE switch `orderPolicy`
// ("limit_sll" = LIMIT entry + stop-limit, the default; "market_slm" = MARKET + stop-market, the fallback)
// and the equity LIMIT / SL-L buffers and entry TTL, over the core's GET / PUT /api/order-settings. The
// bounds mirror src/server/orderSettings.ts and src/execution/orderPolicy.ts (the core re-checks them).
// No React, no I/O — unit-tested in tests/order-types.test.tsx.

import type { CoreOrderSettings, EquityOrderPolicy } from "@/server/core-data";

export const ORDER_POLICY_LABELS: Readonly<Record<EquityOrderPolicy, { label: string; short: string; help: string }>> = {
  limit_sll: {
    label: "LIMIT entry + stop-limit (default)",
    short: "LIMIT + stop-limit",
    help: "Entries are LIMIT orders priced a little past the live price; stops are stop-limit orders. NSE accepts these for algo trading.",
  },
  market_slm: {
    label: "MARKET + stop-market (fallback)",
    short: "MARKET + stop-market",
    help: "The old order types: MARKET entries and exits, stop-market stops. Use it if Angel refuses the LIMIT / stop-limit orders.",
  },
};

/** What a switch does, for the confirmation. */
export function switchMessage(to: EquityOrderPolicy): string {
  return (
    `Share trades opened from now on use ${ORDER_POLICY_LABELS[to].short}. ` +
    "Positions already open keep the order types they started with (their stop is not changed). No restart is needed."
  );
}

/** Home's one line: "Order types: LIMIT + stop-limit". null = unknown (an older core / not loaded). */
export function orderTypesLine(s: CoreOrderSettings | null | undefined): string | null {
  if (!s) return null;
  return `Order types: ${ORDER_POLICY_LABELS[s.effective.orderPolicy].short}${s.effective.orderPolicy === "market_slm" ? " (fallback)" : ""}`;
}

export type OrderFieldKey = "eqEntryBufferPct" | "eqExitBufferPct" | "eqStopLimitGapPct" | "eqEntryTtlS";

export interface OrderField {
  key: OrderFieldKey;
  label: string;
  help: string;
  unit: string;
  min: number;
  /** min itself allowed. */
  minInclusive: boolean;
  max: number;
  maxInclusive: boolean;
  step: number;
  defaultText: string;
}

export const ORDER_FIELDS: readonly OrderField[] = [
  { key: "eqEntryBufferPct", label: "Entry price buffer", help: "A LIMIT buy entry is priced this % above the live price (a sell below), so it fills at once.", unit: "%", min: 0.05, minInclusive: true, max: 0.5, maxInclusive: true, step: 0.05, defaultText: "0.2%" },
  { key: "eqExitBufferPct", label: "Exit price buffer", help: "Exits and the day-end square-off are priced this % past the live price.", unit: "%", min: 0.05, minInclusive: true, max: 0.5, maxInclusive: true, step: 0.05, defaultText: "0.2%" },
  { key: "eqStopLimitGapPct", label: "Stop-loss limit gap", help: "Once a stop triggers, its limit price may be this % past the trigger.", unit: "%", min: 0, minInclusive: false, max: 2, maxInclusive: false, step: 0.1, defaultText: "0.5%" },
  { key: "eqEntryTtlS", label: "Cancel an unfilled entry after", help: "A share entry not filled within this time is cancelled: nothing is bought.", unit: "s", min: 5, minInclusive: true, max: 600, maxInclusive: true, step: 5, defaultText: "30 s" },
];

export function orderRangeText(f: OrderField): string {
  const lo = f.minInclusive ? `${f.min}` : `more than ${f.min}`;
  const hi = f.maxInclusive ? `up to ${f.max}` : `under ${f.max}`;
  return `Allowed: ${lo}, ${hi} ${f.unit}`;
}

/** A field's text → a value (null = empty = the default), or an error in plain words. */
export function parseOrderField(f: OrderField, raw: string): { value: number | null } | { error: string } {
  const t = raw.trim();
  if (t === "") return { value: null };
  const n = Number(t);
  if (!Number.isFinite(n)) return { error: "Enter a number." };
  if (f.minInclusive ? n < f.min : n <= f.min) return { error: orderRangeText(f) };
  if (f.maxInclusive ? n > f.max : n >= f.max) return { error: orderRangeText(f) };
  return { value: n };
}

/** The core's 400 in the trader's words (the raw text otherwise). */
export function friendlyOrderError(raw: string): string {
  const names: Record<string, string> = {
    entryBufferPct: "Entry price buffer",
    eqEntryBufferPct: "Entry price buffer",
    exitBufferPct: "Exit price buffer",
    eqExitBufferPct: "Exit price buffer",
    stopLimitGapPct: "Stop-loss limit gap",
    eqStopLimitGapPct: "Stop-loss limit gap",
    eqEntryTtlS: "Cancel an unfilled entry after",
    orderPolicy: "Order types",
  };
  const m = /^(\w+) (must .*)$/.exec(raw);
  if (m && names[m[1]!]) return `${names[m[1]!]}: ${m[2]}`;
  return raw;
}
