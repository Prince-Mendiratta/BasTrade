// Wave 2 F2 — step 13 for FUT: the three leverage gates (pure, deterministic).
// Written BEFORE implementation (TDD: red → green).
//
//   margin_unavailable  marginPerLot missing / non-positive / stale, or an open FUT has no capitalCharge
//   insufficient_margin lots × marginPerLot × (1 + buffer) > futMarginBudget − Σ capitalCharge(open FUT)
//                       (buffer = futCarryMarginBufferPct for NRML, 0 for MIS)
//   insufficient_capital the same margin charge > totalCapital − deployedCapital (confirmed capital)
//   notional_cap        Σ qty × entry(open FUT) + lots × lotSize × LTP > futLeverageCap × totalCapital
//   risk_per_trade      lots × lotSize × stopDistance > maxRiskPerTrade
//                       (NRML: per unit = max(stop distance, futOvernightGapPct of LTP))
//   risk_budget         (riskBudgetMode "daily", the default)
//                       max(0, −realizedPnl) + Σ riskAtStop(open) + this risk > maxDailyLoss
//
// Worked examples follow docs/research/2026-11-28-algo/06-futures.md (NIFTY lot 65, ≈ ₹1.9L
// margin per lot, a 1% stop ≈ ₹16.7k per lot).

import { describe, it, expect } from "bun:test";
import type { Decision, OpenPosition } from "../../src/engine/types.ts";
import { NOW, openEq, openFut, reason, runFut } from "./../helpers/futures.ts";

function placed(d: Decision) {
  if (d.type !== "PLACE") throw new Error(`expected PLACE, got ${d.type === "SKIP" ? `SKIP ${d.reason}` : d.type}`);
  return d.order;
}

/** An open BANKNIFTY future: a different underlying, so it never trips position_exists. */
function openBank(over: Partial<OpenPosition> = {}): OpenPosition {
  return openFut({
    symbol: "BANKNIFTY1!",
    underlying: "BANKNIFTY",
    qty: 30,
    entryPrice: 57_000,
    slPrice: 56_430,
    targetPrice: 58_140,
    lotSize: 30,
    capitalCharge: 190_000,
    riskAtStop: 17_100,
    ...over,
  });
}

describe("worked examples — 1 lot of NIFTY at 25,700 (lot 65, tick 0.10)", () => {
  it("1% stop: 257 points → ₹16,705 at stop; notional ₹16,70,500; margin ₹1,90,000", () => {
    const o = placed(runFut());
    expect(o.qty).toBe(65);
    expect(o.riskAtStop).toBe(16_705);
    expect(o.capitalCharge).toBe(190_000);
    expect(65 * 25_700).toBe(1_670_500);
  });

  it("60-point stop: ₹3,900 at stop (65 × 60)", () => {
    const o = placed(runFut({ config: { exitMode: "points", slPoints: 60, targetPoints: 120 } }));
    expect(o.riskAtStop).toBe(3_900);
  });

  it("NRML 60-point stop with a 1% overnight gap allowance: the gap dominates → ₹16,705", () => {
    const o = placed(
      runFut({ config: { product: "NRML", exitMode: "points", slPoints: 60, targetPoints: 120 } }),
    );
    expect(o.riskAtStop).toBe(16_705);
  });

  it("NRML margin carries the 10% carry buffer → ₹2,09,000", () => {
    const o = placed(runFut({ config: { product: "NRML" } }));
    expect(o.capitalCharge).toBeCloseTo(209_000, 6);
  });

  it("NRML with a 1.5% gap allowance and a 1% stop: 385.5 points → ₹25,057.50", () => {
    const o = placed(
      runFut({ config: { product: "NRML" }, settings: { futOvernightGapPct: 1.5, maxRiskPerTrade: 30_000 } }),
    );
    expect(o.riskAtStop).toBeCloseTo(25_057.5, 6);
  });

  it("2 lots at a 1% stop risk ₹33,410 > ₹20,000 per trade; the same 2 lots at 60 points risk ₹7,800", () => {
    expect(reason(runFut({ config: { lots: 2 }, settings: { futLeverageCap: 4 } }))).toBe("risk_per_trade");
    const o = placed(
      runFut({
        config: { lots: 2, exitMode: "points", slPoints: 60, targetPoints: 120 },
        settings: { futLeverageCap: 4 },
      }),
    );
    expect(o.qty).toBe(130);
    expect(o.riskAtStop).toBe(7_800);
    expect(o.capitalCharge).toBe(380_000);
  });

  it("a short risks the same ₹ as a long", () => {
    expect(placed(runFut({ signal: { action: "SELL" } })).riskAtStop).toBe(16_705);
  });
});

