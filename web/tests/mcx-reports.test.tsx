// MCX M8 — Reports: a Market column (NSE / NSE F&O / MCX) and a Market filter that reaches the core as
// `exchange`; MCX symbols read as their ticker.

import { describe, it, expect, vi } from "vitest";
import { render, screen, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { ReportFilterBar } from "@/components/reports/report-filter-bar";
import { StrategyTable } from "@/components/reports/strategy-table";
import { FuturesReport } from "@/components/reports/futures-report";
import type { CoreStrategyRow } from "@/server/core-data";

const ROW: CoreStrategyRow = {
  symbol: "RELIANCE", exchange: "NSE", strategyId: null, mode: "paper", side: "LONG", trades: 2, wins: 1, losses: 1, winRate: 0.5,
  grossPnl: 100, netPnl: 100, avgWin: 200, avgLoss: -100, maxDrawdown: 100, avgTimeInTradeSec: 600, exposureRupees: 50_000,
};

describe("Reports — the market", () => {
  it("the strategy table names each row's market; an MCX key reads as its ticker", () => {
    render(
      <StrategyTable
        rows={[ROW, { ...ROW, symbol: "MCX:GOLDM1!", exchange: "MCX", exposureRupees: null }, { ...ROW, symbol: "NIFTY1!", exchange: "NFO" }]}
        onDownloadCsv={() => {}}
      />,
    );
    const table = screen.getByRole("table");
    expect(within(within(table).getByText("GOLDM1!").closest("tr")!).getByText("MCX")).toBeInTheDocument();
    expect(within(within(table).getByText("NIFTY1!").closest("tr")!).getByText("NSE F&O")).toBeInTheDocument();
    expect(within(within(table).getByText("RELIANCE").closest("tr")!).getByText("NSE")).toBeInTheDocument();
  });

  it("an older core's row without exchange: MCX from the key, else NSE", () => {
    const { exchange: _e, ...old } = ROW;
    render(<StrategyTable rows={[{ ...old, symbol: "MCX:CRUDEOIL1!" }]} onDownloadCsv={() => {}} />);
    expect(within(screen.getByText("CRUDEOIL1!").closest("tr")!).getByText("MCX")).toBeInTheDocument();
  });

  it("the Market filter emits exchange MCX, and All clears it", async () => {
    const onChange = vi.fn();
    const { rerender } = render(<ReportFilterBar value={{}} symbols={["MCX:CRUDEOIL1!"]} onChange={onChange} />);
    await userEvent.click(screen.getByRole("radio", { name: "MCX commodities" }));
    expect(onChange).toHaveBeenLastCalledWith({ exchange: "MCX" });
    rerender(<ReportFilterBar value={{ exchange: "MCX" }} symbols={["MCX:CRUDEOIL1!"]} onChange={onChange} />);
    expect(screen.getByRole("radio", { name: "MCX commodities" })).toHaveAttribute("data-state", "on");
    await userEvent.click(screen.getByRole("radio", { name: "All markets" }));
    expect(onChange).toHaveBeenLastCalledWith({});
  });

  it("the futures report names the market of each contract", () => {
    render(
      <FuturesReport
        report={{
          rows: [{ underlying: "CRUDEOIL", exchange: "MCX", contract: "CRUDEOIL18DEC26FUT", expiry: "2026-12-18", mode: "paper", trades: 1, wins: 1, losses: 0, lots: 1, grossPnl: 3000, pointsPnl: 30 }],
          byUnderlying: [{ underlying: "CRUDEOIL", exchange: "MCX", trades: 1, wins: 1, losses: 0, lots: 1, grossPnl: 3000, pointsPnl: 30 }],
        }}
      />,
    );
    expect(within(screen.getByText("CRUDEOIL18DEC26FUT").closest("tr")!).getByText("MCX")).toBeInTheDocument();
    expect(screen.getByText("CRUDEOIL futures (MCX)")).toBeInTheDocument();
  });
});
