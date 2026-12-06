// Unit tests for the write-path (mutation) helpers (web/app/server/core-mutations.ts).
//
// These are the PURE functions behind the mutation server functions: each takes a
// CoreClient and POSTs/PUTs to the core's mutation endpoints. Tested here against
// a MOCKED core-client (no real network, no TanStack Start runtime) so the exact
// method + path + body each mutation proxies is locked down against the core's
// real contracts, confirmed against:
//   • src/server/dashboard.ts — POST /api/symbols, POST /api/symbols/:s/enabled,
//                                POST /api/symbols/:s/mode, PUT /api/settings,
//                                POST /api/kill-switch
//   • src/server/capital.ts   — POST /api/capital { amount, mode }
//   • src/server/session.ts   — POST /api/session
//
// We do NOT duplicate or weaken the core's own guards (e.g. the open-position
// block on a mode flip) — we proxy the request and surface the core's response.

import { describe, test, expect } from "vitest";
import type { CoreClient } from "@/lib/core-client";
import { CoreClientError } from "@/lib/core-client";
import {
  setSymbolEnabled,
  saveSymbolConfig,
  setSymbolMode,
  updateSettings,
  updateFuturesSettings,
  setKillSwitch,
  confirmCapital,
  generateSession,
  type SymbolConfigInput,
} from "@/server/core-mutations";

interface Recorded {
  method: "POST" | "PUT";
  path: string;
  body: unknown;
}

/** A CoreClient stub recording post/put calls and returning a canned result. */
function stubClient(result: unknown = { ok: true }): {
  client: CoreClient;
  calls: Recorded[];
} {
  const calls: Recorded[] = [];
  const client = {
    async get<T = unknown>(): Promise<T> {
      throw new Error("get not expected in mutation tests");
    },
    async post<T = unknown>(path: string, body?: unknown): Promise<T> {
      calls.push({ method: "POST", path, body });
      return result as T;
    },
    async put<T = unknown>(path: string, body?: unknown): Promise<T> {
      calls.push({ method: "PUT", path, body });
      return result as T;
    },
    async getText(): Promise<string> {
      throw new Error("getText not expected in mutation tests");
    },
  } as unknown as CoreClient;
  return { client, calls };
}

const SYMBOL_INPUT: SymbolConfigInput = {
  symbol: "RELIANCE",
  enabled: true,
  product: "MIS",
  qty: 10,
  slPct: 1,
  targetPct: 2,
  bandLowerPct: 5,
  bandUpperPct: 5,
};

describe("setSymbolEnabled", () => {
  test("POSTs { enabled } to /api/symbols/:symbol/enabled", async () => {
    const { client, calls } = stubClient({ ok: true, symbol: "RELIANCE", enabled: false });
    await setSymbolEnabled(client, "RELIANCE", false);
    expect(calls).toEqual([
      { method: "POST", path: "/api/symbols/RELIANCE/enabled", body: { enabled: false } },
    ]);
  });

  test("URL-encodes the symbol in the path", async () => {
    const { client, calls } = stubClient();
    await setSymbolEnabled(client, "M&M", true);
    expect(calls[0]!.path).toBe("/api/symbols/M%26M/enabled");
  });
});

describe("saveSymbolConfig", () => {
  test("POSTs the full SymbolConfig to /api/symbols (upsert)", async () => {
    const { client, calls } = stubClient({ ok: true, symbol: "RELIANCE" });
    await saveSymbolConfig(client, SYMBOL_INPUT);
    expect(calls).toHaveLength(1);
    expect(calls[0]!.method).toBe("POST");
    expect(calls[0]!.path).toBe("/api/symbols");
    expect(calls[0]!.body).toMatchObject({
      symbol: "RELIANCE",
      product: "MIS",
      qty: 10,
      slPct: 1,
      targetPct: 2,
      bandLowerPct: 5,
      bandUpperPct: 5,
    });
  });
});

describe("setSymbolMode (Promote to Live / Switch to Paper)", () => {
  test("POSTs { mode } to /api/symbols/:symbol/mode", async () => {
    const { client, calls } = stubClient({ ok: true, symbol: "RELIANCE", mode: "live" });
    await setSymbolMode(client, "RELIANCE", "live");
    expect(calls).toEqual([
      { method: "POST", path: "/api/symbols/RELIANCE/mode", body: { mode: "live" } },
    ]);
  });

  test("propagates the core's 409 open-position block (does not swallow it)", async () => {
    const client = {
      async post(): Promise<never> {
        // The core returns 409 { ok:false, reason:"open_position" } → the
        // core-client turns a non-ok status into a CoreClientError.
        throw new CoreClientError("open_position", 409, { ok: false, reason: "open_position" });
      },
    } as unknown as CoreClient;
    await expect(setSymbolMode(client, "RELIANCE", "live")).rejects.toBeInstanceOf(
      CoreClientError,
    );
  });
});

