// Typed store repositories — the SINGLE place snake_case↔camelCase mapping lives.
//
// Every table gets a small object of pure-ish functions taking the Database as their
// first argument (so callers share one connection and tests can use ":memory:"). No
// business logic lives here — repos only read/write/map rows. The decision gauntlet
// (src/engine/decide.ts) and the webhook (src/server/webhook.ts) consume these.
//
// Design note: repos are stateless function bags rather than classes — they hold no
// state of their own (the Database is the state), so a module-level const object keeps
// call sites terse (`symbolsRepo.get(db, sym)`) without per-request construction.

import type { Database } from "bun:sqlite";
import { currentTraceId } from "../observability/traceContext.ts";
import type {
  ExitSpec,
  SymbolConfig,
  Settings,
  OpenPosition,
  DayState,
  Product,
  PositionSide,
  ContractSnapshot,
  InstrumentExchange,
} from "../engine/types.ts";
import { isEquityOrderPolicyName, type EquityOrderPolicyName } from "../execution/orderPolicy.ts";
import { isInstrumentExchange, pointValueOf, pointValueSql, storedPointValue, storedValuePair } from "../market/segment.ts";
import { symbolExchangeOfKey } from "../market/alertExchange.ts";

// ── Row shapes (snake_case, exactly as stored) ───────────────────────────────

interface SymbolRow {
  symbol: string;
  enabled: number;
  product: string;
  qty: number;
  sl_pct: number;
  target_pct: number;
  band_lower_pct: number;
  band_upper_pct: number;
  paper_mode: number;
  paper_slippage_ticks: number;
  allow_long: number;
  allow_short: number;
  kind?: string | null;
  underlying?: string | null;
  lots?: number | null;
  exit_mode?: string | null;
  sl_points?: number | null;
  target_points?: number | null;
  band_ref?: string | null;
  roll_days_before_expiry?: number | null;
  signal_mode?: string | null;
  target_mode?: string | null;
}

interface SettingsRow {
  kill_switch: number;
  max_open_positions: number;
  max_daily_loss: number;
  total_capital: number;
  trading_start: string;
  trading_end: string;
  webhook_secret: string;
  global_paper_mode: number;
  paper_total_capital: number;
  last_entry_time: string;
  square_off_time: string;
  fut_square_off_time: string;
}

interface PositionRow {
  id: number;
  symbol: string;
  qty: number;
  entry_price: number | null;
  sl_price: number | null;
  target_price: number | null;
  sl_pct: number | null;
  target_pct: number | null;
  product: string;
  status: string;
  opened_at: string | null;
  closed_at: string | null;
  exit_reason: string | null;
  pnl: number | null;
  entry_order_id: string | null;
  sl_order_id: string | null;
  target_order_id: string | null;
  mode: string;
  strategy_id: string | null;
  side: string;
  flatten_order_id: string | null;
  trace_id?: string | null;
  inst_kind?: string | null;
  inst_underlying?: string | null;
  inst_exchange?: string | null;
  inst_token?: string | null;
  inst_tradingsymbol?: string | null;
  inst_expiry?: string | null;
  inst_lot_size?: number | null;
  inst_tick_size?: number | null;
  inst_qty_unit?: string | null;
  inst_point_value?: number | null;
  entry_qty?: number | null;
  capital_charge?: number | null;
  inbox_id?: number | null;
  risk_at_stop?: number | null;
  entry_estimate?: number | null;
  target_mode?: string | null;
  exit_signal?: string | null;
  /** v3 — getActive's LEFT JOIN: the bar time of the alert that opened the row. */
  signal_bar_time?: string | null;
  /** v3 — getActive's LEFT JOIN: the firedAt ({{timenow}}) of the alert that opened the row. */
  signal_fired_at?: string | null;
  order_policy?: string | null;
}

interface DayStateRow {
  date: string;
  realized_pnl: number;
  deployed_capital: number;
  trades_count: number;
  halted: number;
  capital_confirmed: number;
  paper_realized_pnl: number;
  paper_deployed_capital: number;
  paper_trades_count: number;
  paper_halted: number;
}

export interface AuditRow {
  id: number;
  ts: string;
  type: string;
  payload: string | null;
  decision: string | null;
  reason: string | null;
  /** v2 Batch A — trace id of the flow that wrote the row (null outside a trace / old rows). */
  trace_id?: string | null;
}

interface AngelSessionRow {
  jwt_token: string | null;
  feed_token: string | null;
  generated_at: string | null;
}

// ── symbols ──────────────────────────────────────────────────────────────────

function toSymbolConfig(row: SymbolRow): SymbolConfig {
  return {
    symbol: row.symbol,
    enabled: row.enabled === 1,
    product: row.product as Product,
    qty: row.qty,
    slPct: row.sl_pct,
    targetPct: row.target_pct,
    bandLowerPct: row.band_lower_pct,
    bandUpperPct: row.band_upper_pct,
    paperMode: row.paper_mode === 1,
    paperSlippageTicks: row.paper_slippage_ticks,
    allowLong: row.allow_long === 1,
    allowShort: row.allow_short === 1,
    ...futSymbolFields(row),
    ...v3SymbolFields(row),
    // MCX M5 — an "MCX:" config key IS an MCX symbol (src/market/alertExchange.ts): the symbols table
    // has no exchange column, so the key alone decides it and the two can never disagree. Every other
    // row gets no `exchange` key (today's meaning, read back exactly as before).
    ...(symbolExchangeOfKey(row.symbol) === "MCX" ? { exchange: "MCX" as const } : {}),
  };
}

/**
 * Trading rules v3 — the signal mode, target mode and (for an EQUITY v3 symbol) the points exit. A
 * v2 row (signal_mode NULL) gets none of these keys. An unknown stored mode is kept RAW, so the
 * engine refuses it (symbol_not_allowed / invalid_exit_config) — it is never read as v2.
 */
function v3SymbolFields(row: SymbolRow): Partial<SymbolConfig> {
  const out: Partial<SymbolConfig> = {};
  if (row.signal_mode === null || row.signal_mode === undefined) return out;
  out.signalMode = row.signal_mode as SymbolConfig["signalMode"];
  if (row.target_mode !== null && row.target_mode !== undefined) out.targetMode = row.target_mode as SymbolConfig["targetMode"];
  if (row.kind !== "FUT") {
    if (typeof row.sl_points === "number") out.slPoints = row.sl_points;
    if (typeof row.target_points === "number") out.targetPoints = row.target_points;
  }
  return out;
}

/**
 * Wave 2 F4 — the stored futures fields of a symbol, as optional SymbolConfig keys. An equity row
 * (kind NULL) gets NONE of them, so it reads back exactly as before F4.
 */
function futSymbolFields(row: SymbolRow): Partial<SymbolConfig> {
  const out: Partial<SymbolConfig> = {};
  if (row.kind !== "FUT") return out;
  out.kind = "FUT";
  if (row.underlying) out.underlying = row.underlying;
  if (typeof row.lots === "number") out.lots = row.lots;
  if (row.exit_mode === "pct" || row.exit_mode === "points") out.exitMode = row.exit_mode;
  if (typeof row.sl_points === "number") out.slPoints = row.sl_points;
  if (typeof row.target_points === "number") out.targetPoints = row.target_points;
  if (row.band_ref === "traded" || row.band_ref === "chart_contract" || row.band_ref === "spot") out.bandRef = row.band_ref;
  if (typeof row.roll_days_before_expiry === "number") out.rollDaysBeforeExpiry = row.roll_days_before_expiry;
  return out;
}

/** Map the stored side to the PositionSide union (anything but 'SHORT' reads as LONG). */
function toSide(raw: string | null | undefined): PositionSide {
  return raw === "SHORT" ? "SHORT" : "LONG";
}

export const symbolsRepo = {
  get(db: Database, symbol: string): SymbolConfig | undefined {
    const row = db
      .query<SymbolRow, [string]>("SELECT * FROM symbols WHERE symbol = ?")
      .get(symbol);
    return row ? toSymbolConfig(row) : undefined;
  },

  list(db: Database): SymbolConfig[] {
    return db
      .query<SymbolRow, []>("SELECT * FROM symbols ORDER BY symbol")
      .all()
      .map(toSymbolConfig);
  },

  listEnabled(db: Database): SymbolConfig[] {
    return db
      .query<SymbolRow, []>("SELECT * FROM symbols WHERE enabled = 1 ORDER BY symbol")
      .all()
      .map(toSymbolConfig);
  },

  upsert(db: Database, cfg: SymbolConfig): void {
    // The new paperMode + paperSlippageTicks fields are OPTIONAL on the type so legacy
    // call sites need not know about them. We default to the same fail-safe values the
    // schema uses (paper_mode=0, paper_slippage_ticks=1) when absent.
    const paperMode = cfg.paperMode === true ? 1 : 0;
    const paperSlippageTicks = cfg.paperSlippageTicks ?? 1;
    // Batch B — side switches default to the fail-safe schema values: long ON unless
    // explicitly false, short OFF unless explicitly true.
    const allowLong = cfg.allowLong === false ? 0 : 1;
    const allowShort = cfg.allowShort === true ? 1 : 0;
    // Wave 2 F4 — the futures fields: written for a FUT config, NULL for equity (an equity re-save
    // of a former FUT symbol clears them).
    const isFut = cfg.kind === "FUT";
    const f = (v: unknown) => (isFut && v !== undefined ? v : null);
    // Trading rules v3 — the signal / target mode; a v3 symbol keeps its points exit whatever its kind
    // (a v2 EQUITY re-save clears all of them, exactly as it clears the futures fields).
    const isV3 = cfg.signalMode !== undefined && cfg.signalMode !== "v2_entry_only";
    const pts = (v: number | undefined) => ((isFut || isV3) && v !== undefined ? v : null);
    db.query(
      `INSERT INTO symbols
         (symbol, enabled, product, qty, sl_pct, target_pct, band_lower_pct, band_upper_pct, paper_mode, paper_slippage_ticks, allow_long, allow_short,
          kind, underlying, lots, exit_mode, sl_points, target_points, band_ref, roll_days_before_expiry, signal_mode, target_mode)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
       ON CONFLICT(symbol) DO UPDATE SET
         signal_mode          = excluded.signal_mode,
         target_mode          = excluded.target_mode,
         kind                 = excluded.kind,
         underlying           = excluded.underlying,
         lots                 = excluded.lots,
         exit_mode            = excluded.exit_mode,
         sl_points            = excluded.sl_points,
         target_points        = excluded.target_points,
         band_ref             = excluded.band_ref,
         roll_days_before_expiry = excluded.roll_days_before_expiry,
         enabled              = excluded.enabled,
         product              = excluded.product,
         qty                  = excluded.qty,
         sl_pct               = excluded.sl_pct,
         target_pct           = excluded.target_pct,
         band_lower_pct       = excluded.band_lower_pct,
         band_upper_pct       = excluded.band_upper_pct,
         paper_mode           = excluded.paper_mode,
         paper_slippage_ticks = excluded.paper_slippage_ticks,
         allow_long           = excluded.allow_long,
         allow_short          = excluded.allow_short`,
    ).run(
      cfg.symbol,
      cfg.enabled ? 1 : 0,
      cfg.product,
      cfg.qty,
      cfg.slPct,
      cfg.targetPct,
      cfg.bandLowerPct,
      cfg.bandUpperPct,
      paperMode,
      paperSlippageTicks,
      allowLong,
      allowShort,
      isFut ? "FUT" : null,
      f(cfg.underlying) as string | null,
      f(cfg.lots) as number | null,
      f(cfg.exitMode) as string | null,
      pts(cfg.slPoints),
      pts(cfg.targetPoints),
      f(cfg.bandRef) as string | null,
      f(cfg.rollDaysBeforeExpiry) as number | null,
      isV3 ? (cfg.signalMode as string) : null,
      isV3 && cfg.targetMode !== undefined ? cfg.targetMode : null,
    );
  },

  /**
   * Batch B — set one or both per-side switches. Only the keys present are written. The
   * dashboard validates (e.g. CNC cannot enable short) BEFORE calling this.
   */
  setSides(db: Database, symbol: string, sides: { allowLong?: boolean; allowShort?: boolean }): void {
    if (sides.allowLong !== undefined) {
      db.query("UPDATE symbols SET allow_long = ? WHERE symbol = ?").run(sides.allowLong ? 1 : 0, symbol);
    }
    if (sides.allowShort !== undefined) {
      db.query("UPDATE symbols SET allow_short = ? WHERE symbol = ?").run(sides.allowShort ? 1 : 0, symbol);
    }
  },

  setEnabled(db: Database, symbol: string, enabled: boolean): void {
    db.query("UPDATE symbols SET enabled = ? WHERE symbol = ?").run(enabled ? 1 : 0, symbol);
  },

  /**
   * Flip the per-symbol paper-mode flag. Used by the dashboard's mode-toggle handler (J.4).
   * The mode-change guard (RoutingBroker.canChangeMode) runs BEFORE this write — this method
   * is the persistence step only.
   */
  setPaperMode(db: Database, symbol: string, paperMode: boolean): void {
    db.query("UPDATE symbols SET paper_mode = ? WHERE symbol = ?").run(paperMode ? 1 : 0, symbol);
  },

  /** Remove a symbol from the allow-list. Idempotent (a missing symbol is a no-op). */
  remove(db: Database, symbol: string): void {
    db.query("DELETE FROM symbols WHERE symbol = ?").run(symbol);
  },
};

// ── settings (single row, id = 1) ─────────────────────────────────────────────

function toSettings(row: SettingsRow): Settings {
  return {
    killSwitch: row.kill_switch === 1,
    maxOpenPositions: row.max_open_positions,
    maxDailyLoss: row.max_daily_loss,
    totalCapital: row.total_capital,
    tradingStart: row.trading_start,
    tradingEnd: row.trading_end,
    webhookSecret: row.webhook_secret,
    globalPaperMode: row.global_paper_mode === 1,
    paperTotalCapital: row.paper_total_capital,
    lastEntryTime: row.last_entry_time,
    squareOffTime: row.square_off_time,
    futSquareOffTime: row.fut_square_off_time,
  };
}

// Maps camelCase Settings keys → (column, value-coercer) so update() builds a
// dynamic SET clause from only the keys present in the partial.
const SETTINGS_COLUMNS: {
  [K in keyof Settings]-?: { col: string; toDb: (v: Settings[K]) => unknown };
} = {
  killSwitch: { col: "kill_switch", toDb: (v) => (v ? 1 : 0) },
  maxOpenPositions: { col: "max_open_positions", toDb: (v) => v },
  maxDailyLoss: { col: "max_daily_loss", toDb: (v) => v },
  totalCapital: { col: "total_capital", toDb: (v) => v },
  tradingStart: { col: "trading_start", toDb: (v) => v },
  tradingEnd: { col: "trading_end", toDb: (v) => v },
  webhookSecret: { col: "webhook_secret", toDb: (v) => v },
  globalPaperMode: { col: "global_paper_mode", toDb: (v) => (v ? 1 : 0) },
  paperTotalCapital: { col: "paper_total_capital", toDb: (v) => v },
  lastEntryTime: { col: "last_entry_time", toDb: (v) => v },
  squareOffTime: { col: "square_off_time", toDb: (v) => v },
  futSquareOffTime: { col: "fut_square_off_time", toDb: (v) => v },
};

export const settingsRepo = {
  get(db: Database): Settings {
    const row = db.query<SettingsRow, []>("SELECT * FROM settings WHERE id = 1").get();
    if (!row) {
      throw new Error("settingsRepo.get: settings row (id=1) missing");
    }
    return toSettings(row);
  },

  /**
   * Insert the singleton settings row with safe defaults if absent (no-op otherwise). Called
   * by the production bootstrap so a brand-new on-disk DB boots ready: killSwitch=false,
   * maxOpenPositions=5, maxDailyLoss=0, totalCapital=0, tradingStart=09:15, tradingEnd=15:15,
   * webhook_secret="". The operator then sets webhookSecret + totalCapital via the dashboard
   * before trading. (decide() refuses to trade with the empty webhook secret — fail-closed.)
   */
  ensureDefault(db: Database): boolean {
    // Simple-UX — true when the row was just created (a brand-new database: first-run defaults apply).
    return db.query("INSERT OR IGNORE INTO settings (id) VALUES (1)").run().changes > 0;
  },

  update(db: Database, partial: Partial<Settings>): void {
    const sets: string[] = [];
    const values: unknown[] = [];
    for (const key of Object.keys(partial) as (keyof Settings)[]) {
      const value = partial[key];
      if (value === undefined) continue;
      const mapping = SETTINGS_COLUMNS[key];
      sets.push(`${mapping.col} = ?`);
      // The cast is safe: `key` indexes both `partial` and SETTINGS_COLUMNS in lockstep.
      values.push((mapping.toDb as (v: unknown) => unknown)(value));
    }
    if (sets.length === 0) return; // empty partial → no-op
    db.query(`UPDATE settings SET ${sets.join(", ")} WHERE id = 1`).run(...(values as never[]));
  },
};

