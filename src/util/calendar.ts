// Wave 2 R3b — THE NSE trading calendar and the IST date helpers (pure: no I/O, no clock).
//
// One module, used everywhere a "trading day" or an IST "today" is computed: the supervisor's
// trading window, resolveFuture's roll-day count, the square-off watchdog, the alert worker's
// hours, and the futures backtest (src/backtest/futuresCalendar.ts re-exports from here).
//
// Dates are IST calendar dates "YYYY-MM-DD", handled as UTC midnights, so nothing depends on the
// host time zone (the VM runs in UTC). IST is UTC+05:30 with no DST.
//
// ── Holidays: source ─────────────────────────────────────────────────────────────────────────
// PRIMARY sources, fetched 29 Nov 2026 (crawl4ai fetch core):
//   • NSE circular NSE/FAOP/71777 (F&O) — "Trading holidays for the calendar year 2026",
//     12 Dec 2025: https://nsearchives.nseindia.com/content/circulars/FAOP71777.pdf
//     (the equity twin is NSE/CMTR/71775 of the same date). 15 weekday holidays.
//   • NSE's own holiday master, https://www.nseindia.com/api/holiday-master?type=trading
//     (segments CM and FO identical): the 15 circular dates PLUS 15 Jan 2026, "Municipal
//     Corporation Election - Maharashtra", a holiday declared after the annual circular. F5's
//     list (from third-party pages) missed it; it is in the past, so only backtests change.
//   • NSE published NO 2027 list as of 29 Nov 2026 (the holiday master and the holidays page
//     carry 2026 only). 26 Jan 2027 (Republic Day) is kept PROVISIONALLY: the live scrip master
//     lists the January 2027 index future expiring on Monday 25 Jan 2027 (06-futures.md §8),
//     which is what a Tuesday 26 Jan holiday implies. The calendar is COMPLETE only through
//     NSE_CALENDAR_COMPLETE_UNTIL; `coverageWarning` turns that into a P1 30 days ahead.
// NSE_HOLIDAYS (env, comma-separated YYYY-MM-DD) merges ON TOP of the built-in list (an addition,
// not a stopgap); env NSE_CALENDAR_COMPLETE_UNTIL then declares how far that merged list is
// complete (e.g. 2027-12-31 once 2027's holidays are in NSE_HOLIDAYS), which stops the P1.
//
// ── Special sessions ─────────────────────────────────────────────────────────────────────────
// Weekend live sessions are DATA, and are treated READ-ONLY by default (no entries, no
// square-off orders, the supervisor does not act): BasTrade does not trade them unless a
// calendar is built with `tradeSpecialSessions: true`.
//
// ── MCX M2: the session table ────────────────────────────────────────────────────────────────
// TradingCalendar implements MarketCalendar (src/util/marketCalendar.ts): `sessions(date)` is the
// NSE day as a session table (one 09:15–15:30 session, a traded special session's hours, or null),
// and `sessionHours` / `inMarketHours` are now read from it, with unchanged results. The MCX
// calendar is src/util/mcxCalendar.ts; per-segment times and the union view, src/util/segmentTimes.ts.

import type { CoverageWarning, DaySession, MarketCalendar } from "./marketCalendar.ts";

/** IST is UTC+05:30 (no DST). */
export const IST_OFFSET_MS = 5.5 * 60 * 60 * 1000;
const DAY_MS = 86_400_000;

// ── IST helpers (R24: every "today" is the IST date, never the UTC one) ─────────────────────

/** The IST calendar date of an instant, "YYYY-MM-DD". 00:00–05:30 IST is already "today". */
export function istDate(at: Date): string {
  return new Date(at.getTime() + IST_OFFSET_MS).toISOString().slice(0, 10);
}

/** The IST wall-clock time of an instant, "HH:MM". */
export function istHHMM(at: Date): string {
  return new Date(at.getTime() + IST_OFFSET_MS).toISOString().slice(11, 16);
}

/** The IST wall-clock time of an instant as minutes since IST midnight. */
export function istMinutes(at: Date): number {
  const ist = new Date(at.getTime() + IST_OFFSET_MS);
  return ist.getUTCHours() * 60 + ist.getUTCMinutes();
}

/** The instant of 00:00 IST on `date` (an IST "YYYY-MM-DD"). */
export function istMidnight(date: string): Date {
  return new Date(toUtc(date) - IST_OFFSET_MS);
}

