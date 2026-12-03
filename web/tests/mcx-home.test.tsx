// MCX M8 — Home: deployed capital reads the core's *Unknown flag; the MCX card ("MCX open until 23:55;
// square-off 23:00; last entry 22:30"), its notes and MCX lockouts; MCX feed rows and margin rows.

import { describe, it, expect } from "vitest";
import { render, screen, within } from "@testing-library/react";
import { STATUS_V2 } from "@/test/fixtures";
import { HomeDashboard } from "@/components/home/home-dashboard";
import { HealthPanel } from "@/components/home/health-panel";
import type { CoreStatus, CoreSystemHealth } from "@/server/core-data";
import { WINTER_DAY } from "./mcx-fixtures";

const STATUS: CoreStatus = {
  ...STATUS_V2,
  sessionValid: true,
  capitalConfirmed: true,
  killSwitch: true,
  openPositions: 1,
  realizedPnl: 0,
  maxDailyLoss: 5000,
  totalCapital: 1_000_000,
  paperTotalCapital: 500_000,
  tradesCount: 1,
  halted: false,
  marketOpen: false,
  latencyP50: null,
  latencyP95: null,
  deployedCapital: 250_000,
  deployedCapitalUnknown: false,
  nowIst: "20:00",
  date: "2026-12-09",
  stoppedOutToday: ["FUT:MCX:CRUDEOIL", "SBIN"],
  mcx: { enabled: true, date: "2026-12-09", today: WINTER_DAY, inSession: true, phase: "open" },
};

const renderHome = (o: Partial<CoreStatus> = {}) => render(<HomeDashboard status={{ ...STATUS, ...o }} globalPaperMode />);

describe("Home — MCX", () => {
  it("the evening segment: open until 23:55, square-off 23:00, last entry 22:30; ON", () => {
    renderHome();
    const card = screen.getByRole("region", { name: "MCX" });
    expect(within(card).getByText("MCX open until 23:55")).toBeInTheDocument();
    expect(within(card).getByText("Square-off 23:00; last entry 22:30.")).toBeInTheDocument();
    expect(within(card).getByText("ON")).toBeInTheDocument();
  });

  it("MCX lockouts only (an equity lockout is not an MCX one), locked until midnight", () => {
    renderHome();
    const locks = screen.getByRole("region", { name: "MCX locked for today" });
    expect(within(locks).getByText("CRUDEOIL (MCX)")).toBeInTheDocument();
    expect(within(locks).getByText("Every MCX CRUDEOIL symbol is locked until midnight.")).toBeInTheDocument();
    expect(within(locks).queryByText("SBIN")).toBeNull();
  });

  it("an evening-only day and a switched-off segment say so", () => {
    renderHome({ mcx: { enabled: false, date: "2026-12-17", today: { ...WINTER_DAY, dayKind: "evening_only", open: "17:00", sessions: [{ open: "17:00", close: "23:55" }], entryStart: "17:15", dayEntryStart: "17:15" }, inSession: false, phase: "before_open" } });
    const card = screen.getByRole("region", { name: "MCX" });
    expect(within(card).getByText("MCX opens at 17:00")).toBeInTheDocument();
    expect(within(card).getByText(/switched off \(Settings → MCX\)/)).toBeInTheDocument();
    expect(within(card).getByText("Evening session only: MCX opens at 17:00.")).toBeInTheDocument();
    expect(within(card).getByText("OFF")).toBeInTheDocument();
  });

  it("no MCX block from an older core", () => {
    renderHome({ mcx: null });
    expect(screen.queryByRole("region", { name: "MCX" })).toBeNull();
  });

  it("deployed capital: 'Unknown' (not '—' or ₹0) when the core flags it", () => {
    renderHome({ deployedCapital: null, deployedCapitalUnknown: true });
    expect(screen.getByTestId("deployed-capital")).toHaveTextContent("Unknown");
    expect(screen.getByText(/an open MCX position has no ₹ value per point/)).toBeInTheDocument();
  });

  it("deployed capital known: the ₹ figure", () => {
    renderHome();
    expect(screen.getByTestId("deployed-capital")).toHaveTextContent(/2,50,000/);
  });
});

describe("System health — MCX rows", () => {
  const H: CoreSystemHealth = {
    session: null,
    feeds: {
      ltpState: "open",
      orderUpdatesState: "open",
      bySymbol: { "MCX:CRUDEOIL1!": { label: "MCX:576264", tickAgeMs: 900, stale: false }, "NIFTY1!": { label: "NFO:58875", tickAgeMs: 800, stale: false } },
    },
    margins: {
      maxAgeS: 600,
      fallbackPct: 15,
      contracts: [{ contract: "CRUDEOIL18DEC26FUT", underlying: "CRUDEOIL", exchange: "MCX", expiry: "2026-12-18", lotSize: 100, perLot: 120_000, asOf: "x", ageS: 60, source: "angel", fresh: true }],
    },
  };

  it("an MCX symbol reads as its ticker with an MCX badge; its feed label and margin row show", () => {
    render(<HealthPanel health={H} />);
    const feed = screen.getByRole("table", { name: "Price feed by symbol" });
    const row = within(feed).getByText("CRUDEOIL1!").closest("tr")!;
    expect(within(row).getByText("MCX")).toBeInTheDocument();
    expect(within(row).getByText("MCX:576264")).toBeInTheDocument();
    expect(within(row).getByText("OK")).toBeInTheDocument();
    const m = screen.getByRole("region", { name: "Margin figures" });
    expect(within(m).getByText("CRUDEOIL18DEC26FUT")).toBeInTheDocument();
    expect(within(m).getByText("MCX")).toBeInTheDocument();
  });
});
