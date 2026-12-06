// Wave 2 F6 — pure helpers for the futures screens: the symbol editor's ₹ hints, the futures
// settings fields (ranges + one-line help, mirroring src/server/futuresSettings.ts and
// src/execution/orderPolicy.ts), whether futures are ON, the day-end caps, the protection badge
// wording and the lockout keys. No React, no I/O — unit-tested in tests/futures-lib.test.ts.

import type { CoreFuturesSettings, ProtectionState } from "@/server/core-data";

// ── the symbol editor's ₹ hints ─────────────────────────────────────────────────────

/** The core's paper-only margin estimate when Angel has not quoted (marginCache.ts). */
export const DEFAULT_MARGIN_ESTIMATE_PCT = 15;

export interface HintInput {
  /** One lot in order quantity (NFO: the lot size; MCX: lots × the master's lotsize when it counts units). */
  lotSize: number;
  /**
   * MCX M8 — ₹ per 1-point move per unit of `lotSize` (the contract's pointValue: 1 for NFO, 0.1 for GOLDM,
   * 1,000 for ZINC). Absent = 1 (NFO, unchanged). Every ₹ figure is points × lotSize × pointValue.
   */
  pointValue?: number;
  lots: number;
  /** The contract price used for the sums (the live LTP, or the trader's reference price). */
  price: number;
  exitMode: "pct" | "points";
  slPct: number;
  targetPct: number;
  slPoints: number;
  targetPoints: number;
  /** Angel's margin for one lot (the core's cache), when known. */
  marginPerLot: number | null;
  /**
   * The estimate % used when Angel has not quoted. null = the core has the estimate DISABLED: no
   * figure, futures skip until Angel's arrives. undefined (an older core) = the 15% default.
   */
  fallbackPct: number | null | undefined;
}

export interface FuturesHints {
  units: number;
  /** MCX M8 — ₹ per 1-point move per lot (lotSize × pointValue; NFO: the lot size). */
  rupeesPerPointPerLot: number;
  notionalPerLot: number;
  notional: number;
  /** Margin for one lot: Angel's figure, or the estimate. null when neither is possible. */
  marginPerLot: number | null;
  margin: number | null;
  /** true = the margin is an estimate (% of notional), not Angel's figure. */
  marginIsEstimate: boolean;
  /** Price distance of the stop / target per unit (index points). */
  stopPoints: number;
  targetPoints: number;
  stopPerLot: number;
  stop: number;
  targetPerLot: number;
  target: number;
}

const r2 = (n: number) => Math.round(n * 100) / 100;

/** null when an input is missing or not positive (the editor then shows what is missing). */
export function futuresHints(i: HintInput): FuturesHints | null {
  if (!(i.lotSize > 0) || !Number.isInteger(i.lots) || i.lots <= 0 || !(i.price > 0)) return null;
  const pv = i.pointValue ?? 1;
  if (!(Number.isFinite(pv) && pv > 0)) return null; // an unknown ₹ per point: no ₹ figure at all
  const units = i.lots * i.lotSize;
  const perPoint = i.lotSize * pv; // ₹ per point per lot
  const notionalPerLot = r2(perPoint * i.price);
  const stopPoints = i.exitMode === "points" ? i.slPoints : (i.price * i.slPct) / 100;
  const targetPoints = i.exitMode === "points" ? i.targetPoints : (i.price * i.targetPct) / 100;
  let marginPerLot: number | null = null;
  let marginIsEstimate = false;
  if (i.marginPerLot !== null && i.marginPerLot > 0) marginPerLot = i.marginPerLot;
  else if (i.fallbackPct !== null) {
    const pct = i.fallbackPct ?? DEFAULT_MARGIN_ESTIMATE_PCT;
    marginPerLot = r2((notionalPerLot * pct) / 100);
    marginIsEstimate = true;
  }
  const valid = (n: number) => (Number.isFinite(n) && n >= 0 ? n : 0);
  return {
    units,
    rupeesPerPointPerLot: r2(perPoint),
    notionalPerLot,
    notional: r2(notionalPerLot * i.lots),
    marginPerLot,
    margin: marginPerLot !== null ? r2(marginPerLot * i.lots) : null,
    marginIsEstimate,
    stopPoints: r2(valid(stopPoints)),
    targetPoints: r2(valid(targetPoints)),
    stopPerLot: r2(valid(stopPoints) * perPoint),
    stop: r2(valid(stopPoints) * perPoint * i.lots),
    targetPerLot: r2(valid(targetPoints) * perPoint),
    target: r2(valid(targetPoints) * perPoint * i.lots),
  };
}

