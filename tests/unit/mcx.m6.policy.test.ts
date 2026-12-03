// MCX M6 — the MCX order policy, its settings, and the MCX segment profile's order rules.
// Written BEFORE the code. 09-mcx.md §6 / §12 item 6: "As for NFO" — a marketable LIMIT entry (buffer
// inside Angel's MPP: gold 0.5%, crude 1%), an SL-L stop (~0.5% gap; MCX's cap UNVERIFIED), a resting
// LIMIT target, DAY, INTRADAY. The change lives ONLY in src/execution/orderPolicy.ts.

import { describe, it, expect } from "bun:test";
import {
  CURRENT_ORDER_POLICY,
  DEFAULT_FUTURES_ORDER_SETTINGS,
  DEFAULT_MCX_ORDER_SETTINGS,
  MARKET_SLM_LIMIT_POLICY,
  MCX_LIMIT_BUFFER_MAX_PCT,
  MCX_STOP_LIMIT_GAP_MAX_PCT,
  buildOrderPolicy,
  equityLimitSllPolicy,
  futuresOrderPolicy,
  kindAwarePolicy,
  mcxOrderPolicy,
  validateMcxOrderSettings,
} from "../../src/execution/orderPolicy.ts";
import { MCX_SL_LIMIT_GAP_MAX_PCT } from "../../src/broker/orderSpec.ts";
import { PAPER_SQUARE_OFF_SEGMENTS, SQUARE_OFF_SEGMENTS, segmentProfile } from "../../src/market/segmentProfile.ts";
import { dayOrderLapse as segDayOrderLapse } from "../../src/util/segmentTimes.ts";

const mcxReq = { symbol: "MCX:CRUDEOIL1!", qty: 100, product: "MIS" as const, kind: "FUT" as const, exchange: "MCX" as const, mode: "paper" as const, tickSize: 1 };
const nfoReq = { symbol: "NIFTY1!", qty: 65, product: "MIS" as const, kind: "FUT" as const, tickSize: 0.1 };

describe("the MCX order settings", () => {
  it("defaults: entry / exit buffer 0.2%, SL-L gap 0.5% (09 §12 item 6); THE TRADER DECIDES", () => {
    expect(DEFAULT_MCX_ORDER_SETTINGS).toEqual({ entryLimitBufferPct: 0.2, exitLimitBufferPct: 0.2, stopLimitGapPct: 0.5 });
    expect(validateMcxOrderSettings(DEFAULT_MCX_ORDER_SETTINGS)).toBeNull();
  });

  it("bounds: buffers > 0 and ≤ 0.5% (Angel's gold MPP, the tighter reading); the SL-L gap > 0 and < the 2% cap", () => {
    expect(MCX_LIMIT_BUFFER_MAX_PCT).toBe(0.5);
    expect(MCX_STOP_LIMIT_GAP_MAX_PCT).toBe(MCX_SL_LIMIT_GAP_MAX_PCT);
    const v = (over: Partial<typeof DEFAULT_MCX_ORDER_SETTINGS>) => validateMcxOrderSettings({ ...DEFAULT_MCX_ORDER_SETTINGS, ...over });
    expect(v({ entryLimitBufferPct: 0.5 })).toBeNull();
    expect(v({ entryLimitBufferPct: 0.51 })).toMatch(/entryLimitBufferPct/);
    expect(v({ exitLimitBufferPct: 0 })).toMatch(/exitLimitBufferPct/);
    expect(v({ exitLimitBufferPct: Number.NaN })).toMatch(/exitLimitBufferPct/);
    expect(v({ stopLimitGapPct: 1.99 })).toBeNull();
    expect(v({ stopLimitGapPct: 2 })).toMatch(/stopLimitGapPct/);
  });

  it("a static invalid object throws at construction; an invalid getter refuses an ENTRY but never an exit (defaults)", () => {
    expect(() => mcxOrderPolicy({ ...DEFAULT_MCX_ORDER_SETTINGS, entryLimitBufferPct: 2 })).toThrow(/entryLimitBufferPct/);
    const p = mcxOrderPolicy(() => ({ ...DEFAULT_MCX_ORDER_SETTINGS, entryLimitBufferPct: 2 }));
    expect(() => p.entry({ ...mcxReq, positionSide: "LONG", quote: () => 6000 })).toThrow(/entry refused/);
    expect(p.stop({ ...mcxReq, positionSide: "LONG", level: 5940 })).toMatchObject({ kind: "STOPLOSS_LIMIT", triggerPrice: 5940, limitPrice: 5940 * 0.995 });
    expect(p.flatten({ ...mcxReq, positionSide: "LONG", quote: () => 6000 })).toMatchObject({ kind: "LIMIT", limitPrice: 6000 * 0.998 });
  });
});