describe("updateSettings", () => {
  test("PUTs the partial settings to /api/settings", async () => {
    const { client, calls } = stubClient({ ok: true });
    await updateSettings(client, {
      maxOpenPositions: 4,
      maxDailyLoss: 7500,
      tradingStart: "09:20",
      tradingEnd: "15:10",
      globalPaperMode: false,
      webhookSecret: "s3cret",
    });
    expect(calls).toEqual([
      {
        method: "PUT",
        path: "/api/settings",
        body: {
          maxOpenPositions: 4,
          maxDailyLoss: 7500,
          tradingStart: "09:20",
          tradingEnd: "15:10",
          globalPaperMode: false,
          webhookSecret: "s3cret",
        },
      },
    ]);
  });

  test("omits keys that were not provided (partial update)", async () => {
    const { client, calls } = stubClient();
    await updateSettings(client, { globalPaperMode: true });
    expect(calls[0]!.body).toEqual({ globalPaperMode: true });
  });

  test("NEVER sends killSwitch through the settings PUT (core forbids it)", async () => {
    const { client, calls } = stubClient();
    // Even if a caller smuggles killSwitch in, the proxy drops it — the kill
    // switch has its own audited endpoint.
    await updateSettings(client, {
      globalPaperMode: true,
      killSwitch: false,
    } as Record<string, unknown>);
    expect(calls[0]!.body).not.toHaveProperty("killSwitch");
  });
});

describe("setKillSwitch", () => {
  test("POSTs { armed } to /api/kill-switch (separate audited route)", async () => {
    const { client, calls } = stubClient({ ok: true, killSwitch: false });
    await setKillSwitch(client, false);
    expect(calls).toEqual([
      { method: "POST", path: "/api/kill-switch", body: { armed: false } },
    ]);
  });
});

describe("confirmCapital", () => {
  test("POSTs { amount, mode } to /api/capital for the chosen lane", async () => {
    const { client, calls } = stubClient({ ok: true, amount: 100000, mode: "paper" });
    await confirmCapital(client, { amount: 100000, mode: "paper" });
    expect(calls).toEqual([
      { method: "POST", path: "/api/capital", body: { amount: 100000, mode: "paper" } },
    ]);
  });

  test("forwards the live lane explicitly", async () => {
    const { client, calls } = stubClient();
    await confirmCapital(client, { amount: 250000, mode: "live" });
    expect(calls[0]!.body).toEqual({ amount: 250000, mode: "live" });
  });
});

describe("generateSession", () => {
  test("POSTs to /api/session and returns the core result", async () => {
    const { client, calls } = stubClient({ ok: true, generatedAt: "2026-06-14T03:30:00.000Z" });
    const res = await generateSession(client);
    expect(calls).toEqual([{ method: "POST", path: "/api/session", body: undefined }]);
    expect(res).toMatchObject({ ok: true, generatedAt: "2026-06-14T03:30:00.000Z" });
  });

  test("propagates the Angel error message on a failed session (502)", async () => {
    const client = {
      async post(): Promise<never> {
        throw new CoreClientError("Invalid TOTP", 502, { ok: false, error: "Invalid TOTP" });
      },
    } as unknown as CoreClient;
    await expect(generateSession(client)).rejects.toThrowError(/Invalid TOTP/);
  });
});

describe("Simple-UX — the side switches and the saved capital", () => {
  test("a NEW symbol carries allowLong / allowShort; an edit never does (the audited sides route does)", async () => {
    const { client, calls } = stubClient({ ok: true, symbol: "NIFTY1!" });
    await saveSymbolConfig(client, { ...SYMBOL_INPUT, create: true, allowLong: true, allowShort: true });
    await saveSymbolConfig(client, { ...SYMBOL_INPUT, allowShort: true });
    expect(calls[0]!.body).toMatchObject({ create: true, allowLong: true, allowShort: true });
    expect(calls[1]!.body).not.toHaveProperty("allowShort");
  });

  test("PUT /api/settings forwards the saved paper / live capital", async () => {
    const { client, calls } = stubClient({ ok: true, settings: {} });
    await updateSettings(client, { paperTotalCapital: 500_000, totalCapital: 300_000 });
    expect(calls[0]).toEqual({ method: "PUT", path: "/api/settings", body: { paperTotalCapital: 500_000, totalCapital: 300_000 } });
  });

  test("PUT /api/futures-settings forwards the standing futures margin budget", async () => {
    const { client, calls } = stubClient({ ok: true, settings: {} });
    await updateFuturesSettings(client, { futMarginBudgetStanding: 400_000 });
    expect(calls[0]!.body).toEqual({ futMarginBudgetStanding: 400_000 });
  });
});
