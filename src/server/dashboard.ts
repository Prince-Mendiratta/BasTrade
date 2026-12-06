// Dashboard JSON API (design-spec §9). Every route here is GATED by the auth middleware in
// webhook.ts (a valid signed session cookie); this module assumes the caller is authenticated.
//
// Routes (all under /api):
//   GET    /api/symbols                  → list per-symbol config
//   POST   /api/symbols                  → upsert a SymbolConfig (validated)
//   DELETE /api/symbols/:symbol          → remove a symbol
//   POST   /api/symbols/:symbol/enabled  → { enabled } toggle
//   POST   /api/symbols/:symbol/sides    → { allowLong?, allowShort? } per-side switches (Batch B)
//   GET    /api/settings                 → global settings
//   PUT    /api/settings                 → partial settings update (validated)
//   POST   /api/kill-switch              → { armed } → settings.kill_switch
//   GET    /api/status                   → operator status snapshot
//   GET    /api/positions                → { active, closed }
//   GET    /api/log?limit=               → { entries } (recent audit rows)
//
// Kept thin: the createApp router delegates here so webhook.ts stays focused on the hot path.

import { config } from "../config.ts";
import type { Database } from "bun:sqlite";
import type { Broker } from "../broker/types.ts";
import type { Product, SymbolConfig, Settings } from "../engine/types.ts";
import {
  symbolsRepo,
  settingsRepo,
  futuresSettingsRepo,
  positionsRepo,
  dayStateRepo,
  lockoutRepo,
  auditRepo,
  ordersRepo,
  angelSessionRepo,
  orderSettingsRepo,
} from "../store/repositories.ts";
import { ANGEL_EQ_MIS_SQUAREOFF, FUT_SQUAREOFF_LATEST, validateEodOrder } from "../execution/eodTimes.ts";
import { parseFuturesSettings } from "./futuresSettings.ts";
import { DEFAULT_V3_STOP_POINTS, MAX_V3_EQ_STOP_PCT } from "../engine/signals.ts";
import { effectiveOrderSettings, equityOrderPolicyOf, parseOrderSettings } from "./orderSettings.ts";
import { getMetrics } from "../observability/metrics.ts";
import { resolveMode } from "../broker/routing.ts";
import { percentile } from "../util/percentile.ts";
import type { TraceRecorder } from "../observability/trace.ts";
import { getLastClockHealth } from "../observability/clock.ts";
import { parseInclude, parseWindowSec, traceMetrics } from "./traces.ts";
import { dashboardPositions, futMarginUsed, futuresQuote } from "./futuresView.ts";
import { mcxOverview, mcxStatus } from "./mcxView.ts";
import { isMcxUnderlying, parseMcxTvTicker } from "../market/mcx/index.ts";
import { isMcxConfigKey } from "../market/alertExchange.ts";
import type { InstrumentResolver } from "../broker/instruments.ts";
import type { MarginCache } from "../broker/marginCache.ts";
import { paperCapitalStanding } from "../execution/standingCapital.ts";
import { isEarlierIstDay } from "../util/calendar.ts";

export interface DashboardDeps {
  db: Database;
  broker: Broker;
  now: () => Date;
  /** v2 Batch A — when present, /api/metrics adds per-stage trace percentiles. */
  tracer?: TraceRecorder;
  /**
   * Wave 2 F6 — read-only futures sources for the dashboard: the contract resolver (the symbol
   * editor's quote) and the margin cache. Absent → /api/futures-quote answers 503.
   */
  futures?: { resolver?: InstrumentResolver; margins?: MarginCache; isTradingDay?: (isoDate: string) => boolean };
}

const PRODUCTS: readonly Product[] = ["MIS", "CNC"];

function isPositiveInt(v: unknown): v is number {
  return typeof v === "number" && Number.isInteger(v) && v > 0;
}

function isNonNegNumber(v: unknown): v is number {
  return typeof v === "number" && Number.isFinite(v) && v >= 0;
}


/**
 * MCX M8 — one ENABLED MCX symbol per commodity: `MCX:CRUDEOIL1!` and `MCX:CRUDEOIL2!` both enabled would
 * trade the same underlying twice (one-position and lockout keys are per underlying). The error names the
 * other symbol; null = no clash.
 */
function mcxUnderlyingTaken(db: Database, cfg: Pick<SymbolConfig, "symbol" | "kind" | "underlying" | "enabled">): string | null {
  if (!cfg.enabled || cfg.kind !== "FUT" || !isMcxConfigKey(cfg.symbol) || !cfg.underlying) return null;
  const other = symbolsRepo
    .list(db)
    .find((s) => s.symbol !== cfg.symbol && s.enabled && s.kind === "FUT" && isMcxConfigKey(s.symbol) && s.underlying === cfg.underlying);
  return other ? `mcx_underlying_taken: ${other.symbol} already trades ${cfg.underlying} (one enabled MCX symbol per commodity: switch ${other.symbol} off first)` : null;
}

/** F3 review HIGH-1 — carry-forward futures stay off until F7's overnight protection. */
const FUT_CARRY_DISABLED_ERROR = "carry-forward (NRML) futures are disabled until overnight protection is built (F7); use MIS";

/** Shorts are intraday only — the one cross-field rule for the per-side switches (Batch B). */
const SHORT_REQUIRES_MIS_ERROR = "allowShort requires product MIS (shorts are intraday only)";

/**
 * Validate + coerce a raw body into a SymbolConfig; returns an error string if invalid.
 *
 * Batch B — `allowLong` / `allowShort` are optional booleans. When omitted they keep the
 * symbol's STORED values (`existing`), or the fail-safe defaults for a new symbol (long ON,
 * short OFF). The effective result is validated: a CNC symbol cannot have short enabled (this
 * also rejects flipping a short-enabled symbol to CNC without turning short off).
 */