// ── futures settings (Wave 2 F4) ──────────────────────────────────────────────────

/**
 * Wave 2 F4 — the STORED futures settings (settings table, NULLABLE columns; NULL = not configured,
 * never 0). THE TRADER'S DECISION. Three groups:
 *   • the F2 risk settings decide() reads (futMarginBudget is NOT here: it is confirmed each morning
 *     on day_state; futCarryEnabled is never stored — only F7 may turn carry-forward on);
 *   • the futures order-policy settings (src/execution/orderPolicy.ts);
 *   • the exit-watchdog settings (src/execution/exitWatchdog.ts).
 * An absent key = the code default (policy / watchdog) or "not configured" (risk → futures off).
 */
export interface FuturesStoredSettings {
  /**
   * MCX M7 — the trader's MCX end-of-day OFFSETS in whole minutes (M2's McxEodOffsets; NULL = M2's
   * defaults 15 / 70 / 40): entries from the day's first open + entryStartAfterOpen; the last entry and
   * our square-off at Angel's MCX cut-off − the offset (right on every date across the US DST switch).
   */
  mcxEntryStartAfterOpenMin?: number;
  mcxLastEntryBeforeCutoffMin?: number;
  mcxSquareOffBeforeCutoffMin?: number;
  futLeverageCap?: number;
  maxRiskPerTrade?: number;
  riskBudgetMode?: "daily" | "off";
  futLastEntry?: string;
  futExpiryCutoff?: string;
  futCarryMarginBufferPct?: number;
  futOvernightGapPct?: number;
  futMarginMaxAgeS?: number;
  futMaxBasisPct?: number;
  futEntryLimitBufferPct?: number;
  futExitLimitBufferPct?: number;
  futStopLimitGapPct?: number;
  stopGapThroughS?: number;
  stopRepriceAttempts?: number;
  stopFlattenAttempts?: number;
  exitRepriceAfterS?: number;
  exitRepriceAttempts?: number;
  futEntryTtlS?: number;
  /** MCX M6 — the MCX order-policy buffers / SL-L gap and the MCX LIMIT-entry TTL (NULL = the code defaults). */
  mcxEntryLimitBufferPct?: number;
  mcxExitLimitBufferPct?: number;
  mcxStopLimitGapPct?: number;
  mcxEntryTtlS?: number;
  /**
   * MCX M8 — the MCX segment settings (M4's McxSettings; src/server/futuresSettings.ts validates them):
   * the master switch (absent = OFF), the trader's entry window, the basis bound and the MCX margin budget
   * (absent = every MCX entry refused).
   */
  mcxEnabled?: boolean;
  mcxEntryStart?: string;
  mcxLastEntry?: string;
  mcxMaxBasisPct?: number;
  mcxMarginBudget?: number;
  /**
   * Simple-UX (Dec 2026) — the STANDING futures margin budget (₹): today's budget falls back to it when
   * none was confirmed for the day (dayStateRepo.effectiveFutMarginBudget). Absent = none.
   */
  futMarginBudgetStanding?: number;
}

/** A partial update: a value sets it, null clears it (back to "not configured" / the default). */
export type FuturesSettingsUpdate = { [K in keyof FuturesStoredSettings]?: FuturesStoredSettings[K] | null };

export const FUTURES_SETTINGS_COLUMNS: { [K in keyof FuturesStoredSettings]-?: string } = {
  mcxEntryStartAfterOpenMin: "mcx_entry_start_after_open_min",
  mcxLastEntryBeforeCutoffMin: "mcx_last_entry_before_cutoff_min",
  mcxSquareOffBeforeCutoffMin: "mcx_square_off_before_cutoff_min",
  futLeverageCap: "fut_leverage_cap",
  maxRiskPerTrade: "fut_max_risk_per_trade",
  riskBudgetMode: "fut_risk_budget_mode",
  futLastEntry: "fut_last_entry",
  futExpiryCutoff: "fut_expiry_cutoff",
  futCarryMarginBufferPct: "fut_carry_margin_buffer_pct",
  futOvernightGapPct: "fut_overnight_gap_pct",
  futMarginMaxAgeS: "fut_margin_max_age_s",
  futMaxBasisPct: "fut_max_basis_pct",
  futEntryLimitBufferPct: "fut_entry_limit_buffer_pct",
  futExitLimitBufferPct: "fut_exit_limit_buffer_pct",
  futStopLimitGapPct: "fut_stop_limit_gap_pct",
  stopGapThroughS: "xw_stop_gap_through_s",
  stopRepriceAttempts: "xw_stop_reprice_attempts",
  stopFlattenAttempts: "xw_stop_flatten_attempts",
  exitRepriceAfterS: "xw_exit_reprice_after_s",
  exitRepriceAttempts: "xw_exit_reprice_attempts",
  futEntryTtlS: "xw_fut_entry_ttl_s",
  mcxEntryLimitBufferPct: "mcx_entry_limit_buffer_pct",
  mcxExitLimitBufferPct: "mcx_exit_limit_buffer_pct",
  mcxStopLimitGapPct: "mcx_stop_limit_gap_pct",
  mcxEntryTtlS: "xw_mcx_entry_ttl_s",
  mcxEnabled: "mcx_enabled",
  mcxEntryStart: "mcx_entry_start",
  mcxLastEntry: "mcx_last_entry",
  mcxMaxBasisPct: "mcx_max_basis_pct",
  mcxMarginBudget: "mcx_margin_budget",
  futMarginBudgetStanding: "fut_margin_budget_standing",
};

/** MCX M8 — stored settings kept as SQLite integers (0 / 1) and read back as booleans. */
const FUTURES_BOOLEAN_KEYS: ReadonlySet<string> = new Set(["mcxEnabled"]);

export const futuresSettingsRepo = {
  /** Only the CONFIGURED keys (a fresh DB → {}). */
  get(db: Database): FuturesStoredSettings {
    const row = db.query<Record<string, unknown>, []>("SELECT * FROM settings WHERE id = 1").get();
    const out: Record<string, unknown> = {};
    if (!row) return out as FuturesStoredSettings;
    for (const [key, col] of Object.entries(FUTURES_SETTINGS_COLUMNS)) {
      const v = row[col];
      if (v !== null && v !== undefined) out[key] = FUTURES_BOOLEAN_KEYS.has(key) ? v === 1 || v === true : v;
    }
    return out as FuturesStoredSettings;
  },
  /** Set (value) / clear (null) only the keys present. The caller validates (src/server/futuresSettings.ts). */
  update(db: Database, partial: FuturesSettingsUpdate): void {
    const sets: string[] = [];
    const values: (string | number | null)[] = [];
    for (const [key, v] of Object.entries(partial)) {
      if (v === undefined) continue;
      const col = FUTURES_SETTINGS_COLUMNS[key as keyof FuturesStoredSettings];
      if (!col) throw new Error(`futuresSettingsRepo.update: unknown key ${key}`);
      sets.push(`${col} = ?`);
      values.push(typeof v === "boolean" ? (v ? 1 : 0) : (v as string | number | null));
    }
    if (sets.length === 0) return;
    db.query(`UPDATE settings SET ${sets.join(", ")} WHERE id = 1`).run(...values);
  },
};

// ── Equity order-type settings (Dec 2026 swap) ──────────────────────────────────────
// The ONE switch + the equity LIMIT / SL-L buffers + the equity entry TTL. ALL NULLABLE (NULL = the
// code default — see src/server/orderSettings.ts). THE TRADER'S DECISION.

/** The stored equity order settings: only the CONFIGURED keys are present. */
export interface OrderStoredSettings {
  orderPolicy?: EquityOrderPolicyName;
  eqEntryBufferPct?: number;
  eqExitBufferPct?: number;
  eqStopLimitGapPct?: number;
  eqEntryTtlS?: number;
}

/** A partial update: a value sets it, null clears it (back to the code default). */
export type OrderSettingsUpdate = { [K in keyof OrderStoredSettings]?: OrderStoredSettings[K] | null };

export const ORDER_SETTINGS_COLUMNS: { [K in keyof OrderStoredSettings]-?: string } = {
  orderPolicy: "eq_order_policy",
  eqEntryBufferPct: "eq_entry_buffer_pct",
  eqExitBufferPct: "eq_exit_buffer_pct",
  eqStopLimitGapPct: "eq_stop_limit_gap_pct",
  eqEntryTtlS: "xw_eq_entry_ttl_s",
};

export const orderSettingsRepo = {
  /** Only the CONFIGURED keys (a fresh DB → {}). An unknown stored policy name reads as unset. */
  get(db: Database): OrderStoredSettings {
    const row = db.query<Record<string, unknown>, []>("SELECT * FROM settings WHERE id = 1").get();
    const out: Record<string, unknown> = {};
    if (!row) return out as OrderStoredSettings;
    for (const [key, col] of Object.entries(ORDER_SETTINGS_COLUMNS)) {
      const v = row[col];
      if (v === null || v === undefined) continue;
      if (key === "orderPolicy" && !isEquityOrderPolicyName(v)) continue;
      out[key] = v;
    }
    return out as OrderStoredSettings;
  },
  /** Set (value) / clear (null) only the keys present. The caller validates (src/server/orderSettings.ts). */
  update(db: Database, partial: OrderSettingsUpdate): void {
    const sets: string[] = [];
    const values: (string | number | null)[] = [];
    for (const [key, v] of Object.entries(partial)) {
      if (v === undefined) continue;
      const col = ORDER_SETTINGS_COLUMNS[key as keyof OrderStoredSettings];
      if (!col) throw new Error(`orderSettingsRepo.update: unknown key ${key}`);
      sets.push(`${col} = ?`);
      values.push(typeof v === "boolean" ? (v ? 1 : 0) : (v as string | number | null));
    }
    if (sets.length === 0) return;
    db.query(`UPDATE settings SET ${sets.join(", ")} WHERE id = 1`).run(...values);
  },
};

// ── positions ──────────────────────────────────────────────────────────────────

/** Position routing mode — every row is tagged with how it was routed. */
export type PositionMode = "paper" | "live";

/** Everything needed to persist an `open` positions row (richer than OpenPosition). */
export interface InsertOpenInput {
  symbol: string;
  qty: number;
  entryPrice: number;
  slPrice: number;
  targetPrice: number;
  product: Product;
  openedAt: Date;
  entryOrderId: string;
  slOrderId: string;
  targetOrderId: string;
  /** Optional — defaults to 'live' (matches the column DEFAULT in schema.sql). */
  mode?: PositionMode;
  /** Optional strategy attribution from the alert contract (Phase 4 / Batch J.1). */
  strategyId?: string | null;
  /** Batch B — optional; defaults to 'LONG' (matches the column DEFAULT). */
  side?: PositionSide;
}

/**
 * A `pending` row: the entry MARKET order is placed but not yet filled. Persisted on the
 * hot path BEFORE the fill so a crash/restart can reconcile it (Task 1.11) against the
 * broker order book via entryOrderId. Promoted to `open` once the fill arrives.
 *
 * slPct/targetPct are persisted so the protective levels are restart-recoverable: the
 * fill handler derives SL/target from these (× the real fill price), not from an in-memory
 * stash that is lost on restart (review item I3).
 */
export interface InsertPendingInput {
  symbol: string;
  qty: number;
  product: Product;
  /**
   * The entry's broker order id. Wave 2 R1a: null when the row is written AHEAD of the broker
   * call (write-ahead) — attachEntryOrder sets it on the ack (or when the order is found by tag).
   */
  entryOrderId: string | null;
  slPct: number;
  targetPct: number;
  /** Optional — defaults to 'live'. */
  mode?: PositionMode;
  /** Optional strategy attribution. */
  strategyId?: string | null;
  /** Batch B — LONG (entered with a BUY) or SHORT (entered with a SELL). Defaults to 'LONG'. */
  side?: PositionSide;
  /** v2 Batch A — trace id of the alert that placed the entry (null outside a trace). */
  traceId?: string | null;
  /** Wave 2 F1 — the contract the entry trades (null/absent = legacy, symbol-resolved). */
  instrument?: ContractSnapshot | null;
  /**
   * Wave 2 R2 — the capital this pending entry RESERVES against its lane's cap (equity: qty x the
   * LTP the gauntlet saw). Null/absent = unknown (counts 0 until the fill writes the real charge).
   */
  capitalCharge?: number | null;
  /** Wave 2 R2 — the alert_inbox row this entry comes from. */
  inboxId?: number | null;
  /** Wave 2 F4 — FUT: ₹ loss at the stop the gauntlet sized against (F2's daily risk budget). */
  riskAtStop?: number | null;
  /** Wave 2 F4 — FUT: the LTP the gauntlet sized the entry at (getActive's entryPrice before the fill). */
  entryEstimate?: number | null;
  /** Wave 2 F4 — the exit spec (points mode places levels from it, never from sl/target %). */
  exit?: ExitSpec | null;
  /** Equity order-type swap — the equity policy the entry used (null/absent: FUT, or an injected plain policy). */
  orderPolicy?: EquityOrderPolicyName | null;
}

/** v2 Batch A — which leg of a position an order id is, and that position's trace. */
export interface OrderTraceLink {
  positionId: number;
  traceId: string | null;
  leg: "entry" | "sl" | "target" | "flatten";
  /** Batch B — which way the position faces. */
  side: PositionSide;
}

/**
 * The fields written when a pending entry fills and becomes a live, protected position.
 * target* are nullable: if placeTarget failed but the SL succeeded, the position is opened
 * WITH its (mandatory) stop-loss and no target (review item C1) — sl* are therefore always set.
 */
export interface PromoteToOpenInput {
  /** Wave 2 R1b — the quantity actually filled (held); defaults to the row's qty. */
  qty?: number;
  entryPrice: number;
  slPrice: number;
  targetPrice: number | null;
  slOrderId: string;
  targetOrderId: string | null;
  openedAt: Date;
}

/**
 * A persisted position record with the fields the exit/OCO lifecycle needs: the id, qty,
 * entry price, the protective percentages (to derive SL/target on fill — restart-safe),
 * and BOTH protective order ids (to compute P&L and cancel the OCO sibling).
 */
export interface PositionRecord {
  id: number;
  symbol: string;
  qty: number;
  product: Product;
  status: string;
  entryPrice: number | null;
  slPct: number | null;
  targetPct: number | null;
  slOrderId: string | null;
  targetOrderId: string | null;
  mode: PositionMode;
  strategyId: string | null;
  /** Batch B — drives exit order sides, protective-level direction and the P&L sign. */
  side: PositionSide;
  /**
   * Wave 2 F1 — the contract this position traded (every follow-up order uses its key). Null
   * for a pre-F1 row or one placed without an instrument source: follow-ups then re-resolve
   * the symbol exactly as v1 did.
   */
  instrument: ContractSnapshot | null;
  /** Wave 2 R1b — the held protective prices (null until open). */
  slPrice: number | null;
  targetPrice: number | null;
  /** Wave 2 R1b — what the entry order asked for (qty is what is held; they differ on a partial fill). */
  entryQty: number;
  traceId: string | null;
  flattenOrderId: string | null;
  closedAt: string | null;
  openedAt: string | null;
  /** Trading rules v3 — a no-target row (positions.target_mode 'none'): only the stop is ever placed. */
  noTarget?: boolean;
  /**
   * Equity order-type swap — the equity policy this row's entry used; every later order of the row is
   * built with it. Null: a pre-swap row (it was market_slm) or a FUT row (always LIMIT / SL-L).
   */
  orderPolicy?: EquityOrderPolicyName | null;
}

/**
 * The stored snapshot, or null when the row has none. A partially written snapshot (some
 * identity column missing) also reads as null — and is never "repaired" with guesses.
 * MCX M1 — an MCX FUT row is a whole snapshot like any other (it used to throw here, which made
 * every positions read fail once one MCX row existed: 03 §1 item 5).
 */
