// Unit tests for the read-path data shapers (web/app/server/core-data.ts).
//
// These are the PURE functions behind the screen server functions: each takes a
// CoreClient and returns the typed shape a screen consumes. They are tested here
// against a MOCKED core-client (no real network, no TanStack Start runtime) so
// the field mapping derived from the core's real JSON shapes is locked down.
//
// The representative payloads below mirror the core's actual responses:
//   • status   ← src/server/dashboard.ts  (GET /api/status)
//   • symbols  ← src/store/repositories.ts symbolsRepo.list / SymbolConfig
//   • positions← positionsRepo.getActive (OpenPosition) + getRecentClosed (ClosedPosition)
//   • log      ← auditRepo.getRecent (AuditRow)
//   • settings ← redactedSettings (GET /api/settings)

import { describe, test, expect } from "vitest";
import type { CoreClient } from "@/lib/core-client";
import {
  fetchStatus,
  fetchSymbols,
  fetchPositions,
  fetchLog,
  fetchSettings,
} from "@/server/core-data";

/** A CoreClient stub that returns a canned payload per GET path and records calls. */
function stubClient(byPath: Record<string, unknown>): {
  client: CoreClient;
  gets: string[];
} {
  const gets: string[] = [];
  const client: CoreClient = {
    async get<T = unknown>(path: string): Promise<T> {
      gets.push(path);
      if (!(path in byPath)) throw new Error(`unexpected GET ${path}`);
      return byPath[path] as T;
    },
    async post<T = unknown>(): Promise<T> {
      throw new Error("post not expected in read-path tests");
    },
    async put<T = unknown>(): Promise<T> {
      throw new Error("put not expected in read-path tests");
    },
    async getText(): Promise<string> {
      throw new Error("getText not expected in read-path tests");
    },
  };
  return { client, gets };
}

