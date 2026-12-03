// MCX M2 — THE MCX trading calendar (pure: no I/O, no clock). Sessions per IST date for MCX
// commodity futures, as a MarketCalendar (src/util/marketCalendar.ts). Nothing trades MCX yet:
// this is data and arithmetic for later batches (M3 instruments, M4 engine, M7 live wiring).
//
// Every fact here is listed with its source, verified flag and override in
// docs/research/2026-12-03-mcx/00-facts.md; the research is docs/research/2026-11-28-algo/09-mcx.md.
//
// ── Sessions (09 §2) ─────────────────────────────────────────────────────────────────────────
// Non-agri (bullion, energy, base metals) trade ONE continuous session 09:00 → close, where the
// close follows US daylight saving: 23:30 in US summer, 23:55 in US winter. MCX switches on the
// Monday after the US clock change, by circular. The close is therefore a DATED TABLE of switches
// (MCX_CLOSE_SWITCHES), never computed from a time-zone library:
//   • 9 Mar 2026 → 23:30 (MCX/TRD/068/2026, verified);
//   • 2 Nov 2026 → 23:55 until 12 Mar 2027 (MCX/TRD/550/2026, verified);
//   • 15 Mar 2027 → 23:30 and 8 Nov 2027 → 23:55: INFERRED from the US dates (circulars not out);
//   • 1 Jan – 8 Mar 2026 → 23:55: inferred (the summer timetable only began on 9 Mar 2026).
// Past the table's horizon (31 Dec of the year of its last switch) and before its first row there
// is NO DATA, and a date with no data is CLOSED (fail-closed: MCX is never traded on a guess).
// The 08:45–09:00 "special session" accepts cancellations only, so it is outside the session.
// Agri groups (09:00–21:00 select agri, 09:00–17:00 other agri; no DST shift) are data only.
//
// ── Holidays (09 §3) ─────────────────────────────────────────────────────────────────────────
// Each holiday closes the morning half (09:00–17:00), the evening half (17:00–close), or both. Most
// MCX holidays (11 of 2026's 16) close the MORNING only: trading starts at 17:00. New Year closes
// the EVENING (morning only, to 17:00). The 2027 list is NOT published (MCX issues it mid-
// December), so the list is complete only through MCX_CALENDAR_COMPLETE_UNTIL.
//
// ── Option-devolvement days (09 §5.5) ────────────────────────────────────────────────────────
// On a day any MCX option devolves into futures, Angel squares off ALL commodity intraday
// positions 45 minutes before the close instead of 15 (segmentTimes.ts brokerCutoff). The days
// come from the scrip master's OPTFUT expiries (Dec 2026 – Feb 2027 here). A date outside the
// known range is "assumed" a devolvement day: the early cut-off is the safe side.
//
// ── Environment (merged ON TOP of the built-in data; read once, lazily, by mcxCalendar()) ────
//   MCX_HOLIDAYS                comma list of DATE (closed all day) | DATE:E (evening only: morning
//                               closed, evening open from 17:00) | DATE:E@HH:MM (evening open time)
//                               | DATE:M (morning only: evening closed). An entry replaces a built-in
//                               entry of the same date.
//   MCX_CALENDAR_COMPLETE_UNTIL declares how far the merged holiday list is complete (later dates
//                               only, as NSE_CALENDAR_COMPLETE_UNTIL).
//   MCX_CLOSE_SWITCHES          comma list of DATE=HH:MM (the non-agri close from DATE on), from an
//                               MCX circular, so treated as verified; replaces a built-in switch of
//                               the same date. A switch in a later year extends the data horizon.
//   MCX_DEVOLVEMENT_DAYS        comma list of DATE; a listed day also declares its month known.
// Malformed entries, and well-formed ones that would break a day's sessions (an evening opening
// after the close, a close that empties a built-in evening-only day), are ignored and listed in
// `configIssues` (for a P1 later), never thrown: mcxCalendar() is read on hot paths.

import { addDays, istDate, istHHMM, parseHolidayList, type SpecialSession } from "./calendar.ts";
import {
  assertSessionsWithinDay,
  daysBetween,
  hhmmToMinutes,
  inSessions,
  nextTradingDayOf,
  previousTradingDayOf,
  tradingDaysInRangeOf,
  type CoverageWarning,
  type DaySession,
  type MarketCalendar,
} from "./marketCalendar.ts";

