// MCX M2 — the MCX calendar (src/util/mcxCalendar.ts): sessions per date, the US-DST close as
// dated data, holidays per session half, option-devolvement days, coverage and env overrides.
//
// The facts come from docs/research/2026-11-28-algo/09-mcx.md; each is listed with its source and
// verified flag in docs/research/2026-12-03-mcx/00-facts.md.

import { describe, it, expect, afterEach } from "bun:test";
import {
  MCX_AGRI_SESSIONS,
  MCX_CALENDAR_COMPLETE_UNTIL,
  MCX_CLOSE_SWITCHES,
  MCX_DEVOLVEMENT_DAYS,
  MCX_DEVOLVEMENT_DAY_LIST,
  MCX_DEVOLVEMENT_KNOWN_FROM,
  MCX_DEVOLVEMENT_KNOWN_UNTIL,
  MCX_HOLIDAY_LIST,
  MCX_OPEN,
  MCX_SESSION_SPLIT,
  MCX_SPECIAL_SESSIONS,
  MCX_US_SUMMER_CLOSE,
  MCX_US_WINTER_CLOSE,
  McxCalendar,
  mcxCalendar,
  parseMcxCloseSwitches,
  devolvementFromMaster,
  parseMcxHolidayList,
  setMcxCalendarForTests,
  setMcxDevolvementFromMaster,
  type McxMasterOptionRow,
} from "../../src/util/mcxCalendar.ts";
import { assertSessionsWithinDay, type MarketCalendar } from "../../src/util/marketCalendar.ts";
import { TradingCalendar } from "../../src/util/calendar.ts";

const ENV_KEYS = ["MCX_HOLIDAYS", "MCX_CALENDAR_COMPLETE_UNTIL", "MCX_CLOSE_SWITCHES", "MCX_DEVOLVEMENT_DAYS"] as const;
const savedEnv = Object.fromEntries(ENV_KEYS.map((k) => [k, process.env[k]]));
afterEach(() => {
  for (const k of ENV_KEYS) {
    if (savedEnv[k] === undefined) delete process.env[k];
    else process.env[k] = savedEnv[k];
  }
  setMcxCalendarForTests(null);
  setMcxDevolvementFromMaster(null);
});

const ist = (hhmm: string, date: string) => new Date(`${date}T${hhmm}:00.000+05:30`);
const regular = (close: string) => [{ open: "09:00", close, kind: "regular" as const }];