/** The indices the editor offers (index futures only; others can be typed). */
export const UNDERLYINGS = ["NIFTY", "BANKNIFTY", "FINNIFTY", "MIDCPNIFTY"] as const;

export const BAND_REF_OPTIONS: ReadonlyArray<{ value: "spot" | "chart_contract" | "traded"; label: string; help: string }> = [
  { value: "spot", label: "Spot index", help: "Your TradingView chart is the index itself (e.g. NSE:NIFTY). Only NIFTY and BANKNIFTY." },
  { value: "chart_contract", label: "Near-month future", help: "Your chart is the continuous future (e.g. NIFTY1!), checked against this month's contract." },
  { value: "traded", label: "The traded contract", help: "Check the alert price against the exact contract we trade." },
];

// ── futures settings ────────────────────────────────────────────────────────────────

export type FuturesFieldKey = Exclude<keyof CoreFuturesSettings, "futCarryMarginBufferPct" | "futOvernightGapPct">;

export interface FuturesField {
  key: FuturesFieldKey;
  label: string;
  /** One line: what it does. */
  help: string;
  kind: "number" | "int" | "time" | "select";
  unit?: string;
  min?: number;
  /** true = min itself is allowed. */
  minInclusive?: boolean;
  max?: number;
  maxInclusive?: boolean;
  step?: number;
  /** Required before futures trade (the risk values). */
  required?: boolean;
  /** What the system uses when it is not set (null = nothing: futures stay OFF). */
  defaultText?: string;
}

