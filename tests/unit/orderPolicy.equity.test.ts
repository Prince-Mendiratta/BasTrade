// Order-type swap for EQUITY (Prince's decision, 2026-12): a marketable LIMIT entry, an SL-LIMIT stop,
// a LIMIT target (as before) and a marketable LIMIT flatten / square-off — behind ONE setting,
// orderPolicy "limit_sll" (new default) | "market_slm" (legacy, kept for rollback).
// Written BEFORE the implementation (TDD).
//
// Why (docs/research/2026-11-28-algo/01-regulation.md §2.3, §4; README "What changes our plans" #1):
//   • NSE rejects algo MARKET orders (NSE/MSD/67753 §8.1.1.12); Angel's docs contradict themselves.
//   • SL-M's status at Angel is undocumented; an SL-L with our own gap is compliant everywhere.
//   • Our own marketable LIMIT: LTP ± buffer, kept inside Angel's ~0.5% cash MPP band.

import { describe, it, expect } from "bun:test";
import {
  CURRENT_ORDER_POLICY,
  DEFAULT_EQUITY_ORDER_POLICY,
  DEFAULT_EQUITY_ORDER_SETTINGS,
  EQ_LIMIT_BUFFER_MAX_PCT,
  EQ_STOP_LIMIT_GAP_MAX_PCT,
  MARKET_SLM_LIMIT_POLICY,
  buildOrderPolicy,
  equityLimitSllPolicy,
  futuresOrderPolicy,
  isEquityOrderPolicyName,
  kindAwarePolicy,
  switchableEquityPolicy,
  validateEquityOrderSettings,
  type EquityOrderPolicyName,
  type EquityOrderSettings,
} from "../../src/execution/orderPolicy.ts";
import { assertWellFormedSpec } from "../../src/broker/orderSpec.ts";

const eq = { symbol: "RELIANCE", qty: 10, product: "MIS" as const, mode: "live" as const };

describe("equity LIMIT / SL-L policy — the defaults (THE TRADER'S DECISION, flagged)", () => {
  it("entry buffer 0.2%, exit buffer 0.2%, SL-L gap 0.5%; the new default policy is limit_sll", () => {
    expect(DEFAULT_EQUITY_ORDER_SETTINGS).toEqual({ entryBufferPct: 0.2, exitBufferPct: 0.2, stopLimitGapPct: 0.5 });
    expect(DEFAULT_EQUITY_ORDER_POLICY).toBe("limit_sll");
    expect(Object.isFrozen(DEFAULT_EQUITY_ORDER_SETTINGS)).toBe(true);
  });
  it("the policy names are exactly limit_sll and market_slm", () => {
    expect(isEquityOrderPolicyName("limit_sll")).toBe(true);
    expect(isEquityOrderPolicyName("market_slm")).toBe(true);
    for (const bad of ["LIMIT_SLL", "market", "", null, undefined, 1]) expect(isEquityOrderPolicyName(bad)).toBe(false);
  });
});

