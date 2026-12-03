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
//   • 15 Mar 2027 → 23:30 and 8 Nov 2027 → 23:55: INFERRED from the US dates, which are statutory
//     (15 U.S.C. §260a: 2nd Sunday of March, 1st Sunday of November; 14 Mar / 7 Nov 2027), MCX's
//     own circulars are not out (docs/research/2026-12-03-mcx/04-calendar-2027.md);
//   • 1 Jan – 8 Mar 2026 → 23:55: inferred (the summer timetable only began on 9 Mar 2026).
// Past the table's horizon (31 Dec of the year of its last switch) and before its first row there
// is NO DATA, and a date with no data is CLOSED (fail-closed: MCX is never traded on a guess).
// The 08:45–09:00 "special session" accepts cancellations only, so it is outside the session.
// Agri groups (09:00–21:00 select agri, 09:00–17:00 other agri; no DST shift) are data only.
//
// ── Holidays (09 §3) ─────────────────────────────────────────────────────────────────────────
// Each holiday closes the morning half (09:00–17:00), the evening half (17:00–close), or both. Most
// MCX holidays (11 of 2026's 16) close the MORNING only: trading starts at 17:00. New Year closes
// the EVENING (morning only, to 17:00). The 2027 list is NOT published (checked 3 Dec 2026; MCX
// issued 2026's on 15 Dec 2025), so the list is complete only through MCX_CALENDAR_COMPLETE_UNTIL;
// what to do when it is out: docs/research/2026-12-03-mcx/04-calendar-2027.md §4.
//
// ── Option-devolvement days (09 §5.5, 02 §1.9) ───────────────────────────────────────────────
// On a day any MCX option expires (devolves into futures), Angel squares off ALL commodity
// intraday positions 45 minutes before the close instead of 15 (segmentTimes.ts brokerCutoff).
// The days are the scrip master's MCX OPTFUT and OPTIDX expiry dates:
//   • devolvementFromMaster(rows, asOf) derives them from master rows (a later batch calls it after
//     each scrip refresh and hands the result to setMcxDevolvementFromMaster);
//   • MCX_DEVOLVEMENT_DAY_LIST is the static FALLBACK, derived the same way from the 3 Dec 2026
//     master. It includes Wed 30 Dec 2026, when only MCXBULLDEX INDEX options expire: whether Angel
//     counts that is UNVERIFIED, so it is counted (the early cut-off is the safe side) and marked.
// The list is complete only up to the EARLIEST last-listed option expiry among the underlyings
// (GOLDM, 29 Jan 2027, in the static list): past it, an underlying's next expiry may not be listed
// yet. A date outside the known range is "assumed" a devolvement day (the early cut-off).
//
// ── Scope ────────────────────────────────────────────────────────────────────────────────────
// MCX only. NSE's commodity segment (NCO in the master, with 18 underlyings named like MCX's) is
// out of scope: every master filter here requires exch_seg === "MCX".
//
// ── Environment (merged ON TOP of the built-in data; read once, lazily, by mcxCalendar()) ────
//   MCX_HOLIDAYS                comma list of DATE (closed all day) | DATE:E (evening only: morning
//                               closed, evening open from 17:00) | DATE:E@HH:MM (evening open time)
//                               | DATE:M (morning only: evening closed). An entry replaces a built-in
//                               entry of the same date; one that REOPENS a built-in closed half is
//                               applied but raises a config issue.
//   MCX_CALENDAR_COMPLETE_UNTIL declares how far the merged HOLIDAY list is complete (later than the
//                               built-in date and not past the data horizon; else refused). It
//                               never touches devolvement coverage.
//   MCX_CLOSE_SWITCHES          comma list of DATE=HH:MM (the non-agri close from DATE on), from an
//                               MCX circular, so treated as verified; replaces a built-in switch of
//                               the same date. A switch in a later year extends the data horizon;
//                               one more than a year past the last built-in switch is refused.
//   MCX_DEVOLVEMENT_DAYS        comma list of DATE: each only ADDS a devolvement day ("yes"). It
//                               never makes any other day known: coverage comes only from the
//                               static list's range or the master hook (setMcxDevolvementFromMaster).
// Malformed entries, and well-formed ones that would break a day's sessions (an evening opening
// after the close, a close that empties a built-in evening-only day), are ignored and listed in
// `configIssues` (for a P1 later), never thrown: mcxCalendar() is read on hot paths.
//
// THE RULE for every unknown: it must give the EARLY cut-off (an unknown devolvement status is
// "assumed"), or no session at all (no close data → closed).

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
    source:
      "inferred: US DST starts Sun 14 Mar 2027 (2nd Sunday of March, 15 U.S.C. §260a) [09 M25; 04-calendar-2027 C3]; MCX/TRD/550/2026 ends winter hours Fri 12 Mar 2027 [04-calendar-2027 C4]; MCX's summer circular is not issued (expected Feb 2027)",
  },
  {
    from: "2027-11-08",
    close: MCX_US_WINTER_CLOSE,
    regime: "us_winter",
    verified: false,
    source: "projected: US DST ends Sun 7 Nov 2027 (1st Sunday of November, 15 U.S.C. §260a) [09 M25; 04-calendar-2027 C3]; MCX switches the Monday after; its circular is not issued (expected Sep–Oct 2027)",
  },
];

