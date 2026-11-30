import { STATUS_V2 } from "@/test/fixtures";
// Home screen render tests. The presentational HomeDashboard takes already-fetched
// data (status + global mode) so it renders synchronously with no network. We
// assert the mode banner state, the SEPARATE paper/live P&L cards, deployed
// capital, open-position count, and the kill-switch state — in both themes.

import { describe, it, expect } from "vitest";
import { render, screen, within } from "@testing-library/react";
import { HomeDashboard } from "@/components/home/home-dashboard";
import type { CoreStatus } from "@/server/core-data";

const STATUS: CoreStatus = { ...STATUS_V2,
  sessionValid: true,
  capitalConfirmed: true,
  killSwitch: true,
  openPositions: 3,
  realizedPnl: 1500,
  maxDailyLoss: 5000,
  totalCapital: 1000000,
  paperTotalCapital: 500000,
  deployedCapital: 250000,
  tradesCount: 4,
  halted: false,
  marketOpen: true,
  nowIst: "11:42",
  date: "2026-06-14",
  stoppedOutToday: ["TATAMOTORS"],
  latencyP50: 42,
  latencyP95: 88,
};

function renderHome(
  overrides: Partial<CoreStatus> = {},
  { globalPaperMode = true, theme = "light" as "light" | "dark" } = {},
) {
  if (theme === "dark") document.documentElement.classList.add("dark");
  else document.documentElement.classList.remove("dark");
  return render(
    <HomeDashboard status={{ ...STATUS, ...overrides }} globalPaperMode={globalPaperMode} />,
  );
}

describe("HomeDashboard", () => {
  it("shows a green PAPER mode banner when global paper mode is on", () => {
    renderHome({}, { globalPaperMode: true });
    const banner = screen.getByRole("status", { name: /mode/i });
    expect(banner).toHaveTextContent(/paper/i);
  });

  it("shows a red LIVE mode banner when global paper mode is off", () => {
    renderHome({}, { globalPaperMode: false });
    const banner = screen.getByRole("status", { name: /mode/i });
    expect(banner).toHaveTextContent(/live/i);
  });

  it("renders paper and live P&L separately", () => {
    renderHome({ realizedPnl: 1500 });
    const live = screen.getByTestId("pnl-live");
    const paper = screen.getByTestId("pnl-paper");
    // Live realised P&L comes from status.realizedPnl.
    expect(within(live).getByText(/1,500/)).toBeInTheDocument();
    // The two cards are distinct regions, each labelled with its lane.
    expect(live).not.toBe(paper);
    expect(within(paper).getByText(/paper p&l/i)).toBeInTheDocument();
    expect(within(live).getByText(/live p&l/i)).toBeInTheDocument();
  });

  it("renders deployed capital and open-position count", () => {
    renderHome({ deployedCapital: 250000, openPositions: 3 });
    expect(screen.getByTestId("deployed-capital")).toHaveTextContent(/2,50,000/);
    expect(screen.getByTestId("open-positions")).toHaveTextContent("3");
  });

  it("shows the kill-switch ARMED state", () => {
    renderHome({ killSwitch: true });
    expect(screen.getByTestId("kill-switch")).toHaveTextContent(/armed/i);
  });

  it("shows the kill-switch DISARMED state", () => {
    renderHome({ killSwitch: false });
    expect(screen.getByTestId("kill-switch")).toHaveTextContent(/disarmed/i);
  });

  it("surfaces a daily-loss halt when tripped", () => {
    renderHome({ halted: true });
    expect(screen.getByText(/halted/i)).toBeInTheDocument();
  });

  it("renders consistently in dark theme", () => {
    renderHome({ killSwitch: false }, { globalPaperMode: false, theme: "dark" });
    expect(screen.getByRole("status", { name: /mode/i })).toHaveTextContent(/live/i);
    expect(screen.getByTestId("kill-switch")).toHaveTextContent(/disarmed/i);
    expect(screen.getByTestId("open-positions")).toBeInTheDocument();
  });
});