describe("equity LIMIT / SL-L policy — entry is a marketable LIMIT (never MARKET)", () => {
  const p = equityLimitSllPolicy();
  it("LONG: BUY LIMIT at LTP × (1 + 0.2%), rounded DOWN (never pays more than the buffer)", () => {
    expect(p.entry({ ...eq, positionSide: "LONG", quote: () => 2500 })).toEqual({
      purpose: "entry",
      positionSide: "LONG",
      symbol: "RELIANCE",
      qty: 10,
      product: "MIS",
      side: "BUY",
      kind: "LIMIT",
      limitPrice: 2500 * 1.002,
      limitRounding: "down",
      mode: "live",
    });
  });
  it("SHORT: SELL LIMIT at LTP × (1 − 0.2%), rounded UP", () => {
    const s = p.entry({ ...eq, positionSide: "SHORT", quote: () => 2500 });
    expect(s.side).toBe("SELL");
    expect(s.kind).toBe("LIMIT");
    expect(s.limitPrice).toBeCloseTo(2500 * 0.998, 9);
    expect(s.limitRounding).toBe("up");
  });
  it("stays inside Angel's ~0.5% cash MPP band at the maximum allowed buffer", () => {
    const wide = equityLimitSllPolicy({ ...DEFAULT_EQUITY_ORDER_SETTINGS, entryBufferPct: EQ_LIMIT_BUFFER_MAX_PCT });
    const s = wide.entry({ ...eq, positionSide: "LONG", quote: () => 1000 });
    expect(EQ_LIMIT_BUFFER_MAX_PCT).toBe(0.5);
    expect(s.limitPrice! / 1000 - 1).toBeLessThanOrEqual(0.005 + 1e-12);
  });
  it("fails closed with no quote, a throwing quote, or a non-positive quote (no price, no entry)", () => {
    expect(() => p.entry({ ...eq, positionSide: "LONG" })).toThrow(/quote/);
    expect(() => p.entry({ ...eq, positionSide: "LONG", quote: () => { throw new Error("cold feed"); } })).toThrow(/cold feed/);
    expect(() => p.entry({ ...eq, positionSide: "LONG", quote: () => 0 })).toThrow(/quote/);
    expect(() => p.entry({ ...eq, positionSide: "LONG", quote: () => Number.NaN })).toThrow(/quote/);
  });
});

describe("equity LIMIT / SL-L policy — stop is SL-L; the TRIGGER rounds exactly as the legacy SL-M did", () => {
  const p = equityLimitSllPolicy();
  it("LONG: SL-L SELL, trigger = the level (nearest, as v1), limit = level × (1 − 0.5%) rounded DOWN", () => {
    expect(p.stop({ ...eq, positionSide: "LONG", level: 2475 })).toEqual({
      purpose: "stop",
      positionSide: "LONG",
      symbol: "RELIANCE",
      qty: 10,
      product: "MIS",
      side: "SELL",
      kind: "STOPLOSS_LIMIT",
      triggerPrice: 2475,
      triggerRounding: "nearest",
      limitPrice: 2475 * 0.995,
      limitRounding: "down",
      mode: "live",
    });
  });
  it("SHORT: SL-L BUY, trigger rounded DOWN (as v1), limit = level × (1 + 0.5%) rounded UP", () => {
    const s = p.stop({ ...eq, positionSide: "SHORT", level: 2525 });
    expect(s.side).toBe("BUY");
    expect(s.kind).toBe("STOPLOSS_LIMIT");
    expect(s.triggerPrice).toBe(2525);
    expect(s.triggerRounding).toBe("down");
    expect(s.limitPrice).toBeCloseTo(2525 * 1.005, 9);
    expect(s.limitRounding).toBe("up");
  });
  it("the stop LEVEL (trigger + its rounding) is identical to the legacy SL-M's: only the order type changes", () => {
    for (const positionSide of ["LONG", "SHORT"] as const) {
      const sll = p.stop({ ...eq, positionSide, level: 2475.123 });
      const slm = MARKET_SLM_LIMIT_POLICY.stop({ ...eq, positionSide, level: 2475.123 });
      expect([sll.triggerPrice, sll.triggerRounding]).toEqual([slm.triggerPrice, slm.triggerRounding]);
    }
  });
});

describe("equity LIMIT / SL-L policy — target is the LIMIT it always was", () => {
  const p = equityLimitSllPolicy();
  for (const positionSide of ["LONG", "SHORT"] as const) {
    it(`${positionSide}: byte-identical to the legacy target`, () => {
      expect(p.target({ ...eq, positionSide, level: 2550.5 })).toEqual(MARKET_SLM_LIMIT_POLICY.target({ ...eq, positionSide, level: 2550.5 }));
    });
  }
});

