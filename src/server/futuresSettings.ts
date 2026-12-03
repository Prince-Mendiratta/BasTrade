// Wave 2 F4 — validation of PUT /api/futures-settings (the stored futures settings; THE TRADER'S
// DECISION). A value sets a key, null clears it (back to "not configured" for a risk setting, or the
// code default for a policy / watchdog one). Unknown keys are refused, and futCarryEnabled can never
// be set here: carry-forward futures stay off until F7.

import type { Settings } from "../engine/types.ts";
import { FUTURES_SETTINGS_COLUMNS, type FuturesSettingsUpdate, type FuturesStoredSettings } from "../store/repositories.ts";
import {
  DEFAULT_FUTURES_ORDER_SETTINGS,
  DEFAULT_MCX_ORDER_SETTINGS,
  validateFuturesOrderSettings,
  validateMcxOrderSettings,
  type FuturesOrderSettings,
  type McxOrderSettings,
} from "../execution/orderPolicy.ts";
import type { ExitWatchdogSettings } from "../execution/exitWatchdog.ts";
import { validateEodOrder } from "../execution/eodTimes.ts";

const HHMM_RE = /^([01][0-9]|2[0-3]):[0-5][0-9]$/;

type Check = (v: unknown) => string | null;
const num = (lo: number, hi: number, loInclusive = false): Check => (v) =>
  typeof v === "number" && Number.isFinite(v) && (loInclusive ? v >= lo : v > lo) && v <= hi ? null : `must be a number ${loInclusive ? "≥" : ">"} ${lo} and ≤ ${hi}`;
const int = (lo: number, hi: number): Check => (v) => (typeof v === "number" && Number.isInteger(v) && v >= lo && v <= hi ? null : `must be an integer ${lo}–${hi}`);
const hhmm: Check = (v) => (typeof v === "string" && HHMM_RE.test(v) && v >= "09:15" ? null : "must be HH:MM (IST), on/after 09:15");

const CHECKS: { [K in keyof FuturesStoredSettings]-?: Check } = {
  futLeverageCap: num(0, 20),
  maxRiskPerTrade: num(0, 10_000_000),
  riskBudgetMode: (v) => (v === "daily" || v === "off" ? null : "must be daily or off"),
  futLastEntry: hhmm,
  futExpiryCutoff: hhmm,
  futCarryMarginBufferPct: num(0, 100, true),
  futOvernightGapPct: num(0, 20),
  futMarginMaxAgeS: num(0, 3600),
  futMaxBasisPct: num(0, 10),
  // The policy bounds are checked together below (validateFuturesOrderSettings).
  futEntryLimitBufferPct: num(-Infinity, Infinity),
  futExitLimitBufferPct: num(-Infinity, Infinity),
  futStopLimitGapPct: num(-Infinity, Infinity),
  stopGapThroughS: num(0, 300),
  stopRepriceAttempts: int(1, 10),
  stopFlattenAttempts: int(1, 10),
  exitRepriceAfterS: num(0, 300),
  exitRepriceAttempts: int(1, 10),
  futEntryTtlS: num(0, 600),
  // MCX M6 — the MCX bounds are checked together below (validateMcxOrderSettings).
  mcxEntryLimitBufferPct: num(-Infinity, Infinity),
  mcxExitLimitBufferPct: num(-Infinity, Infinity),
  mcxStopLimitGapPct: num(-Infinity, Infinity),
  mcxEntryTtlS: num(0, 600),
};

