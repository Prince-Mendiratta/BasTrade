// Wave 2 F5 — pure NSE trading-calendar helpers for the futures backtest (no I/O, no clock).
//
// Dates are IST calendar dates "YYYY-MM-DD" and are handled as UTC midnights, so the result never
// depends on the host time zone. A trading day = a weekday not in the holiday list. Every helper
// defaults to live's merged NSE calendar ({@link nseHolidays}: the built-in list + NSE_HOLIDAYS, R3b
// review L3); the CLI's --holidays replaces it. A day
// that returns zero candles is also treated as a non-trading day by the replay.
//
// R3b — the LIVE resolver (src/broker/instruments.ts resolveFuture) now counts roll days with the
// same NSE calendar (src/util/calendar.ts), so the backtest's roll day matches live.

import { NSE_CALENDAR_COMPLETE_UNTIL, NSE_HOLIDAYS_BUILTIN, nseCalendar } from "../util/calendar.ts";

/** Holidays as a list or a set of "YYYY-MM-DD". */
export type Holidays = readonly string[] | ReadonlySet<string>;

/**
 * NSE trading holidays (weekdays only) for the Equity and Equity Derivatives (F&O) segment.
 *
 * R3b — this is now THE shared NSE calendar's built-in list (src/util/calendar.ts), verified
 * against NSE's PRIMARY sources on 29 Nov 2026: circular NSE/FAOP/71777 (12 Dec 2025, 15 dates)
 * plus NSE's holiday master, which adds 15 Jan 2026 (Municipal Corporation Election -
 * Maharashtra, declared after the circular; F5's third-party list missed it).
 *
 * 2027 — NSE had NOT published the 2027 list as of 29 Nov 2026. Only 26 Jan (Republic Day) is
 * included (provisional), evidenced by the live scrip master's Monday 25 Jan 2027 expiry
 * (06-futures.md §8). Until the circular is out the report warns for windows in 2027.
 */
export const NSE_TRADING_HOLIDAYS: readonly string[] = NSE_HOLIDAYS_BUILTIN;

/**
 * R3b review L3 — the DEFAULT holidays of every backtest helper: the SAME merged calendar live uses
 * (the built-in list + NSE_HOLIDAYS), so the backtest's roll days match live resolveFuture's.
 */
export function nseHolidays(): ReadonlySet<string> {
  return nseCalendar().holidaySet();
}

/** The first date the built-in list does NOT fully cover (the 2027 circular is not out yet). */
export const NSE_HOLIDAYS_COMPLETE_UNTIL = NSE_CALENDAR_COMPLETE_UNTIL;

const DAY_MS = 86_400_000;

function toUtc(date: string): number {
  const m = /^(\d{4})-(\d{2})-(\d{2})$/.exec(date);
  if (!m) throw new RangeError(`futuresCalendar: not a YYYY-MM-DD date: "${date}"`);
  return Date.UTC(Number(m[1]), Number(m[2]) - 1, Number(m[3]));
}

function fromUtc(ms: number): string {
  return new Date(ms).toISOString().slice(0, 10);
}

/** `date` shifted by `days` calendar days. */
export function addDays(date: string, days: number): string {
  return fromUtc(toUtc(date) + days * DAY_MS);
}

function has(holidays: Holidays, date: string): boolean {
  return holidays instanceof Set ? holidays.has(date) : (holidays as readonly string[]).includes(date);
}

/** Mon–Fri and not a listed holiday. */
export function isTradingDay(date: string, holidays: Holidays = nseHolidays()): boolean {
  const dow = new Date(toUtc(date)).getUTCDay();
  return dow !== 0 && dow !== 6 && !has(holidays, date);
}

/** Every trading day in [from, to], ascending. */
export function tradingDaysInRange(from: string, to: string, holidays: Holidays = nseHolidays()): string[] {
  const out: string[] = [];
  for (let ms = toUtc(from); ms <= toUtc(to); ms += DAY_MS) {
    const d = fromUtc(ms);
    if (isTradingDay(d, holidays)) out.push(d);
  }
  return out;
}

/**
 * Trading days in [date, expiry], both inclusive: 1 on the expiry day itself, 0 after expiry.
 * This is the count the roll rule compares with `rollDays` (06 §10.4: "3 trading days before
 * expiry" for 29 Dec 2026 is 24 Dec, with 25 Dec a holiday).
 */
export function tradingDaysToExpiry(date: string, expiry: string, holidays: Holidays = nseHolidays()): number {
  if (date > expiry) return 0;
  return tradingDaysInRange(date, expiry, holidays).length;
}

/**
 * NSE monthly index-futures expiry for (year, month 1–12): the LAST TUESDAY of the month, or the
 * previous trading day if that Tuesday is a holiday (06 §4.2; Tuesday expiries since Sep 2025).
 * Rule-derived: the live scrip master is authoritative wherever it lists the contract.
 */
export function monthlyExpiry(year: number, month: number, holidays: Holidays = nseHolidays()): string {
  // The last day of the month, then back to Tuesday (getUTCDay 2).
  let ms = Date.UTC(year, month, 0);
  while (new Date(ms).getUTCDay() !== 2) ms -= DAY_MS;
  let d = fromUtc(ms);
  while (!isTradingDay(d, holidays)) d = addDays(d, -1);
  return d;
}
