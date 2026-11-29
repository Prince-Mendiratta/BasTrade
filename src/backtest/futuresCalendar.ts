// Wave 2 F5 — pure NSE trading-calendar helpers for the futures backtest (no I/O, no clock).
//
// Dates are IST calendar dates "YYYY-MM-DD" and are handled as UTC midnights, so the result never
// depends on the host time zone. A trading day = a weekday not in the caller's holiday list. The
// backtest has no authoritative NSE holiday source yet (07 §5, open item for Prince): the caller
// passes the holidays it knows, and the report states the list used. A day that returns zero
// candles is also treated as a non-trading day by the replay.

/** Holidays as a list or a set of "YYYY-MM-DD". */
export type Holidays = readonly string[] | ReadonlySet<string>;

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
export function isTradingDay(date: string, holidays: Holidays = []): boolean {
  const dow = new Date(toUtc(date)).getUTCDay();
  return dow !== 0 && dow !== 6 && !has(holidays, date);
}

/** Every trading day in [from, to], ascending. */
export function tradingDaysInRange(from: string, to: string, holidays: Holidays = []): string[] {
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
export function tradingDaysToExpiry(date: string, expiry: string, holidays: Holidays = []): number {
  if (date > expiry) return 0;
  return tradingDaysInRange(date, expiry, holidays).length;
}

/**
 * NSE monthly index-futures expiry for (year, month 1–12): the LAST TUESDAY of the month, or the
 * previous trading day if that Tuesday is a holiday (06 §4.2; Tuesday expiries since Sep 2025).
 * Rule-derived: the live scrip master is authoritative wherever it lists the contract.
 */
export function monthlyExpiry(year: number, month: number, holidays: Holidays = []): string {
  // The last day of the month, then back to Tuesday (getUTCDay 2).
  let ms = Date.UTC(year, month, 0);
  while (new Date(ms).getUTCDay() !== 2) ms -= DAY_MS;
  let d = fromUtc(ms);
  while (!isTradingDay(d, holidays)) d = addDays(d, -1);
  return d;
}
