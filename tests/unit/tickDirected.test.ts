// Batch B (v2) — directed tick rounding for side-aware protective orders.
// Written BEFORE implementation (TDD: red → green).
//
// roundToTickDirected(price, tick, mode):
//   "nearest" → identical to roundToTick (v1, half-up) — longs are unchanged.
//   "up"      → the smallest tick multiple >= price (a SHORT target: never deeper than asked).
//   "down"    → the largest tick multiple <= price (a SHORT stop: never wider than asked).
// A price already on the tick (modulo float noise) is returned as-is in every mode.

import { describe, it, expect } from "bun:test";
import { roundToTick, roundToTickDirected } from "../../src/broker/tick.ts";
import { BrokerError } from "../../src/broker/smartApiRest.ts";

describe("roundToTickDirected", () => {
  it("'nearest' is exactly roundToTick", () => {
    for (const p of [2478.267, 2478.28, 0.025, 100, 2524.975, 2475.0000001]) {
      expect(roundToTickDirected(p, 0.05, "nearest")).toBe(roundToTick(p, 0.05));
    }
  });

  it("'down' floors to the tick", () => {
    expect(roundToTickDirected(2525.04, 0.05, "down")).toBe(2525);
    expect(roundToTickDirected(2525.09, 0.05, "down")).toBe(2525.05);
    expect(roundToTickDirected(101.19, 0.1, "down")).toBe(101.1);
  });

  it("'up' ceils to the tick", () => {
    expect(roundToTickDirected(2449.96, 0.05, "up")).toBe(2450);
    expect(roundToTickDirected(2449.91, 0.05, "up")).toBe(2449.95);
    expect(roundToTickDirected(101.11, 0.1, "up")).toBe(101.2);
  });

  it("an on-tick price survives float noise in every mode (2500 × 1.01 = 2525.0000000000005)", () => {
    const short = 2500 * (1 + 1 / 100);
    expect(roundToTickDirected(short, 0.05, "down")).toBe(2525);
    expect(roundToTickDirected(short, 0.05, "up")).toBe(2525);
    const tgt = 2500 * (1 - 2 / 100); // 2450 (may be 2449.9999999999995)
    expect(roundToTickDirected(tgt, 0.05, "up")).toBe(2450);
    expect(roundToTickDirected(tgt, 0.05, "down")).toBe(2450);
  });

  it("keeps the money-safety guards (non-finite / non-positive throw BrokerError)", () => {
    expect(() => roundToTickDirected(NaN, 0.05, "up")).toThrow(BrokerError);
    expect(() => roundToTickDirected(0, 0.05, "down")).toThrow(BrokerError);
  });
});
