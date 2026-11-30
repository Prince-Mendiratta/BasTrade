// Wave 2 F6 — Reports → Futures: by index and by contract; the roll view is a placeholder (F8).

import { describe, it, expect } from "vitest";
import { render, screen, within } from "@testing-library/react";
import { FuturesReport } from "@/components/reports/futures-report";

describe("FuturesReport", () => {
  it("shows each index's total and each contract's row", () => {
    render(
      <FuturesReport
        report={{
          rows: [
            { underlying: "NIFTY", contract: "NIFTY29DEC26FUT", expiry: "2026-12-29", mode: "paper", trades: 2, wins: 1, losses: 1, lots: 4, grossPnl: 33_410, pointsPnl: 257 },
            { underlying: "BANKNIFTY", contract: "BANKNIFTY29DEC26FUT", expiry: "2026-12-29", mode: "live", trades: 1, wins: 0, losses: 1, lots: 1, grossPnl: -3_000, pointsPnl: -100 },
          ],
          byUnderlying: [
            { underlying: "BANKNIFTY", trades: 1, wins: 0, losses: 1, lots: 1, grossPnl: -3_000, pointsPnl: -100 },
            { underlying: "NIFTY", trades: 2, wins: 1, losses: 1, lots: 4, grossPnl: 33_410, pointsPnl: 257 },
          ],
        }}
      />,
    );
    const nifty = screen.getByRole("group", { name: "NIFTY futures" });
    expect(within(nifty).getByText("₹33,410.00")).toBeInTheDocument();
    expect(within(nifty).getByText(/2 trades · 50% won · 4 lots · \+257 pts/)).toBeInTheDocument();
    const row = within(screen.getByRole("table", { name: "Futures by contract" })).getByText("BANKNIFTY29DEC26FUT").closest("tr")!;
    expect(within(row).getByText("LIVE")).toBeInTheDocument();
    expect(within(row).getByText("-₹3,000.00")).toBeInTheDocument();
  });

  it("empty → says so; rolls are a placeholder, not data", () => {
    render(<FuturesReport report={{ rows: [], byUnderlying: [] }} />);
    expect(screen.getByText("No closed futures trades")).toBeInTheDocument();
    const roll = screen.getByRole("note", { name: "Rolled trades" });
    expect(within(roll).getByText(/Not available yet/)).toBeInTheDocument();
    expect(within(roll).queryByRole("table")).toBeNull();
  });
});
