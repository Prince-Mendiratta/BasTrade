// Wave 2 R3b — the NSE trading calendar + IST helpers (src/util/calendar.ts).
//
// Holidays: NSE's own sources (NSE/FAOP/71777 + the holiday master, fetched 29 Nov 2026). The
// roll-day count must match F5's backtest helpers; IST boundaries must hold on a UTC host.

import { describe, it, expect, afterEach } from "bun:test";
import {
  NSE_CALENDAR_COMPLETE_UNTIL,
  NSE_CALENDAR_SOURCE,
  NSE_HOLIDAYS_BUILTIN,
  NSE_SPECIAL_SESSIONS,
  TradingCalendar,
  istDate,
  istHHMM,
  istMidnight,
  istMinutes,
  nseCalendar,
  parseHolidayList,
  setNseCalendarForTests,
} from "../../src/util/calendar.ts";
import { tradingDaysToExpiry as f5TradingDaysToExpiry, NSE_TRADING_HOLIDAYS } from "../../src/backtest/futuresCalendar.ts";
import { buildResolver } from "../../src/broker/instruments.ts";
import { makeTradingWindow } from "../../src/execution/supervisor.ts";

afterEach(() => setNseCalendarForTests(null));

describe("calendar — the 2026 NSE holidays (primary source)", () => {
  const cal = new TradingCalendar();

  it("has NSE's 15 circular weekday holidays plus the 15 Jan 2026 election holiday", () => {
    const y2026 = NSE_HOLIDAYS_BUILTIN.filter((d) => d.startsWith("2026-"));
    expect(y2026).toHaveLength(16);
    for (const d of ["2026-01-15", "2026-01-26", "2026-03-03", "2026-10-20", "2026-11-10", "2026-11-24", "2026-12-25"]) {
      expect(cal.isTradingDay(d)).toBe(false);
    }
    expect(NSE_CALENDAR_SOURCE.primary).toBe(true);
  });

  it("weekends are closed, ordinary weekdays open", () => {
    expect(cal.isTradingDay("2026-11-28")).toBe(false); // Sat (a mock session — not a trading day)
    expect(cal.isTradingDay("2026-11-29")).toBe(false); // Sun
    expect(cal.isTradingDay("2026-11-30")).toBe(true); // Mon
    expect(cal.isTradingDay("2026-11-23")).toBe(true); // the Nov expiry, the day before Guru Nanak Jayanti
  });

  it("special sessions are data and READ-ONLY by default (budget Sunday, muhurat Sunday)", () => {
    expect(NSE_SPECIAL_SESSIONS.map((s) => s.date)).toEqual(["2026-02-01", "2026-11-08"]);
    expect(cal.specialSession("2026-11-08")?.kind).toBe("muhurat");
    expect(cal.isTradingDay("2026-02-01")).toBe(false);
    expect(cal.isTradingDay("2026-11-08")).toBe(false);
    const trading = new TradingCalendar({ tradeSpecialSessions: true });
    expect(trading.isTradingDay("2026-11-08")).toBe(true);
    expect(trading.sessionHours("2026-11-08")).toEqual({ open: "14:20", close: "15:30" });
  });

  it("NSE_HOLIDAYS merges on top of the built-in list", () => {
    const c = new TradingCalendar({ extraHolidays: parseHolidayList("2027-03-22, junk, 2027-02-30") });
    expect(c.isTradingDay("2027-03-22")).toBe(false);
    expect(c.isTradingDay("2026-12-25")).toBe(false); // the built-in list still applies
    expect(c.isTradingDay("2027-02-26")).toBe(true);
  });

  it("the process calendar reads NSE_HOLIDAYS from the environment", () => {
    const before = process.env.NSE_HOLIDAYS;
    process.env.NSE_HOLIDAYS = "2027-04-14";
    setNseCalendarForTests(null);
    try {
      expect(nseCalendar().isTradingDay("2027-04-14")).toBe(false);
    } finally {
      if (before === undefined) delete process.env.NSE_HOLIDAYS;
      else process.env.NSE_HOLIDAYS = before;
    }
  });

  it("warns (P1) when the published calendar runs out within 30 days", () => {
    expect(NSE_CALENDAR_COMPLETE_UNTIL).toBe("2026-12-31");
    expect(cal.coverageWarning("2026-11-29")).toBeNull(); // 32 days left
    expect(cal.coverageWarning("2026-12-01")).toEqual({ completeUntil: "2026-12-31", daysLeft: 30 });
    expect(cal.coverageWarning("2027-01-05")!.daysLeft).toBeLessThan(0);
  });
});