export type McxSessionGroup = "non_agri" | "select_agri" | "other_agri";

/** Agri sessions (no DST shift). Data only: agri is out of scope for trading. */
export const MCX_AGRI_SESSIONS = {
  select_agri: { open: "09:00", close: "21:00", underlyings: ["COTTON", "COTTONOIL", "KAPAS"], source: "MCX/TRD/550/2026, MCX/TRD/068/2026 [09 M10, M11]" },
  other_agri: { open: "09:00", close: "17:00", underlyings: ["MENTHAOIL", "CARDAMOM", "SUNOIL"], source: "MCX/TRD/550/2026, MCX/TRD/068/2026 [09 M10, M11]; mentha spec [09 M17]" },
} as const;

export interface McxDevolvementDay {
  date: string;
  /** The underlyings whose options expire that day (empty when added by hand). */
  underlyings: readonly string[];
  /** False when only INDEX options (OPTIDX) expire: whether Angel counts the day is unverified. */
  verified: boolean;
  source: string;
}

const MASTER_SRC = "Angel scrip master of 3 Dec 2026, MCX OPTFUT/OPTIDX expiries [02 §1.9, 09 §5.5]";
const INDEX_ONLY_SRC = `${MASTER_SRC}; index options only: whether Angel counts the day is UNVERIFIED (02 §1.9, 09 U5); counted, the safe side`;
const dv = (date: string, ...underlyings: string[]): McxDevolvementDay => ({ date, underlyings, verified: true, source: MASTER_SRC });

