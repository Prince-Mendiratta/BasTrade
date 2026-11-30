// Wave 2 F6 — futures on the Positions screen: contract, lots, points + ₹ P&L, margin held, the
// protection badge, "act by hand", and the lockout by index.

import { describe, it, expect } from "vitest";
import { render, screen, within } from "@testing-library/react";
import { PositionsView } from "@/components/positions/positions-view";
import type { CoreActivePosition, CoreClosedPosition } from "@/server/core-data";

const FUT: CoreActivePosition = {
  symbol: "NIFTY1!", qty: 130, entryPrice: 25_700, slPrice: 25_443, targetPrice: 26_214, product: "MIS", openedAt: "2026-12-01T04:00:00Z", side: "LONG",
  id: 4, status: "open", mode: "paper", kind: "FUT", underlying: "NIFTY", contract: "NIFTY29DEC26FUT", expiry: "2026-12-29", lotSize: 65, lots: 2,
  capitalCharge: 380_000, riskAtStop: 33_410, ltp: 25_800, pnlPoints: 100, pnlRupees: 13_000,
  protection: { state: "stop_working", reason: "stop_working", stopReprices: 0, gapFlattens: 0 },
};

const CLOSED: CoreClosedPosition = {
  id: 9, symbol: "NIFTY1!", qty: 130, product: "MIS", entryPrice: 25_700, exitReason: "stop_loss", pnl: -33_410, openedAt: null, closedAt: null, side: "LONG",
  mode: "paper", kind: "FUT", underlying: "NIFTY", contract: "NIFTY29DEC26FUT", lots: 2, pnlPoints: -257,
};

describe("futures positions", () => {
  it("an open FUT row shows contract, lots, LTP, ₹ and points P&L, margin held and the badge", () => {
    render(<PositionsView active={[FUT]} closed={[]} />);
    const row = within(screen.getByRole("table", { name: "Open positions" })).getByText("NIFTY1!").closest("tr")!;
    const r = within(row);
    expect(r.getByText("NIFTY29DEC26FUT")).toBeInTheDocument();
    expect(r.getByText("2 lots")).toBeInTheDocument();
    expect(r.getByText("130 units")).toBeInTheDocument();
    expect(r.getByText("₹25,800.00")).toBeInTheDocument();
    expect(r.getByText("₹13,000.00")).toBeInTheDocument();
    expect(r.getByText("+100 pts")).toBeInTheDocument();
    expect(r.getByText("₹3,80,000.00")).toBeInTheDocument();
    expect(r.getByText("Stop working")).toBeInTheDocument();
    expect(r.getByText("PAPER")).toBeInTheDocument();
  });

  it("the gap watch and an exit in flight say what is happening", () => {
    render(
      <PositionsView
        active={[
          { ...FUT, protection: { state: "gap_repricing", reason: "stop_gap_watch", stopReprices: 2, gapFlattens: 0 } },
          { ...FUT, id: 5, symbol: "BNF1!", protection: { state: "exit_in_flight", reason: "square_off", stopReprices: 0, gapFlattens: 0 } },
        ]}
        closed={[]}
      />,
    );
    expect(screen.getByText("Gap: re-pricing stop")).toBeInTheDocument();
    expect(screen.getByText(/Moved 2 times so far/)).toBeInTheDocument();
    expect(screen.getByText("Exit in flight")).toBeInTheDocument();
    expect(screen.getByText(/Day-end square-off/)).toBeInTheDocument();
    expect(screen.queryByRole("alert")).toBeNull();
  });

  it("act by hand raises a banner naming the position", () => {
    render(<PositionsView active={[{ ...FUT, protection: { state: "act_by_hand", reason: "stop_gap_flatten_exhausted", stopReprices: 3, gapFlattens: 3 } }]} closed={[]} />);
    const alert = screen.getByRole("alert");
    expect(within(alert).getByText("1 position needs you")).toBeInTheDocument();
    expect(alert).toHaveTextContent(/NIFTY1! \(NIFTY29DEC26FUT\) · paper: Act by hand/);
    expect(screen.getAllByText(/Every exit after the price jumped past the stop failed/).length).toBeGreaterThan(0);
  });

  it("a closed FUT row shows lots and points", () => {
    render(<PositionsView active={[]} closed={[CLOSED]} />);
    const row = within(screen.getByRole("table", { name: "Closed trades" })).getByText("NIFTY1!").closest("tr")!;
    expect(within(row).getByText("-257 pts")).toBeInTheDocument();
    expect(within(row).getByText("2 lots")).toBeInTheDocument();
  });

  it("lockout by index is spelled out; the futures margin card shows held vs budget", () => {
    render(
      <PositionsView active={[FUT]} closed={[]} lockouts={["FUT:NIFTY", "SBIN"]} futMargin={{ used: { paper: 380_000, live: 0 }, budget: 500_000 }} />,
    );
    const locked = screen.getByRole("region", { name: "Locked for today" });
    expect(within(locked).getByText("NIFTY futures")).toBeInTheDocument();
    expect(within(locked).getByText("Every NIFTY futures symbol is locked until tomorrow.")).toBeInTheDocument();
    expect(within(locked).getByText("SBIN")).toBeInTheDocument();
    const margin = screen.getByRole("region", { name: "Futures margin" });
    expect(within(margin).getByText("₹5,00,000.00")).toBeInTheDocument();
  });
});
