// MCX M8 — the pure MCX helpers (web/app/lib/mcx.ts) and the ₹ hints / lockout labels with MCX
// (web/app/lib/futures.ts): every ₹ figure is points × lot × ₹ per point, never × 1 for a commodity.

import { describe, it, expect } from "vitest";
import {
  effectiveMcxWindow,
  friendlyMcxError,
  isMcxKey,
  MCX_FIELDS,
  mcxDayNotes,
  mcxKeyOf,
  mcxOffReasons,
  mcxStatusLine,
  mcxWindowError,
  normaliseMcxTicker,
  parseMcxField,
  parseMcxTicker,
  rollText,
  symbolDisplay,
} from "@/lib/mcx";
import { futuresHints, lockoutLabel } from "@/lib/futures";
import type { CoreMcxStatus } from "@/server/core-data";
import { WINTER_DAY } from "./mcx-fixtures";


const DEFAULTS = { entryStart: "09:15", lastEntry: "22:30" };

describe("the MCX symbol key", () => {
  it("MCX:<ticker> is MCX and reads as 'CRUDEOIL1! · MCX'; other keys unchanged", () => {
    expect(isMcxKey("MCX:CRUDEOIL1!")).toBe(true);
    expect(isMcxKey("NIFTY1!")).toBe(false);
    expect(symbolDisplay("MCX:CRUDEOIL1!")).toEqual({ name: "CRUDEOIL1!", exchange: "MCX", label: "CRUDEOIL1! · MCX" });
    expect(symbolDisplay("RELIANCE")).toEqual({ name: "RELIANCE", exchange: null, label: "RELIANCE" });
  });

  it("the typed ticker (any case, with or without MCX:) → the stored key", () => {
    expect(normaliseMcxTicker(" mcx:crudeoil1! ")).toBe("CRUDEOIL1!");
    expect(mcxKeyOf("goldm1!")).toBe("MCX:GOLDM1!");
    expect(mcxKeyOf("MCX:GOLDMF2027")).toBe("MCX:GOLDMF2027");
  });

  it("parses 1! / 2! / one contract; refuses anything else", () => {
    expect(parseMcxTicker("CRUDEOIL1!")).toEqual({ form: "continuous", root: "CRUDEOIL", nth: 1 });
    expect(parseMcxTicker("MCX:SILVERM2!")).toEqual({ form: "continuous", root: "SILVERM", nth: 2 });
    expect(parseMcxTicker("GOLDMF2027")).toEqual({ form: "contract", root: "GOLDM", year: 2027, month: 1 });
    for (const bad of ["CRUDEOIL3!", "CRUDEOIL", "NSE:CRUDEOIL1!", "1!", "GOLDMA2027"]) expect(parseMcxTicker(bad)).toBeNull();
  });
});