// ── The data ─────────────────────────────────────────────────────────────────────────────────

/** Non-agri (and agri) open, IST. No pre-open auction; 08:45–09:00 is cancel-only. */
export const MCX_OPEN = "09:00";
/** The morning / evening boundary on MCX holidays (the evening opens, the morning closes, here). */
export const MCX_SESSION_SPLIT = "17:00";
/** Non-agri close in US summer time (2nd Sunday of March → 1st Sunday of November, US). */
export const MCX_US_SUMMER_CLOSE = "23:30";
/** Non-agri close in US winter time. */
export const MCX_US_WINTER_CLOSE = "23:55";

export type McxHalf = "open" | "closed";

export interface McxHoliday {
  date: string;
  name: string;
  /** The 09:00–17:00 half. */
  morning: McxHalf;
  /** The 17:00–close half. */
  evening: McxHalf;
  /** Evening open when the morning is closed (default MCX_SESSION_SPLIT, 17:00). */
  eveningOpen?: string;
  /** Morning close when the evening is closed (default MCX_SESSION_SPLIT, 17:00). */
  morningClose?: string;
  /** False for an entry with no primary source. */
  verified: boolean;
  source: string;
}

const M9 = "MCX Trading Holidays page (circular MCX/TRD/636/2025, 15 Dec 2025), as on 2 Dec 2026 [09 M9]";
const h = (date: string, name: string, morning: McxHalf, evening: McxHalf): McxHoliday => ({ date, name, morning, evening, verified: true, source: M9 });

/** MCX trading holidays on weekdays, per session half. Weekend holidays need no entry. */
export const MCX_HOLIDAY_LIST: readonly McxHoliday[] = [
  h("2026-01-01", "New Year Day", "open", "closed"),
  {
    date: "2026-01-15",
    name: "Maharashtra municipal elections",
    morning: "closed",
    evening: "open",
    verified: false,
    source: "MCX/TRD/017/2026 per secondary sources (Groww, AlgoTest) [09 M31, U19]; not on MCX's page",
  },
  h("2026-01-26", "Republic Day", "closed", "closed"),
  h("2026-03-03", "Holi", "closed", "open"),
  h("2026-03-26", "Shri Ram Navmi", "closed", "open"),
  h("2026-03-31", "Shri Mahavir Jayanti", "closed", "open"),
  h("2026-04-03", "Good Friday", "closed", "closed"),
  h("2026-04-14", "Dr Ambedkar Jayanti", "closed", "open"),
  h("2026-05-01", "Maharashtra Day", "closed", "open"),
  h("2026-05-28", "Bakri Id", "closed", "open"),
  h("2026-06-26", "Moharram", "closed", "open"),
  h("2026-09-14", "Ganesh Chaturthi", "closed", "open"),
  h("2026-10-02", "Mahatma Gandhi Jayanti", "closed", "closed"),
  h("2026-10-20", "Dassera", "closed", "open"),
  h("2026-11-10", "Diwali-Balipratipada", "closed", "open"),
  h("2026-11-24", "Guru Nanak Jayanti", "closed", "open"),
  h("2026-12-25", "Christmas", "closed", "closed"),
];

/** The last date the built-in holiday list fully covers (MCX's 2027 list is not out yet). */
export const MCX_CALENDAR_COMPLETE_UNTIL = "2026-12-31";

export type McxCloseRegime = "us_summer" | "us_winter" | "custom";

export interface McxCloseSwitch {
  /** The first IST date this close applies to (it applies until the next switch). */
  from: string;
  /** The non-agri close, IST "HH:MM" (≤ 23:59). */
  close: string;
  regime: McxCloseRegime;
  /** False for an inferred / projected row (no MCX circular yet). */
  verified: boolean;
  source: string;
}

