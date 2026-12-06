// Opens a bun:sqlite Database and applies the BasTrade schema (schema.sql).
// Pass ":memory:" for an in-memory DB (tests); pass a file path for production.

import { Database } from "bun:sqlite";
import { readFileSync } from "fs";
import { join } from "path";
import { pointValueSql, segmentSql } from "../market/segment.ts";

// Read the schema once at module load rather than on every openDb call.
const SCHEMA_SQL = readFileSync(join(import.meta.dir, "schema.sql"), "utf-8");

/**
 * Additive column migrations. `CREATE TABLE IF NOT EXISTS` only creates MISSING tables —
 * it never alters an EXISTING table. So when a column is added to schema.sql, an old
 * on-disk DB silently keeps its old shape and the next INSERT throws "no such column" on
 * the live order path. (Tests miss this because ":memory:" is always a fresh DB.)
 *
 * This list ensures each column exists, adding it with ALTER TABLE if absent. It must be:
 *   - a no-op on a fresh DB (schema.sql already created the column), and
 *   - additive-safe on an old DB (only ADDs missing columns; never drops/renames).
 *
 * Each entry's `def` is the column definition exactly as it appears in schema.sql. When
 * you add a column to schema.sql, add a matching row here.
 */
const COLUMN_MIGRATIONS: { table: string; column: string; def: string }[] = [
  { table: "positions", column: "product", def: "TEXT NOT NULL DEFAULT 'MIS'" },
  { table: "positions", column: "sl_price", def: "REAL" },
  { table: "positions", column: "target_price", def: "REAL" },
  // Order ids back the event-driven fill + reconcile flow (Task 1.7): a `pending` row is
  // matched to its fill by entry_order_id, and a protective fill to its position by
  // sl_order_id/target_order_id. Ensure they exist on an old on-disk DB.
  { table: "positions", column: "entry_order_id", def: "TEXT" },
  { table: "positions", column: "sl_order_id", def: "TEXT" },
  { table: "positions", column: "target_order_id", def: "TEXT" },
  // SL/target % carried onto the pending row so protective levels are restart-recoverable
  // (derived from persisted pcts on fill, not only an in-memory stash) — review item I3.
  { table: "positions", column: "sl_pct", def: "REAL" },
  { table: "positions", column: "target_pct", def: "REAL" },
  // Task H.3: latency_ms is written on the FINAL audit row of a webhook lifecycle (PLACE
  // → the `order` row; SKIP → the relevant `decision` row). The dashboard rolls it into
  // a p50/p95 over the last 100 webhook latencies. Old rows have NULL — naturally ignored.
  { table: "audit_log", column: "latency_ms", def: "INTEGER" },

  // Phase 4 / Batch I.1 — paper-mode + per-mode isolation + strategy attribution. All
  // additive: an old on-disk DB picks these up via ALTER TABLE on next boot. The defaults
  // mirror schema.sql so the migration result is byte-equivalent to a fresh CREATE.
  { table: "positions", column: "mode", def: "TEXT NOT NULL DEFAULT 'live'" },
  { table: "positions", column: "strategy_id", def: "TEXT" },
  { table: "symbols", column: "paper_mode", def: "INTEGER NOT NULL DEFAULT 0" },
  { table: "symbols", column: "paper_slippage_ticks", def: "REAL NOT NULL DEFAULT 1" },
  // Fail-safe: an old on-disk DB also flips to paper-default-ON. The operator has to
  // explicitly toggle the global paper off before live orders can flow.
  { table: "settings", column: "global_paper_mode", def: "INTEGER NOT NULL DEFAULT 1" },
  { table: "settings", column: "paper_total_capital", def: "REAL NOT NULL DEFAULT 0" },
  { table: "day_state", column: "paper_realized_pnl", def: "REAL NOT NULL DEFAULT 0" },
  { table: "day_state", column: "paper_deployed_capital", def: "REAL NOT NULL DEFAULT 0" },
  { table: "day_state", column: "paper_trades_count", def: "INTEGER NOT NULL DEFAULT 0" },
  { table: "day_state", column: "paper_halted", def: "INTEGER NOT NULL DEFAULT 0" },

  // Batch B — long + short entries. Existing positions become LONG; existing symbols keep
  // trading long with shorts OFF (fail-safe) until the operator enables them per symbol.
  { table: "positions", column: "side", def: "TEXT NOT NULL DEFAULT 'LONG'" },
  { table: "symbols", column: "allow_long", def: "INTEGER NOT NULL DEFAULT 1" },
  { table: "symbols", column: "allow_short", def: "INTEGER NOT NULL DEFAULT 0" },
  // Batch B review — the protect_failed row's own flatten order (settlement by id).
  { table: "positions", column: "flatten_order_id", def: "TEXT" },
  // v2 Batch A — trace id linkage (positions → async events; audit rows → their flow).
  { table: "positions", column: "trace_id", def: "TEXT" },
  { table: "audit_log", column: "trace_id", def: "TEXT" },
  // Wave 2 F1 — the contract snapshot on positions, the instrument key on paper orders. All
  // nullable with no default: pre-F1 rows read as "legacy" (follow-ups re-resolve the symbol).
  { table: "positions", column: "inst_kind", def: "TEXT" },
  { table: "positions", column: "inst_underlying", def: "TEXT" },
  { table: "positions", column: "inst_exchange", def: "TEXT" },
  { table: "positions", column: "inst_token", def: "TEXT" },
  { table: "positions", column: "inst_tradingsymbol", def: "TEXT" },
  { table: "positions", column: "inst_expiry", def: "TEXT" },
  { table: "positions", column: "inst_lot_size", def: "INTEGER" },
  { table: "positions", column: "inst_tick_size", def: "REAL" },
  { table: "paper_orders", column: "exchange", def: "TEXT" },
  { table: "paper_orders", column: "symboltoken", def: "TEXT" },
  // Wave 2 R1a — the client ordertag on paper orders (the `orders` table itself is new, so
  // schema.sql's CREATE TABLE IF NOT EXISTS creates it whole on an old DB).
  { table: "paper_orders", column: "ordertag", def: "TEXT" },
  // Wave 2 R1b — the entry order's requested quantity (qty = held quantity after partial fills).
  { table: "positions", column: "entry_qty", def: "INTEGER" },
  // Wave 2 R1b — a protect_failed row that can no longer be settled automatically ('stale').
  { table: "positions", column: "settle_state", def: "TEXT" },
  // R1 — partial exit fills: each protective leg's executed quantity + average price.
  { table: "orders", column: "filled_qty", def: "INTEGER" },
  { table: "orders", column: "avg_price", def: "REAL" },
  // R1 review 2 — the supervisor's first flat sighting of an open row.
  { table: "positions", column: "flat_seen_at", def: "TEXT" },
  // R1 review (part 1, H1) — when the supervisor first saw a leg MISSING from the order book.
  { table: "positions", column: "leg_missing_at", def: "TEXT" },
  // R1 re-verify — since when a held position has had no working stop.
  { table: "positions", column: "naked_since", def: "TEXT" },
  // R1 last pass (G1b) — the deployed-capital delta a close applied (a re-open reverses it).
  { table: "positions", column: "close_deployed_delta", def: "REAL" },
  // Wave 2 R2 — the per-position capital charge (deployed capital is derived from it) and the
  // inbox row that opened the position.
  { table: "positions", column: "capital_charge", def: "REAL" },
  { table: "positions", column: "inbox_id", def: "INTEGER" },
  // R3a review — the once-only auth re-queue of an entry (alert_inbox).
  { table: "alert_inbox", column: "auth_requeued", def: "INTEGER NOT NULL DEFAULT 0" },
  // Wave 2 R3b — end-of-day settings (the trader's decision) and the square-off marker.
  { table: "settings", column: "last_entry_time", def: "TEXT NOT NULL DEFAULT '14:55'" },
  { table: "settings", column: "square_off_time", def: "TEXT NOT NULL DEFAULT '15:00'" },
  { table: "settings", column: "fut_square_off_time", def: "TEXT NOT NULL DEFAULT '15:10'" },
  { table: "positions", column: "eod_state", def: "TEXT" },
  { table: "positions", column: "eod_attempts", def: "INTEGER NOT NULL DEFAULT 0" },
  // Wave 2 F3 — NFO paper orders: snapshot tick + lot size, DAY validity + trade date, marketable flag.
  { table: "paper_orders", column: "tick_size", def: "REAL" },
  { table: "paper_orders", column: "lot_size", def: "INTEGER" },
  { table: "paper_orders", column: "validity", def: "TEXT" },
  { table: "paper_orders", column: "trade_date", def: "TEXT" },
  { table: "paper_orders", column: "marketable", def: "INTEGER" },
  // F3 review MEDIUM-5 — when a paper SL-L's trigger was hit.
  { table: "paper_orders", column: "triggered_at", def: "TEXT" },
  // F3 review HIGH-2 / HIGH-3 — the exit watchdog's state.
  { table: "positions", column: "stop_gap_seen_at", def: "TEXT" },
  { table: "positions", column: "stop_reprices", def: "INTEGER NOT NULL DEFAULT 0" },
  { table: "positions", column: "stop_gap_state", def: "TEXT" },
  { table: "positions", column: "stop_gap_flattens", def: "INTEGER NOT NULL DEFAULT 0" },
  { table: "positions", column: "stop_gap_flatten_intent", def: "INTEGER" },
  // Wave 2 F4 — futures config (symbols, settings, the day's margin budget) and the pending row's
  // risk / entry estimate / exit spec. All nullable: NULL = equity / not configured.
  { table: "symbols", column: "kind", def: "TEXT" },
  { table: "symbols", column: "underlying", def: "TEXT" },
  { table: "symbols", column: "lots", def: "INTEGER" },
  { table: "symbols", column: "exit_mode", def: "TEXT" },
  { table: "symbols", column: "sl_points", def: "REAL" },
  { table: "symbols", column: "target_points", def: "REAL" },
  { table: "symbols", column: "band_ref", def: "TEXT" },
  { table: "symbols", column: "roll_days_before_expiry", def: "INTEGER" },
  { table: "settings", column: "fut_leverage_cap", def: "REAL" },
  { table: "settings", column: "fut_max_risk_per_trade", def: "REAL" },
  { table: "settings", column: "fut_risk_budget_mode", def: "TEXT" },
  { table: "settings", column: "fut_last_entry", def: "TEXT" },
  { table: "settings", column: "fut_expiry_cutoff", def: "TEXT" },
  { table: "settings", column: "fut_carry_margin_buffer_pct", def: "REAL" },
  { table: "settings", column: "fut_overnight_gap_pct", def: "REAL" },
  { table: "settings", column: "fut_margin_max_age_s", def: "REAL" },
  { table: "settings", column: "fut_max_basis_pct", def: "REAL" },
  { table: "settings", column: "fut_entry_limit_buffer_pct", def: "REAL" },
  { table: "settings", column: "fut_exit_limit_buffer_pct", def: "REAL" },
  { table: "settings", column: "fut_stop_limit_gap_pct", def: "REAL" },
  { table: "settings", column: "xw_stop_gap_through_s", def: "REAL" },
  { table: "settings", column: "xw_stop_reprice_attempts", def: "INTEGER" },
  { table: "settings", column: "xw_stop_flatten_attempts", def: "INTEGER" },
  { table: "settings", column: "xw_exit_reprice_after_s", def: "REAL" },
  { table: "settings", column: "xw_exit_reprice_attempts", def: "INTEGER" },
  { table: "settings", column: "xw_fut_entry_ttl_s", def: "REAL" },
  { table: "day_state", column: "fut_margin_budget", def: "REAL" },
  { table: "positions", column: "risk_at_stop", def: "REAL" },
  { table: "positions", column: "entry_estimate", def: "REAL" },
  { table: "positions", column: "exit_mode", def: "TEXT" },
  { table: "positions", column: "sl_points", def: "REAL" },
  { table: "positions", column: "target_points", def: "REAL" },
  { table: "orders", column: "reprices", def: "INTEGER NOT NULL DEFAULT 0" },
  // Trading rules v3 — per-symbol signal mode + target mode, the no-target / close-purpose markers of a
  // position, and the alert's {{exchange}}. All nullable: NULL = v2 behaviour.
  { table: "symbols", column: "signal_mode", def: "TEXT" },
  { table: "symbols", column: "target_mode", def: "TEXT" },
  { table: "positions", column: "target_mode", def: "TEXT" },
  { table: "positions", column: "exit_signal", def: "TEXT" },
  { table: "alert_inbox", column: "exchange", def: "TEXT" },
  { table: "orders", column: "repriced_at", def: "TEXT" },
  // MCX M1 — the snapshot's quantity unit and point value. Nullable, no default: NULL = 'units' / 1,
  // which every existing EQ / NFO row is, so no row is rewritten.
  { table: "positions", column: "inst_qty_unit", def: "TEXT" },
  { table: "positions", column: "inst_point_value", def: "REAL" },
  // Equity order-type swap (Dec 2026) — the stored switch / buffers / TTL, and each row's policy (added
  // with its backfill in one transaction — migrate(); the F1 inst_* columns above exist by then).
  { table: "settings", column: "eq_order_policy", def: "TEXT" },
  { table: "settings", column: "eq_entry_buffer_pct", def: "REAL" },
  { table: "settings", column: "eq_exit_buffer_pct", def: "REAL" },
  { table: "settings", column: "eq_stop_limit_gap_pct", def: "REAL" },
  { table: "settings", column: "xw_eq_entry_ttl_s", def: "REAL" },
  { table: "positions", column: "order_policy", def: "TEXT" },
  // MCX M7 — the trader's MCX end-of-day offsets (minutes before Angel's MCX cut-off / after the open).
  // Nullable, no default: NULL = M2's DEFAULT_MCX_EOD_OFFSETS. THE TRADER'S DECISION.
  { table: "settings", column: "mcx_entry_start_after_open_min", def: "INTEGER" },
  { table: "settings", column: "mcx_last_entry_before_cutoff_min", def: "INTEGER" },
  { table: "settings", column: "mcx_square_off_before_cutoff_min", def: "INTEGER" },
  // MCX M6 — the MCX order-policy settings and the MCX LIMIT-entry TTL. Nullable, no default: NULL = the
  // code defaults (DEFAULT_MCX_ORDER_SETTINGS, 30 s). THE TRADER'S DECISION.
  { table: "settings", column: "mcx_entry_limit_buffer_pct", def: "REAL" },
  { table: "settings", column: "mcx_exit_limit_buffer_pct", def: "REAL" },
  { table: "settings", column: "mcx_stop_limit_gap_pct", def: "REAL" },
  { table: "settings", column: "xw_mcx_entry_ttl_s", def: "REAL" },
  // MCX M8 — the MCX segment settings the dashboard edits (M4's McxSettings). Nullable, no default: NULL =
  // MCX OFF (mcx_enabled), no margin budget (every MCX entry refused) or the engine default (times, basis).
  // THE TRADER'S DECISION. Read by the alert worker once M7 wires the `mcx.settings` seam (mcxEngineSettingsOf).
  { table: "settings", column: "mcx_enabled", def: "INTEGER" },
  { table: "settings", column: "mcx_entry_start", def: "TEXT" },
  { table: "settings", column: "mcx_last_entry", def: "TEXT" },
  { table: "settings", column: "mcx_max_basis_pct", def: "REAL" },
  { table: "settings", column: "mcx_margin_budget", def: "REAL" },
  // Simple-UX (Dec 2026) — the standing futures margin budget (NULL = none: today's confirmed one only) and
  // the first-run defaults marker (NULL = not applied yet). Nullable, no default.
  { table: "settings", column: "fut_margin_budget_standing", def: "REAL" },
  { table: "settings", column: "first_run_defaults_at", def: "TEXT" },
];