function parseSymbolConfig(
  body: Record<string, unknown>,
  existingFor: (symbol: string) => SymbolConfig | undefined,
): { cfg: SymbolConfig } | { error: string } {
  let raw = body;
  const symbol = typeof raw.symbol === "string" ? raw.symbol.trim() : "";
  if (symbol.length === 0) return { error: "symbol required" };
  // Wave 2 F4 — an index future: lots (qty is ignored), MIS only, its own fields (parseFutFields).
  if (raw.kind !== undefined && raw.kind !== "FUT" && raw.kind !== "EQ") return { error: "kind must be FUT (or absent / EQ for equity)" };
  const existing = existingFor(symbol);
  // Wave 2 F6 — an OMITTED kind keeps the stored one (a new symbol: equity). Changing the kind takes
  // an explicit `kind`: before, an edit without it (the legacy form, an older client) was read as
  // equity and the upsert cleared every FUT column.
  const kind = (raw.kind as "FUT" | "EQ" | undefined) ?? existing?.kind ?? "EQ";
  const isFut = kind === "FUT";
  if (!isFut && !isPositiveInt(raw.qty)) return { error: "qty must be a positive integer" };
  if (isFut && raw.qty !== undefined && !(typeof raw.qty === "number" && Number.isInteger(raw.qty) && raw.qty >= 0)) {
    return { error: "qty is ignored for futures (lots × the contract's lot size); omit it or send 0" };
  }
  // F3 review HIGH-1 — say WHY a carry-forward future is refused (NRML is refused for every
  // symbol by the product check below; equity never had it).
  if (isFut && raw.product === "NRML") return { error: FUT_CARRY_DISABLED_ERROR };
  if (isFut && raw.product !== "MIS") return { error: "product must be MIS for futures (intraday; carry-forward is F7)" };
  if (typeof raw.product !== "string" || !PRODUCTS.includes(raw.product as Product)) {
    return { error: "product must be MIS or CNC" };
  }
  // MCX M8 — an "MCX:<TradingView ticker>" key IS an MCX commodity future (03 §3.7: the key decides; the
  // symbols table has no exchange column). Its underlying is the ticker's root, an in-scope commodity.
  let mcxUnderlying: string | null = null;
  if (isMcxConfigKey(symbol)) {
    if (!isFut) return { error: `${symbol} is an MCX commodity future: it needs kind FUT` };
    try {
      mcxUnderlying = parseMcxTvTicker(symbol).underlying;
    } catch (e) {
      return { error: `${symbol} is not an MCX TradingView ticker we trade (e.g. MCX:CRUDEOIL1!, MCX:GOLDM1!): ${e instanceof Error ? e.message : String(e)}` };
    }
    const given = typeof raw.underlying === "string" ? raw.underlying.trim().toUpperCase() : undefined;
    if (given !== undefined && given !== "" && given !== mcxUnderlying) return { error: `${symbol} trades ${mcxUnderlying}: its underlying cannot be ${given}` };
    raw = { ...raw, underlying: mcxUnderlying };
  } else if (isFut) {
    const u = typeof raw.underlying === "string" ? raw.underlying.trim().toUpperCase() : existing?.underlying;
    if (u !== undefined && isMcxUnderlying(u)) return { error: `${u} is an MCX commodity: key the symbol MCX:<TradingView ticker> (e.g. MCX:${u}1!)` };
  }
  // Trading rules v3 — an OMITTED signalMode keeps the stored one (a new symbol: v2), as for `kind`.
  if (raw.signalMode !== undefined && raw.signalMode !== "v2_entry_only" && raw.signalMode !== "v3_long_short_exit") {
    return { error: "signalMode must be v2_entry_only or v3_long_short_exit" };
  }
  const isV3 = ((raw.signalMode as string | undefined) ?? existing?.signalMode ?? "v2_entry_only") === "v3_long_short_exit";
  // F6 — editing a stored FUT symbol: each FUT field the body omits keeps its stored value.
  const futSource = isFut && existing?.kind === "FUT" ? { ...storedFutFields(existing), ...definedOnly(raw) } : raw;
  const fut = parseFutFields(futSource, isFut, isV3);
  if ("error" in fut) return fut;
  if (mcxUnderlying !== null && fut.fields.bandRef === "spot") {
    return { error: "bandRef spot is not available on MCX (a commodity has no spot price): use chart_contract or traded" };
  }
  const v3 = parseV3Fields(raw, existing, isFut, isV3, fut.fields);
  if ("error" in v3) return v3;
  for (const key of ["slPct", "targetPct", "bandLowerPct", "bandUpperPct"] as const) {
    if (!isNonNegNumber(raw[key])) return { error: `${key} must be a number >= 0` };
  }
  for (const key of ["allowLong", "allowShort"] as const) {
    if (raw[key] !== undefined && typeof raw[key] !== "boolean") {
      return { error: `${key} must be a boolean` };
    }
  }
  const allowLong = (raw.allowLong as boolean | undefined) ?? existing?.allowLong ?? true;
  const allowShort = (raw.allowShort as boolean | undefined) ?? existing?.allowShort ?? false;
  const product = raw.product as Product;
  if (allowShort && product !== "MIS") return { error: SHORT_REQUIRES_MIS_ERROR };
  return {
    cfg: {
      symbol,
      enabled: raw.enabled === undefined ? true : Boolean(raw.enabled),
      product,
      // FUT: qty is unused (lots × lot size). An edit that inherited the kind keeps the stored qty
      // rather than a share count a legacy form sent.
      qty: isFut ? ((raw.kind === "FUT" ? (raw.qty as number | undefined) : existing?.qty) ?? 0) : (raw.qty as number),
      slPct: raw.slPct as number,
      targetPct: raw.targetPct as number,
      bandLowerPct: raw.bandLowerPct as number,
      bandUpperPct: raw.bandUpperPct as number,
      allowLong,
      allowShort,
      // Wave 2 F6 — the LANE is never set by this route (only POST /api/symbols/:symbol/mode, with
      // its open-position guard and audit row). An edit keeps the stored paper flag and slippage;
      // before, they were dropped and the upsert wrote paper_mode = 0 (every edit went LIVE). A new
      // symbol starts on paper: promoting it is an explicit, confirmed step.
      paperMode: existing ? existing.paperMode === true : true,
      ...(existing?.paperSlippageTicks !== undefined ? { paperSlippageTicks: existing.paperSlippageTicks } : {}),
      ...fut.fields,
      ...v3.fields,
    },
  };
}

