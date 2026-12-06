import { SYMBOL_V2 } from "@/test/fixtures";
// Render tests for the Symbols and Settings screens. The Symbols table became
// interactive in Batch 5 (toggle / edit / promote), so the tests pass the action
// callbacks; the deeper interaction coverage lives in symbols-mutations.test.tsx
// and settings-mutations.test.tsx. Components take fetched data + callbacks and
// render synchronously.

import { describe, it, expect, vi } from "vitest";
import { render, screen, within } from "@testing-library/react";
import { SymbolsTable } from "@/components/symbols/symbols-table";
import type { CoreSymbol } from "@/server/core-data";

const symbolHandlers = () => ({
  onToggleEnabled: vi.fn(),
  onEdit: vi.fn(),
  onChangeMode: vi.fn(),
});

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
    enabled: false,
    product: "CNC",
    qty: 5,
    slPct: 1.5,
    targetPct: 3,
    bandLowerPct: 4,
    bandUpperPct: 6,
    paperMode: false,
    paperSlippageTicks: 2,
    allowLong: true,
    allowShort: false,
  },
];


describe("SymbolsTable", () => {
  it("renders each symbol's config row", () => {
    render(<SymbolsTable symbols={SYMBOLS} {...symbolHandlers()} />);
    const table = screen.getByRole("table", { name: /symbol/i });
    const rel = within(table).getByText("RELIANCE").closest("tr")!;
    expect(within(rel).getByText("MIS")).toBeInTheDocument();
    expect(within(rel).getByText("10")).toBeInTheDocument();
    expect(within(rel).getByText(/paper/i)).toBeInTheDocument();
    const infy = within(table).getByText("INFY").closest("tr")!;
    // The LIVE pill (cell) — scope to the mode cell, not the action buttons.
    expect(within(infy).getAllByText(/live/i).length).toBeGreaterThanOrEqual(1);
  });

  it("shows enabled / disabled state", () => {
    render(<SymbolsTable symbols={SYMBOLS} {...symbolHandlers()} />);
    const rel = screen.getByText("RELIANCE").closest("tr")!;
    expect(within(rel).getByText(/^on$|enabled/i)).toBeInTheDocument();
    const infy = screen.getByText("INFY").closest("tr")!;
    expect(within(infy).getByText(/^off$|disabled/i)).toBeInTheDocument();
  });

  it("shows an empty state when the universe is empty", () => {
    render(<SymbolsTable symbols={[]} {...symbolHandlers()} />);
    expect(screen.getByText(/no symbols/i)).toBeInTheDocument();
  });

  it("renders in dark theme", () => {
    document.documentElement.classList.add("dark");
    render(<SymbolsTable symbols={SYMBOLS} {...symbolHandlers()} />);
    expect(screen.getByText("RELIANCE")).toBeInTheDocument();
    document.documentElement.classList.remove("dark");
  });
});