/** The non-agri close as dated switches (sorted). See the header for each row's standing. */
export const MCX_CLOSE_SWITCHES: readonly McxCloseSwitch[] = [
  {
    from: "2026-01-01",
    close: MCX_US_WINTER_CLOSE,
    regime: "us_winter",
    verified: false,
    source: "inferred: the summer timetable only began 9 Mar 2026 (MCX/TRD/068/2026) [09 §2.1]; the 2025–26 winter circular was not read",
  },
  { from: "2026-03-09", close: MCX_US_SUMMER_CLOSE, regime: "us_summer", verified: true, source: "MCX/TRD/068/2026, 9 Feb 2026 [09 M11]" },
  { from: "2026-11-02", close: MCX_US_WINTER_CLOSE, regime: "us_winter", verified: true, source: "MCX/TRD/550/2026, 29 Sep 2026: 2 Nov 2026 – 12 Mar 2027 [09 M10]" },
  {
    from: "2027-03-15",
    close: MCX_US_SUMMER_CLOSE,
    regime: "us_summer",
    verified: false,
    source: "inferred: US DST starts Sun 14 Mar 2027 [09 M25]; MCX/TRD/550/2026 ends winter hours 12 Mar 2027; the new circular is not issued",
  },
  { from: "2027-11-08", close: MCX_US_WINTER_CLOSE, regime: "us_winter", verified: false, source: "projected: US DST ends Sun 7 Nov 2027 [09 M25]; MCX switches the Monday after" },
];

export type McxSessionGroup = "non_agri" | "select_agri" | "other_agri";

/** Agri sessions (no DST shift). Data only: agri is out of scope for trading. */
export const MCX_AGRI_SESSIONS = {
  select_agri: { open: "09:00", close: "21:00", underlyings: ["COTTON", "COTTONOIL", "KAPAS"], source: "MCX/TRD/550/2026, MCX/TRD/068/2026 [09 M10, M11]" },
  other_agri: { open: "09:00", close: "17:00", underlyings: ["MENTHAOIL", "CARDAMOM", "SUNOIL"], source: "MCX/TRD/550/2026, MCX/TRD/068/2026 [09 M10, M11]; mentha spec [09 M17]" },
} as const;

/** MCX option-devolvement days (Angel's 45-minute-early square-off), from OPTFUT expiries [09 §5.5, M1]. */
export const MCX_DEVOLVEMENT_DAYS: readonly string[] = [
  "2026-12-16", // CRUDEOIL / CRUDEOILM options
  "2026-12-23", // COPPER, NATURALGAS / NATGASMINI, ZINC
  "2026-12-28", // SILVER / SILVERM
  "2026-12-29", // GOLDM
  "2026-12-31", // GOLD
  "2027-01-15",
  "2027-01-21",
  "2027-01-25",
  "2027-01-29",
  "2027-02-17",
  "2027-02-19",
  "2027-02-26",
];
/** The built-in list is complete over this range (the scrip master read on 3 Dec 2026 lists live contracts only). */
export const MCX_DEVOLVEMENT_KNOWN_FROM = "2026-12-03";
export const MCX_DEVOLVEMENT_KNOWN_UNTIL = "2027-02-28";

/** Weekend live sessions on MCX (read-only by default, as NSE's). */
export const MCX_SPECIAL_SESSIONS: readonly SpecialSession[] = [
  { date: "2026-11-08", kind: "muhurat", open: "14:20", close: "15:30", source: "MCX/TRD/590/2026 per a secondary source [09 M31]" },
];

/** Where the data came from, for reports and the runbook. */
export const MCX_CALENDAR_SOURCE = {
  primary: true,
  fetchedOn: "2026-12-03",
  documents: [
    "MCX Trading Holidays https://www.mcxindia.com/market-operations/trading-surveillance/trading-holidays (MCX/TRD/636/2025)",
    "MCX/TRD/068/2026 (summer close from 9 Mar 2026); MCX/TRD/550/2026 (winter close 2 Nov 2026 – 12 Mar 2027)",
    "Angel One Risk Management Policy https://www.angelone.in/riskpolicy (devolvement-day square-off)",
    "Angel OpenAPIScripMaster.json OPTFUT expiries, 3 Dec 2026 (devolvement days)",
  ],
  facts: "docs/research/2026-12-03-mcx/00-facts.md",
} as const;

// ── The calendar ─────────────────────────────────────────────────────────────────────────────

export type DevolvementStatus = "yes" | "no" | "assumed";

export interface McxCoverageWarning extends CoverageWarning {
  /** Which data runs out first. */
  limitedBy: "holidays" | "close_switches" | "devolvement_days";
}

