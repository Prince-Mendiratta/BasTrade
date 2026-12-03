// MCX M9a — the MCX commodity-futures cost schedule (dated, sourced) and costsMcx(round trip).
//
// The worked round trips are 09-mcx.md §7 (prices read 3 Dec 2026 ≈ 17:45 IST) and
// 02-angel-tradingview-mcx.md §7. Every figure is 1 lot, bought and sold at the same price, so
// the notional per side is price × ₹ per 1.0 move per lot (TradingView's `pointvalue`).

import { describe, it, expect } from "bun:test";
import { MCX_COST_SCHEDULES, costsMcx, mcxScheduleFor } from "../../src/backtest/mcxCosts.ts";

/** One lot, flat round trip (entry = exit), long. */
const flat = (price: number, rupeesPerPoint: number, date = "2026-12-03") =>
  costsMcx({ side: "LONG", entryPrice: price, exitPrice: price, rupeesPerPoint, dates: { entry: date, exit: date } });

describe("MCX cost schedule (09-mcx.md §7; 02 §7)", () => {
  it("is dated and sourced: ₹20/order, CTT 0.01% sell (non-agri), MCX 0.0021% both sides, SEBI ₹10/cr, stamp 0.002% buy, GST 18%", () => {
    const s = mcxScheduleFor("2026-12-03");
    expect(s.covered).toBe(true);
    expect(s.schedule).toMatchObject({
      effectiveFrom: "2024-10-01",
      brokeragePerOrder: 20,
      cttSellRate: 0.0001,
      mcxTxnRate: 0.000021,
      sebiRate: 0.000001,
      stampBuyRate: 0.00002,
      gstRate: 0.18,
    });
    expect(s.schedule.source).toContain("09-mcx.md §7");
    for (const row of MCX_COST_SCHEDULES) expect(row.source.length).toBeGreaterThan(0);
  });

  it("a date before the earliest researched schedule uses it but says covered: false", () => {
    const s = mcxScheduleFor("2024-09-30");
    expect(s.covered).toBe(false);
    expect(s.schedule.effectiveFrom).toBe("2024-10-01");
    expect(flat(7975, 100, "2024-09-30").covered).toBe(false);
  });
});

describe("costsMcx reproduces 09's worked round trips (within rounding)", () => {
  it("CRUDEOIL 1 lot at ₹7,975/bbl (₹100 per point): ≈ ₹184.31", () => {
    const c = flat(7975, 100);
    expect(c.brokerage).toBe(40);
    expect(c.ctt).toBeCloseTo(79.75, 2);
    // 09 prints 33.49 and 1.59: the exact values are 33.495 and 1.595 (its table truncates).
    expect(c.mcxTxn).toBeCloseTo(33.495, 3);
    expect(c.sebi).toBeCloseTo(1.595, 3);
    expect(c.stamp).toBeCloseTo(15.95, 2);
    expect(c.gst).toBeCloseTo(13.52, 2);
    expect(c.total).toBeCloseTo(184.31, 2);
  });

  it("CRUDEOILM 1 lot at ₹7,975/bbl (₹10 per point): ≈ ₹60.91 — brokerage dominates the mini", () => {
    const c = flat(7975, 10);
    expect(c.total).toBeCloseTo(60.91, 2);
    expect(c.brokerage / c.total).toBeGreaterThan(0.6);
  });

  it("GOLDM 1 lot at ₹1,26,950 per 10 g (₹10 per point): ≈ ₹265.45", () => {
    expect(flat(126_950, 10).total).toBeCloseTo(265.45, 2);
  });

  it("02 §7's table: CRUDEOIL ₹7,962 → ₹184.08, GOLD ₹1,29,240 → ₹2,269.09, NATURALGAS ₹324.2 → ₹116.87, ZINC ₹361.3 → ₹357.77", () => {
    expect(flat(7962, 100).total).toBeCloseTo(184.08, 2);
    expect(flat(129_240, 100).total).toBeCloseTo(2269.09, 2);
    expect(flat(324.2, 1250).total).toBeCloseTo(116.87, 2);
    expect(flat(361.3, 5000).total).toBeCloseTo(357.77, 2);
  });
});

describe("costsMcx legs", () => {
  it("LONG: CTT on the exit (sell) leg, stamp on the entry (buy) leg", () => {
    const c = costsMcx({ side: "LONG", entryPrice: 8000, exitPrice: 8100, rupeesPerPoint: 100 });
    expect(c.ctt).toBeCloseTo(0.0001 * 8100 * 100, 6);
    expect(c.stamp).toBeCloseTo(0.00002 * 8000 * 100, 6);
  });

  it("SHORT: CTT on the entry (sell) leg, stamp on the buy-back", () => {
    const c = costsMcx({ side: "SHORT", entryPrice: 8000, exitPrice: 8100, rupeesPerPoint: 100 });
    expect(c.ctt).toBeCloseTo(0.0001 * 8000 * 100, 6);
    expect(c.stamp).toBeCloseTo(0.00002 * 8100 * 100, 6);
  });

  it("transaction and SEBI charges are on both legs; GST is on brokerage + transaction + SEBI only", () => {
    const c = costsMcx({ side: "LONG", entryPrice: 8000, exitPrice: 8100, rupeesPerPoint: 100 });
    const turnover = (8000 + 8100) * 100;
    expect(c.mcxTxn).toBeCloseTo(0.000021 * turnover, 6);
    expect(c.sebi).toBeCloseTo(0.000001 * turnover, 6);
    expect(c.gst).toBeCloseTo(0.18 * (c.brokerage + c.mcxTxn + c.sebi), 6);
    expect(c.total).toBeCloseTo(c.brokerage + c.ctt + c.mcxTxn + c.sebi + c.stamp + c.gst, 9);
  });

  it("brokerage is per executed ORDER, not per lot: 5 lots still pay ₹40", () => {
    expect(costsMcx({ side: "LONG", entryPrice: 7975, exitPrice: 7975, rupeesPerPoint: 5 * 10 }).brokerage).toBe(40);
  });

  it("agri contracts pay no CTT (nonAgri: false)", () => {
    const c = costsMcx({ side: "LONG", entryPrice: 1000, exitPrice: 1000, rupeesPerPoint: 360, nonAgri: false });
    expect(c.ctt).toBe(0);
  });

  it("each leg uses its own date's schedule; scheduleFrom is the sell leg's", () => {
    const c = costsMcx({ side: "LONG", entryPrice: 7975, exitPrice: 7975, rupeesPerPoint: 100, dates: { entry: "2026-12-03", exit: "2026-12-03" } });
    expect(c.scheduleFrom).toBe("2024-10-01");
    expect(c.covered).toBe(true);
  });
});