describe("calendar — expiries and roll days", () => {
  const cal = new TradingCalendar();

  it("roll-day counting matches F5's backtest helper (and the 25 Dec holiday counts as closed)", () => {
    for (const [d, e] of [
      ["2026-12-21", "2026-12-29"],
      ["2026-12-24", "2026-12-29"],
      ["2026-11-20", "2026-11-23"],
      ["2026-12-30", "2026-12-29"],
    ] as const) {
      expect(cal.tradingDaysToExpiry(d, e)).toBe(f5TradingDaysToExpiry(d, e));
    }
    // 06 §10.4: "3 trading days before expiry" for 29 Dec 2026 is 24 Dec (25 Dec is a holiday).
    expect(cal.tradingDaysToExpiry("2026-12-24", "2026-12-29")).toBe(3);
  });

  it("the backtest's built-in list IS the shared calendar's", () => {
    expect([...NSE_TRADING_HOLIDAYS]).toEqual([...NSE_HOLIDAYS_BUILTIN]);
  });

  it("previous / next trading day step over holidays and weekends", () => {
    expect(cal.previousTradingDay("2026-11-24")).toBe("2026-11-23");
    expect(cal.nextTradingDay("2026-11-23")).toBe("2026-11-25");
    expect(cal.nextTradingDay("2026-12-24")).toBe("2026-12-28");
  });

  it("resolveFuture counts roll days with the NSE calendar by default (no longer weekdays only)", () => {
    const rows = [
      { token: "1", symbol: "NIFTY29DEC26FUT", name: "NIFTY", exch_seg: "NFO", instrumenttype: "FUTIDX", expiry: "29DEC2026", lotsize: "65", tick_size: "10.000000", strike: "-1.000000" },
      { token: "2", symbol: "NIFTY25JAN27FUT", name: "NIFTY", exch_seg: "NFO", instrumenttype: "FUTIDX", expiry: "25JAN2027", lotsize: "65", tick_size: "10.000000", strike: "-1.000000" },
    ];
    const r = buildResolver(rows, ["NSE", "NFO"]);
    // 24 Dec → 29 Dec: Thu 24, Mon 28, Tue 29 = 3 trading days (Fri 25 Dec is a holiday). Weekdays
    // only would count 4 and NOT roll.
    expect(r.resolveFuture("NIFTY", "2026-12-24", 3).tradingsymbol).toBe("NIFTY25JAN27FUT");
    expect(r.resolveFuture("NIFTY", "2026-12-23", 3).tradingsymbol).toBe("NIFTY29DEC26FUT");
  });

  it("the scrip master's expiry is authoritative: the Nov 2026 contract expired Mon 23 Nov (24 Nov a holiday)", () => {
    const rows = [
      { token: "3", symbol: "NIFTY23NOV26FUT", name: "NIFTY", exch_seg: "NFO", instrumenttype: "FUTIDX", expiry: "23NOV2026", lotsize: "65", tick_size: "10.000000", strike: "-1.000000" },
      { token: "1", symbol: "NIFTY29DEC26FUT", name: "NIFTY", exch_seg: "NFO", instrumenttype: "FUTIDX", expiry: "29DEC2026", lotsize: "65", tick_size: "10.000000", strike: "-1.000000" },
    ];
    const r = buildResolver(rows, ["NSE", "NFO"]);
    expect(r.resolveFuture("NIFTY", "2026-11-23", 0).tradingsymbol).toBe("NIFTY23NOV26FUT");
    expect(r.resolveFuture("NIFTY", "2026-11-24", 0).tradingsymbol).toBe("NIFTY29DEC26FUT");
    // Fri 20 + Mon 23 = 2 trading days left → a 2-day roll window rolls on the 20th.
    expect(r.resolveFuture("NIFTY", "2026-11-20", 2).tradingsymbol).toBe("NIFTY29DEC26FUT");
  });
});

