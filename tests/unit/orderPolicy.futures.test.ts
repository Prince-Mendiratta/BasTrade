// Wave 2 F3 — the kind-aware order policy (07 §3.3 "Order policy"; 06 §2.3).
// Written BEFORE the implementation (TDD).
//
// Facts it encodes (docs/research/2026-11-28-algo/06-futures.md):
//   • NSE rejects algo MARKET orders in F&O too → a FUT entry / flatten is a marketable LIMIT at the
//     LTP ± a buffer, inside the ±2% index-futures LPP band.
//   • SL-M on futures is UNVERIFIED for algos → a FUT stop is SL-L, its limit gap ≤ 2% of the trigger
//     (exchange error 16448 above it).
//   • roll_exit / roll_entry: the F8 rollover legs — specs only here.
// Equity is untouched: a request without `kind` (or kind "EQ") yields exactly the v1 spec.

import { describe, it, expect } from "bun:test";
import {
  CURRENT_ORDER_POLICY,
  DEFAULT_FUTURES_ORDER_SETTINGS,
  MARKET_SLM_LIMIT_POLICY,
  buildOrderPolicy,
  equityLimitSllPolicy,
  futuresOrderPolicy,
  kindAwarePolicy,
  validateFuturesOrderSettings,
} from "../../src/execution/orderPolicy.ts";

const fut = { symbol: "NIFTY1!", qty: 65, product: "MIS" as const, kind: "FUT" as const, mode: "paper" as const };
const eq = { symbol: "RELIANCE", qty: 10, product: "MIS" as const };

describe("F3 policy — equity specs pass through the kind-aware policy unchanged", () => {
  // Since the Dec 2026 equity order-type swap CURRENT_ORDER_POLICY's equity half is the ONE switch
  // (limit_sll default | market_slm legacy). Kind routing must still hand an equity request (no kind,
  // or kind EQ) to that equity policy untouched: each variant's specs come out byte-identical.
  const p = buildOrderPolicy();
  const v1 = MARKET_SLM_LIMIT_POLICY;
  const sll = equityLimitSllPolicy();
  for (const positionSide of ["LONG", "SHORT"] as const) {
    it(`${positionSide}: market_slm → exactly the v1 policy; limit_sll → exactly the equity LIMIT/SL-L policy (no kind, and kind EQ)`, () => {
      for (const extra of [{}, { kind: "EQ" as const }]) {
        const legacy = { ...extra, orderPolicy: "market_slm" as const };
        expect(p.entry({ ...eq, ...legacy, positionSide, mode: "live", quote: () => 2500 })).toEqual(
          v1.entry({ ...eq, positionSide, mode: "live" }),
        );
        expect(p.stop({ ...eq, ...legacy, positionSide, level: 2475.123 })).toEqual(v1.stop({ ...eq, positionSide, level: 2475.123 }));
        expect(p.target({ ...eq, ...legacy, positionSide, level: 2550.5 })).toEqual(v1.target({ ...eq, positionSide, level: 2550.5 }));
        expect(p.flatten({ ...eq, ...legacy, positionSide, refPrice: 2500 })).toEqual(v1.flatten({ ...eq, positionSide }));
        expect(p.entry({ ...eq, ...extra, positionSide, mode: "live", quote: () => 2500 })).toEqual(
          sll.entry({ ...eq, positionSide, mode: "live", quote: () => 2500 }),
        );
        expect(p.stop({ ...eq, ...extra, positionSide, level: 2475.123 })).toEqual(sll.stop({ ...eq, positionSide, level: 2475.123 }));
        expect(p.target({ ...eq, ...extra, positionSide, level: 2550.5 })).toEqual(sll.target({ ...eq, positionSide, level: 2550.5 }));
        expect(p.flatten({ ...eq, ...extra, positionSide, quote: () => 2400 })).toEqual(sll.flatten({ ...eq, positionSide, quote: () => 2400 }));
      }
    });
  }
  it("a legacy (market_slm) equity entry still never reads the quote", () => {
    let called = 0;
    p.entry({ ...eq, positionSide: "LONG", orderPolicy: "market_slm", quote: () => (called++, 2500) });
    expect(called).toBe(0);
  });
});

