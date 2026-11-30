// Wave 2 F6 — Home → System health: session state, feed health by symbol, margin freshness.

import { describe, it, expect } from "vitest";
import { render, screen, within } from "@testing-library/react";
import { HealthPanel, sessionView } from "@/components/home/health-panel";
import type { CoreSessionHealth, CoreSystemHealth } from "@/server/core-data";

const S: CoreSessionHealth = { state: "valid", generatedAt: "2026-12-01T03:00:00Z", autoMint: true, manualOnly: false, lastError: null, attemptsToday: 1, nextAttemptAt: null };

const H: CoreSystemHealth = {
  session: S,
  feeds: {
    ltpState: "open",
    orderUpdatesState: "open",
    bySymbol: {
      "NIFTY1!": { label: "NFO:58875", tickAgeMs: 800, stale: false },
      SBIN: { label: "SBIN", tickAgeMs: 45_000, stale: true },
      "FIN1!": { label: null, tickAgeMs: null, stale: false },
    },
  },
  margins: {
    maxAgeS: 600,
    fallbackPct: 15,
    contracts: [
      { contract: "NIFTY29DEC26FUT", underlying: "NIFTY", expiry: "2026-12-29", lotSize: 65, perLot: 190_000, asOf: "x", ageS: 120, source: "angel", fresh: true },
      { contract: "BANKNIFTY29DEC26FUT", underlying: "BANKNIFTY", expiry: "2026-12-29", lotSize: 30, perLot: null, asOf: null, ageS: null, source: null, fresh: false },
    ],
  },
};

describe("session words", () => {
  it("valid / manual-only / dead", () => {
    expect(sessionView(S)).toMatchObject({ label: "Logged in today", tone: "ok" });
    expect(sessionView({ ...S, manualOnly: true })).toMatchObject({ label: "Logged in today (manual only)", tone: "warn" });
    expect(sessionView({ ...S, state: "stale", manualOnly: true })).toMatchObject({ label: "Manual login needed", tone: "urgent" });
    expect(sessionView({ ...S, state: "none" })).toMatchObject({ label: "Not logged in today", tone: "urgent" });
  });
});

describe("HealthPanel", () => {
  it("shows the feed per symbol (a future by its contract) and the margin freshness", () => {
    render(<HealthPanel health={H} />);
    expect(within(screen.getByRole("region", { name: "Angel session" })).getByText("Logged in today")).toBeInTheDocument();
    const feed = screen.getByRole("table", { name: "Price feed by symbol" });
    expect(within(within(feed).getByText("NIFTY1!").closest("tr")!).getByText("OK")).toBeInTheDocument();
    expect(within(within(feed).getByText("NIFTY1!").closest("tr")!).getByText("NFO:58875")).toBeInTheDocument();
    expect(within(within(feed).getAllByText("SBIN")[0]!.closest("tr")!).getByText("Stale")).toBeInTheDocument();
    expect(within(within(feed).getByText("FIN1!").closest("tr")!).getByText("No contract today")).toBeInTheDocument();
    const m = screen.getByRole("region", { name: "Margin figures" });
    expect(within(m).getByText("Fresh · 2 min ago")).toBeInTheDocument();
    expect(within(m).getByText("No figure from Angel yet")).toBeInTheDocument();
    expect(within(m).getByText(/Paper trades use an estimate of 15%/)).toBeInTheDocument();
  });

  it("an older core without health → 'Not reported'; an error → unavailable", () => {
    const { unmount } = render(<HealthPanel health={{ session: null, feeds: null, margins: null }} />);
    expect(screen.getAllByText("Not reported by this core.")).toHaveLength(3);
    unmount();
    render(<HealthPanel health={undefined} error />);
    expect(screen.getByText(/unavailable from the core/)).toBeInTheDocument();
  });
});
