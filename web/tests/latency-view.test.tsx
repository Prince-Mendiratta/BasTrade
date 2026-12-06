// v2 Batch D — the Latency / Trace screen.
//
//   • Recent alerts: time, symbol, side, outcome and key durations (ms); a row
//     opens that alert's timeline.
//   • Timeline: each stage with its ms offset as a simple waterfall + attrs, and
//     the position / audit rows the alert produced.
//   • Stage percentiles (p50/p95/p99/max) for 1 h / 24 h / 7 d.
//   • Clock health with the drift warning.
//   • A core that is down, or has no data yet, is handled without a crash.

import { describe, it, expect, vi, beforeEach } from "vitest";
import type { ReactNode } from "react";
import { render, screen, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { renderHook, waitFor } from "@testing-library/react";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import type {
  CoreLatencyMetrics,
  CoreRecentTrace,
  CoreTraceTimeline,
} from "@/server/core-data";

const getRecentTraces = vi.fn();
const getTrace = vi.fn();
const getLatencyMetrics = vi.fn();
const getCoreHealth = vi.fn();
vi.mock("@/server/core-fns", () => ({
  getRecentTraces: (...a: unknown[]) => getRecentTraces(...a),
  getTrace: (...a: unknown[]) => getTrace(...a),
  getLatencyMetrics: (...a: unknown[]) => getLatencyMetrics(...a),
  getCoreHealth: (...a: unknown[]) => getCoreHealth(...a),
}));

import { RecentAlertsTable } from "@/components/latency/recent-alerts-table";
import { TraceTimeline } from "@/components/latency/trace-timeline";
import { StagePercentiles } from "@/components/latency/stage-percentiles";
import { ClockHealthCard } from "@/components/latency/clock-health-card";
import {
  useRecentTraces,
  useTrace,
  useLatencyMetrics,
  recentTracesQueryOptions,
  traceQueryOptions,
  latencyMetricsQueryOptions,
} from "@/lib/queries";
import { Route } from "@/routes/_authed/latency";
import { EXTRA_TITLES, NAV_ITEMS } from "@/components/shell/nav-items";

const LatencyPage = Route.options.component as () => ReactNode;

const PLACED: CoreRecentTrace = {
  traceId: "01JTRACEPLACED",
  receivedAt: "2026-11-28T04:00:05.000Z",
  symbol: "SBIN",
  action: "SELL",
  strategyId: null,
  outcome: { status: 200, decision: "PLACE", reason: null },
  durationsUs: {
    handler: 1_800,
    decide: 40,
    broker: 120_000,
    tvDelivery: 900_000,
    ltpAge: 300_000,
    toFill: 250_000,
    fillToProtected: 180_000,
  },
  position: { stage: "position.opened", attrs: null },
  eventCount: 14,
};

const SKIPPED: CoreRecentTrace = {
  ...PLACED,
  traceId: "01JTRACESKIP",
  symbol: "RELIANCE",
  action: "BUY",
  outcome: { status: 200, decision: "SKIP", reason: "stopped_out_today" },
  durationsUs: {
    handler: 900,
    decide: 30,
    broker: null,
    tvDelivery: null,
    ltpAge: null,
    toFill: null,
    fillToProtected: null,
  },
  position: null,
};

const TIMELINE: CoreTraceTimeline = {
  traceId: "01JTRACEPLACED",
  startedAt: "2026-11-28T04:00:05.000Z",
  startUs: 1_000_000,
  totalUs: 2_000,
  events: [
    { seq: 1, stage: "webhook.received", tsUs: 1_000_000, at: "", durUs: null, sinceStartUs: 0, sincePrevUs: 0, attrs: null },
    {
      seq: 2,
      stage: "decide.end",
      tsUs: 1_001_000,
      at: "",
      durUs: 400,
      sinceStartUs: 1_000,
      sincePrevUs: 1_000,
      attrs: { decision: "PLACE", side: "SELL" },
    },
    { seq: 3, stage: "webhook.response", tsUs: 1_002_000, at: "", durUs: null, sinceStartUs: 2_000, sincePrevUs: 1_000, attrs: { status: 200 } },
  ],
  audit: [{ id: 11, type: "webhook", decision: "PLACE", reason: null, ts: "2026-11-28T04:00:05.000Z" }],
  position: {
    id: 4,
    symbol: "SBIN",
    side: "SHORT",
    qty: 5,
    status: "open",
    mode: "paper",
    entry_price: 800,
    sl_price: 808,
    target_price: 784,
    exit_reason: null,
    pnl: null,
  },
};

const METRICS: CoreLatencyMetrics = {
  tracing: true,
  windowSec: 86_400,
  rows: 120,
  truncated: false,
  stages: {
    "decide.end": { count: 30, p50: 40, p95: 60, p99: 80, max: 95 },
    "webhook.total": { count: 30, p50: 1_800, p95: 2_500, p99: 3_100, max: 4_000 },
  },
  recorder: { buffered: 0, dropped: 0, flushed: 120, flushErrors: 0, badEvents: 0 },
  clock: {
    checkedAt: "2026-11-28T03:00:00.000Z",
    source: "chrony",
    ntpEnabled: true,
    ntpSynchronized: true,
    offsetUs: 150,
    error: null,
    driftUs: 300,
  },
};

function wrap() {
  const qc = new QueryClient({ defaultOptions: { queries: { retry: false } } });
  return ({ children }: { children: ReactNode }) => (
    <QueryClientProvider client={qc}>{children}</QueryClientProvider>
  );
}

beforeEach(() => {
  vi.clearAllMocks();
  getRecentTraces.mockResolvedValue([PLACED, SKIPPED]);
  getTrace.mockResolvedValue(TIMELINE);
  getLatencyMetrics.mockResolvedValue(METRICS);
  getCoreHealth.mockResolvedValue({ ok: true, instance: "dev" });
});

describe("RecentAlertsTable", () => {
  it("shows time, symbol, side, outcome and key durations in ms", () => {
    render(<RecentAlertsTable traces={[PLACED, SKIPPED]} onOpen={() => {}} />);
    const table = screen.getByRole("table", { name: /recent alerts/i });
    const sbin = within(table).getByText("SBIN").closest("tr")!;
    expect(within(sbin).getByText("Short")).toBeInTheDocument();
    expect(within(sbin).getByText("Placed")).toBeInTheDocument();
    expect(within(sbin).getByText("1.8 ms")).toBeInTheDocument(); // handler
    expect(within(sbin).getByText("120 ms")).toBeInTheDocument(); // broker
    expect(within(sbin).getByText("250 ms")).toBeInTheDocument(); // to fill
    expect(within(sbin).getByText("180 ms")).toBeInTheDocument(); // fill → protected
    expect(within(sbin).getByText("900 ms")).toBeInTheDocument(); // TradingView delivery

    const rel = within(table).getByText("RELIANCE").closest("tr")!;
    expect(within(rel).getByText("Long")).toBeInTheDocument();
    expect(within(rel).getByText("Skipped")).toBeInTheDocument();
    expect(within(rel).getByText("Stopped out today")).toBeInTheDocument();
  });

  it("opening a row calls onOpen with that trace id", async () => {
    const onOpen = vi.fn();
    render(<RecentAlertsTable traces={[PLACED, SKIPPED]} onOpen={onOpen} />);
    await userEvent.click(screen.getByRole("button", { name: /timeline.*SBIN/i }));
    expect(onOpen).toHaveBeenCalledWith("01JTRACEPLACED");
  });

  it("shows an empty state before any alert has arrived", () => {
    render(<RecentAlertsTable traces={[]} onOpen={() => {}} />);
    expect(screen.getByText(/no alerts yet/i)).toBeInTheDocument();
  });
});

describe("TraceTimeline", () => {
  it("lists each stage with its ms offset and a waterfall bar", () => {
    render(<TraceTimeline trace={TIMELINE} />);
    const list = screen.getByRole("list", { name: /timeline/i });
    const items = within(list).getAllByRole("listitem");
    expect(items).toHaveLength(3);
    expect(items[0]).toHaveTextContent(/alert received/i);
    expect(items[1]).toHaveTextContent(/decision made/i);
    expect(items[1]).toHaveTextContent("+1.0 ms");
    expect(items[1]).toHaveTextContent("0.40 ms");
    expect(within(items[1]!).getByTestId("waterfall-bar")).toHaveStyle({ left: "30%", width: "20%" });
  });

  it("shows a stage's attrs", () => {
    render(<TraceTimeline trace={TIMELINE} />);
    const list = screen.getByRole("list", { name: /timeline/i });
    const item = within(list).getAllByRole("listitem")[1]!;
    expect(item).toHaveTextContent("decision");
    expect(item).toHaveTextContent("PLACE");
  });

  it("summarises the position the alert opened (side, entry, stop, target)", () => {
    render(<TraceTimeline trace={TIMELINE} />);
    const pos = screen.getByRole("region", { name: /position/i });
    expect(within(pos).getByText("Short")).toBeInTheDocument();
    expect(pos).toHaveTextContent("₹800.00");
    expect(pos).toHaveTextContent("₹808.00");
    expect(pos).toHaveTextContent("₹784.00");
  });
});

describe("StagePercentiles", () => {
  it("shows p50 / p95 / p99 / max per stage in ms", () => {
    render(<StagePercentiles metrics={METRICS} />);
    const table = screen.getByRole("table", { name: /stage percentiles/i });
    const row = within(table).getByText(/handler total/i).closest("tr")!;
    expect(within(row).getByText("30")).toBeInTheDocument();
    expect(within(row).getByText("1.8 ms")).toBeInTheDocument();
    expect(within(row).getByText("2.5 ms")).toBeInTheDocument();
    expect(within(row).getByText("3.1 ms")).toBeInTheDocument();
    expect(within(row).getByText("4.0 ms")).toBeInTheDocument();
  });

  it("explains an empty window and a core that isn't recording", () => {
    const { rerender } = render(<StagePercentiles metrics={{ ...METRICS, stages: {} }} />);
    expect(screen.getByText(/no timings in this window/i)).toBeInTheDocument();
    rerender(<StagePercentiles metrics={{ ...METRICS, tracing: false, stages: {} }} />);
    expect(screen.getByText(/not recording traces/i)).toBeInTheDocument();
  });

  it("flags a truncated window", () => {
    render(<StagePercentiles metrics={{ ...METRICS, truncated: true }} />);
    expect(screen.getByText(/most recent .* events/i)).toBeInTheDocument();
  });
});

describe("ClockHealthCard", () => {
  it("shows a healthy clock", () => {
    render(<ClockHealthCard clock={METRICS.clock} instance="dev" />);
    expect(screen.getByText(/ntp synchronised/i)).toBeInTheDocument();
    expect(screen.queryByRole("alert")).not.toBeInTheDocument();
    expect(screen.getByText("dev")).toBeInTheDocument();
  });

  it("warns when the trace clock has drifted more than 5 ms", () => {
    render(<ClockHealthCard clock={{ ...METRICS.clock!, driftUs: 7_000 }} instance={null} />);
    expect(screen.getByRole("alert")).toHaveTextContent(/7\.0 ms/);
  });

  it("says when there is no reading yet", () => {
    render(<ClockHealthCard clock={null} instance={null} />);
    expect(screen.getByText(/no clock reading yet/i)).toBeInTheDocument();
  });
});

describe("latency queries", () => {
  it("use hierarchical keys and poll the live lists", () => {
    expect(recentTracesQueryOptions(50).queryKey).toEqual(["traces", "recent", 50]);
    expect(recentTracesQueryOptions(50).refetchInterval).toBeGreaterThan(0);
    expect(traceQueryOptions("abc").queryKey).toEqual(["traces", "one", "abc"]);
    expect(latencyMetricsQueryOptions(3600).queryKey).toEqual(["metrics", "latency", 3600]);
  });

  it("call the server fns with { data }", async () => {
    const w = wrap();
    const a = renderHook(() => useRecentTraces(25), { wrapper: w });
    const b = renderHook(() => useTrace("01JTRACEPLACED"), { wrapper: w });
    const c = renderHook(() => useLatencyMetrics(3600), { wrapper: w });
    await waitFor(() => expect(a.result.current.isSuccess && b.result.current.isSuccess && c.result.current.isSuccess).toBe(true));
    expect(getRecentTraces).toHaveBeenCalledWith({ data: { limit: 25 } });
    expect(getTrace).toHaveBeenCalledWith({ data: { id: "01JTRACEPLACED" } });
    expect(getLatencyMetrics).toHaveBeenCalledWith({ data: { windowSec: 3600 } });
  });

  it("useTrace stays idle without an id", () => {
    const { result } = renderHook(() => useTrace(null), { wrapper: wrap() });
    expect(result.current.fetchStatus).toBe("idle");
    expect(getTrace).not.toHaveBeenCalled();
  });
});

describe("Latency page", () => {
  it("is reached from Settings → Advanced, not the primary navigation", () => {
    // Simple-UX: reached from Settings → Advanced, with its own page title (not in the four-item nav).
    expect(NAV_ITEMS.some((n) => n.to === "/latency")).toBe(false);
    expect(EXTRA_TITLES["/latency"]).toBe("Alert timing");
  });

  it("renders alerts, percentiles and clock health; a row opens its timeline", async () => {
    render(<LatencyPage />, { wrapper: wrap() });
    expect(await screen.findByRole("table", { name: /recent alerts/i })).toBeInTheDocument();
    expect(await screen.findByRole("table", { name: /stage percentiles/i })).toBeInTheDocument();
    expect(await screen.findByText(/ntp synchronised/i)).toBeInTheDocument();

    await userEvent.click(screen.getByRole("button", { name: /timeline.*SBIN/i }));
    const dialog = await screen.findByRole("dialog");
    expect(await within(dialog).findByRole("list", { name: /timeline/i })).toBeInTheDocument();
    expect(getTrace).toHaveBeenCalledWith({ data: { id: "01JTRACEPLACED" } });
  });

  it("switching the window re-fetches the percentiles for that window", async () => {
    render(<LatencyPage />, { wrapper: wrap() });
    await screen.findByRole("table", { name: /stage percentiles/i });
    await userEvent.click(screen.getByRole("radio", { name: /^1 h$/i }));
    await waitFor(() => expect(getLatencyMetrics).toHaveBeenCalledWith({ data: { windowSec: 3600 } }));
    await userEvent.click(screen.getByRole("radio", { name: /^7 d$/i }));
    await waitFor(() => expect(getLatencyMetrics).toHaveBeenCalledWith({ data: { windowSec: 604_800 } }));
  });

  it("a core that is down shows a friendly message with a retry, not a crash", async () => {
    getRecentTraces.mockRejectedValue(new TypeError("fetch failed"));
    getLatencyMetrics.mockRejectedValue(new TypeError("fetch failed"));
    getCoreHealth.mockRejectedValue(new TypeError("fetch failed"));
    render(<LatencyPage />, { wrapper: wrap() });
    const alerts = await screen.findAllByText(/can.t reach the trading core/i);
    expect(alerts.length).toBeGreaterThanOrEqual(1);
    expect(screen.getAllByRole("button", { name: /try again/i }).length).toBeGreaterThanOrEqual(1);
  });

  it("a core with no data yet shows empty states", async () => {
    getRecentTraces.mockResolvedValue([]);
    getLatencyMetrics.mockResolvedValue({ ...METRICS, stages: {}, rows: 0, clock: null });
    render(<LatencyPage />, { wrapper: wrap() });
    expect(await screen.findByText(/no alerts yet/i)).toBeInTheDocument();
    expect(await screen.findByText(/no timings in this window/i)).toBeInTheDocument();
    expect(await screen.findByText(/no clock reading yet/i)).toBeInTheDocument();
  });
});