/**
 * Trading rules v3 — the v3 fields of a symbol body. v3: targetMode none (default) | fixed (then a
 * positive targetPoints), and an EQUITY stop in points (slPoints > 0; absent = the engine's 30). An
 * edit that omits them keeps the stored values. v2: a targetMode is refused (a v3-only setting).
 */
function parseV3Fields(
  raw: Record<string, unknown>,
  existing: SymbolConfig | undefined,
  isFut: boolean,
  isV3: boolean,
  futFields: Partial<SymbolConfig>,
): { fields: Partial<SymbolConfig> } | { error: string } {
  if (!isV3) {
    if (raw.targetMode !== undefined) return { error: "targetMode is a v3 setting: it needs signalMode v3_long_short_exit" };
    return { fields: {} };
  }
  const stored: Record<string, unknown> = existing?.signalMode === "v3_long_short_exit"
    ? { targetMode: existing.targetMode, ...(isFut ? {} : { slPoints: existing.slPoints, targetPoints: existing.targetPoints }) }
    : {};
  const src = { ...definedOnly(stored), ...definedOnly(raw) };
  const targetMode = src.targetMode ?? "none";
  if (targetMode !== "none" && targetMode !== "fixed") return { error: "targetMode must be none or fixed" };
  const fields: Partial<SymbolConfig> = { signalMode: "v3_long_short_exit", targetMode };
  if (!isFut) {
    for (const k of ["slPoints", "targetPoints"] as const) {
      const v = src[k];
      if (v === undefined || v === null) continue;
      if (!(typeof v === "number" && Number.isFinite(v) && v > 0)) return { error: `${k} must be a positive number of points` };
      fields[k] = v;
    }
  }
  const targetPoints = isFut ? futFields.targetPoints : fields.targetPoints;
  if (targetMode === "fixed" && !(typeof targetPoints === "number" && targetPoints > 0)) {
    return { error: "targetMode fixed needs a positive targetPoints" };
  }
  return { fields };
}

/**
 * v3 (review MED-2) — an equity v3 symbol's stop (slPoints, default 30) against the warm LTP: more than
 * MAX_V3_EQ_STOP_PCT of it → the error to return. No LTP (cold / unknown symbol) → no verdict here.
 */
function v3StopTooWide(cfg: SymbolConfig, broker: Broker): string | null {
  if (cfg.signalMode !== "v3_long_short_exit" || cfg.kind === "FUT") return null;
  let ltp: number;
  try {
    ltp = broker.getLtp(cfg.symbol);
  } catch {
    return null;
  }
  if (!(Number.isFinite(ltp) && ltp > 0)) return null;
  const stop = cfg.slPoints ?? DEFAULT_V3_STOP_POINTS;
  if (stop <= (ltp * MAX_V3_EQ_STOP_PCT) / 100) return null;
  return `slPoints ${stop} is more than ${MAX_V3_EQ_STOP_PCT}% of ${cfg.symbol}'s price (₹${ltp.toFixed(2)}): set a smaller stop in points`;
}

/** Wave 2 F6 — a stored FUT symbol's futures fields, as body keys (absent ones omitted). */
function storedFutFields(c: SymbolConfig): Record<string, unknown> {
  const out: Record<string, unknown> = {};
  for (const k of ["underlying", "lots", "bandRef", "exitMode", "slPoints", "targetPoints", "rollDaysBeforeExpiry"] as const) {
    if (c[k] !== undefined && c[k] !== null) out[k] = c[k];
  }
  return out;
}

/** The body keys that carry a value (undefined ones dropped, so they cannot mask a stored value). */
function definedOnly(raw: Record<string, unknown>): Record<string, unknown> {
  const out: Record<string, unknown> = {};
  for (const [k, v] of Object.entries(raw)) if (v !== undefined) out[k] = v;
  return out;
}

/**
 * Wave 2 F4 — the futures fields of a symbol body. FUT: underlying (required), lots (a positive
 * integer ≤ 100), bandRef (REQUIRED: the signal chart is the trader's call), exitMode pct | points
 * (points → positive slPoints / targetPoints), rollDaysBeforeExpiry (0–20). Equity: none of them
 * (points exits are futures-only).
 */
function parseFutFields(raw: Record<string, unknown>, isFut: boolean, isV3 = false): { fields: Partial<SymbolConfig> } | { error: string } {
  // v3 — an EQUITY v3 symbol carries its stop (and a fixed target) in points: parseV3Fields owns them.
  const futKeys = isV3 && !isFut ? (["underlying", "lots", "rollDaysBeforeExpiry"] as const) : (["underlying", "lots", "slPoints", "targetPoints", "rollDaysBeforeExpiry"] as const);
  if (!isFut) {
    if (raw.exitMode === "points") return { error: "points exits are futures-only (kind FUT)" };
    if (raw.exitMode !== undefined && raw.exitMode !== "pct") return { error: "exitMode must be pct or points" };
    for (const k of futKeys) if (raw[k] !== undefined) return { error: `${k} is a futures field: it needs kind FUT` };
    if (raw.bandRef !== undefined && raw.bandRef !== "traded") return { error: "bandRef other than traded is a futures field: it needs kind FUT" };
    return { fields: {} };
  }
  const underlying = typeof raw.underlying === "string" ? raw.underlying.trim().toUpperCase() : "";
  if (!/^[A-Z0-9&-]{1,32}$/.test(underlying)) return { error: "underlying required for futures (e.g. NIFTY)" };
  if (!isPositiveInt(raw.lots) || raw.lots > 100) return { error: "lots must be a positive integer (≤ 100)" };
  if (raw.bandRef !== "traded" && raw.bandRef !== "chart_contract" && raw.bandRef !== "spot") {
    return { error: "bandRef is required for futures: traded, chart_contract or spot" };
  }
  const exitMode = raw.exitMode ?? "pct";
  if (exitMode !== "pct" && exitMode !== "points") return { error: "exitMode must be pct or points" };
  const fields: Partial<SymbolConfig> = { kind: "FUT", underlying, lots: raw.lots, bandRef: raw.bandRef, exitMode };
  if (exitMode === "points") {
    for (const k of ["slPoints", "targetPoints"] as const) {
      const v = raw[k];
      if (!(typeof v === "number" && Number.isFinite(v) && v > 0)) return { error: `${k} must be a positive number of index points` };
      fields[k] = v;
    }
  } else {
    // F6 — pct mode ignores points (exitSpecOf); valid ones are kept so a switch back to points
    // without re-sending them finds the earlier values.
    for (const k of ["slPoints", "targetPoints"] as const) {
      const v = raw[k];
      if (typeof v === "number" && Number.isFinite(v) && v > 0) fields[k] = v;
    }
  }
  if (raw.rollDaysBeforeExpiry !== undefined) {
    const v = raw.rollDaysBeforeExpiry;
    if (!(typeof v === "number" && Number.isInteger(v) && v >= 0 && v <= 20)) return { error: "rollDaysBeforeExpiry must be an integer 0–20" };
    fields.rollDaysBeforeExpiry = v;
  }
  return { fields };
}