describe("equity LIMIT / SL-L policy — flatten / square-off is a marketable LIMIT off the LIVE quote", () => {
  const p = equityLimitSllPolicy();
  it("LONG: SELL LIMIT at quote × (1 − 0.2%), rounded UP — never the entry price (refPrice ignored)", () => {
    expect(p.flatten({ ...eq, positionSide: "LONG", refPrice: 9999, quote: () => 2400 })).toEqual({
      purpose: "flatten",
      positionSide: "LONG",
      symbol: "RELIANCE",
      qty: 10,
      product: "MIS",
      side: "SELL",
      kind: "LIMIT",
      limitPrice: 2400 * 0.998,
      limitRounding: "up",
      mode: "live",
    });
  });
  it("SHORT: BUY LIMIT at quote × (1 + 0.2%), rounded DOWN", () => {
    const s = p.flatten({ ...eq, positionSide: "SHORT", quote: () => 2600 });
    expect(s.side).toBe("BUY");
    expect(s.limitPrice).toBeCloseTo(2600 * 1.002, 9);
    expect(s.limitRounding).toBe("down");
  });
  it("no price at all → throws (the order manager's failure path keeps the stop); refPrice is never a fallback", () => {
    expect(() => p.flatten({ ...eq, positionSide: "LONG", refPrice: 2500 })).toThrow(/no price/);
    expect(() => p.flatten({ ...eq, positionSide: "LONG", refPrice: 2500, quote: () => { throw new Error("cold"); } })).toThrow(/no price.*cold/);
  });
  it("has no rollover legs (futures only)", () => {
    expect(p.rollExit).toBeUndefined();
    expect(p.rollEntry).toBeUndefined();
  });
});

describe("equity order settings — validation (stored like the futures ones; NULL → the default)", () => {
  const ok: EquityOrderSettings = { entryBufferPct: 0.2, exitBufferPct: 0.2, stopLimitGapPct: 0.5 };
  it("accepts the defaults and the bounds", () => {
    expect(validateEquityOrderSettings(ok)).toBeNull();
    expect(validateEquityOrderSettings({ ...ok, entryBufferPct: 0.5, exitBufferPct: 0.5 })).toBeNull();
    expect(validateEquityOrderSettings({ ...ok, stopLimitGapPct: 1.99 })).toBeNull();
  });
  it("refuses a buffer ≤ 0 or above Angel's 0.5% cash MPP band, and a gap ≤ 0 or ≥ 2%", () => {
    expect(EQ_STOP_LIMIT_GAP_MAX_PCT).toBe(2);
    expect(validateEquityOrderSettings({ ...ok, entryBufferPct: 0 })).toMatch(/entryBufferPct/);
    expect(validateEquityOrderSettings({ ...ok, entryBufferPct: 0.51 })).toMatch(/entryBufferPct/);
    expect(validateEquityOrderSettings({ ...ok, exitBufferPct: -1 })).toMatch(/exitBufferPct/);
    expect(validateEquityOrderSettings({ ...ok, exitBufferPct: 0.6 })).toMatch(/exitBufferPct/);
    expect(validateEquityOrderSettings({ ...ok, stopLimitGapPct: 0 })).toMatch(/stopLimitGapPct/);
    expect(validateEquityOrderSettings({ ...ok, stopLimitGapPct: 2 })).toMatch(/stopLimitGapPct/);
    expect(validateEquityOrderSettings({ ...ok, stopLimitGapPct: Number.NaN })).toMatch(/stopLimitGapPct/);
  });
  it("a static invalid object throws at construction", () => {
    expect(() => equityLimitSllPolicy({ ...ok, entryBufferPct: 3 })).toThrow(/entryBufferPct/);
  });
  it("a getter is re-read on every order; a bad value refuses an ENTRY but never a stop / target / flatten (defaults instead)", () => {
    let s: EquityOrderSettings = { ...ok, entryBufferPct: 0.1, stopLimitGapPct: 1 };
    const p = equityLimitSllPolicy(() => s);
    expect(p.entry({ ...eq, positionSide: "LONG", quote: () => 1000 }).limitPrice).toBeCloseTo(1001, 9);
    expect(p.stop({ ...eq, positionSide: "LONG", level: 1000 }).limitPrice).toBeCloseTo(990, 9);
    s = { ...ok, entryBufferPct: 9, stopLimitGapPct: 9, exitBufferPct: 9 };
    expect(() => p.entry({ ...eq, positionSide: "LONG", quote: () => 1000 })).toThrow(/equity entry refused/);
    expect(p.stop({ ...eq, positionSide: "LONG", level: 1000 }).limitPrice).toBeCloseTo(995, 9);
    expect(p.flatten({ ...eq, positionSide: "LONG", quote: () => 1000 }).limitPrice).toBeCloseTo(998, 9);
    const throwing = equityLimitSllPolicy(() => {
      throw new Error("db gone");
    });
    expect(p.target({ ...eq, positionSide: "LONG", level: 1020 }).kind).toBe("LIMIT");
    expect(throwing.stop({ ...eq, positionSide: "LONG", level: 1000 }).limitPrice).toBeCloseTo(995, 9);
    expect(() => throwing.entry({ ...eq, positionSide: "LONG", quote: () => 1000 })).toThrow(/db gone/);
  });
  it("every spec it emits is well-formed (prices where the kind needs them)", () => {
    const p = equityLimitSllPolicy();
    for (const positionSide of ["LONG", "SHORT"] as const) {
      assertWellFormedSpec(p.entry({ ...eq, positionSide, quote: () => 100 }));
      assertWellFormedSpec(p.stop({ ...eq, positionSide, level: 99 }));
      assertWellFormedSpec(p.target({ ...eq, positionSide, level: 102 }));
      assertWellFormedSpec(p.flatten({ ...eq, positionSide, quote: () => 100 }));
    }
  });
});

