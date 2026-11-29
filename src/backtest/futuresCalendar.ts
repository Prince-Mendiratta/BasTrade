// Wave 2 F5 — pure NSE trading-calendar helpers for the futures backtest (no I/O, no clock).
//
// Dates are IST calendar dates "YYYY-MM-DD" and are handled as UTC midnights, so the result never
// depends on the host time zone. A trading day = a weekday not in the holiday list. Every helper
// defaults to the built-in {@link NSE_TRADING_HOLIDAYS}; the CLI's --holidays replaces it. A day
// that returns zero candles is also treated as a non-trading day by the replay.
//
// NOTE: the LIVE resolver (src/broker/instruments.ts resolveFuture) still counts weekdays only, until
// R3 brings the live NSE calendar, so around a holiday the backtest's roll day can differ from live
// by a day. The futures report says so.

/** Holidays as a list or a set of "YYYY-MM-DD". */
export type Holidays = readonly string[] | ReadonlySet<string>;

/**
 * NSE trading holidays (weekdays only) for the Equity and Equity Derivatives (F&O) segment.
 *
 * 2026 — NSE circular "Trading holidays for the calendar year 2026" (F&O segment, FAOP71777,
 * 12 Dec 2025). The NSE site timed out when fetched on 29 Nov 2026, so the 15 dates were taken
 * from two independent reproductions of it that agree date for date (tickertape.in "NSE holidays
 * 2026", updated 30 Dec 2025; upstox.com "NSE holidays", "verified by the NSE circular").
 * Weekend holidays (15 Feb, 21 Mar, 15 Aug, 8 Nov — Muhurat trading) need no entry.
 *
 * 2027 — NSE had NOT published the 2027 list as of 29 Nov 2026. Only 26 Jan (Republic Day) is
 * included, evidenced by the live scrip master's Monday 25 Jan 2027 expiry (06-futures.md §8).
 * Add the rest when the circular is out; until then the report warns for windows in 2027.
 */
export const NSE_TRADING_HOLIDAYS: readonly string[] = [
  "2026-01-26", // Republic Day
  "2026-03-03", // Holi
  "2026-03-26", // Shri Ram Navami
  "2026-03-31", // Shri Mahavir Jayanti
  "2026-04-03", // Good Friday
  "2026-04-14", // Dr. Baba Saheb Ambedkar Jayanti
  "2026-05-01", // Maharashtra Day
  "2026-05-28", // Bakri Id
  "2026-06-26", // Muharram
  "2026-09-14", // Ganesh Chaturthi
  "2026-10-02", // Mahatma Gandhi Jayanti
  "2026-10-20", // Dussehra
  "2026-11-10", // Diwali-Balipratipada
  "2026-11-24", // Prakash Gurpurb Sri Guru Nanak Dev
  "2026-12-25", // Christmas
  "2027-01-26", // Republic Day (2027 list not yet published; see above)
];

/** The first date the built-in list does NOT fully cover (the 2027 circular is not out yet). */
export const NSE_HOLIDAYS_COMPLETE_UNTIL = "2026-12-31";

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
export function isTradingDay(date: string, holidays: Holidays = NSE_TRADING_HOLIDAYS): boolean {
  const dow = new Date(toUtc(date)).getUTCDay();
  return dow !== 0 && dow !== 6 && !has(holidays, date);
}

/** Every trading day in [from, to], ascending. */
export function tradingDaysInRange(from: string, to: string, holidays: Holidays = NSE_TRADING_HOLIDAYS): string[] {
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
export function tradingDaysToExpiry(date: string, expiry: string, holidays: Holidays = NSE_TRADING_HOLIDAYS): number {
  if (date > expiry) return 0;
  return tradingDaysInRange(date, expiry, holidays).length;
}

/**
 * NSE monthly index-futures expiry for (year, month 1–12): the LAST TUESDAY of the month, or the
 * previous trading day if that Tuesday is a holiday (06 §4.2; Tuesday expiries since Sep 2025).
 * Rule-derived: the live scrip master is authoritative wherever it lists the contract.
 */
export function monthlyExpiry(year: number, month: number, holidays: Holidays = NSE_TRADING_HOLIDAYS): string {
  // The last day of the month, then back to Tuesday (getUTCDay 2).
  let ms = Date.UTC(year, month, 0);
  while (new Date(ms).getUTCDay() !== 2) ms -= DAY_MS;
  let d = fromUtc(ms);
  while (!isTradingDay(d, holidays)) d = addDays(d, -1);
  return d;
}