describe("the entry window the engine applies (src/engine/mcx.ts)", () => {
  it("defaults on a winter day: 09:15–22:30", () => {
    expect(effectiveMcxWindow(WINTER_DAY, {}, DEFAULTS)).toMatchObject({ entryStart: "09:15", lastEntry: "22:30", noEntries: false, startCapped: false, lastCapped: false });
  });

  it("a later trader start and an earlier last entry narrow it; a later last entry is capped by the day", () => {
    expect(effectiveMcxWindow(WINTER_DAY, { entryStart: "10:00", lastEntry: "21:00" }, DEFAULTS)).toMatchObject({ entryStart: "10:00", lastEntry: "21:00" });
    expect(effectiveMcxWindow(WINTER_DAY, { lastEntry: "23:00" }, DEFAULTS)).toMatchObject({ lastEntry: "22:30", lastCapped: true });
  });

  it("an option-expiry day (Angel 30 min earlier) and an evening-only day move the window", () => {
    expect(effectiveMcxWindow({ ...WINTER_DAY, dayLastEntry: "22:00", hardLastEntry: "22:37" }, {}, DEFAULTS)).toMatchObject({ lastEntry: "22:00", lastCapped: true });
    expect(effectiveMcxWindow({ ...WINTER_DAY, dayEntryStart: "17:15" }, {}, DEFAULTS)).toMatchObject({ entryStart: "17:15", startCapped: true });
  });

  it("an empty window says so", () => {
    expect(effectiveMcxWindow({ ...WINTER_DAY, dayLastEntry: "15:05", hardLastEntry: "15:52" }, { entryStart: "16:00" }, DEFAULTS).noEntries).toBe(true);
  });

  it("the day notes: evening-only, option expiry assumed, not confirmed", () => {
    const notes = mcxDayNotes({ ...WINTER_DAY, dayKind: "evening_only", open: "17:00", devolvement: "assumed", closeVerified: false, covered: false });
    expect(notes.join(" ")).toMatch(/Evening session only: MCX opens at 17:00/);
    expect(notes.join(" ")).toMatch(/assumes Angel's earlier square-off/);
    expect(notes.join(" ")).toMatch(/not yet confirmed by MCX/);
    expect(notes.join(" ")).toMatch(/no new MCX trades that day/);
  });
});

describe("Home's MCX line", () => {
  const status = (o: Partial<CoreMcxStatus>): CoreMcxStatus => ({ enabled: true, date: "2026-12-09", today: WINTER_DAY, inSession: true, phase: "open", ...o });

  it("open: 'MCX open until 23:55' · 'Square-off 23:00; last entry 22:30.'", () => {
    expect(mcxStatusLine(status({}))).toEqual({ headline: "MCX open until 23:55", detail: "Square-off 23:00; last entry 22:30.", tone: "ok" });
  });

  it("switched off: says so and where to turn it on", () => {
    expect(mcxStatusLine(status({ enabled: false })).detail).toMatch(/switched off \(Settings → MCX\)/);
  });

  it("each phase in words", () => {
    expect(mcxStatusLine(status({ phase: "before_open", inSession: false })).headline).toBe("MCX opens at 09:00");
    expect(mcxStatusLine(status({ phase: "no_new_entries" })).detail).toMatch(/No new MCX trades now; open ones are squared off at 23:00/);
    expect(mcxStatusLine(status({ phase: "squared_off" })).detail).toMatch(/Past our square-off \(23:00\)/);
    expect(mcxStatusLine(status({ phase: "closed", inSession: false })).headline).toBe("MCX closed for today");
    expect(mcxStatusLine(status({ phase: "closed_today", today: null, inSession: false })).headline).toBe("MCX closed today");
  });
});

describe("the MCX settings fields (the core's bounds)", () => {
  const field = (k: string) => MCX_FIELDS.find((f) => f.key === k)!;

  it("times from 09:00 to 23:07; empty = the default", () => {
    expect(parseMcxField(field("mcxEntryStart"), "")).toEqual({ value: null });
    expect(parseMcxField(field("mcxEntryStart"), "09:30")).toEqual({ value: "09:30" });
    expect(parseMcxField(field("mcxEntryStart"), "08:59")).toEqual({ error: "Must be from 09:00 to 23:07." });
    expect(parseMcxField(field("mcxLastEntry"), "23:08")).toEqual({ error: "Must be from 09:00 to 23:07." });
    expect(parseMcxField(field("mcxLastEntry"), "9:30")).toEqual({ error: "Use HH:MM (24-hour)." });
  });

  it("numbers: buffers ≤ 0.5%, the stop gap under 2%, the budget above ₹0", () => {
    expect(parseMcxField(field("mcxEntryLimitBufferPct"), "0.5")).toEqual({ value: 0.5 });
    expect("error" in parseMcxField(field("mcxEntryLimitBufferPct"), "0.6")).toBe(true);
    expect("error" in parseMcxField(field("mcxStopLimitGapPct"), "2")).toBe(true);
    expect(parseMcxField(field("mcxStopLimitGapPct"), "1.9")).toEqual({ value: 1.9 });
    expect("error" in parseMcxField(field("mcxMarginBudget"), "0")).toBe(true);
    expect(parseMcxField(field("mcxMarginBudget"), "50000")).toEqual({ value: 50_000 });
  });

  it("the last entry must be after the first (empty = the defaults 09:15 / 22:30)", () => {
    expect(mcxWindowError(null, null)).toBeNull();
    expect(mcxWindowError("22:45", null)).toMatch(/22:30.*after.*22:45/);
    expect(mcxWindowError("10:00", "10:00")).not.toBeNull();
  });

  it("what keeps MCX off", () => {
    expect(mcxOffReasons({}, { maxDailyLoss: 5000 })).toEqual([
      "The MCX switch is off.",
      "MCX margin budget (₹) is not set.",
      "Leverage cap (Futures page) is not set.",
      "Max ₹ risk per trade (Futures page) is not set.",
    ]);
    expect(mcxOffReasons({ mcxEnabled: true, mcxMarginBudget: 50_000, futLeverageCap: 3, maxRiskPerTrade: 5000 }, { maxDailyLoss: 5000 })).toEqual([]);
  });

  it("the core's errors in words", () => {
    expect(friendlyMcxError("mcxLastEntry (21:00) must be after mcxEntryStart (21:00)")).toBe("The last MCX entry must be after the first MCX entry.");
    expect(friendlyMcxError("mcxMarginBudget must be a number > 0 and ≤ 100000000")).toBe("MCX margin budget: must be a number > 0 and ≤ 100000000");
  });

  it("roll text by settlement", () => {
    expect(rollText({ settlement: "cash", tenderTradingDays: 0 }, 1)).toBe("New trades move to the next month 1 trading day before this month's contract expires.");
    expect(rollText({ settlement: "delivery", tenderTradingDays: 3 }, 2)).toMatch(/2 trading days before Angel blocks .* 5 trading days before its 3-day delivery period/);
  });
});

describe("₹ hints with the point value (web/app/lib/futures.ts)", () => {
  const base = { lots: 1, exitMode: "points" as const, slPct: 1, targetPct: 2, slPoints: 30, targetPoints: 0, marginPerLot: null, fallbackPct: 15 };

  it("CRUDEOIL (100 bbl, ₹1 per point per bbl): ₹100 per point per lot; the 30-point stop = ₹3,000", () => {
    const h = futuresHints({ ...base, lotSize: 100, pointValue: 1, price: 6_000 })!;
    expect(h).toMatchObject({ rupeesPerPointPerLot: 100, notionalPerLot: 600_000, stopPerLot: 3_000, stop: 3_000 });
  });

  it("GOLDM (100 g, ₹0.1 per point per g): ₹10 per point per lot; 30 points = ₹300; 2 lots = ₹600; notional ₹13 L per lot", () => {
    const h = futuresHints({ ...base, lots: 2, lotSize: 100, pointValue: 0.1, price: 130_000 })!;
    expect(h).toMatchObject({ rupeesPerPointPerLot: 10, notionalPerLot: 1_300_000, stopPerLot: 300, stop: 600, units: 200 });
    // The paper margin estimate is a % of the RIGHT notional (not 10× it).
    expect(h.marginPerLot).toBe(195_000);
  });

  it("NFO is unchanged (no point value = 1)", () => {
    const h = futuresHints({ ...base, lotSize: 65, price: 25_700 })!;
    expect(h).toMatchObject({ rupeesPerPointPerLot: 65, notionalPerLot: 1_670_500, stopPerLot: 1_950 });
  });

  it("an unknown point value gives no ₹ figure at all", () => {
    expect(futuresHints({ ...base, lotSize: 100, pointValue: Number.NaN, price: 6_000 })).toBeNull();
    expect(futuresHints({ ...base, lotSize: 100, pointValue: 0, price: 6_000 })).toBeNull();
  });
});

describe("lockout labels with MCX", () => {
  it("FUT:MCX:CRUDEOIL → 'CRUDEOIL (MCX)', until midnight; MCX:<ticker> keys too; NFO unchanged", () => {
    expect(lockoutLabel("FUT:MCX:CRUDEOIL")).toEqual({ name: "CRUDEOIL (MCX)", isFutures: true, isMcx: true, detail: "Every MCX CRUDEOIL symbol is locked until midnight." });
    expect(lockoutLabel("MCX:CRUDEOIL1!")).toMatchObject({ name: "CRUDEOIL1! · MCX", isMcx: true, detail: "Locked until midnight." });
    expect(lockoutLabel("FUT:NIFTY")).toMatchObject({ name: "NIFTY futures", isMcx: false });
  });
});
