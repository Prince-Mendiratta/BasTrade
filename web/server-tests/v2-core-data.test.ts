// v2 Batch D — server-only data layer for long/short + the Latency / Trace view.
//
// Every function here takes a CoreClient (mocked — no network) and returns the
// typed shape a screen consumes. Payloads mirror the core's real responses:
//   • symbols / positions  ← src/server/dashboard.ts (Batch B adds allowLong/allowShort, side)
//   • strategy report      ← src/server/reports.ts ({ rows, bySide }, ?side=, CSV side column)
//   • sides switch         ← POST /api/symbols/:symbol/sides
//   • traces               ← src/server/traces.ts (GET /api/traces?limit=, GET /api/traces/:id)
//   • metrics              ← GET /api/metrics?window= (traces.stages, traces.recorder, clock)
//   • health               ← GET /health ({ ok, service, instance, ts })

import { describe, test, expect } from "vitest";
import type { CoreClient } from "@/lib/core-client";
import { CoreClientError } from "@/lib/core-client-error";
import {
  fetchSymbols,
  fetchPositions,
  fetchStrategyReport,
  fetchReportCsv,
  fetchRecentTraces,
  fetchTrace,
  fetchLatencyMetrics,
  fetchCoreHealth,
  parseTraceId,
  parseLatencyWindow,
  LATENCY_WINDOWS,
} from "@/server/core-data";
import { setSymbolSides } from "@/server/core-mutations";

interface Calls {
  gets: string[];
  posts: Array<{ path: string; body: unknown }>;
}

function stubClient(
  byPath: Record<string, unknown | (() => unknown)>,
  text: Record<string, string> = {},
): { client: CoreClient; calls: Calls } {
  const calls: Calls = { gets: [], posts: [] };
  const resolve = (path: string) => {
    if (!(path in byPath)) throw new Error(`unexpected request ${path}`);
    const v = byPath[path];
    return typeof v === "function" ? (v as () => unknown)() : v;
  };
  const client: CoreClient = {
    async get<T = unknown>(path: string): Promise<T> {
      calls.gets.push(path);
      return resolve(path) as T;
    },
    async post<T = unknown>(path: string, body?: unknown): Promise<T> {
      calls.posts.push({ path, body });
      return resolve(path) as T;
    },
    async put<T = unknown>(): Promise<T> {
      throw new Error("put not expected");
    },
    async getText(path: string): Promise<string> {
      calls.gets.push(path);
      if (!(path in text)) throw new Error(`unexpected text GET ${path}`);
      return text[path]!;
    },
  };
  return { client, calls };
}

const BASE_SYMBOL = {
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
};

// ── long / short ──────────────────────────────────────────────────────────────

describe("fetchSymbols — per-side switches", () => {
  test("passes allowLong / allowShort through from the core", async () => {
    const { client } = stubClient({
      "/api/symbols": { symbols: [{ ...BASE_SYMBOL, allowLong: false, allowShort: true }] },
    });
    const [s] = await fetchSymbols(client);
    expect(s).toMatchObject({ symbol: "RELIANCE", allowLong: false, allowShort: true });
  });

  test("an older core without the switches gets the fail-safe defaults (long on, short off)", async () => {
    const { client } = stubClient({ "/api/symbols": { symbols: [BASE_SYMBOL] } });
    const [s] = await fetchSymbols(client);
    expect(s!.allowLong).toBe(true);
    expect(s!.allowShort).toBe(false);
  });
});

describe("fetchPositions — side", () => {
  test("carries LONG / SHORT on active and closed rows; absent side means LONG", async () => {
    const { client } = stubClient({
      "/api/positions": {
        active: [
          {
            symbol: "SBIN",
            qty: 5,
            entryPrice: 800,
            slPrice: 808,
            targetPrice: 784,
            product: "MIS",
            openedAt: "2026-11-28T04:00:00.000Z",
            side: "SHORT",
          },
          {
            symbol: "INFY",
            qty: 5,
            entryPrice: 1500,
            slPrice: 1485,
            targetPrice: 1530,
            product: "CNC",
            openedAt: "2026-11-28T04:00:00.000Z",
          },
        ],
        closed: [
          {
            id: 9,
            symbol: "SBIN",
            qty: 5,
            product: "MIS",
            entryPrice: 800,
            exitReason: "target",
            pnl: 80,
            openedAt: null,
            closedAt: null,
            side: "SHORT",
          },
        ],
      },
    });
    const res = await fetchPositions(client);
    expect(res.active.map((p) => p.side)).toEqual(["SHORT", "LONG"]);
    expect(res.closed[0]!.side).toBe("SHORT");
    // P&L is the core's number, untouched (a profitable short is positive).
    expect(res.closed[0]!.pnl).toBe(80);
  });
});