export interface McxCalendarOptions {
  /** Replace the built-in holiday list. */
  holidays?: readonly McxHoliday[];
  /** Merged on top (same date → replaced). */
  extraHolidays?: readonly McxHoliday[];
  /** Replace the built-in close switches. */
  closeSwitches?: readonly McxCloseSwitch[];
  /** Merged on top (same `from` → replaced). */
  extraCloseSwitches?: readonly McxCloseSwitch[];
  /** Replace the built-in devolvement days. */
  devolvementDays?: readonly string[];
  /** Merged on top; each declares its month known. */
  extraDevolvementDays?: readonly string[];
  /** The range over which the devolvement list is complete (overrides the derived range). */
  devolvementKnown?: { from: string; until: string };
  specialSessions?: readonly SpecialSession[];
  /** Trade special (weekend) sessions. Default false: they are read-only. */
  tradeSpecialSessions?: boolean;
  /** How far the holiday list is complete. */
  completeUntil?: string;
  /** Ignored environment entries (set by mcxCalendar()). */
  configIssues?: readonly string[];
}

export class McxCalendar implements MarketCalendar {
  readonly exchange = "MCX" as const;
  /** The earliest of the three coverage dates below. */
  readonly completeUntil: string;
  readonly holidaysCompleteUntil: string;
  /** The last date of the run of verified close switches (the day before the first inferred one). */
  readonly closeVerifiedUntil: string;
  readonly devolvementKnownFrom: string;
  readonly devolvementKnownUntil: string;
  /** Past this date there is no session data: every date is closed. */
  readonly dataUntil: string;
  readonly configIssues: readonly string[];

  private readonly holidayMap: ReadonlyMap<string, McxHoliday>;
  private readonly switches: readonly McxCloseSwitch[];
  private readonly devolvementSet: ReadonlySet<string>;
  private readonly specials: ReadonlyMap<string, SpecialSession>;
  private readonly tradeSpecials: boolean;

  constructor(opts: McxCalendarOptions = {}) {
    const holidays = new Map<string, McxHoliday>();
    for (const x of [...(opts.holidays ?? MCX_HOLIDAY_LIST), ...(opts.extraHolidays ?? [])]) holidays.set(x.date, x);
    const switches = new Map<string, McxCloseSwitch>();
    for (const x of [...(opts.closeSwitches ?? MCX_CLOSE_SWITCHES), ...(opts.extraCloseSwitches ?? [])]) switches.set(x.from, x);
    this.switches = [...switches.values()].sort((a, b) => (a.from < b.from ? -1 : a.from > b.from ? 1 : 0));
    for (const s of this.switches) assertValidSwitch(s);
    this.holidayMap = holidays;
    this.specials = new Map((opts.specialSessions ?? MCX_SPECIAL_SESSIONS).map((s) => [s.date, s]));
    this.tradeSpecials = opts.tradeSpecialSessions ?? false;
    this.configIssues = opts.configIssues ?? [];

    const last = this.switches[this.switches.length - 1];
    this.dataUntil = last ? `${last.from.slice(0, 4)}-12-31` : "0000-01-01";
    this.closeVerifiedUntil = verifiedRunEnd(this.switches, this.dataUntil);

    const days = [...(opts.devolvementDays ?? MCX_DEVOLVEMENT_DAYS), ...(opts.extraDevolvementDays ?? [])].sort();
    this.devolvementSet = new Set(days);
    if (opts.devolvementKnown) {
      this.devolvementKnownFrom = opts.devolvementKnown.from;
      this.devolvementKnownUntil = opts.devolvementKnown.until;
    } else {
      const extra = [...(opts.extraDevolvementDays ?? [])].sort();
      const baseFrom = opts.devolvementDays ? (days[0] ? monthStart(days[0]) : "9999-12-31") : MCX_DEVOLVEMENT_KNOWN_FROM;
      const baseUntil = opts.devolvementDays ? (days.length ? monthEnd(days[days.length - 1]!) : "0000-01-01") : MCX_DEVOLVEMENT_KNOWN_UNTIL;
      this.devolvementKnownFrom = extra[0] && monthStart(extra[0]) < baseFrom ? monthStart(extra[0]) : baseFrom;
      const lastExtra = extra[extra.length - 1];
      this.devolvementKnownUntil = lastExtra && monthEnd(lastExtra) > baseUntil ? monthEnd(lastExtra) : baseUntil;
    }

    this.holidaysCompleteUntil = opts.completeUntil ?? MCX_CALENDAR_COMPLETE_UNTIL;
    this.completeUntil = [this.holidaysCompleteUntil, this.closeVerifiedUntil, this.devolvementKnownUntil].sort()[0]!;

    // The IST-day invariant, checked once over the data: every holiday's and special session's
    // hours fit inside its day (open < close ≤ 23:59). Bad built-in or option data throws here.
    for (const x of this.holidayMap.values()) {
      if (x.eveningOpen !== undefined && x.eveningOpen <= MCX_OPEN) throw new RangeError(`mcx calendar: ${x.date} evening opens at ${x.eveningOpen}, not after the ${MCX_OPEN} open`);
      for (const g of ["non_agri", "select_agri", "other_agri"] as const) assertSessionsWithinDay(x.date, this.sessions(x.date, g));
    }
    for (const sp of this.specials.values()) assertSessionsWithinDay(sp.date, [{ open: sp.open, close: sp.close, kind: "special" }]);
  }

