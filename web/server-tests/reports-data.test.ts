// Unit tests for the Reports read-path shapers (web/app/server/core-data.ts).
//
// These are the PURE functions behind the Reports server functions. Each takes a
// CoreClient + a filter object and returns the typed shape the Reports screen
// consumes. Tested against a MOCKED core-client (no real network, no TanStack
// Start runtime), so the filter→query-string forwarding and the cross-lane
// notes[] caveat (preserved verbatim) are locked down.
//
// Shapes confirmed against src/server/reports.ts:
//   • system   ← buildSystemReport (range, filters, webhooks, orders, latency,
//                reconnects, halts, sessionDowntimeMinutes, openPositionsSnapshot,
//                notes[])
//   • strategy ← positionsRepo.summarizeStrategy → { rows: StrategySummaryRow[] }
//   • CSV      ← the same endpoints with ?format=csv (text passthrough)

import { describe, test, expect } from "vitest";
import type { CoreClient } from "@/lib/core-client";
import {
  fetchSystemReport,
  fetchStrategyReport,
  fetchReportCsv,
  type ReportFilters,
} from "@/server/core-data";

/** A CoreClient stub recording GET (json) and getText (csv) paths. */
function stubClient(opts: {
  json?: Record<string, unknown>;
  text?: Record<string, string>;
}): { client: CoreClient; gets: string[]; texts: string[] } {
  const gets: string[] = [];
  const texts: string[] = [];
  const client: CoreClient = {
    async get<T = unknown>(path: string): Promise<T> {
      gets.push(path);
      if (!opts.json || !(path in opts.json)) throw new Error(`unexpected GET ${path}`);
      return opts.json[path] as T;
    },
    async post<T = unknown>(): Promise<T> {
      throw new Error("post not expected in report tests");
    },
    async put<T = unknown>(): Promise<T> {
      throw new Error("put not expected in report tests");
    },
    async getText(path: string): Promise<string> {
      texts.push(path);
      if (!opts.text || !(path in opts.text)) throw new Error(`unexpected getText ${path}`);
      return opts.text[path]!;
    },
  };
  return { client, gets, texts };
}

const SYSTEM_PAYLOAD = {
  range: { from: "2026-06-01", to: "2026-06-14" },
  filters: { mode: "live" as const },
  webhooks: { total: 42, byReason: { stopped_out_today: 3, band_breached: 1 } },
  orders: { placed: { paper: 5, live: 7 }, errors: 2 },
  latency: { p50: 41, p95: 88, samples: 30 },
  reconnects: { ltpFeed: 0, orderUpdates: 0 },
  halts: { paperHaltMinutes: 0, liveHaltMinutes: 0 },
  sessionDowntimeMinutes: 0,
  openPositionsSnapshot: { paper: 1, live: 2 },
  // The core attaches this caveat whenever a mode filter is set, because
  // audit_log has no mode column yet (cross-lane). It MUST survive the shaper.
  notes: [
    "webhooks, errors, latency, and skip-reason histogram are cross-lane until audit_log carries mode.",
  ],
};

