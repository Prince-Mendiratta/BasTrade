// T1 — the angel-sim matching engine: an explicit, SEEDED fill model.

import { describe, it, expect } from "bun:test";
import { MatchingEngine, roundToTick, type MatchOrder } from "../../src/sim/matching.ts";
import { mulberry32 } from "../../src/sim/rng.ts";

const T = 0.05;
const order = (o: Partial<MatchOrder>): MatchOrder => ({
  side: "BUY",
  type: "MARKET",
  qty: 10,
  filled: 0,
  price: 0,
  trigger: 0,
  triggered: false,
  resting: false,
  placedAt: 0,
  ...o,
});

/** Apply a step's actions to the order (what angel-sim does). */
function apply(e: MatchingEngine, o: MatchOrder, ltp: number, now = 0, arrival = false) {
  const acts = e.step(o, ltp, T, now, arrival);
  for (const a of acts) {
    if (a.kind === "fill") o.filled += a.qty;
    if (a.kind === "trigger") o.triggered = true;
    if (a.kind === "rest") o.resting = true;
  }
  return acts;
}

describe("rng", () => {
  it("is deterministic per seed", () => {
    const a = mulberry32(42);
    const b = mulberry32(42);
    const c = mulberry32(43);
    const xs = [a(), a(), a()];
    expect([b(), b(), b()]).toEqual(xs);
    expect(c()).not.toBe(xs[0]);
    for (const x of xs) expect(x >= 0 && x < 1).toBe(true);
  });
});

describe("roundToTick", () => {
  it("rounds in the asked direction without float noise", () => {
    expect(roundToTick(100.03, T, "up")).toBe(100.05);
    expect(roundToTick(100.03, T, "down")).toBe(100);
    expect(roundToTick(100.03, T, "nearest")).toBe(100.05);
    expect(roundToTick(1020.1, T, "down")).toBe(1020.1);
  });
});

describe("MARKET", () => {
  it("fills at once at LTP ± slippage ticks, adverse, rounded to the tick", () => {
    const e = new MatchingEngine({ marketSlippageTicks: 2 });
    const buy = order({ side: "BUY" });
    expect(apply(e, buy, 100, 0, true)).toEqual([{ kind: "fill", qty: 10, price: 100.1 }]);
    const sell = order({ side: "SELL" });
    expect(apply(e, sell, 100, 0, true)).toEqual([{ kind: "fill", qty: 10, price: 99.9 }]);
  });

  it("seeded jitter adds 0..n extra ticks, reproducibly", () => {
    const run = (seed: number) => {
      const e = new MatchingEngine({ seed, marketSlippageTicks: 0, slippageJitterTicks: 4 });
      return Array.from({ length: 20 }, () => e.step(order({}), 100, T, 0, true)[0]);
    };
    expect(run(7)).toEqual(run(7));
    const prices = run(7).map((a) => (a as { price: number }).price);
    expect(new Set(prices).size).toBeGreaterThan(1);
    for (const p of prices) expect(p >= 100 && p <= 100.2).toBe(true);
  });

  it("partial fills: at most maxFillQtyPerTick per step, the rest on later ticks", () => {
    const e = new MatchingEngine({ marketSlippageTicks: 0, maxFillQtyPerTick: 4 });
    const o = order({});
    expect(apply(e, o, 100, 0, true)).toEqual([{ kind: "fill", qty: 4, price: 100 }]);
    expect(apply(e, o, 100.5)).toEqual([{ kind: "fill", qty: 4, price: 100.5 }]);
    expect(apply(e, o, 101)).toEqual([{ kind: "fill", qty: 2, price: 101 }]);
    expect(apply(e, o, 101)).toEqual([]);
  });
});

describe("LIMIT", () => {
  it("marketable on arrival: fills at the better of the limit and LTP ± slippage", () => {
    const e = new MatchingEngine({ marketSlippageTicks: 1 });
    expect(e.step(order({ type: "LIMIT", price: 101 }), 100, T, 0, true)).toEqual([{ kind: "fill", qty: 10, price: 100.05 }]);
    expect(e.step(order({ type: "LIMIT", side: "SELL", price: 99 }), 100, T, 0, true)).toEqual([{ kind: "fill", qty: 10, price: 99.95 }]);
    // capped at the limit
    expect(e.step(order({ type: "LIMIT", price: 100 }), 100, T, 0, true)).toEqual([{ kind: "fill", qty: 10, price: 100 }]);
  });

  it("not marketable → rests; fills AT the limit when touched", () => {
    const e = new MatchingEngine({});
    const o = order({ type: "LIMIT", side: "SELL", price: 102 });
    expect(apply(e, o, 100, 0, true)).toEqual([{ kind: "rest" }]);
    expect(apply(e, o, 101.95)).toEqual([]);
    expect(apply(e, o, 102)).toEqual([{ kind: "fill", qty: 10, price: 102 }]);
  });

  it("'through' needs a trade-through of a tick", () => {
    const e = new MatchingEngine({ limitFill: "through" });
    const o = order({ type: "LIMIT", side: "SELL", price: 102 });
    apply(e, o, 100, 0, true);
    expect(apply(e, o, 102)).toEqual([]);
    expect(apply(e, o, 102.05)).toEqual([{ kind: "fill", qty: 10, price: 102 }]);
  });

  it("limitFillProb < 1 is seeded and reproducible", () => {
    const run = () => {
      const e = new MatchingEngine({ seed: 3, limitFillProb: 0.3 });
      const o = order({ type: "LIMIT", side: "SELL", price: 102 });
      apply(e, o, 100, 0, true);
      let n = 0;
      while (o.filled === 0 && n < 100) {
        apply(e, o, 102);
        n += 1;
      }
      return n;
    };
    expect(run()).toBe(run());
    expect(run()).toBeGreaterThan(0);
  });

  it("an unfilled LIMIT expires after limitTimeoutMs (sim ms since placement)", () => {
    const e = new MatchingEngine({ limitTimeoutMs: 30_000 });
    const o = order({ type: "LIMIT", price: 95, placedAt: 1_000 });
    apply(e, o, 100, 1_000, true);
    expect(apply(e, o, 100, 30_999)).toEqual([]);
    expect(apply(e, o, 100, 31_000)).toEqual([{ kind: "expire" }]);
    // a stop-loss order never times out
    const sl = order({ type: "STOPLOSS_MARKET", side: "SELL", trigger: 95, placedAt: 0 });
    apply(e, sl, 100, 0, true);
    expect(apply(e, sl, 100, 10_000_000)).toEqual([]);
  });
});