describe("mcxCalendar — the data (09-mcx.md §2, §3, §5.5)", () => {
  it("non-agri opens 09:00; the 17:00 split is the morning/evening boundary on holidays", () => {
    expect(MCX_OPEN).toBe("09:00");
    expect(MCX_SESSION_SPLIT).toBe("17:00");
    expect(MCX_US_SUMMER_CLOSE).toBe("23:30");
    expect(MCX_US_WINTER_CLOSE).toBe("23:55");
  });

  it("2026 holidays: MCX's 16 (11 evening-open, 4 fully closed, New Year evening-closed) + the 15 Jan election day", () => {
    const y2026 = MCX_HOLIDAY_LIST.filter((h) => h.date.startsWith("2026-"));
    expect(y2026).toHaveLength(17);
    const eveningOnly = y2026.filter((h) => h.morning === "closed" && h.evening === "open");
    expect(eveningOnly.map((h) => h.date)).toEqual([
      "2026-01-15",
      "2026-03-03",
      "2026-03-26",
      "2026-03-31",
      "2026-04-14",
      "2026-05-01",
      "2026-05-28",
      "2026-06-26",
      "2026-09-14",
      "2026-10-20",
      "2026-11-10",
      "2026-11-24",
    ]);
    const closed = y2026.filter((h) => h.morning === "closed" && h.evening === "closed").map((h) => h.date);
    expect(closed).toEqual(["2026-01-26", "2026-04-03", "2026-10-02", "2026-12-25"]);
    const morningOnly = y2026.filter((h) => h.morning === "open" && h.evening === "closed").map((h) => h.date);
    expect(morningOnly).toEqual(["2026-01-01"]);
    // 15 Jan comes from a secondary source only (09 U19): not verified.
    expect(y2026.find((h) => h.date === "2026-01-15")!.verified).toBe(false);
    expect(y2026.filter((h) => h.date !== "2026-01-15").every((h) => h.verified)).toBe(true);
    expect(MCX_CALENDAR_COMPLETE_UNTIL).toBe("2026-12-31");
  });

  it("the DST close is a dated table of switches (never a time-zone library)", () => {
    expect(MCX_CLOSE_SWITCHES.map((s) => [s.from, s.close, s.regime, s.verified])).toEqual([
      ["2026-01-01", "23:55", "us_winter", false], // inferred: summer only began 9 Mar 2026
      ["2026-03-09", "23:30", "us_summer", true], // MCX/TRD/068/2026
      ["2026-11-02", "23:55", "us_winter", true], // MCX/TRD/550/2026 (to 12 Mar 2027)
      ["2027-03-15", "23:30", "us_summer", false], // inferred from the US DST date (circular not out)
      ["2027-11-08", "23:55", "us_winter", false], // projected
    ]);
    for (const s of MCX_CLOSE_SWITCHES) expect(s.source.length).toBeGreaterThan(0);
  });

  // 2027 calendar batch (docs/research/2026-12-03-mcx/04-calendar-2027.md): the US clock changes are
  // fixed by statute (15 U.S.C. §260a, as amended in 2005): DST starts the 2nd Sunday of March and
  // ends the 1st Sunday of November. MCX moves its close the Monday after (9 Mar and 2 Nov 2026, by
  // circular). Every DST row from March 2026 on must be exactly that Monday: a typo in an inferred
  // row cannot hide.
  it("every US-DST switch from Mar 2026 on is the Monday after the statutory US clock change", () => {
    const nthSunday = (y: number, month: number, n: number): string => {
      const first = new Date(Date.UTC(y, month - 1, 1)).getUTCDay(); // 0 = Sunday
      return new Date(Date.UTC(y, month - 1, 1 + ((7 - first) % 7) + 7 * (n - 1))).toISOString().slice(0, 10);
    };
    const monday = (sunday: string) => new Date(Date.parse(`${sunday}T00:00:00Z`) + 86_400_000).toISOString().slice(0, 10);
    expect(nthSunday(2026, 3, 2)).toBe("2026-03-08"); // the rule reproduces the verified 2026 dates
    expect(nthSunday(2026, 11, 1)).toBe("2026-11-01");
    expect(nthSunday(2027, 3, 2)).toBe("2027-03-14");
    expect(nthSunday(2027, 11, 1)).toBe("2027-11-07");
    const dst = MCX_CLOSE_SWITCHES.filter((s) => s.from >= "2026-03-01");
    expect(dst.length).toBe(4);
    for (const s of dst) {
      const y = Number(s.from.slice(0, 4));
      const want = s.regime === "us_summer" ? monday(nthSunday(y, 3, 2)) : monday(nthSunday(y, 11, 1));
      expect(`${s.from}:${s.regime}`).toBe(`${want}:${s.regime}`);
      expect(s.close).toBe(s.regime === "us_summer" ? MCX_US_SUMMER_CLOSE : MCX_US_WINTER_CLOSE);
    }
    // The 2027 rows stay INFERRED until MCX's own circulars (Feb / Sep–Oct 2027), and cite the
    // statute and the 2027 research note.
    for (const s of dst.filter((x) => x.from >= "2027-01-01")) {
      expect(s.verified).toBe(false);
      expect(s.source).toContain("15 U.S.C. §260a");
      expect(s.source).toContain("04-calendar-2027");
    }
  });

  it("option-devolvement days Dec 2026 – Feb 2027 (the static fallback: the scrip master's MCX OPTFUT + OPTIDX expiries of 3 Dec 2026)", () => {
    expect(MCX_DEVOLVEMENT_DAYS).toEqual([
      "2026-12-16",
      "2026-12-23",
      "2026-12-28",
      "2026-12-29",
      "2026-12-30",
      "2026-12-31",
      "2027-01-15",
      "2027-01-21",
      "2027-01-25",
      "2027-01-29",
      "2027-02-17",
      "2027-02-19",
      "2027-02-26",
    ]);
    expect(MCX_DEVOLVEMENT_DAY_LIST.map((d) => d.date)).toEqual([...MCX_DEVOLVEMENT_DAYS]);
    // 30 Dec: only MCXBULLDEX index options expire; whether Angel counts it is unverified (02 §1.9),
    // so it is counted (the early cut-off is the safe side) and marked unverified.
    const dec30 = MCX_DEVOLVEMENT_DAY_LIST.find((d) => d.date === "2026-12-30")!;
    expect(dec30.verified).toBe(false);
    expect(dec30.underlyings).toEqual(["MCXBULLDEX"]);
    expect(MCX_DEVOLVEMENT_DAY_LIST.filter((d) => d.date !== "2026-12-30").every((d) => d.verified)).toBe(true);
    expect(MCX_DEVOLVEMENT_DAY_LIST.find((d) => d.date === "2026-12-16")!.underlyings).toEqual(["CRUDEOIL", "CRUDEOILM"]);
    expect(MCX_DEVOLVEMENT_KNOWN_FROM).toBe("2026-12-03");
    // Complete only to GOLDM's last listed option expiry: its next one is not in the master yet.
    expect(MCX_DEVOLVEMENT_KNOWN_UNTIL).toBe("2027-01-29");
  });

  it("agri sessions are data (no DST shift), out of scope for trading", () => {
    expect(MCX_AGRI_SESSIONS.select_agri).toMatchObject({ open: "09:00", close: "21:00" });
    expect(MCX_AGRI_SESSIONS.other_agri).toMatchObject({ open: "09:00", close: "17:00" });
    expect(MCX_AGRI_SESSIONS.select_agri.underlyings).toContain("COTTON");
  });

  it("the Muhurat Sunday is a special session, read-only by default", () => {
    expect(MCX_SPECIAL_SESSIONS.map((s) => [s.date, s.open, s.close])).toEqual([["2026-11-08", "14:20", "15:30"]]);
  });
});