describe("fetchSystemReport", () => {
  test("maps the core system report and preserves the cross-lane notes[] caveat", async () => {
    const { client, gets } = stubClient({
      json: { "/api/reports/system?from=2026-06-01&to=2026-06-14&mode=live": SYSTEM_PAYLOAD },
    });
    const filters: ReportFilters = { from: "2026-06-01", to: "2026-06-14", mode: "live" };
    const report = await fetchSystemReport(client, filters);

    expect(gets).toEqual(["/api/reports/system?from=2026-06-01&to=2026-06-14&mode=live"]);
    expect(report.webhooks.total).toBe(42);
    expect(report.webhooks.byReason).toEqual({ stopped_out_today: 3, band_breached: 1 });
    expect(report.orders.placed).toEqual({ paper: 5, live: 7 });
    expect(report.orders.errors).toBe(2);
    expect(report.latency).toEqual({ p50: 41, p95: 88, samples: 30 });
    expect(report.openPositionsSnapshot).toEqual({ paper: 1, live: 2 });
    // The caveat is preserved verbatim (cross-lane honesty).
    expect(report.notes).toHaveLength(1);
    expect(report.notes[0]).toMatch(/cross-lane until audit_log carries mode/);
  });

  test("forwards only the provided filters (no empty params) and has no notes when mode is unset", async () => {
    const noNotes = { ...SYSTEM_PAYLOAD, filters: {}, notes: [] as string[] };
    const { client, gets } = stubClient({
      json: { "/api/reports/system?from=2026-06-01&to=2026-06-14": noNotes },
    });
    const report = await fetchSystemReport(client, { from: "2026-06-01", to: "2026-06-14" });
    // No mode → the param is omitted entirely (not `mode=undefined`).
    expect(gets).toEqual(["/api/reports/system?from=2026-06-01&to=2026-06-14"]);
    expect(report.notes).toEqual([]);
  });

  test("preserves null latency percentiles (< 5 samples)", async () => {
    const { client } = stubClient({
      json: {
        "/api/reports/system?from=2026-06-01&to=2026-06-14": {
          ...SYSTEM_PAYLOAD,
          filters: {},
          notes: [],
          latency: { p50: null, p95: null, samples: 2 },
        },
      },
    });
    const report = await fetchSystemReport(client, { from: "2026-06-01", to: "2026-06-14" });
    expect(report.latency.p50).toBeNull();
    expect(report.latency.p95).toBeNull();
  });
});

const STRATEGY_ROWS = [
  {
    symbol: "RELIANCE",
    strategyId: "ema-cross",
    mode: "live" as const,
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
  {
    symbol: "INFY",
    strategyId: null,
    mode: "paper" as const,
    trades: 4,
    wins: 1,
    losses: 3,
    winRate: 0.25,
    grossPnl: -200,
    netPnl: -200,
    avgWin: 100,
    avgLoss: -100,
    maxDrawdown: 320,
    avgTimeInTradeSec: 1800,
    exposureRupees: 60000,
  },
];

describe("fetchStrategyReport", () => {
  test("unwraps { rows } and forwards every filter to the query string", async () => {
    const path =
      "/api/reports/strategy?from=2026-06-01&to=2026-06-14&mode=live&symbol=RELIANCE&strategyId=ema-cross";
    const { client, gets } = stubClient({ json: { [path]: { rows: STRATEGY_ROWS } } });
    const { rows } = await fetchStrategyReport(client, {
      from: "2026-06-01",
      to: "2026-06-14",
      mode: "live",
      symbol: "RELIANCE",
      strategyId: "ema-cross",
    });
    expect(gets).toEqual([path]);
    expect(rows).toHaveLength(2);
    expect(rows[0]).toMatchObject({ symbol: "RELIANCE", strategyId: "ema-cross", trades: 10 });
    // The null-strategy bucket survives as null (not coerced to a string).
    expect(rows[1]!.strategyId).toBeNull();
  });

  test("returns an empty array when the core sends no rows", async () => {
    const path = "/api/reports/strategy?from=2026-06-01&to=2026-06-14";
    const { client } = stubClient({ json: { [path]: {} } });
    expect((await fetchStrategyReport(client, { from: "2026-06-01", to: "2026-06-14" })).rows).toEqual([]);
  });
});

describe("fetchReportCsv", () => {
  test("streams the system CSV with format=csv appended and filters forwarded", async () => {
    const path = "/api/reports/system?from=2026-06-01&to=2026-06-14&mode=live&format=csv";
    const csv = "metric,value\r\nwebhooksTotal,42\r\n";
    const { client, texts } = stubClient({ text: { [path]: csv } });
    const out = await fetchReportCsv(client, "system", {
      from: "2026-06-01",
      to: "2026-06-14",
      mode: "live",
    });
    expect(texts).toEqual([path]);
    expect(out).toBe(csv);
  });

  test("streams the strategy CSV with all filters forwarded", async () => {
    const path =
      "/api/reports/strategy?from=2026-06-01&to=2026-06-14&symbol=RELIANCE&format=csv";
    const csv = "symbol,strategyId,mode,trades\r\nRELIANCE,ema-cross,live,10\r\n";
    const { client, texts } = stubClient({ text: { [path]: csv } });
    const out = await fetchReportCsv(client, "strategy", {
      from: "2026-06-01",
      to: "2026-06-14",
      symbol: "RELIANCE",
    });
    expect(texts).toEqual([path]);
    expect(out).toBe(csv);
  });
});
