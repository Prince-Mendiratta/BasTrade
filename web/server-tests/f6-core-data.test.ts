// Wave 2 F6 — the server-only data layer for futures (mocked CoreClient, no network).
// Payloads mirror the core: src/server/futuresView.ts (positions, quote, futures report,
// margins health), src/server/futuresSettings.ts (GET/PUT /api/futures-settings),
// src/server/capital.ts (futMarginBudget), src/server/dashboard.ts (FUT symbol fields, EOD times).

import { describe, test, expect } from "vitest";
import type { CoreClient } from "@/lib/core-client";
import { CoreClientError } from "@/lib/core-client-error";
import {
  fetchSymbols,
  fetchPositions,
  fetchStatus,
  fetchSettings,
  fetchFuturesSettings,
  fetchFuturesQuote,
  fetchFuturesReport,
  fetchSystemHealth,
} from "@/server/core-data";
import {
  saveSymbolConfig,
  updateSettings,
  updateFuturesSettings,
  confirmCapital,
} from "@/server/core-mutations";

interface Calls {
  gets: string[];
  posts: Array<{ path: string; body: unknown }>;
  puts: Array<{ path: string; body: unknown }>;
}

function stubClient(byPath: Record<string, unknown | (() => unknown)>): { client: CoreClient; calls: Calls } {
  const calls: Calls = { gets: [], posts: [], puts: [] };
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
    async put<T = unknown>(path: string, body?: unknown): Promise<T> {
      calls.puts.push({ path, body });
      return resolve(path) as T;
    },
    async getText(path: string): Promise<string> {
      calls.gets.push(path);
      return String(resolve(path));
    },
  };
  return { client, calls };
}

describe("symbols", () => {
  test("an equity row defaults kind EQ / exitMode pct; a FUT row keeps its fields", async () => {
    const { client } = stubClient({
      "/api/symbols": {
        symbols: [
          { symbol: "SBIN", enabled: true, product: "MIS", qty: 10, slPct: 1, targetPct: 2, bandLowerPct: 1, bandUpperPct: 1, paperMode: true, paperSlippageTicks: 1 },
          {
            symbol: "NIFTY1!", enabled: true, product: "MIS", qty: 0, slPct: 1, targetPct: 2, bandLowerPct: 1, bandUpperPct: 1, paperMode: true, paperSlippageTicks: 1,
            kind: "FUT", underlying: "NIFTY", lots: 2, exitMode: "points", slPoints: 50, targetPoints: 100, bandRef: "spot", rollDaysBeforeExpiry: 3,
          },
        ],
      },
    });
    const [eq, fut] = await fetchSymbols(client);
    expect(eq).toMatchObject({ kind: "EQ", exitMode: "pct", allowLong: true, allowShort: false });
    expect(fut).toMatchObject({ kind: "FUT", underlying: "NIFTY", lots: 2, exitMode: "points", slPoints: 50, targetPoints: 100, bandRef: "spot", rollDaysBeforeExpiry: 3 });
  });

  test("a FUT save sends kind, underlying, lots, bandRef, exits and qty 0; an EQ save sends none of them", async () => {
    const { client, calls } = stubClient({ "/api/symbols": { ok: true, symbol: "X" } });
    await saveSymbolConfig(client, {
      symbol: "NIFTY1!", enabled: true, product: "MIS", qty: 0, slPct: 1, targetPct: 2, bandLowerPct: 1, bandUpperPct: 1,
      kind: "FUT", underlying: "NIFTY", lots: 1, bandRef: "chart_contract", exitMode: "points", slPoints: 40, targetPoints: 80, rollDaysBeforeExpiry: 2,
    });
    expect(calls.posts[0]!.body).toEqual({
      symbol: "NIFTY1!", enabled: true, product: "MIS", qty: 0, slPct: 1, targetPct: 2, bandLowerPct: 1, bandUpperPct: 1,
      kind: "FUT", underlying: "NIFTY", lots: 1, bandRef: "chart_contract", exitMode: "points", slPoints: 40, targetPoints: 80, rollDaysBeforeExpiry: 2,
    });
    await saveSymbolConfig(client, { symbol: "SBIN", enabled: true, product: "CNC", qty: 5, slPct: 1, targetPct: 2, bandLowerPct: 1, bandUpperPct: 1 });
    expect(calls.posts[1]!.body).toEqual({ symbol: "SBIN", enabled: true, product: "CNC", qty: 5, slPct: 1, targetPct: 2, bandLowerPct: 1, bandUpperPct: 1 });
  });
});