function toSnapshot(row: PositionRow): ContractSnapshot | null {
  const kind = row.inst_kind;
  const complete = !!(
    isInstrumentExchange(row.inst_exchange) && row.inst_token && row.inst_tradingsymbol &&
    row.inst_underlying && row.inst_lot_size != null && row.inst_tick_size != null
  );
  // R1a review LOW — a FUTURES row MUST carry its whole contract: re-resolving its symbol would
  // trade the CURRENT contract, not the held one. Fail loudly rather than guess.
  if (kind === "FUT" && !complete) {
    throw new Error(`positionsRepo: position id=${row.id} has a partial FUT snapshot (corrupt row)`);
  }
  if (
    (kind !== "EQ" && kind !== "FUT") ||
    !row.inst_exchange ||
    !isInstrumentExchange(row.inst_exchange) ||
    !row.inst_token ||
    !row.inst_tradingsymbol ||
    !row.inst_underlying ||
    row.inst_lot_size === null ||
    row.inst_lot_size === undefined ||
    row.inst_tick_size === null ||
    row.inst_tick_size === undefined
  ) {
    return null;
  }
  const s: ContractSnapshot = {
    kind,
    underlying: row.inst_underlying,
    exchange: row.inst_exchange as InstrumentExchange,
    token: row.inst_token,
    tradingsymbol: row.inst_tradingsymbol,
    lotSize: row.inst_lot_size,
    tickSize: row.inst_tick_size,
  };
  if (row.inst_expiry) s.expiry = row.inst_expiry;
  // MCX M1 — the quantity unit / point value. Nothing for an EQ row or an NFO row with none stored (it
  // reads back exactly as before: units / 1). FAIL-SAFE: an unusable stored value, or an MCX row with
  // none, is attached as null = UNKNOWN — never thrown (every reader must still see the contract, so
  // the position stays protected) and never 1: every ₹ computation over it refuses.
  Object.assign(s, storedValuePair({ kind, exchange: row.inst_exchange, pointValue: row.inst_point_value ?? null, qtyUnit: row.inst_qty_unit ?? null }));
  return s;
}

function toPositionRecord(row: PositionRow): PositionRecord {
  return {
    id: row.id,
    symbol: row.symbol,
    qty: row.qty,
    product: row.product as Product,
    status: row.status,
    entryPrice: row.entry_price,
    slPct: row.sl_pct,
    targetPct: row.target_pct,
    slOrderId: row.sl_order_id,
    targetOrderId: row.target_order_id,
    mode: row.mode as PositionMode,
    strategyId: row.strategy_id,
    side: toSide(row.side),
    instrument: toSnapshot(row),
    slPrice: row.sl_price,
    targetPrice: row.target_price,
    entryQty: row.entry_qty ?? row.qty,
    traceId: row.trace_id ?? null,
    flattenOrderId: row.flatten_order_id,
    closedAt: row.closed_at,
    openedAt: row.opened_at,
    ...(row.target_mode === "none" ? { noTarget: true } : {}),
    orderPolicy: isEquityOrderPolicyName(row.order_policy) ? row.order_policy : null,
  };
}

export type ExitReason =
  | "stop_loss"
  | "target"
  | "eod"
  | "manual"
  | "protect_failed"
  | "unfilled"
  // Wave 2 R1a — status 'failed': the entry never reached the broker (definite rejection, or
  // proven absent after an ambiguous outcome). Not an active, open or closed position.
  | "entry_failed"
  // Wave 2 R1b — status 'orphan': a position the broker held that no row explained, flattened
  // by the orphan policy (the row exists to give its flatten order a tag).
  | "orphan"
  // Trading rules v3 — closed by an EXIT alert / by the close half of a reversal (no lockout).
  | "signal_exit"
  | "reversal";

/**
 * Wave 2 R2 review F2(c) — the engine-facing F2 fields of an active row: its contract kind,
 * underlying and lot size (from the F1 snapshot) and the capital it holds (`capital_charge`: margin
 * for FUT, notional for EQ). Without capitalCharge every open FUT reads `margin_unavailable`.
 */
function f2Fields(row: PositionRow): Partial<OpenPosition> {
  const out: Partial<OpenPosition> = {};
  if (row.inst_kind === "FUT" || row.inst_kind === "EQ") out.kind = row.inst_kind;
  // MCX M5 (M4's carry-over) — the snapshot's exchange: the margin budget a FUT row charges (MCX vs
  // NFO) and the v3 close's position match (an MCX position is never closed by a non-MCX symbol).
  // Absent on a legacy row with no snapshot (unknown: both budgets, as before).
  if (isInstrumentExchange(row.inst_exchange)) out.exchange = row.inst_exchange;
  if (row.inst_underlying) out.underlying = row.inst_underlying;
  if (typeof row.inst_lot_size === "number") out.lotSize = row.inst_lot_size;
  // Only a STORED charge (every R2 entry writes one; the migration backfills open rows).
  if (typeof row.capital_charge === "number" && Number.isFinite(row.capital_charge)) out.capitalCharge = row.capital_charge;
  // F4 — the stored ₹ risk at the stop (F2's daily risk budget sees open FUT risk).
  if (typeof row.risk_at_stop === "number" && Number.isFinite(row.risk_at_stop)) out.riskAtStop = row.risk_at_stop;
  // MCX M1 — the snapshot's ₹ per point per unit (the notional cap and open risk take it): only when
  // stored, or null when UNKNOWN (an MCX row without its pair: the futures gates fail closed).
  const pv = storedPointValue({ kind: row.inst_kind ?? null, exchange: row.inst_exchange ?? null, pointValue: row.inst_point_value ?? null, qtyUnit: row.inst_qty_unit ?? null });
  if (pv === null) out.pointValue = null;
  else if (row.inst_point_value !== null && row.inst_point_value !== undefined) out.pointValue = pv;
  // MCX M6 (the M4 carry-over) — the snapshot's exchange, so the engine's per-segment margin budgets
  // apply (MCX → mcxMarginBudget). Absent on a row without a stored contract (counts against both).
  if (isInstrumentExchange(row.inst_exchange)) out.exchange = row.inst_exchange;
  return out;
}

/** A finite number, else null. */
function finiteOrNull(v: number | null | undefined): number | null {
  return typeof v === "number" && Number.isFinite(v) ? v : null;
}

function toOpenPosition(row: PositionRow): OpenPosition {
  // An `open` row must have these set (insertOpen always writes them). A null here means
  // a corrupt/partial row — fail LOUDLY rather than masking it with 0/epoch, since
  // entryPrice feeds capital math and openedAt feeds EOD logic downstream.
  if (row.entry_price === null) {
    throw new Error(`positionsRepo: open position id=${row.id} has null entry_price (corrupt row)`);
  }
  if (row.sl_price === null) {
    throw new Error(`positionsRepo: open position id=${row.id} has null sl_price (corrupt row)`);
  }
  // v3 — a no-target row (target_mode 'none') legitimately has none; any other NULL is corrupt.
  if (row.target_price === null && row.target_mode !== "none") {
    throw new Error(`positionsRepo: open position id=${row.id} has null target_price (corrupt row)`);
  }
  if (row.opened_at === null) {
    throw new Error(`positionsRepo: open position id=${row.id} has null opened_at (corrupt row)`);
  }
  return {
    symbol: row.symbol,
    qty: row.qty,
    entryPrice: row.entry_price,
    slPrice: row.sl_price,
    targetPrice: row.target_price ?? 0,
    product: row.product as Product,
    openedAt: new Date(row.opened_at),
    side: toSide(row.side),
    ...f2Fields(row),
  };
}

/** Trading rules v3 — what an EXIT / a reversal checks on an active row (id, strategy, bar time). */
function v3Fields(row: PositionRow): Partial<OpenPosition> {
  return { id: row.id, strategyId: row.strategy_id, signalBarTime: row.signal_bar_time ?? null, signalFiredAt: row.signal_fired_at ?? null };
}

/**
 * Wave 2 R2 review F1/F2 — the capital charge after an entry fill (bound parameters: the new held
 * qty, then the fill average). Column references read the row BEFORE the update.
 *   EQ : MAX(reservation, max(REQUESTED qty, held qty) x fill avg). A partial fill must not release the unfilled
 *        remainder — it can still fill — so the requested size (entry_qty, else qty) stays charged.
 *   FUT: the reserved MARGIN (lots x marginPerLot x (1 + buffer)) is kept as is — never rewritten to
 *        the notional (it is not proportional to the fill price), and never scaled down on a partial.
 * The charge is released only when the row leaves pending/open (close / failed): fail-safe. A partial
 * EXIT does not release capital either.
 */
const FILL_CHARGE_SQL = `CASE WHEN inst_kind = 'FUT' AND capital_charge IS NOT NULL THEN capital_charge
       ELSE MAX(COALESCE(capital_charge, 0), MAX(COALESCE(entry_qty, qty), COALESCE(?, qty)) * ? * ${pointValueSql()}) END`;