  /** The holiday entry of `date`, if any. */
  holiday(date: string): McxHoliday | null {
    return this.holidayMap.get(date) ?? null;
  }

  /** Every holiday this calendar knows (sorted by date). */
  holidays(): McxHoliday[] {
    return [...this.holidayMap.values()].sort((a, b) => (a.date < b.date ? -1 : 1));
  }

  /** A weekend live session (muhurat), whether or not we trade it. */
  specialSession(date: string): SpecialSession | null {
    return this.specials.get(date) ?? null;
  }

  /** The close switch in force on `date`; null when there is no data for it. */
  closeRegime(date: string): McxCloseSwitch | null {
    assertDate(date);
    if (date > this.dataUntil) return null;
    let found: McxCloseSwitch | null = null;
    for (const s of this.switches) {
      if (s.from <= date) found = s;
      else break;
    }
    return found;
  }

  /** Is `date` an option-devolvement day? "assumed" outside the known range (the safe answer). */
  devolvement(date: string): DevolvementStatus {
    if (this.devolvementSet.has(date)) return "yes";
    return date >= this.devolvementKnownFrom && date <= this.devolvementKnownUntil ? "no" : "assumed";
  }

  /**
   * The sessions of `date` for a commodity group (default non-agri, the only one in scope): null
   * when closed or when there is no data for the date.
   */
  sessions(date: string, group: McxSessionGroup = "non_agri"): readonly DaySession[] | null {
    const regime = this.closeRegime(date);
    if (!regime) return null;
    const dow = new Date(`${date}T00:00:00.000Z`).getUTCDay();
    if (dow === 0 || dow === 6) {
      const sp = this.tradeSpecials ? this.specials.get(date) : undefined;
      return sp ? [{ open: sp.open, close: sp.close, kind: "special" }] : null;
    }
    const groupClose = group === "non_agri" ? regime.close : MCX_AGRI_SESSIONS[group].close;
    const hol = this.holidayMap.get(date);
    let s: DaySession | null;
    if (!hol || (hol.morning === "open" && hol.evening === "open")) s = { open: MCX_OPEN, close: groupClose, kind: "regular" };
    else if (hol.morning === "closed" && hol.evening === "closed") s = null;
    else if (hol.morning === "closed") s = { open: hol.eveningOpen ?? MCX_SESSION_SPLIT, close: groupClose, kind: "evening_only" };
    else {
      const mc = hol.morningClose ?? MCX_SESSION_SPLIT;
      s = { open: MCX_OPEN, close: mc < groupClose ? mc : groupClose, kind: "morning_only" };
    }
    // An agri group whose session ends where the evening starts has no session on an evening-only
    // day. (Non-agri data never gets here empty: the constructor's check refuses it.)
    if (s && group !== "non_agri" && s.close <= s.open) return null;
    return s ? [s] : null;
  }

  /** A day with a non-agri session. */
  isTradingDay(date: string): boolean {
    return this.sessions(date) !== null;
  }

  inSession(at: Date, group: McxSessionGroup = "non_agri"): boolean {
    return inSessions(istHHMM(at), this.sessions(istDate(at), group));
  }

  openOf(date: string): string | null {
    return this.sessions(date)?.[0]?.open ?? null;
  }

  closeOf(date: string): string | null {
    const s = this.sessions(date);
    return s ? s[s.length - 1]!.close : null;
  }

  tradingDaysInRange(from: string, to: string): string[] {
    return tradingDaysInRangeOf((d) => this.isTradingDay(d), from, to);
  }

