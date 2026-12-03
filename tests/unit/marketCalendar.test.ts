// MCX M2 — the MarketCalendar session table (src/util/marketCalendar.ts) and the NSE calendar
// re-expressed on it (src/util/calendar.ts). The NSE golden is tests/unit/calendar.test.ts, which
// must pass UNMODIFIED; this file adds the session-table view and the generic helpers.

import { describe, it, expect, afterEach } from "bun:test";
import { TradingCalendar, nseCalendar, setNseCalendarForTests, istDate } from "../../src/util/calendar.ts";
import {
  LATEST_SESSION_CLOSE,
  assertSessionsWithinDay,
  hhmmToMinutes,
  inSessions,
  istInstant,
  minutesToHhmm,
  nextTradingDayOf,
  previousTradingDayOf,
  tradingDaysInRangeOf,
  type MarketCalendar,
} from "../../src/util/marketCalendar.ts";

afterEach(() => setNseCalendarForTests(null));

const ist = (hhmm: string, date: string) => new Date(`${date}T${hhmm}:00.000+05:30`);

/** Every minute of an IST date, as instants. */
function minutesOf(date: string): Date[] {
  const out: Date[] = [];
  for (let m = 0; m < 1440; m++) out.push(ist(minutesToHhmm(m), date));
  return out;
}

describe("marketCalendar — the helpers", () => {
  it("HH:MM ⇄ minutes, strict both ways", () => {
    expect(hhmmToMinutes("00:00")).toBe(0);
    expect(hhmmToMinutes("23:59")).toBe(1439);
    expect(hhmmToMinutes("09:15")).toBe(555);
    expect(() => hhmmToMinutes("24:00")).toThrow();
    expect(() => hhmmToMinutes("9:15")).toThrow();
    expect(minutesToHhmm(555)).toBe("09:15");
    expect(minutesToHhmm(1439)).toBe("23:59");
    expect(() => minutesToHhmm(1440)).toThrow();
    expect(() => minutesToHhmm(-1)).toThrow();
    expect(() => minutesToHhmm(1.5)).toThrow();
  });

  it("istInstant is the instant of HH:MM IST on a date, on a UTC host", () => {
    expect(istInstant("2026-12-07", "09:15").toISOString()).toBe("2026-12-07T03:45:00.000Z");
    expect(istInstant("2026-12-07", "23:55").toISOString()).toBe("2026-12-07T18:25:00.000Z");
    expect(istInstant("2026-12-08", "00:00").toISOString()).toBe("2026-12-07T18:30:00.000Z");
  });

  it("inSessions: open ≤ t ≤ close (the close minute counts, as inMarketHours), across several sessions", () => {
    const s = [
      { open: "09:00", close: "12:00", kind: "regular" as const },
      { open: "17:00", close: "23:55", kind: "evening_only" as const },
    ];
    expect(inSessions("08:59", s)).toBe(false);
    expect(inSessions("09:00", s)).toBe(true);
    expect(inSessions("12:00", s)).toBe(true);
    expect(inSessions("12:01", s)).toBe(false);
    expect(inSessions("16:59", s)).toBe(false);
    expect(inSessions("17:00", s)).toBe(true);
    expect(inSessions("23:55", s)).toBe(true);
    expect(inSessions("23:56", s)).toBe(false);
    expect(inSessions("10:00", null)).toBe(false);
  });

  it("assertSessionsWithinDay: no session crosses midnight, none is empty, none overlaps", () => {
    expect(LATEST_SESSION_CLOSE).toBe("23:59");
    expect(() => assertSessionsWithinDay("2026-12-07", null)).not.toThrow();
    expect(() => assertSessionsWithinDay("2026-12-07", [{ open: "09:00", close: "23:59", kind: "regular" }])).not.toThrow();
    expect(() => assertSessionsWithinDay("2026-12-07", [])).toThrow(); // closed is null, never []
    expect(() => assertSessionsWithinDay("2026-12-07", [{ open: "09:00", close: "09:00", kind: "regular" }])).toThrow();
    expect(() => assertSessionsWithinDay("2026-12-07", [{ open: "23:00", close: "00:30", kind: "regular" }])).toThrow();
    expect(() => assertSessionsWithinDay("2026-12-07", [{ open: "09:00", close: "24:10", kind: "regular" }])).toThrow();
    expect(() =>
      assertSessionsWithinDay("2026-12-07", [
        { open: "09:00", close: "17:00", kind: "regular" },
        { open: "16:00", close: "23:55", kind: "regular" },
      ]),
    ).toThrow();
  });

  it("the generic navigation helpers step over closed days", () => {
    const open = (d: string) => !["2026-12-25", "2026-12-26", "2026-12-27"].includes(d);
    expect(tradingDaysInRangeOf(open, "2026-12-24", "2026-12-28")).toEqual(["2026-12-24", "2026-12-28"]);
    expect(nextTradingDayOf(open, "2026-12-24")).toBe("2026-12-28");
    expect(previousTradingDayOf(open, "2026-12-28")).toBe("2026-12-24");
  });
});