/** Validate a PUT body against the current stored values; returns the update or an error. */
export function parseFuturesSettings(
  raw: Record<string, unknown>,
  current: FuturesStoredSettings,
  settings: Settings,
  squareOffDeadlineMarginS?: number,
): { partial: FuturesSettingsUpdate } | { error: string } {
  const partial: Record<string, unknown> = {};
  for (const [key, v] of Object.entries(raw)) {
    if (key === "futCarryEnabled") return { error: "futCarryEnabled cannot be set: carry-forward (NRML) futures stay off until overnight protection (F7)" };
    // Review — an OWN key only: `in` also matches inherited names ("hasOwnProperty" → a 500).
    if (!Object.hasOwn(FUTURES_SETTINGS_COLUMNS, key)) return { error: `unknown futures setting: ${key}` };
    if (v === null) {
      partial[key] = null;
      continue;
    }
    const bad = CHECKS[key as keyof FuturesStoredSettings](v);
    if (bad) return { error: `${key} ${bad}` };
    partial[key] = v;
  }
  const merged = { ...current } as Record<string, unknown>;
  for (const [k, v] of Object.entries(partial)) {
    if (v === null) delete merged[k];
    else merged[k] = v;
  }
  const policyError = validateFuturesOrderSettings({
    entryLimitBufferPct: (merged.futEntryLimitBufferPct as number | undefined) ?? DEFAULT_FUTURES_ORDER_SETTINGS.entryLimitBufferPct,
    exitLimitBufferPct: (merged.futExitLimitBufferPct as number | undefined) ?? DEFAULT_FUTURES_ORDER_SETTINGS.exitLimitBufferPct,
    stopLimitGapPct: (merged.futStopLimitGapPct as number | undefined) ?? DEFAULT_FUTURES_ORDER_SETTINGS.stopLimitGapPct,
  });
  if (policyError) return { error: policyError };
  const mcxPolicyError = validateMcxOrderSettings(mcxOrderSettingsOf(merged as FuturesStoredSettings));
  if (mcxPolicyError) return { error: mcxPolicyError };
  const eod = validateEodOrder({ futLastEntry: merged.futLastEntry as string | undefined, futSquareOffTime: settings.futSquareOffTime }, squareOffDeadlineMarginS);
  if (eod) return { error: eod };
  return { partial: partial as FuturesSettingsUpdate };
}

/** The futures order-policy settings from the stored ones (unset keys → the code defaults). */
export function orderSettingsOf(stored: FuturesStoredSettings): FuturesOrderSettings {
  return {
    entryLimitBufferPct: stored.futEntryLimitBufferPct ?? DEFAULT_FUTURES_ORDER_SETTINGS.entryLimitBufferPct,
    exitLimitBufferPct: stored.futExitLimitBufferPct ?? DEFAULT_FUTURES_ORDER_SETTINGS.exitLimitBufferPct,
    stopLimitGapPct: stored.futStopLimitGapPct ?? DEFAULT_FUTURES_ORDER_SETTINGS.stopLimitGapPct,
  };
}

/** MCX M6 — the MCX order-policy settings from the stored ones (unset keys → DEFAULT_MCX_ORDER_SETTINGS; never NFO's). */
export function mcxOrderSettingsOf(stored: FuturesStoredSettings): McxOrderSettings {
  return {
    entryLimitBufferPct: stored.mcxEntryLimitBufferPct ?? DEFAULT_MCX_ORDER_SETTINGS.entryLimitBufferPct,
    exitLimitBufferPct: stored.mcxExitLimitBufferPct ?? DEFAULT_MCX_ORDER_SETTINGS.exitLimitBufferPct,
    stopLimitGapPct: stored.mcxStopLimitGapPct ?? DEFAULT_MCX_ORDER_SETTINGS.stopLimitGapPct,
  };
}

/** The exit-watchdog settings from the stored ones (only the configured keys; the rest default). */
export function exitWatchdogSettingsOf(stored: FuturesStoredSettings): Partial<ExitWatchdogSettings> {
  const out: Partial<ExitWatchdogSettings> = {};
  for (const k of ["stopGapThroughS", "stopRepriceAttempts", "stopFlattenAttempts", "exitRepriceAfterS", "exitRepriceAttempts", "futEntryTtlS", "mcxEntryTtlS"] as const) {
    const v = stored[k];
    if (v !== undefined) out[k] = v;
  }
  return out;
}