describe("F3 policy — FUT entry is a marketable LIMIT inside LPP (never MARKET)", () => {
  const p = CURRENT_ORDER_POLICY;
  it("LONG: BUY LIMIT at LTP × (1 + buffer), rounded DOWN (never above the buffer)", () => {
    const s = p.entry({ ...fut, positionSide: "LONG", quote: () => 25_700 });
    expect(s).toEqual({
      purpose: "entry",
      positionSide: "LONG",
      symbol: "NIFTY1!",
      qty: 65,
      product: "MIS",
      side: "BUY",
      kind: "LIMIT",
      limitPrice: 25_700 * (1 + DEFAULT_FUTURES_ORDER_SETTINGS.entryLimitBufferPct / 100),
      limitRounding: "down",
      mode: "paper",
    });
  });
  it("SHORT: SELL LIMIT at LTP × (1 − buffer), rounded UP", () => {
    const s = p.entry({ ...fut, positionSide: "SHORT", quote: () => 25_700 });
    expect(s.side).toBe("SELL");
    expect(s.kind).toBe("LIMIT");
    expect(s.limitPrice).toBeCloseTo(25_700 * (1 - DEFAULT_FUTURES_ORDER_SETTINGS.entryLimitBufferPct / 100), 9);
    expect(s.limitRounding).toBe("up");
  });
  it("fails closed with no quote, a throwing quote, or a non-positive quote (no price, no entry)", () => {
    expect(() => p.entry({ ...fut, positionSide: "LONG" })).toThrow(/quote/);
    expect(() => p.entry({ ...fut, positionSide: "LONG", quote: () => { throw new Error("cold feed"); } })).toThrow(/cold feed/);
    expect(() => p.entry({ ...fut, positionSide: "LONG", quote: () => 0 })).toThrow(/quote/);
    expect(() => p.entry({ ...fut, positionSide: "LONG", quote: () => Number.NaN })).toThrow(/quote/);
  });
});

describe("F3 policy — FUT stop is SL-L with a capped limit gap; target is a LIMIT toward the fill", () => {
  const p = CURRENT_ORDER_POLICY;
  const gap = DEFAULT_FUTURES_ORDER_SETTINGS.stopLimitGapPct / 100;
  it("LONG stop: SELL STOPLOSS_LIMIT, trigger rounded UP (toward the fill), limit = trigger × (1 − gap) rounded DOWN", () => {
    const s = p.stop({ ...fut, positionSide: "LONG", level: 25_443.099 });
    expect(s).toEqual({
      purpose: "stop",
      positionSide: "LONG",
      symbol: "NIFTY1!",
      qty: 65,
      product: "MIS",
      side: "SELL",
      kind: "STOPLOSS_LIMIT",
      triggerPrice: 25_443.099,
      triggerRounding: "up",
      limitPrice: 25_443.099 * (1 - gap),
      limitRounding: "down",
      mode: "paper",
    });
  });
  it("SHORT stop: BUY STOPLOSS_LIMIT, trigger rounded DOWN, limit = trigger × (1 + gap) rounded UP", () => {
    const s = p.stop({ ...fut, positionSide: "SHORT", level: 25_957 });
    expect(s.side).toBe("BUY");
    expect(s.kind).toBe("STOPLOSS_LIMIT");
    expect(s.triggerRounding).toBe("down");
    expect(s.limitPrice).toBeCloseTo(25_957 * (1 + gap), 9);
    expect(s.limitRounding).toBe("up");
  });
  it("target: LIMIT on the exit side, rounded toward the fill (LONG down, SHORT up)", () => {
    const l = p.target({ ...fut, positionSide: "LONG", level: 26_214.102 });
    expect(l).toMatchObject({ purpose: "target", side: "SELL", kind: "LIMIT", limitPrice: 26_214.102, limitRounding: "down" });
    expect(l.triggerPrice).toBeUndefined();
    const s = p.target({ ...fut, positionSide: "SHORT", level: 25_186 });
    expect(s).toMatchObject({ side: "BUY", kind: "LIMIT", limitRounding: "up" });
  });
});

describe("F3 policy — FUT flatten (and the square-off) is a marketable LIMIT off the live quote", () => {
  const p = CURRENT_ORDER_POLICY;
  const b = DEFAULT_FUTURES_ORDER_SETTINGS.exitLimitBufferPct / 100;
  it("LONG: SELL LIMIT at quote × (1 − buffer) rounded UP; the live quote wins over the entry refPrice", () => {
    const s = p.flatten({ ...fut, positionSide: "LONG", refPrice: 25_000, quote: () => 25_800 });
    expect(s).toMatchObject({ purpose: "flatten", side: "SELL", kind: "LIMIT", limitRounding: "up" });
    expect(s.limitPrice).toBeCloseTo(25_800 * (1 - b), 9);
  });
  it("SHORT: BUY LIMIT at quote × (1 + buffer) rounded DOWN", () => {
    const s = p.flatten({ ...fut, positionSide: "SHORT", quote: () => 25_800 });
    expect(s).toMatchObject({ side: "BUY", kind: "LIMIT", limitRounding: "down" });
    expect(s.limitPrice).toBeCloseTo(25_800 * (1 + b), 9);
  });
  it("review MEDIUM-4: never priced off refPrice (the entry fill can be hours old) — no quote → throws", () => {
    expect(() => p.flatten({ ...fut, positionSide: "LONG", refPrice: 25_700, quote: () => { throw new Error("cold"); } })).toThrow(/no price/);
    expect(() => p.flatten({ ...fut, positionSide: "LONG", refPrice: 25_700 })).toThrow(/no price/);
  });
});

