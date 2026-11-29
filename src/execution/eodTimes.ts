// Wave 2 R3b — end-of-day times (pure). The facts BasTrade's own square-off must beat, and the
// defaults it proposes. THE TIMES ARE THE TRADER'S DECISION (docs/runbooks/square-off.md).
//
// Facts (docs/research/2026-11-28-algo/01-regulation.md, 06-futures.md):
//   • Angel auto-squares equity MIS at 15:10 (since the 3 Aug 2026 closing-auction change), and
//     charges ₹20 per executed auto square-off order. Its support page still says 15:15 (stale).
//   • SmartAPI rejects order entry 15:15–15:20; stop-loss orders on closing-auction (CAS) stocks
//     are refused 15:15–15:40; from 7 Dec 2026 the closing auction runs 15:30–15:40.
//   • Angel squares F&O intraday at 15:20. F&O trades until 15:45 (the post-7-Dec intraday cut-off
//     is unpublished); expiring index contracts stop trading at 15:30.
//
// So the OLD 15:15 "trading_end" square-off (v1's paper EOD) was always AFTER Angel's 15:10 RMS:
// live, it could never run first; it also sat inside SmartAPI's 15:15–15:20 reject window.

import type { Settings } from "../engine/types.ts";

/** Angel's equity MIS auto square-off (RMS). Our live equity square-off must finish before it. */
export const ANGEL_EQ_MIS_SQUAREOFF = "15:10";
/** Angel's F&O intraday auto square-off. */
export const ANGEL_FO_MIS_SQUAREOFF = "15:20";
/** SmartAPI refuses order entry from here to 15:20 — no order of ours can be placed then. */
export const SMARTAPI_ENTRY_BLOCK_FROM = "15:15";
/** The latest our futures square-off may run (the entry block; also "by 15:15 on expiry day"). */
export const FUT_SQUAREOFF_LATEST = "15:15";

/**
 * Wave 2 F3 — the F&O session close (IST): DAY orders lapse here. 15:30 until 6 Dec 2026; from
 * 7 Dec 2026 F&O trades until 15:45 (06 §1 item 5, [F15]); expiring index contracts still stop at
 * 15:30 on expiry day (no ticks after it, so nothing can fill).
 */
export const NFO_CLOSE_UNTIL_2026_12_06 = "15:30";
export const NFO_CLOSE = "15:45";
export const NFO_CLOSE_CHANGE_DATE = "2026-12-07";

/** The F&O close on IST date `date` ("YYYY-MM-DD"). */
export function nfoCloseTime(date: string): string {
  return date < NFO_CLOSE_CHANGE_DATE ? NFO_CLOSE_UNTIL_2026_12_06 : NFO_CLOSE;
}

/** Proposed defaults (the trader decides). */
export const DEFAULT_LAST_ENTRY_TIME = "14:55";
export const DEFAULT_SQUARE_OFF_TIME = "15:00";
export const DEFAULT_FUT_SQUARE_OFF_TIME = "15:10";

export type EodSegment = "EQ" | "FUT";

export interface SquareOffWindow {
  /** When our square-off starts (IST "HH:MM"). */
  at: string;
  /**
   * LIVE: from here no order of ours is sent any more (Angel's RMS owns the position; the
   * supervisor books what it did). Paper has no deadline.
   */
  deadline: string;
}

/**
 * The square-off window of a segment. A configured time at / past the deadline is clamped to one
 * minute before it (the dashboard refuses such a value; an older DB row could still carry one).
 * `expiryToday` (FUT): the expiring contract is out by 15:15 at the latest.
 */
export function squareOffWindow(segment: EodSegment, settings: Pick<Settings, "squareOffTime" | "futSquareOffTime">, expiryToday = false): SquareOffWindow {
  if (segment === "EQ") {
    const deadline = ANGEL_EQ_MIS_SQUAREOFF;
    return { at: clampBefore(settings.squareOffTime ?? DEFAULT_SQUARE_OFF_TIME, deadline), deadline };
  }
  const deadline = FUT_SQUAREOFF_LATEST; // before SmartAPI's 15:15 block and Angel's 15:20
  let at = clampBefore(settings.futSquareOffTime ?? DEFAULT_FUT_SQUARE_OFF_TIME, deadline);
  if (expiryToday && at > FUT_SQUAREOFF_LATEST) at = FUT_SQUAREOFF_LATEST;
  return { at, deadline };
}

/** `t` if it is before `limit`, else one minute before `limit` (both "HH:MM"). */
function clampBefore(t: string, limit: string): string {
  if (/^([01]\d|2[0-3]):[0-5]\d$/.test(t) && t < limit) return t;
  const [h, m] = limit.split(":").map(Number) as [number, number];
  const min = h * 60 + m - 1;
  return `${String(Math.floor(min / 60)).padStart(2, "0")}:${String(min % 60).padStart(2, "0")}`;
}

/**
 * R3b nit N3 — the end-of-day ORDER checks, one place for the dashboard API and the futures CLI.
 * Each pair is checked only when both are known (futLastEntry is not a stored setting yet — F4 —
 * so in the API it is checked as soon as it is). Returns an error message, or null when fine.
 */
export function validateEodOrder(s: {
  lastEntryTime?: string | undefined;
  squareOffTime?: string | undefined;
  futLastEntry?: string | undefined;
  futSquareOffTime?: string | undefined;
}): string | null {
  for (const k of ["squareOffTime", "futSquareOffTime"] as const) {
    const v = s[k];
    if (v !== undefined && v < MARKET_OPEN_HHMM) return `${k} must be on/after ${MARKET_OPEN_HHMM} (got ${v})`;
  }
  if (s.lastEntryTime !== undefined && s.squareOffTime !== undefined && s.lastEntryTime >= s.squareOffTime) {
    return `lastEntryTime (${s.lastEntryTime}) must be before squareOffTime (${s.squareOffTime})`;
  }
  if (s.futLastEntry !== undefined && s.futSquareOffTime !== undefined && s.futLastEntry > s.futSquareOffTime) {
    return `futLastEntry (${s.futLastEntry}) must not be after futSquareOffTime (${s.futSquareOffTime})`;
  }
  return null;
}

/** The normal-market open (mirrors src/util/calendar.ts MARKET_OPEN; kept local so this stays dependency-free). */
const MARKET_OPEN_HHMM = "09:15";