/** The static FALLBACK list of MCX option-devolvement days (Angel's 45-minute-early square-off). */
export const MCX_DEVOLVEMENT_DAY_LIST: readonly McxDevolvementDay[] = [
  dv("2026-12-16", "CRUDEOIL", "CRUDEOILM"),
  dv("2026-12-23", "COPPER", "NATGASMINI", "NATURALGAS", "ZINC"),
  dv("2026-12-28", "SILVER", "SILVERM"),
  dv("2026-12-29", "GOLDM"),
  { date: "2026-12-30", underlyings: ["MCXBULLDEX"], verified: false, source: INDEX_ONLY_SRC },
  dv("2026-12-31", "GOLD"),
  dv("2027-01-15", "CRUDEOIL", "CRUDEOILM"),
  dv("2027-01-21", "COPPER", "NATGASMINI", "NATURALGAS", "ZINC"),
  dv("2027-01-25", "SILVER", "SILVERM"),
  dv("2027-01-29", "GOLD", "GOLDM", "MCXBULLDEX"),
  dv("2027-02-17", "CRUDEOIL", "CRUDEOILM"),
  dv("2027-02-19", "COPPER", "NATGASMINI", "NATURALGAS", "SILVERM", "ZINC"),
  dv("2027-02-26", "GOLD", "MCXBULLDEX", "SILVER"),
];
/** The dates of MCX_DEVOLVEMENT_DAY_LIST. */
export const MCX_DEVOLVEMENT_DAYS: readonly string[] = MCX_DEVOLVEMENT_DAY_LIST.map((d) => d.date);
/** The static list is complete over this range: from the master's date to GOLDM's last listed option expiry. */
export const MCX_DEVOLVEMENT_KNOWN_FROM = "2026-12-03";
export const MCX_DEVOLVEMENT_KNOWN_UNTIL = "2027-01-29";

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
    "Angel OpenAPIScripMaster.json MCX OPTFUT/OPTIDX expiries, 3 Dec 2026 (devolvement days; 02 §1.9)",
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
  /** Replace the static devolvement list (e.g. with devolvementFromMaster's days). */
  devolvementDays?: readonly (string | McxDevolvementDay)[];
  /** Merged on top: each only ADDS a "yes"; it never extends the known range. */
  extraDevolvementDays?: readonly string[];
  /**
   * The range over which `devolvementDays` is complete (the master hook passes the master's).
   * Default: the static range for the static list; NOTHING for a replacing list (every unlisted day
   * is then "assumed").
   */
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
  private readonly devolvementMap: ReadonlyMap<string, McxDevolvementDay>;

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

    // Devolvement days: the base list (static, or a replacement such as the master's) with its
    // known range, plus extra days that only add a "yes". A date in the known range and not listed
    // is a normal day; outside it, it is "assumed" (the early cut-off).
    const base = (opts.devolvementDays ?? MCX_DEVOLVEMENT_DAY_LIST).map((d) =>
      typeof d === "string" ? { date: d, underlyings: [], verified: true, source: "devolvementDays option" } : d,
    );
    const map = new Map<string, McxDevolvementDay>();
    for (const d of base) map.set(d.date, d);
    const extra = [...(opts.extraDevolvementDays ?? [])].sort();
    for (const d of extra) if (!map.has(d)) map.set(d, { date: d, underlyings: [], verified: true, source: "added (env MCX_DEVOLVEMENT_DAYS or option)" });
    this.devolvementMap = map;
    const known =
      opts.devolvementKnown ??
      (opts.devolvementDays ? { from: "9999-12-31", until: "0000-01-01" } : { from: MCX_DEVOLVEMENT_KNOWN_FROM, until: MCX_DEVOLVEMENT_KNOWN_UNTIL });
    this.devolvementKnownFrom = known.from;
    this.devolvementKnownUntil = known.until;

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

  /** Is `date` an option-devolvement day? "assumed" outside every known range (the safe answer). */
  devolvement(date: string): DevolvementStatus {
    if (this.devolvementMap.has(date)) return "yes";
    return date >= this.devolvementKnownFrom && date <= this.devolvementKnownUntil ? "no" : "assumed";
  }

  /** The listed devolvement day on `date` (its underlyings, verified flag and source), if any. */
  devolvementDay(date: string): McxDevolvementDay | null {
    return this.devolvementMap.get(date) ?? null;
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

  /**
   * A day with a non-agri session. An arrow property, so it can be passed on its own (M3a's
   * injectable `isTradingDay` hook): `const { isTradingDay } = mcxCalendar()`.
   */
  readonly isTradingDay = (date: string): boolean => this.sessions(date) !== null;

  /** `sessions(date, group)` as a free-standing function (same reason as isTradingDay). */
  readonly sessionsOn = (date: string, group: McxSessionGroup = "non_agri"): readonly DaySession[] | null => this.sessions(date, group);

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

  /**
   * Data about to run out: the earliest of holidays, verified closes, devolvement days, within
   * `withinDays` of `today` (≤ 0 days left = already past it). `ignore` leaves datasets out (M7a's
   * daily check ignores the devolvement range while MCX is off: only the master hook extends it).
   */
  coverageWarning(today: string, withinDays = 30, ignore: readonly McxCoverageWarning["limitedBy"][] = []): McxCoverageWarning | null {
    const dims = (
      [
        ["holidays", this.holidaysCompleteUntil],
        ["close_switches", this.closeVerifiedUntil],
        ["devolvement_days", this.devolvementKnownUntil],
      ] as [McxCoverageWarning["limitedBy"], string][]
    ).filter(([k]) => !ignore.includes(k));
    if (dims.length === 0) return null;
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

// ── devolvement days from the scrip master ───────────────────────────────────────────────────

/** The scrip-master fields the derivation reads (Angel's OpenAPIScripMaster.json row shape). */
export interface McxMasterOptionRow {
  exch_seg: string;
  instrumenttype: string;
  name: string;
  /** "DDMMMYYYY", e.g. "16DEC2026". */
  expiry: string;
}

export interface McxDevolvementData {
  days: McxDevolvementDay[];
  /** The master's IST date (expiries before it are gone from the master). */
  knownFrom: string;
  /**
   * The earliest last-listed option expiry among the expected underlyings; the day before knownFrom
   * (nothing proven) when any expected underlying has no future option row.
   */
  knownUntil: string;
  /** The underlyings whose options were expected (pass the result back as `previous` next time). */
  expected: string[];
  /** Expected underlyings with no future option row: a partial master (a P1 for M7). */
  missing: string[];
  /** MCX option rows whose expiry could not be read. */
  skipped: number;
  source: string;
}

const MONTHS: Readonly<Record<string, string>> = { JAN: "01", FEB: "02", MAR: "03", APR: "04", MAY: "05", JUN: "06", JUL: "07", AUG: "08", SEP: "09", OCT: "10", NOV: "11", DEC: "12" };

function masterExpiry(raw: string): string | null {
  const m = /^(\d{2})([A-Z]{3})(\d{4})$/.exec(raw);
  const mm = m ? MONTHS[m[2]!] : undefined;
  if (!m || !mm) return null;
  const iso = `${m[3]}-${mm}-${m[1]}`;
  return realDate(iso) ? iso : null;
}

/** The underlyings whose options the static list proves exist (the default expected set). */
export const MCX_DEVOLVEMENT_EXPECTED_UNDERLYINGS: readonly string[] = [...new Set(MCX_DEVOLVEMENT_DAY_LIST.flatMap((d) => d.underlyings))].sort();

/**
 * Angel's devolvement days from scrip-master rows (pure): every MCX OPTFUT / OPTIDX expiry on or
 * after `asOf` (the master's IST date). A day where only index options expire is `verified: false`
 * (02 §1.9). NCO, NFO and every other segment are ignored, as are futures rows.
 *
 * Review G2 — a PARTIAL master must not prove "no": every EXPECTED underlying (the static list's ∪
 * `previous.expected`, or exactly `expected` when given) must have a future option row. If any has
 * none, it is listed in `missing` and knownUntil = asOf − 1 (every unlisted day "assumed").
 */
export function devolvementFromMaster(
  rows: Iterable<McxMasterOptionRow>,
  asOf: string,
  opts: { expected?: Iterable<string>; previous?: McxDevolvementData | null } = {},
): McxDevolvementData {
  const byDate = new Map<string, { underlyings: Set<string>; optfut: boolean }>();
  const latest = new Map<string, string>();
  let skipped = 0;
  for (const r of rows) {
    if (r.exch_seg !== "MCX" || (r.instrumenttype !== "OPTFUT" && r.instrumenttype !== "OPTIDX")) continue;
    const date = masterExpiry(r.expiry);
    if (!date) {
      skipped += 1;
      continue;
    }
    if (date < asOf) continue;
    const e = byDate.get(date) ?? { underlyings: new Set<string>(), optfut: false };
    e.underlyings.add(r.name);
    if (r.instrumenttype === "OPTFUT") e.optfut = true;
    byDate.set(date, e);
    if ((latest.get(r.name) ?? "") < date) latest.set(r.name, date);
  }
  const expected = new Set(opts.expected ?? [...MCX_DEVOLVEMENT_EXPECTED_UNDERLYINGS, ...(opts.previous?.expected ?? [])]);
  const missing = [...expected].filter((u) => !latest.has(u)).sort();
  for (const u of latest.keys()) expected.add(u);
  const source = `scrip master of ${asOf}, MCX OPTFUT/OPTIDX expiries`;
  const days = [...byDate.entries()]
    .sort(([a], [b]) => (a < b ? -1 : 1))
    .map(([date, e]) => ({
      date,
      underlyings: [...e.underlyings].sort(),
      verified: e.optfut,
      source: e.optfut ? source : `${source}; index options only: whether Angel counts the day is UNVERIFIED; counted, the safe side`,
    }));
  const knownUntil = latest.size && missing.length === 0 ? [...latest.values()].sort()[0]! : addDays(asOf, -1);
  return { days, knownFrom: asOf, knownUntil, expected: [...expected].sort(), missing, skipped, source };
}

// ── the process-wide calendar ────────────────────────────────────────────────────────────────

let shared: McxCalendar | null = null;
let fromMaster: McxDevolvementData | null = null;

/**
 * Feed the process calendar the devolvement days derived from the latest scrip master (call after
 * each refresh; null goes back to the static list alone). The next mcxCalendar() uses the master's
 * days ∪ the static list ∪ MCX_DEVOLVEMENT_DAYS (a union is the safe side) and the MASTER's known
 * range.
 */
export function setMcxDevolvementFromMaster(d: McxDevolvementData | null): void {
  fromMaster = d;
  shared = null;
}

/** The derivation the process calendar uses now (pass it as `previous` to the next derivation). */
export function mcxDevolvementFromMaster(): McxDevolvementData | null {
  return fromMaster;
}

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
    // Review F4: an env switch may extend the close table by at most one year past the last
    // built-in switch (a typo must not open years of trading on a guessed close).
    const lastBuiltIn = MCX_CLOSE_SWITCHES[MCX_CLOSE_SWITCHES.length - 1]!.from;
    const switchLimit = `${Number(lastBuiltIn.slice(0, 4)) + 1}${lastBuiltIn.slice(4)}`;
    const switches = sw.switches.filter((x) => {
      const why = x.from > switchLimit ? `more than a year past the last built-in switch, ${lastBuiltIn}: update the code's table` : fits({ extraCloseSwitches: [x] });
      if (why) issues.push(`MCX_CLOSE_SWITCHES: ignored "${x.from}=${x.close}" (${why})`);
      return !why;
    });
    const holidays = hol.holidays.filter((x) => {
      const why = fits({ extraCloseSwitches: switches, extraHolidays: [x] });
      if (why) issues.push(`MCX_HOLIDAYS: ignored "${x.date}" (${why})`);
      return !why;
    });
    // Review F4: reopening a half that MCX's own list closes is applied (it may be a correction)
    // but always raised.
    for (const x of holidays) {
      const b = MCX_HOLIDAY_LIST.find((h) => h.date === x.date);
      const reopened = b ? [b.morning === "closed" && x.morning === "open" ? "morning" : null, b.evening === "closed" && x.evening === "open" ? "evening" : null].filter(Boolean) : [];
      if (reopened.length) issues.push(`MCX_HOLIDAYS: "${x.date}" reopens the ${reopened.join(" and ")} that MCX's list closes (${b!.name}); applied, check it`);
    }
    // Review F4: holiday coverage cannot be declared past the data horizon (no close data there).
    const horizon = `${[...MCX_CLOSE_SWITCHES.map((x) => x.from), ...switches.map((x) => x.from)].sort().pop()!.slice(0, 4)}-12-31`;
    let completeUntil: string | undefined;
    if (declared !== undefined && declared > MCX_CALENDAR_COMPLETE_UNTIL) {
      if (declared > horizon) issues.push(`MCX_CALENDAR_COMPLETE_UNTIL: ignored "${declared}" (past the data horizon, ${horizon})`);
      else completeUntil = declared;
    }
    const opts: McxCalendarOptions = {
      extraHolidays: holidays,
      extraCloseSwitches: switches,
      extraDevolvementDays: dev,
      ...(fromMaster
        ? { devolvementDays: [...MCX_DEVOLVEMENT_DAY_LIST, ...fromMaster.days], devolvementKnown: { from: fromMaster.knownFrom, until: fromMaster.knownUntil } }
        : {}),
      ...(completeUntil !== undefined ? { completeUntil } : {}),
      configIssues: issues,
    };
    const why = fits(opts);
    shared = why
      ? new McxCalendar({ configIssues: [...issues, `MCX env overrides refused together (${why}); using the built-in MCX calendar`] })
      : new McxCalendar(opts);
  }
  return shared;
}

/** TEST-ONLY — reset (or replace) the shared MCX calendar. */
export function setMcxCalendarForTests(c: McxCalendar | null): void {
  shared = c;
}
