import { SYMBOL_V2 } from "@/test/fixtures";
// Integration test for the Reports page wiring. We mock the query hooks and the
// CSV server fn (no network / no Start runtime), render just the page component,
// and assert: the strategy table + charts render, switching to the System tab
// shows the system sub-view with the cross-lane note, and the CSV button calls
// the export fn with the current filters.

import { describe, it, expect, vi, beforeEach } from "vitest";
import type { ReactNode } from "react";
import { render, screen, within, waitFor } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import type { CoreStrategyRow, CoreSystemReport, CoreSymbol } from "@/server/core-data";
import { summariseBySide } from "@/server/core-data";

const useSymbols = vi.fn();
const useStrategyReport = vi.fn();
const useSystemReport = vi.fn();
const getReportCsv = vi.fn();
const downloadCsv = vi.fn();

vi.mock("@/lib/queries", () => ({
  useSymbols: () => useSymbols(),
  useStrategyReport: (...a: unknown[]) => useStrategyReport(...a),
  useSystemReport: (...a: unknown[]) => useSystemReport(...a),
}));
vi.mock("@/server/core-fns", () => ({
  getReportCsv: (...a: unknown[]) => getReportCsv(...a),
}));
vi.mock("@/lib/csv-download", () => ({
  downloadCsv: (...a: unknown[]) => downloadCsv(...a),
  reportCsvName: () => "bastrade-strategy.csv",
}));

import { ReportsPanel } from "@/components/reports/reports-panel";

const ReportsPage = ReportsPanel as () => ReactNode;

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
    paperMode: false,
    paperSlippageTicks: 1,
    allowLong: true,
    allowShort: false,
  },
];

const STRATEGY_ROWS: CoreStrategyRow[] = [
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
];

const SYSTEM_REPORT: CoreSystemReport = {
  range: { from: "2026-06-01", to: "2026-06-14" },
  filters: {},
  webhooks: { total: 42, byReason: { stopped_out_today: 3 } },
  orders: { placed: { paper: 5, live: 7 }, errors: 2 },
  latency: { p50: 41, p95: 88, samples: 30 },
  reconnects: { ltpFeed: 0, orderUpdates: 0 },
  halts: { paperHaltMinutes: 0, liveHaltMinutes: 0 },
  sessionDowntimeMinutes: 0,
  openPositionsSnapshot: { paper: 1, live: 2 },
  notes: ["webhooks, errors, latency, and skip-reason histogram are cross-lane until audit_log carries mode."],
};

function renderPage() {
  const qc = new QueryClient({ defaultOptions: { queries: { retry: false } } });
  return render(
    <QueryClientProvider client={qc}>
      <ReportsPage />
    </QueryClientProvider>,
  );
}

beforeEach(() => {
  // Clear call counts AND any leftover one-shot resolutions between tests so an
  // async download from a prior test can't bleed its downloadCsv call forward.
  vi.clearAllMocks();
  useSymbols.mockReturnValue({ data: SYMBOLS });
  useStrategyReport.mockReturnValue({
    data: { rows: STRATEGY_ROWS, bySide: summariseBySide(STRATEGY_ROWS) },
    isError: false,
  });
  useSystemReport.mockReturnValue({ data: SYSTEM_REPORT, isError: false });
  getReportCsv.mockResolvedValue("metric,value\r\n");
});

describe("ReportsPage", () => {
  it("renders the strategy table and charts on the default tab", () => {
    renderPage();
    expect(screen.getByRole("table", { name: /strategy report/i })).toBeInTheDocument();
    expect(screen.getByText(/cumulative p&l by group/i)).toBeInTheDocument();
    // "P&L by group" (the bar chart) also renders; both titles share the phrase.
    expect(screen.getAllByText(/p&l by group/i).length).toBeGreaterThanOrEqual(2);
  });

  it("switches to the System tab and shows the cross-lane caveat note", async () => {
    renderPage();
    await userEvent.click(screen.getByRole("tab", { name: /system/i }));
    expect(screen.getByText(/cross-lane until audit_log carries mode/i)).toBeInTheDocument();
  });

  it("exports the strategy CSV with the current filters", async () => {
    renderPage();
    const table = screen.getByRole("table", { name: /strategy report/i });
    void table;
    await userEvent.click(screen.getByRole("button", { name: /csv/i }));
    expect(getReportCsv).toHaveBeenCalledWith({
      data: { kind: "strategy", filters: {} },
    });
    // Wait for the async export handler to settle so its downloadCsv call lands
    // inside THIS test (and doesn't leak into the next one).
    await waitFor(() =>
      expect(downloadCsv).toHaveBeenCalledWith("metric,value\r\n", "bastrade-strategy.csv"),
    );
  });

  it("re-fetches with a mode filter when a mode toggle is chosen", async () => {
    renderPage();
    await userEvent.click(screen.getByRole("radio", { name: /^live$/i }));
    // The hooks are called again with the merged filter object.
    expect(useStrategyReport).toHaveBeenCalledWith({ mode: "live" });
  });

  it("shows an inline Alert when the CSV export fails", async () => {
    // Reset so any pending one-shots from prior tests don't bleed in, then make
    // every export attempt reject for this test.
    getReportCsv.mockReset();
    getReportCsv.mockRejectedValue(new Error("boom"));
    renderPage();
    await userEvent.click(screen.getByRole("button", { name: /csv/i }));
    expect(await screen.findByText(/export failed/i)).toBeInTheDocument();
    expect(screen.getByText(/could not export the csv/i)).toBeInTheDocument();
    // The download itself never happened.
    expect(downloadCsv).not.toHaveBeenCalled();
  });

  it("shows the Long / Short / All split above the strategy table", () => {
    renderPage();
    expect(screen.getByRole("group", { name: /long trades/i })).toBeInTheDocument();
    expect(screen.getByRole("group", { name: /short trades/i })).toBeInTheDocument();
    expect(screen.getByRole("group", { name: /all trades/i })).toBeInTheDocument();
  });

  it("a Side filter re-fetches and is carried into the CSV export", async () => {
    renderPage();
    await userEvent.click(screen.getByRole("radio", { name: /^short$/i }));
    expect(useStrategyReport).toHaveBeenCalledWith({ side: "SHORT" });
    await userEvent.click(screen.getByRole("button", { name: /csv/i }));
    expect(getReportCsv).toHaveBeenCalledWith({
      data: { kind: "strategy", filters: { side: "SHORT" } },
    });
    await waitFor(() => expect(downloadCsv).toHaveBeenCalled());
  });
});