describe("the MCX policy: LIMIT / SL-L / LIMIT / LIMIT, side-mirrored, never MARKET", () => {
  const p = mcxOrderPolicy();

  it("LONG: entry LIMIT BUY at quote × 1.002 (↓); stop SL-L SELL trigger ↑, limit trig × 0.995 ↓; target LIMIT SELL ↓; flatten LIMIT SELL quote × 0.998 ↑", () => {
    const r = { ...mcxReq, positionSide: "LONG" as const };
    expect(p.entry({ ...r, quote: () => 6000 })).toEqual({ purpose: "entry", positionSide: "LONG", symbol: "MCX:CRUDEOIL1!", qty: 100, product: "MIS", side: "BUY", kind: "LIMIT", limitPrice: 6000 * 1.002, limitRounding: "down", mode: "paper" });
    expect(p.stop({ ...r, level: 5940 })).toEqual({ purpose: "stop", positionSide: "LONG", symbol: "MCX:CRUDEOIL1!", qty: 100, product: "MIS", side: "SELL", kind: "STOPLOSS_LIMIT", triggerPrice: 5940, triggerRounding: "up", limitPrice: 5940 * 0.995, limitRounding: "down", mode: "paper" });
    expect(p.target({ ...r, level: 6120 })).toMatchObject({ side: "SELL", kind: "LIMIT", limitPrice: 6120, limitRounding: "down" });
    expect(p.flatten({ ...r, quote: () => 6000 })).toMatchObject({ purpose: "flatten", side: "SELL", kind: "LIMIT", limitPrice: 6000 * 0.998, limitRounding: "up" });
  });

  it("SHORT: entry LIMIT SELL below the quote (↑); stop SL-L BUY above (trigger ↓, limit ↑); target LIMIT BUY ↑", () => {
    const r = { ...mcxReq, positionSide: "SHORT" as const };
    expect(p.entry({ ...r, quote: () => 6000 })).toMatchObject({ side: "SELL", kind: "LIMIT", limitPrice: 6000 * 0.998, limitRounding: "up" });
    expect(p.stop({ ...r, level: 6060 })).toMatchObject({ side: "BUY", kind: "STOPLOSS_LIMIT", triggerPrice: 6060, triggerRounding: "down", limitPrice: 6060 * 1.005, limitRounding: "up" });
    expect(p.target({ ...r, level: 5880 })).toMatchObject({ side: "BUY", kind: "LIMIT", limitPrice: 5880, limitRounding: "up" });
  });

  it("a cold feed refuses the entry (no quote, no LIMIT); the rollover legs are refused (carry-forward MCX is out of scope)", () => {
    expect(() => p.entry({ ...mcxReq, positionSide: "LONG", quote: () => { throw new Error("cold"); } })).toThrow(/cold/);
    const k = buildOrderPolicy();
    expect(() => k.rollExit!({ ...mcxReq, positionSide: "LONG", quote: () => 6000 })).toThrow(/MCX/);
    expect(() => k.rollEntry!({ ...mcxReq, positionSide: "LONG", quote: () => 6000 })).toThrow(/MCX/);
  });
});