/** Strict "HH:MM" (00:00–23:59) → minutes since midnight, or null if malformed. */
export function hhmmMinutes(v: unknown): number | null {
  if (typeof v !== "string") return null;
  const m = /^([01]\d|2[0-3]):([0-5]\d)$/.exec(v);
  return m ? Number(m[1]) * 60 + Number(m[2]) : null;
}

/** R3a — strict "HH:MM" → minutes since midnight; THROWS on anything else (config-time parsing). */
export function parseHhmm(raw: string): number {
  const m = hhmmMinutes(raw.trim());
  if (m === null) throw new Error(`expected HH:MM, got "${raw}"`);
  return m;
}

/** R3a — true iff ISO `stamp` falls on an EARLIER IST calendar date than `now`. Unparseable → true. */
export function isEarlierIstDay(stamp: string, now: Date): boolean {
  const t = Date.parse(stamp);
  if (!Number.isFinite(t)) return true;
  return istDate(new Date(t)) < istDate(now);
}

/** The earlier of two "HH:MM" strings (both must be well formed). */
export function minHHMM(a: string, b: string): string {
  return a <= b ? a : b;
}

// ── The data ─────────────────────────────────────────────────────────────────────────────────

export interface Holiday {
  date: string;
  name: string;
  /** False for an entry NSE has not confirmed yet (see the header). */
  confirmed: boolean;
}

/** NSE trading holidays on WEEKDAYS (Equity = Equity Derivatives). Weekend holidays need no entry. */
export const NSE_HOLIDAY_LIST: readonly Holiday[] = [
  { date: "2026-01-15", name: "Municipal Corporation Election - Maharashtra", confirmed: true },
  { date: "2026-01-26", name: "Republic Day", confirmed: true },
  { date: "2026-03-03", name: "Holi", confirmed: true },
  { date: "2026-03-26", name: "Shri Ram Navami", confirmed: true },
  { date: "2026-03-31", name: "Shri Mahavir Jayanti", confirmed: true },
  { date: "2026-04-03", name: "Good Friday", confirmed: true },
  { date: "2026-04-14", name: "Dr. Baba Saheb Ambedkar Jayanti", confirmed: true },
  { date: "2026-05-01", name: "Maharashtra Day", confirmed: true },
  { date: "2026-05-28", name: "Bakri Id", confirmed: true },
  { date: "2026-06-26", name: "Muharram", confirmed: true },
  { date: "2026-09-14", name: "Ganesh Chaturthi", confirmed: true },
  { date: "2026-10-02", name: "Mahatma Gandhi Jayanti", confirmed: true },
  { date: "2026-10-20", name: "Dussehra", confirmed: true },
  { date: "2026-11-10", name: "Diwali-Balipratipada", confirmed: true },
  { date: "2026-11-24", name: "Prakash Gurpurb Sri Guru Nanak Dev", confirmed: true },
  { date: "2026-12-25", name: "Christmas", confirmed: true },
  { date: "2027-01-26", name: "Republic Day (2027 list not yet published)", confirmed: false },
];

/** The built-in holiday dates. */
export const NSE_HOLIDAYS_BUILTIN: readonly string[] = NSE_HOLIDAY_LIST.map((h) => h.date);

/** The last date the built-in list fully covers (NSE's 2027 circular is not out yet). */
export const NSE_CALENDAR_COMPLETE_UNTIL = "2026-12-31";

/** Where the list came from, for reports and the runbook. */
export const NSE_CALENDAR_SOURCE = {
  primary: true,
  fetchedOn: "2026-11-29",
  documents: [
    "NSE/FAOP/71777 (12 Dec 2025) https://nsearchives.nseindia.com/content/circulars/FAOP71777.pdf",
    "NSE holiday master https://www.nseindia.com/api/holiday-master?type=trading (CM + FO)",
    "NSE/FAOP/72352 (16 Jan 2026) budget session; NSE/CMTR/76941 + NSE/FAOP/76940 (19 Oct 2026) muhurat",
  ],
} as const;

export interface SpecialSession {
  date: string;
  kind: "budget" | "muhurat" | "other";
  /** Normal-market open / close, IST "HH:MM". */
  open: string;
  close: string;
  source: string;
}

