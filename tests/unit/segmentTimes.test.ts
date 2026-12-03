// MCX M2 — the per-segment time model (src/util/segmentTimes.ts): sessions, Angel's cut-off,
// order blocks, DAY-order lapse, our square-off / last entry as offsets before the cut-off, the
// union view across segments, and the trading date of an exit.
//
// THE NSE GOLDEN: every NSE value here equals today's (src/execution/eodTimes.ts and the NSE
// calendar), checked against those functions directly, not against copied literals only.

import { describe, it, expect } from "bun:test";
import { TradingCalendar, istHHMM, MARKET_CLOSE } from "../../src/util/calendar.ts";
import { McxCalendar, MCX_DEVOLVEMENT_DAYS } from "../../src/util/mcxCalendar.ts";
import { assertSessionsWithinDay, minutesToHhmm } from "../../src/util/marketCalendar.ts";
import {
  ANGEL_EQ_MIS_SQUAREOFF,
  ANGEL_FO_MIS_SQUAREOFF,
  FUT_SQUAREOFF_LATEST,
  inSmartApiEntryBlock,
  latestBeforeDeadline,
  latestSquareOffTime,
  nfoCloseTime,
  squareOffWindow,
  validateEodOrder,
} from "../../src/execution/eodTimes.ts";
import {
  ANGEL_MCX_DEVOLVEMENT_SQUAREOFF_BEFORE_CLOSE_MIN,
  ANGEL_MCX_SQUAREOFF_BEFORE_CLOSE_MIN,
  DEFAULT_MCX_EOD_OFFSETS,
  SEGMENTS,
  anySegmentInSession,
  brokerCutoff,
  dayOrderLapse,
  firstOpen,
  inOrderBlock,
  inSegmentSession,
  isSegmentTradingDay,
  lastClose,
  latestSquareOffTimeFor,
  mcxDayTimes,
  orderBlocks,
  segmentCalendar,
  segmentCalendars,
  segmentSessions,
  segmentsInSession,
  squareOffDeadline,
  squareOffWindowFor,
  tradingDateOf,
  unionSessions,
  unionWindow,
  validateSegmentEod,
  type Segment,
  type SegmentCalendars,
} from "../../src/util/segmentTimes.ts";

const ist = (hhmm: string, date: string) => new Date(`${date}T${hhmm}:00.000+05:30`);
const cals: SegmentCalendars = { nse: new TradingCalendar(), mcx: new McxCalendar() };
/** Devolvement days known over a wide range, so a non-listed day is a normal ("no") day. */
const known: SegmentCalendars = {
  nse: new TradingCalendar(),
  mcx: new McxCalendar({ devolvementDays: MCX_DEVOLVEMENT_DAYS, devolvementKnown: { from: "2026-01-01", until: "2027-12-31" } }),
};
const ALL: readonly Segment[] = ["NSE_EQ", "NSE_FUT", "MCX_FUT"];

function minutesOf(date: string): Date[] {
  const out: Date[] = [];
  for (let m = 0; m < 1440; m++) out.push(ist(minutesToHhmm(m), date));
  return out;
}

describe("segmentTimes — the segments", () => {
  it("three segments; NSE_EQ and NSE_FUT share the NSE calendar, MCX_FUT has its own", () => {
    expect([...SEGMENTS]).toEqual(["NSE_EQ", "NSE_FUT", "MCX_FUT"]);
    expect(segmentCalendar("NSE_EQ", cals)).toBe(cals.nse);
    expect(segmentCalendar("NSE_FUT", cals)).toBe(cals.nse);
    expect(segmentCalendar("MCX_FUT", cals)).toBe(cals.mcx);
    expect(segmentCalendars().nse.exchange).toBe("NSE");
    expect(segmentCalendars().mcx.exchange).toBe("MCX");
  });

  it("separate calendars: an NSE holiday can be an MCX evening, an MCX closure an NSE day", () => {
    expect(isSegmentTradingDay("NSE_EQ", "2026-11-24", cals)).toBe(false);
    expect(isSegmentTradingDay("MCX_FUT", "2026-11-24", cals)).toBe(true);
    const synth: SegmentCalendars = {
      nse: cals.nse,
      mcx: new McxCalendar({ extraHolidays: [{ date: "2026-12-30", name: "synthetic", morning: "closed", evening: "closed", verified: false, source: "test" }] }),
    };
    expect(isSegmentTradingDay("NSE_FUT", "2026-12-30", synth)).toBe(true);
    expect(isSegmentTradingDay("MCX_FUT", "2026-12-30", synth)).toBe(false);
    expect(segmentSessions("MCX_FUT", "2026-12-30", synth)).toBeNull();
    expect(brokerCutoff("MCX_FUT", "2026-12-30", synth)).toBeNull();
    expect(squareOffDeadline("MCX_FUT", "2026-12-30", synth)).toBeNull();
  });
});

