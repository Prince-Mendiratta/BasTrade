// Write-path (mutation) helpers for the control-plane screens.
//
// Each function takes a CoreClient and proxies ONE of the core's mutation
// endpoints — exactly the method + path + body the core expects. The shaping is
// pure (no React, no TanStack Start runtime) so it is unit-testable against a
// mocked core-client with NO real network (server-tests/core-mutations.test.ts).
//
// The core ALREADY contains all the safety logic (e.g. canChangeMode blocks a
// flip when a position is open). We do NOT duplicate or weaken those guards here:
// we proxy the request and let the core-client surface the core's error
// (CoreClientError) to the caller, which the UI then displays. Confirmed against:
//   • src/server/dashboard.ts — POST /api/symbols (upsert), POST
//     /api/symbols/:s/enabled, POST /api/symbols/:s/mode, PUT /api/settings,
//     POST /api/kill-switch
//   • src/server/capital.ts   — POST /api/capital { amount, mode }
//   • src/server/session.ts   — POST /api/session

import type { CoreClient } from "@/lib/core-client";
import type { CoreFuturesSettings, CoreOrderStoredSettings, CoreSettings } from "./core-data";

// ── symbols ──────────────────────────────────────────────────────────────────

/** The full per-symbol config the core's upsert (`parseSymbolConfig`) validates. */
export interface SymbolConfigInput {
  symbol: string;
  enabled: boolean;
  product: "MIS" | "CNC";
  /** Shares (EQ). FUT: send 0 — the size is lots × the contract's lot size. */
  qty: number;
  slPct: number;
  targetPct: number;
  bandLowerPct: number;
  bandUpperPct: number;
  // ── Wave 2 F6 — futures. Sent only with kind FUT (an equity save carries none). The core keeps
  // the lane (paper / live) and the side switches of an existing symbol.
  kind?: "EQ" | "FUT";
  underlying?: string;
  lots?: number;
  /** REQUIRED for FUT (no default: the signal chart is the trader's call). */
  bandRef?: "traded" | "chart_contract" | "spot";
  exitMode?: "pct" | "points";
  slPoints?: number;
  targetPoints?: number;
  rollDaysBeforeExpiry?: number;
  /**
   * Trading rules v3 — sent only when set: the core keeps the stored mode when it is omitted, so a
   * switch back to entry-only must say v2_entry_only. A v3 save also sends its stop in points (absent
   * = the core's 30) and targetMode (none | fixed + targetPoints).
   */
  signalMode?: "v2_entry_only" | "v3_long_short_exit";
  targetMode?: "fixed" | "none";
  /** F6 review — the dashboard's Add: the core refuses (409 symbol_exists) to overwrite a symbol. */
  create?: boolean;
  /**
   * Simple-UX — the side switches of a NEW symbol (with `create`). An edit changes them through
   * POST /api/symbols/:symbol/sides (audited; a live short asks first).
   */
  allowLong?: boolean;
  allowShort?: boolean;
}

/** What the core says it did (an older core answers only { ok, symbol }). */
export interface SymbolSaveResult {
  ok: boolean;
  symbol: string;
  created?: boolean;
  mode?: "paper" | "live";
}

const FUT_SYMBOL_KEYS = ["kind", "underlying", "lots", "bandRef", "exitMode", "slPoints", "targetPoints", "rollDaysBeforeExpiry"] as const;

/** Toggle a symbol on/off — POST /api/symbols/:symbol/enabled { enabled }. */
export async function setSymbolEnabled(
  client: CoreClient,
  symbol: string,
  enabled: boolean,
): Promise<{ ok: boolean; symbol: string; enabled: boolean }> {
  return client.post(`/api/symbols/${encodeURIComponent(symbol)}/enabled`, { enabled });
}

/**
 * Create/update a symbol's config — POST /api/symbols (upsert). Used by the edit
 * form (qty / SL% / target% / band%). The core validates and 400s on bad input;
 * that error is surfaced to the caller.
 */
export async function saveSymbolConfig(
  client: CoreClient,
  cfg: SymbolConfigInput,
): Promise<SymbolSaveResult> {
  const body: Record<string, unknown> = {
    symbol: cfg.symbol,
    enabled: cfg.enabled,
    product: cfg.product,
    qty: cfg.qty,
    slPct: cfg.slPct,
    targetPct: cfg.targetPct,
    bandLowerPct: cfg.bandLowerPct,
    bandUpperPct: cfg.bandUpperPct,
  };
  if (cfg.kind === "FUT") {
    for (const k of FUT_SYMBOL_KEYS) if (cfg[k] !== undefined) body[k] = cfg[k];
  }
  // v3 — the signal mode when set; the v3 exits only for a v3 symbol.
  if (cfg.signalMode !== undefined) body.signalMode = cfg.signalMode;
  if (cfg.signalMode === "v3_long_short_exit") {
    for (const k of ["slPoints", "targetMode", "targetPoints"] as const) if (cfg[k] !== undefined) body[k] = cfg[k];
  }
  if (cfg.create === true) {
    body.create = true;
    if (cfg.allowLong !== undefined) body.allowLong = cfg.allowLong;
    if (cfg.allowShort !== undefined) body.allowShort = cfg.allowShort;
  }
  return client.post("/api/symbols", body);
}

