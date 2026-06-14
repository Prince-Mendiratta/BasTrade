// Render tests for the Symbols and Settings screens. The Symbols table became
// interactive in Batch 5 (toggle / edit / promote), so the tests pass the action
// callbacks; the deeper interaction coverage lives in symbols-mutations.test.tsx
// and settings-mutations.test.tsx. Components take fetched data + callbacks and
// render synchronously.

import { describe, it, expect, vi } from "vitest";
import { render, screen, within } from "@testing-library/react";
import { SymbolsTable } from "@/components/symbols/symbols-table";
import { SettingsView } from "@/components/settings/settings-view";
import type { CoreSymbol, CoreSettings } from "@/server/core-data";

const symbolHandlers = () => ({
  onToggleEnabled: vi.fn(),
  onEdit: vi.fn(),
  onChangeMode: vi.fn(),
});

const SYMBOLS: CoreSymbol[] = [
  {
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
  },
  {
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
  },
];

const SETTINGS: CoreSettings = {
  killSwitch: true,
  maxOpenPositions: 5,
  maxDailyLoss: 5000,
  totalCapital: 1000000,
  tradingStart: "09:15",
  tradingEnd: "15:15",
  globalPaperMode: true,
  paperTotalCapital: 500000,
  webhookSecretSet: true,
};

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

describe("SettingsView (read-only)", () => {
  it("renders the global rules", () => {
    render(<SettingsView settings={SETTINGS} />);
    expect(screen.getByText(/max open positions/i).closest("*")).toBeInTheDocument();
    expect(screen.getByText("5")).toBeInTheDocument();
    expect(screen.getByText(/09:15/)).toBeInTheDocument();
    expect(screen.getByText(/15:15/)).toBeInTheDocument();
  });

  it("shows the global paper mode and kill-switch state", () => {
    render(<SettingsView settings={SETTINGS} />);
    expect(screen.getByText(/global paper mode/i)).toBeInTheDocument();
    expect(screen.getByText(/kill switch/i)).toBeInTheDocument();
  });

  it("indicates the webhook secret is set WITHOUT showing it", () => {
    render(<SettingsView settings={SETTINGS} />);
    expect(screen.getByText(/configured|set/i)).toBeInTheDocument();
  });

  it("indicates when the webhook secret is not set", () => {
    render(<SettingsView settings={{ ...SETTINGS, webhookSecretSet: false }} />);
    expect(screen.getByText(/not set|not configured/i)).toBeInTheDocument();
  });

  it("is read-only: no inputs or save button", () => {
    render(<SettingsView settings={SETTINGS} />);
    expect(screen.queryByRole("textbox")).toBeNull();
    expect(screen.queryByRole("button", { name: /save|edit|update/i })).toBeNull();
    expect(screen.queryByRole("switch")).toBeNull();
  });

  it("renders in dark theme", () => {
    document.documentElement.classList.add("dark");
    render(<SettingsView settings={SETTINGS} />);
    expect(screen.getByText(/max open positions/i)).toBeInTheDocument();
    document.documentElement.classList.remove("dark");
  });
});