describe("segmentTimes — NSE is byte-identical to today", () => {
  it("sessions: NSE_EQ 09:15–15:30; NSE_FUT 09:15–nfoCloseTime(date) (15:30, 15:45 from 7 Dec 2026)", () => {
    expect(segmentSessions("NSE_EQ", "2026-12-04", cals)).toEqual([{ open: "09:15", close: MARKET_CLOSE, kind: "regular" }]);
    expect(segmentSessions("NSE_FUT", "2026-12-04", cals)).toEqual([{ open: "09:15", close: nfoCloseTime("2026-12-04"), kind: "regular" }]);
    expect(segmentSessions("NSE_FUT", "2026-12-04", cals)![0]!.close).toBe("15:30");
    expect(segmentSessions("NSE_FUT", "2026-12-07", cals)![0]!.close).toBe("15:45");
    expect(segmentSessions("NSE_EQ", "2026-11-24", cals)).toBeNull();
    expect(segmentSessions("NSE_FUT", "2026-12-25", cals)).toBeNull();
  });

  it("inSegmentSession(NSE_EQ) is the calendar's inMarketHours, minute by minute", () => {
    for (const d of ["2026-12-07", "2026-11-24", "2026-11-08"]) {
      for (const at of minutesOf(d)) expect(inSegmentSession("NSE_EQ", at, cals)).toBe(cals.nse.inMarketHours(at));
    }
  });

  it("Angel's cut-offs and our deadlines are today's constants", () => {
    for (const d of ["2026-12-04", "2026-12-07", "2027-01-26"]) {
      expect(brokerCutoff("NSE_EQ", d, cals)).toBe(ANGEL_EQ_MIS_SQUAREOFF);
      expect(brokerCutoff("NSE_FUT", d, cals)).toBe(ANGEL_FO_MIS_SQUAREOFF);
      expect(squareOffDeadline("NSE_EQ", d, cals)).toBe(squareOffWindow("EQ", {}).deadline);
      expect(squareOffDeadline("NSE_FUT", d, cals)).toBe(squareOffWindow("FUT", {}).deadline);
    }
    expect(brokerCutoff("NSE_EQ", "2026-12-07", cals)).toBe("15:10");
    expect(brokerCutoff("NSE_FUT", "2026-12-07", cals)).toBe("15:20");
    expect(squareOffDeadline("NSE_FUT", "2026-12-07", cals)).toBe(FUT_SQUAREOFF_LATEST);
  });

  it("the SmartAPI 15:15–15:20 block applies to both NSE segments, exactly as inSmartApiEntryBlock", () => {
    expect(orderBlocks("NSE_EQ", "2026-12-07", cals)).toEqual([{ from: "15:15", until: "15:20", reason: "smartapi_entry_block" }]);
    expect(orderBlocks("NSE_FUT", "2026-12-07", cals)).toEqual([{ from: "15:15", until: "15:20", reason: "smartapi_entry_block" }]);
    for (const at of minutesOf("2026-12-07")) {
      expect(inOrderBlock("NSE_EQ", at, cals)).toBe(inSmartApiEntryBlock(at));
      expect(inOrderBlock("NSE_FUT", at, cals)).toBe(inSmartApiEntryBlock(at));
    }
    expect(inOrderBlock("NSE_FUT", new Date(ist("15:14", "2026-12-07").getTime() + 59_000), cals)).toBe(false);
    expect(inOrderBlock("NSE_FUT", new Date(ist("15:19", "2026-12-07").getTime() + 59_000), cals)).toBe(true);
  });

  it("DAY orders lapse at nfoCloseTime(date) on NSE_FUT (as paper does, any date) and 15:30 on NSE_EQ", () => {
    for (const d of ["2026-12-04", "2026-12-07", "2026-12-25", "2026-12-05"]) expect(dayOrderLapse("NSE_FUT", d, cals)).toBe(nfoCloseTime(d));
    expect(dayOrderLapse("NSE_EQ", "2026-12-07", cals)).toBe("15:30");
  });

  it("latestSquareOffTimeFor = latestSquareOffTime for NSE at every margin (and latestBeforeDeadline matches it)", () => {
    for (const m of [0, 1, 59, 60, 61, 90, 120, 600]) {
      expect(latestSquareOffTimeFor("NSE_EQ", "2026-12-07", m, cals)).toBe(latestSquareOffTime("EQ", m));
      expect(latestSquareOffTimeFor("NSE_FUT", "2026-12-07", m, cals)).toBe(latestSquareOffTime("FUT", m));
      expect(latestBeforeDeadline(ANGEL_EQ_MIS_SQUAREOFF, m)).toBe(latestSquareOffTime("EQ", m));
      expect(latestBeforeDeadline(FUT_SQUAREOFF_LATEST, m)).toBe(latestSquareOffTime("FUT", m));
    }
    expect(latestSquareOffTimeFor("NSE_EQ", "2026-12-07", undefined, cals)).toBe("15:08");
    expect(latestSquareOffTimeFor("NSE_FUT", "2026-12-07", undefined, cals)).toBe("15:13");
  });

  it("squareOffWindowFor delegates to squareOffWindow for NSE (clamp and expiry rules included)", () => {
    const cases: [Segment, { squareOffTime?: string; futSquareOffTime?: string }, boolean][] = [
      ["NSE_EQ", { squareOffTime: "15:00" }, false],
      ["NSE_EQ", { squareOffTime: "15:15" }, false],
      ["NSE_FUT", {}, false],
      ["NSE_FUT", { futSquareOffTime: "15:30" }, true],
      ["NSE_FUT", { futSquareOffTime: "15:05" }, true],
    ];
    for (const [seg, settings, expiryToday] of cases) {
      expect(squareOffWindowFor(seg, "2026-12-07", { settings, expiryToday }, cals)).toEqual(squareOffWindow(seg === "NSE_EQ" ? "EQ" : "FUT", settings, expiryToday));
    }
  });

  it("validateSegmentEod delegates to validateEodOrder for NSE", () => {
    const eq = [
      { lastEntryTime: "14:55", squareOffTime: "15:00" },
      { lastEntryTime: "15:00", squareOffTime: "15:00" },
      { squareOffTime: "09:00" },
      { squareOffTime: "15:09" },
      { squareOffTime: "15:08" },
    ];
    for (const s of eq) expect(validateSegmentEod({ segment: "NSE_EQ", ...s })).toBe(validateEodOrder(s));
    const fut = [{ futSquareOffTime: "15:10", futLastEntry: "15:12" }, { futSquareOffTime: "15:14" }, { futSquareOffTime: "15:13" }, { futSquareOffTime: "15:10", futLastEntry: "15:00" }];
    for (const s of fut) expect(validateSegmentEod({ segment: "NSE_FUT", ...s })).toBe(validateEodOrder(s));
    expect(validateSegmentEod({ segment: "NSE_EQ", squareOffTime: "15:09" }, 0)).toBe(validateEodOrder({ squareOffTime: "15:09" }, 0));
  });
});

