// Unit tests for the pure report→chart transforms (web/app/lib/report-charts.ts).
//
// These take the strategy report rows (CoreStrategyRow[]) and derive the series
// each chart renders. They are PURE (no React, no recharts) so the data shaping
// is locked down independently of how it is drawn.

import { describe, test, expect } from "vitest";
import type { CoreStrategyRow } from "@/server/core-data";
import {
  groupLabel,
  pnlByGroupSeries,
  winRateSeries,
  drawdownSeries,
  equityCurveSeries,
  reportTotals,
  spansBothLanes,
} from "@/lib/report-charts";

function row(over: Partial<CoreStrategyRow>): CoreStrategyRow {
  return {
    symbol: "RELIANCE",
    strategyId: "ema-cross",
    mode: "live",
    side: "LONG",
    trades: 10,
    wins: 6,
    losses: 4,
    winRate: 0.6,
    grossPnl: 1200,
    netPnl: 1200,
    avgWin: 300,
    avgLoss: -150,
    maxDrawdown: 450,
    avgTimeInTradeSec: 3600,
    exposureRupees: 290000,
    ...over,
  };
}

describe("groupLabel", () => {
  test("composes symbol · strategy · mode · side", () => {
    expect(groupLabel(row({}))).toBe("RELIANCE · ema-cross · live · long");
    expect(groupLabel(row({ side: "SHORT" }))).toBe("RELIANCE · ema-cross · live · short");
  });
  test("uses 'default' for the null-strategy bucket", () => {
    expect(groupLabel(row({ strategyId: null, mode: "paper" }))).toBe(
      "RELIANCE · default · paper · long",
    );
  });
});

describe("pnlByGroupSeries", () => {
  test("one point per group with the net P&L and a tone flag", () => {
    const rows = [row({ symbol: "A", netPnl: 500 }), row({ symbol: "B", netPnl: -200 })];
    const series = pnlByGroupSeries(rows);
    expect(series).toHaveLength(2);
    expect(series[0]).toMatchObject({ value: 500, tone: "profit" });
    expect(series[1]).toMatchObject({ value: -200, tone: "loss" });
    expect(series[0]!.label).toContain("A");
  });

  test("zero net P&L is flat", () => {
    expect(pnlByGroupSeries([row({ netPnl: 0 })])[0]!.tone).toBe("flat");
  });
});

describe("winRateSeries", () => {
  test("converts the 0..1 winRate to a 0..100 percentage point", () => {
    const series = winRateSeries([row({ winRate: 0.6 }), row({ winRate: 0.25 })]);
    expect(series[0]!.value).toBe(60);
    expect(series[1]!.value).toBe(25);
  });
});

describe("drawdownSeries", () => {
  test("surfaces maxDrawdown per group as a positive magnitude", () => {
    const series = drawdownSeries([row({ maxDrawdown: 450 }), row({ maxDrawdown: 0 })]);
    expect(series[0]!.value).toBe(450);
    expect(series[1]!.value).toBe(0);
  });
});

describe("equityCurveSeries", () => {
  test("accumulates net P&L across groups into a running equity total", () => {
    const rows = [
      row({ symbol: "A", netPnl: 500 }),
      row({ symbol: "B", netPnl: -200 }),
      row({ symbol: "C", netPnl: 300 }),
    ];
    const series = equityCurveSeries(rows);
    expect(series.map((p) => p.equity)).toEqual([500, 300, 600]);
    // Each point also carries the per-group delta for the tooltip.
    expect(series[1]).toMatchObject({ delta: -200, equity: 300 });
  });

  test("is empty for no rows", () => {
    expect(equityCurveSeries([])).toEqual([]);
  });
});

describe("reportTotals", () => {
  test("sums trades and net P&L and computes the blended win-rate", () => {
    const totals = reportTotals([
      row({ trades: 10, wins: 6, netPnl: 1200, grossPnl: 1200 }),
      row({ trades: 4, wins: 1, netPnl: -200, grossPnl: -200 }),
    ]);
    expect(totals.trades).toBe(14);
    expect(totals.netPnl).toBe(1000);
    expect(totals.wins).toBe(7);
    // 7 / 14 = 0.5 → 50%.
    expect(totals.winRatePct).toBe(50);
  });

  test("blended win-rate is 0 when there are no trades", () => {
    expect(reportTotals([]).winRatePct).toBe(0);
    expect(reportTotals([]).trades).toBe(0);
  });
});

describe("spansBothLanes", () => {
  test("true when rows include BOTH a paper and a live group", () => {
    expect(spansBothLanes([row({ mode: "live" }), row({ mode: "paper" })])).toBe(true);
  });

  test("false for a single-lane (or empty) set of rows", () => {
    expect(spansBothLanes([row({ mode: "live" }), row({ mode: "live" })])).toBe(false);
    expect(spansBothLanes([row({ mode: "paper" })])).toBe(false);
    expect(spansBothLanes([])).toBe(false);
  });
});
