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
import { DEFAULT_MCX_EOD_OFFSETS, MCX_ENTRY_START_MAX_MIN, MCX_OFFSET_MAX_MIN, validateSegmentEod, type McxEodOffsets } from "../util/segmentTimes.ts";
import type { ExitWatchdogSettings } from "../execution/exitWatchdog.ts";
import { validateEodOrder } from "../execution/eodTimes.ts";
import type { McxSettings } from "../engine/types.ts";
import { DEFAULT_MCX_ENTRY_START, DEFAULT_MCX_LAST_ENTRY, MCX_MIN_LAST_ENTRY_BEFORE_CUTOFF_MIN } from "../engine/mcx.ts";
import { MCX_OPEN, MCX_US_WINTER_CLOSE } from "../util/mcxCalendar.ts";
import { ANGEL_MCX_SQUAREOFF_BEFORE_CLOSE_MIN } from "../util/segmentTimes.ts";

const HHMM_RE = /^([01][0-9]|2[0-3]):[0-5][0-9]$/;

const toMin = (hhmm: string): number => Number(hhmm.slice(0, 2)) * 60 + Number(hhmm.slice(3, 5));
const toHhmm = (m: number): string => `${String(Math.floor(m / 60)).padStart(2, "0")}:${String(m % 60).padStart(2, "0")}`;

/** MCX M8 — the earliest MCX entry start the trader may set: MCX's 09:00 open. */
export const MCX_ENTRY_START_MIN = MCX_OPEN;
/**
 * MCX M8 — the latest MCX last entry the trader may set: the latest the engine ever allows (M4's hard floor
 * below Angel's cut-off on the latest-closing day: 23:55 − 15 − 33 = 23:07). Later would be capped silently.
 */
export const MCX_LAST_ENTRY_MAX = toHhmm(toMin(MCX_US_WINTER_CLOSE) - ANGEL_MCX_SQUAREOFF_BEFORE_CLOSE_MIN - MCX_MIN_LAST_ENTRY_BEFORE_CUTOFF_MIN);
/** MCX M8 — the MCX basis bound's ceiling (%), as NFO's. */
export const MCX_MAX_BASIS_PCT_MAX = 10;
/** MCX M8 — the MCX margin budget's ceiling (₹; catches a typo, not a policy). */
export const MCX_MARGIN_BUDGET_MAX = 100_000_000;

type Check = (v: unknown) => string | null;
const num = (lo: number, hi: number, loInclusive = false): Check => (v) =>
  typeof v === "number" && Number.isFinite(v) && (loInclusive ? v >= lo : v > lo) && v <= hi ? null : `must be a number ${loInclusive ? "≥" : ">"} ${lo} and ≤ ${hi}`;
const int = (lo: number, hi: number): Check => (v) => (typeof v === "number" && Number.isInteger(v) && v >= lo && v <= hi ? null : `must be an integer ${lo}–${hi}`);
const hhmm: Check = (v) => (typeof v === "string" && HHMM_RE.test(v) && v >= "09:15" ? null : "must be HH:MM (IST), on/after 09:15");
/** MCX M8 — an MCX clock time: HH:MM between MCX's open (09:00) and MCX_LAST_ENTRY_MAX. */
const mcxHhmm: Check = (v) =>
  typeof v === "string" && HHMM_RE.test(v) && v >= MCX_ENTRY_START_MIN && v <= MCX_LAST_ENTRY_MAX ? null : `must be HH:MM (IST), from ${MCX_ENTRY_START_MIN} to ${MCX_LAST_ENTRY_MAX}`;