/**
 * Index migrations. schema.sql's CREATE INDEX IF NOT EXISTS already runs on every openDb
 * (so a fresh DB is covered), but it executes BEFORE the column migrations above. On an old
 * on-disk DB missing a column, an index referencing that column would have been skipped or
 * errored, so we (re)create the order-id uniqueness indexes here, AFTER columns are ensured.
 * CREATE ... IF NOT EXISTS makes this idempotent.
 */
const INDEX_MIGRATIONS: string[] = [
  // R1 review — the order-id indexes are plain lookups now (a duplicate must never make an ack
  // throw); the old UNIQUE ones are dropped on existing DBs.
  "DROP INDEX IF EXISTS idx_positions_entry_order_id",
  "DROP INDEX IF EXISTS idx_positions_sl_order_id",
  "DROP INDEX IF EXISTS idx_positions_target_order_id",
  "CREATE INDEX IF NOT EXISTS idx_positions_entry_order_id_lookup  ON positions(entry_order_id)  WHERE entry_order_id  IS NOT NULL",
  "CREATE INDEX IF NOT EXISTS idx_positions_sl_order_id_lookup     ON positions(sl_order_id)     WHERE sl_order_id     IS NOT NULL",
  "CREATE INDEX IF NOT EXISTS idx_positions_target_order_id_lookup ON positions(target_order_id) WHERE target_order_id IS NOT NULL",
  // v2 Batch A — trace lookups (trace view joins its position + audit rows by trace id).
  "CREATE INDEX IF NOT EXISTS idx_positions_trace_id ON positions(trace_id) WHERE trace_id IS NOT NULL",
  "CREATE INDEX IF NOT EXISTS idx_audit_log_trace_id ON audit_log(trace_id) WHERE trace_id IS NOT NULL",
  // Wave 2 R1a — the flatten_order_id fallback in traceLinkForOrderId (and the reconciler's
  // settlement) is index-backed like the other order-id lookups.
  "CREATE INDEX IF NOT EXISTS idx_positions_flatten_order_id ON positions(flatten_order_id) WHERE flatten_order_id IS NOT NULL",
  // Wave 2 R1b — the R1a unique broker-id index (never released) is replaced by a plain lookup
  // index: a duplicate id must never make recording an acknowledged order throw.
  "DROP INDEX IF EXISTS idx_orders_broker_order_id",
  // Wave 2 R1a — paper order lookup by client tag (after the column is ensured on old DBs).
  "CREATE INDEX IF NOT EXISTS idx_paper_orders_ordertag ON paper_orders(ordertag) WHERE ordertag IS NOT NULL",
  // Wave 2 R2 — the inbox row → position link (the worker resolves a crashed 'processing' row by it).
  "CREATE INDEX IF NOT EXISTS idx_positions_inbox_id ON positions(inbox_id) WHERE inbox_id IS NOT NULL",
];