/** Weekend live sessions (read-only by default). */
export const NSE_SPECIAL_SESSIONS: readonly SpecialSession[] = [
  { date: "2026-02-01", kind: "budget", open: "09:15", close: "15:30", source: "NSE/FAOP/72352" },
  // Equity CTS 14:20 → CAS stocks close 15:15 (auction to 15:35); F&O 14:20–15:40.
  { date: "2026-11-08", kind: "muhurat", open: "14:20", close: "15:30", source: "NSE/CMTR/76941, NSE/FAOP/76940" },
];

/** Normal market hours on a regular trading day (IST). */
export const MARKET_OPEN = "09:15";
export const MARKET_CLOSE = "15:30";

// ── The calendar ─────────────────────────────────────────────────────────────────────────────

export interface CalendarOptions {
  /** Extra holidays (e.g. NSE_HOLIDAYS); merged on top of the built-in list. */
  extraHolidays?: readonly string[];
  /** Replace the built-in holiday list entirely (the backtest CLI's --holidays). */
  holidays?: readonly string[];
  specialSessions?: readonly SpecialSession[];
  /** Trade special (weekend) sessions. Default false: they are read-only. */
  tradeSpecialSessions?: boolean;
  completeUntil?: string;
}

/** A regular NSE day as a session table (shared, read-only). */
const NSE_REGULAR_SESSIONS: readonly DaySession[] = Object.freeze([Object.freeze({ open: MARKET_OPEN, close: MARKET_CLOSE, kind: "regular" as const })]);

export class TradingCalendar implements MarketCalendar {
  readonly exchange = "NSE" as const;
  private readonly off: ReadonlySet<string>;
  private readonly specials: ReadonlyMap<string, SpecialSession>;
  private readonly tradeSpecials: boolean;
  readonly completeUntil: string;

  constructor(opts: CalendarOptions = {}) {
    this.off = new Set([...(opts.holidays ?? NSE_HOLIDAYS_BUILTIN), ...(opts.extraHolidays ?? [])]);
    this.specials = new Map((opts.specialSessions ?? NSE_SPECIAL_SESSIONS).map((s) => [s.date, s]));
    this.tradeSpecials = opts.tradeSpecialSessions ?? false;
    this.completeUntil = opts.completeUntil ?? NSE_CALENDAR_COMPLETE_UNTIL;
  }

  /** A listed holiday (weekday or not). */
  isHoliday(date: string): boolean {
    return this.off.has(date);
  }

  /** A weekend live session (budget day, muhurat), whether or not we trade it. */
  specialSession(date: string): SpecialSession | null {
    return this.specials.get(date) ?? null;
  }

  /**
   * A day BasTrade trades: Mon–Fri and not a holiday; a special session only when the calendar
   * trades them (default: read-only).
   */
  isTradingDay(date: string): boolean {
    assertDate(date);
    if (this.off.has(date)) return false;
    const dow = new Date(toUtc(date)).getUTCDay();
    if (dow !== 0 && dow !== 6) return true;
    return this.tradeSpecials && this.specials.has(date);
  }

  /**
   * MCX M2 — the day as a session table: null when it is not a trading day (holidays, weekends, and
   * special sessions unless traded); otherwise one session (09:15–15:30, or the special's hours).
   */
  sessions(date: string): readonly DaySession[] | null {
    if (!this.isTradingDay(date)) return null;
    const s = this.specials.get(date);
    return s ? [{ open: s.open, close: s.close, kind: "special" }] : NSE_REGULAR_SESSIONS;
  }

  /** The first open of `date` (null when it is not a trading day). */
  openOf(date: string): string | null {
    return this.sessions(date)?.[0]?.open ?? null;
  }

  /** The last close of `date` (null when it is not a trading day). */
  closeOf(date: string): string | null {
    const s = this.sessions(date);
    return s ? s[s.length - 1]!.close : null;
  }

  /** The normal-market hours of `date` (null when it is not a trading day). */
  sessionHours(date: string): { open: string; close: string } | null {
    const s = this.sessions(date);
    return s ? { open: s[0]!.open, close: s[s.length - 1]!.close } : null;
  }

  /** Is `at` inside a session (open ≤ t ≤ close, IST) of its trading day? */
  inSession(at: Date): boolean {
    const s = this.sessions(istDate(at));
    if (!s) return false;
    const t = istHHMM(at);
    return s.some((x) => t >= x.open && t <= x.close);
  }

  /** Is `at` inside the normal market (open ≤ t ≤ close, IST) of a trading day? */
  inMarketHours(at: Date): boolean {
    return this.inSession(at);
  }