export const FUTURES_GROUPS: ReadonlyArray<{ id: string; title: string; description: string; fields: FuturesField[] }> = [
  {
    id: "risk",
    title: "Risk limits",
    description: "Futures stay OFF until the four required values are set.",
    fields: [
      { key: "futLeverageCap", label: "Leverage cap", help: "Total futures exposure (contract value) may be at most this many times today's capital.", kind: "number", unit: "×", min: 0, max: 20, maxInclusive: true, step: 0.5, required: true },
      { key: "maxRiskPerTrade", label: "Max ₹ risk per trade", help: "A trade is skipped if its loss at the stop-loss would be more than this.", kind: "number", unit: "₹", min: 0, max: 10_000_000, maxInclusive: true, step: 500, required: true },
      { key: "futLastEntry", label: "Last futures entry", help: "No new futures trade after this time. Must be on or before the futures square-off.", kind: "time", required: true },
      { key: "futExpiryCutoff", label: "Expiry-day cut-off", help: "On the day a contract expires, no new entry in it after this time.", kind: "time", required: true },
      { key: "riskBudgetMode", label: "Daily risk budget", help: "On: today's losses + the risk of open trades + the new trade must stay within the daily max-loss.", kind: "select", defaultText: "On" },
      { key: "futMaxBasisPct", label: "Max price gap to the reference", help: "With a spot or near-month band, the traded contract's price may differ from the reference by at most this %.", kind: "number", unit: "%", min: 0, max: 10, maxInclusive: true, step: 0.1, defaultText: "2%" },
    ],
  },
  {
    id: "orders",
    title: "Order prices",
    description: "Futures use limit orders priced a little past the market so they fill.",
    fields: [
      { key: "futEntryLimitBufferPct", label: "Entry price buffer", help: "Buy entries are priced this % above the live price (sells below), so they fill at once.", kind: "number", unit: "%", min: 0, max: 1, maxInclusive: true, step: 0.05, defaultText: "0.2%" },
      { key: "futExitLimitBufferPct", label: "Exit price buffer", help: "Exits and square-offs are priced this % past the live price.", kind: "number", unit: "%", min: 0, max: 1, maxInclusive: true, step: 0.05, defaultText: "0.2%" },
      { key: "futStopLimitGapPct", label: "Stop-loss limit gap", help: "Once the stop triggers, its limit price may be this % past the trigger (NSE caps it below 2%).", kind: "number", unit: "%", min: 0, max: 2, maxInclusive: false, step: 0.1, defaultText: "0.5%" },
    ],
  },
  {
    id: "watchdog",
    title: "Exit watchdog",
    description: "What happens when the price jumps past a stop, or an exit does not fill.",
    fields: [
      { key: "stopGapThroughS", label: "Wait before acting on a jumped stop", help: "If the price stays past the stop this long without a fill, the stop's limit is moved.", kind: "number", unit: "s", min: 0, max: 300, maxInclusive: true, step: 1, defaultText: "5 s" },
      { key: "stopRepriceAttempts", label: "Stop moves before exiting", help: "After this many moves of a jumped stop, it is cancelled and one exit order is sent.", kind: "int", min: 1, minInclusive: true, max: 10, maxInclusive: true, step: 1, defaultText: "3" },
      { key: "stopFlattenAttempts", label: "Exit attempts per position", help: "After this many failed exits the system stops trying: you must act by hand.", kind: "int", min: 1, minInclusive: true, max: 10, maxInclusive: true, step: 1, defaultText: "3" },
      { key: "exitRepriceAfterS", label: "Re-price an unfilled exit after", help: "An exit the market left behind is re-priced after this long.", kind: "number", unit: "s", min: 0, max: 300, maxInclusive: true, step: 1, defaultText: "5 s" },
      { key: "exitRepriceAttempts", label: "Exit re-prices", help: "After this many re-prices an unfilled exit is left for you to close by hand.", kind: "int", min: 1, minInclusive: true, max: 10, maxInclusive: true, step: 1, defaultText: "3" },
      { key: "futEntryTtlS", label: "Cancel an unfilled entry after", help: "A futures entry not filled within this time is cancelled.", kind: "number", unit: "s", min: 0, max: 600, maxInclusive: true, step: 5, defaultText: "30 s" },
    ],
  },
  {
    id: "margin",
    title: "Margin figures",
    description: "Angel's margin per lot is fetched every 5 minutes, outside the order path.",
    fields: [
      { key: "futMarginMaxAgeS", label: "Max age of the margin figure", help: "A futures trade is skipped if Angel's margin per lot is older than this.", kind: "number", unit: "s", min: 0, max: 3600, maxInclusive: true, step: 60, defaultText: "600 s" },
    ],
  },
];

export const FUTURES_FIELDS: readonly FuturesField[] = FUTURES_GROUPS.flatMap((g) => g.fields);

/** "Allowed: 0–20 ×" style text for a field. */
export function rangeText(f: FuturesField): string | null {
  if (f.kind === "time") return "HH:MM, from 09:15";
  if (f.kind === "select") return null;
  const lo = f.minInclusive ? `${f.min}` : `more than ${f.min}`;
  const hi = f.maxInclusive === false ? `under ${fmt(f.max!)}` : `up to ${fmt(f.max!)}`;
  return `Allowed: ${lo}, ${hi}${f.unit ? ` ${f.unit}` : ""}`;
}

function fmt(n: number): string {
  return new Intl.NumberFormat("en-IN").format(n);
}

/** A field's input text → a value, or an error in plain words. Empty → null ("not set"). */
export function parseFuturesField(f: FuturesField, raw: string): { value: number | string | null } | { error: string } {
  const t = raw.trim();
  if (t === "") return { value: null };
  if (f.kind === "select") return t === "daily" || t === "off" ? { value: t } : { error: "Choose On or Off." };
  if (f.kind === "time") {
    if (!/^([01][0-9]|2[0-3]):[0-5][0-9]$/.test(t)) return { error: "Use HH:MM (24-hour)." };
    if (t < "09:15") return { error: "Must be 09:15 or later." };
    return { value: t };
  }
  const n = Number(t);
  if (!Number.isFinite(n)) return { error: "Enter a number." };
  if (f.kind === "int" && !Number.isInteger(n)) return { error: "Enter a whole number." };
  if (f.min !== undefined && (f.minInclusive ? n < f.min : n <= f.min)) return { error: rangeText(f) ?? "Out of range." };
  if (f.max !== undefined && (f.maxInclusive === false ? n >= f.max : n > f.max)) return { error: rangeText(f) ?? "Out of range." };
  return { value: n };
}

