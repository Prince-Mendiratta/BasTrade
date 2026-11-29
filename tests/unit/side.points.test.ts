// Wave 2 F2 — protectiveLevels with an exit spec: % (unchanged maths) or points (futures).
// Written BEFORE implementation (TDD: red → green).
//
//   points, LONG : stop = fill − sl,  target = fill + target
//   points, SHORT: stop = fill + sl,  target = fill − target
//
// Points levels are snapped to the contract tick TOWARD the fill (never risk more than the
// configured points, never ask for more than the configured target): the same convention the
// order policy already applies to shorts. The pct path through the exit-spec form is the v1
// expression, byte for byte, and is NOT snapped (the broker layer rounds it, as today).

import { describe, it, expect } from "bun:test";
import { protectiveLevels } from "../../src/engine/side.ts";

const NIFTY_TICK = 0.1;

describe("protectiveLevels — pct via the exit spec is byte-identical to the legacy form", () => {
  for (const side of ["LONG", "SHORT"] as const) {
    for (const fill of [2512.35, 2500, 25_700, 25_699.9, 101.05]) {
      it(`${side} @ ${fill}`, () => {
        const legacy = protectiveLevels(side, fill, 1, 2);
        const viaSpec = protectiveLevels(side, fill, { mode: "pct", sl: 1, target: 2 });
        expect(viaSpec).toEqual(legacy);
        expect(Object.is(viaSpec.slLevel, legacy.slLevel)).toBe(true);
        expect(Object.is(viaSpec.targetLevel, legacy.targetLevel)).toBe(true);
      });
    }
  }

  it("the pct path ignores a tick (no snapping; the broker rounds it as today)", () => {
    const fill = 25_712.3;
    const viaSpec = protectiveLevels("LONG", fill, { mode: "pct", sl: 1, target: 2 }, NIFTY_TICK);
    expect(viaSpec.slLevel).toBe(fill * (1 - 1 / 100));
    expect(viaSpec.targetLevel).toBe(fill * (1 + 2 / 100));
  });
});

describe("protectiveLevels — points mode", () => {
  it("LONG: stop = fill − sl, target = fill + target (NIFTY 25,700, 60 / 120 points)", () => {
    const { slLevel, targetLevel } = protectiveLevels(
      "LONG",
      25_700,
      { mode: "points", sl: 60, target: 120 },
      NIFTY_TICK,
    );
    expect(slLevel).toBe(25_640);
    expect(targetLevel).toBe(25_820);
  });

  it("SHORT mirrors it: stop = fill + sl, target = fill − target", () => {
    const { slLevel, targetLevel } = protectiveLevels(
      "SHORT",
      25_700,
      { mode: "points", sl: 60, target: 120 },
      NIFTY_TICK,
    );
    expect(slLevel).toBe(25_760);
    expect(targetLevel).toBe(25_580);
  });

  it("an on-tick fill and on-tick points give exact on-tick levels (no float noise)", () => {
    // 25,699.9 − 60.3 = 25,639.6 exactly, but in binary floats it is 25639.600000000002.
    const { slLevel, targetLevel } = protectiveLevels(
      "LONG",
      25_699.9,
      { mode: "points", sl: 60.3, target: 120.7 },
      NIFTY_TICK,
    );
    expect(slLevel).toBe(25_639.6);
    expect(targetLevel).toBe(25_820.6);
  });

  it("LONG off-tick levels snap TOWARD the fill: stop up, target down", () => {
    // 25,700 − 60.25 = 25,639.75 → stop 25,639.8 (up); 25,700 + 120.25 = 25,820.25 → 25,820.2 (down).
    const { slLevel, targetLevel } = protectiveLevels(
      "LONG",
      25_700,
      { mode: "points", sl: 60.25, target: 120.25 },
      NIFTY_TICK,
    );
    expect(slLevel).toBe(25_639.8);
    expect(targetLevel).toBe(25_820.2);
    // Never further from the fill than configured.
    expect(25_700 - slLevel).toBeLessThanOrEqual(60.25);
    expect(targetLevel - 25_700).toBeLessThanOrEqual(120.25);
  });

  it("SHORT off-tick levels snap TOWARD the fill: stop down, target up", () => {
    // 25,700 + 60.25 = 25,760.25 → 25,760.2 (down); 25,700 − 120.25 = 25,579.75 → 25,579.8 (up).
    const { slLevel, targetLevel } = protectiveLevels(
      "SHORT",
      25_700,
      { mode: "points", sl: 60.25, target: 120.25 },
      NIFTY_TICK,
    );
    expect(slLevel).toBe(25_760.2);
    expect(targetLevel).toBe(25_579.8);
    expect(slLevel - 25_700).toBeLessThanOrEqual(60.25);
    expect(25_700 - targetLevel).toBeLessThanOrEqual(120.25);
  });

  it("works with the equity tick too (0.05)", () => {
    const { slLevel, targetLevel } = protectiveLevels(
      "LONG",
      2500,
      { mode: "points", sl: 12.33, target: 25.01 },
      0.05,
    );
    expect(slLevel).toBe(2487.7); // 2487.67 → up to 2487.70
    expect(targetLevel).toBe(2525); // 2525.01 → down to 2525.00
  });

  describe("fails closed (throws) on bad input — a protective order must never be guessed", () => {
    const cases: Array<[string, () => unknown]> = [
      ["missing tick", () => protectiveLevels("LONG", 25_700, { mode: "points", sl: 60, target: 120 })],
      ["zero tick", () => protectiveLevels("LONG", 25_700, { mode: "points", sl: 60, target: 120 }, 0)],
      ["negative tick", () => protectiveLevels("LONG", 25_700, { mode: "points", sl: 60, target: 120 }, -0.1)],
      ["zero sl", () => protectiveLevels("LONG", 25_700, { mode: "points", sl: 0, target: 120 }, NIFTY_TICK)],
      ["NaN target", () => protectiveLevels("LONG", 25_700, { mode: "points", sl: 60, target: NaN }, NIFTY_TICK)],
      ["NaN fill", () => protectiveLevels("SHORT", NaN, { mode: "points", sl: 60, target: 120 }, NIFTY_TICK)],
      ["stop at or below zero", () => protectiveLevels("LONG", 50, { mode: "points", sl: 50, target: 10 }, NIFTY_TICK)],
      ["short target at or below zero", () => protectiveLevels("SHORT", 50, { mode: "points", sl: 10, target: 60 }, NIFTY_TICK)],
    ];
    for (const [name, fn] of cases) {
      it(name, () => {
        expect(fn).toThrow();
      });
    }
  });
});