  /** MCX trading days in [date, expiry], both inclusive: 1 on the expiry day, 0 after it. */
  tradingDaysToExpiry(date: string, expiry: string): number {
    if (date > expiry) return 0;
    return this.tradingDaysInRange(date, expiry).length;
  }

  previousTradingDay(date: string): string {
    return previousTradingDayOf((d) => this.isTradingDay(d), date);
  }

  nextTradingDay(date: string): string {
    return nextTradingDayOf((d) => this.isTradingDay(d), date);
  }

  /**
   * True when every piece of `date`'s data is published and verified: the holiday list covers it,
   * its close comes from an MCX circular, and its devolvement status is known. Later batches refuse
   * MCX entries on an uncovered date (09 §3: the trader's call).
   */
  covered(date: string): boolean {
    const r = this.closeRegime(date);
    return !!r && r.verified && date <= this.holidaysCompleteUntil && this.devolvement(date) !== "assumed";
  }

  /** The P1 for data about to run out: the earliest of holidays, verified closes, devolvement days. */
  coverageWarning(today: string, withinDays = 30): McxCoverageWarning | null {
    const dims: [McxCoverageWarning["limitedBy"], string][] = [
      ["holidays", this.holidaysCompleteUntil],
      ["close_switches", this.closeVerifiedUntil],
      ["devolvement_days", this.devolvementKnownUntil],
    ];
    let [limitedBy, until] = dims[0]!;
    for (const [k, u] of dims) if (u < until) [limitedBy, until] = [k, u];
    const daysLeft = daysBetween(today, until);
    return daysLeft <= withinDays ? { completeUntil: until, daysLeft, limitedBy } : null;
  }
}

// ── helpers ──────────────────────────────────────────────────────────────────────────────────

function assertDate(date: string): void {
  if (!/^\d{4}-\d{2}-\d{2}$/.test(date)) throw new RangeError(`mcx calendar: not a YYYY-MM-DD date: "${date}"`);
}

function assertValidSwitch(s: McxCloseSwitch): void {
  assertDate(s.from);
  const c = hhmmToMinutes(s.close); // throws on malformed
  if (c <= hhmmToMinutes(MCX_OPEN)) throw new RangeError(`mcx calendar: close ${s.close} from ${s.from} is not after the ${MCX_OPEN} open`);
}

/** The end of the run of verified switches that starts at the first verified one. */
function verifiedRunEnd(switches: readonly McxCloseSwitch[], dataUntil: string): string {
  const first = switches.findIndex((s) => s.verified);
  if (first < 0) return switches[0] ? addDays(switches[0].from, -1) : "0000-01-01";
  for (let i = first + 1; i < switches.length; i++) if (!switches[i]!.verified) return addDays(switches[i]!.from, -1);
  return dataUntil;
}

function monthStart(date: string): string {
  return `${date.slice(0, 7)}-01`;
}

function monthEnd(date: string): string {
  const y = Number(date.slice(0, 4));
  const m = Number(date.slice(5, 7));
  return new Date(Date.UTC(y, m, 0)).toISOString().slice(0, 10);
}

function realDate(d: string): boolean {
  return parseHolidayList(d).length === 1;
}

/** MCX_HOLIDAYS → holidays (+ the entries it could not read). */
export function parseMcxHolidayList(raw: string | undefined): { holidays: McxHoliday[]; issues: string[] } {
  const holidays: McxHoliday[] = [];
  const issues: string[] = [];
  for (const entry of (raw ?? "").split(",").map((x) => x.trim()).filter(Boolean)) {
    const m = /^(\d{4}-\d{2}-\d{2})(?::(E|M)(?:@(\d{2}:\d{2}))?)?$/.exec(entry);
    const bad = () => issues.push(`MCX_HOLIDAYS: ignored "${entry}" (expected YYYY-MM-DD, YYYY-MM-DD:E[@HH:MM] or YYYY-MM-DD:M)`);
    if (!m || !realDate(m[1]!)) {
      bad();
      continue;
    }
    const [, date, half, at] = m as unknown as [string, string, "E" | "M" | undefined, string | undefined];
    if (at !== undefined && (half !== "E" || !validHhmm(at) || at <= MCX_OPEN)) {
      bad();
      continue;
    }
    const base = { date, name: "MCX_HOLIDAYS (env)", verified: true, source: "env MCX_HOLIDAYS" };
    if (half === "E") holidays.push({ ...base, morning: "closed", evening: "open", ...(at ? { eveningOpen: at } : {}) });
    else if (half === "M") holidays.push({ ...base, morning: "open", evening: "closed" });
    else holidays.push({ ...base, morning: "closed", evening: "closed" });
  }
  return { holidays, issues };
}