describe("segmentTimes — MCX: Angel's cut-off and our times, per date", () => {
  it("Angel squares off 15 min before the close, 45 min before it on an option-devolvement day", () => {
    expect(ANGEL_MCX_SQUAREOFF_BEFORE_CLOSE_MIN).toBe(15);
    expect(ANGEL_MCX_DEVOLVEMENT_SQUAREOFF_BEFORE_CLOSE_MIN).toBe(45);
  });

  it("proposed defaults reproduce 09's 23:00 / 22:30 (winter) on a normal day (the trader decides)", () => {
    expect(DEFAULT_MCX_EOD_OFFSETS).toEqual({ entryStartAfterOpenMin: 15, lastEntryBeforeCutoffMin: 70, squareOffBeforeCutoffMin: 40 });
  });

  it("a winter day (Mon 7 Dec 2026): close 23:55, Angel 23:40, our square-off 23:00, last entry 22:30", () => {
    const t = mcxDayTimes("2026-12-07", DEFAULT_MCX_EOD_OFFSETS, undefined, cals)!;
    expect(t).toEqual({
      date: "2026-12-07",
      sessions: [{ open: "09:00", close: "23:55", kind: "regular" }],
      open: "09:00",
      close: "23:55",
      regime: "us_winter",
      closeVerified: true,
      devolvement: "no",
      brokerCutoff: "23:40",
      deadline: "23:40",
      latestSquareOff: "23:38",
      squareOffAt: "23:00",
      lastEntry: "22:30",
      entryStart: "09:15",
      entryWindow: { from: "09:15", to: "22:30" },
      dayOrderLapse: "23:55",
      covered: true,
    });
    expect(brokerCutoff("MCX_FUT", "2026-12-07", cals)).toBe("23:40");
    expect(squareOffDeadline("MCX_FUT", "2026-12-07", cals)).toBe("23:40");
    expect(latestSquareOffTimeFor("MCX_FUT", "2026-12-07", undefined, cals)).toBe("23:38");
    expect(dayOrderLapse("MCX_FUT", "2026-12-07", cals)).toBe("23:55");
    expect(squareOffWindowFor("MCX_FUT", "2026-12-07", { mcx: DEFAULT_MCX_EOD_OFFSETS }, cals)).toEqual({ at: "23:00", deadline: "23:40" });
  });

  it("a summer day (Tue 16 Mar 2027, inferred close): close 23:30, Angel 23:15, square-off 22:35, last entry 22:05", () => {
    const c: SegmentCalendars = { nse: cals.nse, mcx: new McxCalendar({ devolvementKnown: { from: "2026-12-03", until: "2027-03-31" } }) };
    const t = mcxDayTimes("2027-03-16", DEFAULT_MCX_EOD_OFFSETS, undefined, c)!;
    expect(t).toMatchObject({ close: "23:30", regime: "us_summer", closeVerified: false, devolvement: "no", brokerCutoff: "23:15", squareOffAt: "22:35", lastEntry: "22:05", latestSquareOff: "23:13", dayOrderLapse: "23:30" });
    expect(t.covered).toBe(false); // inferred close, unpublished 2027 holidays
    // A verified summer day (June 2026) with devolvement days known there:
    expect(mcxDayTimes("2026-06-15", DEFAULT_MCX_EOD_OFFSETS, undefined, known)).toMatchObject({ close: "23:30", closeVerified: true, brokerCutoff: "23:15", squareOffAt: "22:35", lastEntry: "22:05" });
  });

  it("both DST switch days move every derived time by 25 minutes", () => {
    const fri = mcxDayTimes("2026-10-30", undefined, undefined, known)!;
    const mon = mcxDayTimes("2026-11-02", undefined, undefined, known)!;
    expect([fri.close, fri.brokerCutoff, fri.squareOffAt, fri.lastEntry]).toEqual(["23:30", "23:15", "22:35", "22:05"]);
    expect([mon.close, mon.brokerCutoff, mon.squareOffAt, mon.lastEntry]).toEqual(["23:55", "23:40", "23:00", "22:30"]);
    const lastWinter = mcxDayTimes("2027-03-12", undefined, undefined, known)!;
    const firstSummer = mcxDayTimes("2027-03-15", undefined, undefined, known)!;
    expect([lastWinter.close, lastWinter.brokerCutoff, lastWinter.squareOffAt]).toEqual(["23:55", "23:40", "23:00"]);
    expect([firstSummer.close, firstSummer.brokerCutoff, firstSummer.squareOffAt]).toEqual(["23:30", "23:15", "22:35"]);
  });

  it("an option-devolvement day (Wed 16 Dec 2026): Angel's cut-off is close − 45 = 23:10; ours move with it", () => {
    const t = mcxDayTimes("2026-12-16", undefined, undefined, cals)!;
    expect(t).toMatchObject({ devolvement: "yes", close: "23:55", brokerCutoff: "23:10", deadline: "23:10", latestSquareOff: "23:08", squareOffAt: "22:30", lastEntry: "22:00", dayOrderLapse: "23:55" });
    expect(brokerCutoff("MCX_FUT", "2026-12-16", cals)).toBe("23:10");
  });

  it("Wed 30 Dec 2026 (only MCXBULLDEX index options expire; unverified whether Angel counts it) gets the early cut-off", () => {
    expect(mcxDayTimes("2026-12-30", undefined, undefined, cals)).toMatchObject({ devolvement: "yes", brokerCutoff: "23:10", squareOffAt: "22:30" });
  });

  it("an unknown devolvement status assumes the early cut-off (the safe side)", () => {
    expect(mcxDayTimes("2027-02-25", undefined, undefined, cals)).toMatchObject({ devolvement: "assumed", brokerCutoff: "23:10" }); // past the master's complete range
    expect(mcxDayTimes("2027-03-16", undefined, undefined, cals)).toMatchObject({ devolvement: "assumed", brokerCutoff: "22:45" });
    expect(mcxDayTimes("2026-06-15", undefined, undefined, cals)).toMatchObject({ devolvement: "assumed", brokerCutoff: "22:45" });
  });

  it("an NSE holiday that is an MCX evening-only day (Tue 24 Nov 2026): entries from 17:15, square-off at night", () => {
    const t = mcxDayTimes("2026-11-24", undefined, undefined, known)!;
    expect(t).toMatchObject({ open: "17:00", close: "23:55", brokerCutoff: "23:40", squareOffAt: "23:00", lastEntry: "22:30", entryStart: "17:15", entryWindow: { from: "17:15", to: "22:30" } });
    expect(t.sessions).toEqual([{ open: "17:00", close: "23:55", kind: "evening_only" }]);
    expect(segmentSessions("NSE_EQ", "2026-11-24", known)).toBeNull();
  });

  it("an MCX holiday on an NSE trading day (New Year 2026, evening closed): everything by 17:00", () => {
    const t = mcxDayTimes("2026-01-01", undefined, undefined, known)!;
    expect(t).toMatchObject({ open: "09:00", close: "17:00", brokerCutoff: "16:45", squareOffAt: "16:05", lastEntry: "15:35", dayOrderLapse: "17:00" });
    expect(isSegmentTradingDay("NSE_EQ", "2026-01-01", known)).toBe(true);
  });

  it("closed MCX days: no times (null), and DAY orders lapse at once", () => {
    expect(mcxDayTimes("2026-12-25", undefined, undefined, cals)).toBeNull();
    expect(squareOffWindowFor("MCX_FUT", "2026-12-25", { mcx: DEFAULT_MCX_EOD_OFFSETS }, cals)).toBeNull();
    expect(latestSquareOffTimeFor("MCX_FUT", "2026-12-25", undefined, cals)).toBeNull();
    expect(dayOrderLapse("MCX_FUT", "2026-12-25", cals)).toBe("00:00");
  });

  it("MCX has no order block (no auction); 08:45–09:00 is outside the session (cancel-only special session)", () => {
    expect(orderBlocks("MCX_FUT", "2026-12-07", cals)).toEqual([]);
    for (const at of minutesOf("2026-12-07")) expect(inOrderBlock("MCX_FUT", at, cals)).toBe(false);
    expect(inSegmentSession("MCX_FUT", ist("08:50", "2026-12-07"), cals)).toBe(false);
  });

  it("review F3 — a too-small square-off offset is clamped to latestSquareOff (never past it)", () => {
    for (const sq of [0, 1, 2]) {
      expect(squareOffWindowFor("MCX_FUT", "2026-12-07", { mcx: { ...DEFAULT_MCX_EOD_OFFSETS, squareOffBeforeCutoffMin: sq } }, cals)).toEqual({ at: "23:38", deadline: "23:40" });
    }
    expect(mcxDayTimes("2026-12-07", { ...DEFAULT_MCX_EOD_OFFSETS, squareOffBeforeCutoffMin: 0 }, 120, cals)!.squareOffAt).toBe("23:37");
    for (const d of ["2026-12-07", "2026-12-16", "2026-11-24", "2026-01-01"]) {
      for (const sq of [0, 1, 5, 40]) {
        const t = mcxDayTimes(d, { ...DEFAULT_MCX_EOD_OFFSETS, squareOffBeforeCutoffMin: sq }, undefined, cals)!;
        expect(t.squareOffAt <= t.latestSquareOff).toBe(true);
        expect(t.lastEntry <= t.squareOffAt).toBe(true);
      }
    }
  });

  it("review F3 — negative offsets fall back to the default; the entry start stays inside [open, close]", () => {
    const t = mcxDayTimes("2026-12-07", { entryStartAfterOpenMin: -5, lastEntryBeforeCutoffMin: -5, squareOffBeforeCutoffMin: -10 }, undefined, cals)!;
    expect([t.entryStart, t.lastEntry, t.squareOffAt]).toEqual(["09:15", "22:30", "23:00"]);
    const late = mcxDayTimes("2026-12-07", { ...DEFAULT_MCX_EOD_OFFSETS, entryStartAfterOpenMin: 2000 }, undefined, cals)!;
    expect(late.entryStart).toBe("23:55");
    expect(late.entryWindow).toBeNull();
  });

  it("review F5 — a non-finite margin uses the default (60 s)", () => {
    expect(latestBeforeDeadline("23:40", Number.NaN)).toBe("23:38");
    expect(mcxDayTimes("2026-12-07", undefined, Number.NaN, cals)!.latestSquareOff).toBe("23:38");
    expect(latestSquareOffTimeFor("MCX_FUT", "2026-12-07", Number.NaN, cals)).toBe("23:38");
    expect(validateSegmentEod({ segment: "MCX_FUT", squareOffBeforeCutoffMin: 31 }, Number.NaN)).toContain("squareOffBeforeCutoffMin");
  });

  it("a non-finite offset (a corrupt row) falls back to that field's default: resolution never throws on the square-off path", () => {
    const t = mcxDayTimes("2026-12-07", { entryStartAfterOpenMin: Number.NaN, lastEntryBeforeCutoffMin: Number.POSITIVE_INFINITY, squareOffBeforeCutoffMin: Number.NaN }, undefined, cals)!;
    expect([t.entryStart, t.lastEntry, t.squareOffAt]).toEqual(["09:15", "22:30", "23:00"]);
  });

  it("an entry window that resolves empty is null", () => {
    const t = mcxDayTimes("2026-01-01", { entryStartAfterOpenMin: 15, lastEntryBeforeCutoffMin: 300, squareOffBeforeCutoffMin: 290 }, undefined, known)!;
    expect(t.lastEntry).toBe("11:45");
    expect(t.entryWindow).toEqual({ from: "09:15", to: "11:45" });
    // Evening-only day: entries from 17:00 + 120 = 19:00, last entry 23:40 − 300 = 18:40 → no window.
    const e = mcxDayTimes("2026-11-24", { entryStartAfterOpenMin: 120, lastEntryBeforeCutoffMin: 300, squareOffBeforeCutoffMin: 290 }, undefined, known)!;
    expect([e.entryStart, e.lastEntry]).toEqual(["19:00", "18:40"]);
    expect(e.entryWindow).toBeNull();
  });

  it("validateSegmentEod(MCX_FUT): offsets are whole minutes, the square-off beats the margin, the last entry precedes it", () => {
    expect(validateSegmentEod({ segment: "MCX_FUT", ...DEFAULT_MCX_EOD_OFFSETS })).toBeNull();
    // Review F2 backstop: at least 30 + ceil((margin + 1) / 60) min, so an UNDETECTED devolvement day
    // (Angel 30 min earlier than we think) still sees our square-off before its cut-off.
    expect(validateSegmentEod({ segment: "MCX_FUT", squareOffBeforeCutoffMin: 32 })).toBeNull();
    expect(validateSegmentEod({ segment: "MCX_FUT", squareOffBeforeCutoffMin: 31 })).toContain("squareOffBeforeCutoffMin");
    expect(validateSegmentEod({ segment: "MCX_FUT", squareOffBeforeCutoffMin: 2 })).toContain("32");
    expect(validateSegmentEod({ segment: "MCX_FUT", squareOffBeforeCutoffMin: 31 }, 0)).toBeNull();
    expect(validateSegmentEod({ segment: "MCX_FUT", squareOffBeforeCutoffMin: 30 }, 0)).toContain("squareOffBeforeCutoffMin");
    expect(validateSegmentEod({ segment: "MCX_FUT", squareOffBeforeCutoffMin: 40, lastEntryBeforeCutoffMin: 40 })).toContain("lastEntryBeforeCutoffMin");
    expect(validateSegmentEod({ segment: "MCX_FUT", squareOffBeforeCutoffMin: 2.5 })).toContain("whole");
    expect(validateSegmentEod({ segment: "MCX_FUT", squareOffBeforeCutoffMin: 301 })).toContain("300");
    expect(validateSegmentEod({ segment: "MCX_FUT", entryStartAfterOpenMin: -1 })).toContain("entryStartAfterOpenMin");
    expect(validateSegmentEod({ segment: "MCX_FUT", entryStartAfterOpenMin: 121 })).toContain("120");
  });

  it("review F2 backstop — at the minimum valid offset, a day wrongly taken as normal still squares off before Angel's devolvement cut-off", () => {
    // Every day believed normal ("no"); the real cut-off is close − 45 on each.
    const blind: SegmentCalendars = { nse: cals.nse, mcx: new McxCalendar({ devolvementDays: [], devolvementKnown: { from: "2026-01-01", until: "2027-12-31" } }) };
    for (const m of [0, 60, 90, 120]) {
      const sq = 30 + Math.ceil((m + 1) / 60);
      expect(validateSegmentEod({ segment: "MCX_FUT", squareOffBeforeCutoffMin: sq }, m)).toBeNull();
      for (const d of blind.mcx.tradingDaysInRange("2026-11-01", "2027-03-31")) {
        const t = mcxDayTimes(d, { ...DEFAULT_MCX_EOD_OFFSETS, squareOffBeforeCutoffMin: sq, lastEntryBeforeCutoffMin: sq + 30 }, m, blind)!;
        const realCutoff = minutesToHhmm(Number(t.close.slice(0, 2)) * 60 + Number(t.close.slice(3)) - 45);
        expect(t.squareOffAt <= latestBeforeDeadline(realCutoff, m)).toBe(true);
      }
    }
  });
});