describe("positions", () => {
  test("F6 fields pass through; an older core's rows get safe defaults", async () => {
    const { client } = stubClient({
      "/api/positions": {
        active: [
          {
            symbol: "NIFTY1!", qty: 130, entryPrice: 25_700, slPrice: 25_443, targetPrice: 26_214, product: "MIS", openedAt: "2026-12-01T04:00:00Z", side: "LONG",
            id: 4, status: "open", mode: "paper", kind: "FUT", underlying: "NIFTY", contract: "NIFTY29DEC26FUT", expiry: "2026-12-29", lotSize: 65, lots: 2,
            capitalCharge: 380_000, riskAtStop: 33_410, ltp: 25_800, pnlPoints: 100, pnlRupees: 13_000,
            protection: { state: "stop_working", reason: "stop_working", stopReprices: 0, gapFlattens: 0 },
          },
          { symbol: "SBIN", qty: 5, entryPrice: 800, slPrice: 792, targetPrice: 816, product: "MIS", openedAt: "2026-12-01T04:00:00Z", side: "LONG" },
        ],
        closed: [{ id: 1, symbol: "SBIN", qty: 5, product: "MIS", entryPrice: 800, exitReason: "target", pnl: 80, openedAt: null, closedAt: null, side: "LONG" }],
      },
    });
    const p = await fetchPositions(client);
    expect(p.active[0]).toMatchObject({ kind: "FUT", contract: "NIFTY29DEC26FUT", lots: 2, pnlRupees: 13_000, protection: { state: "stop_working" } });
    expect(p.active[1]).toMatchObject({ kind: "EQ", protection: null, contract: null, lots: null, pnlPoints: null, capitalCharge: null });
    expect(p.closed[0]).toMatchObject({ kind: "EQ", contract: null, pnlPoints: null });
  });
});

describe("status + settings", () => {
  test("status carries the futures margin budget and use (null on an older core)", async () => {
    const base = { sessionValid: true, capitalConfirmed: true, stoppedOutToday: [] };
    const { client } = stubClient({ "/api/status": { ...base, futMarginBudget: 500_000, futMarginUsed: { paper: 1, live: 2 } } });
    expect(await fetchStatus(client)).toMatchObject({ futMarginBudget: 500_000, futMarginUsed: { paper: 1, live: 2 } });
    const old = stubClient({ "/api/status": base });
    expect(await fetchStatus(old.client)).toMatchObject({ futMarginBudget: null, futMarginUsed: null });
  });

  test("settings carry the day-end times; a save forwards them and drops unknown keys", async () => {
    const { client, calls } = stubClient({
      "/api/settings": () => ({ settings: { killSwitch: true, lastEntryTime: "14:55", squareOffTime: "15:00", futSquareOffTime: "15:10" }, ok: true }),
    });
    expect(await fetchSettings(client)).toMatchObject({ lastEntryTime: "14:55", squareOffTime: "15:00", futSquareOffTime: "15:10" });
    await updateSettings(client, { lastEntryTime: "14:50", squareOffTime: "15:05", futSquareOffTime: "15:12", killSwitch: false } as never);
    expect(calls.puts[0]!.body).toEqual({ lastEntryTime: "14:50", squareOffTime: "15:05", futSquareOffTime: "15:12" });
  });

  test("capital confirm sends the futures margin budget only when given", async () => {
    const { client, calls } = stubClient({ "/api/capital": { ok: true } });
    await confirmCapital(client, { amount: 1_000_000, mode: "paper", futMarginBudget: 400_000 });
    await confirmCapital(client, { amount: 1_000_000, mode: "live" });
    expect(calls.posts.map((p) => p.body)).toEqual([
      { amount: 1_000_000, mode: "paper", futMarginBudget: 400_000 },
      { amount: 1_000_000, mode: "live" },
    ]);
  });
});

describe("futures settings", () => {
  test("GET returns only the configured keys; PUT sends values and nulls, and drops unknown keys", async () => {
    const { client, calls } = stubClient({
      "/api/futures-settings": () => ({ ok: true, settings: { futLeverageCap: 3 } }),
    });
    expect(await fetchFuturesSettings(client)).toEqual({ futLeverageCap: 3 });
    await updateFuturesSettings(client, { futLeverageCap: 4, maxRiskPerTrade: null, futCarryEnabled: true, bogus: 1 } as never);
    expect(calls.puts[0]).toEqual({ path: "/api/futures-settings", body: { futLeverageCap: 4, maxRiskPerTrade: null } });
  });
});

