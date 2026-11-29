// Server functions (TanStack Start) for the read-path screens.
//
// Each wraps a pure data shaper from core-data.ts with the singleton core client.
// They run ONLY on the app's server (createServerFn): the browser invokes them as
// RPC, so the core's password + session cookie never reach the client bundle.
//
// SECURITY: a server function is a directly callable RPC endpoint — the _authed
// route guard only protects navigation. EVERY handler here (reads included) runs
// `await requireOperatorSession()` as its FIRST statement. The only server fn
// callable without a session is fetchSession (lib/auth/guard.ts), which reports
// whether one exists. server-tests/server-fn-auth.test.ts enforces this.
//
// The shaping/validation logic lives in core-data.ts (unit-tested against a
// mocked core-client); these wrappers are intentionally thin so there is nothing
// here that needs the TanStack Start runtime to be exercised in a unit test.

import { createServerFn } from "@tanstack/react-start";
import { getCoreClient } from "@/lib/core-client";
import { requireOperatorSession } from "@/lib/auth/require-session.server";
import {
  fetchStatus,
  fetchSymbols,
  fetchPositions,
  fetchLog,
  fetchSettings,
  fetchSystemReport,
  fetchStrategyReport,
  fetchReportCsv,
  fetchRecentTraces,
  fetchTrace,
  fetchLatencyMetrics,
  fetchCoreHealth,
  parseTraceId,
  parseLatencyWindow,
  type CoreStatus,
  type CoreSymbol,
  type CorePositions,
  type CoreLogEntry,
  type CoreSettings,
  type CoreSystemReport,
  type CoreStrategyReport,
  type CoreRecentTrace,
  type CoreTraceTimeline,
  type CoreLatencyMetrics,
  type CoreHealth,
  type ReportFilters,
} from "./core-data";
import {
  setSymbolEnabled,
  saveSymbolConfig,
  setSymbolMode,
  setSymbolSides,
  updateSettings,
  setKillSwitch,
  confirmCapital,
  generateSession,
  type SymbolConfigInput,
  type SymbolSidesInput,
  type SettingsPatchInput,
  type CapitalConfirmInput,
} from "./core-mutations";

export const getStatus = createServerFn({ method: "GET" }).handler(async (): Promise<CoreStatus> => {
  await requireOperatorSession();
  return fetchStatus(getCoreClient());
});

export const getSymbols = createServerFn({ method: "GET" }).handler(async (): Promise<CoreSymbol[]> => {
  await requireOperatorSession();
  return fetchSymbols(getCoreClient());
});

export const getPositions = createServerFn({ method: "GET" }).handler(async (): Promise<CorePositions> => {
  await requireOperatorSession();
  return fetchPositions(getCoreClient());
});

/**
 * Activity log. Accepts a validated `{ limit }` so the limit the query key is built
 * from is the limit actually fetched (Batch-3 review fix: the key carried `limit`
 * but the fetch ignored it). Defaults to 100, clamped to a sane 1..500 window.
 */
export const getLog = createServerFn({ method: "GET" })
  .validator((input: unknown): { limit: number } => {
    const raw =
      input && typeof input === "object" && "limit" in input
        ? (input as { limit: unknown }).limit
        : undefined;
    const n = typeof raw === "number" && Number.isFinite(raw) ? Math.trunc(raw) : 100;
    return { limit: Math.min(500, Math.max(1, n)) };
  })
  .handler(async ({ data }): Promise<CoreLogEntry[]> => {
    await requireOperatorSession();
    return fetchLog(getCoreClient(), data.limit);
  });

export const getSettings = createServerFn({ method: "GET" }).handler(async (): Promise<CoreSettings> => {
  await requireOperatorSession();
  return fetchSettings(getCoreClient());
});

// ── reports ──────────────────────────────────────────────────────────────────
// Validate the inbound filter object so the only thing that reaches the core
// query string is well-formed (a bad `mode` is dropped, not forwarded). The
// shaping + query-string forwarding lives in core-data.ts (unit-tested).

