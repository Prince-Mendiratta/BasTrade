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
  fetchFuturesSettings,
  fetchFuturesQuote,
  fetchMcxOverview,
  fetchOrderSettings,
  fetchFuturesReport,
  fetchSystemHealth,
  fetchInbox,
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
  type CoreFuturesSettings,
  type CoreFuturesQuote,
  type CoreMcxOverview,
  type CoreOrderSettings,
  type CoreFuturesReport,
  type CoreSystemHealth,
  type CoreInboxRow,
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
  updateFuturesSettings,
  updateOrderSettings,
  FUTURES_SETTINGS_KEYS,
  type OrderSettingsPatch,
  type FuturesSettingsPatch,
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

/** Simple-UX — the latest alerts (the core's alert inbox, newest first) with their decisions. */
export const getInbox = createServerFn({ method: "GET" })
  .validator((input: unknown): { limit: number } => {
    const raw = (input as { limit?: unknown } | undefined)?.limit;
    const limit = typeof raw === "number" && Number.isInteger(raw) && raw > 0 && raw <= 500 ? raw : 50;
    return { limit };
  })
  .handler(async ({ data }): Promise<CoreInboxRow[]> => {
    await requireOperatorSession();
    return fetchInbox(getCoreClient(), data.limit);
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
  const exchange = o.exchange === "NSE" || o.exchange === "BSE" || o.exchange === "NFO" || o.exchange === "MCX" ? o.exchange : undefined;
  if (exchange) filters.exchange = exchange;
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
    if (o.kind === "FUT") {
      if (o.qty !== undefined && o.qty !== 0) throw new Error("qty is not used for futures (send 0)");
      o.qty = 0;
    } else if (!isPositiveInt(o.qty)) throw new Error("qty must be a positive integer");
    for (const key of ["slPct", "targetPct", "bandLowerPct", "bandUpperPct"] as const) {
      const v = o[key];
      if (!isFiniteNumber(v) || v < 0) throw new Error(`${key} must be a number >= 0`);
    }
    if (o.create !== undefined && typeof o.create !== "boolean") throw new Error("create must be a boolean");
    // Trading rules v3 — the signal mode and its exits (the core is the authority on combinations).
    if (o.signalMode !== undefined && o.signalMode !== "v2_entry_only" && o.signalMode !== "v3_long_short_exit") {
      throw new Error("signalMode must be v2_entry_only or v3_long_short_exit");
    }
    const v3: Partial<SymbolConfigInput> = {};
    if (o.signalMode !== undefined) v3.signalMode = o.signalMode;
    if (o.signalMode === "v3_long_short_exit") {
      if (o.targetMode !== undefined && o.targetMode !== "none" && o.targetMode !== "fixed") throw new Error("targetMode must be none or fixed");
      if (o.targetMode !== undefined) v3.targetMode = o.targetMode;
      for (const key of ["slPoints", "targetPoints"] as const) {
        const v = o[key];
        if (v === undefined) continue;
        if (!isFiniteNumber(v) || v <= 0) throw new Error(`${key} must be a positive number of points`);
        v3[key] = v;
      }
    }
    // Simple-UX — the side switches travel with a NEW symbol only (an edit changes them through the
    // audited sides route, which asks first for a live short).
    const sides: Partial<SymbolConfigInput> = {};
    for (const key of ["allowLong", "allowShort"] as const) {
      if (o[key] === undefined) continue;
      if (typeof o[key] !== "boolean") throw new Error(`${key} must be a boolean`);
      if (o.create !== true) throw new Error(`${key} is set with a new symbol only (use the sides switch)`);
      sides[key] = o[key] as boolean;
    }
    const base: SymbolConfigInput = {
      ...(o.create === true ? { create: true } : {}),
      ...sides,
      ...v3,
      symbol: o.symbol.trim(),
      enabled: o.enabled === undefined ? true : Boolean(o.enabled),
      product: o.product,
      qty: o.qty as number,
      slPct: o.slPct as number,
      targetPct: o.targetPct as number,
      bandLowerPct: o.bandLowerPct as number,
      bandUpperPct: o.bandUpperPct as number,
    };
    if (o.kind !== "FUT") return base;
    // Wave 2 F6 — a futures symbol: the core is the authority (it refuses a bad combination);
    // this only stops malformed values before the round-trip.
    if (typeof o.underlying !== "string" || !/^[A-Z0-9&-]{1,32}$/.test(o.underlying)) throw new Error("underlying required (e.g. NIFTY)");
    if (!isPositiveInt(o.lots) || o.lots > 100) throw new Error("lots must be a whole number 1–100");
    if (o.bandRef !== "traded" && o.bandRef !== "chart_contract" && o.bandRef !== "spot") throw new Error("bandRef is required for futures");
    if (o.exitMode !== "pct" && o.exitMode !== "points") throw new Error("exitMode must be pct or points");
    const fut: SymbolConfigInput = { ...base, kind: "FUT", underlying: o.underlying, lots: o.lots, bandRef: o.bandRef, exitMode: o.exitMode };
    if (o.exitMode === "points" && o.signalMode !== "v3_long_short_exit") {
      for (const key of ["slPoints", "targetPoints"] as const) {
        const v = o[key];
        if (!isFiniteNumber(v) || v <= 0) throw new Error(`${key} must be a positive number of points`);
        fut[key] = v;
      }
    }
    if (o.rollDaysBeforeExpiry !== undefined) {
      const v = o.rollDaysBeforeExpiry;
      if (typeof v !== "number" || !Number.isInteger(v) || v < 0 || v > 20) throw new Error("rollDaysBeforeExpiry must be 0–20");
      fut.rollDaysBeforeExpiry = v;
    }
    return fut;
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
    // Simple-UX — the saved capital per lane (does not confirm the day; the core re-checks it).
    for (const key of ["paperTotalCapital", "totalCapital"] as const) {
      if (o[key] === undefined) continue;
      if (!isFiniteNumber(o[key]) || (o[key] as number) <= 0) throw new Error(`${key} must be a number > 0`);
      patch[key] = o[key] as number;
    }
    // R3b day-end times. The caps (15:08 / 15:13) and their order are the core's to enforce.
    for (const key of ["lastEntryTime", "squareOffTime", "futSquareOffTime"] as const) {
      if (o[key] === undefined) continue;
      if (typeof o[key] !== "string" || !HHMM_RE.test(o[key] as string)) throw new Error(`${key} must be HH:MM (24h)`);
      patch[key] = o[key] as string;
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
    if (o.futMarginBudget === undefined || o.futMarginBudget === null || o.futMarginBudget === "") return { amount, mode: o.mode };
    const budget = typeof o.futMarginBudget === "number" ? o.futMarginBudget : Number(o.futMarginBudget);
    if (!Number.isFinite(budget) || budget <= 0) throw new Error("Enter a positive futures margin budget, or leave it empty.");
    return { amount, mode: o.mode, futMarginBudget: budget };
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

// ── futures (Wave 2 F6) ─────────────────────────────────────────────────────────────

/** The stored futures settings (only the configured keys). */
export const getFuturesSettings = createServerFn({ method: "GET" }).handler(async (): Promise<CoreFuturesSettings> => {
  await requireOperatorSession();
  return fetchFuturesSettings(getCoreClient());
});

/**
 * Set / clear futures settings. Values are type-checked here (number / HH:MM / daily|off, or null);
 * the RANGES and cross-field rules are the core's (src/server/futuresSettings.ts), whose 400 message
 * reaches the page.
 */
export const saveFuturesSettings = createServerFn({ method: "POST" })
  .validator((input: unknown): FuturesSettingsPatch => {
    const o = (input ?? {}) as Record<string, unknown>;
    const patch: Record<string, unknown> = {};
    for (const key of FUTURES_SETTINGS_KEYS) {
      const v = o[key];
      if (v === undefined) continue;
      if (v === null) {
        patch[key] = null;
        continue;
      }
      if (key === "riskBudgetMode") {
        if (v !== "daily" && v !== "off") throw new Error("riskBudgetMode must be daily or off");
      } else if (key === "mcxEnabled") {
        if (typeof v !== "boolean") throw new Error("mcxEnabled must be true or false");
      } else if (key === "futLastEntry" || key === "futExpiryCutoff" || key === "mcxEntryStart" || key === "mcxLastEntry") {
        if (typeof v !== "string" || !HHMM_RE.test(v)) throw new Error(`${key} must be HH:MM (24h)`);
      } else if (!isFiniteNumber(v)) {
        throw new Error(`${key} must be a number`);
      }
      patch[key] = v;
    }
    if (Object.keys(patch).length === 0) throw new Error("nothing to save");
    return patch as FuturesSettingsPatch;
  })
  .handler(async ({ data }) => {
    await requireOperatorSession();
    return updateFuturesSettings(getCoreClient(), data);
  });

/**
 * The contract a new entry on an index (or, MCX M8, an MCX commodity) would trade, with its lot size, LTP,
 * margin per lot and ₹ per point.
 */
export const getFuturesQuote = createServerFn({ method: "GET" })
  .validator((input: unknown): { underlying: string; rollDays: number; exchange?: "MCX"; ticker?: string } => {
    const o = (input ?? {}) as Record<string, unknown>;
    const underlying = typeof o.underlying === "string" ? o.underlying.trim().toUpperCase() : "";
    if (!/^[A-Z0-9&-]{1,32}$/.test(underlying)) throw new Error("underlying required");
    const rollDays = typeof o.rollDays === "number" && Number.isInteger(o.rollDays) && o.rollDays >= 0 && o.rollDays <= 20 ? o.rollDays : 0;
    if (o.exchange !== "MCX") return { underlying, rollDays };
    const ticker = typeof o.ticker === "string" && /^[A-Z0-9]{1,32}!?$/.test(o.ticker) ? o.ticker : undefined;
    return { underlying, rollDays, exchange: "MCX", ...(ticker ? { ticker } : {}) };
  })
  .handler(async ({ data }): Promise<CoreFuturesQuote> => {
    await requireOperatorSession();
    return fetchFuturesQuote(getCoreClient(), data.underlying, data.rollDays, data.exchange === "MCX" ? { exchange: "MCX", ...(data.ticker ? { ticker: data.ticker } : {}) } : {});
  });

/** MCX M8 — the MCX commodity table, defaults / bounds, today's MCX times and the next US-DST date's. */
export const getMcxOverview = createServerFn({ method: "GET" }).handler(async (): Promise<CoreMcxOverview | null> => {
  await requireOperatorSession();
  return fetchMcxOverview(getCoreClient());
});

/** Closed futures trades by index and contract. */
export const getFuturesReport = createServerFn({ method: "GET" })
  .validator(asReportFilters)
  .handler(async ({ data }): Promise<CoreFuturesReport> => {
    await requireOperatorSession();
    return fetchFuturesReport(getCoreClient(), data);
  });

/** Session, price feed per symbol and margin-cache freshness. */
export const getSystemHealth = createServerFn({ method: "GET" }).handler(async (): Promise<CoreSystemHealth> => {
  await requireOperatorSession();
  return fetchSystemHealth(getCoreClient());
});

// ── equity order types (docs/runbooks/order-types.md) ─────────────────────────────────

/** The equity order types and their LIMIT / SL-L settings (stored + in force); null on an older core. */
export const getOrderSettings = createServerFn({ method: "GET" }).handler(async (): Promise<CoreOrderSettings | null> => {
  await requireOperatorSession();
  return fetchOrderSettings(getCoreClient());
});

/**
 * Switch the equity order types and / or set / clear the buffers and TTL. Values are type-checked here;
 * the RANGES are the core's (src/server/orderSettings.ts), whose 400 reaches the page. The core audits it.
 */
export const saveOrderSettings = createServerFn({ method: "POST" })
  .validator((input: unknown): OrderSettingsPatch => {
    const o = (input ?? {}) as Record<string, unknown>;
    const patch: Record<string, unknown> = {};
    for (const key of ["orderPolicy", "eqEntryBufferPct", "eqExitBufferPct", "eqStopLimitGapPct", "eqEntryTtlS"] as const) {
      const v = o[key];
      if (v === undefined) continue;
      if (v === null) {
        patch[key] = null;
        continue;
      }
      if (key === "orderPolicy") {
        if (v !== "limit_sll" && v !== "market_slm") throw new Error('orderPolicy must be "limit_sll" or "market_slm"');
      } else if (!isFiniteNumber(v)) {
        throw new Error(`${key} must be a number`);
      }
      patch[key] = v;
    }
    if (Object.keys(patch).length === 0) throw new Error("nothing to save");
    return patch as OrderSettingsPatch;
  })
  .handler(async ({ data }) => {
    await requireOperatorSession();
    return updateOrderSettings(getCoreClient(), data);
  });