const ROW = {
  symbol: "RELIANCE",
  strategyId: null,
  mode: "paper",
  trades: 4,
  wins: 3,
  losses: 1,
  winRate: 0.75,
  grossPnl: 300,
  netPnl: 300,
  avgWin: 120,
  avgLoss: -60,
  maxDrawdown: 60,
  avgTimeInTradeSec: 600,
  exposureRupees: 10000,
};

describe("fetchStrategyReport — side split", () => {
  test("returns rows + the core's bySide and forwards ?side=", async () => {
    const bySide = {
      long: { trades: 4, wins: 3, losses: 1, winRate: 0.75, grossPnl: 300, netPnl: 300 },
      short: { trades: 0, wins: 0, losses: 0, winRate: 0, grossPnl: 0, netPnl: 0 },
      total: { trades: 4, wins: 3, losses: 1, winRate: 0.75, grossPnl: 300, netPnl: 300 },
    };
    const path = "/api/reports/strategy?from=2026-11-01&to=2026-11-28&side=LONG";
    const { client, calls } = stubClient({ [path]: { rows: [{ ...ROW, side: "LONG" }], bySide } });
    const res = await fetchStrategyReport(client, { from: "2026-11-01", to: "2026-11-28", side: "LONG" });
    expect(calls.gets).toEqual([path]);
    expect(res.rows).toHaveLength(1);
    expect(res.rows[0]!.side).toBe("LONG");
    expect(res.bySide).toEqual(bySide);
  });

  test("derives bySide from the rows when the core omits it", async () => {
    const { client } = stubClient({
      "/api/reports/strategy": {
        rows: [
          { ...ROW, side: "LONG" },
          { ...ROW, side: "SHORT", trades: 2, wins: 1, losses: 1, winRate: 0.5, grossPnl: -50, netPnl: -50 },
        ],
      },
    });
    const res = await fetchStrategyReport(client, {});
    expect(res.bySide.long).toMatchObject({ trades: 4, wins: 3, netPnl: 300 });
    expect(res.bySide.short).toMatchObject({ trades: 2, wins: 1, netPnl: -50, winRate: 0.5 });
    expect(res.bySide.total).toMatchObject({ trades: 6, wins: 4, losses: 2, netPnl: 250 });
    expect(res.bySide.total.winRate).toBeCloseTo(4 / 6);
  });

  test("an empty report has zeroed sides", async () => {
    const { client } = stubClient({ "/api/reports/strategy": {} });
    const res = await fetchStrategyReport(client, {});
    expect(res.rows).toEqual([]);
    expect(res.bySide.total).toEqual({ trades: 0, wins: 0, losses: 0, winRate: 0, grossPnl: 0, netPnl: 0 });
  });
});

describe("fetchReportCsv — side filter", () => {
  test("forwards ?side= into the CSV export", async () => {
    const path = "/api/reports/strategy?side=SHORT&format=csv";
    const { client, calls } = stubClient({}, { [path]: "symbol,side\r\n" });
    expect(await fetchReportCsv(client, "strategy", { side: "SHORT" })).toBe("symbol,side\r\n");
    expect(calls.gets).toEqual([path]);
  });
});

describe("setSymbolSides", () => {
  test("POSTs only the switches given to /api/symbols/:symbol/sides", async () => {
    const path = "/api/symbols/M%26M/sides";
    const { client, calls } = stubClient({
      [path]: { ok: true, symbol: "M&M", allowLong: true, allowShort: true },
    });
    const res = await setSymbolSides(client, "M&M", { allowShort: true });
    expect(calls.posts).toEqual([{ path, body: { allowShort: true } }]);
    expect(res).toMatchObject({ allowLong: true, allowShort: true });
  });

  test("propagates the core's 400 (short on a CNC symbol)", async () => {
    const path = "/api/symbols/INFY/sides";
    const { client } = stubClient({
      [path]: () => {
        throw new CoreClientError("allowShort requires product MIS (shorts are intraday only)", 400, {
          ok: false,
          error: "allowShort requires product MIS (shorts are intraday only)",
        });
      },
    });
    await expect(setSymbolSides(client, "INFY", { allowShort: true })).rejects.toMatchObject({
      status: 400,
    });
  });
});

// ── latency / traces ────────────────────────────────────────────────────────

const RECENT = {
  traceId: "t-abc",
  receivedAt: "2026-11-28T04:00:00.000Z",
  symbol: "SBIN",
  action: "SELL",
  strategyId: null,
  outcome: { status: 200, decision: "PLACE", reason: null },
  durationsUs: {
    handler: 1800,
    decide: 40,
    broker: 120000,
    tvDelivery: 900000,
    ltpAge: 300000,
    toFill: 250000,
    fillToProtected: 180000,
  },
  position: { stage: "position.opened", attrs: null },
  eventCount: 14,
};