describe("marketCalendar — the NSE calendar on the session table", () => {
  const cal: MarketCalendar = new TradingCalendar();

  it("is a MarketCalendar for exchange NSE (the process calendar too)", () => {
    expect(cal.exchange).toBe("NSE");
    const shared: MarketCalendar = nseCalendar();
    expect(shared.exchange).toBe("NSE");
    expect(shared.completeUntil).toBe("2026-12-31");
  });

  it("a regular day is ONE session 09:15–15:30; a holiday or a weekend is null", () => {
    expect(cal.sessions("2026-12-07")).toEqual([{ open: "09:15", close: "15:30", kind: "regular" }]);
    expect(cal.sessions("2026-11-24")).toBeNull(); // Guru Nanak Jayanti
    expect(cal.sessions("2026-12-25")).toBeNull(); // Christmas
    expect(cal.sessions("2026-12-05")).toBeNull(); // Sat
    expect(cal.openOf("2026-12-07")).toBe("09:15");
    expect(cal.closeOf("2026-12-07")).toBe("15:30");
    expect(cal.openOf("2026-11-24")).toBeNull();
    expect(cal.closeOf("2026-11-24")).toBeNull();
  });

  it("special sessions stay READ-ONLY by default: null unless the calendar trades them", () => {
    expect(cal.sessions("2026-11-08")).toBeNull();
    const trading = new TradingCalendar({ tradeSpecialSessions: true });
    expect(trading.sessions("2026-11-08")).toEqual([{ open: "14:20", close: "15:30", kind: "special" }]);
    expect(trading.sessionHours("2026-11-08")).toEqual({ open: "14:20", close: "15:30" });
  });

  it("isTradingDay ⇔ sessions(date) !== null, over the whole of 2026–Jan 2027", () => {
    const c = new TradingCalendar();
    for (const d of c.tradingDaysInRange("2026-01-01", "2027-01-31")) expect(c.sessions(d)).not.toBeNull();
    for (let ms = Date.UTC(2026, 0, 1); ms <= Date.UTC(2027, 0, 31); ms += 86_400_000) {
      const d = new Date(ms).toISOString().slice(0, 10);
      expect(c.sessions(d) !== null).toBe(c.isTradingDay(d));
      expect(() => assertSessionsWithinDay(d, c.sessions(d))).not.toThrow();
    }
  });

  it("inSession is inMarketHours, minute by minute (a trading day, a holiday, a traded special session)", () => {
    const c = new TradingCalendar();
    const t = new TradingCalendar({ tradeSpecialSessions: true });
    for (const date of ["2026-12-07", "2026-11-24", "2026-11-08"]) {
      for (const at of minutesOf(date)) {
        expect(c.inSession(at)).toBe(c.inMarketHours(at));
        expect(t.inSession(at)).toBe(t.inMarketHours(at));
      }
    }
    expect(c.inSession(ist("15:30", "2026-12-07"))).toBe(true);
    expect(c.inSession(ist("15:31", "2026-12-07"))).toBe(false);
    expect(istDate(ist("00:10", "2026-12-07"))).toBe("2026-12-07");
  });
});
