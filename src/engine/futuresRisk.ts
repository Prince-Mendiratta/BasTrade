// Wave 2 F2 — the futures leverage gates: step 13 of the gauntlet for a FUT symbol. Pure and
// deterministic: every input arrives as an argument (margin per lot is fetched and cached by the
// CALLER, off the hot path). The broker's own margin rejection remains the final backstop.
//
// Order (an earlier gate shadows every later one):
//   1 margin_unavailable   the margin figure is missing / stale / future-dated / implausible, or
//                          margin in use is unknown
//   2 insufficient_margin  charge > futMarginBudget − Σ capitalCharge(open FUT)
//   3 insufficient_capital totalCapital not finite > 0, deployedCapital not finite ≥ 0, or
//                          charge > totalCapital − deployedCapital (the confirmed capital)
//   4 notional_cap         Σ notional(open FUT) + this notional > futLeverageCap × totalCapital
//   5 risk_per_trade       this risk at the stop > maxRiskPerTrade
//   6 risk_budget          max(0, −realizedPnl) + Σ riskAtStop(open) + this risk > maxDailyLoss
//                          (only when riskBudgetMode is "daily", the default)
// Data availability first, then the broker's hard constraint (margin), then the trader's dials.
//
// `openPositions` is whatever the caller passes (today: open + pending rows of BOTH lanes), so the
// sums can only over-count — the safe direction.

import type { DayState, EngineSettings, InstrumentContext, OpenPosition, SkipReason } from "./types.ts";
import { isFutPosition, marginUsable, openRiskOf, type FuturesSizing } from "./futures.ts";
import { pointValueOf } from "../market/segment.ts";

export function futuresRiskGate(
  sizing: FuturesSizing,
  inst: InstrumentContext,
  s: EngineSettings,
  open: readonly OpenPosition[],
  day: DayState,
  now: Date,
): SkipReason | null {
  const openFut = open.filter(isFutPosition);

  // 1. Margin data: a usable, fresh marginPerLot, and a known charge on every open future.
  if (!marginUsable(inst, s, now, sizing.lotNotional) || !Number.isFinite(sizing.capitalCharge)) {
    return "margin_unavailable";
  }
  let marginInUse = 0;
  for (const p of openFut) {
    if (typeof p.capitalCharge !== "number" || !Number.isFinite(p.capitalCharge) || p.capitalCharge < 0) {
      return "margin_unavailable";
    }
    marginInUse += p.capitalCharge;
  }

  // 2. Futures margin budget.
  if (sizing.capitalCharge > (s.futMarginBudget as number) - marginInUse) return "insufficient_margin";

  // 3. The margin is what the entry deploys against the morning-confirmed capital. A NaN capital
  //    would make every comparison below false (i.e. PASS), so both inputs must be sane first.
  //    (The EQ path keeps its pre-F2 behaviour; this is FUT only.)
  const capitalSane =
    Number.isFinite(s.totalCapital) && s.totalCapital > 0 &&
    Number.isFinite(day.deployedCapital) && day.deployedCapital >= 0;
  if (!capitalSane || sizing.capitalCharge > s.totalCapital - day.deployedCapital) return "insufficient_capital";

  // 4. Leverage cap on notional. Open futures are valued at ENTRY (qty × entryPrice × pointValue —
  //    MCX M1; absent = 1), not marked to market — deterministic and backtestable; F4 may switch to
  //    MTM. An open future with no usable entry price (e.g. a pending row) has an unknown notional →
  //    fail closed.
  let openNotional = 0;
  for (const p of openFut) {
    const pv = pointValueOf(p); // null = an open future of UNKNOWN value (MCX without its pair) → fail closed
    if (pv === null || !(p.entryPrice > 0) || !(p.qty > 0) || !Number.isFinite(p.entryPrice * p.qty)) return "notional_cap";
    openNotional += p.qty * p.entryPrice * pv;
  }
  if (openNotional + sizing.notional > (s.futLeverageCap as number) * s.totalCapital) return "notional_cap";

  // 5. ₹ risk at the stop for this trade.
  if (!Number.isFinite(sizing.riskAtStop) || sizing.riskAtStop > (s.maxRiskPerTrade as number)) {
    return "risk_per_trade";
  }

  // 6. Daily ₹ risk budget across every open position (equity included).
  if ((s.riskBudgetMode ?? "daily") === "daily") {
    let openRisk = 0;
    for (const p of open) {
      const r = openRiskOf(p);
      if (r === null) return "risk_budget"; // unknown risk on an open position → fail closed
      openRisk += r;
    }
    const lostToday = Math.max(0, -day.realizedPnl);
    if (!Number.isFinite(lostToday) || lostToday + openRisk + sizing.riskAtStop > s.maxDailyLoss) {
      return "risk_budget";
    }
  }

  return null;
}