describe("calendar — IST boundaries on a UTC host", () => {
  it("00:00–05:30 IST already belongs to the IST day (R24)", () => {
    // 2026-11-30 00:10 IST = 2026-11-29T18:40Z: the UTC date is still the 29th.
    const t = new Date("2026-11-29T18:40:00.000Z");
    expect(t.toISOString().slice(0, 10)).toBe("2026-11-29");
    expect(istDate(t)).toBe("2026-11-30");
    expect(istHHMM(t)).toBe("00:10");
    expect(istMinutes(t)).toBe(10);
    expect(istDate(new Date("2026-11-29T18:29:59.999Z"))).toBe("2026-11-29");
    expect(istMidnight("2026-11-30").toISOString()).toBe("2026-11-29T18:30:00.000Z");
  });

  it("market hours: 09:15–15:30 IST on a trading day only", () => {
    const cal = new TradingCalendar();
    expect(cal.inMarketHours(new Date("2026-11-30T03:44:00.000Z"))).toBe(false); // 09:14
    expect(cal.inMarketHours(new Date("2026-11-30T03:45:00.000Z"))).toBe(true); // 09:15
    expect(cal.inMarketHours(new Date("2026-11-30T10:00:00.000Z"))).toBe(true); // 15:30
    expect(cal.inMarketHours(new Date("2026-11-30T10:01:00.000Z"))).toBe(false); // 15:31
    expect(cal.inMarketHours(new Date("2026-11-24T05:00:00.000Z"))).toBe(false); // a holiday
  });

  it("the supervisor's trading window uses the calendar (built-in holidays, no env needed)", () => {
    const w = makeTradingWindow([]);
    expect(w(new Date("2026-12-25T05:00:00.000Z"))).toBe(false); // Christmas, 10:30 IST
    expect(w(new Date("2026-12-24T05:00:00.000Z"))).toBe(true);
    expect(makeTradingWindow(["2026-12-24"])(new Date("2026-12-24T05:00:00.000Z"))).toBe(false);
  });
});

describe("calendar — declaring coverage (R3b review L2)", () => {
  it("NSE_CALENDAR_COMPLETE_UNTIL declares coverage after NSE_HOLIDAYS is set for the next year: the P1 stops", () => {
    const before = { h: process.env.NSE_HOLIDAYS, u: process.env.NSE_CALENDAR_COMPLETE_UNTIL };
    process.env.NSE_HOLIDAYS = "2027-03-22";
    process.env.NSE_CALENDAR_COMPLETE_UNTIL = "2027-12-31";
    setNseCalendarForTests(null);
    try {
      expect(nseCalendar().completeUntil).toBe("2027-12-31");
      expect(nseCalendar().coverageWarning("2026-12-01")).toBeNull();
      process.env.NSE_CALENDAR_COMPLETE_UNTIL = "garbage";
      setNseCalendarForTests(null);
      expect(nseCalendar().completeUntil).toBe(NSE_CALENDAR_COMPLETE_UNTIL); // invalid → the built-in date
    } finally {
      for (const [k, v] of [["NSE_HOLIDAYS", before.h], ["NSE_CALENDAR_COMPLETE_UNTIL", before.u]] as const) {
        if (v === undefined) delete process.env[k];
        else process.env[k] = v;
      }
      setNseCalendarForTests(null);
    }
  });

  it("the coverage alert tells the operator exactly which two settings to make", async () => {
    const { SquareOffWatchdog } = await import("../../src/execution/squareOff.ts");
    const { openDb } = await import("../../src/store/db.ts");
    const { settingsRepo } = await import("../../src/store/repositories.ts");
    const { OrderManager } = await import("../../src/execution/orderManager.ts");
    const { MockBroker } = await import("../../src/broker/mock.ts");
    const db = openDb(":memory:");
    settingsRepo.ensureDefault(db);
    const alerts: { code: string; payload: Record<string, unknown> }[] = [];
    const now = () => new Date("2026-12-01T05:00:00.000Z");
    const w = new SquareOffWatchdog({ db, orderManager: new OrderManager(new MockBroker(), db, now), now, calendar: new TradingCalendar(), lanes: [], alert: (a) => alerts.push(a) });
    await w.tick();
    const a = alerts.find((x) => x.code === "calendar_coverage_low")!;
    expect(String(a.payload.fix)).toContain("NSE_HOLIDAYS");
    expect(String(a.payload.fix)).toContain("NSE_CALENDAR_COMPLETE_UNTIL");
    db.close();
  });
});

