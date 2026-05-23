-- BasTrade sqlite schema (see docs/specs/design-spec.md §8). Used via bun:sqlite.

CREATE TABLE IF NOT EXISTS symbols (
  symbol         TEXT PRIMARY KEY,
  enabled        INTEGER NOT NULL DEFAULT 1,
  product        TEXT    NOT NULL DEFAULT 'MIS',   -- MIS | CNC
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
  dedupe_window_s    INTEGER NOT NULL DEFAULT 5
);

CREATE TABLE IF NOT EXISTS positions (
  id              INTEGER PRIMARY KEY AUTOINCREMENT,
  symbol          TEXT NOT NULL,
  qty             INTEGER NOT NULL,
  entry_price     REAL,
  entry_order_id  TEXT,
  sl_order_id     TEXT,
  target_order_id TEXT,
  status          TEXT NOT NULL DEFAULT 'open',     -- open | closed
  opened_at       TEXT,
  closed_at       TEXT,
  exit_reason     TEXT,                             -- stop_loss | target | eod | manual
  pnl             REAL
);

CREATE TABLE IF NOT EXISTS day_state (
  date             TEXT PRIMARY KEY,                -- YYYY-MM-DD
  realized_pnl     REAL    NOT NULL DEFAULT 0,
  deployed_capital REAL    NOT NULL DEFAULT 0,
  trades_count     INTEGER NOT NULL DEFAULT 0,
  halted           INTEGER NOT NULL DEFAULT 0
);

CREATE TABLE IF NOT EXISTS audit_log (
  id       INTEGER PRIMARY KEY AUTOINCREMENT,
  ts       TEXT NOT NULL,
  type     TEXT NOT NULL,                           -- webhook | decision | order | error
  payload  TEXT,
  decision TEXT,
  reason   TEXT
);

CREATE TABLE IF NOT EXISTS kite_session (
  id           INTEGER PRIMARY KEY CHECK (id = 1),
  access_token TEXT,
  generated_at TEXT
);
