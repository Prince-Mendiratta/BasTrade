// Render + interaction tests for the Strategy report UI: the filter bar and the
// grouped strategy table with its CSV download button. Both are presentational
// (they take props / callbacks), so they render synchronously with no network.

import { describe, it, expect, vi } from "vitest";
import { render, screen, within, fireEvent } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { ReportFilterBar } from "@/components/reports/report-filter-bar";
import { StrategyTable } from "@/components/reports/strategy-table";
import type { CoreStrategyRow, ReportFilters } from "@/server/core-data";

const ROWS: CoreStrategyRow[] = [
  {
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
  },
  {
    symbol: "INFY",
    strategyId: null,
    mode: "paper",
    side: "LONG",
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

describe("StrategyTable", () => {
  it("renders one row per (symbol × strategy × mode) with win-rate and P&L", () => {
    render(<StrategyTable rows={ROWS} onDownloadCsv={() => {}} />);
    const table = screen.getByRole("table", { name: /strategy report/i });
    const rel = within(table).getByText("RELIANCE").closest("tr")!;
    expect(within(rel).getByText("ema-cross")).toBeInTheDocument();
    expect(within(rel).getByText("live")).toBeInTheDocument();
    expect(within(rel).getByText("10")).toBeInTheDocument();
    // 60% win-rate; ₹1,200 appears twice (gross == net in v1).
    expect(within(rel).getByText(/60(\.0)?%/)).toBeInTheDocument();
    expect(within(rel).getAllByText(/1,200/).length).toBeGreaterThanOrEqual(1);
  });

  it("labels the null-strategy bucket as 'default'", () => {
    render(<StrategyTable rows={ROWS} onDownloadCsv={() => {}} />);
    const table = screen.getByRole("table", { name: /strategy report/i });
    const infy = within(table).getByText("INFY").closest("tr")!;
    expect(within(infy).getByText("default")).toBeInTheDocument();
  });

  it("fires onDownloadCsv when the CSV button is clicked", async () => {
    const onDownloadCsv = vi.fn();
    render(<StrategyTable rows={ROWS} onDownloadCsv={onDownloadCsv} />);
    await userEvent.click(screen.getByRole("button", { name: /csv/i }));
    expect(onDownloadCsv).toHaveBeenCalledTimes(1);
  });

  it("shows an empty state when there are no rows", () => {
    render(<StrategyTable rows={[]} onDownloadCsv={() => {}} />);
    expect(screen.getByText(/no trades/i)).toBeInTheDocument();
  });

  it("warns that totals blend paper + live when rows span both lanes", () => {
    // ROWS has one live + one paper row → the Total row mixes simulated + real.
    render(<StrategyTable rows={ROWS} onDownloadCsv={() => {}} />);
    expect(screen.getByText(/blend paper \+ live/i)).toBeInTheDocument();
  });

  it("does NOT show the blend caveat for a single-lane view", () => {
    const liveOnly = ROWS.filter((r) => r.mode === "live");
    render(<StrategyTable rows={liveOnly} onDownloadCsv={() => {}} />);
    expect(screen.queryByText(/blend paper \+ live/i)).toBeNull();
  });

  it("renders the paper/live lane Badge with neutral (not P&L) colours", () => {
    render(<StrategyTable rows={ROWS} onDownloadCsv={() => {}} />);
    const table = screen.getByRole("table", { name: /strategy report/i });
    // The lane badge must not borrow the profit/loss tokens (red on a 'live'
    // row reads like an error; green overloads P&L semantics).
    const liveBadge = within(table).getByText("live");
    expect(liveBadge.className).not.toMatch(/text-loss|text-profit/);
    const paperBadge = within(table).getByText("paper");
    expect(paperBadge.className).not.toMatch(/text-loss|text-profit/);
  });

  it("renders in dark theme", () => {
    document.documentElement.classList.add("dark");
    render(<StrategyTable rows={ROWS} onDownloadCsv={() => {}} />);
    expect(screen.getByText("RELIANCE")).toBeInTheDocument();
    document.documentElement.classList.remove("dark");
  });
});

describe("ReportFilterBar", () => {
  const BASE: ReportFilters = { from: "2026-06-01", to: "2026-06-14" };

  it("emits the new date when the From date changes", async () => {
    const onChange = vi.fn();
    render(
      <ReportFilterBar value={BASE} symbols={["RELIANCE", "INFY"]} onChange={onChange} />,
    );
    const from = screen.getByLabelText(/from/i);
    // A controlled type=date input takes a full valid value atomically.
    fireEvent.change(from, { target: { value: "2026-06-05" } });
    // The bar merges the change onto the existing filters.
    expect(onChange).toHaveBeenLastCalledWith(
      expect.objectContaining({ from: "2026-06-05", to: "2026-06-14" }),
    );
  });

  it("emits a mode filter when a mode toggle is chosen", async () => {
    const onChange = vi.fn();
    render(<ReportFilterBar value={BASE} symbols={["RELIANCE"]} onChange={onChange} />);
    await userEvent.click(screen.getByRole("radio", { name: /live/i }));
    expect(onChange).toHaveBeenLastCalledWith(
      expect.objectContaining({ mode: "live" }),
    );
  });

  it("reflects the active mode from props", () => {
    render(
      <ReportFilterBar
        value={{ ...BASE, mode: "paper" }}
        symbols={["RELIANCE"]}
        onChange={() => {}}
      />,
    );
    expect(screen.getByRole("radio", { name: /paper/i })).toHaveAttribute(
      "data-state",
      "on",
    );
  });
});