/**
 * Flip a symbol's lane — POST /api/symbols/:symbol/mode { mode }. This is the
 * "Promote to Live" / "Switch to Paper" action. The core's open-position guard
 * (canChangeMode) returns 409 { ok:false, reason:"open_position" } which the
 * core-client raises as a CoreClientError — we let it propagate so the modal can
 * show the reason. We do NOT re-implement the guard here.
 */
export async function setSymbolMode(
  client: CoreClient,
  symbol: string,
  mode: "paper" | "live",
): Promise<{ ok: boolean; symbol: string; mode: "paper" | "live" }> {
  return client.post(`/api/symbols/${encodeURIComponent(symbol)}/mode`, { mode });
}

/** The per-side switches — either or both. */
export interface SymbolSidesInput {
  allowLong?: boolean;
  allowShort?: boolean;
}

/**
 * Turn BUY→long / SELL→short on or off for a symbol — POST /api/symbols/:symbol/sides.
 * Only the switches given are sent (the core keeps the other one). The core 400s
 * when short is turned on for a CNC symbol (shorts are intraday only); that error
 * propagates as a CoreClientError for the UI to show.
 */
export async function setSymbolSides(
  client: CoreClient,
  symbol: string,
  sides: SymbolSidesInput,
): Promise<{ ok: boolean; symbol: string; allowLong: boolean; allowShort: boolean }> {
  const body: SymbolSidesInput = {};
  if (sides.allowLong !== undefined) body.allowLong = sides.allowLong;
  if (sides.allowShort !== undefined) body.allowShort = sides.allowShort;
  return client.post(`/api/symbols/${encodeURIComponent(symbol)}/sides`, body);
}

// ── settings ──────────────────────────────────────────────────────────────────

/**
 * The settings fields the core's PUT accepts (`parseSettingsPartial`). Note that
 * `killSwitch` is DELIBERATELY excluded — the core rejects it on this route; the
 * kill switch has its own audited endpoint (setKillSwitch).
 */
export interface SettingsPatchInput {
  maxOpenPositions?: number;
  maxDailyLoss?: number;
  tradingStart?: string;
  tradingEnd?: string;
  webhookSecret?: string;
  globalPaperMode?: boolean;
  /** R3b day-end times, "HH:MM" IST (the core caps the square-offs at 15:08 / 15:13). */
  lastEntryTime?: string;
  squareOffTime?: string;
  futSquareOffTime?: string;
  /** Simple-UX — the saved capital per lane (₹ > 0). Saving it does not confirm the day. */
  paperTotalCapital?: number;
  totalCapital?: number;
}

const SETTINGS_KEYS: readonly (keyof SettingsPatchInput)[] = [
  "maxOpenPositions",
  "maxDailyLoss",
  "tradingStart",
  "tradingEnd",
  "webhookSecret",
  "globalPaperMode",
  "lastEntryTime",
  "squareOffTime",
  "futSquareOffTime",
  "paperTotalCapital",
  "totalCapital",
];

/**
 * Partial settings update — PUT /api/settings. Only the keys the core accepts are
 * forwarded; anything else (notably killSwitch, which the core forbids on this
 * route) is dropped so a stray field can never slip a critical change past the
 * audited kill-switch route.
 */
export async function updateSettings(
  client: CoreClient,
  patch: SettingsPatchInput | Record<string, unknown>,
): Promise<{ ok: boolean; settings: CoreSettings }> {
  const body: Record<string, unknown> = {};
  for (const key of SETTINGS_KEYS) {
    const value = (patch as Record<string, unknown>)[key];
    if (value !== undefined) body[key] = value;
  }
  return client.put("/api/settings", body);
}

/** Arm/disarm the kill switch — POST /api/kill-switch { armed } (audited route). */
export async function setKillSwitch(
  client: CoreClient,
  armed: boolean,
): Promise<{ ok: boolean; killSwitch: boolean }> {
  return client.post("/api/kill-switch", { armed });
}

// ── futures settings (Wave 2 F4 core API) ─────────────────────────────────────────

