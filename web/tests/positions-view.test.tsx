import { ACTIVE_V2, CLOSED_V2 } from "@/test/fixtures";
// Render tests for the Positions & Log screen. The presentational PositionsView
// and ActivityLog take fetched data so they render synchronously. We assert: the
// open + closed tables show the fields the core actually sends, P&L tone, empty
// states, and the activity log surfacing skipped signals with their reasons.

import { describe, it, expect } from "vitest";
import { render, screen, within } from "@testing-library/react";
import { PositionsView } from "@/components/positions/positions-view";
import { ActivityLog } from "@/components/positions/activity-log";
import type {
  CoreActivePosition,
  CoreClosedPosition,
  CoreLogEntry,
} from "@/server/core-data";

const ACTIVE: CoreActivePosition[] = [
  { ...ACTIVE_V2,
    symbol: "RELIANCE",
    qty: 10,
    entryPrice: 2900.5,
    slPrice: 2871.5,
    targetPrice: 2958.5,
    product: "MIS",
    side: "LONG",
    openedAt: "2026-06-14T03:55:00.000Z",
  },
];

const CLOSED: CoreClosedPosition[] = [
  { ...CLOSED_V2,
    id: 7,
    symbol: "INFY",
    qty: 5,
    product: "CNC",
    side: "LONG",
    entryPrice: 1500,
    exitReason: "target",
    pnl: 250,
    openedAt: "2026-06-14T04:00:00.000Z",
    closedAt: "2026-06-14T05:30:00.000Z",
  },
  { ...CLOSED_V2,
    id: 6,
    symbol: "TATAMOTORS",
    qty: 8,
    product: "MIS",
    side: "LONG",
    entryPrice: 980,
    exitReason: "stop_loss",
    pnl: -120,
    openedAt: "2026-06-14T03:30:00.000Z",
    closedAt: "2026-06-14T04:10:00.000Z",
  },
];

const LOG: CoreLogEntry[] = [
  {
    id: 12,
    ts: "2026-06-14T05:30:00.000Z",
    type: "decision",
    payload: '{"symbol":"TATAMOTORS"}',
    decision: "SKIP",
    reason: "stopped_out_today",
  },
  {
    id: 11,
    ts: "2026-06-14T05:00:00.000Z",
    type: "order",
    payload: null,
    decision: "PLACE",
    reason: null,
  },
];

describe("PositionsView", () => {
  it("renders open positions with the fields the core sends", () => {
    render(<PositionsView active={ACTIVE} closed={[]} />);
    const open = screen.getByRole("table", { name: /open positions/i });
    const row = within(open).getByText("RELIANCE").closest("tr")!;
    const cells = within(row);
    expect(cells.getByText("10")).toBeInTheDocument();
    expect(cells.getByText(/2,900.50/)).toBeInTheDocument();
    expect(cells.getByText("MIS")).toBeInTheDocument();
  });

  it("shows an Opened column for open positions (symmetric with Closed)", () => {
    render(<PositionsView active={ACTIVE} closed={[]} />);
    const open = screen.getByRole("table", { name: /open positions/i });
    expect(within(open).getByRole("columnheader", { name: /opened/i })).toBeInTheDocument();
    const row = within(open).getByText("RELIANCE").closest("tr")!;
    // 03:55 UTC → 09:25 IST.
    expect(within(row).getByText(/09:25/)).toBeInTheDocument();
  });

  it("renders closed trades with exit reason and P&L", () => {
    render(<PositionsView active={[]} closed={CLOSED} />);
    const closed = screen.getByRole("table", { name: /closed trades/i });
    const win = within(closed).getByText("INFY").closest("tr")!;
    expect(within(win).getByText(/target/i)).toBeInTheDocument();
    expect(within(win).getByText(/250/)).toBeInTheDocument();
    const loss = within(closed).getByText("TATAMOTORS").closest("tr")!;
    expect(within(loss).getByText(/stop[\s_]?loss/i)).toBeInTheDocument();
    expect(within(loss).getByText(/120/)).toBeInTheDocument();
  });

  it("shows an empty state when there are no open positions", () => {
    render(<PositionsView active={[]} closed={CLOSED} />);
    expect(screen.getByText(/no open positions/i)).toBeInTheDocument();
  });

  it("shows an empty state when there are no closed trades", () => {
    render(<PositionsView active={ACTIVE} closed={[]} />);
    expect(screen.getByText(/no closed trades/i)).toBeInTheDocument();
  });

  it("renders in dark theme", () => {
    document.documentElement.classList.add("dark");
    render(<PositionsView active={ACTIVE} closed={CLOSED} />);
    expect(screen.getByText("RELIANCE")).toBeInTheDocument();
    expect(screen.getByText("INFY")).toBeInTheDocument();
    document.documentElement.classList.remove("dark");
  });
});

describe("ActivityLog", () => {
  it("surfaces skipped signals with their reason", () => {
    render(<ActivityLog entries={LOG} />);
    const skip = screen.getByText("stopped_out_today").closest("tr")!;
    expect(within(skip).getByText(/skip/i)).toBeInTheDocument();
    expect(within(skip).getByText(/decision/i)).toBeInTheDocument();
  });

  it("renders placed decisions without a reason", () => {
    render(<ActivityLog entries={LOG} />);
    const place = screen.getByText(/place/i).closest("tr")!;
    expect(within(place).getByText(/order/i)).toBeInTheDocument();
  });

  it("shows an empty state with no entries", () => {
    render(<ActivityLog entries={[]} />);
    expect(screen.getByText(/no activity/i)).toBeInTheDocument();
  });
});