describe("margin_unavailable — fail closed on missing / stale margin data", () => {
  it("no marginPerLot", () => {
    expect(reason(runFut({ instrument: { marginPerLot: undefined } }))).toBe("margin_unavailable");
  });
  it("zero / NaN marginPerLot", () => {
    expect(reason(runFut({ instrument: { marginPerLot: 0 } }))).toBe("margin_unavailable");
    expect(reason(runFut({ instrument: { marginPerLot: NaN } }))).toBe("margin_unavailable");
  });
  it("no marginAsOf (freshness unknown)", () => {
    expect(reason(runFut({ instrument: { marginAsOf: undefined } }))).toBe("margin_unavailable");
  });
  it("older than futMarginMaxAgeS", () => {
    expect(reason(runFut({ instrument: { marginAsOf: NOW.getTime() - 601_000 } }))).toBe("margin_unavailable");
    expect(runFut({ instrument: { marginAsOf: NOW.getTime() - 600_000 } }).type).toBe("PLACE");
  });
  it("the max age defaults to 600 s", () => {
    const s = { futMarginMaxAgeS: undefined };
    expect(reason(runFut({ settings: s, instrument: { marginAsOf: NOW.getTime() - 601_000 } }))).toBe(
      "margin_unavailable",
    );
    expect(runFut({ settings: s, instrument: { marginAsOf: NOW.getTime() - 600_000 } }).type).toBe("PLACE");
  });
  it("an open FUT with no capitalCharge makes margin in use unknown", () => {
    expect(reason(runFut({ open: [openBank({ capitalCharge: undefined })], settings: { futLeverageCap: 4 } }))).toBe(
      "margin_unavailable",
    );
    expect(reason(runFut({ open: [openBank({ capitalCharge: NaN })], settings: { futLeverageCap: 4 } }))).toBe(
      "margin_unavailable",
    );
  });
  it("an open EQ position needs no capitalCharge", () => {
    expect(runFut({ open: [openEq()] }).type).toBe("PLACE");
  });
});

describe("insufficient_margin — the futures margin budget", () => {
  it("open FUT margin is subtracted from the budget", () => {
    // Budget 3L − 1.9L in use = 1.1L < 1.9L.
    const d = runFut({ settings: { futMarginBudget: 300_000, futLeverageCap: 4 }, open: [openBank()] });
    expect(reason(d)).toBe("insufficient_margin");
  });
  it("an exact fit places", () => {
    const d = runFut({ settings: { futMarginBudget: 380_000, futLeverageCap: 4 }, open: [openBank()] });
    expect(d.type).toBe("PLACE");
  });
  it("NRML includes the carry buffer: ₹2,09,000 does not fit ₹2,00,000; MIS ₹1,90,000 does", () => {
    expect(reason(runFut({ config: { product: "NRML" }, settings: { futMarginBudget: 200_000 } }))).toBe(
      "insufficient_margin",
    );
    expect(runFut({ settings: { futMarginBudget: 200_000 } }).type).toBe("PLACE");
  });
  it("scales with lots", () => {
    const d = runFut({
      config: { lots: 2, exitMode: "points", slPoints: 60, targetPoints: 120 },
      settings: { futMarginBudget: 379_999, futLeverageCap: 4 },
    });
    expect(reason(d)).toBe("insufficient_margin");
  });
  it("equity positions do not use the futures margin budget", () => {
    const eq = openEq("RELIANCE", { capitalCharge: 900_000, riskAtStop: 250 });
    expect(runFut({ settings: { futMarginBudget: 190_000 }, open: [eq] }).type).toBe("PLACE");
  });
});