const STATUS_PAYLOAD = {
  sessionValid: true,
  capitalConfirmed: true,
  killSwitch: true,
  openPositions: 2,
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

describe("fetchStatus", () => {
  test("maps the core /api/status snapshot 1:1", async () => {
    const { client, gets } = stubClient({ "/api/status": STATUS_PAYLOAD });
    const status = await fetchStatus(client);

    expect(gets).toEqual(["/api/status"]);
    expect(status.sessionValid).toBe(true);
    expect(status.capitalConfirmed).toBe(true);
    expect(status.killSwitch).toBe(true);
    expect(status.openPositions).toBe(2);
    expect(status.realizedPnl).toBe(1500);
    expect(status.maxDailyLoss).toBe(5000);
    expect(status.totalCapital).toBe(1000000);
    expect(status.paperTotalCapital).toBe(500000);
    expect(status.deployedCapital).toBe(250000);
    expect(status.tradesCount).toBe(4);
    expect(status.halted).toBe(false);
    expect(status.marketOpen).toBe(true);
    expect(status.nowIst).toBe("11:42");
    expect(status.date).toBe("2026-06-14");
    expect(status.stoppedOutToday).toEqual(["TATAMOTORS"]);
    expect(status.latencyP50).toBe(42);
    expect(status.latencyP95).toBe(88);
  });

  test("preserves null latency percentiles (< 5 samples)", async () => {
    const { client } = stubClient({
      "/api/status": { ...STATUS_PAYLOAD, latencyP50: null, latencyP95: null },
    });
    const status = await fetchStatus(client);
    expect(status.latencyP50).toBeNull();
    expect(status.latencyP95).toBeNull();
  });
});

describe("fetchSymbols", () => {
  test("unwraps { symbols } and maps each SymbolConfig", async () => {
    const { client, gets } = stubClient({
      "/api/symbols": {
        symbols: [
          {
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
          },
          {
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
          },
        ],
      },
    });

    const symbols = await fetchSymbols(client);
    expect(gets).toEqual(["/api/symbols"]);
    expect(symbols).toHaveLength(2);
    expect(symbols[0]).toMatchObject({
      symbol: "RELIANCE",
      enabled: true,
      product: "MIS",
      qty: 10,
      paperMode: true,
    });
    expect(symbols[1]).toMatchObject({ symbol: "INFY", enabled: false, paperMode: false });
  });

  test("returns an empty array when the universe is empty", async () => {
    const { client } = stubClient({ "/api/symbols": { symbols: [] } });
    expect(await fetchSymbols(client)).toEqual([]);
  });
});

describe("fetchPositions", () => {
  test("splits active (open) and closed trades from { active, closed }", async () => {
    const { client, gets } = stubClient({
      "/api/positions": {
        active: [
          {
            symbol: "RELIANCE",
            qty: 10,
            entryPrice: 2900.5,
            slPrice: 2871.5,
            targetPrice: 2958.5,
            product: "MIS",
            // OpenPosition.openedAt is a Date in the core; Response.json serialises
            // it to an ISO string, so the shaper keeps it as a string.
            openedAt: "2026-06-14T03:55:00.000Z",
          },
        ],
        closed: [
          {
            id: 7,
            symbol: "INFY",
            qty: 5,
            product: "CNC",
            entryPrice: 1500,
            exitReason: "target",
            pnl: 250,
            openedAt: "2026-06-14T04:00:00.000Z",
            closedAt: "2026-06-14T05:30:00.000Z",
          },
        ],
      },
    });

    const positions = await fetchPositions(client);
    expect(gets).toEqual(["/api/positions"]);
    expect(positions.active).toHaveLength(1);
    expect(positions.active[0]).toMatchObject({
      symbol: "RELIANCE",
      qty: 10,
      entryPrice: 2900.5,
      slPrice: 2871.5,
      targetPrice: 2958.5,
      product: "MIS",
      openedAt: "2026-06-14T03:55:00.000Z",
    });
    expect(positions.closed).toHaveLength(1);
    expect(positions.closed[0]).toMatchObject({
      id: 7,
      symbol: "INFY",
      exitReason: "target",
      pnl: 250,
    });
  });

  test("tolerates empty active/closed arrays", async () => {
    const { client } = stubClient({ "/api/positions": { active: [], closed: [] } });
    const positions = await fetchPositions(client);
    expect(positions.active).toEqual([]);
    expect(positions.closed).toEqual([]);
  });
});

describe("fetchLog", () => {
  test("unwraps { entries } and preserves audit fields incl. skip reasons", async () => {
    const { client, gets } = stubClient({
      "/api/log?limit=100": {
        entries: [
          { id: 3, ts: "2026-06-14T05:30:00.000Z", type: "decision", payload: "{}", decision: "SKIP", reason: "stopped_out_today" },
          { id: 2, ts: "2026-06-14T05:00:00.000Z", type: "order", payload: null, decision: "PLACE", reason: null },
        ],
      },
    });

    const log = await fetchLog(client);
    expect(gets).toEqual(["/api/log?limit=100"]);
    expect(log).toHaveLength(2);
    expect(log[0]).toMatchObject({ id: 3, type: "decision", decision: "SKIP", reason: "stopped_out_today" });
    expect(log[1]).toMatchObject({ id: 2, type: "order", decision: "PLACE", reason: null });
  });

  test("honours an explicit limit in the query string", async () => {
    const { client, gets } = stubClient({ "/api/log?limit=25": { entries: [] } });
    await fetchLog(client, 25);
    expect(gets).toEqual(["/api/log?limit=25"]);
  });
});

describe("fetchSettings", () => {
  test("unwraps { settings } with the redacted webhook-secret flag", async () => {
    const { client, gets } = stubClient({
      "/api/settings": {
        settings: {
          killSwitch: true,
          maxOpenPositions: 5,
          maxDailyLoss: 5000,
          totalCapital: 1000000,
          tradingStart: "09:15",
          tradingEnd: "15:15",
          globalPaperMode: true,
          paperTotalCapital: 500000,
          webhookSecretSet: true,
        },
      },
    });

    const settings = await fetchSettings(client);
    expect(gets).toEqual(["/api/settings"]);
    expect(settings).toMatchObject({
      killSwitch: true,
      maxOpenPositions: 5,
      maxDailyLoss: 5000,
      totalCapital: 1000000,
      tradingStart: "09:15",
      tradingEnd: "15:15",
      globalPaperMode: true,
      paperTotalCapital: 500000,
      webhookSecretSet: true,
    });
    // The plaintext secret must NEVER appear (the core redacts it).
    expect("webhookSecret" in settings).toBe(false);
  });
});