describe("routing: kindAwarePolicy / buildOrderPolicy", () => {
  it("buildOrderPolicy routes MCX to the MCX policy, with the stored MCX settings re-read per order", () => {
    let entry = 0.3;
    const p = buildOrderPolicy({ mcxSettings: () => ({ ...DEFAULT_MCX_ORDER_SETTINGS, entryLimitBufferPct: entry }) });
    expect(p.entry({ ...mcxReq, positionSide: "LONG", quote: () => 6000 }).limitPrice).toBeCloseTo(6018, 9);
    entry = 0.1;
    expect(p.entry({ ...mcxReq, positionSide: "LONG", quote: () => 6000 }).limitPrice).toBeCloseTo(6006, 9);
  });

  it("CURRENT_ORDER_POLICY builds MCX with the defaults — and NEVER the NFO settings (separate bounds)", () => {
    const nfoOnly = buildOrderPolicy({ futuresSettings: () => ({ ...DEFAULT_FUTURES_ORDER_SETTINGS, entryLimitBufferPct: 1 }) });
    const e = nfoOnly.entry({ ...mcxReq, positionSide: "LONG", quote: () => 6000 });
    expect(e.limitPrice).toBeCloseTo(6000 * 1.002, 9); // the MCX default, not NFO's 1%
    expect(CURRENT_ORDER_POLICY.entry({ ...mcxReq, positionSide: "LONG", quote: () => 6000 })).toEqual(mcxOrderPolicy().entry({ ...mcxReq, positionSide: "LONG", quote: () => 6000 }));
  });

  it("a two-policy kindAwarePolicy (no MCX policy given) still refuses MCX — never the NFO or equity policy", () => {
    const two = kindAwarePolicy(MARKET_SLM_LIMIT_POLICY, futuresOrderPolicy());
    expect(() => two.entry({ ...mcxReq, positionSide: "LONG", quote: () => 6000 })).toThrow(/MCX/);
    expect(() => two.stop({ ...mcxReq, positionSide: "LONG", level: 5940 })).toThrow(/MCX/);
  });

  it("NSE / NFO specs are byte-identical with the MCX policy wired (I8)", () => {
    const withMcx = buildOrderPolicy();
    for (const side of ["LONG", "SHORT"] as const) {
      const r = { ...nfoReq, positionSide: side };
      expect(withMcx.entry({ ...r, quote: () => 25_700 })).toEqual(futuresOrderPolicy().entry({ ...r, quote: () => 25_700 }));
      expect(withMcx.stop({ ...r, level: 25_400 })).toEqual(futuresOrderPolicy().stop({ ...r, level: 25_400 }));
      expect(withMcx.target({ ...r, level: 26_200 })).toEqual(futuresOrderPolicy().target({ ...r, level: 26_200 }));
      expect(withMcx.flatten({ ...r, quote: () => 25_700 })).toEqual(futuresOrderPolicy().flatten({ ...r, quote: () => 25_700 }));
      expect(withMcx.rollExit!({ ...r, quote: () => 25_700 })).toEqual(futuresOrderPolicy().rollExit!({ ...r, quote: () => 25_700 }));
      const eq = { symbol: "RELIANCE", qty: 10, product: "MIS" as const, positionSide: side, tickSize: 0.05 };
      expect(withMcx.entry({ ...eq, quote: () => 2500 })).toEqual(equityLimitSllPolicy().entry({ ...eq, quote: () => 2500 }));
    }
  });
});

describe("the MCX_FUT segment profile's order rules (M6 hooks wired)", () => {
  const mcx = segmentProfile("MCX_FUT");

  it("the SL-L gap cap is MCX_SL_LIMIT_GAP_MAX_PCT (2%, UNVERIFIED — canary C5): the order manager's reprice clamp uses it", () => {
    expect(mcx.slLimitGapMaxPct).toBe(MCX_SL_LIMIT_GAP_MAX_PCT);
  });

  it("the EOD sweep: PAPER sweeps MCX_FUT too (M6); the LIVE sweep stays NSE-only until M7", () => {
    expect([...PAPER_SQUARE_OFF_SEGMENTS]).toEqual(["NSE_EQ", "NSE_FUT", "MCX_FUT"]);
    expect([...SQUARE_OFF_SEGMENTS]).toEqual(["NSE_EQ", "NSE_FUT"]);
  });

  it("DAY orders lapse at that date's MCX close (23:55 winter, 23:30 summer); \"00:00\" on a closed day", () => {
    expect(mcx.dayOrderLapse("2026-12-07")).toBe("23:55");
    expect(mcx.dayOrderLapse("2026-12-25")).toBe("00:00");
    for (const d of ["2026-12-04", "2026-12-07", "2027-04-05", "2026-12-25", "2026-11-10"]) expect(mcx.dayOrderLapse(d)).toBe(segDayOrderLapse("MCX_FUT", d));
  });
});