/** A trading-hours field must be "HH:MM" (24h). Used by the settings validator. */
const HHMM_RE = /^([01][0-9]|2[0-3]):[0-5][0-9]$/;

/**
 * Validate a partial settings update; returns the cleaned partial or an error string.
 *
 * NOTE (M2): `killSwitch` is deliberately NOT accepted here. The kill switch is a safety
 * control, so the ONLY way to change it is POST /api/kill-switch, which writes an audit row.
 * Allowing it through the (unaudited) settings PUT would let a critical change slip by silently.
 */
function parseSettingsPartial(raw: Record<string, unknown>): { partial: Partial<Settings> } | { error: string } {
  const partial: Partial<Settings> = {};
  if (raw.maxOpenPositions !== undefined) {
    if (!isPositiveInt(raw.maxOpenPositions)) return { error: "maxOpenPositions must be a positive integer" };
    partial.maxOpenPositions = raw.maxOpenPositions;
  }
  if (raw.maxDailyLoss !== undefined) {
    if (!isNonNegNumber(raw.maxDailyLoss)) return { error: "maxDailyLoss must be a number >= 0" };
    partial.maxDailyLoss = raw.maxDailyLoss;
  }
  if (raw.tradingStart !== undefined) {
    if (typeof raw.tradingStart !== "string" || !HHMM_RE.test(raw.tradingStart)) {
      return { error: "tradingStart must be HH:MM (24h)" };
    }
    partial.tradingStart = raw.tradingStart;
  }
  if (raw.tradingEnd !== undefined) {
    if (typeof raw.tradingEnd !== "string" || !HHMM_RE.test(raw.tradingEnd)) {
      return { error: "tradingEnd must be HH:MM (24h)" };
    }
    partial.tradingEnd = raw.tradingEnd;
  }
  // R3b — end-of-day times (THE TRADER'S DECISION). Our square-off must run BEFORE Angel's own
  // cut-offs: equity MIS is auto-squared at 15:10 (₹20/order) and SmartAPI refuses orders
  // 15:15–15:20, so the old 15:15 would always lose to Angel's RMS; F&O intraday is squared at
  // 15:20 and the expiring contract must be out by 15:15. Cross-field checks run in the handler.
  for (const [key, before, why] of [
    ["lastEntryTime", null, ""],
    ["squareOffTime", ANGEL_EQ_MIS_SQUAREOFF, "Angel's 15:10 MIS auto square-off"],
    ["futSquareOffTime", FUT_SQUAREOFF_LATEST, "15:15 (SmartAPI refuses orders 15:15–15:20; Angel squares F&O at 15:20)"],
  ] as const) {
    const v = raw[key];
    if (v === undefined) continue;
    if (typeof v !== "string" || !HHMM_RE.test(v)) return { error: `${key} must be HH:MM (24h)` };
    if (before !== null && v >= before) return { error: `${key} must be before ${why} (got ${v})` };
    partial[key] = v;
  }
  if (raw.webhookSecret !== undefined) {
    // M1: an empty webhook secret makes the webhook gate trivially matchable (decide compares
    // signal.secret !== settings.webhookSecret; "" === "" passes → anyone can fire orders).
    if (typeof raw.webhookSecret !== "string" || raw.webhookSecret.length === 0) {
      return { error: "webhookSecret must be a non-empty string" };
    }
    partial.webhookSecret = raw.webhookSecret;
  }
  // Simple-UX (Dec 2026) — the SAVED capital per lane (Settings → Money & risk). Setting it does not
  // confirm the day: the live lane still needs today's confirmation (POST /api/capital); the paper lane
  // is confirmed automatically by a positive saved paper capital (src/execution/standingCapital.ts).
  for (const key of ["paperTotalCapital", "totalCapital"] as const) {
    const v = raw[key];
    if (v === undefined) continue;
    if (typeof v !== "number" || !Number.isFinite(v) || v <= 0) return { error: `${key} must be a number > 0` };
    partial[key] = v;
  }
  // J.4 — globalPaperMode toggle. Boolean only; the broker-routing rule reads it on every
  // call so a flip takes effect on the next webhook.
  if (raw.globalPaperMode !== undefined) {
    if (typeof raw.globalPaperMode !== "boolean") {
      return { error: "globalPaperMode must be a boolean" };
    }
    partial.globalPaperMode = raw.globalPaperMode;
  }
  return { partial };
}

/**
 * Settings with the webhook secret REDACTED (I2). GET /api/settings returns this so the secret
 * never sits in the dashboard DOM as plaintext on every load. `webhookSecretSet` tells the UI
 * whether one is configured; the actual value is fetched on demand via the reveal endpoint.
 */
function redactedSettings(s: Settings): Record<string, unknown> {
  const { webhookSecret, ...rest } = s;
  return { ...rest, webhookSecretSet: webhookSecret.length > 0 };
}

