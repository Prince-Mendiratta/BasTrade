// Equity order-type swap (Dec 2026) — validation of PUT /api/order-settings and the effective values
// of the stored equity order settings (THE TRADER'S DECISION; docs/runbooks/order-types.md).
//
//   orderPolicy        "limit_sll" (default: marketable LIMIT entry + SL-L stop) | "market_slm" (legacy)
//   eqEntryBufferPct   marketable LIMIT entry: % beyond the LTP           (default 0.2, 0.05–0.5)
//   eqExitBufferPct    marketable LIMIT flatten / square-off: % beyond     (default 0.2, 0.05–0.5)
//   eqStopLimitGapPct  SL-L: the limit's distance beyond the trigger, %    (default 0.5, < 2)
//   eqEntryTtlS        an equity LIMIT entry still working this long is cancelled (default 30 s, 5–600)
//
// A value sets a key, null clears it (back to the code default). Unknown keys are refused. A switch
// of orderPolicy applies to positions opened AFTER it: an open position keeps the policy its entry
// used (positions.order_policy), so no working order ever changes.

import {
  DEFAULT_EQUITY_ORDER_POLICY,
  DEFAULT_EQUITY_ORDER_SETTINGS,
  isEquityOrderPolicyName,
  validateEquityOrderSettings,
  type EquityOrderPolicyName,
  type EquityOrderSettings,
} from "../execution/orderPolicy.ts";
import { ORDER_SETTINGS_COLUMNS, type OrderSettingsUpdate, type OrderStoredSettings } from "../store/repositories.ts";
import { DEFAULT_EQ_ENTRY_TTL_S, type ExitWatchdogSettings } from "../execution/exitWatchdog.ts";

export { DEFAULT_EQ_ENTRY_TTL_S };
/** The TTL bounds (s): ≥ 5 (review: a shorter TTL cancels a marketable LIMIT before it can fill) and ≤ 600. */
const EQ_ENTRY_TTL_MIN_S = 5;
const EQ_ENTRY_TTL_MAX_S = 600;

type Check = (v: unknown) => string | null;
const finiteNumber: Check = (v) => (typeof v === "number" && Number.isFinite(v) ? null : "must be a number");

const CHECKS: { [K in keyof OrderStoredSettings]-?: Check } = {
  orderPolicy: (v) => (isEquityOrderPolicyName(v) ? null : 'must be "limit_sll" or "market_slm"'),
  // The bounds of the three below are checked together, on the merged values (validateEquityOrderSettings).
  eqEntryBufferPct: finiteNumber,
  eqExitBufferPct: finiteNumber,
  eqStopLimitGapPct: finiteNumber,
  eqEntryTtlS: (v) =>
    typeof v === "number" && Number.isFinite(v) && v >= EQ_ENTRY_TTL_MIN_S && v <= EQ_ENTRY_TTL_MAX_S ? null : `must be a number ≥ ${EQ_ENTRY_TTL_MIN_S} and ≤ ${EQ_ENTRY_TTL_MAX_S}`,
};

/** Validate a PUT body against the current stored values; returns the update or an error. */
export function parseOrderSettings(raw: Record<string, unknown>, current: OrderStoredSettings): { partial: OrderSettingsUpdate } | { error: string } {
  const partial: Record<string, unknown> = {};
  for (const [key, v] of Object.entries(raw)) {
    // Review — an OWN key only: `in` also matches inherited names ("hasOwnProperty" → a 500).
    if (!Object.hasOwn(ORDER_SETTINGS_COLUMNS, key)) return { error: `unknown order setting: ${key}` };
    if (v === null) {
      partial[key] = null;
      continue;
    }
    const bad = CHECKS[key as keyof OrderStoredSettings](v);
    if (bad) return { error: `${key} ${bad}` };
    partial[key] = v;
  }
  const merged = { ...current } as Record<string, unknown>;
  for (const [k, v] of Object.entries(partial)) {
    if (v === null) delete merged[k];
    else merged[k] = v;
  }
  const policyError = validateEquityOrderSettings(equityOrderSettingsOf(merged as OrderStoredSettings));
  if (policyError) return { error: policyError };
  return { partial: partial as OrderSettingsUpdate };
}

/** The ONE switch's effective value (unset → limit_sll). */
export function equityOrderPolicyOf(stored: OrderStoredSettings): EquityOrderPolicyName {
  return isEquityOrderPolicyName(stored.orderPolicy) ? stored.orderPolicy : DEFAULT_EQUITY_ORDER_POLICY;
}

/** The equity LIMIT / SL-L settings from the stored ones (unset keys → the code defaults). */
export function equityOrderSettingsOf(stored: OrderStoredSettings): EquityOrderSettings {
  return {
    entryBufferPct: stored.eqEntryBufferPct ?? DEFAULT_EQUITY_ORDER_SETTINGS.entryBufferPct,
    exitBufferPct: stored.eqExitBufferPct ?? DEFAULT_EQUITY_ORDER_SETTINGS.exitBufferPct,
    stopLimitGapPct: stored.eqStopLimitGapPct ?? DEFAULT_EQUITY_ORDER_SETTINGS.stopLimitGapPct,
  };
}

/** Every equity order setting as it is in force (the API's `effective`). */
export function effectiveOrderSettings(stored: OrderStoredSettings): Required<OrderStoredSettings> {
  const s = equityOrderSettingsOf(stored);
  return {
    orderPolicy: equityOrderPolicyOf(stored),
    eqEntryBufferPct: s.entryBufferPct,
    eqExitBufferPct: s.exitBufferPct,
    eqStopLimitGapPct: s.stopLimitGapPct,
    eqEntryTtlS: stored.eqEntryTtlS ?? DEFAULT_EQ_ENTRY_TTL_S,
  };
}

/** The exit-watchdog setting stored here (only when configured; unset → the watchdog default). */
export function eqWatchdogSettingsOf(stored: OrderStoredSettings): Partial<ExitWatchdogSettings> {
  return stored.eqEntryTtlS !== undefined ? { eqEntryTtlS: stored.eqEntryTtlS } : {};
}