describe("mcxCalendar — sessions per date", () => {
  const cal = new McxCalendar();

  it("is a MarketCalendar for exchange MCX", () => {
    const m: MarketCalendar = cal;
    expect(m.exchange).toBe("MCX");
  });

  it("a winter weekday: 09:00–23:55", () => {
    expect(cal.sessions("2026-12-07")).toEqual(regular("23:55"));
    expect(cal.closeRegime("2026-12-07")).toMatchObject({ regime: "us_winter", close: "23:55", verified: true });
    expect(cal.openOf("2026-12-07")).toBe("09:00");
    expect(cal.closeOf("2026-12-07")).toBe("23:55");
    expect(cal.isTradingDay("2026-12-07")).toBe(true);
  });

  it("a (verified) summer weekday: 09:00–23:30", () => {
    expect(cal.sessions("2026-06-15")).toEqual(regular("23:30"));
    expect(cal.closeRegime("2026-06-15")).toMatchObject({ regime: "us_summer", verified: true });
  });

  it("the DST switch days: Fri 30 Oct 2026 closes 23:30, Mon 2 Nov 23:55; Fri 12 Mar 2027 23:55, Mon 15 Mar 23:30 (inferred)", () => {
    expect(cal.closeOf("2026-10-30")).toBe("23:30");
    expect(cal.closeOf("2026-11-02")).toBe("23:55");
    expect(cal.closeOf("2027-03-12")).toBe("23:55");
    expect(cal.closeOf("2027-03-15")).toBe("23:30");
    expect(cal.closeRegime("2027-03-12")!.verified).toBe(true);
    expect(cal.closeRegime("2027-03-15")!.verified).toBe(false);
    // 2026's spring switch: Fri 6 Mar (inferred winter) 23:55, Mon 9 Mar (MCX/TRD/068/2026) 23:30.
    expect(cal.closeOf("2026-03-06")).toBe("23:55");
    expect(cal.closeOf("2026-03-09")).toBe("23:30");
  });

  it("an NSE holiday that is an MCX evening-only day: 17:00–close", () => {
    expect(new TradingCalendar().isTradingDay("2026-11-24")).toBe(false);
    expect(cal.sessions("2026-11-24")).toEqual([{ open: "17:00", close: "23:55", kind: "evening_only" }]);
    expect(cal.isTradingDay("2026-11-24")).toBe(true);
    // Holi (3 Mar 2026) falls in the winter close.
    expect(cal.sessions("2026-03-03")).toEqual([{ open: "17:00", close: "23:55", kind: "evening_only" }]);
    // Ganesh Chaturthi (14 Sep 2026) in the summer close.
    expect(cal.sessions("2026-09-14")).toEqual([{ open: "17:00", close: "23:30", kind: "evening_only" }]);
  });

  it("an MCX holiday on an NSE trading day: New Year 2026 trades the morning only (09:00–17:00)", () => {
    expect(new TradingCalendar().isTradingDay("2026-01-01")).toBe(true);
    expect(cal.sessions("2026-01-01")).toEqual([{ open: "09:00", close: "17:00", kind: "morning_only" }]);
  });

  it("a synthetic full MCX closure on an NSE trading day", () => {
    const c = new McxCalendar({ extraHolidays: [{ date: "2026-12-30", name: "synthetic", morning: "closed", evening: "closed", verified: false, source: "test" }] });
    expect(new TradingCalendar().isTradingDay("2026-12-30")).toBe(true);
    expect(c.sessions("2026-12-30")).toBeNull();
    expect(c.isTradingDay("2026-12-30")).toBe(false);
  });

  it("fully closed holidays and weekends are null; Muhurat only when special sessions are traded", () => {
    for (const d of ["2026-01-26", "2026-04-03", "2026-10-02", "2026-12-25", "2026-12-05", "2026-12-06"]) expect(cal.sessions(d)).toBeNull();
    expect(cal.sessions("2026-11-08")).toBeNull();
    expect(cal.specialSession("2026-11-08")?.kind).toBe("muhurat");
    expect(new McxCalendar({ tradeSpecialSessions: true }).sessions("2026-11-08")).toEqual([{ open: "14:20", close: "15:30", kind: "special" }]);
  });

  it("no data → closed (fail-closed): before the table and past its horizon", () => {
    expect(cal.sessions("2025-12-31")).toBeNull();
    expect(cal.closeRegime("2025-12-31")).toBeNull();
    expect(cal.dataUntil).toBe("2027-12-31");
    expect(cal.sessions("2027-12-31")).toEqual(regular("23:55"));
    expect(cal.sessions("2028-01-03")).toBeNull();
  });

  it("agri groups derive from the same holiday halves (data only)", () => {
    expect(cal.sessions("2026-12-07", "select_agri")).toEqual([{ open: "09:00", close: "21:00", kind: "regular" }]);
    expect(cal.sessions("2026-12-07", "other_agri")).toEqual([{ open: "09:00", close: "17:00", kind: "regular" }]);
    expect(cal.sessions("2026-11-24", "select_agri")).toEqual([{ open: "17:00", close: "21:00", kind: "evening_only" }]);
    expect(cal.sessions("2026-11-24", "other_agri")).toBeNull(); // its session ends where the evening starts
    expect(cal.sessions("2026-01-01", "select_agri")).toEqual([{ open: "09:00", close: "17:00", kind: "morning_only" }]);
  });

  it("inSession follows the day's sessions (close minute inclusive)", () => {
    expect(cal.inSession(ist("08:59", "2026-12-07"))).toBe(false);
    expect(cal.inSession(ist("09:00", "2026-12-07"))).toBe(true);
    expect(cal.inSession(ist("23:55", "2026-12-07"))).toBe(true);
    expect(cal.inSession(ist("23:56", "2026-12-07"))).toBe(false);
    expect(cal.inSession(ist("12:00", "2026-11-24"))).toBe(false);
    expect(cal.inSession(ist("17:00", "2026-11-24"))).toBe(true);
    expect(cal.inSession(ist("17:01", "2026-01-01"))).toBe(false);
  });

  it("navigation counts MCX days: evening-only and morning-only days are trading days", () => {
    expect(cal.tradingDaysInRange("2026-11-23", "2026-11-25")).toEqual(["2026-11-23", "2026-11-24", "2026-11-25"]);
    expect(cal.nextTradingDay("2026-12-24")).toBe("2026-12-28");
    expect(cal.previousTradingDay("2026-12-28")).toBe("2026-12-24");
    expect(cal.tradingDaysToExpiry("2026-12-14", "2026-12-18")).toBe(5);
    expect(cal.tradingDaysToExpiry("2026-12-19", "2026-12-18")).toBe(0);
  });
});