/** What still keeps futures OFF (empty = futures can trade). */
export function futuresOffReasons(
  s: CoreFuturesSettings,
  ctx: { futMarginBudget: number | null; maxDailyLoss: number | null },
): string[] {
  const missing: string[] = [];
  for (const f of FUTURES_FIELDS) if (f.required && (s as Record<string, unknown>)[f.key] === undefined) missing.push(f.label);
  if (!(ctx.futMarginBudget !== null && ctx.futMarginBudget > 0)) missing.push("Futures margin budget (Money & risk)");
  if ((s.riskBudgetMode ?? "daily") === "daily" && !(ctx.maxDailyLoss !== null && ctx.maxDailyLoss > 0)) {
    missing.push("Daily max-loss above ₹0 (Money & risk), or turn the daily risk budget off");
  }
  return missing;
}

// ── the day-end times (src/execution/eodTimes.ts) ─────────────────────────────────

/** Our latest equity square-off: Angel's 15:10 auto square-off minus the 60 s margin. */
export const EQ_SQUAREOFF_LATEST = "15:08";
/** Our latest futures square-off: SmartAPI's 15:15 order block minus the 60 s margin. */
export const FUT_SQUAREOFF_LATEST = "15:13";

export interface EodTimes {
  lastEntryTime: string;
  squareOffTime: string;
  futSquareOffTime: string;
}

/** Field → error, mirroring the core's checks (the core stays the authority). */
export function validateEodTimes(t: EodTimes, futLastEntry?: string): Partial<Record<keyof EodTimes, string>> {
  const errors: Partial<Record<keyof EodTimes, string>> = {};
  const hhmm = /^([01][0-9]|2[0-3]):[0-5][0-9]$/;
  for (const k of ["lastEntryTime", "squareOffTime", "futSquareOffTime"] as const) {
    if (!hhmm.test(t[k])) errors[k] = "Use HH:MM (24-hour).";
  }
  if (!errors.squareOffTime) {
    if (t.squareOffTime < "09:15") errors.squareOffTime = "Must be 09:15 or later.";
    else if (t.squareOffTime > EQ_SQUAREOFF_LATEST) errors.squareOffTime = `Must be ${EQ_SQUAREOFF_LATEST} or earlier — Angel squares off intraday equity at 15:10.`;
  }
  if (!errors.futSquareOffTime) {
    if (t.futSquareOffTime < "09:15") errors.futSquareOffTime = "Must be 09:15 or later.";
    else if (t.futSquareOffTime > FUT_SQUAREOFF_LATEST) errors.futSquareOffTime = `Must be ${FUT_SQUAREOFF_LATEST} or earlier — Angel refuses orders from 15:15.`;
    else if (futLastEntry && futLastEntry > t.futSquareOffTime) errors.futSquareOffTime = `Must be at or after the last futures entry (${futLastEntry}).`;
  }
  if (!errors.lastEntryTime && !errors.squareOffTime && t.lastEntryTime >= t.squareOffTime) {
    errors.lastEntryTime = "Must be before the equity square-off time.";
  }
  return errors;
}

// ── protection badge ─────────────────────────────────────────────────────────────────