describe("segmentTimes — the union view (process-wide timers)", () => {
  it("a full winter day (Mon 7 Dec 2026): all three segments → ONE interval 09:00–23:55; NSE alone → 09:15–15:45", () => {
    expect(unionSessions("2026-12-07", ALL, cals).map((u) => [u.open, u.close, u.segments])).toEqual([["09:00", "23:55", ["NSE_EQ", "NSE_FUT", "MCX_FUT"]]]);
    expect(unionSessions("2026-12-07", ["NSE_EQ", "NSE_FUT"], cals).map((u) => [u.open, u.close])).toEqual([["09:15", "15:45"]]);
    expect(firstOpen("2026-12-07", ALL, cals)).toBe("09:00");
    expect(lastClose("2026-12-07", ALL, cals)).toBe("23:55");
    expect(lastClose("2026-12-07", ["NSE_EQ"], cals)).toBe("15:30");
    expect(firstOpen("2026-12-25", ALL, cals)).toBeNull();
  });

  it("minute by minute 00:00–23:59: any-open ⇔ 09:00 ≤ t ≤ 23:55; who is open when", () => {
    for (const at of minutesOf("2026-12-07")) {
      const t = istHHMM(at);
      expect(anySegmentInSession(at, ALL, {}, cals)).toBe(t >= "09:00" && t <= "23:55");
      const who = segmentsInSession(at, ALL, cals);
      expect(who.includes("NSE_EQ")).toBe(t >= "09:15" && t <= "15:30");
      expect(who.includes("NSE_FUT")).toBe(t >= "09:15" && t <= "15:45");
      expect(who.includes("MCX_FUT")).toBe(t >= "09:00" && t <= "23:55");
    }
    expect(segmentsInSession(ist("15:40", "2026-12-07"), ALL, cals)).toEqual(["NSE_FUT", "MCX_FUT"]);
    expect(segmentsInSession(ist("20:00", "2026-12-07"), ALL, cals)).toEqual(["MCX_FUT"]);
    expect(anySegmentInSession(ist("20:00", "2026-12-07"), ["NSE_EQ", "NSE_FUT"], {}, cals)).toBe(false);
  });

  it("evening-only and morning-only MCX days", () => {
    expect(unionSessions("2026-11-24", ALL, cals).map((u) => [u.open, u.close, u.segments])).toEqual([["17:00", "23:55", ["MCX_FUT"]]]);
    expect(unionSessions("2026-01-01", ALL, cals).map((u) => [u.open, u.close])).toEqual([["09:00", "17:00"]]);
  });

  it("two disjoint intervals when MCX opens only in the evening on an NSE trading day", () => {
    const synth: SegmentCalendars = {
      nse: cals.nse,
      mcx: new McxCalendar({ extraHolidays: [{ date: "2026-12-30", name: "synthetic", morning: "closed", evening: "open", verified: false, source: "test" }] }),
    };
    expect(unionSessions("2026-12-30", ALL, synth).map((u) => [u.open, u.close, u.segments])).toEqual([
      ["09:15", "15:45", ["NSE_EQ", "NSE_FUT"]],
      ["17:00", "23:55", ["MCX_FUT"]],
    ]);
    const w = unionWindow(ist("16:00", "2026-12-30"), ALL, synth);
    expect(w.current).toBeNull();
    expect(w.next).toMatchObject({ date: "2026-12-30", open: "17:00", close: "23:55" });
  });

  it("unionWindow: the interval now (with its instants) and the next one, across days and holidays", () => {
    const before = unionWindow(ist("08:00", "2026-12-07"), ALL, cals);
    expect(before.current).toBeNull();
    expect(before.next).toMatchObject({ date: "2026-12-07", open: "09:00", close: "23:55" });
    expect(before.next!.openAt.toISOString()).toBe(ist("09:00", "2026-12-07").toISOString());
    expect(before.next!.endsAt.toISOString()).toBe(ist("23:56", "2026-12-07").toISOString()); // the close minute counts
    const mid = unionWindow(ist("12:00", "2026-12-07"), ALL, cals);
    expect(mid.current).toMatchObject({ date: "2026-12-07", open: "09:00", close: "23:55" });
    expect(mid.next).toMatchObject({ date: "2026-12-08", open: "09:00" });
    const after = unionWindow(ist("23:56", "2026-12-24"), ALL, cals);
    expect(after.current).toBeNull();
    expect(after.next).toMatchObject({ date: "2026-12-28", open: "09:00" }); // Christmas + the weekend
    const nseOnly = unionWindow(ist("16:00", "2026-11-23"), ["NSE_EQ"], cals);
    expect(nseOnly.next).toMatchObject({ date: "2026-11-25", open: "09:15", close: "15:30" }); // 24 Nov is an NSE holiday
    expect(unionWindow(ist("12:00", "2026-12-07"), [], cals)).toEqual({ current: null, next: null });
  });

  it("lead / trail pads work across midnight (a 23:55 close + 10 min trail reaches 00:05)", () => {
    expect(anySegmentInSession(ist("08:50", "2026-12-07"), ["MCX_FUT"], { leadMin: 10 }, cals)).toBe(true);
    expect(anySegmentInSession(ist("08:49", "2026-12-07"), ["MCX_FUT"], { leadMin: 10 }, cals)).toBe(false);
    expect(anySegmentInSession(ist("00:05", "2026-12-08"), ["MCX_FUT"], { trailMin: 10 }, cals)).toBe(true);
    expect(anySegmentInSession(ist("00:06", "2026-12-08"), ["MCX_FUT"], { trailMin: 10 }, cals)).toBe(false);
    expect(anySegmentInSession(ist("00:05", "2026-12-08"), ["MCX_FUT"], {}, cals)).toBe(false);
    // The reconciler's NSE window today: 09:00–15:35 = the NSE union (09:15–15:30) with a 15 / 5 min pad.
    expect(anySegmentInSession(ist("09:00", "2026-12-04"), ["NSE_EQ"], { leadMin: 15, trailMin: 5 }, cals)).toBe(true);
    expect(anySegmentInSession(ist("15:35", "2026-12-04"), ["NSE_EQ"], { leadMin: 15, trailMin: 5 }, cals)).toBe(true);
    expect(anySegmentInSession(ist("15:36", "2026-12-04"), ["NSE_EQ"], { leadMin: 15, trailMin: 5 }, cals)).toBe(false);
  });
});

