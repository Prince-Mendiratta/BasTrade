// Batch B (v2) — pure side math shared by the order manager, reconciler and backtest replay.
// Written BEFORE implementation (TDD: red → green).
//
//   LONG : entry BUY, exits SELL; stop = fill × (1 − sl%), target = fill × (1 + tgt%);
//          P&L = (exit − entry) × qty.
//   SHORT: entry SELL, exits BUY; stop = fill × (1 + sl%), target = fill × (1 − tgt%);
//          P&L = (entry − exit) × qty.

import { describe, it, expect } from "bun:test";
import {
  positionSideFor,
  entryOrderSide,
  exitOrderSide,
  protectiveLevels,
  realizedPnl,
} from "../../src/engine/side.ts";

describe("side helpers", () => {
  it("maps the alert action to the position side", () => {
    expect(positionSideFor("BUY")).toBe("LONG");
    expect(positionSideFor("SELL")).toBe("SHORT");
  });

  it("entry and exit order sides mirror each other", () => {
    expect(entryOrderSide("LONG")).toBe("BUY");
    expect(exitOrderSide("LONG")).toBe("SELL");
    expect(entryOrderSide("SHORT")).toBe("SELL");
    expect(exitOrderSide("SHORT")).toBe("BUY");
  });

  it("LONG protective levels are byte-identical to the v1 formula", () => {
    const fill = 2512.35;
    const { slLevel, targetLevel } = protectiveLevels("LONG", fill, 1, 2);
    expect(slLevel).toBe(fill * (1 - 1 / 100));
    expect(targetLevel).toBe(fill * (1 + 2 / 100));
  });

  it("SHORT stop sits ABOVE the fill and target BELOW it", () => {
    const { slLevel, targetLevel } = protectiveLevels("SHORT", 2500, 1, 2);
    expect(slLevel).toBeCloseTo(2525, 9);
    expect(targetLevel).toBeCloseTo(2450, 9);
    expect(slLevel).toBe(2500 * (1 + 1 / 100));
    expect(targetLevel).toBe(2500 * (1 - 2 / 100));
  });

  it("LONG P&L = (exit − entry) × qty", () => {
    expect(realizedPnl("LONG", 2500, 2550, 10)).toBe(500);
    expect(realizedPnl("LONG", 2500, 2475, 10)).toBe(-250);
  });

  it("SHORT P&L = (entry − exit) × qty — a fall is a profit, a rise is a loss", () => {
    expect(realizedPnl("SHORT", 2500, 2450, 10)).toBe(500);
    expect(realizedPnl("SHORT", 2500, 2525, 10)).toBe(-250);
  });
});