describe("insufficient_capital — the margin charge must fit the confirmed capital", () => {
  it("remaining capital 1.8L < 1.9L margin", () => {
    expect(reason(runFut({ day: { deployedCapital: 820_000 } }))).toBe("insufficient_capital");
  });
  it("an exact fit places", () => {
    expect(runFut({ day: { deployedCapital: 810_000 } }).type).toBe("PLACE");
  });
  it("the notional (₹16.7L) is NOT charged against capital — the margin is", () => {
    expect(runFut({ settings: { totalCapital: 900_000, futLeverageCap: 2 } }).type).toBe("PLACE");
  });
});

describe("notional_cap — Σ FUT notional ≤ futLeverageCap × confirmed capital", () => {
  it("1× of ₹10L cannot hold ₹16.7L of NIFTY", () => {
    expect(reason(runFut({ settings: { futLeverageCap: 1 } }))).toBe("notional_cap");
  });
  it("an exact fit places", () => {
    expect(runFut({ settings: { futLeverageCap: 1, totalCapital: 1_670_500 } }).type).toBe("PLACE");
  });
  it("open FUT notional (qty × entry) counts: 17.1L + 16.7L > 2 × 10L", () => {
    expect(reason(runFut({ open: [openBank()] }))).toBe("notional_cap");
    expect(runFut({ open: [openBank()], settings: { futLeverageCap: 3.4 } }).type).toBe("PLACE");
  });
  it("equity notional does not count", () => {
    const eq = openEq("RELIANCE", { qty: 1000, entryPrice: 2500, riskAtStop: 250 });
    expect(runFut({ open: [eq] }).type).toBe("PLACE");
  });
  it("an open FUT with no usable entry price (a pending row) fails closed", () => {
    expect(reason(runFut({ open: [openBank({ entryPrice: 0 })], settings: { futLeverageCap: 4 } }))).toBe(
      "notional_cap",
    );
  });
});

describe("risk_per_trade — ₹ loss at the stop for one trade", () => {
  it("₹16,705 > ₹16,704 skips; an exact fit places", () => {
    expect(reason(runFut({ settings: { maxRiskPerTrade: 16_704 } }))).toBe("risk_per_trade");
    expect(runFut({ settings: { maxRiskPerTrade: 16_705 } }).type).toBe("PLACE");
  });
  it("a points stop is measured in points", () => {
    const pts = { exitMode: "points" as const, slPoints: 60, targetPoints: 120 };
    expect(reason(runFut({ config: pts, settings: { maxRiskPerTrade: 3_899 } }))).toBe("risk_per_trade");
    expect(runFut({ config: pts, settings: { maxRiskPerTrade: 3_900 } }).type).toBe("PLACE");
  });
  it("NRML uses the overnight gap allowance when it exceeds the stop", () => {
    const pts = { product: "NRML" as const, exitMode: "points" as const, slPoints: 60, targetPoints: 120 };
    expect(reason(runFut({ config: pts, settings: { maxRiskPerTrade: 10_000 } }))).toBe("risk_per_trade");
    expect(runFut({ config: pts, settings: { maxRiskPerTrade: 10_000, futOvernightGapPct: 0 } }).type).toBe("PLACE");
  });
});