/**
 * Equity order-type swap (review) — on the run that ADDS positions.order_policy (inside its
 * transaction): every existing EQUITY row was opened under the legacy MARKET / SL-M types, so it is
 * recorded 'market_slm' (futures rows — any segment but NSE_EQ — trade LIMIT / SL-L and keep NULL). Afterwards a NULL
 * means "no recorded policy" and uses the CURRENT setting. The F1 instrument columns precede this one
 * in COLUMN_MIGRATIONS, so they exist here.
 */
function backfillOrderPolicy(db: Database): void {
  db.exec(
    `UPDATE positions SET order_policy = 'market_slm' WHERE order_policy IS NULL AND ${segmentSql("NSE_EQ")}`,
  );
}

function migrate(db: Database): void {
  for (const { table, column, def } of COLUMN_MIGRATIONS) {
    const cols = db
      .query<{ name: string }, []>(`PRAGMA table_info(${table})`)
      .all()
      .map((r) => r.name);
    if (!cols.includes(column)) {
      // ALTER TABLE ADD COLUMN cannot be parameterized; identifiers/def come from the
      // hardcoded list above (no user input), so string interpolation is safe here.
      const add = (): void => void db.exec(`ALTER TABLE ${table} ADD COLUMN ${column} ${def}`);
      // Equity order-type swap (review nit) — positions.order_policy is added TOGETHER with its
      // backfill, in ONE transaction: a crash between them would leave legacy rows NULL, and NULL
      // now means "the current setting" (limit_sll), not the MARKET / SL-M they were opened with.
      if (table === "positions" && column === "order_policy") {
        db.transaction(() => {
          add();
          backfillOrderPolicy(db);
        })();
      } else {
        add();
      }
    }
  }
  // Indexes after columns: they may reference columns the loop above just added.
  for (const ddl of INDEX_MIGRATIONS) {
    db.exec(ddl);
  }
  // Wave 2 R2 — backfill the capital charge of rows opened before it existed (idempotent: only
  // NULLs, only rows that hold capital). A legacy PENDING row has no known price: it stays NULL
  // and counts 0 until its fill writes the charge. MCX M1 — × the point value (1 for every EQ / NFO
  // row: unchanged); an MCX row of UNKNOWN value stays NULL (never × 1) and its lane fails closed.
  const posCols = new Set(db.query<{ name: string }, []>("PRAGMA table_info(positions)").all().map((r) => r.name));
  if (["capital_charge", "qty", "entry_price", "status", "inst_kind", "inst_exchange", "inst_point_value", "inst_qty_unit"].every((c) => posCols.has(c))) {
    db.exec(
      `UPDATE positions SET capital_charge = qty * entry_price * ${pointValueSql()} WHERE capital_charge IS NULL AND status = 'open' AND entry_price IS NOT NULL`,
    );
  }
  // F4 review low 3 — a futures UNDERLYING's lockout is keyed "FUT:<underlying>" now. A bare row a
  // pre-fix FUT stop-out wrote is moved to the namespaced key (idempotent). A bare row that is ALSO a
  // real symbol's own lockout (an equity / FUT config of that exact name stopped out) is kept.
  if (["inst_kind", "inst_underlying", "exit_reason"].every((c) => posCols.has(c))) {
    db.exec(`
      INSERT OR IGNORE INTO day_lockout (date, symbol)
        SELECT DISTINCT dl.date, 'FUT:' || dl.symbol FROM day_lockout dl
         WHERE dl.symbol NOT LIKE 'FUT:%'
           AND EXISTS (SELECT 1 FROM positions p WHERE p.inst_kind = 'FUT' AND p.inst_underlying = dl.symbol AND p.exit_reason = 'stop_loss')`);
    db.exec(`
      DELETE FROM day_lockout
       WHERE symbol NOT LIKE 'FUT:%'
         AND EXISTS (SELECT 1 FROM day_lockout d2 WHERE d2.date = day_lockout.date AND d2.symbol = 'FUT:' || day_lockout.symbol)
         AND NOT EXISTS (SELECT 1 FROM positions p WHERE p.symbol = day_lockout.symbol AND p.exit_reason = 'stop_loss')`);
  }
}