/** Coerce arbitrary RPC input into a clean ReportFilters (dates pass through). */
function asReportFilters(input: unknown): ReportFilters {
  const o = (input && typeof input === "object" ? input : {}) as Record<string, unknown>;
  const str = (v: unknown): string | undefined =>
    typeof v === "string" && v.length > 0 ? v : undefined;
  const mode = o.mode === "paper" || o.mode === "live" ? o.mode : undefined;
  const filters: ReportFilters = {};
  const from = str(o.from);
  const to = str(o.to);
  const symbol = str(o.symbol);
  const strategyId = str(o.strategyId);
  const side = o.side === "LONG" || o.side === "SHORT" ? o.side : undefined;
  if (from) filters.from = from;
  if (to) filters.to = to;
  if (mode) filters.mode = mode;
  if (symbol) filters.symbol = symbol;
  if (strategyId) filters.strategyId = strategyId;
  if (side) filters.side = side;
  return filters;
}

export const getSystemReport = createServerFn({ method: "GET" })
  .validator(asReportFilters)
  .handler(async ({ data }): Promise<CoreSystemReport> => {
    await requireOperatorSession();
    return fetchSystemReport(getCoreClient(), data);
  });

export const getStrategyReport = createServerFn({ method: "GET" })
  .validator(asReportFilters)
  .handler(async ({ data }): Promise<CoreStrategyReport> => {
    await requireOperatorSession();
    return fetchStrategyReport(getCoreClient(), data);
  });

/** Stream the core's CSV export for a report kind. Returns the raw CSV text. */
export const getReportCsv = createServerFn({ method: "GET" })
  .validator((input: unknown): { kind: "system" | "strategy"; filters: ReportFilters } => {
    const o = (input && typeof input === "object" ? input : {}) as Record<string, unknown>;
    const kind = o.kind === "strategy" ? "strategy" : "system";
    return { kind, filters: asReportFilters(o.filters) };
  })
  .handler(async ({ data }): Promise<string> => {
    await requireOperatorSession();
    return fetchReportCsv(getCoreClient(), data.kind, data.filters);
  });

// ── traces + latency (v2 Batch D) ───────────────────────────────────────────────
// Trace attrs carry order ids and prices, so these reads verify the operator's
// session like the mutations do (the route guard only protects navigation).

/** Recent alert traces (newest first), clamped to 1..200. */
export const getRecentTraces = createServerFn({ method: "GET" })
  .validator((input: unknown): { limit: number } => {
    const raw =
      input && typeof input === "object" && "limit" in input
        ? (input as { limit: unknown }).limit
        : undefined;
    const n = typeof raw === "number" && Number.isFinite(raw) ? Math.trunc(raw) : 50;
    return { limit: Math.min(200, Math.max(1, n)) };
  })
  .handler(async ({ data }): Promise<CoreRecentTrace[]> => {
    await requireOperatorSession();
    return fetchRecentTraces(getCoreClient(), data.limit);
  });

/** One alert's timeline. The id is checked against the core's own charset first. */
export const getTrace = createServerFn({ method: "GET" })
  .validator((input: unknown): { id: string } => ({ id: parseTraceId(input) }))
  .handler(async ({ data }): Promise<CoreTraceTimeline> => {
    await requireOperatorSession();
    return fetchTrace(getCoreClient(), data.id);
  });

/** Per-stage percentiles + clock health for one of the offered windows. */
export const getLatencyMetrics = createServerFn({ method: "GET" })
  .validator((input: unknown): { windowSec: number } => ({ windowSec: parseLatencyWindow(input) }))
  .handler(async ({ data }): Promise<CoreLatencyMetrics> => {
    await requireOperatorSession();
    return fetchLatencyMetrics(getCoreClient(), data.windowSec);
  });

/** The core's /health (deployment instance). */
export const getCoreHealth = createServerFn({ method: "GET" }).handler(async (): Promise<CoreHealth> => {
  await requireOperatorSession();
  return fetchCoreHealth(getCoreClient());
});