export const PROTECTION_LABELS: Readonly<Record<ProtectionState, { label: string; help: string; tone: "ok" | "info" | "warn" | "urgent" }>> = {
  stop_working: { label: "Stop working", help: "The stop-loss is working at Angel.", tone: "ok" },
  entry_working: { label: "Entry working", help: "The entry order has not filled yet; the stop is placed once it fills.", tone: "info" },
  gap_repricing: { label: "Gap: re-pricing stop", help: "The price jumped past the stop without a fill; the stop's limit is being moved.", tone: "warn" },
  exit_in_flight: { label: "Exit in flight", help: "An exit order is working to close this position.", tone: "warn" },
  unprotected: { label: "No stop working", help: "No working stop right now; the system is putting it back, or closes the position if it cannot.", tone: "urgent" },
  act_by_hand: { label: "Act by hand", help: "The system has stopped trying.", tone: "urgent" },
};

/** Why an act-by-hand / exit badge is showing (the core's machine reason → words). */
export const PROTECTION_REASONS: Readonly<Record<string, string>> = {
  stop_gap_flatten_exhausted: "Every exit after the price jumped past the stop failed.",
  exit_reprice_exhausted: "The exit was re-priced the maximum number of times and is still not filled.",
  squareoff_gave_up: "The day-end square-off failed 3 times.",
  gap_flatten: "Closing after the price jumped past the stop.",
  square_off: "Day-end square-off.",
  flatten: "Closing the position.",
};

// ── lockouts ─────────────────────────────────────────────────────────────────────────

/**
 * A day-lockout key → words. Futures lock the whole index ("FUT:NIFTY"); MCX M8: an MCX commodity locks as
 * "FUT:MCX:CRUDEOIL" (and an MCX symbol key is "MCX:CRUDEOIL1!"). An MCX lockout ends at midnight, like
 * every lockout, which on MCX can be the same evening.
 */
export function lockoutLabel(key: string): { name: string; isFutures: boolean; isMcx: boolean; detail: string } {
  if (key.startsWith("FUT:MCX:")) {
    const u = key.slice(8);
    return { name: `${u} (MCX)`, isFutures: true, isMcx: true, detail: `Every MCX ${u} symbol is locked until midnight.` };
  }
  if (key.startsWith("FUT:")) {
    const u = key.slice(4);
    return { name: `${u} futures`, isFutures: true, isMcx: false, detail: `Every ${u} futures symbol is locked until tomorrow.` };
  }
  if (key.startsWith("MCX:")) return { name: `${key.slice(4)} · MCX`, isFutures: true, isMcx: true, detail: "Locked until midnight." };
  return { name: key, isFutures: false, isMcx: false, detail: "Locked until tomorrow." };
}

/** A stop being put back is normal for a few seconds; past this it needs the trader's eyes. */
export const UNPROTECTED_URGENT_AFTER_MS = 30_000;

/** How long a row has been without a working stop (ms), or null when unknown / not unprotected. */
export function unprotectedForMs(p: { state: string; since?: string | null }, nowMs: number, openedAt?: string | null): number | null {
  if (p.state !== "unprotected") return null;
  // naked_since is set only by the LIVE supervisor's broker check: a paper row (or a live one while
  // Angel's position book is unreadable) has none — fall back to the open time.
  for (const at of [p.since, openedAt]) {
    if (!at) continue;
    const t = Date.parse(at);
    if (Number.isFinite(t)) return Math.max(0, nowMs - t);
  }
  return null;
}

/**
 * Urgent = act by hand, or no stop for longer than UNPROTECTED_URGENT_AFTER_MS, timed from `since`,
 * else the open time. FAILS LOUD: with neither usable, an unprotected row is urgent at once.
 */
export function protectionIsUrgent(p: { state: string; since?: string | null }, nowMs: number, openedAt?: string | null): boolean {
  if (p.state === "act_by_hand") return true;
  if (p.state !== "unprotected") return false;
  const ms = unprotectedForMs(p, nowMs, openedAt);
  return ms === null || ms > UNPROTECTED_URGENT_AFTER_MS;
}

/** What to do about an urgent row, by lane: a PAPER row never sends the trader to the Angel app. */
export function urgentAction(state: string, mode: "paper" | "live" | null): string {
  if (mode === "paper") return "Paper trade: no real money at risk. Tell Prince.";
  return state === "act_by_hand"
    ? "Close it in the Angel app (or place your own stop), then tell Prince."
    : "Check it in the Angel app; if it stays without a stop, close it there and tell Prince.";
}