/** Current wall-clock time in IST as "HH:MM" (IST is UTC+5:30, no DST). */
function istHHMM(now: Date): string {
  const ist = new Date(now.getTime() + 5.5 * 60 * 60 * 1000);
  const hh = String(ist.getUTCHours()).padStart(2, "0");
  const mm = String(ist.getUTCMinutes()).padStart(2, "0");
  return `${hh}:${mm}`;
}

/** Today's date in IST as YYYY-MM-DD (matches the rest of the app's day keys). */
function istToday(now: Date): string {
  const ist = new Date(now.getTime() + 5.5 * 60 * 60 * 1000);
  return ist.toISOString().slice(0, 10);
}

/**
 * Rolling p50/p95 over a (small) latency sample. <5 samples → both nulls (an isolated
 * outlier on a fresh boot is noise, not signal). K.5 — arithmetic now lives in the
 * shared `percentile` helper (src/util/percentile.ts) so the dashboard and the system
 * report can't drift out of sync. The "< 5 samples" threshold is the caller's policy.
 */
function percentiles(samples: readonly number[]): {
  p50: number | null;
  p95: number | null;
} {
  if (samples.length < 5) return { p50: null, p95: null };
  return { p50: percentile(samples, 0.5), p95: percentile(samples, 0.95) };
}

async function readJson(req: Request): Promise<Record<string, unknown> | null> {
  try {
    const body = await req.json();
    return (body ?? {}) as Record<string, unknown>;
  } catch {
    return null;
  }
}

/**
 * Route a (already-authenticated) dashboard API request. Returns null if `pathname` is not a
 * dashboard route this module owns (the caller then tries /api/session, /api/capital, etc.).
 */
