// Backtest cost model (TDD: written BEFORE impl) — plan docs/plans/2026-06-15-backtest-cost-model.md.
//
// roundTripCost() is a PURE function: given a long round-trip's buy value (entryPrice*qty) and
// sell value (exitPrice*qty), it returns the itemised Angel One equity-INTRADAY (MIS) cost
// breakdown plus the total. No I/O, no clock. It is a REPORTING OVERLAY only — it never feeds
// back into decide()/the gauntlet/the halt.
//
// The golden round-trip (a ₹10,000 buy + ₹10,000 sell) is pinned component-by-component so a
// future rate change can't silently drift the numbers.
//
// HERMETIC: pure arithmetic — no files, no network, no Angel URL.

import { describe, it, expect } from "bun:test";
import { roundTripCost, type CostBreakdown } from "../../src/backtest/costs.ts";

describe("roundTripCost — golden ₹10k×₹10k intraday round-trip", () => {
  // Plan-pinned worked example. buyValue = sellValue = 10000, turnover = 20000.
  //   brokerage = ₹10 + ₹10 = ₹20 (0.1% of 10k = ₹10, within [₹5, ₹20])
  //   STT       = 0.025% × 10000 (sell only)            = ₹2.50
  //   NSE txn   = 0.0030699% × 20000 (both sides)        = ₹0.61398
  //   SEBI      = 0.0001% × 20000 (both sides)           = ₹0.02
  //   stamp     = 0.003% × 10000 (buy only)              = ₹0.30
  //   GST       = 18% × (20 + 0.61398 + 0.02)            = ₹3.7141164
  //   total                                              = ₹27.1480964
  const c: CostBreakdown = roundTripCost({ buyValue: 10000, sellValue: 10000 });

  it("brokerage is ₹20 (₹10 buy + ₹10 sell, within the floor/cap)", () => {
    expect(c.brokerage).toBeCloseTo(20, 9);
  });
  it("STT is ₹2.50 (sell side only)", () => {
    expect(c.stt).toBeCloseTo(2.5, 9);
  });
  it("NSE transaction charge is ₹0.61398 (both sides)", () => {
    expect(c.nseTxn).toBeCloseTo(0.61398, 9);
  });
  it("SEBI turnover fee is ₹0.02 (both sides)", () => {
    expect(c.sebi).toBeCloseTo(0.02, 9);
  });
  it("stamp duty is ₹0.30 (buy side only)", () => {
    expect(c.stamp).toBeCloseTo(0.3, 9);
  });
  it("GST is ₹3.7141164 (18% of brokerage + NSE + SEBI)", () => {
    expect(c.gst).toBeCloseTo(3.7141164, 9);
  });
  it("total is ≈ ₹27.148 (sum of every component)", () => {
    expect(c.total).toBeCloseTo(27.1480964, 9);
    // The total must equal the sum of its parts exactly (no hidden component).
    expect(c.total).toBeCloseTo(
      c.brokerage + c.stt + c.nseTxn + c.sebi + c.stamp + c.gst,
      9,
    );
  });
});

describe("roundTripCost — brokerage floor and cap", () => {
  it("applies the ₹5 minimum when 0.1% of the order value is below ₹5", () => {
    // A ₹3,000 order: 0.1% = ₹3 < ₹5 floor → ₹5 each side → ₹10 brokerage.
    const c = roundTripCost({ buyValue: 3000, sellValue: 3000 });
    expect(c.brokerage).toBeCloseTo(10, 9); // ₹5 + ₹5
  });

  it("applies the ₹20 cap when 0.1% of the order value exceeds ₹20", () => {
    // A ₹50,000 order: 0.1% = ₹50 > ₹20 cap → ₹20 each side → ₹40 brokerage.
    const c = roundTripCost({ buyValue: 50000, sellValue: 50000 });
    expect(c.brokerage).toBeCloseTo(40, 9); // ₹20 + ₹20
  });

  it("clamps each leg independently (asymmetric buy/sell values)", () => {
    // Buy ₹3,000 (0.1% = ₹3 → floor ₹5) + sell ₹50,000 (0.1% = ₹50 → cap ₹20) → ₹25.
    const c = roundTripCost({ buyValue: 3000, sellValue: 50000 });
    expect(c.brokerage).toBeCloseTo(25, 9); // ₹5 + ₹20
  });
});

describe("roundTripCost — side attribution (STT sell-only, stamp buy-only)", () => {
  it("charges STT on the sell value only, stamp on the buy value only", () => {
    // Asymmetric: buy ₹8,000, sell ₹12,000. STT keys off sell, stamp off buy.
    const c = roundTripCost({ buyValue: 8000, sellValue: 12000 });
    expect(c.stt).toBeCloseTo(0.00025 * 12000, 9); // 0.025% of the SELL value = ₹3.00
    expect(c.stamp).toBeCloseTo(0.00003 * 8000, 9); // 0.003% of the BUY value = ₹0.24
  });

  it("turnover-based charges (NSE, SEBI) use buyValue + sellValue", () => {
    const c = roundTripCost({ buyValue: 8000, sellValue: 12000 });
    const turnover = 8000 + 12000;
    expect(c.nseTxn).toBeCloseTo(0.000030699 * turnover, 9);
    expect(c.sebi).toBeCloseTo(0.000001 * turnover, 9);
  });
});

describe("roundTripCost — GST base excludes STT and stamp duty", () => {
  it("GST = 18% of (brokerage + NSE + SEBI), with STT and stamp NOT in the base", () => {
    const c = roundTripCost({ buyValue: 8000, sellValue: 12000 });
    const gstBase = c.brokerage + c.nseTxn + c.sebi; // STT + stamp deliberately excluded
    expect(c.gst).toBeCloseTo(0.18 * gstBase, 9);
    // Prove STT/stamp are NOT in the base: 18% of (base + STT + stamp) would be larger.
    expect(c.gst).not.toBeCloseTo(0.18 * (gstBase + c.stt + c.stamp), 6);
  });
});