describe("mcxCalendar — option-devolvement days", () => {
  const cal = new McxCalendar();

  it("listed → yes; inside the known range and unlisted → no; outside it → assumed (the safe, early cut-off)", () => {
    expect(cal.devolvement("2026-12-16")).toBe("yes");
    expect(cal.devolvement("2026-12-07")).toBe("no");
    expect(cal.devolvement("2026-12-30")).toBe("yes"); // index options only: counted (unverified)
    expect(cal.devolvement("2027-01-28")).toBe("no");
    expect(cal.devolvement("2027-02-26")).toBe("yes"); // listed, beyond the complete range
    expect(cal.devolvement("2027-02-25")).toBe("assumed"); // GOLDM's Feb option expiry is not listed yet
    expect(cal.devolvement("2027-03-01")).toBe("assumed");
    expect(cal.devolvementDay("2026-12-30")?.verified).toBe(false);
    expect(cal.devolvementDay("2026-12-07")).toBeNull();
    expect(cal.devolvement("2026-11-24")).toBe("assumed");
  });

  it("an explicit known range and day list replace the built-in ones (backtests, tests)", () => {
    const c = new McxCalendar({ devolvementDays: [], devolvementKnown: { from: "2026-01-01", until: "2027-12-31" } });
    expect(c.devolvement("2026-12-16")).toBe("no");
    expect(c.devolvement("2026-06-15")).toBe("no");
  });

  it("review F2b/c — extra days only ADD a 'yes': they never extend coverage, not even for their own month", () => {
    const c = new McxCalendar({ extraDevolvementDays: ["2027-02-24", "2027-03-17"] });
    expect(c.devolvement("2027-02-24")).toBe("yes");
    expect(c.devolvement("2027-03-17")).toBe("yes");
    expect(c.devolvement("2027-02-25")).toBe("assumed");
    expect(c.devolvement("2027-03-16")).toBe("assumed");
    expect(c.devolvementKnownUntil).toBe("2027-01-29");
  });

  it("review F2 — a replacing list with no explicit known range knows nothing (every unlisted day assumed)", () => {
    const c = new McxCalendar({ devolvementDays: ["2026-12-16"] });
    expect(c.devolvement("2026-12-16")).toBe("yes");
    expect(c.devolvement("2026-12-17")).toBe("assumed");
  });
});

