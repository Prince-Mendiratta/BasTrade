// Render tests for the System report sub-view. Presentational: takes a fetched
// CoreSystemReport (mirrors buildSystemReport). Asserts the headline metrics, the
// skip-reason histogram, the open snapshot, and — crucially — that the core's
// cross-lane caveat note is surfaced where the data is cross-lane.

import { describe, it, expect } from "vitest";
import { render, screen, within } from "@testing-library/react";
import { SystemReport } from "@/components/reports/system-report";
import type { CoreSystemReport } from "@/server/core-data";

const REPORT: CoreSystemReport = {
  range: { from: "2026-06-01", to: "2026-06-14" },
  filters: { mode: "live" },
  webhooks: { total: 42, byReason: { stopped_out_today: 3, band_breached: 1 } },
  orders: { placed: { paper: 5, live: 7 }, errors: 2 },
  latency: { p50: 41, p95: 88, samples: 30 },
  reconnects: { ltpFeed: 0, orderUpdates: 0 },
  halts: { paperHaltMinutes: 0, liveHaltMinutes: 0 },
  sessionDowntimeMinutes: 0,
  openPositionsSnapshot: { paper: 1, live: 2 },
  notes: [
    "webhooks, errors, latency, and skip-reason histogram are cross-lane until audit_log carries mode.",
  ],
};

describe("SystemReport", () => {
  it("shows webhook volume, latency p50/p95, and the open snapshot", () => {
    render(<SystemReport report={REPORT} onDownloadCsv={() => {}} />);
    expect(screen.getByText("42")).toBeInTheDocument(); // webhook total
    expect(screen.getByText(/41 ms/)).toBeInTheDocument(); // p50
    expect(screen.getByText(/88 ms/)).toBeInTheDocument(); // p95
    // Open snapshot: 1 paper + 2 live.
    const snap = screen.getByTestId("open-snapshot");
    expect(within(snap).getByText(/1/)).toBeInTheDocument();
    expect(within(snap).getByText(/2/)).toBeInTheDocument();
  });

  it("renders the skip-reason histogram", () => {
    render(<SystemReport report={REPORT} onDownloadCsv={() => {}} />);
    const hist = screen.getByRole("table", { name: /skip reason/i });
    const stopped = within(hist).getByText("stopped_out_today").closest("tr")!;
    expect(within(stopped).getByText("3")).toBeInTheDocument();
  });

  it("surfaces the core's cross-lane caveat note when present", () => {
    render(<SystemReport report={REPORT} onDownloadCsv={() => {}} />);
    expect(
      screen.getByText(/cross-lane until audit_log carries mode/i),
    ).toBeInTheDocument();
  });

  it("does not render a caveat note when notes[] is empty", () => {
    render(<SystemReport report={{ ...REPORT, notes: [] }} onDownloadCsv={() => {}} />);
    expect(screen.queryByText(/cross-lane/i)).not.toBeInTheDocument();
  });

  it("shows an em-dash for null latency percentiles (< 5 samples)", () => {
    render(
      <SystemReport
        report={{ ...REPORT, latency: { p50: null, p95: null, samples: 2 } }}
        onDownloadCsv={() => {}}
      />,
    );
    // Both percentile values fall back to the formatLatency em-dash.
    expect(screen.getAllByText("—").length).toBeGreaterThanOrEqual(2);
  });

  it("renders in dark theme", () => {
    document.documentElement.classList.add("dark");
    render(<SystemReport report={REPORT} onDownloadCsv={() => {}} />);
    expect(screen.getByText("42")).toBeInTheDocument();
    document.documentElement.classList.remove("dark");
  });
});