export async function handleDashboardApi(
  req: Request,
  pathname: string,
  deps: DashboardDeps,
): Promise<Response | null> {
  const { db, broker, now } = deps;
  const method = req.method;

  // ── symbols ──────────────────────────────────────────────────────────────
  if (pathname === "/api/symbols") {
    if (method === "GET") {
      return Response.json({ symbols: symbolsRepo.list(db) });
    }
    if (method === "POST") {
      const raw = await readJson(req);
      if (!raw) return Response.json({ ok: false, error: "invalid_json" }, { status: 400 });
      // Wave 2 F6 review — `create: true` (the dashboard's "Add a symbol") must never overwrite an
      // existing symbol: 409 symbol_exists. Without it the route is the usual upsert.
      if (raw.create !== undefined && typeof raw.create !== "boolean") {
        return Response.json({ ok: false, error: "create must be a boolean" }, { status: 400 });
      }
      const parsed = parseSymbolConfig(raw, (sym) => symbolsRepo.get(db, sym));
      if ("error" in parsed) return Response.json({ ok: false, error: parsed.error }, { status: 400 });
      // v3 (review MED-2) — an EQUITY points stop wider than 10% of the live price is refused now,
      // where the LTP is known (the engine refuses it at entry time either way).
      const wide = v3StopTooWide(parsed.cfg, deps.broker);
      if (wide) return Response.json({ ok: false, error: wide }, { status: 400 });
      const existed = symbolsRepo.get(db, parsed.cfg.symbol) !== undefined;
      if (raw.create === true && existed) {
        return Response.json({ ok: false, error: "symbol_exists", symbol: parsed.cfg.symbol }, { status: 409 });
      }
      const taken = mcxUnderlyingTaken(db, parsed.cfg);
      if (taken) return Response.json({ ok: false, error: taken }, { status: 400 });
      symbolsRepo.upsert(db, parsed.cfg);
      // The response says what happened, so the dashboard words it from the core.
      return Response.json({ ok: true, symbol: parsed.cfg.symbol, created: !existed, mode: parsed.cfg.paperMode === true ? "paper" : "live" });
    }
    return Response.json({ ok: false, error: "method_not_allowed" }, { status: 405 });
  }

  const enabledMatch = pathname.match(/^\/api\/symbols\/([^/]+)\/enabled$/);
  if (enabledMatch && method === "POST") {
    const symbol = decodeURIComponent(enabledMatch[1]!);
    const raw = await readJson(req);
    if (!raw || typeof raw.enabled !== "boolean") {
      return Response.json({ ok: false, error: "enabled (boolean) required" }, { status: 400 });
    }
    const current = symbolsRepo.get(db, symbol);
    if (!current) {
      return Response.json({ ok: false, error: "unknown_symbol" }, { status: 404 });
    }
    const taken = raw.enabled ? mcxUnderlyingTaken(db, { ...current, enabled: true }) : null;
    if (taken) return Response.json({ ok: false, error: taken }, { status: 400 });
    symbolsRepo.setEnabled(db, symbol, raw.enabled);
    return Response.json({ ok: true, symbol, enabled: raw.enabled });
  }

  // ── per-side switches (Batch B) ────────────────────────────────────────────
  //
  // POST /api/symbols/:symbol/sides { allowLong?: boolean, allowShort?: boolean }
  //   200 → switches written + audit row 'sides_changed:long=<0|1>,short=<0|1>'
  //   400 → no switch given / non-boolean / short on a CNC symbol
  //   404 → unknown symbol
  // An open position is NOT blocked by a switch change: the switches gate NEW entries only;
  // existing positions keep their protective orders and exit normally.
  const sidesMatch = pathname.match(/^\/api\/symbols\/([^/]+)\/sides$/);
  if (sidesMatch && method === "POST") {
    const symbol = decodeURIComponent(sidesMatch[1]!);
    const raw = await readJson(req);
    if (!raw) return Response.json({ ok: false, error: "invalid_json" }, { status: 400 });
    const sides: { allowLong?: boolean; allowShort?: boolean } = {};
    for (const key of ["allowLong", "allowShort"] as const) {
      if (raw[key] === undefined) continue;
      if (typeof raw[key] !== "boolean") {
        return Response.json({ ok: false, error: `${key} must be a boolean` }, { status: 400 });
      }
      sides[key] = raw[key] as boolean;
    }
    if (sides.allowLong === undefined && sides.allowShort === undefined) {
      return Response.json({ ok: false, error: "allowLong and/or allowShort (boolean) required" }, { status: 400 });
    }
    const cfg = symbolsRepo.get(db, symbol);
    if (!cfg) return Response.json({ ok: false, error: "unknown_symbol" }, { status: 404 });
    const allowLong = sides.allowLong ?? cfg.allowLong !== false;
    const allowShort = sides.allowShort ?? cfg.allowShort === true;
    if (allowShort && cfg.product !== "MIS") {
      return Response.json({ ok: false, error: SHORT_REQUIRES_MIS_ERROR }, { status: 400 });
    }
    db.transaction(() => {
      symbolsRepo.setSides(db, symbol, sides);
      auditRepo.append(
        db,
        "decision",
        JSON.stringify({ symbol, allowLong, allowShort }),
        "SIDES_CHANGE",
        `sides_changed:long=${allowLong ? 1 : 0},short=${allowShort ? 1 : 0}`,
      );
    })();
    return Response.json({ ok: true, symbol, allowLong, allowShort });
  }

  const symbolMatch = pathname.match(/^\/api\/symbols\/([^/]+)$/);
  if (symbolMatch && method === "DELETE") {
    const symbol = decodeURIComponent(symbolMatch[1]!);
    symbolsRepo.remove(db, symbol);
    return Response.json({ ok: true, symbol });
  }

  // ── per-symbol mode toggle (J.4: paper ↔ live, with the canChangeMode guard) ──
  //
  // POST /api/symbols/:symbol/mode { mode: 'paper' | 'live' }
  //   200 → mode flipped + audit row 'mode_changed:<from>-><to>'
  //   409 → blocked by an active position; audit row 'mode_change_rejected:<reason>'
  //   400 → invalid body / mode
  //   404 → unknown symbol
  //
  // The current routing rule (settings.global_paper_mode override) is NOT touched here —
  // this only flips the per-symbol flag. Operators flip the global toggle via PUT /api/settings.
  const modeMatch = pathname.match(/^\/api\/symbols\/([^/]+)\/mode$/);
  if (modeMatch && method === "POST") {
    const symbol = decodeURIComponent(modeMatch[1]!);
    const raw = await readJson(req);
    if (!raw || (raw.mode !== "paper" && raw.mode !== "live")) {
      return Response.json({ ok: false, error: "invalid_mode" }, { status: 400 });
    }
    const cfg = symbolsRepo.get(db, symbol);
    if (!cfg) {
      return Response.json({ ok: false, error: "unknown_symbol" }, { status: 404 });
    }
    const newMode = raw.mode as "paper" | "live";
    // The current EFFECTIVE per-symbol flag (resolveMode would also factor the global override,
    // but the audit row records the per-symbol transition the operator is making).
    const fromMode: "paper" | "live" = cfg.paperMode === true ? "paper" : "live";
    if (fromMode === newMode) {
      // No-op (same mode requested). Return success without auditing — avoids spamming the
      // log on accidental double-clicks. The dashboard's UI also short-circuits this.
      return Response.json({ ok: true, symbol, mode: newMode });
    }
    // The mode-change guard (RoutingBroker.canChangeMode, mirrored here): refuse if ANY
    // active (open or pending) position exists for the symbol — paper protective fills must
    // never re-route to live mid-position, and vice versa.
    if (positionsRepo.hasActiveBySymbol(db, symbol)) {
      auditRepo.append(
        db,
        "decision",
        JSON.stringify({ symbol, requestedMode: newMode }),
        "REJECT",
        "mode_change_rejected:open_position",
      );
      return Response.json({ ok: false, reason: "open_position" }, { status: 409 });
    }
    // R1b (R13) — nor while one of the symbol's live orders is unresolved (it may be working).
    if (ordersRepo.countUnresolved(db, "live", symbol) > 0) {
      auditRepo.append(
        db,
        "decision",
        JSON.stringify({ symbol, requestedMode: newMode }),
        "REJECT",
        "mode_change_rejected:unresolved_order",
      );
      return Response.json({ ok: false, reason: "unresolved_order" }, { status: 409 });
    }
    // K.4 — atomic: the symbols.paper_mode flip + the audit row MUST both land or neither.
    // Pre-K.4 they were two separate statements; an audit insert failure would silently
    // flip the mode without a trail. The whole route is read-only on the wire if the
    // transaction throws (we let the error bubble to the /api/* handler's 500 JSON).
    db.transaction(() => {
      symbolsRepo.setPaperMode(db, symbol, newMode === "paper");
      auditRepo.append(
        db,
        "decision",
        JSON.stringify({ symbol, from: fromMode, to: newMode }),
        "MODE_CHANGE",
        `mode_changed:${fromMode}->${newMode}`,
      );
    })();
    // resolveMode call kept for the live broker's symmetry — also gives us a sanity check
    // that the symbol is now reachable. Void so it doesn't perturb the response.
    void resolveMode(db, symbol);
    return Response.json({ ok: true, symbol, mode: newMode });
  }

  // ── Wave 2 F4 — the futures settings (risk, order policy, exit watchdog) ─────
  if (pathname === "/api/futures-settings") {
    if (method === "GET") return Response.json({ settings: futuresSettingsRepo.get(db) });
    if (method === "PUT") {
      let body: unknown;
      try {
        body = await req.json();
      } catch {
        return Response.json({ ok: false, error: "invalid_json" }, { status: 400 });
      }
      const parsed = parseFuturesSettings((body ?? {}) as Record<string, unknown>, futuresSettingsRepo.get(db), settingsRepo.get(db), config.squareOffDeadlineMarginS);
      if ("error" in parsed) return Response.json({ ok: false, error: parsed.error }, { status: 400 });
      futuresSettingsRepo.update(db, parsed.partial);
      auditRepo.append(db, "order", JSON.stringify(parsed.partial), "FUT_SETTINGS", null);
      return Response.json({ ok: true, settings: futuresSettingsRepo.get(db) });
    }
  }

  // ── Equity order-type swap — the ONE switch + equity LIMIT / SL-L settings ──
  // (docs/runbooks/order-types.md). A switch applies to positions opened after it; open positions keep
  // the policy their entry used, so no working order changes — nothing to refuse here.
  if (pathname === "/api/order-settings") {
    if (method === "GET") {
      const stored = orderSettingsRepo.get(db);
      return Response.json({ settings: stored, effective: effectiveOrderSettings(stored) });
    }
    if (method === "PUT") {
      const raw = await readJson(req);
      if (!raw || typeof raw !== "object" || Array.isArray(raw)) return Response.json({ ok: false, error: "invalid_json" }, { status: 400 });
      const before = orderSettingsRepo.get(db);
      const parsed = parseOrderSettings(raw, before);
      if ("error" in parsed) return Response.json({ ok: false, error: parsed.error }, { status: 400 });
      orderSettingsRepo.update(db, parsed.partial);
      const after = orderSettingsRepo.get(db);
      const from = equityOrderPolicyOf(before);
      const to = equityOrderPolicyOf(after);
      auditRepo.append(db, "order", JSON.stringify({ partial: parsed.partial, ...(from !== to ? { orderPolicy: { from, to } } : {}) }), "ORDER_SETTINGS", null);
      return Response.json({ ok: true, settings: after, effective: effectiveOrderSettings(after) });
    }
  }

  // ── settings (webhook secret REDACTED — I2) ───────────────────────────────
  if (pathname === "/api/settings") {
    if (method === "GET") {
      return Response.json({ settings: redactedSettings(settingsRepo.get(db)) });
    }
    if (method === "PUT") {
      const raw = await readJson(req);
      if (!raw) return Response.json({ ok: false, error: "invalid_json" }, { status: 400 });
      const parsed = parseSettingsPartial(raw);
      if ("error" in parsed) return Response.json({ ok: false, error: parsed.error }, { status: 400 });
      // R1b (audit R13) — refuse to FLIP the global lane while live exposure exists (an active
      // live position, or a live order whose existence is still unresolved). Protection routes by
      // each position's own mode regardless; this keeps the operator's picture honest. The whole
      // PUT is refused (nothing applied) so a partial save cannot hide the rejection.
      const current = settingsRepo.get(db);
      // R3b — no entry after the square-off: lastEntryTime ≤ squareOffTime, merged with the stored values.
      const lastEntry = parsed.partial.lastEntryTime ?? current.lastEntryTime;
      const squareOff = parsed.partial.squareOffTime ?? current.squareOffTime;
      // R3b review L5 / nit N3 — the shared order checks, on the MERGED (stored + requested) values:
      // last entry strictly before the square-off, square-offs on/after 09:15, and futLastEntry ≤
      // futSquareOffTime once futLastEntry is a stored setting (F4).
      // F4 — futLastEntry is a stored futures setting now.
      const merged = { ...current, ...parsed.partial, futLastEntry: futuresSettingsRepo.get(db).futLastEntry } as typeof current & { futLastEntry?: string };
      const orderError = validateEodOrder(
        { lastEntryTime: lastEntry, squareOffTime: squareOff, futLastEntry: merged.futLastEntry, futSquareOffTime: merged.futSquareOffTime },
        config.squareOffDeadlineMarginS,
      );
      if (orderError) return Response.json({ ok: false, error: orderError }, { status: 400 });
      if (parsed.partial.globalPaperMode !== undefined && parsed.partial.globalPaperMode !== current.globalPaperMode) {
        const activeLive =
          db.query<{ n: number }, []>("SELECT COUNT(*) AS n FROM positions WHERE status IN ('open','pending') AND mode = 'live'").get()?.n ?? 0;
        const unresolved = ordersRepo.countUnresolved(db, "live");
        if (activeLive > 0 || unresolved > 0) {
          auditRepo.append(
            db,
            "decision",
            JSON.stringify({ requested: parsed.partial.globalPaperMode, activeLive, unresolved }),
            "REJECT",
            "paper_flip_rejected:live_exposure",
          );
          return Response.json({ ok: false, reason: "live_exposure", activeLive, unresolved }, { status: 409 });
        }
      }
      settingsRepo.update(db, parsed.partial);
      return Response.json({ ok: true, settings: redactedSettings(settingsRepo.get(db)) });
    }
    return Response.json({ ok: false, error: "method_not_allowed" }, { status: 405 });
  }

  // Reveal-on-demand (I2): the actual webhook secret is returned ONLY when explicitly fetched
  // (gated like everything else), so it is never in the DOM on a normal page load. Used by the
  // Setup-helper "reveal/copy" action and the Settings "reveal" toggle.
  if (pathname === "/api/settings/webhook-secret" && method === "GET") {
    return Response.json({ webhookSecret: settingsRepo.get(db).webhookSecret });
  }

  // ── kill-switch ──────────────────────────────────────────────────────────
  if (pathname === "/api/kill-switch" && method === "POST") {
    const raw = await readJson(req);
    if (!raw || typeof raw.armed !== "boolean") {
      return Response.json({ ok: false, error: "armed (boolean) required" }, { status: 400 });
    }
    settingsRepo.update(db, { killSwitch: raw.armed });
    auditRepo.append(db, "order", JSON.stringify({ armed: raw.armed }), "KILL_SWITCH", null);
    return Response.json({ ok: true, killSwitch: raw.armed });
  }

  // ── status ───────────────────────────────────────────────────────────────
  if (pathname === "/api/status" && method === "GET") {
    const nowDate = now();
    const settings = settingsRepo.get(db);
    const today = istToday(nowDate);
    const day = dayStateRepo.ensureToday(db, today);
    const hhmm = istHHMM(nowDate);
    const marketOpen = hhmm >= settings.tradingStart && hhmm <= settings.tradingEnd;
    // H.3 — rolling p50/p95 over the last 100 webhook latencies. <5 samples → null
    // (a single fast/slow sample is uninformative and would spook the dashboard).
    const latencies = auditRepo.recentWebhookLatencies(db, 100);
    const { p50: latencyP50, p95: latencyP95 } = percentiles(latencies);
    const futBudgetToday = dayStateRepo.futMarginBudget(db, today);
    const session = angelSessionRepo.get(db);
    return Response.json({
      sessionValid: session !== undefined,
      // Simple-UX — a session minted TODAY (IST; the session manager's rule): yesterday's does not count.
      sessionToday: session !== undefined && !isEarlierIstDay(session.generatedAt, nowDate),
      capitalConfirmed: day.capitalConfirmed,
      // Simple-UX — the paper lane confirms itself from the saved paper capital (no morning form).
      paperCapitalConfirmed: day.capitalConfirmed || paperCapitalStanding(settings),
      killSwitch: settings.killSwitch,
      openPositions: positionsRepo.getActive(db).length,
      realizedPnl: day.realizedPnl,
      maxDailyLoss: settings.maxDailyLoss,
      totalCapital: settings.totalCapital,
      // K.2 — surface the paper cap alongside live so the dashboard's capital card can
      // show "current: paper ₹X · live ₹Y" without a second round-trip to /api/settings.
      paperTotalCapital: settings.paperTotalCapital,
      // Wave 2 R2 — derived from the live lane's pending + open positions (their capital charge):
      // what the capital gate uses. It survives the day rollover (CNC carried overnight) and
      // includes entries not filled yet. The day_state ledger stays as the per-day booking record.
      // MCX M1 — an unknown deployed capital (a row of unknown ₹ per point: Infinity, which JSON would
      // send as null) is flagged explicitly; the value is then null and the flag true.
      ...deployedField("deployedCapital", positionsRepo.deployedCapital(db, "live")),
      ...deployedField("paperDeployedCapital", positionsRepo.deployedCapital(db, "paper")),
      tradesCount: day.tradesCount,
      // Simple-UX — the paper lane's day too (the Today page shows both lanes' P&L).
      paperRealizedPnl: day.paperRealizedPnl,
      paperTradesCount: day.paperTradesCount,
      paperHalted: day.paperHalted,
      halted: day.halted,
      marketOpen,
      nowIst: hhmm,
      date: today,
      stoppedOutToday: lockoutRepo.listSymbols(db, today),
      latencyP50,
      latencyP95,
      // Wave 2 F6 — today's confirmed futures margin budget (null = not confirmed today) and the
      // margin the active FUT positions hold, per lane.
      // Simple-UX — futMarginBudget is the budget IN FORCE (today's, else the standing one); its parts:
      futMarginBudget: dayStateRepo.effectiveFutMarginBudget(db, today),
      futMarginBudgetToday: futBudgetToday,
      futMarginBudgetStanding: futuresSettingsRepo.get(db).futMarginBudgetStanding ?? null,
      futMarginUsed: futMarginUsed(db),
      // MCX M8 — the MCX segment today: the switch, M2's times with the trader's entry window, the phase.
      mcx: mcxStatus(nowDate, futuresSettingsRepo.get(db)),
    });
  }

  // ── MCX M8 — the MCX commodity table, defaults / bounds, today's and the next US-DST date's times ──
  if (pathname === "/api/mcx" && method === "GET") {
    return Response.json(mcxOverview(now(), futuresSettingsRepo.get(db)));
  }

  // ── positions ────────────────────────────────────────────────────────────
  if (pathname === "/api/positions" && method === "GET") {
    // Wave 2 F6 — the legacy OpenPosition / ClosedPosition keys plus id, lane, contract, lots,
    // margin held, LTP-based P&L and the protection state (src/server/futuresView.ts).
    return Response.json(dashboardPositions(db, { getLtp: (label) => broker.getLtp(label) }));
  }

  // ── Wave 2 F6 — the contract a NEW futures entry would trade (the symbol editor's ₹ hints) ──
  if (pathname === "/api/futures-quote" && method === "GET") {
    return futuresQuote(new URL(req.url), {
      ...(deps.futures?.resolver ? { resolver: deps.futures.resolver } : {}),
      ...(deps.futures?.margins ? { margins: deps.futures.margins } : {}),
      ...(deps.futures?.isTradingDay ? { isTradingDay: deps.futures.isTradingDay } : {}),
      getLtp: (label) => broker.getLtp(label),
      now,
    });
  }

  // ── log ──────────────────────────────────────────────────────────────────
  if (pathname === "/api/log" && method === "GET") {
    const limitParam = new URL(req.url).searchParams.get("limit");
    const parsed = limitParam ? Number(limitParam) : NaN;
    const limit = Number.isInteger(parsed) && parsed > 0 && parsed <= 500 ? parsed : 100;
    return Response.json({ entries: auditRepo.getRecent(db, limit) });
  }

  // ── metrics (H.4) ────────────────────────────────────────────────────────
  // In-memory counter snapshot. Refreshes the open-positions gauge inline so a /metrics
  // poll always reflects the latest DB state without a separate background ticker.
  if (pathname === "/api/metrics" && method === "GET") {
    const metrics = getMetrics();
    metrics.setOpenPositions(positionsRepo.getActive(db).length);
    metrics.setRealizedPnl(dayStateRepo.ensureToday(db, istToday(now())).realizedPnl);
    // v2 Batch A — extend (not duplicate) the snapshot: per-stage p50/p95/p99/max over
    // ?window= seconds (default 24 h), recorder buffer/drop stats, and clock health.
    if (!deps.tracer) return Response.json({ ...metrics.snapshot(), clock: getLastClockHealth() });
    const params = new URL(req.url).searchParams;
    const windowSec = parseWindowSec(params.get("window"));
    return Response.json({
      ...metrics.snapshot(),
      ...traceMetrics(db, deps.tracer, windowSec, parseInclude(params.get("include"))),
    });
  }

  // mark unused param so strict noUnusedParameters-style lint stays happy if enabled later.
  void broker;

  return null;
}

/** MCX M1 — `{key: value, keyUnknown: false}`, or `{key: null, keyUnknown: true}` for an unknown (non-finite) amount. */
function deployedField<K extends string>(key: K, v: number): Record<K | `${K}Unknown`, number | boolean | null> {
  const known = Number.isFinite(v);
  return { [key]: known ? v : null, [`${key}Unknown`]: !known } as Record<K | `${K}Unknown`, number | boolean | null>;
}