describe("mcxCalendar — coverage", () => {
  it("built-in: the holiday list (to 31 Dec 2026) is the first to run out", () => {
    const cal = new McxCalendar();
    expect(cal.holidaysCompleteUntil).toBe("2026-12-31");
    expect(cal.closeVerifiedUntil).toBe("2027-03-14"); // the day before the first inferred switch
    expect(cal.devolvementKnownUntil).toBe("2027-01-29");
    expect(cal.completeUntil).toBe("2026-12-31");
    expect(cal.coverageWarning("2026-11-25")).toBeNull(); // 36 days left
    expect(cal.coverageWarning("2026-12-03")).toEqual({ completeUntil: "2026-12-31", daysLeft: 28, limitedBy: "holidays" });
  });

  it("with the holidays declared, the next gap is named (devolvement days, then the close)", () => {
    const cal = new McxCalendar({ completeUntil: "2027-12-31" });
    expect(cal.completeUntil).toBe("2027-01-29");
    expect(cal.coverageWarning("2027-01-01")).toEqual({ completeUntil: "2027-01-29", daysLeft: 28, limitedBy: "devolvement_days" });
    const c2 = new McxCalendar({ completeUntil: "2027-12-31", devolvementKnown: { from: "2026-12-03", until: "2027-04-30" } });
    expect(c2.coverageWarning("2027-03-01")).toEqual({ completeUntil: "2027-03-14", daysLeft: 13, limitedBy: "close_switches" });
  });

  // 2027 calendar batch — M7a's daily check ignores the devolvement range while MCX is off (only the
  // master hook extends it, and that runs only with MCX on), so the warning can leave a dataset out.
  it("coverageWarning can ignore a dataset: the next one is named instead", () => {
    const cal = new McxCalendar({ completeUntil: "2027-12-31" });
    expect(cal.coverageWarning("2027-01-20", 15)).toEqual({ completeUntil: "2027-01-29", daysLeft: 9, limitedBy: "devolvement_days" });
    expect(cal.coverageWarning("2027-01-20", 15, ["devolvement_days"])).toBeNull(); // the close: 53 days
    expect(cal.coverageWarning("2027-01-20", 60, ["devolvement_days"])).toEqual({ completeUntil: "2027-03-14", daysLeft: 53, limitedBy: "close_switches" });
    expect(new McxCalendar().coverageWarning("2027-01-04", 15, ["devolvement_days"])).toEqual({ completeUntil: "2026-12-31", daysLeft: -4, limitedBy: "holidays" });
    // Ignoring every dataset warns about nothing.
    expect(cal.coverageWarning("2027-01-20", 999, ["holidays", "close_switches", "devolvement_days"])).toBeNull();
  });

  it("covered(date): every dimension known and verified for that date", () => {
    const cal = new McxCalendar();
    expect(cal.covered("2026-12-07")).toBe(true);
    expect(cal.covered("2027-01-04")).toBe(false); // the 2027 holidays are not published
    expect(cal.covered("2026-06-15")).toBe(false); // devolvement days unknown that far back
  });
});

describe("mcxCalendar — no session crosses midnight", () => {
  it("every session of every group, Jan 2026 – Jan 2028, ends by 23:59 (and the built-in data validates)", () => {
    const cals = [new McxCalendar(), new McxCalendar({ tradeSpecialSessions: true })];
    for (let ms = Date.UTC(2026, 0, 1); ms <= Date.UTC(2028, 0, 31); ms += 86_400_000) {
      const d = new Date(ms).toISOString().slice(0, 10);
      for (const c of cals) {
        for (const g of ["non_agri", "select_agri", "other_agri"] as const) {
          const s = c.sessions(d, g);
          expect(() => assertSessionsWithinDay(d, s)).not.toThrow();
          for (const x of s ?? []) expect(x.close <= "23:59").toBe(true);
        }
      }
    }
  });

  it("refuses built-in or option data that would cross midnight or be empty", () => {
    const sw = (close: string) => ({ from: "2027-01-04", close, regime: "custom" as const, verified: true, source: "test" });
    expect(() => new McxCalendar({ extraCloseSwitches: [sw("00:30")] })).toThrow(RangeError);
    expect(() => new McxCalendar({ extraCloseSwitches: [sw("08:00")] })).toThrow(RangeError);
    const h = { date: "2027-01-05", name: "t", morning: "closed" as const, evening: "open" as const, eveningOpen: "23:58", verified: false, source: "test" };
    expect(() => new McxCalendar({ extraHolidays: [h] })).toThrow(RangeError);
  });
});