/** MCX_CLOSE_SWITCHES → switches (+ the entries it could not read). */
export function parseMcxCloseSwitches(raw: string | undefined): { switches: McxCloseSwitch[]; issues: string[] } {
  const switches: McxCloseSwitch[] = [];
  const issues: string[] = [];
  for (const entry of (raw ?? "").split(",").map((x) => x.trim()).filter(Boolean)) {
    const m = /^(\d{4}-\d{2}-\d{2})=(\d{2}:\d{2})$/.exec(entry);
    const close = m?.[2];
    if (!m || !realDate(m[1]!) || !close || !validHhmm(close) || close <= MCX_OPEN) {
      issues.push(`MCX_CLOSE_SWITCHES: ignored "${entry}" (expected YYYY-MM-DD=HH:MM with a close after ${MCX_OPEN} and by 23:59)`);
      continue;
    }
    const regime: McxCloseRegime = close === MCX_US_SUMMER_CLOSE ? "us_summer" : close === MCX_US_WINTER_CLOSE ? "us_winter" : "custom";
    switches.push({ from: m[1]!, close, regime, verified: true, source: "env MCX_CLOSE_SWITCHES" });
  }
  return { switches, issues };
}

function validHhmm(v: string): boolean {
  return /^([01]\d|2[0-3]):[0-5]\d$/.test(v);
}

// ── the process-wide calendar ────────────────────────────────────────────────────────────────

let shared: McxCalendar | null = null;

/**
 * The MCX calendar the running system uses: the built-in data + the MCX_* environment overrides
 * (read once, lazily, so this module never imports config.ts).
 */
export function mcxCalendar(): McxCalendar {
  if (!shared) {
    const hol = parseMcxHolidayList(process.env.MCX_HOLIDAYS);
    const sw = parseMcxCloseSwitches(process.env.MCX_CLOSE_SWITCHES);
    const devRaw = (process.env.MCX_DEVOLVEMENT_DAYS ?? "").split(",").map((x) => x.trim()).filter(Boolean);
    const dev = devRaw.filter(realDate);
    const devIssues = devRaw.filter((d) => !realDate(d)).map((d) => `MCX_DEVOLVEMENT_DAYS: ignored "${d}" (expected YYYY-MM-DD)`);
    const declared = parseHolidayList(process.env.MCX_CALENDAR_COMPLETE_UNTIL)[0];
    const issues = [...hol.issues, ...sw.issues, ...devIssues];
    // Well-formed entries can still break a day (an evening opening after the close; a close that
    // empties a built-in evening-only day). The constructor throws on those, and this calendar is
    // read on hot paths, so each env entry is tried against the built-in data first: one that does
    // not fit is dropped and recorded, never thrown.
    const fits = (o: McxCalendarOptions): string | null => {
      try {
        new McxCalendar(o);
        return null;
      } catch (e) {
        return e instanceof Error ? e.message : String(e);
      }
    };
    const switches = sw.switches.filter((x) => {
      const why = fits({ extraCloseSwitches: [x] });
      if (why) issues.push(`MCX_CLOSE_SWITCHES: ignored "${x.from}=${x.close}" (${why})`);
      return !why;
    });
    const holidays = hol.holidays.filter((x) => {
      const why = fits({ extraCloseSwitches: switches, extraHolidays: [x] });
      if (why) issues.push(`MCX_HOLIDAYS: ignored "${x.date}" (${why})`);
      return !why;
    });
    const opts: McxCalendarOptions = {
      extraHolidays: holidays,
      extraCloseSwitches: switches,
      extraDevolvementDays: dev,
      ...(declared !== undefined && declared > MCX_CALENDAR_COMPLETE_UNTIL ? { completeUntil: declared } : {}),
      configIssues: issues,
    };
    const why = fits(opts);
    shared = why ? new McxCalendar({ configIssues: [...issues, `MCX env overrides refused together (${why}); using the built-in MCX calendar`] }) : new McxCalendar(opts);
  }
  return shared;
}

/** TEST-ONLY — reset (or replace) the shared MCX calendar. */
export function setMcxCalendarForTests(c: McxCalendar | null): void {
  shared = c;
}
