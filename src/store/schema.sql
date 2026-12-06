-- BasTrade sqlite schema (see docs/specs/design-spec.md §8). Used via bun:sqlite.

CREATE TABLE IF NOT EXISTS symbols (
  symbol               TEXT PRIMARY KEY,
  enabled              INTEGER NOT NULL DEFAULT 1,
  product              TEXT    NOT NULL DEFAULT 'MIS',   -- MIS (INTRADAY) | CNC (DELIVERY)
  qty                  INTEGER NOT NULL,
  sl_pct               REAL    NOT NULL DEFAULT 1.0,
  target_pct           REAL    NOT NULL DEFAULT 2.0,
  band_lower_pct       REAL    NOT NULL DEFAULT 0.0,
  band_upper_pct       REAL    NOT NULL DEFAULT 50.0,
  -- Phase 4: per-symbol paper-trade routing. 1 = route to PaperBroker simulator; 0 = live.
  -- A global override in settings forces all symbols to paper regardless of this flag.
  paper_mode           INTEGER NOT NULL DEFAULT 0,
  -- Adverse tick offset on paper fills (ticks). Multiplied by the symbol's tick_size at
  -- fill time. Default 1 = one tick adverse (₹0.05 on a tick=0.05 symbol).
  paper_slippage_ticks REAL    NOT NULL DEFAULT 1,
  -- Batch B: per-side switches. Existing/new symbols trade LONG by default; SHORT is OFF until
  -- the operator enables it symbol by symbol (fail-safe). Shorts additionally require MIS (the
  -- dashboard rejects allow_short=1 on a CNC symbol; the engine skips short_requires_mis).
  allow_long           INTEGER NOT NULL DEFAULT 1,
  allow_short          INTEGER NOT NULL DEFAULT 0,
  -- Wave 2 F4: index futures. ALL NULL for an equity symbol (it reads back with none of these keys).
  -- For FUT: product MIS = intraday (NRML is refused until F7); qty is ignored (lots × the contract's
  -- lot size); band_ref is REQUIRED (the signal chart is the trader's decision).
  kind                    TEXT,     -- 'FUT' | NULL (= equity)
  underlying              TEXT,     -- e.g. 'NIFTY' for the alert symbol 'NIFTY1!'
  lots                    INTEGER,
  exit_mode               TEXT,     -- 'pct' | 'points' (NULL = pct)
  sl_points               REAL,
  target_points           REAL,
  band_ref                TEXT,     -- 'traded' | 'chart_contract' | 'spot'
  roll_days_before_expiry INTEGER,
  -- Trading rules v3 (docs/specs/trading-decisions-v3-signals.md): NULL = v2 (entry-only, unchanged).
  -- 'v3_long_short_exit' = GO LONG / GO SHORT / EXIT with reversal; its stop is sl_points (NULL = 30)
  -- for equity too, and target_mode ('none' | 'fixed'; NULL = 'none') says whether it has a target.
  signal_mode             TEXT,
  target_mode             TEXT
);

CREATE TABLE IF NOT EXISTS settings (
  id                 INTEGER PRIMARY KEY CHECK (id = 1),
  kill_switch        INTEGER NOT NULL DEFAULT 0,    -- 0 = disarmed (safe default)
  max_open_positions INTEGER NOT NULL DEFAULT 5,
  max_daily_loss     REAL    NOT NULL DEFAULT 0,
  total_capital      REAL    NOT NULL DEFAULT 0,
  trading_start      TEXT    NOT NULL DEFAULT '09:15',
  trading_end        TEXT    NOT NULL DEFAULT '15:15',
  webhook_secret     TEXT    NOT NULL DEFAULT '',
  -- Phase 4 fail-safe: a fresh deploy paper-trades until the operator explicitly opts in
  -- to live trading. Setting this to 1 forces every symbol into paper mode regardless of
  -- the per-symbol paper_mode flag.
  global_paper_mode  INTEGER NOT NULL DEFAULT 1,
  -- Paper's own capital cap, isolated from live's total_capital so paper deployment
  -- cannot eat into live's budget and vice versa.
  paper_total_capital REAL   NOT NULL DEFAULT 0,
  -- Wave 2 F4: futures settings — ALL NULLABLE: NULL = not configured (futures stay off; see
  -- futuresSettingsRepo). THE TRADER'S DECISION. The risk settings feed decide()'s F2 gates; the
  -- order-policy and exit-watchdog ones override the code defaults.
  fut_leverage_cap            REAL,
  fut_max_risk_per_trade      REAL,
  fut_risk_budget_mode        TEXT,
  fut_last_entry              TEXT,
  fut_expiry_cutoff           TEXT,
  fut_carry_margin_buffer_pct REAL,
  fut_overnight_gap_pct       REAL,
  fut_margin_max_age_s        REAL,
  fut_max_basis_pct           REAL,
  fut_entry_limit_buffer_pct  REAL,
  fut_exit_limit_buffer_pct   REAL,
  fut_stop_limit_gap_pct      REAL,
  xw_stop_gap_through_s       REAL,
  xw_stop_reprice_attempts    INTEGER,
  xw_stop_flatten_attempts    INTEGER,
  xw_exit_reprice_after_s     REAL,
  xw_exit_reprice_attempts    INTEGER,
  xw_fut_entry_ttl_s          REAL,
  -- Equity order-type swap (Dec 2026) — ALL NULLABLE: NULL = the code default. THE TRADER'S DECISION.
  -- eq_order_policy: 'limit_sll' (default: marketable LIMIT entry + SL-L stop) | 'market_slm' (legacy
  -- MARKET / SL-M, kept for rollback). The buffers / gap feed equityLimitSllPolicy; xw_eq_entry_ttl_s
  -- is the exit watchdog's equity LIMIT-entry TTL. docs/runbooks/order-types.md.
  eq_order_policy             TEXT,
  eq_entry_buffer_pct         REAL,
  eq_exit_buffer_pct          REAL,
  eq_stop_limit_gap_pct       REAL,
  xw_eq_entry_ttl_s           REAL,
  -- MCX M7 — the trader's MCX end-of-day OFFSETS (minutes; M2's McxEodOffsets): first entry = the day's
  -- first open + entry_start_after_open; last entry / our square-off = Angel's MCX cut-off − the offset.
  -- NULL = M2's defaults (15 / 70 / 40). THE TRADER'S DECISION. (db.ts COLUMN_MIGRATIONS adds them too.)
  mcx_entry_start_after_open_min   INTEGER,
  mcx_last_entry_before_cutoff_min INTEGER,
  mcx_square_off_before_cutoff_min INTEGER,
  -- MCX M6 — the MCX order-policy buffers / SL-L gap (mcxOrderPolicy) and the exit watchdog's MCX
  -- LIMIT-entry TTL. ALL NULLABLE: NULL = the code default (DEFAULT_MCX_ORDER_SETTINGS, 30 s). THE
  -- TRADER'S DECISION. (db.ts COLUMN_MIGRATIONS adds them to an older database.)
  mcx_entry_limit_buffer_pct  REAL,
  mcx_exit_limit_buffer_pct   REAL,
  mcx_stop_limit_gap_pct      REAL,
  xw_mcx_entry_ttl_s          REAL,
  -- MCX M8 — the MCX segment settings the dashboard edits (M4's McxSettings): the master switch (NULL = OFF),
  -- the trader's entry window (NULL = 09:15 / 22:30), the basis bound (NULL = 2%) and the MCX margin budget
  -- (NULL = every MCX entry refused). THE TRADER'S DECISION. (db.ts COLUMN_MIGRATIONS adds them too.)
  mcx_enabled                 INTEGER,
  mcx_entry_start             TEXT,
  mcx_last_entry              TEXT,
  mcx_max_basis_pct           REAL,
  mcx_margin_budget           REAL,
  -- Simple-UX (Dec 2026): the STANDING futures margin budget (₹). Today's budget (day_state.fut_margin_budget)
  -- falls back to it when none was confirmed for the day; NULL = none. THE TRADER'S DECISION.
  fut_margin_budget_standing  REAL,
  -- Simple-UX: when the first-run defaults were applied (src/store/firstRunDefaults.ts); NULL = not yet.
  first_run_defaults_at       TEXT,
  -- Wave 2 R3b — end of day (IST "HH:MM"). THE TRADER'S DECISION; these defaults are a proposal.
  -- No entry after last_entry_time; our own MIS square-off at square_off_time (before Angel's
  -- 15:10 equity auto square-off) and fut_square_off_time (before Angel's 15:20 F&O cut-off).
  last_entry_time     TEXT   NOT NULL DEFAULT '14:55',
  square_off_time     TEXT   NOT NULL DEFAULT '15:00',
  fut_square_off_time TEXT   NOT NULL DEFAULT '15:10'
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
  exit_reason     TEXT,                             -- stop_loss | target | eod | manual | protect_failed | unfilled | signal_exit | reversal
  pnl             REAL,
  -- Phase 4: every position is tagged with how it was routed, so paper P&L cannot pollute
  -- live P&L (and vice versa). 'paper' rows go through PaperBroker; 'live' rows through AngelBroker.
  mode            TEXT NOT NULL DEFAULT 'live',     -- 'paper' | 'live'
  -- Optional strategy attribution from the alert contract (Phase 4 / Batch J.1). NULL = default bucket.
  strategy_id     TEXT,
  -- Batch B: which way the position faces. LONG = entered with a BUY (exits SELL); SHORT =
  -- entered with a SELL (exits BUY, MIS only). Pre-shorts rows default to LONG.
  side            TEXT NOT NULL DEFAULT 'LONG',     -- 'LONG' | 'SHORT'
  -- Batch B review: the flatten order placed when the mandatory stop could not be placed
  -- (exit_reason='protect_failed'). The reconciler settles the row's P&L from THIS order's fill,
  -- never from a look-alike order of another position. NULL = no flatten placed / legacy row.
  flatten_order_id TEXT,
  -- v2 Batch A: the ULID trace id of the alert that opened this position. Asynchronous events
  -- (fills, protective orders, exits, reconciler repairs) find their trace through this row.
  -- Index idx_positions_trace_id is created in db.ts INDEX_MIGRATIONS (after the column is
  -- ensured on old DBs), NOT here — an index on a not-yet-migrated column would fail boot.
  trace_id        TEXT,
  -- Wave 2 F1: the contract this position traded, frozen at entry. Every follow-up order (stop,
  -- target, flatten) is placed by (inst_exchange, inst_token) — never by re-resolving `symbol`,
  -- which after a futures roll maps to a different contract. EQ rows get today's resolver values
  -- at insert; pre-F1 rows stay NULL (legacy: follow-ups re-resolve the symbol as in v1).
  inst_kind          TEXT,                          -- 'EQ' | 'FUT'
  inst_underlying    TEXT,                          -- EQ: the symbol; FUT: e.g. 'NIFTY'
  inst_exchange      TEXT,                          -- 'NSE' | 'BSE' | 'NFO' | 'MCX' (MCX M1: representable, not tradeable)
  inst_token         TEXT,                          -- SmartAPI symboltoken
  inst_tradingsymbol TEXT,                          -- e.g. 'RELIANCE-EQ', 'NIFTY29DEC26FUT'
  inst_expiry        TEXT,                          -- FUT only, YYYY-MM-DD
  inst_lot_size      INTEGER,                       -- units per lot (EQ: 1)
  inst_tick_size     REAL,                          -- RUPEES (the scrip master stores paise)
  -- MCX M1 (03 §3.9): what the order quantity counts ('units' = lots x lot size | 'lots') and the
  -- rupees per 1.0 price move per unit of it (MCX: GOLDM 0.1, ZINC 1000 — the master's lotsize is not
  -- the multiplier). FUT only. NULL = 'units' / 1: every EQ and NFO row (the migration rewrites none).
  inst_qty_unit      TEXT,
  inst_point_value   REAL,
  -- Wave 2 R1b: the quantity the ENTRY ORDER asked for. `qty` is what is actually held once the
  -- position opens (a partial fill opens with the filled part and grows). NULL on old rows = qty.
  entry_qty          INTEGER,
  -- Wave 2 R1b: 'stale' = a protect_failed row the supervisor can no longer settle (its flatten is
  -- in a previous day's order book): audited once and then left for the operator, not re-logged.
  settle_state       TEXT,
  -- R1 review 2 (C1): when the supervisor first saw the broker FLAT on this open row. A row is
  -- closed as an external exit only on a SECOND consecutive flat pass (and corroborated).
  flat_seen_at       TEXT,
  -- R1 review (part 1, H1): when a leg was first seen missing from the book (re-armed only on a
  -- second consecutive miss, or a terminal status).
  leg_missing_at     TEXT,
  -- R1 re-verify N1(b): since when the broker has held this position with NO working stop. Past
  -- NAKED_MAX_MS the supervisor flattens it (never naked beats a stranded position).
  naked_since        TEXT,
  -- R1 last pass (G1b): what closing this row actually subtracted from the day's deployed capital
  -- (the close clamps at 0), so a re-open adds back exactly that.
  close_deployed_delta REAL,
  -- Wave 2 R2: the capital this position holds against the lane's cap (equity: notional). Written
  -- when the entry is RESERVED (qty x the LTP the gauntlet saw), re-written at the fill (qty x avg
  -- fill) and on a partial-fill growth. Deployed capital = SUM over the lane's pending + open rows,
  -- so a position carried overnight (CNC) still counts on the next day, and a pending entry
  -- counts before it fills (closes the concurrent-alert cap bypass, audit R12).
  capital_charge     REAL,
  -- Wave 2 R2: the alert_inbox row that opened this position (NULL for pre-R2 / orphan rows).
  inbox_id           INTEGER,
  -- Wave 2 R3b — our own end-of-day square-off of this (MIS) row: NULL (not started) |
  -- 'squaring' (written BEFORE its legs are cancelled: the supervisor must not re-arm them) |
  -- 'gave_up' (the attempts ran out: protection re-armed, P1) | 'done'. eod_attempts counts rounds.
  eod_state          TEXT,
  eod_attempts       INTEGER NOT NULL DEFAULT 0,
  -- F3 review HIGH-2: the stop gap-through watch — since when the LTP has been beyond the SL-L's
  -- trigger, how often its limit was repriced, and 'flattening' once it was cancelled for a flatten.
  stop_gap_seen_at   TEXT,
  stop_reprices      INTEGER NOT NULL DEFAULT 0,
  stop_gap_state     TEXT,
  -- F3 review round 3: gap flattens sent for this row (bounded), and the current escalation's F intent.
  stop_gap_flattens  INTEGER NOT NULL DEFAULT 0,
  stop_gap_flatten_intent INTEGER,
  -- Wave 2 F4: the entry's risk at the stop (₹; F2's daily risk budget counts it), an entry-price
  -- estimate for the pending row (the LTP the gauntlet sized it at), and the exit spec (points mode).
  risk_at_stop       REAL,
  entry_estimate     REAL,
  exit_mode          TEXT,
  sl_points          REAL,
  target_points      REAL,
  -- Trading rules v3: 'none' = a no-target row (only the stop is placed; target_price stays NULL).
  target_mode        TEXT,
  -- v3: the PURPOSE of the current square-off-style close (written with eod_state 'squaring'):
  -- 'signal_exit' (an EXIT alert) | 'reversal' (the close half of a reversal) | NULL (the EOD
  -- square-off). Its fill books exit_reason = this value (NULL → 'eod').
  exit_signal        TEXT,
  -- Equity order-type swap (Dec 2026): the equity order policy this row's ENTRY used ('limit_sll' |
  -- 'market_slm'). Every later order of the row (stop, target, re-arm, modify, flatten, square-off) is
  -- built with it, so switching settings.eq_order_policy never changes an order already working.
  -- NULL = a row from before the swap (all equity was market_slm) or a FUT row (always LIMIT / SL-L).
  order_policy       TEXT
);

-- Order ids are unique broker handles. Partial unique indexes (WHERE ... NOT NULL) turn a
-- hypothetical duplicate into a loud failure and make the hot-path lookups index-backed
-- (getByEntryOrderId / getOpenByProtectiveOrderId) instead of full scans.
-- R1 review: NOT unique — a duplicate id must never make recording an acknowledged order throw
-- (the leg would be live and untracked). Duplicates are P1-audited where ids are recorded.
CREATE INDEX IF NOT EXISTS idx_positions_entry_order_id_lookup  ON positions(entry_order_id)  WHERE entry_order_id  IS NOT NULL;
CREATE INDEX IF NOT EXISTS idx_positions_sl_order_id_lookup     ON positions(sl_order_id)     WHERE sl_order_id     IS NOT NULL;
CREATE INDEX IF NOT EXISTS idx_positions_target_order_id_lookup ON positions(target_order_id) WHERE target_order_id IS NOT NULL;

CREATE TABLE IF NOT EXISTS day_state (
  date              TEXT PRIMARY KEY,               -- YYYY-MM-DD
  realized_pnl      REAL    NOT NULL DEFAULT 0,
  deployed_capital  REAL    NOT NULL DEFAULT 0,
  trades_count      INTEGER NOT NULL DEFAULT 0,
  halted            INTEGER NOT NULL DEFAULT 0,     -- tripped by max_daily_loss
  capital_confirmed INTEGER NOT NULL DEFAULT 0,     -- today's total capital confirmed by user
  -- Phase 4: paper's day-state is isolated from live's. A paper halt does NOT halt live,
  -- and vice versa. Counters are bumped only by the matching mode's order manager path.
  paper_realized_pnl     REAL    NOT NULL DEFAULT 0,
  paper_deployed_capital REAL    NOT NULL DEFAULT 0,
  paper_trades_count     INTEGER NOT NULL DEFAULT 0,
  paper_halted           INTEGER NOT NULL DEFAULT 0,
  -- Wave 2 F4: the morning FUTURES margin budget (₹), confirmed with the capital; NULL = not confirmed today.
  fut_margin_budget REAL
);

-- Symbols stopped-out today -> blocked from re-entry (target exits do NOT add a row).
CREATE TABLE IF NOT EXISTS day_lockout (
  date   TEXT NOT NULL,
  symbol TEXT NOT NULL,
  PRIMARY KEY (date, symbol)
);

-- Wave 2 R2: the durable alert inbox (audit 05 §4.1). The webhook authenticates an alert, commits
-- ONE row here (with its audit row, in one transaction) and answers 200 "accepted" at once; a
-- serial worker then decides and places it. The UNIQUE idem_key (symbol:action:barTime) is the
-- dedup gate. A row is the source of truth for its alert across a crash or a restart.
--   state  received    committed by the webhook, not yet decided (or held: see held_reason)
--          processing  decided PLACE: the pending position + entry intent are committed and the
--                      broker call is in flight (or the process died during it). Resolved through
--                      the position's write-ahead `orders` intent, NEVER by re-deciding.
--          done        finished: decision SKIP (+ reason), or PLACE acknowledged (entry_order_id)
--          failed      PLACE, but the entry definitely never reached the broker
--          stale       older than MAX_ALERT_AGE_S when the worker reached it: no order
--   decision  PLACE | SKIP (NULL until decided). reason: the SKIP reason / failure reason.
CREATE TABLE IF NOT EXISTS alert_inbox (
  id             INTEGER PRIMARY KEY AUTOINCREMENT,
  trace_id       TEXT,
  idem_key       TEXT    NOT NULL,
  received_at    TEXT    NOT NULL,                  -- ISO, the injected clock
  received_us    INTEGER,                           -- epoch microseconds (trace clock)
  source_ip      TEXT,                              -- X-Forwarded-For first hop / X-Real-IP
  body           TEXT,                              -- the alert JSON, secret redacted
  symbol         TEXT,
  action         TEXT,
  bar_time       TEXT,
  price          REAL,
  strategy_id    TEXT,
  fired_at       TEXT,
  state          TEXT    NOT NULL DEFAULT 'received',
  decision       TEXT,
  reason         TEXT,
  mode           TEXT,
  position_id    INTEGER,
  entry_order_id TEXT,
  held_reason    TEXT,                              -- why a 'received' row is waiting (e.g. not ready)
  attempts       INTEGER NOT NULL DEFAULT 0,
  updated_at     TEXT    NOT NULL,
  -- R3a review: 1 once the entry was rejected at the gateway for its token and the row re-queued.
  auth_requeued  INTEGER NOT NULL DEFAULT 0,
  -- Trading rules v3: TradingView {{exchange}} of the chart (e.g. 'NSE'; 'NSE_DLY' = delayed → refused).
  exchange       TEXT
);
CREATE UNIQUE INDEX IF NOT EXISTS idx_alert_inbox_idem ON alert_inbox(idem_key);
CREATE INDEX IF NOT EXISTS idx_alert_inbox_open ON alert_inbox(state, id) WHERE state IN ('received', 'processing');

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
  latency_ms INTEGER,                               -- webhook handler latency (only on the final row of a webhook lifecycle)
  trace_id   TEXT                                   -- v2 Batch A: trace id of the flow that wrote the row (index in db.ts)
);