/** Wave 2 R1b — how long a connection waits on a lock before SQLITE_BUSY (ms). */
export const BUSY_TIMEOUT_MS = 5000;

/**
 * Wave 2 R1b (R14, pulled forward from R2) — durability + latency pragmas.
 *   • journal_mode=WAL: a commit appends to the -wal file instead of rewriting a rollback
 *     journal (one fsync instead of several, readers never block the writer). Persistent: the
 *     DB file stays in WAL mode. BACKUPS must now copy bastrade.db together with -wal/-shm, or
 *     use `VACUUM INTO` (see docs/deploy/README.md). closeDb() checkpoints on graceful shutdown.
 *   • synchronous=FULL: every commit is fsynced — a committed write-ahead order intent survives
 *     a power loss. DECIDED (lead, 2026-11-29) — keep FULL. Measured on the production VM's disk
 *     (file DB, 400 iterations): one commit 3.1 ms median / 5.2 ms p95 under WAL+FULL vs
 *     0.016 ms under WAL+NORMAL (vs 12.6 ms under the old rollback journal); placeEntry 6.7–7.0 ms
 *     vs 0.10 ms. Why FULL anyway: the ~10–12 ms of pre-POST commits is negligible next to
 *     TradingView's ~4 s delivery and Angel's REST latency; R2's durable alert inbox needs a
 *     fsync-durable commit (with NORMAL a power cut could lose an alert we already answered 200
 *     to); and R2 folds the 3–4 pre-POST commits into one transaction per webhook (→ 1–2 fsyncs).
 *   • busy_timeout: a second connection (a backup, a CLI) waits instead of failing a money write.
 * ":memory:" DBs keep their in-memory journal.
 */
function applyPragmas(db: Database, path: string): void {
  db.exec(`PRAGMA busy_timeout = ${BUSY_TIMEOUT_MS}`);
  if (path !== ":memory:" && path !== "") {
    db.exec("PRAGMA journal_mode = WAL");
    db.exec("PRAGMA synchronous = FULL");
  }
}

/**
 * Wave 2 R1b — graceful close: fold the WAL back into the main file (TRUNCATE checkpoint) so
 * a plain copy of the DB file is complete, then close. Never throws.
 */
export function closeDb(db: Database): void {
  try {
    db.exec("PRAGMA wal_checkpoint(TRUNCATE)");
  } catch {
    /* not in WAL mode, or busy — closing is still correct */
  }
  db.close();
}

export function openDb(path: string): Database {
  const db = new Database(path);
  applyPragmas(db, path);
  // Safe on an existing DB: schema.sql uses CREATE TABLE IF NOT EXISTS (idempotent).
  db.exec(SCHEMA_SQL);
  // Then bring any pre-existing tables up to the current column set (additive only).
  migrate(db);
  return db;
}