describe("the ONE switch — switchableEquityPolicy routes by the request's orderPolicy, else the current setting", () => {
  const variants = { limit_sll: equityLimitSllPolicy(), market_slm: MARKET_SLM_LIMIT_POLICY };
  it("absent orderPolicy → the current setting (re-read per order); equityVariant() reports it", () => {
    let cur: EquityOrderPolicyName = "limit_sll";
    const p = switchableEquityPolicy(variants, () => cur);
    expect(p.equityVariant!()).toBe("limit_sll");
    expect(p.entry({ ...eq, positionSide: "LONG", quote: () => 100 }).kind).toBe("LIMIT");
    cur = "market_slm";
    expect(p.equityVariant!()).toBe("market_slm");
    expect(p.entry({ ...eq, positionSide: "LONG", quote: () => 100 }).kind).toBe("MARKET");
  });
  it("an explicit orderPolicy wins over the setting (a position keeps the policy it was opened under)", () => {
    const p = switchableEquityPolicy(variants, () => "market_slm");
    expect(p.stop({ ...eq, positionSide: "LONG", level: 99, orderPolicy: "limit_sll" }).kind).toBe("STOPLOSS_LIMIT");
    expect(p.flatten({ ...eq, positionSide: "LONG", orderPolicy: "limit_sll", quote: () => 100 }).kind).toBe("LIMIT");
    const q = switchableEquityPolicy(variants, () => "limit_sll");
    expect(q.stop({ ...eq, positionSide: "LONG", level: 99, orderPolicy: "market_slm" }).kind).toBe("STOPLOSS_MARKET");
    expect(q.flatten({ ...eq, positionSide: "LONG", orderPolicy: "market_slm" }).kind).toBe("MARKET");
  });
  it("legacy routing is byte-identical to v1 (the rollback really is the old behaviour)", () => {
    const p = switchableEquityPolicy(variants, () => "market_slm");
    for (const positionSide of ["LONG", "SHORT"] as const) {
      expect(p.entry({ ...eq, positionSide, quote: () => 2500 })).toEqual(MARKET_SLM_LIMIT_POLICY.entry({ ...eq, positionSide }));
      expect(p.stop({ ...eq, positionSide, level: 2475.1 })).toEqual(MARKET_SLM_LIMIT_POLICY.stop({ ...eq, positionSide, level: 2475.1 }));
      expect(p.target({ ...eq, positionSide, level: 2550.5 })).toEqual(MARKET_SLM_LIMIT_POLICY.target({ ...eq, positionSide, level: 2550.5 }));
      expect(p.flatten({ ...eq, positionSide, refPrice: 2500 })).toEqual(MARKET_SLM_LIMIT_POLICY.flatten({ ...eq, positionSide }));
    }
  });
  it("an unreadable or unknown setting falls back to the default (limit_sll) — never to MARKET", () => {
    const thrower = switchableEquityPolicy(variants, () => {
      throw new Error("db gone");
    });
    expect(thrower.equityVariant!()).toBe("limit_sll");
    const junk = switchableEquityPolicy(variants, () => "MARKET" as EquityOrderPolicyName);
    expect(junk.entry({ ...eq, positionSide: "LONG", quote: () => 100 }).kind).toBe("LIMIT");
  });
  it("kindAwarePolicy passes equityVariant through; FUT requests never reach the equity switch", () => {
    const k = kindAwarePolicy(switchableEquityPolicy(variants, () => "market_slm"), futuresOrderPolicy());
    expect(k.equityVariant!()).toBe("market_slm");
    const f = k.entry({ symbol: "NIFTY1!", qty: 65, product: "MIS", kind: "FUT", positionSide: "LONG", orderPolicy: "market_slm", quote: () => 25_000 });
    expect(f.kind).toBe("LIMIT");
    expect(kindAwarePolicy(MARKET_SLM_LIMIT_POLICY, futuresOrderPolicy()).equityVariant).toBeUndefined();
  });
});