describe("segmentTimes — the trading date of an exit (a loss booked after midnight belongs to the exit's day)", () => {
  it("MCX: inside or after the session → that date; after midnight, before the next open → the previous MCX day", () => {
    expect(tradingDateOf(ist("23:41", "2026-12-07"), "MCX_FUT", cals)).toBe("2026-12-07");
    expect(tradingDateOf(ist("23:58", "2026-12-07"), "MCX_FUT", cals)).toBe("2026-12-07");
    expect(tradingDateOf(ist("00:20", "2026-12-08"), "MCX_FUT", cals)).toBe("2026-12-07");
    expect(tradingDateOf(ist("08:59", "2026-12-08"), "MCX_FUT", cals)).toBe("2026-12-07");
    expect(tradingDateOf(ist("09:00", "2026-12-08"), "MCX_FUT", cals)).toBe("2026-12-08");
    expect(tradingDateOf(ist("00:30", "2026-12-07"), "MCX_FUT", cals)).toBe("2026-12-04"); // Mon → Fri
    expect(tradingDateOf(ist("10:00", "2026-12-05"), "MCX_FUT", cals)).toBe("2026-12-04"); // Sat → Fri
    expect(tradingDateOf(ist("01:00", "2026-12-25"), "MCX_FUT", cals)).toBe("2026-12-24"); // closed day
    expect(tradingDateOf(ist("12:00", "2026-11-24"), "MCX_FUT", cals)).toBe("2026-11-23"); // evening-only day, before 17:00
    expect(tradingDateOf(ist("17:00", "2026-11-24"), "MCX_FUT", cals)).toBe("2026-11-24");
  });

  it("NSE: the day starts at the 09:00 pre-open", () => {
    expect(tradingDateOf(ist("09:00", "2026-12-07"), "NSE_EQ", cals)).toBe("2026-12-07");
    expect(tradingDateOf(ist("08:59", "2026-12-07"), "NSE_EQ", cals)).toBe("2026-12-04");
    expect(tradingDateOf(ist("16:00", "2026-12-07"), "NSE_FUT", cals)).toBe("2026-12-07");
    expect(tradingDateOf(ist("10:00", "2026-11-24"), "NSE_EQ", cals)).toBe("2026-11-23"); // NSE holiday
  });
});

describe("segmentTimes — no session of any segment crosses midnight", () => {
  it("every segment, every date Jan 2026 – Jan 2028", () => {
    for (let ms = Date.UTC(2026, 0, 1); ms <= Date.UTC(2028, 0, 31); ms += 86_400_000) {
      const d = new Date(ms).toISOString().slice(0, 10);
      for (const seg of ALL) {
        const s = segmentSessions(seg, d, cals);
        expect(() => assertSessionsWithinDay(d, s)).not.toThrow();
        for (const u of unionSessions(d, [seg], cals)) expect(u.endsAt.getTime()).toBeLessThanOrEqual(ist("00:00", d).getTime() + 86_400_000);
      }
    }
  });
});
