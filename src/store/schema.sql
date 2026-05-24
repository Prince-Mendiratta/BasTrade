-- BasTrade sqlite schema (see docs/specs/design-spec.md §8). Used via bun:sqlite.

CREATE TABLE IF NOT EXISTS symbols (
  symbol         TEXT PRIMARY KEY,
  enabled        INTEGER NOT NULL DEFAULT 1,
  product        TEXT    NOT NULL DEFAULT 'MIS',   -- MIS (INTRADAY) | CNC (DELIVERY)
  qty            INTEGER NOT NULL,
  sl_pct         REAL    NOT NULL DEFAULT 1.0,
  target_pct     REAL    NOT NULL DEFAULT 2.0,
  band_lower_pct REAL    NOT NULL DEFAULT 0.0,
  band_upper_pct REAL    NOT NULL DEFAULT 50.0
);

CREATE TABLE IF NOT EXISTS settings (
  id                 INTEGER PRIMARY KEY CHECK (id = 1),
  kill_switch        INTEGER NOT NULL DEFAULT 0,    -- 0 = disarmed (safe default)
  max_open_positions INTEGER NOT NULL DEFAULT 5,
  max_daily_loss     REAL    NOT NULL DEFAULT 0,
  total_capital      REAL    NOT NULL DEFAULT 0,
  trading_start      TEXT    NOT NULL DEFAULT '09:15',
  trading_end        TEXT    NOT NULL DEFAULT '15:15',
  webhook_secret     TEXT    NOT NULL DEFAULT ''
);

CREATE TABLE IF NOT EXISTS positions (
  id              INTEGER PRIMARY KEY AUTOINCREMENT,
  symbol          TEXT NOT NULL,
  qty             INTEGER NOT NULL,
  product         TEXT NOT NULL DEFAULT 'MIS',      -- MIS (INTRADAY) | CNC (DELIVERY)
  entry_price     REAL,
  sl_price        REAL,                             -- protective SL trigger (derived from fill)
  target_price    REAL,                             -- protective target limit (derived from fill)
  sl_pct          REAL,                             -- SL % carried from the intent (restart-recoverable derivation)
  target_pct      REAL,                             -- target % carried from the intent
  entry_order_id  TEXT,
  sl_order_id     TEXT,
  target_order_id TEXT,
  status          TEXT NOT NULL DEFAULT 'open',     -- pending (entry placed, awaiting fill) | open | closed
  opened_at       TEXT,
  closed_at       TEXT,
  exit_reason     TEXT,                             -- stop_loss | target | eod | manual | protect_failed | unfilled
  pnl             REAL
);

-- Order ids are unique broker handles. Partial unique indexes (WHERE ... NOT NULL) turn a
-- hypothetical duplicate into a loud failure and make the hot-path lookups index-backed
-- (getByEntryOrderId / getOpenByProtectiveOrderId) instead of full scans.
CREATE UNIQUE INDEX IF NOT EXISTS idx_positions_entry_order_id  ON positions(entry_order_id)  WHERE entry_order_id  IS NOT NULL;
CREATE UNIQUE INDEX IF NOT EXISTS idx_positions_sl_order_id     ON positions(sl_order_id)     WHERE sl_order_id     IS NOT NULL;
CREATE UNIQUE INDEX IF NOT EXISTS idx_positions_target_order_id ON positions(target_order_id) WHERE target_order_id IS NOT NULL;

CREATE TABLE IF NOT EXISTS day_state (
  date              TEXT PRIMARY KEY,               -- YYYY-MM-DD
  realized_pnl      REAL    NOT NULL DEFAULT 0,
  deployed_capital  REAL    NOT NULL DEFAULT 0,
  trades_count      INTEGER NOT NULL DEFAULT 0,
  halted            INTEGER NOT NULL DEFAULT 0,     -- tripped by max_daily_loss
  capital_confirmed INTEGER NOT NULL DEFAULT 0      -- today's total capital confirmed by user
);

-- Symbols stopped-out today -> blocked from re-entry (target exits do NOT add a row).
CREATE TABLE IF NOT EXISTS day_lockout (
  date   TEXT NOT NULL,
  symbol TEXT NOT NULL,
  PRIMARY KEY (date, symbol)
);

-- Idempotency: the dedup gate. Insert of `key` (= symbol+action+barTime) is the check.
CREATE TABLE IF NOT EXISTS idempotency (
  key TEXT PRIMARY KEY,
  ts  TEXT NOT NULL
);

CREATE TABLE IF NOT EXISTS audit_log (
  id         INTEGER PRIMARY KEY AUTOINCREMENT,
  ts         TEXT NOT NULL,
  type       TEXT NOT NULL,                         -- webhook | decision | order | error
  payload    TEXT,
  decision   TEXT,
  reason     TEXT,
  latency_ms INTEGER                                -- webhook handler latency (only on the final row of a webhook lifecycle)
);

CREATE TABLE IF NOT EXISTS angel_session (
  id           INTEGER PRIMARY KEY CHECK (id = 1),
  jwt_token    TEXT,   -- access token
  feed_token   TEXT,   -- for the WebSocket market-data feed
  generated_at TEXT
);