export const positionsRepo = {
  /** Insert one `open` row; returns the autoincrement id. */
  insertOpen(db: Database, p: InsertOpenInput): number {
    const mode = p.mode ?? "live";
    const strategyId = p.strategyId ?? null;
    const side = p.side ?? "LONG";
    db.query(
      `INSERT INTO positions
         (symbol, qty, product, entry_price, sl_price, target_price, entry_order_id, sl_order_id, target_order_id, status, opened_at, mode, strategy_id, side)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, 'open', ?, ?, ?, ?)`,
    ).run(
      p.symbol,
      p.qty,
      p.product,
      p.entryPrice,
      p.slPrice,
      p.targetPrice,
      p.entryOrderId,
      p.slOrderId,
      p.targetOrderId,
      p.openedAt.toISOString(),
      mode,
      strategyId,
      side,
    );
    const row = db.query<{ id: number }, []>("SELECT last_insert_rowid() AS id").get();
    return row!.id;
  },

  /**
   * Insert a `pending` row (entry placed, awaiting fill). Carries entryOrderId so a restart
   * can reconcile against the broker; protective prices/order ids are filled in by
   * promoteToOpen once the entry fills. Returns the autoincrement id.
   */
  insertPending(db: Database, p: InsertPendingInput): number {
    const mode = p.mode ?? "live";
    const strategyId = p.strategyId ?? null;
    const side = p.side ?? "LONG";
    const traceId = p.traceId ?? null;
    const i = p.instrument ?? null;
    // MCX M1 — FAIL-SAFE at the write: a contract whose ₹ per point is unknown (an MCX snapshot without a
    // positive pointValue AND a qtyUnit, or one marked unusable) is never reserved: no order goes out.
    if (i && pointValueOf(i) === null) {
      throw new Error(`positionsRepo.insertPending: ${p.symbol} (${i.exchange}:${i.token}) has no usable point value / quantity unit; refused`);
    }
    db.query(
      `INSERT INTO positions (symbol, qty, product, entry_order_id, sl_pct, target_pct, status, mode, strategy_id, side, trace_id,
                              inst_kind, inst_underlying, inst_exchange, inst_token, inst_tradingsymbol, inst_expiry, inst_lot_size, inst_tick_size, entry_qty,
                              capital_charge, inbox_id, risk_at_stop, entry_estimate, exit_mode, sl_points, target_points, order_policy,
                              inst_qty_unit, inst_point_value, target_mode)
       VALUES (?, ?, ?, ?, ?, ?, 'pending', ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
    ).run(
      p.symbol,
      p.qty,
      p.product,
      p.entryOrderId,
      p.slPct,
      p.targetPct,
      mode,
      strategyId,
      side,
      traceId,
      i?.kind ?? null,
      i?.underlying ?? null,
      i?.exchange ?? null,
      i?.token ?? null,
      i?.tradingsymbol ?? null,
      i?.expiry ?? null,
      i?.lotSize ?? null,
      i?.tickSize ?? null,
      p.qty,
      p.capitalCharge !== undefined && p.capitalCharge !== null && Number.isFinite(p.capitalCharge) ? p.capitalCharge : null,
      p.inboxId ?? null,
      finiteOrNull(p.riskAtStop),
      finiteOrNull(p.entryEstimate),
      p.exit ? p.exit.mode : null,
      p.exit && p.exit.mode === "points" ? p.exit.sl : null,
      p.exit && p.exit.mode === "points" && p.exit.noTarget !== true ? p.exit.target : null,
      isEquityOrderPolicyName(p.orderPolicy) ? p.orderPolicy : null,
      // MCX M1 — FUT only, and only when the snapshot has them (NULL = 'units' / 1).
      i?.kind === "FUT" ? (i.qtyUnit ?? null) : null,
      i?.kind === "FUT" ? (i.pointValue ?? null) : null,
      // v3 — a no-target row.
      p.exit?.noTarget === true ? "none" : null,
    );
    const row = db.query<{ id: number }, []>("SELECT last_insert_rowid() AS id").get();
    return row!.id;
  },

  /**
   * Promote a `pending` row to `open`: write the real fill-derived entry/SL/target prices
   * and the protective order ids, and flip status to `open`. Only touches a row still in
   * `pending` (a guard against double-promotion on a duplicate fill event).
   */
  promoteToOpen(db: Database, id: number, p: PromoteToOpenInput): void {
    db.query(
      `UPDATE positions
         SET entry_qty = COALESCE(entry_qty, qty), qty = COALESCE(?, qty),
             entry_price = ?, sl_price = ?, target_price = ?,
             sl_order_id = ?, target_order_id = ?, opened_at = ?, status = 'open',
             capital_charge = ${FILL_CHARGE_SQL}
       WHERE id = ? AND status = 'pending'`,
    ).run(
      p.qty ?? null,
      p.entryPrice,
      p.slPrice,
      p.targetPrice,
      p.slOrderId,
      p.targetOrderId,
      p.openedAt.toISOString(),
      // R2 review F1/F2 — see FILL_CHARGE_SQL (the REQUESTED size stays reserved until close).
      p.qty ?? null,
      p.entryPrice,
      id,
    );
  },

  /**
   * v2 Batch A — map an order id (entry / SL / target, any status) to its position's trace id
   * and leg, so an asynchronous order update can resume the alert's trace. Index-backed by
   * the three order-id unique indexes.
   */
  traceLinkForOrderId(db: Database, orderId: string): OrderTraceLink | undefined {
    type Row = {
      id: number;
      trace_id: string | null;
      entry_order_id: string | null;
      sl_order_id: string | null;
      target_order_id: string | null;
      side: string;
    };
    const cols = "id, trace_id, entry_order_id, sl_order_id, target_order_id, side";
    // Index-backed (the three order-id unique indexes). flatten_order_id is a separate fallback
    // query on its own partial index (idx_positions_flatten_order_id, R1a) — it is rare, and
    // keeping it out of the OR keeps the hot lookup on the unique indexes.
    const row =
      db
        .query<Row, [string, string, string]>(
          `SELECT ${cols} FROM positions
            WHERE entry_order_id = ? OR sl_order_id = ? OR target_order_id = ?
            ORDER BY id DESC LIMIT 1`,
        )
        .get(orderId, orderId, orderId) ??
      db
        .query<Row, [string]>(`SELECT ${cols} FROM positions WHERE flatten_order_id = ? ORDER BY id DESC LIMIT 1`)
        .get(orderId);
    if (!row) return undefined;
    const leg =
      row.entry_order_id === orderId
        ? "entry"
        : row.sl_order_id === orderId
          ? "sl"
          : row.target_order_id === orderId
            ? "target"
            : "flatten";
    return { positionId: row.id, traceId: row.trace_id, leg, side: row.side === "SHORT" ? "SHORT" : "LONG" };
  },

  /**
   * Wave 2 R1a — the entry order was acknowledged (or found by its ordertag): record its broker id
   * on the write-ahead row and the lane the id belongs to. Only touches a still-`pending` row
   * that has no entry id yet, so it can never re-point an existing position.
   */
  attachEntryOrder(db: Database, id: number, entryOrderId: string, mode: PositionMode): boolean {
    const { changes } = db
      .query(
        `UPDATE positions SET entry_order_id = ?, mode = ?
          WHERE id = ? AND status = 'pending' AND entry_order_id IS NULL`,
      )
      .run(entryOrderId, mode, id);
    return changes === 1;
  },

  /**
   * Wave 2 R1a — the entry is definitely NOT at the broker (rejected, or proven absent after an
   * ambiguous outcome): status 'failed', exit_reason 'entry_failed'. Invisible to every active /
   * open / closed view (as if no row had been written, the pre-R1a behaviour). Only touches a
   * still-`pending` row without an entry id.
   */
  markEntryFailed(db: Database, id: number, at: Date): boolean {
    const { changes } = db
      .query(
        `UPDATE positions SET status = 'failed', exit_reason = 'entry_failed', closed_at = ?
          WHERE id = ? AND status = 'pending' AND entry_order_id IS NULL`,
      )
      .run(at.toISOString(), id);
    return changes === 1;
  },

  /**
   * Wave 2 R1b — a later partial fill grew an OPEN position: the new held quantity and the
   * broker's cumulative average price. Only an open row, only upwards.
   */
  growFill(db: Database, id: number, qty: number, entryPrice: number): boolean {
    const { changes } = db
      .query(`UPDATE positions SET qty = ?, entry_price = ?, capital_charge = ${FILL_CHARGE_SQL} WHERE id = ? AND status = 'open' AND qty < ?`)
      .run(qty, entryPrice, qty, entryPrice, id, qty);
    return changes === 1;
  },

  /** Wave 2 R1b — point an OPEN row at its (re-armed) legs. */
  setLegs(
    db: Database,
    id: number,
    legs: { slOrderId?: string; slPrice?: number; targetOrderId?: string; targetPrice?: number },
  ): void {
    db.query(
      `UPDATE positions SET sl_order_id = COALESCE(?, sl_order_id), sl_price = COALESCE(?, sl_price),
              target_order_id = COALESCE(?, target_order_id), target_price = COALESCE(?, target_price)
        WHERE id = ? AND status = 'open'`,
    ).run(legs.slOrderId ?? null, legs.slPrice ?? null, legs.targetOrderId ?? null, legs.targetPrice ?? null, id);
  },

  /** R1 review 2 — a leg was cancelled and not replaced: its pointer must not linger. */
  clearLeg(db: Database, id: number, leg: "stop" | "target"): void {
    db.query(
      leg === "stop"
        ? "UPDATE positions SET sl_order_id = NULL WHERE id = ? AND status = 'open'"
        : "UPDATE positions SET target_order_id = NULL WHERE id = ? AND status = 'open'",
    ).run(id);
  },

  /** R1 review 2 (C1) — the supervisor's flat sighting (null clears it). */
  setFlatSeen(db: Database, id: number, at: Date | null): void {
    db.query("UPDATE positions SET flat_seen_at = ? WHERE id = ?").run(at ? at.toISOString() : null, id);
  },

  /** R1 re-verify N1(b) — since when a held position has had NO working stop (null clears). */
  setNakedSince(db: Database, id: number, at: Date | null): void {
    db.query("UPDATE positions SET naked_since = ? WHERE id = ?").run(at ? at.toISOString() : null, id);
  },

  /** R3b — the row's end-of-day square-off state (see schema.sql) and its round count. */
  getEod(db: Database, id: number): { state: string | null; attempts: number } {
    const r = db.query<{ s: string | null; a: number | null }, [number]>("SELECT eod_state AS s, eod_attempts AS a FROM positions WHERE id = ?").get(id);
    return { state: r?.s ?? null, attempts: r?.a ?? 0 };
  },

  /** R3b nit N1 — a closed row is no longer being squared off. */
  markEodDoneIfSquaring(db: Database, id: number): void {
    db.query("UPDATE positions SET eod_state = 'done' WHERE id = ? AND eod_state = 'squaring'").run(id);
  },

  setEodState(db: Database, id: number, state: string | null, bumpAttempts = false): void {
    db.query(`UPDATE positions SET eod_state = ?${bumpAttempts ? ", eod_attempts = eod_attempts + 1" : ""} WHERE id = ?`).run(state, id);
  },

  /**
   * The square-off write-ahead (one statement): eod_state 'squaring' (+ an EOD round's attempt) and
   * the PURPOSE of this close — v3 'signal_exit' / 'reversal', or NULL for the EOD square-off.
   */
  setSquaring(db: Database, id: number, p: { bumpAttempts: boolean; exitSignal: "signal_exit" | "reversal" | null }): void {
    db.query(`UPDATE positions SET eod_state = 'squaring', exit_signal = ?${p.bumpAttempts ? ", eod_attempts = eod_attempts + 1" : ""} WHERE id = ?`).run(p.exitSignal, id);
  },

  /** v3 — the purpose of the current square-off-style close (null = EOD). */
  getExitSignal(db: Database, id: number): "signal_exit" | "reversal" | null {
    const v = db.query<{ s: string | null }, [number]>("SELECT exit_signal AS s FROM positions WHERE id = ?").get(id)?.s ?? null;
    return v === "signal_exit" || v === "reversal" ? v : null;
  },

  /** v3 — a signal close that ended without a close: the row is no longer being squared off. */
  endSignalClose(db: Database, id: number): void {
    db.query("UPDATE positions SET eod_state = NULL, exit_signal = NULL WHERE id = ? AND eod_state = 'squaring' AND exit_signal IS NOT NULL").run(id);
  },

  getNakedSince(db: Database, id: number): string | null {
    return db.query<{ f: string | null }, [number]>("SELECT naked_since AS f FROM positions WHERE id = ?").get(id)?.f ?? null;
  },

  setLegMissing(db: Database, id: number, at: Date | null): void {
    db.query("UPDATE positions SET leg_missing_at = ? WHERE id = ?").run(at ? at.toISOString() : null, id);
  },

  getLegMissing(db: Database, id: number): string | null {
    return db.query<{ f: string | null }, [number]>("SELECT leg_missing_at AS f FROM positions WHERE id = ?").get(id)?.f ?? null;
  },

  getFlatSeen(db: Database, id: number): string | null {
    return db.query<{ f: string | null }, [number]>("SELECT flat_seen_at AS f FROM positions WHERE id = ?").get(id)?.f ?? null;
  },

  /** Wave 2 R1b — close an OPEN row for an exit we did not see as a leg fill. */
  closeOpen(db: Database, id: number, reason: ExitReason, pnl: number | null, closedAt: Date, flattenOrderId: string | null): void {
    db.query(
      `UPDATE positions SET status = 'closed', exit_reason = ?, pnl = ?, closed_at = ?,
              flatten_order_id = COALESCE(?, flatten_order_id)
        WHERE id = ? AND status = 'open'`,
    ).run(reason, pnl, closedAt.toISOString(), flattenOrderId, id);
  },

  /**
   * R1 final (G1b) — undo a supervisor 'manual' close of a row the broker turned out to still hold:
   * back to 'open' with the close fields and the supervisor's clocks cleared. Only a 'closed'
   * 'manual' row; returns whether it changed.
   */
  reopen(db: Database, id: number): boolean {
    const r = db
      .query(
        `UPDATE positions SET status = 'open', exit_reason = NULL, pnl = NULL, closed_at = NULL,
                flat_seen_at = NULL, leg_missing_at = NULL, naked_since = NULL
          WHERE id = ? AND status = 'closed' AND exit_reason = 'manual'`,
      )
      .run(id);
    return r.changes > 0;
  },

  /** Wave 2 R1b — a row for an orphan position being flattened (gives its order a tag). */
  insertOrphan(
    db: Database,
    o: { symbol: string; side: PositionSide; qty: number; product: Product; mode: PositionMode; at: Date },
  ): number {
    db.query(
      `INSERT INTO positions (symbol, qty, product, status, exit_reason, mode, side, opened_at, closed_at, entry_qty)
       VALUES (?, ?, ?, 'orphan', 'orphan', ?, ?, ?, ?, ?)`,
    ).run(o.symbol, o.qty, o.product, o.mode, o.side, o.at.toISOString(), o.at.toISOString(), o.qty);
    return db.query<{ id: number }, []>("SELECT last_insert_rowid() AS id").get()!.id;
  },

  setFlattenOrder(db: Database, id: number, flattenOrderId: string): void {
    db.query("UPDATE positions SET flatten_order_id = ? WHERE id = ?").run(flattenOrderId, id);
  },

  /** Find a position by id (any status). */
  getById(db: Database, id: number): PositionRecord | undefined {
    const row = db.query<PositionRow, [number]>("SELECT * FROM positions WHERE id = ?").get(id);
    return row ? toPositionRecord(row) : undefined;
  },

  /** Find a position by its entry order id (any status). Used by the entry-fill handler. */
  getByEntryOrderId(db: Database, entryOrderId: string): PositionRecord | undefined {
    const row = db
      .query<PositionRow, [string]>("SELECT * FROM positions WHERE entry_order_id = ?")
      .get(entryOrderId);
    return row ? toPositionRecord(row) : undefined;
  },

  /**
   * Restart-durable variety lookup (Task H.1). Returns "STOPLOSS" iff `orderId` matches a
   * stored `sl_order_id` (any status) — entry/target order ids and unknown ids both fall
   * back to "NORMAL", which is the SmartAPI variety they were placed under. Used by
   * AngelBroker.cancelOrder so a process restart between place + cancel does not break
   * the variety contract (research §2: cancel must match the live order's variety).
   */
  findVarietyForOrderId(db: Database, orderId: string): "STOPLOSS" | "NORMAL" {
    const slMatch = db
      .query<{ id: number }, [string]>(
        "SELECT id FROM positions WHERE sl_order_id = ? LIMIT 1",
      )
      .get(orderId);
    if (slMatch) return "STOPLOSS";
    return "NORMAL";
  },

  /**
   * Find the OPEN position whose SL or target order id matches `orderId`. Used by the
   * protective-fill handler to map an SL/target fill back to its position (for P&L + OCO).
   * Only `open` rows match, so a fill arriving after the position already closed is a no-op.
   */
  getOpenByProtectiveOrderId(db: Database, orderId: string): PositionRecord | undefined {
    const row = db
      .query<PositionRow, [string, string]>(
        "SELECT * FROM positions WHERE status = 'open' AND (sl_order_id = ? OR target_order_id = ?) LIMIT 1",
      )
      .get(orderId, orderId);
    return row ? toPositionRecord(row) : undefined;
  },

  getOpen(db: Database): OpenPosition[] {
    return db
      .query<PositionRow, []>("SELECT * FROM positions WHERE status = 'open' ORDER BY id")
      .all()
      .map(toOpenPosition);
  },

  /**
   * Active positions for the decision gauntlet's "one-per-symbol" + "max-open" gates:
   * BOTH `open` AND `pending` rows. A pending entry (placed, not yet filled) MUST still
   * occupy its symbol and count toward the cap — otherwise a second alert for the same
   * symbol arriving before the fill would place a duplicate entry.
   *
   * decide() only reads `.symbol` and the array length from these, so a pending row's not-
   * yet-known protective levels are mapped to safe placeholders (0); this view is for the
   * guard only and is never persisted back.
   */
  getActive(db: Database): OpenPosition[] {
    // v3 — the opening alert's bar time comes along (an EXIT never closes a row from a LATER bar), and
    // its firedAt (the same-bar EXIT tie-break).
    return db
      .query<PositionRow, []>(
        `SELECT p.*, i.bar_time AS signal_bar_time, i.fired_at AS signal_fired_at FROM positions p LEFT JOIN alert_inbox i ON i.id = p.inbox_id
          WHERE p.status IN ('open', 'pending') ORDER BY p.id`,
      )
      .all()
      .map((row) => {
        if (row.status === "open") return { ...toOpenPosition(row), ...v3Fields(row) };
        // pending: identity + qty/product are known; protective levels are not yet.
        return {
          symbol: row.symbol,
          qty: row.qty,
          // F4 — a pending FUT row reports the gauntlet's entry estimate (its notional / risk must count).
          entryPrice: row.entry_price ?? row.entry_estimate ?? 0,
          slPrice: 0,
          targetPrice: 0,
          product: row.product as Product,
          openedAt: row.opened_at ? new Date(row.opened_at) : new Date(0),
          side: toSide(row.side),
          ...f2Fields(row),
          ...v3Fields(row),
          pending: true,
        };
      });
  },

  /**
   * Wave 2 R2 — the capital the `mode` lane has deployed or reserved right now: the sum of the
   * capital charge over its pending + open rows (legacy open rows without a charge: qty x entry).
   * Derived from the positions themselves, so it does not reset with the day (a CNC position held
   * overnight still counts) and it includes entries that have not filled yet.
   */
  /** Wave 2 F4 — a position's stored exit spec (null for a pre-F4 / equity % row: use sl_pct / target_pct). */
  exitSpecOf(db: Database, id: number): ExitSpec | null {
    const r = db
      .query<{ m: string | null; sl: number | null; tg: number | null; slp: number | null; tgp: number | null; tm: string | null }, [number]>(
        "SELECT exit_mode AS m, sl_points AS sl, target_points AS tg, sl_pct AS slp, target_pct AS tgp, target_mode AS tm FROM positions WHERE id = ?",
      )
      .get(id);
    if (!r || r.m === null) return null;
    // v3 — a no-target row: its stop only.
    if (r.tm === "none") {
      if (r.m === "points") return r.sl !== null ? { mode: "points", sl: r.sl, target: 0, noTarget: true } : null;
      return r.slp !== null ? { mode: "pct", sl: r.slp, target: 0, noTarget: true } : null;
    }
    if (r.m === "points") return r.sl !== null && r.tg !== null ? { mode: "points", sl: r.sl, target: r.tg } : null;
    return r.slp !== null && r.tgp !== null ? { mode: "pct", sl: r.slp, target: r.tgp } : null;
  },

  deployedCapital(db: Database, mode: PositionMode): number {
    // MCX M1 — a row with no stored charge falls back to its notional: qty × entry × point value (1 for
    // every EQ / NFO row, unchanged). FAIL-SAFE: a priced row of UNKNOWN point value (MCX without its
    // pair) has an unknown notional → the lane's deployed capital is unknown → Infinity, so every entry
    // in the lane fails its capital check (insufficient_capital) until a human fixes the row (P1
    // mcx_point_value_missing).
    const pv = pointValueSql();
    const row = db
      .query<{ c: number | null; unknown: number | null }, [string]>(
        `SELECT SUM(COALESCE(capital_charge, qty * entry_price * ${pv}, 0)) AS c,
                SUM(CASE WHEN capital_charge IS NULL AND entry_price IS NOT NULL AND ${pv} IS NULL THEN 1 ELSE 0 END) AS unknown
           FROM positions WHERE status IN ('open', 'pending') AND mode = ?`,
      )
      .get(mode);
    if ((row?.unknown ?? 0) > 0) return Number.POSITIVE_INFINITY;
    return row?.c ?? 0;
  },

  /** Wave 2 R2 — the position an inbox row opened (newest), if any. */
  getByInboxId(db: Database, inboxId: number): PositionRecord | undefined {
    const row = db
      .query<PositionRow, [number]>("SELECT * FROM positions WHERE inbox_id = ? ORDER BY id DESC LIMIT 1")
      .get(inboxId);
    return row ? toPositionRecord(row) : undefined;
  },

  getOpenBySymbol(db: Database, symbol: string): OpenPosition | undefined {
    const row = db
      .query<PositionRow, [string]>(
        "SELECT * FROM positions WHERE status = 'open' AND symbol = ? ORDER BY id LIMIT 1",
      )
      .get(symbol);
    return row ? toOpenPosition(row) : undefined;
  },

  /**
   * RoutingBroker.canChangeMode predicate (Task I.3): is `symbol` currently sitting on
   * any open/pending position row? The mode-change guard refuses to flip the mode while
   * a position is live (an in-flight or filled paper position must NOT suddenly route
   * its protective fills through the live broker — and vice versa).
   */
  hasActiveBySymbol(db: Database, symbol: string): boolean {
    const row = db
      .query<{ id: number }, [string]>(
        "SELECT id FROM positions WHERE status IN ('open', 'pending') AND symbol = ? LIMIT 1",
      )
      .get(symbol);
    return row !== null;
  },

  /** MCX M1 — `pnl` null = UNKNOWN (an MCX row without its point value): the close is booked, the P&L is not. */
  close(db: Database, id: number, exitReason: ExitReason, pnl: number | null, closedAt: Date): void {
    db.query(
      `UPDATE positions
         SET status = 'closed', exit_reason = ?, pnl = ?, closed_at = ?
       WHERE id = ?`,
    ).run(exitReason, pnl, closedAt.toISOString(), id);
  },

  /**
   * Close a still-`pending` position that was flattened because its mandatory stop-loss
   * could not be placed (review item C1: never sit naked-and-unprotected). Records the
   * known entry price + `protect_failed` reason; pnl is left null (the flatten fill price is
   * not known synchronously — slippage is reconciled later). `flattenOrderId` is the flatten
   * order's id (null if the flatten itself failed) — the reconciler settles by it. Only touches
   * a row still `pending` so a racing real fill cannot be clobbered.
   */
  closeUnprotected(
    db: Database,
    id: number,
    entryPrice: number,
    closedAt: Date,
    flattenOrderId: string | null = null,
    /** Wave 2 R1b — the quantity that actually filled and was flattened (default: the row's qty). */
    qty: number | null = null,
  ): void {
    db.query(
      `UPDATE positions
         SET status = 'closed', exit_reason = 'protect_failed', entry_price = ?,
             entry_qty = COALESCE(entry_qty, qty), qty = COALESCE(?, qty),
             opened_at = COALESCE(opened_at, ?), closed_at = ?, flatten_order_id = ?
       WHERE id = ? AND status = 'pending'`,
    ).run(entryPrice, qty, closedAt.toISOString(), closedAt.toISOString(), flattenOrderId, id);
  },

  /**
   * The N most-recently-closed positions, newest first — for the dashboard's Positions
   * panel. Read-only view (id + the closed-out fields), distinct from the lifecycle-focused
   * PositionRecord/OpenPosition shapes.
   */
  getRecentClosed(db: Database, limit: number): ClosedPosition[] {
    return db
      .query<PositionRow, [number]>(
        "SELECT * FROM positions WHERE status = 'closed' ORDER BY id DESC LIMIT ?",
      )
      .all(limit)
      .map(toClosedPosition);
  },

  /**
   * Reports aggregation (J.3). Groups CLOSED positions by (symbol, strategy_id, mode, side) over
   * the given closed_at date range and computes the per-group P&L stats consumed by the
   * Strategy report (JSON + CSV).
   *
   * Filters:
   *   • from / to — YYYY-MM-DD, inclusive on the closed_at timestamp.
   *   • mode      — restricts to one lane (paper or live); omitted = both.
   *   • symbol    — restricts to one symbol.
   *   • strategyId — restricts to one bucket (use the literal "default" to filter the
   *                  null-strategy bucket; otherwise the exact strategy_id string).
   *   • side      — Batch B: restricts to LONG or SHORT; omitted = both (one row per side).
   *
   * Drawdown is computed in JS over the chronologically-ordered pnl sequence per group
   * (max peak-to-trough decline of the cumulative-P&L curve). Open positions are excluded
   * (no realised P&L yet) — the system report carries the open-positions snapshot separately.
   */
  summarizeStrategy(db: Database, opts: StrategySummaryOpts): StrategySummaryRow[] {
    const tsFrom = `${opts.from}T00:00:00.000Z`;
    const tsTo = `${opts.to}T23:59:59.999Z`;

    // Build the WHERE clause incrementally so we can pass parameters in order. SQLite's
    // bound-parameter API takes positional args; we accumulate (clause, value) pairs.
    const wheres: string[] = [
      "status = 'closed'",
      "closed_at IS NOT NULL",
      "closed_at BETWEEN ? AND ?",
    ];
    const params: (string | number | null)[] = [tsFrom, tsTo];
    if (opts.mode) {
      wheres.push("mode = ?");
      params.push(opts.mode);
    }
    if (opts.symbol) {
      wheres.push("symbol = ?");
      params.push(opts.symbol);
    }
    if (opts.side) {
      wheres.push("side = ?");
      params.push(opts.side);
    }
    // MCX M8 — the market a row traded on (reportExchangeSql: NSE shares, NFO index futures, MCX).
    if (opts.exchange) {
      wheres.push(`${reportExchangeSql()} = ?`);
      params.push(opts.exchange);
    }
    if (opts.strategyId) {
      // "default" → null bucket; otherwise exact match.
      if (opts.strategyId === "default") {
        wheres.push("strategy_id IS NULL");
      } else {
        wheres.push("strategy_id = ?");
        params.push(opts.strategyId);
      }
    }

    interface ClosedRow {
      symbol: string;
      strategy_id: string | null;
      mode: string;
      side: string;
      pnl: number | null;
      entry_price: number | null;
      qty: number;
      opened_at: string | null;
      closed_at: string | null;
      exchange: ReportExchange;
      inst_kind: string | null;
      inst_exchange: string | null;
      inst_point_value: number | null;
      inst_qty_unit: string | null;
    }

    // Order by closed_at so the per-group drawdown loop sees rows in chronological order.
    const rows = db
      .query<ClosedRow, (string | number | null)[]>(
        `SELECT symbol, strategy_id, mode, side, pnl, entry_price, qty, opened_at, closed_at, ${reportExchangeSql()} AS exchange,
                inst_kind, inst_exchange, inst_point_value, inst_qty_unit
         FROM positions WHERE ${wheres.join(" AND ")}
         ORDER BY closed_at ASC, id ASC`,
      )
      .all(...(params as (string | number | null)[]));

    interface GroupAcc {
      symbol: string;
      exchange: ReportExchange;
      strategyId: string | null;
      mode: "paper" | "live";
      side: PositionSide;
      trades: number;
      wins: number;
      losses: number;
      sumWinPnl: number;
      sumLossPnl: number;
      grossPnl: number;
      cumulativePnl: number;
      peakPnl: number;
      maxDrawdown: number;
      totalTradeSec: number;
      /** null once a trade of the group has an unknown ₹ per point (MCX M8: never a figure at × 1). */
      exposureRupees: number | null;
    }

    const groups = new Map<string, GroupAcc>();
    for (const r of rows) {
      const side = toSide(r.side);
      const key = `${r.symbol}|${r.strategy_id ?? ""}|${r.mode}|${side}`;
      let g = groups.get(key);
      if (!g) {
        g = {
          symbol: r.symbol,
          exchange: r.exchange,
          strategyId: r.strategy_id,
          mode: r.mode === "paper" ? "paper" : "live",
          side,
          trades: 0,
          wins: 0,
          losses: 0,
          sumWinPnl: 0,
          sumLossPnl: 0,
          grossPnl: 0,
          cumulativePnl: 0,
          peakPnl: 0,
          maxDrawdown: 0,
          totalTradeSec: 0,
          exposureRupees: 0,
        };
        groups.set(key, g);
      }
      const pnl = r.pnl ?? 0;
      g.trades += 1;
      g.grossPnl += pnl;
      if (pnl > 0) {
        g.wins += 1;
        g.sumWinPnl += pnl;
      } else if (pnl < 0) {
        g.losses += 1;
        g.sumLossPnl += pnl;
      }
      // Drawdown: track the rolling max of cumulative-P&L (peak), then the max gap below it.
      g.cumulativePnl += pnl;
      if (g.cumulativePnl > g.peakPnl) g.peakPnl = g.cumulativePnl;
      const drawdown = g.peakPnl - g.cumulativePnl;
      if (drawdown > g.maxDrawdown) g.maxDrawdown = drawdown;

      if (r.opened_at && r.closed_at) {
        const ms = new Date(r.closed_at).getTime() - new Date(r.opened_at).getTime();
        if (ms > 0) g.totalTradeSec += ms / 1000;
      }
      if (r.entry_price !== null && g.exposureRupees !== null) {
        // MCX M8 — ₹ exposure = price × qty × ₹ per point (GOLDM 0.1, ZINC 1000; 1 for NSE / NFO).
        const pv = storedPointValue({ kind: r.inst_kind, exchange: r.inst_exchange, pointValue: r.inst_point_value, qtyUnit: r.inst_qty_unit });
        g.exposureRupees = pv === null ? null : g.exposureRupees + r.entry_price * r.qty * pv;
      }
    }

    const out: StrategySummaryRow[] = [];
    for (const g of groups.values()) {
      const winRate = g.trades > 0 ? g.wins / g.trades : 0;
      const avgWin = g.wins > 0 ? g.sumWinPnl / g.wins : 0;
      const avgLoss = g.losses > 0 ? g.sumLossPnl / g.losses : 0;
      const avgTimeInTradeSec = g.trades > 0 ? Math.round(g.totalTradeSec / g.trades) : 0;
      out.push({
        symbol: g.symbol,
        exchange: g.exchange,
        strategyId: g.strategyId,
        mode: g.mode,
        side: g.side,
        trades: g.trades,
        wins: g.wins,
        losses: g.losses,
        winRate,
        grossPnl: g.grossPnl,
        // netPnl == grossPnl in v1 — the simulated slippage is already baked into the paper
        // fill prices (PaperBroker applies the adverse tick offset at fill time), so the
        // stored pnl is already net. The column is exposed separately for future-proofing
        // (e.g. if a brokerage/STT adjustment is ever added per row).
        netPnl: g.grossPnl,
        avgWin,
        avgLoss,
        maxDrawdown: g.maxDrawdown,
        avgTimeInTradeSec,
        exposureRupees: g.exposureRupees,
      });
    }
    // Stable order: by symbol, strategyId, mode, side (LONG before SHORT).
    out.sort((a, b) => {
      if (a.symbol !== b.symbol) return a.symbol < b.symbol ? -1 : 1;
      const aS = a.strategyId ?? "";
      const bS = b.strategyId ?? "";
      if (aS !== bS) return aS < bS ? -1 : 1;
      if (a.mode !== b.mode) return a.mode < b.mode ? -1 : 1;
      return a.side < b.side ? -1 : a.side > b.side ? 1 : 0;
    });
    return out;
  },
};

/** Filter options for positionsRepo.summarizeStrategy (J.3). */
export interface StrategySummaryOpts {
  from: string; // YYYY-MM-DD inclusive
  to: string;   // YYYY-MM-DD inclusive
  mode?: "paper" | "live";
  symbol?: string;
  /** Exact strategy_id string OR the literal "default" to filter the null bucket. */
  strategyId?: string;
  /** Batch B — LONG or SHORT only; omitted = both. */
  side?: PositionSide;
  /** MCX M8 — one market only (NSE shares, NFO index futures, MCX commodity futures); omitted = all. */
  exchange?: ReportExchange;
}

/** MCX M8 — the market a trade was on, as the reports group and filter it. */
export type ReportExchange = "NSE" | "BSE" | "NFO" | "MCX";

export const REPORT_EXCHANGES: readonly ReportExchange[] = Object.freeze(["NSE", "BSE", "NFO", "MCX"] as const);

/**
 * MCX M8 — the SQL of a positions row's market: its snapshot's exchange; a row with none (a legacy
 * equity row) is NSE, or MCX when its key is "MCX:<ticker>" (03 §3.7: the key decides).
 */
export function reportExchangeSql(alias?: string): string {
  const c = (col: string) => (alias ? `${alias}.${col}` : col);
  return `(CASE WHEN ${c("inst_exchange")} IN ('NSE', 'BSE', 'NFO', 'MCX') THEN ${c("inst_exchange")}
      WHEN ${c("symbol")} LIKE 'MCX:%' THEN 'MCX' ELSE 'NSE' END)`;
}

/** One per-group row in the Strategy report. */
export interface StrategySummaryRow {
  symbol: string;
  /** MCX M8 — the market the group traded on (a symbol keeps one). */
  exchange: ReportExchange;
  strategyId: string | null;
  mode: "paper" | "live";
  /** Batch B — the rows are split per side. */
  side: PositionSide;
  trades: number;
  wins: number;
  losses: number;
  /** wins / trades; 0 when trades=0. */
  winRate: number;
  /** Sum of pnl across all trades in the group. */
  grossPnl: number;
  /** v1: equal to grossPnl (slippage baked in at fill time); kept distinct for future fees. */
  netPnl: number;
  /** Mean pnl of winning trades; 0 if none. */
  avgWin: number;
  /** Mean pnl of losing trades (negative); 0 if none. */
  avgLoss: number;
  /** Max peak-to-trough decline of the cumulative-P&L curve, in rupees. */
  maxDrawdown: number;
  /** Mean (closed_at − opened_at) in seconds, rounded to integer. */
  avgTimeInTradeSec: number;
  /**
   * Sum of entry_price × qty × ₹ per point across the group's trades (rupee exposure; MCX M8: × pointValue).
   * null when a trade's ₹ per point is unknown (an MCX row without a stored point value).
   */
  exposureRupees: number | null;
}

/** A closed position as the dashboard displays it (entry/exit/P&L summary). */
export interface ClosedPosition {
  id: number;
  symbol: string;
  qty: number;
  product: Product;
  entryPrice: number | null;
  exitReason: string | null;
  pnl: number | null;
  openedAt: string | null;
  closedAt: string | null;
  /** Batch B — LONG or SHORT. */
  side: PositionSide;
}

function toClosedPosition(row: PositionRow): ClosedPosition {
  return {
    id: row.id,
    symbol: row.symbol,
    qty: row.qty,
    product: row.product as Product,
    entryPrice: row.entry_price,
    exitReason: row.exit_reason,
    pnl: row.pnl,
    openedAt: row.opened_at,
    closedAt: row.closed_at,
    side: toSide(row.side),
  };
}

// ── day_state ──────────────────────────────────────────────────────────────────
//
// stoppedOutToday is NOT a day_state column — it is assembled from day_lockout
// (lockoutRepo). So this repo always returns it as `[]`; the webhook merges in the
// real lockout list before handing the DayState to decide().

function toDayState(row: DayStateRow): DayState {
  return {
    date: row.date,
    realizedPnl: row.realized_pnl,
    deployedCapital: row.deployed_capital,
    tradesCount: row.trades_count,
    halted: row.halted === 1,
    capitalConfirmed: row.capital_confirmed === 1,
    stoppedOutToday: [],
    paperRealizedPnl: row.paper_realized_pnl,
    paperDeployedCapital: row.paper_deployed_capital,
    paperTradesCount: row.paper_trades_count,
    paperHalted: row.paper_halted === 1,
  };
}

type DayStatePersisted = Omit<DayState, "stoppedOutToday">;

const DAY_STATE_COLUMNS: {
  [K in keyof DayStatePersisted]: { col: string; toDb: (v: DayStatePersisted[K]) => unknown };
} = {
  date: { col: "date", toDb: (v) => v },
  realizedPnl: { col: "realized_pnl", toDb: (v) => v },
  deployedCapital: { col: "deployed_capital", toDb: (v) => v },
  tradesCount: { col: "trades_count", toDb: (v) => v },
  halted: { col: "halted", toDb: (v) => (v ? 1 : 0) },
  capitalConfirmed: { col: "capital_confirmed", toDb: (v) => (v ? 1 : 0) },
  paperRealizedPnl: { col: "paper_realized_pnl", toDb: (v) => v },
  paperDeployedCapital: { col: "paper_deployed_capital", toDb: (v) => v },
  paperTradesCount: { col: "paper_trades_count", toDb: (v) => v },
  paperHalted: { col: "paper_halted", toDb: (v) => (v ? 1 : 0) },
};

export const dayStateRepo = {
  get(db: Database, date: string): DayState | undefined {
    const row = db
      .query<DayStateRow, [string]>("SELECT * FROM day_state WHERE date = ?")
      .get(date);
    return row ? toDayState(row) : undefined;
  },

  /** Insert a default row for `date` if absent, then return the (existing or new) state. */
  ensureToday(db: Database, date: string): DayState {
    db.query("INSERT OR IGNORE INTO day_state (date) VALUES (?)").run(date);
    // Guaranteed present after the insert-or-ignore above.
    return dayStateRepo.get(db, date)!;
  },

  /** Wave 2 F4 — the futures margin budget confirmed for `date` (null = not confirmed that day). */
  futMarginBudget(db: Database, date: string): number | null {
    return db.query<{ b: number | null }, [string]>("SELECT fut_margin_budget AS b FROM day_state WHERE date = ?").get(date)?.b ?? null;
  },

  /**
   * Simple-UX (Dec 2026) — the futures margin budget IN FORCE on `date`: the one confirmed for that day,
   * else the standing one (settings.fut_margin_budget_standing); null = neither (futures_not_configured).
   */
  effectiveFutMarginBudget(db: Database, date: string): number | null {
    const day = dayStateRepo.futMarginBudget(db, date);
    if (day !== null) return day;
    return db.query<{ b: number | null }, []>("SELECT fut_margin_budget_standing AS b FROM settings WHERE id = 1").get()?.b ?? null;
  },

  /** Wave 2 F4 — confirm the futures margin budget for `date` (the row must exist: ensureToday). */
  setFutMarginBudget(db: Database, date: string, budget: number): void {
    db.query("UPDATE day_state SET fut_margin_budget = ? WHERE date = ?").run(budget, date);
  },

  update(db: Database, date: string, partial: Partial<DayStatePersisted>): void {
    const sets: string[] = [];
    const values: unknown[] = [];
    for (const key of Object.keys(partial) as (keyof DayStatePersisted)[]) {
      if (key === "date") continue; // never rewrite the PK
      const value = partial[key];
      if (value === undefined) continue;
      const mapping = DAY_STATE_COLUMNS[key];
      sets.push(`${mapping.col} = ?`);
      values.push((mapping.toDb as (v: unknown) => unknown)(value));
    }
    if (sets.length === 0) return;
    values.push(date);
    db.query(`UPDATE day_state SET ${sets.join(", ")} WHERE date = ?`).run(...(values as never[]));
  },
};

// ── day_lockout ──────────────────────────────────────────────────────────────────

export const lockoutRepo = {
  /** Lock `symbol` out of re-entry for `date` (idempotent: PK is (date, symbol)). */
  add(db: Database, date: string, symbol: string): void {
    db.query("INSERT OR IGNORE INTO day_lockout (date, symbol) VALUES (?, ?)").run(date, symbol);
  },

  listSymbols(db: Database, date: string): string[] {
    return db
      .query<{ symbol: string }, [string]>(
        "SELECT symbol FROM day_lockout WHERE date = ? ORDER BY symbol",
      )
      .all(date)
      .map((r) => r.symbol);
  },

  /** Remove all lockouts for `date` (used at the daily rollover). */
  clear(db: Database, date: string): void {
    db.query("DELETE FROM day_lockout WHERE date = ?").run(date);
  },
};

// ── idempotency ──────────────────────────────────────────────────────────────────

export const idempotencyRepo = {
  /**
   * The dedup gate. Atomically INSERT OR IGNORE the key; returns true iff the row was
   * NEWLY inserted (changes === 1), false if the key already existed (duplicate).
   */
  tryInsert(db: Database, key: string): boolean {
    const { changes } = db
      .query("INSERT OR IGNORE INTO idempotency (key, ts) VALUES (?, ?)")
      .run(key, new Date().toISOString());
    return changes === 1;
  },
};

// ── alert_inbox (Wave 2 R2) ──────────────────────────────────────────────────────

export type InboxState = "received" | "processing" | "done" | "failed" | "stale";
export const INBOX_STATES: readonly InboxState[] = ["received", "processing", "done", "failed", "stale"];

interface InboxDbRow {
  id: number;
  trace_id: string | null;
  idem_key: string;
  received_at: string;
  received_us: number | null;
  source_ip: string | null;
  body: string | null;
  symbol: string | null;
  action: string | null;
  bar_time: string | null;
  price: number | null;
  strategy_id: string | null;
  fired_at: string | null;
  exchange?: string | null;
  state: string;
  decision: string | null;
  reason: string | null;
  mode: string | null;
  position_id: number | null;
  entry_order_id: string | null;
  held_reason: string | null;
  attempts: number;
  updated_at: string;
}

export interface InboxRecord {
  id: number;
  traceId: string | null;
  idemKey: string;
  receivedAt: string;
  receivedUs: number | null;
  sourceIp: string | null;
  /** The alert JSON with the secret redacted. */
  body: string | null;
  symbol: string;
  action: string;
  barTime: string;
  /** NaN when the alert carried no usable price. */
  price: number;
  strategyId: string | null;
  firedAt: string | null;
  /** v3 — TradingView {{exchange}} (null when the alert did not carry it). */
  exchange: string | null;
  state: InboxState;
  decision: string | null;
  reason: string | null;
  mode: PositionMode | null;
  positionId: number | null;
  entryOrderId: string | null;
  heldReason: string | null;
  attempts: number;
  updatedAt: string;
}

export interface InboxInsert {
  traceId: string | null;
  idemKey: string;
  receivedAt: Date;
  receivedUs: number | null;
  sourceIp: string | null;
  body: string | null;
  symbol: string;
  action: string;
  barTime: string;
  price: number;
  strategyId: string | null;
  firedAt: string | null;
  /** v3 — TradingView {{exchange}}, when the alert carried it. */
  exchange?: string | null;
}

function toInboxRecord(r: InboxDbRow): InboxRecord {
  return {
    id: r.id,
    traceId: r.trace_id,
    idemKey: r.idem_key,
    receivedAt: r.received_at,
    receivedUs: r.received_us,
    sourceIp: r.source_ip,
    body: r.body,
    symbol: r.symbol ?? "",
    action: r.action ?? "",
    barTime: r.bar_time ?? "",
    price: r.price ?? NaN,
    strategyId: r.strategy_id,
    firedAt: r.fired_at,
    exchange: r.exchange ?? null,
    state: (INBOX_STATES as readonly string[]).includes(r.state) ? (r.state as InboxState) : "failed",
    decision: r.decision,
    reason: r.reason,
    mode: r.mode === "paper" || r.mode === "live" ? r.mode : null,
    positionId: r.position_id,
    entryOrderId: r.entry_order_id,
    heldReason: r.held_reason,
    attempts: r.attempts,
    updatedAt: r.updated_at,
  };
}

export const inboxRepo = {
  /**
   * The dedup gate + durable intake: INSERT OR IGNORE on the UNIQUE idem_key. Returns the new
   * row's id, or the EXISTING row's id with duplicate=true. A key from the pre-R2 `idempotency`
   * table also counts as a duplicate (alerts processed before the upgrade stay deduplicated).
   */
  insert(db: Database, p: InboxInsert): { id: number; duplicate: boolean } {
    const at = p.receivedAt.toISOString();
    // Look first (no rowid is burned by an ignored insert); INSERT OR IGNORE stays the backstop.
    const seen = db.query<{ id: number }, [string]>("SELECT id FROM alert_inbox WHERE idem_key = ?").get(p.idemKey);
    if (seen) return { id: seen.id, duplicate: true };
    const { changes, lastInsertRowid } = db
      .query(
        `INSERT OR IGNORE INTO alert_inbox
           (trace_id, idem_key, received_at, received_us, source_ip, body, symbol, action, bar_time, price, strategy_id, fired_at, exchange, state, updated_at)
         SELECT ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 'received', ?
          WHERE NOT EXISTS (SELECT 1 FROM idempotency WHERE key = ?)`,
      )
      .run(
        p.traceId,
        p.idemKey,
        at,
        p.receivedUs,
        p.sourceIp,
        p.body,
        p.symbol,
        p.action,
        p.barTime,
        Number.isFinite(p.price) ? p.price : null,
        p.strategyId,
        p.firedAt,
        p.exchange ?? null,
        at,
        p.idemKey,
      );
    if (changes === 1) return { id: Number(lastInsertRowid), duplicate: false };
    const existing = db.query<{ id: number }, [string]>("SELECT id FROM alert_inbox WHERE idem_key = ?").get(p.idemKey);
    return { id: existing?.id ?? 0, duplicate: true };
  },

  get(db: Database, id: number): InboxRecord | undefined {
    const r = db.query<InboxDbRow, [number]>("SELECT * FROM alert_inbox WHERE id = ?").get(id);
    return r ? toInboxRecord(r) : undefined;
  },

  /** Rows in `states`, oldest first (arrival order). */
  listByState(db: Database, states: readonly InboxState[], limit = 1000): InboxRecord[] {
    if (states.length === 0) return [];
    return db
      .query<InboxDbRow, (string | number)[]>(
        `SELECT * FROM alert_inbox WHERE state IN (${states.map(() => "?").join(",")}) ORDER BY id LIMIT ?`,
      )
      .all(...states, limit)
      .map(toInboxRecord);
  },

  /** The newest `limit` rows, newest first (dashboard / API). */
  recent(db: Database, limit: number): InboxRecord[] {
    return db
      .query<InboxDbRow, [number]>("SELECT * FROM alert_inbox ORDER BY id DESC LIMIT ?")
      .all(limit)
      .map(toInboxRecord);
  },

  /** Row counts per state (every state present, 0 when empty). */
  counts(db: Database): Record<InboxState, number> {
    const out = Object.fromEntries(INBOX_STATES.map((s) => [s, 0])) as Record<InboxState, number>;
    for (const r of db.query<{ state: string; n: number }, []>("SELECT state, COUNT(*) AS n FROM alert_inbox GROUP BY state").all()) {
      if ((INBOX_STATES as readonly string[]).includes(r.state)) out[r.state as InboxState] = r.n;
    }
    return out;
  },

  /** received → processing (decided PLACE; the reservation is committed in the same transaction). */
  markProcessing(db: Database, id: number, p: { positionId: number; mode: PositionMode; at: Date }): boolean {
    const { changes } = db
      .query(
        `UPDATE alert_inbox SET state = 'processing', decision = 'PLACE', reason = NULL, held_reason = NULL,
                position_id = ?, mode = ?, attempts = attempts + 1, updated_at = ?
          WHERE id = ? AND state = 'received'`,
      )
      .run(p.positionId, p.mode, p.at.toISOString(), id);
    return changes === 1;
  },

  /**
   * Finish a row: received/processing → done | failed | stale. A terminal row never changes again
   * (returns false).
   */
  finish(
    db: Database,
    id: number,
    p: { state: "done" | "failed" | "stale"; decision: string | null; reason: string | null; at: Date; entryOrderId?: string | null; mode?: PositionMode | null },
  ): boolean {
    const { changes } = db
      .query(
        `UPDATE alert_inbox SET state = ?, decision = COALESCE(?, decision), reason = ?,
                entry_order_id = COALESCE(?, entry_order_id), mode = COALESCE(?, mode), updated_at = ?
          WHERE id = ? AND state IN ('received', 'processing')`,
      )
      .run(p.state, p.decision, p.reason, p.entryOrderId ?? null, p.mode ?? null, p.at.toISOString(), id);
    return changes === 1;
  },

  /**
   * R3a review — the entry of a 'processing' row was rejected at the gateway for its token (it never
   * reached the exchange): put the row back to 'received', held 'session_reminting', ONCE
   * (auth_requeued 0 → 1). received_at is untouched, so staleness still counts from the original
   * receipt. Returns false if the row is not processing or was already re-queued.
   */
  requeueAfterAuth(db: Database, id: number, at: Date): boolean {
    const { changes } = db
      .query(
        `UPDATE alert_inbox SET state = 'received', decision = NULL, reason = NULL, position_id = NULL, entry_order_id = NULL,
                mode = NULL, held_reason = 'session_reminting', auth_requeued = 1, updated_at = ?
          WHERE id = ? AND state = 'processing' AND auth_requeued = 0`,
      )
      .run(at.toISOString(), id);
    return changes === 1;
  },

  /** A `received` row that must wait (e.g. live entries not ready yet): note why; stays received. */
  hold(db: Database, id: number, reason: string, at: Date): void {
    db.query(
      "UPDATE alert_inbox SET held_reason = ?, attempts = attempts + 1, updated_at = ? WHERE id = ? AND state = 'received'",
    ).run(reason, at.toISOString(), id);
  },

  /** A note on a `processing` row whose entry outcome is still being resolved (stays processing). */
  note(db: Database, id: number, reason: string, at: Date): void {
    db.query("UPDATE alert_inbox SET reason = ?, updated_at = ? WHERE id = ? AND state = 'processing'").run(
      reason,
      at.toISOString(),
      id,
    );
  },
};

// ── angel_session (single row, id = 1) ───────────────────────────────────────────
//
// Holds the daily SmartAPI tokens. jwtToken authes REST order calls; feedToken authes
// the WebSocket LTP feed (research §1). Both are minted by the morning TOTP login
// (generateSession) and expire per trading day. The webhook's session gate reads this:
// no token → refuse to trade (decision skip, reason "no_session").

export interface AngelSession {
  jwtToken: string;
  feedToken: string;
  generatedAt: string; // ISO timestamp
}

export const angelSessionRepo = {
  /** Return the stored session, or undefined if never set (or rows blank). */
  get(db: Database): AngelSession | undefined {
    const row = db
      .query<AngelSessionRow, []>("SELECT jwt_token, feed_token, generated_at FROM angel_session WHERE id = 1")
      .get();
    if (!row || row.jwt_token === null || row.feed_token === null || row.generated_at === null) {
      return undefined;
    }
    return {
      jwtToken: row.jwt_token,
      feedToken: row.feed_token,
      generatedAt: row.generated_at,
    };
  },

  /** Upsert the single (id=1) session row with fresh tokens. */
  set(db: Database, session: AngelSession): void {
    db.query(
      `INSERT INTO angel_session (id, jwt_token, feed_token, generated_at)
       VALUES (1, ?, ?, ?)
       ON CONFLICT(id) DO UPDATE SET
         jwt_token    = excluded.jwt_token,
         feed_token   = excluded.feed_token,
         generated_at = excluded.generated_at`,
    ).run(session.jwtToken, session.feedToken, session.generatedAt);
  },

  /** Clear the session (logout / test reset). */
  clear(db: Database): void {
    db.query("DELETE FROM angel_session WHERE id = 1").run();
  },
};

// ── audit_log ──────────────────────────────────────────────────────────────────

export type AuditType = "webhook" | "decision" | "order" | "error";

export const auditRepo = {
  /**
   * Append an audit row. `latencyMs` (Task H.3) is rounded to an integer and written ONLY
   * on the FINAL row of a webhook lifecycle (PLACE → the `order` row; SKIP → the relevant
   * `decision` row), so the dashboard's p50/p95 sees one sample per webhook.
   */
  append(
    db: Database,
    type: AuditType,
    payload: string | null = null,
    decision: string | null = null,
    reason: string | null = null,
    latencyMs: number | null = null,
  ): void {
    const latency = latencyMs === null || !Number.isFinite(latencyMs)
      ? null
      : Math.max(0, Math.round(latencyMs));
    // v2 Batch A — stamp the active trace id (AsyncLocalStorage; null outside a trace).
    db.query(
      "INSERT INTO audit_log (ts, type, payload, decision, reason, latency_ms, trace_id) VALUES (?, ?, ?, ?, ?, ?, ?)",
    ).run(new Date().toISOString(), type, payload, decision, reason, latency, currentTraceId());
  },

  getAll(db: Database): AuditRow[] {
    return db.query<AuditRow, []>("SELECT * FROM audit_log ORDER BY id").all();
  },

  /** The N most-recent audit rows, newest first — for the dashboard log panel. */
  getRecent(db: Database, limit: number): AuditRow[] {
    return db.query<AuditRow, [number]>("SELECT * FROM audit_log ORDER BY id DESC LIMIT ?").all(limit);
  },

  /**
   * The N most-recent NON-NULL webhook-lifecycle latencies (ms), oldest→newest by id ASC.
   * Used by the dashboard to roll p50/p95 over the latest webhooks. Excludes pre-H.3 rows
   * (NULL) and bookkeeping rows (kill-switch toggle, etc.) that don't carry timings.
   */
  recentWebhookLatencies(db: Database, n: number): number[] {
    const rows = db
      .query<{ latency_ms: number }, [number]>(
        "SELECT latency_ms FROM audit_log WHERE latency_ms IS NOT NULL ORDER BY id DESC LIMIT ?",
      )
      .all(n);
    return rows.map((r) => r.latency_ms).reverse();
  },
};

// ── paper_orders (Phase 4 / Batch I.1) ──────────────────────────────────────────────
//
// ── orders (Wave 2 R1a — write-ahead order intents) ──────────────────────────

/** E entry · S stop · T target · F flatten · Q square-off (mirrors src/execution/ordertag.ts). */
/** Wave 2 F3 — R roll exit · N roll entry (F8 places them; see src/execution/ordertag.ts). */
export type OrderIntentRole = "E" | "S" | "T" | "F" | "Q" | "X" | "R" | "N";
/** `done` (R1 review) — the order is no longer working at the broker (filled / cancelled). */
export type OrderIntentState = "intent" | "placed" | "failed" | "unknown" | "done";
/** How an `unknown` intent was settled. */
export type OrderResolvedVia = "orderbook" | "tradebook" | "shape" | "absent";

interface OrderIntentRow {
  id: number;
  position_id: number | null;
  role: string;
  attempt: number;
  ordertag: string;
  mode: string;
  symbol: string;
  inst_exchange: string | null;
  inst_token: string | null;
  side: string;
  position_side: string;
  qty: number;
  kind: string;
  product: string;
  trigger_price: number | null;
  limit_price: number | null;
  state: string;
  broker_order_id: string | null;
  error: string | null;
  resolved_via: string | null;
  trace_id: string | null;
  created_at: string;
  updated_at: string;
  filled_qty?: number | null;
  avg_price?: number | null;
}

export interface OrderIntentRecord {
  id: number;
  positionId: number | null;
  role: OrderIntentRole;
  attempt: number;
  ordertag: string;
  mode: PositionMode;
  symbol: string;
  instExchange: string | null;
  instToken: string | null;
  side: "BUY" | "SELL";
  positionSide: PositionSide;
  qty: number;
  kind: string;
  product: Product;
  triggerPrice: number | null;
  limitPrice: number | null;
  state: OrderIntentState;
  brokerOrderId: string | null;
  error: string | null;
  resolvedVia: OrderResolvedVia | null;
  traceId: string | null;
  createdAt: string;
  updatedAt: string;
  /** R1 — a protective leg's cumulative executed quantity / average price (partial exits). */
  filledQty: number;
  avgPrice: number | null;
}

export interface InsertOrderIntentInput {
  positionId: number | null;
  role: OrderIntentRole;
  attempt: number;
  ordertag: string;
  mode: PositionMode;
  symbol: string;
  instrument: { exchange: string; token: string } | null;
  side: "BUY" | "SELL";
  positionSide: PositionSide;
  qty: number;
  kind: string;
  product: Product;
  triggerPrice: number | null;
  limitPrice: number | null;
  traceId: string | null;
  at: Date;
}

function toOrderIntentRecord(r: OrderIntentRow): OrderIntentRecord {
  return {
    id: r.id,
    positionId: r.position_id,
    role: r.role as OrderIntentRole,
    attempt: r.attempt,
    ordertag: r.ordertag,
    mode: r.mode as PositionMode,
    symbol: r.symbol,
    instExchange: r.inst_exchange,
    instToken: r.inst_token,
    side: r.side === "SELL" ? "SELL" : "BUY",
    positionSide: toSide(r.position_side),
    qty: r.qty,
    kind: r.kind,
    product: r.product as Product,
    triggerPrice: r.trigger_price,
    limitPrice: r.limit_price,
    state: r.state as OrderIntentState,
    brokerOrderId: r.broker_order_id,
    error: r.error,
    resolvedVia: r.resolved_via as OrderResolvedVia | null,
    traceId: r.trace_id,
    createdAt: r.created_at,
    updatedAt: r.updated_at,
    filledQty: r.filled_qty ?? 0,
    avgPrice: r.avg_price ?? null,
  };
}

/** F3 review HIGH-2 — a position's stop gap-through watch state. */
export interface StopGapState {
  seenAt: string | null;
  reprices: number;
  state: "flattening" | "done" | null;
  /** Round 3 — gap flattens sent for this row (bounded by stopFlattenAttempts). */
  flattens: number;
  /** Round 3 — the current escalation's flatten intent (orders.id), once written. */
  flattenIntent: number | null;
}

/** F3 review HIGH-2 / HIGH-3 — the exit watchdog's persisted state (positions + orders columns). */
export const exitWatchRepo = {
  gap(db: Database, positionId: number): StopGapState {
    const r = db
      .query<{ s: string | null; n: number | null; st: string | null; f: number | null; fi: number | null }, [number]>(
        "SELECT stop_gap_seen_at AS s, stop_reprices AS n, stop_gap_state AS st, stop_gap_flattens AS f, stop_gap_flatten_intent AS fi FROM positions WHERE id = ?",
      )
      .get(positionId);
    return {
      seenAt: r?.s ?? null,
      reprices: r?.n ?? 0,
      state: r?.st === "flattening" || r?.st === "done" ? r.st : null,
      flattens: r?.f ?? 0,
      flattenIntent: r?.fi ?? null,
    };
  },
  /** Round 3 — count one more gap flatten for this row. */
  bumpFlattens(db: Database, positionId: number): number {
    db.query("UPDATE positions SET stop_gap_flattens = stop_gap_flattens + 1 WHERE id = ?").run(positionId);
    return exitWatchRepo.gap(db, positionId).flattens;
  },
  setFlattenIntent(db: Database, positionId: number, intentId: number | null): void {
    db.query("UPDATE positions SET stop_gap_flatten_intent = ? WHERE id = ?").run(intentId, positionId);
  },
  /**
   * Round 3 — back to the normal cycle on a (re-armed) stop: no escalation in progress, the reprice
   * budget and the clock reset. The flatten count is KEPT (it bounds the escalations per row).
   */
  resetGap(db: Database, positionId: number): void {
    db.query("UPDATE positions SET stop_gap_state = NULL, stop_reprices = 0, stop_gap_seen_at = NULL, stop_gap_flatten_intent = NULL WHERE id = ?").run(positionId);
  },
  setGapSeen(db: Database, positionId: number, at: Date | null): void {
    db.query("UPDATE positions SET stop_gap_seen_at = ? WHERE id = ?").run(at ? at.toISOString() : null, positionId);
  },
  bumpStopReprices(db: Database, positionId: number, at: Date): number {
    db.query("UPDATE positions SET stop_reprices = stop_reprices + 1, stop_gap_seen_at = ? WHERE id = ?").run(at.toISOString(), positionId);
    return exitWatchRepo.gap(db, positionId).reprices;
  },
  setGapState(db: Database, positionId: number, state: "flattening" | "done" | null): void {
    db.query("UPDATE positions SET stop_gap_state = ? WHERE id = ?").run(state, positionId);
  },
  reprice(db: Database, intentId: number): { reprices: number; repricedAt: string | null } {
    const r = db.query<{ n: number | null; at: string | null }, [number]>("SELECT reprices AS n, repriced_at AS at FROM orders WHERE id = ?").get(intentId);
    return { reprices: r?.n ?? 0, repricedAt: r?.at ?? null };
  },
  markRepriced(db: Database, intentId: number, limitPrice: number | null, at: Date): void {
    db.query("UPDATE orders SET reprices = reprices + 1, repriced_at = ?, limit_price = COALESCE(?, limit_price), updated_at = ? WHERE id = ?").run(
      at.toISOString(),
      limitPrice,
      at.toISOString(),
      intentId,
    );
  },
};

export const ordersRepo = {
  /** Commit an intent (state 'intent') BEFORE the broker call. Returns the row id. */
  insertIntent(db: Database, p: InsertOrderIntentInput): number {
    const at = p.at.toISOString();
    db.query(
      `INSERT INTO orders
         (position_id, role, attempt, ordertag, mode, symbol, inst_exchange, inst_token, side, position_side,
          qty, kind, product, trigger_price, limit_price, state, trace_id, created_at, updated_at)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 'intent', ?, ?, ?)`,
    ).run(
      p.positionId,
      p.role,
      p.attempt,
      p.ordertag,
      p.mode,
      p.symbol,
      p.instrument?.exchange ?? null,
      p.instrument?.token ?? null,
      p.side,
      p.positionSide,
      p.qty,
      p.kind,
      p.product,
      p.triggerPrice,
      p.limitPrice,
      p.traceId,
      at,
      at,
    );
    return db.query<{ id: number }, []>("SELECT last_insert_rowid() AS id").get()!.id;
  },

  /**
   * The broker has the order: 'placed' + its id. Allowed from 'intent' or 'unknown' (adoption by
   * tag); `via` records how an unknown was resolved.
   */
  markPlaced(db: Database, id: number, brokerOrderId: string, at: Date, via: OrderResolvedVia | null = null): void {
    // R1 review nit — a broker id another intent already holds is loud, never a throw.
    const other = db
      .query<{ id: number }, [string, number]>("SELECT id FROM orders WHERE broker_order_id = ? AND id != ? LIMIT 1")
      .get(brokerOrderId, id);
    if (other) {
      auditRepo.append(db, "error", JSON.stringify({ intentId: id, otherIntentId: other.id, brokerOrderId }), "P1", "alert:P1:duplicate_broker_order_id");
    }
    db.query(
      `UPDATE orders SET state = 'placed', broker_order_id = ?, resolved_via = COALESCE(?, resolved_via), updated_at = ?
        WHERE id = ? AND state IN ('intent', 'unknown')`,
    ).run(brokerOrderId, via, at.toISOString(), id);
  },

  /** Definitely not at the broker: 'failed' (+ the error; via 'absent' after a lookup). */
  markFailed(
    db: Database,
    id: number,
    error: string,
    at: Date,
    via: OrderResolvedVia | null = null,
    brokerOrderId: string | null = null,
  ): void {
    db.query(
      `UPDATE orders SET state = 'failed', error = ?, resolved_via = COALESCE(?, resolved_via),
              broker_order_id = COALESCE(?, broker_order_id), updated_at = ?
        WHERE id = ? AND state IN ('intent', 'unknown')`,
    ).run(error, via, brokerOrderId, at.toISOString(), id);
  },

  /** An `unknown` stays unknown after a lookup that proved nothing: record why. */
  noteUnresolved(db: Database, id: number, detail: string, at: Date): void {
    // Not a state change: updated_at is left alone (it marks real changes the supervisor reacts to).
    void at;
    db.query("UPDATE orders SET error = ? WHERE id = ? AND state = 'unknown'").run(detail, id);
  },

  /** Ambiguous outcome: 'unknown' (+ the error). Only from 'intent'. */
  markUnknown(db: Database, id: number, error: string, at: Date): void {
    db.query(
      `UPDATE orders SET state = 'unknown', error = ?, updated_at = ? WHERE id = ? AND state = 'intent'`,
    ).run(error, at.toISOString(), id);
  },

  /**
   * R1 review 2 (C2) — quantity of a position already executed by its EXIT legs (every stop /
   * target / flatten attempt, a replaced stop included). Held quantity = filled entry − this.
   */
  exitedQty(db: Database, positionId: number): number {
    return (
      db
        .query<{ n: number | null }, [number]>(
          // X (excess flatten) is not part of the position's quantity.
          "SELECT SUM(COALESCE(filled_qty, 0)) AS n FROM orders WHERE position_id = ? AND role IN ('S','T','F','Q')",
        )
        .get(positionId)?.n ?? 0
    );
  },

  /** R1 review 2 — the exit legs' executed parts (for P&L after partial exits). */
  exitFills(db: Database, positionId: number): { intentId: number; brokerOrderId: string | null; qty: number; avgPrice: number }[] {
    return db
      .query<{ id: number; b: string | null; q: number; a: number }, [number]>(
        "SELECT id, broker_order_id AS b, filled_qty AS q, avg_price AS a FROM orders WHERE position_id = ? AND role IN ('S','T','F','Q') AND filled_qty > 0 AND avg_price IS NOT NULL",
      )
      .all(positionId)
      .map((r) => ({ intentId: r.id, brokerOrderId: r.b, qty: r.q, avgPrice: r.a }));
  },

  /** R1 review — the order is no longer working at the broker (filled / cancelled / rejected). */
  markDone(db: Database, id: number, at: Date, note: string): void {
    db.query(
      "UPDATE orders SET state = 'done', error = COALESCE(error, ?), updated_at = ? WHERE id = ? AND state IN ('placed', 'unknown', 'intent')",
    ).run(note, at.toISOString(), id);
  },

  /** R1 review — a position closed: its placed exit legs are no longer ours to work (unknowns stay watched). */
  markExitsDone(db: Database, positionId: number, at: Date): void {
    db.query(
      "UPDATE orders SET state = 'done', updated_at = ? WHERE position_id = ? AND role IN ('S','T') AND state = 'placed'",
    ).run(at.toISOString(), positionId);
  },

  /** R1 review 2 — the leg's quantity after a modify (what the broker now holds for it). */
  /**
   * R1 final (H) — an order we judged absent / finished (failed, done) or never resolved (unknown)
   * turns up WORKING at the broker: back to 'placed' with its broker id, flagged in `error`, so
   * the exit-capacity guard and the invariants count it again.
   */
  resurrect(db: Database, id: number, brokerOrderId: string, at: Date): void {
    db.query(
      // updated_at is NOT bumped: this is bookkeeping from the snapshot itself, not a change the
      // supervisor's freshness rule must wait out.
      `UPDATE orders SET state = 'placed', broker_order_id = COALESCE(broker_order_id, ?),
              error = 'resurrected: ' || COALESCE(error, '')
        WHERE id = ? AND state IN ('failed', 'done', 'unknown')`,
    ).run(brokerOrderId, id);
    void at;
  },

  /** R1 final (G1b) — a leg marked done at a close is in fact still working: back to 'placed'. */
  revive(db: Database, id: number, at: Date): void {
    db.query("UPDATE orders SET state = 'placed', updated_at = ? WHERE id = ? AND state = 'done'").run(at.toISOString(), id);
  },

  setQty(db: Database, id: number, qty: number, at: Date): void {
    db.query("UPDATE orders SET qty = ?, updated_at = ? WHERE id = ?").run(qty, at.toISOString(), id);
  },

  /** Touch an intent (a leg changed) so the supervisor treats its position as fresh. */
  touch(db: Database, id: number, at: Date): void {
    db.query("UPDATE orders SET updated_at = ? WHERE id = ?").run(at.toISOString(), id);
  },

  /** The latest change to any intent of a position (ISO), or null. */
  lastChangeAt(db: Database, positionId: number): string | null {
    return db.query<{ t: string | null }, [number]>("SELECT MAX(updated_at) AS t FROM orders WHERE position_id = ?").get(positionId)?.t ?? null;
  },

  /** R1 — record a protective leg's cumulative executed quantity + average price. */
  recordLegFill(db: Database, id: number, filledQty: number, avgPrice: number | null, at: Date): void {
    db.query("UPDATE orders SET filled_qty = ?, avg_price = COALESCE(?, avg_price), updated_at = ? WHERE id = ?").run(
      filledQty,
      avgPrice,
      at.toISOString(),
      id,
    );
  },

  /** Correct the lane once the broker order id proves it (entry with no explicit intent mode). */
  setMode(db: Database, id: number, mode: PositionMode): void {
    db.query("UPDATE orders SET mode = ? WHERE id = ?").run(mode, id);
  },

  getById(db: Database, id: number): OrderIntentRecord | undefined {
    const r = db.query<OrderIntentRow, [number]>("SELECT * FROM orders WHERE id = ?").get(id);
    return r ? toOrderIntentRecord(r) : undefined;
  },

  getByOrdertag(db: Database, ordertag: string): OrderIntentRecord | undefined {
    const r = db.query<OrderIntentRow, [string]>("SELECT * FROM orders WHERE ordertag = ?").get(ordertag);
    return r ? toOrderIntentRecord(r) : undefined;
  },

  getByBrokerOrderId(db: Database, brokerOrderId: string): OrderIntentRecord | undefined {
    const r = db
      .query<OrderIntentRow, [string]>("SELECT * FROM orders WHERE broker_order_id = ? ORDER BY id DESC LIMIT 1")
      .get(brokerOrderId);
    return r ? toOrderIntentRecord(r) : undefined;
  },

  /** Every intent of a position, in placement order. */
  listForPosition(db: Database, positionId: number): OrderIntentRecord[] {
    return db
      .query<OrderIntentRow, [number]>("SELECT * FROM orders WHERE position_id = ? ORDER BY id")
      .all(positionId)
      .map(toOrderIntentRecord);
  },

  /** Intents in the given states (the R1b supervisor's work list: 'intent' / 'unknown'). */
  listByState(db: Database, states: readonly OrderIntentState[]): OrderIntentRecord[] {
    if (states.length === 0) return [];
    const marks = states.map(() => "?").join(", ");
    return db
      .query<OrderIntentRow, string[]>(`SELECT * FROM orders WHERE state IN (${marks}) ORDER BY id`)
      .all(...states)
      .map(toOrderIntentRecord);
  },

  /** The next attempt number for a position's leg (0 for its first placement). */
  nextAttempt(db: Database, positionId: number, role: OrderIntentRole, yymmdd?: string): number {
    // R1a review LOW — attempts are counted per IST date (the tag carries the date, so the
    // tag stays unique): a CNC re-armed every morning can never exhaust the 36 attempt chars.
    const r =
      yymmdd === undefined
        ? db
            .query<{ n: number | null }, [number, string]>("SELECT MAX(attempt) AS n FROM orders WHERE position_id = ? AND role = ?")
            .get(positionId, role)
        : db
            .query<{ n: number | null }, [number, string, string]>(
              "SELECT MAX(attempt) AS n FROM orders WHERE position_id = ? AND role = ? AND ordertag LIKE ?",
            )
            .get(positionId, role, `B${yymmdd}%`);
    return r?.n === null || r?.n === undefined ? 0 : r.n + 1;
  },

  /** Wave 2 R1b — the latest attempt of a position's leg (any state), or undefined. */
  latestForRole(db: Database, positionId: number, role: OrderIntentRole): OrderIntentRecord | undefined {
    const r = db
      .query<OrderIntentRow, [number, string]>(
        "SELECT * FROM orders WHERE position_id = ? AND role = ? ORDER BY id DESC LIMIT 1",
      )
      .get(positionId, role);
    return r ? toOrderIntentRecord(r) : undefined;
  },

  /**
   * Wave 2 R1b (R13) — unresolved ('intent' / 'unknown') intents in a lane, optionally for one
   * symbol: orders whose existence at the broker is not yet known.
   */
  countUnresolved(db: Database, mode: PositionMode, symbol?: string): number {
    const r =
      symbol === undefined
        ? db
            .query<{ n: number }, [string]>("SELECT COUNT(*) AS n FROM orders WHERE state IN ('intent','unknown') AND mode = ?")
            .get(mode)
        : db
            .query<{ n: number }, [string, string]>(
              "SELECT COUNT(*) AS n FROM orders WHERE state IN ('intent','unknown') AND mode = ? AND symbol = ?",
            )
            .get(mode, symbol);
    return r?.n ?? 0;
  },

  /** Is the position's entry order still in flight / unresolved ('intent' or 'unknown')? */
  entryInFlight(db: Database, positionId: number): boolean {
    const r = db
      .query<{ id: number }, [number]>(
        "SELECT id FROM orders WHERE position_id = ? AND role = 'E' AND state IN ('intent', 'unknown') LIMIT 1",
      )
      .get(positionId);
    return r !== null;
  },
};

// PaperBroker's own order book. Live orders never appear here. The PaperBroker persists
// every order it places (so a restart can rebuild its in-flight set from this table) and
// flips status open → complete on a simulated fill, or open → cancelled on cancelOrder.

export type PaperOrderSide = "BUY" | "SELL";
export type PaperOrderType = "MARKET" | "LIMIT" | "STOPLOSS_MARKET" | "STOPLOSS_LIMIT";
/** Wave 2 F3 — 'lapsed': an NFO DAY order past its session's close (never filled; the book shows cancelled). */
export type PaperOrderStatus = "open" | "complete" | "cancelled" | "lapsed";

interface PaperOrderRow {
  id: string;
  symbol: string;
  side: string;
  qty: number;
  type: string;
  product: string;
  trigger_price: number | null;
  limit_price: number | null;
  status: string;
  fill_price: number | null;
  placed_at: string;
  filled_at: string | null;
  mode_at_place: string;
  exchange?: string | null;
  symboltoken?: string | null;
  ordertag?: string | null;
  tick_size?: number | null;
  lot_size?: number | null;
  validity?: string | null;
  trade_date?: string | null;
  marketable?: number | null;
  triggered_at?: string | null;
}

export interface PaperOrderRecord {
  id: string;
  symbol: string;
  side: PaperOrderSide;
  qty: number;
  type: PaperOrderType;
  product: Product;
  triggerPrice: number | null;
  limitPrice: number | null;
  status: PaperOrderStatus;
  fillPrice: number | null;
  placedAt: string;
  filledAt: string | null;
  modeAtPlace: "paper";
  /** Wave 2 F1 — the spec's instrument key (null for a legacy symbol-only spec). */
  exchange: string | null;
  symboltoken: string | null;
  /** Wave 2 R1a — the spec's client tag (null for an untagged spec). */
  ordertag: string | null;
  /** Wave 2 F3 — NFO only (null on equity): the snapshot tick (₹) and lot size. */
  tickSize: number | null;
  lotSize: number | null;
  /** Wave 2 F3 — NFO only: 'DAY', and the IST trade date the DAY validity belongs to. */
  validity: "DAY" | null;
  tradeDate: string | null;
  /** Wave 2 F3 — NFO LIMIT only: crossed at placement (fills at the market, capped by the limit). */
  marketable: boolean | null;
  /** F3 review MEDIUM-5 — an SL-L whose trigger was hit (ISO); null = not yet. */
  triggeredAt: string | null;
}

export interface InsertPaperOrderInput {
  id: string;
  symbol: string;
  side: PaperOrderSide;
  qty: number;
  type: PaperOrderType;
  product: Product;
  triggerPrice: number | null;
  limitPrice: number | null;
  placedAt: Date;
  /** Wave 2 F1 — the spec's instrument key, when it carried one. */
  exchange?: string | null;
  symboltoken?: string | null;
  /** Wave 2 R1a — the spec's client tag. */
  ordertag?: string | null;
  /** Wave 2 F3 — NFO only. */
  tickSize?: number | null;
  lotSize?: number | null;
  validity?: "DAY" | null;
  tradeDate?: string | null;
  marketable?: boolean | null;
}

function toPaperOrderRecord(row: PaperOrderRow): PaperOrderRecord {
  return {
    id: row.id,
    symbol: row.symbol,
    side: row.side as PaperOrderSide,
    qty: row.qty,
    type: row.type as PaperOrderType,
    product: row.product as Product,
    triggerPrice: row.trigger_price,
    limitPrice: row.limit_price,
    status: row.status as PaperOrderStatus,
    fillPrice: row.fill_price,
    placedAt: row.placed_at,
    filledAt: row.filled_at,
    modeAtPlace: "paper",
    exchange: row.exchange ?? null,
    symboltoken: row.symboltoken ?? null,
    ordertag: row.ordertag ?? null,
    tickSize: row.tick_size ?? null,
    lotSize: row.lot_size ?? null,
    validity: row.validity === "DAY" ? "DAY" : null,
    tradeDate: row.trade_date ?? null,
    marketable: row.marketable === null || row.marketable === undefined ? null : row.marketable === 1,
    triggeredAt: row.triggered_at ?? null,
  };
}

export const paperOrdersRepo = {
  /**
   * Insert a freshly placed paper order. `placedAt` is the wall clock at placement. The
   * row starts at status='open'; markFilled / markCancelled flip it terminal.
   */
  insert(db: Database, p: InsertPaperOrderInput): void {
    db.query(
      `INSERT INTO paper_orders
         (id, symbol, side, qty, type, product, trigger_price, limit_price, status, placed_at, mode_at_place, exchange, symboltoken, ordertag,
          tick_size, lot_size, validity, trade_date, marketable)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, 'open', ?, 'paper', ?, ?, ?, ?, ?, ?, ?, ?)`,
    ).run(
      p.id,
      p.symbol,
      p.side,
      p.qty,
      p.type,
      p.product,
      p.triggerPrice,
      p.limitPrice,
      p.placedAt.toISOString(),
      p.exchange ?? null,
      p.symboltoken ?? null,
      p.ordertag ?? null,
      p.tickSize ?? null,
      p.lotSize ?? null,
      p.validity ?? null,
      p.tradeDate ?? null,
      p.marketable === undefined || p.marketable === null ? null : p.marketable ? 1 : 0,
    );
  },

  /** Fetch by id (any status). Returns undefined if the id is unknown. */
  getById(db: Database, id: string): PaperOrderRecord | undefined {
    const row = db
      .query<PaperOrderRow, [string]>("SELECT * FROM paper_orders WHERE id = ?")
      .get(id);
    return row ? toPaperOrderRecord(row) : undefined;
  },

  /**
   * List status='open' orders, optionally filtered by symbol. The PaperBroker's tick handler
   * iterates this list on every LTP tick to decide which orders to fill.
   */
  listOpen(db: Database, symbol?: string): PaperOrderRecord[] {
    if (symbol === undefined) {
      return db
        .query<PaperOrderRow, []>(
          "SELECT * FROM paper_orders WHERE status = 'open' ORDER BY placed_at, id",
        )
        .all()
        .map(toPaperOrderRecord);
    }
    // F3 — an NFO (MCX M6 — or MCX) order is filled by its CONTRACT's ticks (listOpenByKey), never by a symbol label.
    return db
      .query<PaperOrderRow, [string]>(
        "SELECT * FROM paper_orders WHERE status = 'open' AND symbol = ? AND exchange IS NOT 'NFO' AND exchange IS NOT 'MCX' ORDER BY placed_at, id",
      )
      .all(symbol)
      .map(toPaperOrderRecord);
  },

  /** Wave 2 F3 — open orders on one contract (exchange + token): the futures tick path. */
  listOpenByKey(db: Database, exchange: string, token: string): PaperOrderRecord[] {
    return db
      .query<PaperOrderRow, [string, string]>(
        "SELECT * FROM paper_orders WHERE status = 'open' AND exchange = ? AND symboltoken = ? ORDER BY placed_at, id",
      )
      .all(exchange, token)
      .map(toPaperOrderRecord);
  },

  /**
   * Wave 2 F3 — open DAY orders on `exchange` (default NFO) whose session is over: a trade date before
   * `today`, or today's once `closed` (that exchange's close has passed). Oldest first. MCX M1 — the
   * exchange is the caller's segment's (src/broker/paper.ts lapseDayOrders).
   */
  listExpiredDay(db: Database, today: string, closed: boolean, exchange: string = "NFO"): PaperOrderRecord[] {
    return db
      .query<PaperOrderRow, [string, string, number, string]>(
        `SELECT * FROM paper_orders WHERE status = 'open' AND exchange = ? AND validity = 'DAY'
           AND (trade_date < ? OR (? = 1 AND trade_date = ?)) ORDER BY placed_at, id`,
      )
      .all(exchange, today, closed ? 1 : 0, today)
      .map(toPaperOrderRecord);
  },

  /** F3 review MEDIUM-5 — record that an open SL-L's trigger was hit (first time only). */
  markTriggered(db: Database, id: string, at: Date): void {
    db.query("UPDATE paper_orders SET triggered_at = ? WHERE id = ? AND status = 'open' AND triggered_at IS NULL").run(at.toISOString(), id);
  },

  /** Wave 2 F3 — open → lapsed (one-shot). True iff this call lapsed the row. */
  markLapsed(db: Database, id: string): boolean {
    const { changes } = db.query("UPDATE paper_orders SET status = 'lapsed' WHERE id = ? AND status = 'open'").run(id);
    return changes === 1;
  },

  /**
   * Flip status open → complete (one-shot guard via WHERE status='open'): records fill_price
   * and filled_at. A later call with the same id is a no-op (an SL that already filled does
   * not re-fill if the LTP crosses again). Returns true iff this call filled the row.
   */
  markFilled(db: Database, id: string, fillPrice: number, filledAt: Date): boolean {
    const { changes } = db.query(
      `UPDATE paper_orders
         SET status = 'complete', fill_price = ?, filled_at = ?
       WHERE id = ? AND status = 'open'`,
    ).run(fillPrice, filledAt.toISOString(), id);
    // Batch B — report whether THIS call made the open → complete transition, so the caller
    // emits a FILLED update only for a real fill (never for an already-cancelled/filled row).
    return changes === 1;
  },

  /**
   * Flip status open → cancelled. Idempotent: a row that is already cancelled / complete /
   * unknown is silently a no-op. The PaperBroker's tick handler skips non-open rows, so a
   * cancelled order does not fill even if a later tick would have crossed it.
   */
  /** Wave 2 R1b — modify a still-open paper order's qty / prices. True iff it was open. */
  modifyOpen(db: Database, id: string, qty: number, triggerPrice: number | null, limitPrice: number | null): boolean {
    const { changes } = db
      .query(
        `UPDATE paper_orders SET qty = ?, trigger_price = COALESCE(?, trigger_price), limit_price = COALESCE(?, limit_price)
          WHERE id = ? AND status = 'open'`,
      )
      .run(qty, triggerPrice, limitPrice, id);
    return changes === 1;
  },

  markCancelled(db: Database, id: string): void {
    db.query(
      "UPDATE paper_orders SET status = 'cancelled' WHERE id = ? AND status = 'open'",
    ).run(id);
  },

  /**
   * Full snapshot of every paper order (any status) — for PaperBroker.listOrders, which
   * mirrors the broker port's order-book view used by the reconciler. Distinct from
   * listOpen (which the tick handler uses to find fill candidates).
   */
  listAll(db: Database): PaperOrderRecord[] {
    return db
      .query<PaperOrderRow, []>("SELECT * FROM paper_orders ORDER BY placed_at, id")
      .all()
      .map(toPaperOrderRecord);
  },
};

// ── eod_run (Wave 2 R3b — the square-off's run-once record) ──────────────────────

export type EodRunState = "running" | "done" | "missed" | "failed";

// ── MCX M1 — segment halts (src/store/schema.sql segment_halt) ─────────────────────────

export interface SegmentHaltRecord {
  date: string;
  lane: PositionMode;
  segment: string;
  reason: string;
  positionId: number | null;
  at: string;
}

export const segmentHaltRepo = {
  /** Halt `segment` in `lane` for IST `date`. Idempotent: the FIRST cause is kept. */
  set(db: Database, date: string, lane: PositionMode, segment: string, reason: string, positionId: number | null, at: Date): void {
    db.query("INSERT OR IGNORE INTO segment_halt (date, lane, segment, reason, position_id, at) VALUES (?, ?, ?, ?, ?, ?)").run(
      date, lane, segment, reason, positionId, at.toISOString(),
    );
  },
  /** The halt of `segment` in `lane` on IST `date`, or null. */
  get(db: Database, date: string, lane: PositionMode, segment: string): SegmentHaltRecord | null {
    const r = db
      .query<{ date: string; lane: string; segment: string; reason: string; position_id: number | null; at: string }, [string, string, string]>(
        "SELECT * FROM segment_halt WHERE date = ? AND lane = ? AND segment = ?",
      )
      .get(date, lane, segment);
    return r ? { date: r.date, lane: r.lane as PositionMode, segment: r.segment, reason: r.reason, positionId: r.position_id, at: r.at } : null;
  },
};

/** eod_run.segment (free text in SQL): "EQ" and "FUT" are NSE's (unchanged); MCX M1 reserves "MCX" (M7 writes it). */
export type EodRunSegment = "EQ" | "FUT" | "MCX";

export interface EodRunRecord {
  date: string;
  lane: PositionMode;
  segment: EodRunSegment;
  state: EodRunState;
  rounds: number;
  startedAt: string | null;
  finishedAt: string | null;
  detail: string | null;
}

export const eodRunRepo = {
  get(db: Database, date: string, lane: PositionMode, segment: EodRunSegment): EodRunRecord | null {
    const r = db
      .query<{ date: string; lane: string; segment: string; state: string; rounds: number; started_at: string | null; finished_at: string | null; detail: string | null }, [string, string, string]>(
        "SELECT * FROM eod_run WHERE date = ? AND lane = ? AND segment = ?",
      )
      .get(date, lane, segment);
    if (!r) return null;
    return {
      date: r.date, lane: r.lane as PositionMode, segment: r.segment as EodRunSegment, state: r.state as EodRunState, rounds: r.rounds,
      startedAt: r.started_at, finishedAt: r.finished_at, detail: r.detail,
    };
  },

  /** Insert or move the run to `state` (a round bumps `rounds`; a terminal state stamps finished_at). */
  set(db: Database, date: string, lane: PositionMode, segment: EodRunSegment, state: EodRunState, at: Date, opts: { round?: boolean; detail?: string } = {}): void {
    const ts = at.toISOString();
    const finished = state === "running" ? null : ts;
    db.query(
      `INSERT INTO eod_run (date, lane, segment, state, rounds, started_at, finished_at, detail) VALUES (?, ?, ?, ?, ?, ?, ?, ?)
       ON CONFLICT(date, lane, segment) DO UPDATE SET state = excluded.state, rounds = eod_run.rounds + ?,
         finished_at = excluded.finished_at, detail = COALESCE(excluded.detail, eod_run.detail)`,
    ).run(date, lane, segment, state, opts.round ? 1 : 0, ts, finished, opts.detail ?? null, opts.round ? 1 : 0);
  },
};