/** A value sets the key; null clears it ("not set" for a risk value, the default for the rest). */
export type FuturesSettingsPatch = { [K in keyof CoreFuturesSettings]?: CoreFuturesSettings[K] | null };

/** The keys PUT /api/futures-settings accepts (futCarryEnabled is never settable: F7). */
export const FUTURES_SETTINGS_KEYS: readonly (keyof CoreFuturesSettings)[] = [
  "futLeverageCap",
  "maxRiskPerTrade",
  "riskBudgetMode",
  "futLastEntry",
  "futExpiryCutoff",
  "futCarryMarginBufferPct",
  "futOvernightGapPct",
  "futMarginMaxAgeS",
  "futMaxBasisPct",
  "futEntryLimitBufferPct",
  "futExitLimitBufferPct",
  "futStopLimitGapPct",
  "stopGapThroughS",
  "stopRepriceAttempts",
  "stopFlattenAttempts",
  "exitRepriceAfterS",
  "exitRepriceAttempts",
  "futEntryTtlS",
  // MCX M6 — the MCX order prices and LIMIT-entry TTL.
  "mcxEntryLimitBufferPct",
  "mcxExitLimitBufferPct",
  "mcxStopLimitGapPct",
  "mcxEntryTtlS",
  // MCX M8 — the MCX segment: master switch, entry window, basis bound, margin budget.
  "mcxEnabled",
  "mcxEntryStart",
  "mcxLastEntry",
  "mcxMaxBasisPct",
  "mcxMarginBudget",
  // Simple-UX — the standing futures margin budget.
  "futMarginBudgetStanding",
];

/** PUT /api/futures-settings — only the known keys are forwarded (the core refuses unknown ones). */
export async function updateFuturesSettings(
  client: CoreClient,
  patch: FuturesSettingsPatch,
): Promise<{ ok: boolean; settings: CoreFuturesSettings }> {
  const body: Record<string, unknown> = {};
  for (const key of FUTURES_SETTINGS_KEYS) {
    const v = (patch as Record<string, unknown>)[key];
    if (v !== undefined) body[key] = v;
  }
  return client.put("/api/futures-settings", body);
}

// ── equity order types (PUT /api/order-settings) ─────────────────────────────

/** A value sets a key, null clears it (back to the code default). */
export type OrderSettingsPatch = { [K in keyof CoreOrderStoredSettings]?: CoreOrderStoredSettings[K] | null };

export const ORDER_SETTINGS_KEYS: readonly (keyof CoreOrderStoredSettings)[] = ["orderPolicy", "eqEntryBufferPct", "eqExitBufferPct", "eqStopLimitGapPct", "eqEntryTtlS"];

/** PUT /api/order-settings — only the known keys are forwarded; the core checks the bounds and audits the change. */
export async function updateOrderSettings(client: CoreClient, patch: OrderSettingsPatch): Promise<{ ok: boolean; settings: CoreOrderStoredSettings; effective: Required<CoreOrderStoredSettings> }> {
  const body: Record<string, unknown> = {};
  for (const key of ORDER_SETTINGS_KEYS) {
    const v = (patch as Record<string, unknown>)[key];
    if (v !== undefined) body[key] = v;
  }
  return client.put("/api/order-settings", body);
}

// ── capital ──────────────────────────────────────────────────────────────────

export interface CapitalConfirmInput {
  amount: number;
  mode: "paper" | "live";
  /** Wave 2 F4 — today's futures margin budget (₹); omitted = not confirmed today (futures OFF). */
  futMarginBudget?: number;
}

/**
 * Confirm today's capital for a lane — POST /api/capital { amount, mode }. The
 * mode is ALWAYS sent explicitly (the core defaults to live when absent, so being
 * explicit prevents an accidental live write on a paper-by-default deploy).
 */
export async function confirmCapital(
  client: CoreClient,
  input: CapitalConfirmInput,
): Promise<{ ok: boolean; amount: number; mode: "paper" | "live"; date: string; capitalConfirmed: boolean }> {
  return client.post("/api/capital", {
    amount: input.amount,
    mode: input.mode,
    ...(input.futMarginBudget !== undefined ? { futMarginBudget: input.futMarginBudget } : {}),
  });
}

// ── session ──────────────────────────────────────────────────────────────────

/**
 * Generate the SmartAPI session — POST /api/session (no body). On a broker
 * failure the core returns 502 { ok:false, error } with the Angel message, which
 * the core-client raises as a CoreClientError — propagated so the UI can show the
 * exact Angel error.
 */
export async function generateSession(
  client: CoreClient,
): Promise<{ ok: boolean; generatedAt?: string }> {
  return client.post("/api/session");
}