// ── mutations (Batch 5) ────────────────────────────────────────────────────────
//
// Every mutation server function:
//   1. runs `requireOperatorSession()` FIRST — a server fn is an RPC endpoint, so
//      it must independently verify the Better Auth session (not rely on the route
//      guard, which only protects navigation). No session → the RPC rejects.
//   2. validates its input with a `.validator` (so a malformed body never reaches
//      the core), and
//   3. proxies to the matching pure helper in core-mutations.ts via the
//      server-only core client (the core's password + cookie never leave the server).
// The core's own guards (e.g. the open-position mode-flip block) are NOT
// re-implemented — their errors propagate through the core-client to the UI.

const isFiniteNumber = (v: unknown): v is number => typeof v === "number" && Number.isFinite(v);
const isPositiveInt = (v: unknown): v is number =>
  typeof v === "number" && Number.isInteger(v) && v > 0;
const HHMM_RE = /^([01][0-9]|2[0-3]):[0-5][0-9]$/;

/** Toggle a symbol on/off. */
export const toggleSymbolEnabled = createServerFn({ method: "POST" })
  .validator((input: unknown): { symbol: string; enabled: boolean } => {
    const o = (input ?? {}) as Record<string, unknown>;
    if (typeof o.symbol !== "string" || o.symbol.length === 0) throw new Error("symbol required");
    if (typeof o.enabled !== "boolean") throw new Error("enabled (boolean) required");
    return { symbol: o.symbol, enabled: o.enabled };
  })
  .handler(async ({ data }) => {
    await requireOperatorSession();
    return setSymbolEnabled(getCoreClient(), data.symbol, data.enabled);
  });

/** Upsert a symbol's full config (the edit form: qty / SL% / target% / band%). */
export const saveSymbol = createServerFn({ method: "POST" })
  .validator((input: unknown): SymbolConfigInput => {
    const o = (input ?? {}) as Record<string, unknown>;
    if (typeof o.symbol !== "string" || o.symbol.trim().length === 0) {
      throw new Error("symbol required");
    }
    if (o.product !== "MIS" && o.product !== "CNC") throw new Error("product must be MIS or CNC");
    if (!isPositiveInt(o.qty)) throw new Error("qty must be a positive integer");
    for (const key of ["slPct", "targetPct", "bandLowerPct", "bandUpperPct"] as const) {
      const v = o[key];
      if (!isFiniteNumber(v) || v < 0) throw new Error(`${key} must be a number >= 0`);
    }
    return {
      symbol: o.symbol.trim(),
      enabled: o.enabled === undefined ? true : Boolean(o.enabled),
      product: o.product,
      qty: o.qty,
      slPct: o.slPct as number,
      targetPct: o.targetPct as number,
      bandLowerPct: o.bandLowerPct as number,
      bandUpperPct: o.bandUpperPct as number,
    };
  })
  .handler(async ({ data }) => {
    await requireOperatorSession();
    return saveSymbolConfig(getCoreClient(), data);
  });

/** Turn long and/or short entries on or off for a symbol (v2 Batch D). */
export const changeSymbolSides = createServerFn({ method: "POST" })
  .validator((input: unknown): { symbol: string; sides: SymbolSidesInput } => {
    const o = (input ?? {}) as Record<string, unknown>;
    if (typeof o.symbol !== "string" || o.symbol.length === 0) throw new Error("symbol required");
    const sides: SymbolSidesInput = {};
    for (const key of ["allowLong", "allowShort"] as const) {
      if (o[key] === undefined) continue;
      if (typeof o[key] !== "boolean") throw new Error(`${key} must be a boolean`);
      sides[key] = o[key] as boolean;
    }
    if (sides.allowLong === undefined && sides.allowShort === undefined) {
      throw new Error("allowLong and/or allowShort required");
    }
    return { symbol: o.symbol, sides };
  })
  .handler(async ({ data }) => {
    await requireOperatorSession();
    return setSymbolSides(getCoreClient(), data.symbol, data.sides);
  });