describe("F3 policy — roll_exit / roll_entry (F8 legs; specs only)", () => {
  const p = CURRENT_ORDER_POLICY;
  it("roll_exit: the flatten shape with purpose roll_exit; roll_entry: the entry shape with purpose roll_entry", () => {
    const x = p.rollExit!({ ...fut, product: "NRML", positionSide: "LONG", quote: () => 25_800 });
    expect(x).toMatchObject({ purpose: "roll_exit", side: "SELL", kind: "LIMIT", product: "NRML", limitRounding: "up" });
    const n = p.rollEntry!({ ...fut, product: "NRML", positionSide: "LONG", quote: () => 25_900 });
    expect(n).toMatchObject({ purpose: "roll_entry", side: "BUY", kind: "LIMIT", product: "NRML", limitRounding: "down" });
    expect(n.limitPrice).toBeCloseTo(25_900 * (1 + DEFAULT_FUTURES_ORDER_SETTINGS.entryLimitBufferPct / 100), 9);
  });
  it("roll legs fail closed without a live quote, and are refused for equity", () => {
    expect(() => p.rollExit!({ ...fut, positionSide: "LONG" })).toThrow(/quote/);
    expect(() => p.rollEntry!({ ...eq, positionSide: "LONG", quote: () => 2500 })).toThrow(/futures/);
  });
});

describe("F3 policy — the futures order settings (THE TRADER'S DECISION; validated)", () => {
  it("defaults: entry / exit buffer 0.2%, SL-L gap 0.5% (06 §6: 0.1–0.2% and ~0.5%)", () => {
    expect(DEFAULT_FUTURES_ORDER_SETTINGS).toEqual({ entryLimitBufferPct: 0.2, exitLimitBufferPct: 0.2, stopLimitGapPct: 0.5 });
    expect(validateFuturesOrderSettings(DEFAULT_FUTURES_ORDER_SETTINGS)).toBeNull();
  });
  it("rejects a buffer ≤ 0 or > 1% (LPP is ±2% of a 30 s average) and a gap ≤ 0 or ≥ 2% (error 16448)", () => {
    const d = DEFAULT_FUTURES_ORDER_SETTINGS;
    expect(validateFuturesOrderSettings({ ...d, entryLimitBufferPct: 0 })).toMatch(/entryLimitBufferPct/);
    expect(validateFuturesOrderSettings({ ...d, entryLimitBufferPct: 1.5 })).toMatch(/entryLimitBufferPct/);
    expect(validateFuturesOrderSettings({ ...d, exitLimitBufferPct: -1 })).toMatch(/exitLimitBufferPct/);
    expect(validateFuturesOrderSettings({ ...d, stopLimitGapPct: 2 })).toMatch(/stopLimitGapPct/);
    expect(validateFuturesOrderSettings({ ...d, stopLimitGapPct: Number.NaN })).toMatch(/stopLimitGapPct/);
    expect(() => futuresOrderPolicy({ ...d, stopLimitGapPct: 3 })).toThrow(/stopLimitGapPct/);
  });
  it("custom settings flow into the specs", () => {
    const p = kindAwarePolicy(MARKET_SLM_LIMIT_POLICY, futuresOrderPolicy({ entryLimitBufferPct: 0.1, exitLimitBufferPct: 0.3, stopLimitGapPct: 1 }));
    expect(p.entry({ ...fut, positionSide: "LONG", quote: () => 20_000 }).limitPrice).toBeCloseTo(20_020, 9);
    expect(p.flatten({ ...fut, positionSide: "LONG", quote: () => 20_000 }).limitPrice).toBeCloseTo(19_940, 9);
    expect(p.stop({ ...fut, positionSide: "LONG", level: 20_000 }).limitPrice).toBeCloseTo(19_800, 9);
  });
  it("a settings getter that turns invalid: entries fail closed, but stops / targets / flattens use the defaults", () => {
    let s = { ...DEFAULT_FUTURES_ORDER_SETTINGS };
    const p = futuresOrderPolicy(() => s);
    s = { ...s, stopLimitGapPct: 5, entryLimitBufferPct: 9 };
    expect(() => p.entry({ ...fut, positionSide: "LONG", quote: () => 20_000 })).toThrow(/entryLimitBufferPct/);
    expect(p.stop({ ...fut, positionSide: "LONG", level: 20_000 }).limitPrice).toBeCloseTo(20_000 * 0.995, 9);
    expect(p.flatten({ ...fut, positionSide: "LONG", quote: () => 20_000 }).limitPrice).toBeCloseTo(20_000 * 0.998, 9);
  });
});