describe("risk_budget — realised loss + open risk + this risk ≤ maxDailyLoss", () => {
  it("₹30,000 lost + ₹17,100 open + ₹16,705 > ₹50,000", () => {
    const d = runFut({ day: { realizedPnl: -30_000 }, open: [openBank()], settings: { futLeverageCap: 4 } });
    expect(reason(d)).toBe("risk_budget");
  });
  it("without the open risk it fits: 30,000 + 16,705 ≤ 50,000", () => {
    expect(runFut({ day: { realizedPnl: -30_000 } }).type).toBe("PLACE");
  });
  it("an exact fit places", () => {
    expect(runFut({ settings: { maxDailyLoss: 16_705 } }).type).toBe("PLACE");
    expect(reason(runFut({ settings: { maxDailyLoss: 16_704 } }))).toBe("risk_budget");
  });
  it("a realised profit does not enlarge the budget", () => {
    const big = openBank({ riskAtStop: 40_000 });
    const d = runFut({ day: { realizedPnl: 20_000 }, open: [big], settings: { futLeverageCap: 4 } });
    expect(reason(d)).toBe("risk_budget");
  });
  it("equity open risk counts too; without riskAtStop it is derived as qty × |entry − stop|", () => {
    // 10 × |2500 − 2475| = 250 → 33,050 + 250 + 16,705 = 50,005 > 50,000.
    const d = runFut({ day: { realizedPnl: -33_050 }, open: [openEq()] });
    expect(reason(d)).toBe("risk_budget");
    expect(runFut({ day: { realizedPnl: -33_045 }, open: [openEq()] }).type).toBe("PLACE");
  });
  it("an open position whose risk cannot be known (pending: no stop yet) fails closed", () => {
    const pending = openEq("TCS", { entryPrice: 0, slPrice: 0, targetPrice: 0 });
    expect(reason(runFut({ open: [pending] }))).toBe("risk_budget");
  });
  it("riskBudgetMode off skips this gate only", () => {
    const d = runFut({
      settings: { riskBudgetMode: "off" },
      day: { realizedPnl: -45_000 },
      open: [openEq("TCS", { entryPrice: 0, slPrice: 0, targetPrice: 0 })],
    });
    expect(d.type).toBe("PLACE");
  });
  it("the existing realised-loss halt still wins (step 11)", () => {
    expect(reason(runFut({ day: { halted: true, realizedPnl: -60_000 } }))).toBe("daily_loss_halt");
  });
});

describe("leverage gate precedence", () => {
  it("margin_unavailable → insufficient_margin → insufficient_capital → notional_cap → risk_per_trade → risk_budget", () => {
    const all = {
      instrument: { marginPerLot: undefined },
      settings: { futMarginBudget: 1, futLeverageCap: 0.1, maxRiskPerTrade: 1, maxDailyLoss: 1 },
      day: { deployedCapital: 1_000_000 },
    };
    expect(reason(runFut(all))).toBe("margin_unavailable");
    expect(reason(runFut({ ...all, instrument: {} }))).toBe("insufficient_margin");
    expect(reason(runFut({ ...all, instrument: {}, settings: { ...all.settings, futMarginBudget: 500_000 } }))).toBe(
      "insufficient_capital",
    );
    expect(
      reason(runFut({ instrument: {}, settings: { ...all.settings, futMarginBudget: 500_000 } })),
    ).toBe("notional_cap");
    expect(
      reason(runFut({ instrument: {}, settings: { ...all.settings, futMarginBudget: 500_000, futLeverageCap: 2 } })),
    ).toBe("risk_per_trade");
    expect(
      reason(
        runFut({
          instrument: {},
          settings: { ...all.settings, futMarginBudget: 500_000, futLeverageCap: 2, maxRiskPerTrade: 20_000 },
        }),
      ),
    ).toBe("risk_budget");
  });

  it("the leverage gates run after the band guard", () => {
    expect(reason(runFut({ market: { ltp: 27_000 }, instrument: { marginPerLot: undefined } }))).toBe(
      "outside_price_band",
    );
  });
});