CREATE TABLE IF NOT EXISTS angel_session (
  id           INTEGER PRIMARY KEY CHECK (id = 1),
  jwt_token    TEXT,   -- access token
  feed_token   TEXT,   -- for the WebSocket market-data feed
  generated_at TEXT
);

-- Phase 4: paper-broker's own order book. PaperBroker persists every paper order here
-- (so a restart can resume tracking pending fills) and updates rows when LTP ticks cross
-- the trigger/limit. Live orders never appear in this table.
CREATE TABLE IF NOT EXISTS paper_orders (
  id            TEXT PRIMARY KEY,                    -- 'paper-<uuid>'
  symbol        TEXT NOT NULL,
  side          TEXT NOT NULL,                       -- 'BUY' | 'SELL'
  qty           INTEGER NOT NULL,
  type          TEXT NOT NULL,                       -- 'MARKET' | 'LIMIT' | 'STOPLOSS_MARKET' | 'STOPLOSS_LIMIT'
  product       TEXT NOT NULL,                       -- 'MIS' | 'CNC'
  trigger_price REAL,                                -- for STOPLOSS_*; else NULL
  limit_price   REAL,                                -- for LIMIT / STOPLOSS_LIMIT; else NULL
  status        TEXT NOT NULL DEFAULT 'open',        -- 'open' | 'complete' | 'cancelled' | 'lapsed' (F3: NFO DAY order past its session)
  fill_price    REAL,                                -- set on markFilled
  placed_at     TEXT NOT NULL,
  filled_at     TEXT,
  mode_at_place TEXT NOT NULL DEFAULT 'paper',       -- always 'paper' (stored for clarity)
  -- Wave 2 F1: the instrument key the spec carried (NULL for a legacy symbol-only spec).
  exchange      TEXT,
  symboltoken   TEXT,
  -- Wave 2 R1a: the spec's client ordertag, echoed on the paper order book and fill updates so
  -- the ordertag lookup path is exercised hermetically (index in db.ts INDEX_MIGRATIONS).
  ordertag      TEXT,
  -- Wave 2 F3: NFO (futures) orders only — NULL on equity orders, which behave exactly as before.
  -- The contract's tick (₹) and lot size from the spec's snapshot, the order's validity ('DAY'),
  -- its IST trade date (a DAY order lapses at that session's F&O close), and whether a LIMIT was
  -- already crossed when placed (1 = marketable: fills at the market, capped by its limit).
  tick_size     REAL,
  lot_size      INTEGER,
  validity      TEXT,
  trade_date    TEXT,
  marketable    INTEGER,
  -- F3 review MEDIUM-5: an SL-L whose trigger was hit (it then behaves as a LIMIT); NULL = not yet.
  triggered_at  TEXT
);

-- Wave 2 R1a: write-ahead order intents (audit 05 §4.2). One row per PHYSICAL order, committed
-- BEFORE the broker call, so an order whose REST outcome is lost (timeout, reset, crash between
-- POST and record) can be found again by its ordertag instead of being re-sent.
--   state  intent   committed, broker call in flight (or the process died during it)
--          placed   the broker acknowledged it (broker_order_id set) — or it was found by tag
--          failed   definitely not at the broker (a rejection, or proven absent after a lookup)
--          unknown  ambiguous outcome (timeout / reset / unreadable / 5xx) and not yet resolved
--   (R1b adds the working/filled/cancelled lifecycle via the adopt-first fill handler.)
CREATE TABLE IF NOT EXISTS orders (
  id                 INTEGER PRIMARY KEY AUTOINCREMENT,
  position_id        INTEGER,                       -- positions.id (the ordertag's id part)
  role               TEXT    NOT NULL,              -- E entry | S stop | T target | F flatten | Q square-off
  attempt            INTEGER NOT NULL DEFAULT 0,    -- 0 first placement; +1 per re-place of the leg
  ordertag           TEXT    NOT NULL,              -- 15 chars, see src/execution/ordertag.ts
  mode               TEXT    NOT NULL,              -- 'paper' | 'live' — the lane it was routed to
  symbol             TEXT    NOT NULL,
  inst_exchange      TEXT,                          -- the instrument key sent (NULL = legacy symbol spec)
  inst_token         TEXT,
  side               TEXT    NOT NULL,              -- BUY | SELL (this order's transaction side)
  position_side      TEXT    NOT NULL,              -- LONG | SHORT (the position it opens/protects)
  qty                INTEGER NOT NULL,
  kind               TEXT    NOT NULL,              -- MARKET | LIMIT | STOPLOSS_MARKET | STOPLOSS_LIMIT
  product            TEXT    NOT NULL,              -- MIS | CNC | NRML
  trigger_price      REAL,                          -- requested (raw, pre-tick-rounding)
  limit_price        REAL,
  state              TEXT    NOT NULL DEFAULT 'intent',
  broker_order_id    TEXT,
  error              TEXT,                          -- last broker error (failed / unknown)
  resolved_via       TEXT,                          -- how an unknown was settled: orderbook | tradebook | absent
  -- R1: a protective leg's CUMULATIVE executed quantity + average price (partial exit fills).
  filled_qty         INTEGER,
  avg_price          REAL,
  trace_id           TEXT,
  created_at         TEXT    NOT NULL,
  updated_at         TEXT    NOT NULL,
  -- F3 review HIGH-3: how often this working exit LIMIT (Q / F) was repriced, and when last.
  reprices           INTEGER NOT NULL DEFAULT 0,
  repriced_at        TEXT
);
CREATE UNIQUE INDEX IF NOT EXISTS idx_orders_ordertag ON orders(ordertag);
-- NOT unique on purpose: a constraint failure inside the commit that records an ACK would abort
-- the money path after the order is already live. Lookups take the newest row.
CREATE INDEX IF NOT EXISTS idx_orders_broker_order_id_lookup ON orders(broker_order_id) WHERE broker_order_id IS NOT NULL;
CREATE INDEX IF NOT EXISTS idx_orders_position ON orders(position_id, role, attempt);
CREATE INDEX IF NOT EXISTS idx_orders_open_state ON orders(state) WHERE state IN ('intent', 'unknown');

-- v2 Batch A: append-only high-resolution trace events. One row per stage mark. Written in
-- batches off the hot path by src/observability/trace.ts; pruned after TRACE_RETENTION_DAYS.
--   trace_id  ULID of the alert (or a fixed 'sys:*' id for feed/clock samples)
--   seq       process-wide monotonic tie-breaker for events in the same microsecond
--   ts_us     epoch microseconds (performance.timeOrigin + performance.now())
--   dur_us    monotonic µs since the previous mark on the same handle, or a measured value
--   attrs     small JSON attribute map (redacted)
CREATE TABLE IF NOT EXISTS trace_events (
  id       INTEGER PRIMARY KEY AUTOINCREMENT,
  trace_id TEXT    NOT NULL,
  seq      INTEGER NOT NULL,
  stage    TEXT    NOT NULL,
  ts_us    INTEGER NOT NULL,
  dur_us   INTEGER,
  attrs    TEXT
);
CREATE INDEX IF NOT EXISTS idx_trace_events_trace    ON trace_events(trace_id, ts_us, seq);
CREATE INDEX IF NOT EXISTS idx_trace_events_stage_ts ON trace_events(stage, ts_us);
CREATE INDEX IF NOT EXISTS idx_trace_events_ts       ON trace_events(ts_us);

-- Wave 2 R3b — the end-of-day square-off's run-once record, per IST date, lane and segment
-- (EQ / FUT). A restart reads it: 'done' is never re-run; 'running' resumes (the exit-capacity
-- guard and the square-off intents prevent a double sell); 'missed' = past Angel's cut-off with
-- positions open (Angel's RMS owns them; the supervisor books what it did); 'failed' = attempts
-- exhausted (P1, protection re-armed).
CREATE TABLE IF NOT EXISTS eod_run (
  date        TEXT    NOT NULL,
  lane        TEXT    NOT NULL,
  segment     TEXT    NOT NULL,
  state       TEXT    NOT NULL,
  rounds      INTEGER NOT NULL DEFAULT 0,
  started_at  TEXT,
  finished_at TEXT,
  detail      TEXT,
  PRIMARY KEY (date, lane, segment)
);

-- Wave 2 R4 — the notifier's state (src/notify). `audit_cursor`: the newest audit_log row already
-- handed to the notifier, held below any row whose message is not yet delivered (a restart re-reads
-- those). `notify_sent`: when each dedupe key (kind | symbol | position) was last DELIVERED, so a
-- restart neither re-sends a daily alert nor floods. `health_probe`: the health monitor's periodic
-- write probe (/health/live fails when the DB stops taking writes).
CREATE TABLE IF NOT EXISTS notify_state (
  id           INTEGER PRIMARY KEY CHECK (id = 1),
  audit_cursor INTEGER NOT NULL,
  updated_at   TEXT    NOT NULL
);

CREATE TABLE IF NOT EXISTS notify_sent (
  dedupe_key TEXT    PRIMARY KEY,
  sent_at_ms INTEGER NOT NULL
);

CREATE TABLE IF NOT EXISTS health_probe (
  id INTEGER PRIMARY KEY CHECK (id = 1),
  at TEXT    NOT NULL
);

-- MCX M1 — a SEGMENT halted for the rest of an IST day in one lane (fail-safe, scoped). Written when a
-- position closes with its P&L UNKNOWN because its MCX point value is missing: we cannot know whether
-- the daily loss limit was breached, so new entries in that lane's MCX segment stop for the day (P1
-- mcx_pnl_unknown_halt). The first such close is recorded; the IST date is the key (no reset needed).
CREATE TABLE IF NOT EXISTS segment_halt (
  date         TEXT    NOT NULL,                     -- IST YYYY-MM-DD
  lane         TEXT    NOT NULL,                     -- 'live' | 'paper'
  segment      TEXT    NOT NULL,                     -- 'MCX_FUT' (src/market/segment.ts)
  reason       TEXT    NOT NULL,                     -- 'mcx_pnl_unknown'
  position_id  INTEGER,                              -- the position whose close caused it
  at           TEXT    NOT NULL,
  PRIMARY KEY (date, lane, segment)
);