describe("STOPLOSS_MARKET", () => {
  it("SELL triggers at LTP ≤ trigger and fills at the (gapped) LTP − slippage", () => {
    const e = new MatchingEngine({ stopSlippageTicks: 1 });
    const o = order({ type: "STOPLOSS_MARKET", side: "SELL", trigger: 99 });
    expect(apply(e, o, 100, 0, true)).toEqual([{ kind: "rest" }]);
    expect(apply(e, o, 99.05)).toEqual([]);
    // a gap through the trigger: filled at the gapped price, not at the trigger
    expect(apply(e, o, 97)).toEqual([{ kind: "trigger" }, { kind: "fill", qty: 10, price: 96.95 }]);
  });

  it("BUY (a short's stop) mirrors it", () => {
    const e = new MatchingEngine({ stopSlippageTicks: 1 });
    const o = order({ type: "STOPLOSS_MARKET", side: "BUY", trigger: 101 });
    apply(e, o, 100, 0, true);
    expect(apply(e, o, 101.5)).toEqual([{ kind: "trigger" }, { kind: "fill", qty: 10, price: 101.55 }]);
  });
});

describe("STOPLOSS_LIMIT", () => {
  it("gap-through: triggered, but the limit is out of reach → stays OPEN (unprotected)", () => {
    const e = new MatchingEngine({});
    const o = order({ type: "STOPLOSS_LIMIT", side: "SELL", trigger: 99, price: 98.5 });
    apply(e, o, 100, 0, true);
    expect(apply(e, o, 97)).toEqual([{ kind: "trigger" }]);
    expect(o.triggered).toBe(true);
    expect(apply(e, o, 98)).toEqual([]);
    // the price recovers to the limit → fills AT the limit
    expect(apply(e, o, 98.5)).toEqual([{ kind: "fill", qty: 10, price: 98.5 }]);
  });

  it("a normal trigger within the limit fills at once (better of limit / LTP − slip)", () => {
    const e = new MatchingEngine({ stopSlippageTicks: 1 });
    const o = order({ type: "STOPLOSS_LIMIT", side: "SELL", trigger: 99, price: 98.5 });
    apply(e, o, 100, 0, true);
    expect(apply(e, o, 98.95)).toEqual([{ kind: "trigger" }, { kind: "fill", qty: 10, price: 98.9 }]);
  });
});

describe("placement validation", () => {
  it("rejects a stop whose trigger is already breached, and prices outside the band", () => {
    const e = new MatchingEngine({ priceBandPct: 20 });
    expect(e.validate(order({ type: "STOPLOSS_MARKET", side: "SELL", trigger: 101 }), 100)).toMatch(/trigger/i);
    expect(e.validate(order({ type: "STOPLOSS_MARKET", side: "BUY", trigger: 99 }), 100)).toMatch(/trigger/i);
    expect(e.validate(order({ type: "STOPLOSS_MARKET", side: "SELL", trigger: 99 }), 100)).toBeNull();
    expect(e.validate(order({ type: "LIMIT", side: "BUY", price: 79 }), 100)).toMatch(/band/i);
    expect(e.validate(order({ type: "LIMIT", side: "BUY", price: 81 }), 100)).toBeNull();
    expect(e.validate(order({ type: "MARKET" }), 100)).toBeNull();
    expect(new MatchingEngine({ priceBandPct: null }).validate(order({ type: "LIMIT", price: 1 }), 100)).toBeNull();
    expect(new MatchingEngine({ rejectBreachedStops: false }).validate(order({ type: "STOPLOSS_MARKET", side: "SELL", trigger: 101 }), 100)).toBeNull();
  });

  it("describes itself (the run report prints the exact fill model)", () => {
    const e = new MatchingEngine({ seed: 9, marketSlippageTicks: 2 });
    expect(e.model).toMatchObject({ seed: 9, marketSlippageTicks: 2, stopSlippageTicks: 1, limitFill: "touch", limitFillProb: 1 });
  });
});
