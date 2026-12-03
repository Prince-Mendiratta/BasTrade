// MCX M2 — THE market-calendar interface: a per-date SESSION TABLE (pure: no I/O, no clock).
//
// For an exchange and an IST date a MarketCalendar answers `null` (closed) or one or more sessions
// `{open, close}` in IST "HH:MM". The NSE calendar (src/util/calendar.ts TradingCalendar) and the
// MCX calendar (src/util/mcxCalendar.ts McxCalendar) both implement it; the per-segment times and
// the union view across segments are in src/util/segmentTimes.ts.
//
// Rules every implementation keeps:
//   • a session is inside ONE IST date: open < close ≤ 23:59 (no session crosses midnight), so the
//     IST date stays the trading-day key everywhere (day_state, lockouts, idempotency, eod_run);
//   • sessions of a date are sorted and do not overlap; a closed date is `null`, never `[]`;
//   • "in session" is open ≤ t ≤ close at minute granularity: the close MINUTE counts (as NSE's
//     inMarketHours always did: 15:30 is in, 15:31 is out).

import { addDays, istMidnight } from "./calendar.ts";

/** The exchanges that own a trading calendar (NFO trades on NSE's calendar). */
export type CalendarExchange = "NSE" | "MCX";

/**
 * `regular` a normal day; `morning_only` / `evening_only` an MCX holiday that closes one half (e.g.
 * New Year: morning only; most MCX holidays: evening only, from 17:00); `special` a weekend live
 * session (budget day, muhurat), traded only when the calendar is told to.
 */
export type SessionKind = "regular" | "morning_only" | "evening_only" | "special";

export interface DaySession {
  /** IST "HH:MM", inclusive. */
  readonly open: string;
  /** IST "HH:MM", inclusive (the close minute is in session); always ≤ 23:59. */
  readonly close: string;
  readonly kind: SessionKind;
}

export interface CoverageWarning {
  completeUntil: string;
  /** Days of published data left (≤ 0 = already past it). */
  daysLeft: number;
}

export interface MarketCalendar {
  readonly exchange: CalendarExchange;
  /** The last date the calendar's data is complete for; `coverageWarning` turns it into a P1. */
  readonly completeUntil: string;
  /** The day's sessions BasTrade trades, sorted; `null` = closed (or no data). */
  sessions(date: string): readonly DaySession[] | null;
  /** `sessions(date) !== null`. */
  isTradingDay(date: string): boolean;
  /** Is `at` inside one of its IST date's sessions? */
  inSession(at: Date): boolean;
  /** The first open / the last close of `date` (null when closed). */
  openOf(date: string): string | null;
  closeOf(date: string): string | null;
  tradingDaysInRange(from: string, to: string): string[];
  tradingDaysToExpiry(date: string, expiry: string): number;
  previousTradingDay(date: string): string;
  nextTradingDay(date: string): string;
  coverageWarning(today: string, withinDays?: number): CoverageWarning | null;
}

/** No session may close later than this (the IST-day invariant). */
export const LATEST_SESSION_CLOSE = "23:59";

const DAY_MS = 86_400_000;

/** Strict "HH:MM" (00:00–23:59) → minutes since midnight; throws on anything else. */
export function hhmmToMinutes(hhmm: string): number {
  const m = /^([01]\d|2[0-3]):([0-5]\d)$/.exec(hhmm);
  if (!m) throw new RangeError(`expected HH:MM (00:00–23:59), got "${hhmm}"`);
  return Number(m[1]) * 60 + Number(m[2]);
}

/** Whole minutes since midnight (0–1439) → "HH:MM"; throws outside the day. */
export function minutesToHhmm(min: number): string {
  if (!Number.isInteger(min) || min < 0 || min > 1439) throw new RangeError(`minutes must be a whole number in 0–1439, got ${min}`);
  return `${String(Math.floor(min / 60)).padStart(2, "0")}:${String(min % 60).padStart(2, "0")}`;
}

/** The instant of "HH:MM" IST on IST date `date`. */
export function istInstant(date: string, hhmm: string): Date {
  return new Date(istMidnight(date).getTime() + hhmmToMinutes(hhmm) * 60_000);
}

/** Is IST "HH:MM" `t` inside one of `sessions` (open ≤ t ≤ close)? */
export function inSessions(t: string, sessions: readonly DaySession[] | null): boolean {
  if (!sessions) return false;
  for (const s of sessions) if (t >= s.open && t <= s.close) return true;
  return false;
}

/** THE guard: throws unless `sessions` is null or sorted, non-overlapping, each open < close ≤ 23:59. */
export function assertSessionsWithinDay(date: string, sessions: readonly DaySession[] | null): void {
  if (sessions === null) return;
  if (sessions.length === 0) throw new RangeError(`calendar: ${date} has an empty session list (a closed day is null)`);
  let prevClose = -1;
  for (const s of sessions) {
    const o = hhmmToMinutes(s.open);
    const c = hhmmToMinutes(s.close);
    if (c <= o) throw new RangeError(`calendar: ${date} session ${s.open}–${s.close} is empty or crosses midnight`);
    if (s.close > LATEST_SESSION_CLOSE) throw new RangeError(`calendar: ${date} session closes after ${LATEST_SESSION_CLOSE}`);
    if (o <= prevClose) throw new RangeError(`calendar: ${date} sessions overlap or are unsorted at ${s.open}`);
    prevClose = c;
  }
}

// ── generic navigation (for calendars that only define isTradingDay) ────────────────────────

function utcOf(date: string): number {
  const m = /^(\d{4})-(\d{2})-(\d{2})$/.exec(date);
  if (!m) throw new RangeError(`calendar: not a YYYY-MM-DD date: "${date}"`);
  return Date.UTC(Number(m[1]), Number(m[2]) - 1, Number(m[3]));
}

/** Every date in [from, to] (inclusive) on which `isTradingDay` holds, ascending. */
export function tradingDaysInRangeOf(isTradingDay: (d: string) => boolean, from: string, to: string): string[] {
  const out: string[] = [];
  for (let ms = utcOf(from); ms <= utcOf(to); ms += DAY_MS) {
    const d = new Date(ms).toISOString().slice(0, 10);
    if (isTradingDay(d)) out.push(d);
  }
  return out;
}

/** The nearest trading day strictly before `date` (searches 30 days, as the NSE calendar does). */
export function previousTradingDayOf(isTradingDay: (d: string) => boolean, date: string): string {
  let d = addDays(date, -1);
  for (let i = 0; i < 30 && !isTradingDay(d); i++) d = addDays(d, -1);
  return d;
}

/** The nearest trading day strictly after `date` (searches 30 days, as the NSE calendar does). */
export function nextTradingDayOf(isTradingDay: (d: string) => boolean, date: string): string {
  let d = addDays(date, 1);
  for (let i = 0; i < 30 && !isTradingDay(d); i++) d = addDays(d, 1);
  return d;
}

/** Whole days from `today` to `until` (negative when past). */
export function daysBetween(today: string, until: string): number {
  return Math.round((utcOf(until) - utcOf(today)) / DAY_MS);
}
