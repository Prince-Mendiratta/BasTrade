import { SYMBOL_V2 } from "@/test/fixtures";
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

const settingsHandlers = () => ({
  onSaveRules: vi.fn(),
  onToggleGlobalPaper: vi.fn(),
  onToggleKillSwitch: vi.fn(),
});

function renderSettings(over: Partial<CoreSettings> = {}) {
  render(
    <SettingsView
      settings={{ ...SETTINGS, ...over }}
      savingRules={false}
      rulesError={null}
      togglingPaper={false}
      togglingKill={false}
      {...settingsHandlers()}
    />,
  );
}

describe("SettingsView", () => {
  it("renders the global rules (now editable)", () => {
    renderSettings();
    expect(screen.getByLabelText(/max open positions/i)).toHaveValue(5);
    expect(screen.getByLabelText(/trading start/i)).toHaveValue("09:15");
    expect(screen.getByLabelText(/trading end/i)).toHaveValue("15:15");
  });

  it("shows the global paper mode and kill-switch toggles", () => {
    renderSettings();
    expect(screen.getByRole("switch", { name: /global paper/i })).toBeInTheDocument();
    expect(screen.getByRole("switch", { name: /kill switch/i })).toBeInTheDocument();
  });

  it("indicates the webhook secret is set WITHOUT showing it", () => {
    renderSettings();
    // The "Configured" pill + the "already set" helper text both indicate it.
    expect(screen.getAllByText(/configured|already set/i).length).toBeGreaterThanOrEqual(1);
    // The plaintext secret value is never echoed (the input is empty).
    const secret = screen.getByLabelText(/webhook secret/i) as HTMLInputElement;
    expect(secret.value).toBe("");
  });

  it("indicates when the webhook secret is not set", () => {
    renderSettings({ webhookSecretSet: false });
    expect(screen.getByText(/not set|not configured/i)).toBeInTheDocument();
  });

  it("renders in dark theme", () => {
    document.documentElement.classList.add("dark");
    renderSettings();
    expect(screen.getByLabelText(/max open positions/i)).toBeInTheDocument();
    document.documentElement.classList.remove("dark");
  });
});
