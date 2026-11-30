import { ACTIVE_V2, CLOSED_V2, SYMBOL_V2 } from "@/test/fixtures";
// v2 Batch D — long/short across the dashboard.
//
//   • Positions: a side badge (Long / Short) on open and closed trades; the core's
//     P&L is shown as-is (a short that fell to its target is a profit).
//   • Symbols: "Long" / "Short" switches per symbol via the sides route; the short
//     switch is disabled with the reason on a CNC symbol; turning shorts on for a
//     LIVE symbol asks first.
//   • Reports: the Long / Short / All split, a Side column, and a Side filter that
//     also drives the CSV export.

import { describe, it, expect, vi, beforeEach } from "vitest";
import type { ReactNode } from "react";
import { render, screen, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { renderHook } from "@testing-library/react";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import type {
  CoreActivePosition,
  CoreClosedPosition,
  CoreStrategyRow,
  CoreSymbol,
} from "@/server/core-data";
import { summariseBySide } from "@/server/core-data";

const changeSymbolSides = vi.fn();
vi.mock("@/server/core-fns", () => ({
  changeSymbolSides: (...a: unknown[]) => changeSymbolSides(...a),
}));

import { PositionsView } from "@/components/positions/positions-view";
import { SymbolsTable } from "@/components/symbols/symbols-table";
import { StrategyTable } from "@/components/reports/strategy-table";
import { SideSplit } from "@/components/reports/side-split";
import { ReportFilterBar } from "@/components/reports/report-filter-bar";
import { useChangeSymbolSides } from "@/lib/mutations";

beforeEach(() => {
  vi.clearAllMocks();
  changeSymbolSides.mockResolvedValue({ ok: true });
});

// ── positions ───────────────────────────────────────────────────────────────

const ACTIVE: CoreActivePosition[] = [
  { ...ACTIVE_V2,
    symbol: "SBIN",
    qty: 5,
    entryPrice: 800,
    slPrice: 808,
    targetPrice: 784,
    product: "MIS",
    openedAt: "2026-11-28T04:00:00.000Z",
    side: "SHORT",
  },
  { ...ACTIVE_V2,
    symbol: "INFY",
    qty: 2,
    entryPrice: 1500,
    slPrice: 1485,
    targetPrice: 1530,
    product: "CNC",
    openedAt: "2026-11-28T04:01:00.000Z",
    side: "LONG",
  },
];

const CLOSED: CoreClosedPosition[] = [
  { ...CLOSED_V2,
    id: 3,
    symbol: "SBIN",
    qty: 5,
    product: "MIS",
    entryPrice: 800,
    exitReason: "target",
    pnl: 80,
    openedAt: null,
    closedAt: "2026-11-28T06:00:00.000Z",
    side: "SHORT",
  },
];

describe("PositionsView — side", () => {
  it("shows a Long / Short badge on every open position", () => {
    render(<PositionsView active={ACTIVE} closed={CLOSED} />);
    const open = screen.getByRole("table", { name: /open positions/i });
    expect(within(within(open).getByText("SBIN").closest("tr")!).getByText("Short")).toBeInTheDocument();
    expect(within(within(open).getByText("INFY").closest("tr")!).getByText("Long")).toBeInTheDocument();
    expect(within(open).getByRole("columnheader", { name: /side/i })).toBeInTheDocument();
  });

  it("shows the side on closed trades and the core's P&L as a profit for a winning short", () => {
    render(<PositionsView active={[]} closed={CLOSED} />);
    const closed = screen.getByRole("table", { name: /closed trades/i });
    const row = within(closed).getByText("SBIN").closest("tr")!;
    expect(within(row).getByText("Short")).toBeInTheDocument();
    const pnl = within(row).getByText("₹80.00");
    expect(pnl.className).toMatch(/text-profit/);
  });
});

// ── symbols ─────────────────────────────────────────────────────────────────

const SYMBOLS: CoreSymbol[] = [
  { ...SYMBOL_V2,
    symbol: "RELIANCE",
    enabled: true,
    product: "MIS",
    qty: 10,
    slPct: 1,
    targetPct: 2,
    bandLowerPct: 5,
    bandUpperPct: 5,
    paperMode: true,
    paperSlippageTicks: 1,
    allowLong: true,
    allowShort: false,
  },
  { ...SYMBOL_V2,
    symbol: "INFY",
    enabled: true,
    product: "CNC",
    qty: 5,
    slPct: 1,
    targetPct: 2,
    bandLowerPct: 5,
    bandUpperPct: 5,
    paperMode: false,
    paperSlippageTicks: 1,
    allowLong: true,
    allowShort: false,
  },
];

const handlers = () => ({
  onToggleEnabled: vi.fn(),
  onEdit: vi.fn(),
  onChangeMode: vi.fn(),
  onChangeSides: vi.fn(),
});

describe("SymbolsTable — Long / Short switches", () => {
  it("shows both switches reflecting the stored state", () => {
    render(<SymbolsTable symbols={SYMBOLS} {...handlers()} />);
    expect(screen.getByRole("switch", { name: /allow long.*RELIANCE/i })).toBeChecked();
    expect(screen.getByRole("switch", { name: /allow short.*RELIANCE/i })).not.toBeChecked();
  });

  it("turning short on calls onChangeSides with only that switch", async () => {
    const h = handlers();
    render(<SymbolsTable symbols={SYMBOLS} {...h} />);
    await userEvent.click(screen.getByRole("switch", { name: /allow short.*RELIANCE/i }));
    expect(h.onChangeSides).toHaveBeenCalledWith(SYMBOLS[0], { allowShort: true });
  });

  it("turning long off calls onChangeSides with allowLong false", async () => {
    const h = handlers();
    render(<SymbolsTable symbols={SYMBOLS} {...h} />);
    await userEvent.click(screen.getByRole("switch", { name: /allow long.*RELIANCE/i }));
    expect(h.onChangeSides).toHaveBeenCalledWith(SYMBOLS[0], { allowLong: false });
  });

  it("disables short on a CNC symbol and says why", async () => {
    const h = handlers();
    render(<SymbolsTable symbols={SYMBOLS} {...h} />);
    const sw = screen.getByRole("switch", { name: /allow short.*INFY/i });
    expect(sw).toBeDisabled();
    expect(sw).toHaveAccessibleDescription(/shorts are intraday \(MIS\) only/i);
    await userEvent.click(sw);
    expect(h.onChangeSides).not.toHaveBeenCalled();
  });

  it("disables the switches while that symbol is being saved", () => {
    render(<SymbolsTable symbols={SYMBOLS} {...handlers()} busySymbol="RELIANCE" />);
    expect(screen.getByRole("switch", { name: /allow long.*RELIANCE/i })).toBeDisabled();
    expect(screen.getByRole("switch", { name: /allow short.*RELIANCE/i })).toBeDisabled();
  });
});

describe("useChangeSymbolSides", () => {
  it("calls the sides server fn and refreshes the symbols", async () => {
    const qc = new QueryClient({ defaultOptions: { queries: { retry: false } } });
    const invalidate = vi.fn();
    qc.invalidateQueries = invalidate as never;
    const wrapper = ({ children }: { children: ReactNode }) => (
      <QueryClientProvider client={qc}>{children}</QueryClientProvider>
    );
    const { result } = renderHook(() => useChangeSymbolSides(), { wrapper });
    await result.current.mutateAsync({ symbol: "RELIANCE", allowShort: true });
    expect(changeSymbolSides).toHaveBeenCalledWith({ data: { symbol: "RELIANCE", allowShort: true } });
    expect(invalidate).toHaveBeenCalledWith({ queryKey: ["symbols"] });
  });
});

// ── reports ─────────────────────────────────────────────────────────────────

function row(over: Partial<CoreStrategyRow>): CoreStrategyRow {
  return {
    symbol: "RELIANCE",
    strategyId: null,
    mode: "paper",
    side: "LONG",
    trades: 4,
    wins: 3,
    losses: 1,
    winRate: 0.75,
    grossPnl: 300,
    netPnl: 300,
    avgWin: 120,
    avgLoss: -60,
    maxDrawdown: 60,
    avgTimeInTradeSec: 600,
    exposureRupees: 10000,
    ...over,
  };
}

const ROWS = [
  row({}),
  row({ side: "SHORT", trades: 2, wins: 1, losses: 1, winRate: 0.5, grossPnl: -50, netPnl: -50 }),
];

describe("StrategyTable — side column", () => {
  it("shows the side of each row (the same symbol can have a long and a short row)", () => {
    render(<StrategyTable rows={ROWS} onDownloadCsv={() => {}} />);
    const table = screen.getByRole("table", { name: /strategy report/i });
    const rows = within(table).getAllByText("RELIANCE").map((c) => c.closest("tr")!);
    expect(rows).toHaveLength(2);
    expect(within(rows[0]!).getByText("Long")).toBeInTheDocument();
    expect(within(rows[1]!).getByText("Short")).toBeInTheDocument();
  });
});

describe("SideSplit", () => {
  it("shows trades, win rate and net P&L for Long, Short and All", () => {
    render(<SideSplit bySide={summariseBySide(ROWS)} />);
    const long = screen.getByRole("group", { name: /long trades/i });
    expect(within(long).getByText("4")).toBeInTheDocument();
    expect(within(long).getByText(/75(\.0)?%/)).toBeInTheDocument();
    expect(within(long).getByText(/₹300/)).toBeInTheDocument();

    const short = screen.getByRole("group", { name: /short trades/i });
    expect(within(short).getByText("2")).toBeInTheDocument();
    expect(within(short).getByText(/50(\.0)?%/)).toBeInTheDocument();
    expect(within(short).getByText(/-₹50/)).toBeInTheDocument();

    const all = screen.getByRole("group", { name: /all trades/i });
    expect(within(all).getByText("6")).toBeInTheDocument();
    expect(within(all).getByText(/₹250/)).toBeInTheDocument();
  });

  it("shows a dash for win rate when a side has no trades", () => {
    const bySide = summariseBySide([row({})]);
    render(<SideSplit bySide={bySide} />);
    const short = screen.getByRole("group", { name: /short trades/i });
    expect(within(short).getByText("0")).toBeInTheDocument();
    expect(within(short).getByText("—")).toBeInTheDocument();
  });
});

describe("ReportFilterBar — side", () => {
  it("emits side SHORT / LONG and clears it on All", async () => {
    const onChange = vi.fn();
    const { rerender } = render(<ReportFilterBar value={{}} symbols={[]} onChange={onChange} />);
    await userEvent.click(screen.getByRole("radio", { name: /^short$/i }));
    expect(onChange).toHaveBeenLastCalledWith({ side: "SHORT" });

    rerender(<ReportFilterBar value={{ side: "SHORT" }} symbols={[]} onChange={onChange} />);
    expect(screen.getByRole("radio", { name: /^short$/i })).toHaveAttribute("data-state", "on");
    await userEvent.click(screen.getByRole("radio", { name: /all sides/i }));
    expect(onChange).toHaveBeenLastCalledWith({});
  });
});
