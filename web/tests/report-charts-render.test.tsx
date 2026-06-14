// Render smoke tests for the four Reports charts. Each chart takes already-fetched
// strategy rows and draws a recharts graphic inside the shadcn ChartContainer. We
// only assert the chart mounts (title + an accessible figure) in BOTH themes — the
// data shaping is covered by tests/report-charts.test.ts.

import { describe, it, expect } from "vitest";
import { render, screen } from "@testing-library/react";
import {
  EquityCurveChart,
  PnlByGroupChart,
  WinRateChart,
  DrawdownChart,
} from "@/components/reports/report-charts";
import type { CoreStrategyRow } from "@/server/core-data";

const ROWS: CoreStrategyRow[] = [
  {
    symbol: "RELIANCE",
    strategyId: "ema-cross",
    mode: "live",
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
  },
  {
    symbol: "INFY",
    strategyId: null,
    mode: "paper",
    trades: 4,
    wins: 1,
    losses: 3,
    winRate: 0.25,
    grossPnl: -200,
    netPnl: -200,
    avgWin: 100,
    avgLoss: -100,
    maxDrawdown: 320,
    avgTimeInTradeSec: 1800,
    exposureRupees: 60000,
  },
];

const CHARTS = [
  { name: "Equity curve", Comp: EquityCurveChart, title: /equity curve/i },
  { name: "P&L by group", Comp: PnlByGroupChart, title: /p&l by group/i },
  { name: "Win-rate", Comp: WinRateChart, title: /win[\s-]?rate/i },
  { name: "Drawdown", Comp: DrawdownChart, title: /drawdown/i },
] as const;

describe("Reports charts", () => {
  for (const { name, Comp, title } of CHARTS) {
    it(`${name} renders with rows (light theme)`, () => {
      render(<Comp rows={ROWS} />);
      expect(screen.getByText(title)).toBeInTheDocument();
      // The chart exposes an accessible figure describing its insight.
      expect(screen.getByRole("img", { name: title })).toBeInTheDocument();
    });

    it(`${name} renders in dark theme`, () => {
      document.documentElement.classList.add("dark");
      render(<Comp rows={ROWS} />);
      expect(screen.getByText(title)).toBeInTheDocument();
      document.documentElement.classList.remove("dark");
    });

    it(`${name} shows an empty state with no rows`, () => {
      render(<Comp rows={[]} />);
      expect(screen.getByText(/no data/i)).toBeInTheDocument();
    });
  }
});