  /** Every trading day in [from, to], ascending. */
  tradingDaysInRange(from: string, to: string): string[] {
    const out: string[] = [];
    for (let ms = toUtc(from); ms <= toUtc(to); ms += DAY_MS) {
      const d = fromUtc(ms);
      if (this.isTradingDay(d)) out.push(d);
    }
    return out;
  }

  /** Trading days in [date, expiry], both inclusive: 1 on the expiry day, 0 after it. */
  tradingDaysToExpiry(date: string, expiry: string): number {
    if (date > expiry) return 0;
    return this.tradingDaysInRange(date, expiry).length;
  }

  /** The nearest trading day strictly before `date`. */
  previousTradingDay(date: string): string {
    let d = addDays(date, -1);
    for (let i = 0; i < 30 && !this.isTradingDay(d); i++) d = addDays(d, -1);
    return d;
  }

  /** The nearest trading day strictly after `date`. */
  nextTradingDay(date: string): string {
    let d = addDays(date, 1);
    for (let i = 0; i < 30 && !this.isTradingDay(d); i++) d = addDays(d, 1);
    return d;
  }

  /**
   * The P1 for a calendar about to run out: null while more than `withinDays` days of coverage
   * remain; otherwise how many are left (≤ 0 = already past the published list).
   */
  coverageWarning(today: string, withinDays = 30): CoverageWarning | null {
    const daysLeft = Math.round((toUtc(this.completeUntil) - toUtc(today)) / DAY_MS);
    return daysLeft <= withinDays ? { completeUntil: this.completeUntil, daysLeft } : null;
  }

  /** Every holiday this calendar knows, as a set (no copy). */
  holidaySet(): ReadonlySet<string> {
    return this.off;
  }

  /** Every holiday this calendar knows (sorted). */
  holidays(): string[] {
    return [...this.off].sort();
  }
}

// ── date arithmetic ──────────────────────────────────────────────────────────────────────────

function assertDate(date: string): void {
  if (!/^\d{4}-\d{2}-\d{2}$/.test(date)) throw new RangeError(`calendar: not a YYYY-MM-DD date: "${date}"`);
}

function toUtc(date: string): number {
  const m = /^(\d{4})-(\d{2})-(\d{2})$/.exec(date);
  if (!m) throw new RangeError(`calendar: not a YYYY-MM-DD date: "${date}"`);
  return Date.UTC(Number(m[1]), Number(m[2]) - 1, Number(m[3]));
}

function fromUtc(ms: number): string {
  return new Date(ms).toISOString().slice(0, 10);
}

/** `date` shifted by `days` calendar days. */
export function addDays(date: string, days: number): string {
  return fromUtc(toUtc(date) + days * DAY_MS);
}

// ── the process-wide calendar ────────────────────────────────────────────────────────────────

let shared: TradingCalendar | null = null;

/**
 * The calendar the running system uses: the built-in NSE list + NSE_HOLIDAYS (read once from the
 * environment, lazily, so this module never imports config.ts).
 */
export function nseCalendar(): TradingCalendar {
  if (!shared) {
    // R3b review L2 — NSE_CALENDAR_COMPLETE_UNTIL declares the coverage NSE_HOLIDAYS added (a valid
    // date later than the built-in one); anything else keeps the built-in date.
    const declared = parseHolidayList(process.env.NSE_CALENDAR_COMPLETE_UNTIL)[0];
    shared = new TradingCalendar({
      extraHolidays: parseHolidayList(process.env.NSE_HOLIDAYS),
      ...(declared !== undefined && declared > NSE_CALENDAR_COMPLETE_UNTIL ? { completeUntil: declared } : {}),
    });
  }
  return shared;
}

/** TEST-ONLY — reset (or replace) the shared calendar. */
export function setNseCalendarForTests(c: TradingCalendar | null): void {
  shared = c;
}

/** Comma-separated YYYY-MM-DD → the real dates among them (anything else is ignored). */
export function parseHolidayList(raw: string | undefined): string[] {
  if (!raw) return [];
  return raw
    .split(",")
    .map((d) => d.trim())
    .filter((d) => {
      if (!/^\d{4}-\d{2}-\d{2}$/.test(d)) return false;
      const t = Date.parse(`${d}T00:00:00.000Z`);
      return Number.isFinite(t) && new Date(t).toISOString().slice(0, 10) === d;
    });
}