describe("fetchRecentTraces", () => {
  test("GETs /api/traces?limit=N and unwraps { traces }", async () => {
    const { client, calls } = stubClient({ "/api/traces?limit=25": { traces: [RECENT] } });
    const res = await fetchRecentTraces(client, 25);
    expect(calls.gets).toEqual(["/api/traces?limit=25"]);
    expect(res).toEqual([RECENT]);
  });

  test("no traces yet → empty list", async () => {
    const { client } = stubClient({ "/api/traces?limit=50": {} });
    expect(await fetchRecentTraces(client, 50)).toEqual([]);
  });
});

describe("fetchTrace", () => {
  test("GETs /api/traces/:id (encoded) and returns the timeline", async () => {
    const timeline = {
      traceId: "t:1",
      startedAt: "2026-11-28T04:00:00.000Z",
      startUs: 1,
      totalUs: 500,
      events: [
        { seq: 1, stage: "webhook.received", tsUs: 1, at: "x", durUs: null, sinceStartUs: 0, sincePrevUs: 0, attrs: null },
      ],
      audit: [],
      position: null,
    };
    const { client, calls } = stubClient({ "/api/traces/t%3A1": timeline });
    expect(await fetchTrace(client, "t:1")).toEqual(timeline);
    expect(calls.gets).toEqual(["/api/traces/t%3A1"]);
  });
});

describe("fetchLatencyMetrics", () => {
  test("GETs /api/metrics?window=S and shapes the traces + clock block", async () => {
    const clock = {
      checkedAt: "2026-11-28T03:00:00.000Z",
      source: "chrony",
      ntpEnabled: true,
      ntpSynchronized: true,
      offsetUs: -120,
      error: null,
      driftUs: 7000,
    };
    const { client, calls } = stubClient({
      "/api/metrics?window=3600": {
        webhooks_total: 3,
        traces: {
          window_sec: 3600,
          include: { system: false, rejected: false },
          rows: 42,
          truncated: false,
          stages: { "decide.end": { count: 3, p50: 40, p95: 60, p99: 70, max: 75 } },
          recorder: { buffered: 0, dropped: 2, flushed: 40, flushErrors: 0, badEvents: 0 },
        },
        clock,
      },
    });
    const m = await fetchLatencyMetrics(client, 3600);
    expect(calls.gets).toEqual(["/api/metrics?window=3600"]);
    expect(m).toEqual({
      tracing: true,
      windowSec: 3600,
      rows: 42,
      truncated: false,
      stages: { "decide.end": { count: 3, p50: 40, p95: 60, p99: 70, max: 75 } },
      recorder: { buffered: 0, dropped: 2, flushed: 40, flushErrors: 0, badEvents: 0 },
      clock,
    });
  });

  test("a core without tracing (no traces block) reports tracing:false, empty stages", async () => {
    const { client } = stubClient({ "/api/metrics?window=86400": { webhooks_total: 0, clock: null } });
    const m = await fetchLatencyMetrics(client, 86400);
    expect(m).toEqual({
      tracing: false,
      windowSec: 86400,
      rows: 0,
      truncated: false,
      stages: {},
      recorder: null,
      clock: null,
    });
  });
});

describe("fetchCoreHealth", () => {
  test("GETs /health and returns the instance", async () => {
    const { client } = stubClient({ "/health": { ok: true, service: "bastrade", instance: "dev", ts: 1 } });
    expect(await fetchCoreHealth(client)).toEqual({ ok: true, instance: "dev" });
  });

  test("an older core without instance → null", async () => {
    const { client } = stubClient({ "/health": { ok: true, service: "bastrade", ts: 1 } });
    expect(await fetchCoreHealth(client)).toEqual({ ok: true, instance: null });
  });
});

describe("input parsers for the trace server fns", () => {
  test("parseTraceId accepts the core's id charset and rejects anything else", () => {
    expect(parseTraceId({ id: "t-1:ab_C" })).toBe("t-1:ab_C");
    for (const bad of [{ id: "" }, { id: "../etc" }, { id: "a b" }, { id: "x".repeat(65) }, {}, null, "t-1"]) {
      expect(() => parseTraceId(bad)).toThrow();
    }
  });

  test("parseLatencyWindow only allows the three offered windows (default 24 h)", () => {
    expect(LATENCY_WINDOWS.map((w) => w.sec)).toEqual([3600, 86400, 604800]);
    expect(parseLatencyWindow({ windowSec: 3600 })).toBe(3600);
    expect(parseLatencyWindow({ windowSec: 604800 })).toBe(604800);
    expect(parseLatencyWindow({ windowSec: 5 })).toBe(86400);
    expect(parseLatencyWindow({})).toBe(86400);
    expect(parseLatencyWindow(null)).toBe(86400);
  });
});