describe("futures quote", () => {
  test("encodes the underlying + roll days; a 404 is 'no contract', a 503 'unavailable'", async () => {
    const ok = { ok: true, underlying: "NIFTY", contract: { tradingsymbol: "NIFTY29DEC26FUT", expiry: "2026-12-29", lotSize: 65, tickSize: 0.1, label: "NFO:58875" }, ltp: 25_700, spotLtp: null, spotSupported: true, margin: null, fallbackPct: 15 };
    const { client, calls } = stubClient({ "/api/futures-quote?underlying=NIFTY&rollDays=2": ok });
    expect(await fetchFuturesQuote(client, "NIFTY", 2)).toMatchObject({ ok: true, ltp: 25_700, contract: { lotSize: 65 } });
    expect(calls.gets).toEqual(["/api/futures-quote?underlying=NIFTY&rollDays=2"]);
    const missing = stubClient({
      "/api/futures-quote?underlying=FOO&rollDays=0": () => {
        throw new CoreClientError("contract_unresolved", 404, { ok: false, error: "contract_unresolved" });
      },
      "/api/futures-quote?underlying=NIFTY&rollDays=0": () => {
        throw new CoreClientError("futures_resolver_unavailable", 503, null);
      },
    });
    expect(await fetchFuturesQuote(missing.client, "FOO", 0)).toEqual({ ok: false, error: "contract_unresolved" });
    expect(await fetchFuturesQuote(missing.client, "NIFTY", 0)).toEqual({ ok: false, error: "unavailable" });
  });
});

describe("futures report", () => {
  test("forwards the date range and lane; an older core (404) → empty", async () => {
    const body = { rows: [{ underlying: "NIFTY", contract: "NIFTY29DEC26FUT", expiry: "2026-12-29", mode: "paper", trades: 2, wins: 1, losses: 1, lots: 4, grossPnl: 100, pointsPnl: 1 }], byUnderlying: [] };
    const { client, calls } = stubClient({ "/api/reports/futures?from=2026-12-01&to=2026-12-02&mode=paper": body });
    expect(await fetchFuturesReport(client, { from: "2026-12-01", to: "2026-12-02", mode: "paper" })).toEqual(body);
    expect(calls.gets).toHaveLength(1);
    const old = stubClient({
      "/api/reports/futures": () => {
        throw new CoreClientError("not found", 404, null);
      },
    });
    expect(await fetchFuturesReport(old.client, {})).toEqual({ rows: [], byUnderlying: [] });
  });
});

describe("system health", () => {
  test("reads session, feeds by symbol and margins from /api/metrics health", async () => {
    const { client } = stubClient({
      "/api/metrics?window=3600": {
        health: {
          session: { state: "valid", generatedAt: "2026-12-01T03:00:00Z", autoMint: true, manualOnly: false, lastError: null, attemptsToday: 1, nextAttemptAt: null },
          feeds: {
            ltp: { state: "open", bySymbol: { "NIFTY1!": { label: "NFO:58875", tickAgeMs: 800, stale: false } } },
            orderUpdates: { state: "open" },
            liveReadiness: { sessionValidToday: true },
          },
          margins: { maxAgeS: 600, fallbackPct: 15, contracts: [{ contract: "NIFTY29DEC26FUT", underlying: "NIFTY", expiry: "2026-12-29", lotSize: 65, perLot: 190_000, asOf: "x", ageS: 30, source: "angel", fresh: true }] },
        },
      },
    });
    const h = await fetchSystemHealth(client);
    expect(h.session).toMatchObject({ state: "valid", manualOnly: false });
    expect(h.feeds).toMatchObject({ ltpState: "open", orderUpdatesState: "open", bySymbol: { "NIFTY1!": { tickAgeMs: 800 } } });
    expect(h.margins?.contracts[0]).toMatchObject({ fresh: true });
  });

  test("an older core with no health block → all null", async () => {
    const { client } = stubClient({ "/api/metrics?window=3600": { webhooks_total: 1 } });
    expect(await fetchSystemHealth(client)).toEqual({ session: null, feeds: null, margins: null });
  });
});