/** Flip a symbol's lane (Promote to Live / Switch to Paper). */
export const changeSymbolMode = createServerFn({ method: "POST" })
  .validator((input: unknown): { symbol: string; mode: "paper" | "live" } => {
    const o = (input ?? {}) as Record<string, unknown>;
    if (typeof o.symbol !== "string" || o.symbol.length === 0) throw new Error("symbol required");
    if (o.mode !== "paper" && o.mode !== "live") throw new Error("mode must be paper or live");
    return { symbol: o.symbol, mode: o.mode };
  })
  .handler(async ({ data }) => {
    await requireOperatorSession();
    return setSymbolMode(getCoreClient(), data.symbol, data.mode);
  });

/** Partial global settings update (NOT the kill switch — that has its own route). */
export const saveSettings = createServerFn({ method: "POST" })
  .validator((input: unknown): SettingsPatchInput => {
    const o = (input ?? {}) as Record<string, unknown>;
    const patch: SettingsPatchInput = {};
    if (o.maxOpenPositions !== undefined) {
      if (!isPositiveInt(o.maxOpenPositions)) throw new Error("maxOpenPositions must be a positive integer");
      patch.maxOpenPositions = o.maxOpenPositions;
    }
    if (o.maxDailyLoss !== undefined) {
      if (!isFiniteNumber(o.maxDailyLoss) || o.maxDailyLoss < 0) {
        throw new Error("maxDailyLoss must be a number >= 0");
      }
      patch.maxDailyLoss = o.maxDailyLoss;
    }
    if (o.tradingStart !== undefined) {
      if (typeof o.tradingStart !== "string" || !HHMM_RE.test(o.tradingStart)) {
        throw new Error("tradingStart must be HH:MM (24h)");
      }
      patch.tradingStart = o.tradingStart;
    }
    if (o.tradingEnd !== undefined) {
      if (typeof o.tradingEnd !== "string" || !HHMM_RE.test(o.tradingEnd)) {
        throw new Error("tradingEnd must be HH:MM (24h)");
      }
      patch.tradingEnd = o.tradingEnd;
    }
    if (o.webhookSecret !== undefined) {
      if (typeof o.webhookSecret !== "string" || o.webhookSecret.length === 0) {
        throw new Error("webhookSecret must be a non-empty string");
      }
      patch.webhookSecret = o.webhookSecret;
    }
    if (o.globalPaperMode !== undefined) {
      if (typeof o.globalPaperMode !== "boolean") throw new Error("globalPaperMode must be a boolean");
      patch.globalPaperMode = o.globalPaperMode;
    }
    return patch;
  })
  .handler(async ({ data }) => {
    await requireOperatorSession();
    return updateSettings(getCoreClient(), data);
  });

/** Arm/disarm the kill switch. */
export const toggleKillSwitch = createServerFn({ method: "POST" })
  .validator((input: unknown): { armed: boolean } => {
    const o = (input ?? {}) as Record<string, unknown>;
    if (typeof o.armed !== "boolean") throw new Error("armed (boolean) required");
    return { armed: o.armed };
  })
  .handler(async ({ data }) => {
    await requireOperatorSession();
    return setKillSwitch(getCoreClient(), data.armed);
  });

/** Confirm today's capital for a lane. */
export const postCapital = createServerFn({ method: "POST" })
  .validator((input: unknown): CapitalConfirmInput => {
    const o = (input ?? {}) as Record<string, unknown>;
    const amount = typeof o.amount === "number" ? o.amount : Number(o.amount);
    if (!Number.isFinite(amount) || amount <= 0) throw new Error("Enter a positive amount.");
    if (o.mode !== "paper" && o.mode !== "live") throw new Error("mode must be paper or live");
    return { amount, mode: o.mode };
  })
  .handler(async ({ data }) => {
    await requireOperatorSession();
    return confirmCapital(getCoreClient(), data);
  });

/** Generate the SmartAPI session (no body). */
export const postSession = createServerFn({ method: "POST" }).handler(async () => {
  await requireOperatorSession();
  return generateSession(getCoreClient());
});
