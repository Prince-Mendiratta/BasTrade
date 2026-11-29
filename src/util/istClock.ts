// Wave 2 R3a — tiny IST wall-clock helpers for the R3a schedulers (session auto-mint, scrip-master
// refresh, feed watchdog). IST is UTC+05:30 with no DST. R3b's NSE calendar supersedes the
// weekday-only trading-day default; every scheduler here takes the predicate injected.

const IST_OFFSET_MS = 5.5 * 60 * 60 * 1000;

/** The IST calendar date of `d`, "YYYY-MM-DD". */
export function istDate(d: Date): string {
  return new Date(d.getTime() + IST_OFFSET_MS).toISOString().slice(0, 10);
}

/** Minutes since IST midnight of `d` (0..1439). */
export function istMinute(d: Date): number {
  const ist = new Date(d.getTime() + IST_OFFSET_MS);
  return ist.getUTCHours() * 60 + ist.getUTCMinutes();
}

/** "HH:MM" → minutes since midnight; throws on anything else. */
export function parseHhmm(raw: string): number {
  const m = /^(\d{1,2}):(\d{2})$/.exec(raw.trim());
  if (!m) throw new Error(`expected HH:MM, got "${raw}"`);
  const h = Number(m[1]);
  const min = Number(m[2]);
  if (h > 23 || min > 59) throw new Error(`expected HH:MM, got "${raw}"`);
  return h * 60 + min;
}

/** Default trading-day rule: Monday–Friday, minus `holidays` (IST ISO dates). */
export function weekdayTradingDay(holidays: readonly string[] = []): (isoDate: string) => boolean {
  const off = new Set(holidays);
  return (isoDate) => {
    const day = new Date(`${isoDate}T00:00:00Z`).getUTCDay();
    return day !== 0 && day !== 6 && !off.has(isoDate);
  };
}

/** True iff ISO `stamp` falls on an EARLIER IST calendar date than `now`. Unparseable → true. */
export function isEarlierIstDay(stamp: string, now: Date): boolean {
  const t = Date.parse(stamp);
  if (!Number.isFinite(t)) return true;
  return istDate(new Date(t)) < istDate(now);
}