describe("buildOrderPolicy — equity defaults to limit_sll; futures unchanged", () => {
  it("default sources: equity entry LIMIT, stop SL-L, flatten LIMIT; legacy on request", () => {
    const p = buildOrderPolicy();
    expect(p.equityVariant!()).toBe("limit_sll");
    expect(p.entry({ ...eq, positionSide: "LONG", quote: () => 2500 })).toEqual(equityLimitSllPolicy().entry({ ...eq, positionSide: "LONG", quote: () => 2500 }));
    expect(p.stop({ ...eq, positionSide: "LONG", level: 2475 }).kind).toBe("STOPLOSS_LIMIT");
    expect(p.flatten({ ...eq, positionSide: "LONG", quote: () => 2500 }).kind).toBe("LIMIT");
    expect(p.entry({ ...eq, positionSide: "LONG", orderPolicy: "market_slm" })).toEqual(MARKET_SLM_LIMIT_POLICY.entry({ ...eq, positionSide: "LONG" }));
  });
  it("futures specs equal the futures policy's (no change)", () => {
    const fut = { symbol: "NIFTY1!", qty: 65, product: "MIS" as const, kind: "FUT" as const };
    const f = futuresOrderPolicy();
    const p = buildOrderPolicy();
    expect(p.entry({ ...fut, positionSide: "SHORT", quote: () => 25_000 })).toEqual(f.entry({ ...fut, positionSide: "SHORT", quote: () => 25_000 }));
    expect(p.stop({ ...fut, positionSide: "LONG", level: 24_750 })).toEqual(f.stop({ ...fut, positionSide: "LONG", level: 24_750 }));
  });
  it("buildOrderPolicy reads the stored switch + equity settings + futures settings through getters", () => {
    let name: EquityOrderPolicyName = "limit_sll";
    let gap = 1;
    const p = buildOrderPolicy({
      equityPolicy: () => name,
      equitySettings: () => ({ ...DEFAULT_EQUITY_ORDER_SETTINGS, stopLimitGapPct: gap }),
      futuresSettings: () => ({ entryLimitBufferPct: 0.1, exitLimitBufferPct: 0.1, stopLimitGapPct: 0.3 }),
    });
    expect(p.stop({ ...eq, positionSide: "LONG", level: 1000 }).limitPrice).toBeCloseTo(990, 9);
    gap = 0.5;
    expect(p.stop({ ...eq, positionSide: "LONG", level: 1000 }).limitPrice).toBeCloseTo(995, 9);
    name = "market_slm";
    expect(p.stop({ ...eq, positionSide: "LONG", level: 1000 }).kind).toBe("STOPLOSS_MARKET");
    expect(p.entry({ symbol: "NIFTY1!", qty: 65, product: "MIS", kind: "FUT", positionSide: "LONG", quote: () => 10_000 }).limitPrice).toBeCloseTo(10_010, 9);
  });
});

