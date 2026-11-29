// F5 — the futures cost schedule (TDD: written BEFORE impl).
//
// tradeCost("FUT", side, entry, exit, qty, dates?) is the Angel One NFO futures round-trip cost,
// from dated constants (docs/research/2026-11-28-algo/06-futures.md §3). The golden figure is 06's
// worked example: 1 NIFTY lot (65 units) bought and sold at 25,699.30 ≈ ₹991.92.
// The legacy tradeCost(side, …) (equity intraday) must be unchanged.

import { describe, it, expect } from "bun:test";
import {
  FUTURES_COST_SCHEDULES,
  futuresScheduleFor,
  roundTripCost,
  tradeCost,
  type FuturesCostBreakdown,
} from "../../src/backtest/costs.ts";

describe("futures cost schedule — 06 §3 golden round trip (1 NIFTY lot @ 25,699.30)", () => {
  const c = tradeCost("FUT", "LONG", 25_699.3, 25_699.3, 65, { entry: "2026-11-27", exit: "2026-11-27" }) as FuturesCostBreakdown;
  // Notional per side 16,70,454.50; turnover 33,40,909.
  it("brokerage is a flat ₹20 per executed order (₹40)", () => expect(c.brokerage).toBeCloseTo(40, 9));
  it("STT is 0.05% of the sell side (₹835.23)", () => expect(c.stt).toBeCloseTo(835.22725, 6));
  it("NSE transaction charge is ₹182.99/cr of turnover (₹61.14)", () => expect(c.nseTxn).toBeCloseTo(61.1352935, 6));
  it("IPFT is ₹0.01/cr of turnover (₹0.0033)", () => expect(c.ipft).toBeCloseTo(0.003340909, 8));
  it("SEBI fee is ₹10/cr of turnover (₹3.34)", () => expect(c.sebi).toBeCloseTo(3.340909, 6));
  it("stamp duty is 0.002% of the buy side (₹33.41)", () => expect(c.stamp).toBeCloseTo(33.40909, 6));
  it("GST is 18% of brokerage + exchange (incl. IPFT) + SEBI (₹18.81)", () =>
    expect(c.gst).toBeCloseTo(0.18 * (40 + 61.1352935 + 0.003340909 + 3.340909), 6));
  it("total ≈ ₹991.92, the figure 06 §3 quotes", () => {
    expect(c.total.toFixed(2)).toBe("991.92");
    expect(c.total).toBeCloseTo(c.brokerage + c.stt + c.nseTxn + c.ipft + c.sebi + c.stamp + c.gst, 9);
  });
  it("reports which dated schedule applied", () => {
    expect(c.scheduleFrom).toBe("2026-04-01");
    expect(c.covered).toBe(true);
  });
});

describe("futures cost schedule — sides and dates", () => {
  it("a SHORT pays STT on its entry sell and stamp on its exit buy", () => {
    const s = tradeCost("FUT", "SHORT", 26_000, 25_900, 65, { entry: "2026-11-27", exit: "2026-11-27" }) as FuturesCostBreakdown;
    expect(s.stt).toBeCloseTo(0.0005 * 26_000 * 65, 6);
    expect(s.stamp).toBeCloseTo(0.00002 * 25_900 * 65, 6);
  });
  it("STT was 0.02% before 1 Apr 2026 (the sell leg's date decides)", () => {
    const pre = tradeCost("FUT", "LONG", 25_000, 25_000, 65, { entry: "2026-03-30", exit: "2026-03-31" }) as FuturesCostBreakdown;
    expect(pre.stt).toBeCloseTo(0.0002 * 25_000 * 65, 6);
    // Bought before, sold on 1 Apr → the new rate on the sell.
    const across = tradeCost("FUT", "LONG", 25_000, 25_000, 65, { entry: "2026-03-31", exit: "2026-04-01" }) as FuturesCostBreakdown;
    expect(across.stt).toBeCloseTo(0.0005 * 25_000 * 65, 6);
  });
  it("a date before the earliest researched schedule is flagged not covered", () => {
    const old = tradeCost("FUT", "LONG", 25_000, 25_000, 65, { entry: "2025-12-01", exit: "2025-12-01" }) as FuturesCostBreakdown;
    expect(old.covered).toBe(false);
    expect(futuresScheduleFor("2025-12-01").covered).toBe(false);
    expect(futuresScheduleFor("2026-12-01").schedule.effectiveFrom).toBe("2026-04-01");
  });
  it("without dates the latest schedule applies", () => {
    const c = tradeCost("FUT", "LONG", 25_699.3, 25_699.3, 65) as FuturesCostBreakdown;
    expect(c.total.toFixed(2)).toBe("991.92");
  });
  it("every schedule carries a source note and the list is sorted by date", () => {
    for (const s of FUTURES_COST_SCHEDULES) expect(s.source.length).toBeGreaterThan(10);
    const dates = FUTURES_COST_SCHEDULES.map((s) => s.effectiveFrom);
    expect([...dates].sort()).toEqual(dates);
  });
});

describe("equity cost path is unchanged", () => {
  it("tradeCost(side, …) is still the equity intraday schedule", () => {
    expect(tradeCost("LONG", 1000, 1000, 10).total).toBeCloseTo(roundTripCost({ buyValue: 10_000, sellValue: 10_000 }).total, 12);
  });
  it('tradeCost("EQ", side, …) is the same equity figure', () => {
    expect(tradeCost("EQ", "SHORT", 1000, 990, 10).total).toBe(tradeCost("SHORT", 1000, 990, 10).total);
  });
});
