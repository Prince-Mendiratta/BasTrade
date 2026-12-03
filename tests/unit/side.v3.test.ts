// Trading rules v3 — a points stop with NO target (pure side math). Written BEFORE implementation.
// A no-target spec yields the stop level and a NaN target (never a price to place): every caller that
// would place a target checks the position's no-target flag first; NaN also never "reaches" in a replay.

import { describe, it, expect } from "bun:test";
import { protectiveLevels } from "../../src/engine/side.ts";

describe("protectiveLevels — points stop, no target (v3)", () => {
  it("LONG: stop 30 points below the fill, no target", () => {
    const l = protectiveLevels("LONG", 1000, { mode: "points", sl: 30, target: 0, noTarget: true }, 0.05);
    expect(l.slLevel).toBe(970);
    expect(Number.isNaN(l.targetLevel)).toBe(true);
  });

  it("SHORT: stop 30 points above the fill, no target", () => {
    const l = protectiveLevels("SHORT", 1000, { mode: "points", sl: 30, target: 0, noTarget: true }, 0.05);
    expect(l.slLevel).toBe(1030);
    expect(Number.isNaN(l.targetLevel)).toBe(true);
  });

  it("the stop is still snapped toward the fill and still validated", () => {
    expect(protectiveLevels("LONG", 1000.02, { mode: "points", sl: 30, target: 0, noTarget: true }, 0.05).slLevel).toBe(970.05);
    expect(() => protectiveLevels("LONG", 1000, { mode: "points", sl: 0, target: 0, noTarget: true }, 0.05)).toThrow();
    expect(() => protectiveLevels("LONG", 20, { mode: "points", sl: 30, target: 0, noTarget: true }, 0.05)).toThrow();
  });

  it("with a target the spec is unchanged (both validated)", () => {
    expect(protectiveLevels("LONG", 1000, { mode: "points", sl: 30, target: 60 }, 0.05)).toEqual({ slLevel: 970, targetLevel: 1060 });
    expect(() => protectiveLevels("LONG", 1000, { mode: "points", sl: 30, target: 0 }, 0.05)).toThrow();
  });
});