describe("mcxCalendar — environment overrides", () => {
  it("MCX_HOLIDAYS: DATE (closed), DATE:E (evening only, optional @HH:MM open), DATE:M (morning only); junk recorded", () => {
    const { holidays, issues } = parseMcxHolidayList("2027-01-26, 2027-03-22:E, 2027-03-23:E@18:00, 2027-01-01:M, junk, 2027-02-30, 2027-03-24:X");
    expect(holidays.map((h) => [h.date, h.morning, h.evening, h.eveningOpen ?? null])).toEqual([
      ["2027-01-26", "closed", "closed", null],
      ["2027-03-22", "closed", "open", null],
      ["2027-03-23", "closed", "open", "18:00"],
      ["2027-01-01", "open", "closed", null],
    ]);
    expect(issues).toHaveLength(3);
    process.env.MCX_HOLIDAYS = "2027-01-26, 2027-03-22:E, 2027-03-23:E@18:00, 2027-01-01:M, junk";
    setMcxCalendarForTests(null);
    const c = mcxCalendar();
    expect(c.sessions("2027-01-26")).toBeNull();
    expect(c.sessions("2027-03-22")).toEqual([{ open: "17:00", close: "23:30", kind: "evening_only" }]);
    expect(c.sessions("2027-03-23")).toEqual([{ open: "18:00", close: "23:30", kind: "evening_only" }]);
    expect(c.sessions("2027-01-01")).toEqual([{ open: "09:00", close: "17:00", kind: "morning_only" }]);
    expect(c.sessions("2026-12-25")).toBeNull(); // the built-in list still applies
    expect(c.configIssues.some((i) => i.includes("MCX_HOLIDAYS") && i.includes("junk"))).toBe(true);
  });

  it("MCX_HOLIDAYS replaces a built-in entry of the same date", () => {
    process.env.MCX_HOLIDAYS = "2026-11-24";
    setMcxCalendarForTests(null);
    expect(mcxCalendar().sessions("2026-11-24")).toBeNull();
  });

  it("MCX_CALENDAR_COMPLETE_UNTIL declares holiday coverage (later dates only; junk keeps the built-in)", () => {
    process.env.MCX_CALENDAR_COMPLETE_UNTIL = "2027-12-31";
    setMcxCalendarForTests(null);
    expect(mcxCalendar().holidaysCompleteUntil).toBe("2027-12-31");
    process.env.MCX_CALENDAR_COMPLETE_UNTIL = "garbage";
    setMcxCalendarForTests(null);
    expect(mcxCalendar().holidaysCompleteUntil).toBe(MCX_CALENDAR_COMPLETE_UNTIL);
    process.env.MCX_CALENDAR_COMPLETE_UNTIL = "2026-06-30";
    setMcxCalendarForTests(null);
    expect(mcxCalendar().holidaysCompleteUntil).toBe(MCX_CALENDAR_COMPLETE_UNTIL);
  });

  it("MCX_CLOSE_SWITCHES: DATE=HH:MM entries (operator-entered from a circular, so verified); bad ones ignored and recorded", () => {
    const { switches, issues } = parseMcxCloseSwitches("2027-03-15=23:30, 2028-03-13=23:30, 2027-04-01=00:30, 2027-04-02=25:00, nope");
    expect(switches.map((s) => [s.from, s.close, s.regime, s.verified])).toEqual([
      ["2027-03-15", "23:30", "us_summer", true],
      ["2028-03-13", "23:30", "us_summer", true],
    ]);
    expect(issues).toHaveLength(3);
    process.env.MCX_CLOSE_SWITCHES = "2027-03-15=23:30, 2028-03-13=23:30, 2027-04-01=00:30";
    setMcxCalendarForTests(null);
    const c = mcxCalendar();
    expect(c.closeRegime("2027-03-16")!.verified).toBe(true);
    expect(c.closeVerifiedUntil).toBe("2027-11-07"); // the projected Nov 2027 switch is next
    expect(c.dataUntil).toBe("2028-12-31"); // a switch in 2028 extends the horizon to its year end
    expect(c.closeOf("2028-06-05")).toBe("23:30");
    expect(c.configIssues.some((i) => i.includes("MCX_CLOSE_SWITCHES"))).toBe(true);
  });

  it("review F2b — MCX_DEVOLVEMENT_DAYS only adds days; coverage never moves (only the master hook extends it)", () => {
    process.env.MCX_DEVOLVEMENT_DAYS = "2027-02-24, 2027-03-17, 2027-03-24, bad";
    setMcxCalendarForTests(null);
    const c = mcxCalendar();
    expect(c.devolvement("2027-03-17")).toBe("yes");
    expect(c.devolvement("2027-03-18")).toBe("assumed");
    expect(c.devolvement("2026-12-16")).toBe("yes"); // built-in still there
    expect(c.devolvementKnownUntil).toBe(MCX_DEVOLVEMENT_KNOWN_UNTIL);
    expect(c.configIssues.some((i) => i.includes("MCX_DEVOLVEMENT_DAYS") && i.includes("bad"))).toBe(true);
  });

  it("review F4 — an MCX_CLOSE_SWITCHES entry more than a year past the last built-in switch (8 Nov 2027) is refused", () => {
    process.env.MCX_CLOSE_SWITCHES = "2028-11-06=23:55, 2029-03-12=23:30";
    setMcxCalendarForTests(null);
    const c = mcxCalendar();
    expect(c.closeRegime("2028-11-06")!.source).toContain("env");
    expect(c.dataUntil).toBe("2028-12-31"); // 2029 not opened
    expect(c.sessions("2029-03-13")).toBeNull();
    expect(c.configIssues.some((i) => i.includes("2029-03-12"))).toBe(true);
  });

  it("review F4 — MCX_CALENDAR_COMPLETE_UNTIL past the data horizon is refused (and recorded)", () => {
    process.env.MCX_CALENDAR_COMPLETE_UNTIL = "2028-06-30";
    setMcxCalendarForTests(null);
    const c = mcxCalendar();
    expect(c.holidaysCompleteUntil).toBe(MCX_CALENDAR_COMPLETE_UNTIL);
    expect(c.configIssues.some((i) => i.includes("MCX_CALENDAR_COMPLETE_UNTIL"))).toBe(true);
  });

  it("review F4 — an MCX_HOLIDAYS entry that REOPENS a built-in closed half is applied but raises a config issue", () => {
    process.env.MCX_HOLIDAYS = "2026-12-25:E, 2026-11-24";
    setMcxCalendarForTests(null);
    const c = mcxCalendar();
    expect(c.sessions("2026-12-25")).toEqual([{ open: "17:00", close: "23:55", kind: "evening_only" }]);
    expect(c.configIssues.filter((i) => i.includes("2026-12-25") && i.includes("reopens"))).toHaveLength(1);
    expect(c.configIssues.some((i) => i.includes("2026-11-24"))).toBe(false); // closing more is not an issue
  });

  it("the process calendar is shared until reset", () => {
    const a = mcxCalendar();
    expect(mcxCalendar()).toBe(a);
    setMcxCalendarForTests(null);
    expect(mcxCalendar()).not.toBe(a);
  });

  it("an env entry that would break the day's sessions is dropped and recorded, never thrown (the calendar is read on hot paths)", () => {
    // An evening opening after the winter close; a close switch that would make 10 Nov and 24 Nov
    // (evening-only from 17:00) empty. Each alone is well formed, so only the data check catches it.
    process.env.MCX_HOLIDAYS = "2027-01-05:E@23:58, 2027-01-06:E";
    process.env.MCX_CLOSE_SWITCHES = "2026-11-02=16:00, 2027-03-15=23:30";
    setMcxCalendarForTests(null);
    let c!: McxCalendar;
    expect(() => (c = mcxCalendar())).not.toThrow();
    expect(c.sessions("2027-01-05")).toEqual(regular("23:55")); // the bad entry is not applied
    expect(c.sessions("2027-01-06")).toEqual([{ open: "17:00", close: "23:55", kind: "evening_only" }]);
    expect(c.closeOf("2026-11-24")).toBe("23:55"); // the bad switch is not applied
    expect(c.closeRegime("2027-03-16")!.verified).toBe(true); // the good one is
    expect(c.configIssues.filter((i) => i.includes("2027-01-05") || i.includes("2026-11-02=16:00"))).toHaveLength(2);
  });

  it("an evening cannot open before the morning does (MCX_HOLIDAYS DATE:E@HH:MM)", () => {
    const { holidays, issues } = parseMcxHolidayList("2027-01-05:E@08:30");
    expect(holidays).toHaveLength(0);
    expect(issues).toHaveLength(1);
  });
});