const CHECKS: { [K in keyof FuturesStoredSettings]-?: Check } = {
  // MCX M7 — the trader's MCX offsets: whole minutes inside M2's bounds; their order (and the square-off's
  // undetected-devolvement floor) is checked together below (validateSegmentEod).
  mcxEntryStartAfterOpenMin: int(0, MCX_ENTRY_START_MAX_MIN),
  mcxLastEntryBeforeCutoffMin: int(0, MCX_OFFSET_MAX_MIN),
  mcxSquareOffBeforeCutoffMin: int(0, MCX_OFFSET_MAX_MIN),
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
  // MCX M8 — the MCX segment settings (M4's McxSettings). The window's order is checked below.
  mcxEnabled: (v) => (typeof v === "boolean" ? null : "must be true or false"),
  mcxEntryStart: mcxHhmm,
  mcxLastEntry: mcxHhmm,
  mcxMaxBasisPct: num(0, MCX_MAX_BASIS_PCT_MAX),
  mcxMarginBudget: num(0, MCX_MARGIN_BUDGET_MAX),
  // Simple-UX (Dec 2026) — the standing futures margin budget (₹): positive, with the MCX budget's ceiling.
  futMarginBudgetStanding: num(0, MCX_MARGIN_BUDGET_MAX),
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
  // MCX M7 — the MCX offsets, merged with the stored values (absent = M2's defaults), as M2 validates them.
  if ("mcxEntryStartAfterOpenMin" in partial || "mcxLastEntryBeforeCutoffMin" in partial || "mcxSquareOffBeforeCutoffMin" in partial) {
    const eodError = validateSegmentEod({ segment: "MCX_FUT", ...mcxEodOffsetsOf(merged as FuturesStoredSettings) }, squareOffDeadlineMarginS);
    if (eodError) return { error: eodError };
  }
  const mcxPolicyError = validateMcxOrderSettings(mcxOrderSettingsOf(merged as FuturesStoredSettings));
  if (mcxPolicyError) return { error: mcxPolicyError };
  // MCX M8 — the MCX entry window, merged with the stored values (absent = the engine defaults).
  if ("mcxEntryStart" in partial || "mcxLastEntry" in partial) {
    const start = (merged.mcxEntryStart as string | undefined) ?? DEFAULT_MCX_ENTRY_START;
    const last = (merged.mcxLastEntry as string | undefined) ?? DEFAULT_MCX_LAST_ENTRY;
    if (!(last > start)) return { error: `mcxLastEntry (${last}) must be after mcxEntryStart (${start})` };
  }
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

/**
 * MCX M8 — the MCX segment settings the engine reads (M4's McxSettings), configured keys only. For the alert
 * worker's `mcx.settings` seam (M5), which M7 wires: absent keys = MCX OFF / the engine defaults.
 */
export function mcxEngineSettingsOf(stored: FuturesStoredSettings): McxSettings {
  const out: McxSettings = {};
  if (stored.mcxEnabled !== undefined) out.mcxEnabled = stored.mcxEnabled;
  if (stored.mcxEntryStart !== undefined) out.mcxEntryStart = stored.mcxEntryStart;
  if (stored.mcxLastEntry !== undefined) out.mcxLastEntry = stored.mcxLastEntry;
  if (stored.mcxMaxBasisPct !== undefined) out.mcxMaxBasisPct = stored.mcxMaxBasisPct;
  if (stored.mcxMarginBudget !== undefined) out.mcxMarginBudget = stored.mcxMarginBudget;
  return out;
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

/**
 * MCX M7 — the trader's MCX end-of-day offsets (M2's McxEodOffsets) from the stored ones: each unset field
 * is M2's default. What the square-off, the supervisor, the exit watchdog and the alert worker resolve the
 * day's MCX times with (mcxDayTimes / squareOffWindowFor).
 */
export function mcxEodOffsetsOf(stored: FuturesStoredSettings): McxEodOffsets {
  return {
    entryStartAfterOpenMin: stored.mcxEntryStartAfterOpenMin ?? DEFAULT_MCX_EOD_OFFSETS.entryStartAfterOpenMin,
    lastEntryBeforeCutoffMin: stored.mcxLastEntryBeforeCutoffMin ?? DEFAULT_MCX_EOD_OFFSETS.lastEntryBeforeCutoffMin,
    squareOffBeforeCutoffMin: stored.mcxSquareOffBeforeCutoffMin ?? DEFAULT_MCX_EOD_OFFSETS.squareOffBeforeCutoffMin,
  };
}