describe("CURRENT_ORDER_POLICY — the default an un-injected OrderManager uses", () => {
  it("is the switchable policy at its default: equity limit_sll", () => {
    expect(CURRENT_ORDER_POLICY.equityVariant!()).toBe("limit_sll");
    expect(CURRENT_ORDER_POLICY.entry({ ...eq, positionSide: "LONG", quote: () => 2500 })).toEqual(buildOrderPolicy().entry({ ...eq, positionSide: "LONG", quote: () => 2500 }));
    expect(CURRENT_ORDER_POLICY.stop({ ...eq, positionSide: "LONG", level: 2475 }).kind).toBe("STOPLOSS_LIMIT");
  });
});

describe("review — a marketable LIMIT is at least ONE TICK through the quote (low-priced stocks)", () => {
  const p = equityLimitSllPolicy();
  it("BUY at ₹4.00 (tick ₹0.01): 0.2% is under a tick (4.008 → rounds down to 4.00 = the LTP) → floored at LTP + 1 tick", () => {
    const s = p.entry({ ...eq, positionSide: "LONG", tickSize: 0.01, quote: () => 4 });
    expect(s.limitPrice).toBeCloseTo(4.01, 9);
    expect(s.limitRounding).toBe("down");
  });
  it("SELL at ₹4.00 → LTP − 1 tick; the flatten too (both sides)", () => {
    expect(p.entry({ ...eq, positionSide: "SHORT", tickSize: 0.01, quote: () => 4 }).limitPrice).toBeCloseTo(3.99, 9);
    expect(p.flatten({ ...eq, positionSide: "LONG", tickSize: 0.01, quote: () => 4 }).limitPrice).toBeCloseTo(3.99, 9);
    expect(p.flatten({ ...eq, positionSide: "SHORT", tickSize: 0.01, quote: () => 4 }).limitPrice).toBeCloseTo(4.01, 9);
  });
  it("a buffer already wider than a tick is unchanged; an unknown tick leaves the buffer as is", () => {
    expect(p.entry({ ...eq, positionSide: "LONG", tickSize: 0.05, quote: () => 2500 }).limitPrice).toBeCloseTo(2505, 9);
    expect(p.entry({ ...eq, positionSide: "LONG", quote: () => 4 }).limitPrice).toBeCloseTo(4.008, 9);
  });
  it("the floor wins over the 0.5% cap only where the cap cannot hold a tick (₹1.00, tick ₹0.01 = 1%)", () => {
    expect(p.entry({ ...eq, positionSide: "LONG", tickSize: 0.01, quote: () => 1 }).limitPrice).toBeCloseTo(1.01, 9);
  });
});

describe("review — settings floors", () => {
  const ok: EquityOrderSettings = { entryBufferPct: 0.2, exitBufferPct: 0.2, stopLimitGapPct: 0.5 };
  it("buffers below 0.05% are refused (entry and exit)", () => {
    expect(validateEquityOrderSettings({ ...ok, entryBufferPct: 0.04 })).toMatch(/entryBufferPct/);
    expect(validateEquityOrderSettings({ ...ok, exitBufferPct: 0.04 })).toMatch(/exitBufferPct/);
    expect(validateEquityOrderSettings({ ...ok, entryBufferPct: 0.05, exitBufferPct: 0.05 })).toBeNull();
  });
});