describe("mcxCalendar — devolvement days derived from the scrip master (static list = fallback)", () => {
  const row = (exch_seg: string, instrumenttype: string, name: string, expiry: string): McxMasterOptionRow => ({ exch_seg, instrumenttype, name, expiry });
  // A cut of the real master (3 Dec 2026), plus rows that must be ignored.
  const rows: McxMasterOptionRow[] = [
    row("MCX", "OPTFUT", "CRUDEOIL", "16DEC2026"),
    row("MCX", "OPTFUT", "CRUDEOILM", "16DEC2026"),
    row("MCX", "OPTFUT", "CRUDEOIL", "15JAN2027"),
    row("MCX", "OPTFUT", "CRUDEOILM", "15JAN2027"),
    row("MCX", "OPTFUT", "GOLDM", "29DEC2026"),
    row("MCX", "OPTFUT", "GOLDM", "29JAN2027"),
    row("MCX", "OPTIDX", "MCXBULLDEX", "30DEC2026"),
    row("MCX", "OPTIDX", "MCXBULLDEX", "29JAN2027"),
    row("MCX", "OPTFUT", "GOLD", "31DEC2026"),
    row("MCX", "OPTFUT", "GOLD", "26FEB2027"),
    row("MCX", "OPTFUT", "CRUDEOIL", "02DEC2026"), // before the master's date: gone
    row("MCX", "FUTCOM", "CRUDEOIL", "18DEC2026"), // a future, not an option
    row("NCO", "OPTFUT", "CRUDEOIL", "22DEC2026"), // NSE commodity: out of scope (same names as MCX)
    row("NFO", "OPTIDX", "NIFTY", "29DEC2026"),
    row("MCX", "OPTFUT", "SILVER", "junk"),
  ];
  // The underlyings this cut covers (the default expected set is the static list's: G2 below).
  const cut = { expected: ["CRUDEOIL", "CRUDEOILM", "GOLDM", "MCXBULLDEX", "GOLD"] };

  it("every MCX OPTFUT / OPTIDX expiry from the master's date on is a devolvement day; index-only days are unverified", () => {
    const d = devolvementFromMaster(rows, "2026-12-03", cut);
    expect(d.missing).toEqual([]);
    expect(d.days.map((x) => [x.date, x.underlyings, x.verified])).toEqual([
      ["2026-12-16", ["CRUDEOIL", "CRUDEOILM"], true],
      ["2026-12-29", ["GOLDM"], true],
      ["2026-12-30", ["MCXBULLDEX"], false],
      ["2026-12-31", ["GOLD"], true],
      ["2027-01-15", ["CRUDEOIL", "CRUDEOILM"], true],
      ["2027-01-29", ["GOLDM", "MCXBULLDEX"], true],
      ["2027-02-26", ["GOLD"], true],
    ]);
    // Complete up to the EARLIEST last-listed expiry among the underlyings (CRUDEOIL 15 Jan here):
    // later, some underlying's next option expiry may not be listed yet.
    expect(d.knownFrom).toBe("2026-12-03");
    expect(d.knownUntil).toBe("2027-01-15");
    expect(d.skipped).toBe(1); // the junk expiry
  });

  it("no MCX option rows → nothing known (every day assumed)", () => {
    const d = devolvementFromMaster([row("NFO", "OPTIDX", "NIFTY", "29DEC2026")], "2026-12-03");
    expect(d.days).toEqual([]);
    expect(new McxCalendar({ devolvementDays: d.days, devolvementKnown: { from: d.knownFrom, until: d.knownUntil } }).devolvement("2026-12-07")).toBe("assumed");
  });

  it("setMcxDevolvementFromMaster feeds the process calendar: master days ∪ the static list ∪ env, the known range from the master", () => {
    const more = [row("MCX", "OPTFUT", "CRUDEOIL", "17FEB2027"), row("MCX", "OPTFUT", "CRUDEOILM", "17FEB2027"), row("MCX", "OPTFUT", "GOLDM", "24FEB2027"), row("MCX", "OPTIDX", "MCXBULLDEX", "26FEB2027")];
    const d = devolvementFromMaster([...rows, ...more], "2026-12-03", cut);
    expect(d.knownUntil).toBe("2027-02-17");
    const before = mcxCalendar();
    setMcxDevolvementFromMaster(d);
    const c = mcxCalendar();
    expect(c).not.toBe(before); // rebuilt
    expect(c.devolvement("2027-02-17")).toBe("yes"); // from the master
    expect(c.devolvement("2026-12-23")).toBe("yes"); // static list kept (a union is the safe side)
    expect(c.devolvement("2027-02-10")).toBe("no");
    expect(c.devolvement("2027-02-18")).toBe("assumed");
    expect(c.devolvementKnownUntil).toBe("2027-02-17");
    setMcxDevolvementFromMaster(null);
    expect(mcxCalendar().devolvementKnownUntil).toBe(MCX_DEVOLVEMENT_KNOWN_UNTIL); // back to the fallback
  });

  it("review G2 — a PARTIAL master (only GOLD and SILVER options) proves nothing: knownUntil = asOf − 1, `missing` lists the rest", () => {
    const partial = [
      row("MCX", "OPTFUT", "GOLD", "31DEC2026"),
      row("MCX", "OPTFUT", "GOLD", "29MAR2027"),
      row("MCX", "OPTFUT", "SILVER", "28DEC2026"),
      row("MCX", "OPTFUT", "SILVER", "25MAR2027"),
    ];
    const d = devolvementFromMaster(partial, "2026-12-03");
    expect(d.knownUntil).toBe("2026-12-02");
    expect(d.missing).toEqual(["COPPER", "CRUDEOIL", "CRUDEOILM", "GOLDM", "MCXBULLDEX", "NATGASMINI", "NATURALGAS", "SILVERM", "ZINC"]);
    setMcxDevolvementFromMaster(d);
    const c = mcxCalendar();
    expect(c.devolvement("2027-03-17")).toBe("assumed"); // crude's March option expiry: not proven "no"
    expect(c.devolvement("2027-03-23")).toBe("assumed"); // copper's
    expect(c.devolvement("2027-03-29")).toBe("yes"); // GOLD's, from the partial master
    expect(c.devolvement("2026-12-07")).toBe("assumed");
  });

  it("review G2 — the expected set carries the previous derivation's underlyings forward", () => {
    const full = devolvementFromMaster([...rows], "2026-12-03", cut);
    const prev = { ...full, expected: [...full.expected, "NICKEL"] };
    const next = devolvementFromMaster(rows, "2026-12-03", { previous: prev });
    expect(next.missing).toContain("NICKEL");
    expect(next.knownUntil).toBe("2026-12-02");
    expect(next.expected).toContain("NICKEL");
    expect(next.expected).toContain("COPPER"); // the static list's underlyings are always expected
  });

  it("review G2 — the real 3 Dec 2026 master has every expected underlying (nothing missing)", () => {
    const all = MCX_DEVOLVEMENT_DAY_LIST.flatMap((d) => d.underlyings.map((u) => row("MCX", u === "MCXBULLDEX" ? "OPTIDX" : "OPTFUT", u, `${d.date.slice(8)}${["", "JAN", "FEB", "MAR", "APR", "MAY", "JUN", "JUL", "AUG", "SEP", "OCT", "NOV", "DEC"][Number(d.date.slice(5, 7))]}${d.date.slice(0, 4)}`)));
    const d = devolvementFromMaster(all, "2026-12-03");
    expect(d.missing).toEqual([]);
    expect(d.days.map((x) => x.date)).toEqual([...MCX_DEVOLVEMENT_DAYS]);
  });
});

describe("mcxCalendar — hooks other modules take as plain functions", () => {
  it("isTradingDay and sessionsOn work detached from the calendar (M3a's injectable isTradingDay)", () => {
    const { isTradingDay, sessionsOn } = mcxCalendar();
    expect(isTradingDay("2026-11-24")).toBe(true);
    expect(isTradingDay("2026-12-25")).toBe(false);
    expect(sessionsOn("2026-12-07")).toEqual(regular("23:55"));
    expect(sessionsOn("2026-11-24", "select_agri")).toEqual([{ open: "17:00", close: "21:00", kind: "evening_only" }]);
    expect([..."2026-12-21 2026-12-22 2026-12-23 2026-12-24 2026-12-25".split(" ")].filter(isTradingDay)).toHaveLength(4);
  });
});
