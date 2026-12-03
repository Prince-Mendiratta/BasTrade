# Auto-Order System — Technical Design Spec

**Date:** 23 May 2026 · **Status:** Design locked, pre-build · **Owner (tech):** Prince
**Companion doc:** trader decisions → `trading-decisions.md`

---

## 1. Goal

Place real orders on **Angel One (SmartAPI)** automatically when **TradingView indicators** fire entry
signals, applying a configurable set of risk rules, reliably, fast, and testably.

**In scope (v1):** equity long-only entries; server-managed stop-loss + target exits; per-symbol &
global configuration via a password-gated dashboard; daily SmartAPI session; full guardrails; an
execution-replay backtester.

**In scope since v2 (Batch B, decided by Prince 28 Nov 2026):** intraday (MIS) **short** entries.
`BUY` opens a long, `SELL` opens a short; each side is switched on per symbol (short defaults OFF).

**Out of scope:** F&O, delivery (CNC) short-selling, exit signals from TradingView, averaging/
pyramiding, trailing stops, multi-user accounts.

---

## 2. Architecture

```
TradingView (entry-only, long)                BUN SERVER  (the brain)              Angel One
┌────────────────────────┐                ┌──────────────────────────────────┐
│ indicators fire alerts │  webhook       │ HTTP (Bun.serve)                   │
│ alert(secret,symbol,   │ ─────────────► │  POST /webhook ──┐                 │
│       price,barTime)   │  HTTPS:443     │  /api/* (dashboard, /api/session)  │
└────────────────────────┘                │                  ▼                 │
                                           │  ┌── DECISION ENGINE (pure) ──┐    │
                              you ───────► │  │ rules→ PLACE | SKIP+reason │    │
                          (browser, auth)  │  └─────────────┬─────────────┘    │
                                           │     live │            │ backtest  │
                                           │  ┌───────▼──────┐ ┌───▼────────┐  │
                                           │  │ Execution /  │ │ Replay /   │  │
                                           │  │ Order mgr ───┼─┼─► sim fills │  │
                                           │  └──────┬───────┘ └────────────┘  │
                                           │  SmartAPI client (REST) ──────────┼──► orders
                                           │  SmartAPI WebSocket ◄─────────────┼─── live LTP
                                           │  Session mgr (TOTP) · Reconciler  │
                                           │  bun:sqlite (config/positions/log)│
                                           └────────────────────────────────────┘
```

## 3. Core principle — a pure Decision Engine

The heart of the system is a **pure function** (no I/O, no network, no wall clock):

```
decide(signal, marketCtx, config, openPositions, dayState) → Decision
  Decision = { type: "PLACE" | "SKIP", reason, order? }
```

It runs the full rule gauntlet (§7) and returns either an order intent or a skip-with-reason. Two thin
adapters wrap it:

- **Live adapter** — real webhook, real SmartAPI, real clock, in-memory LTP from the WebSocket feed.
- **Backtest adapter** — historical signals + historical prices + simulated fills + virtual clock.

Because both feed the *same* engine, the backtest faithfully reflects live behaviour, the rules are
trivially unit-testable, and the hot path is pure in-memory work (→ low latency).

## 4. Components

1. **HTTP layer** (`Bun.serve`): `POST /webhook` (hot path), dashboard API routes, `POST /api/session` (mint today's SmartAPI session).
2. **Auth/session**: password login → signed session cookie guards the dashboard + config APIs. The
   webhook is guarded separately by a **shared secret** in the payload.
3. **Decision Engine** (pure): all rules + sizing/SL/target/band math (§7).
4. **Execution / Order manager**: places the entry order (SmartAPI `placeOrder`, `producttype` INTRADAY/
   DELIVERY, `ordertype` MARKET), on fill places protective SL (STOPLOSS_MARKET) + target (LIMIT), manages
   the OCO (one fills → cancel the other), records the position. On a **stop-loss** fill it adds the symbol
   to today's lockout (§6 re-entry rule); a **target** fill does not.
5. **State store** (`bun:sqlite`): config, open positions + protective orders, day state, idempotency keys, audit log.
6. **Session manager**: daily SmartAPI login via `clientCode + MPIN + TOTP(secret)` → store `jwtToken`
   (access) + `feedToken`. TOTP is derived from a stored secret, so this is a one-click dashboard action
   (and could be scheduled). Hot path checks the token is valid before trading.
7. **SmartAPI WebSocket (feed)**: subscribes to all allow-listed symbols so **LTP is in-memory** → the
   price-band check needs no REST round-trip (serves the latency goal).
8. **Reconciler**: on startup + periodically, sync our view of positions/orders against Angel One's actual
   state (handles restarts, manual edits, the ~3:20 PM intraday square-off).
9. **Dashboard** (web UI) + **Backtest engine** (§9, §11).

## 5. The alert contract (TradingView → server)

Entry-only. Since v2 (Batch B) an alert opens **either** a long or a short. Minimal by design
(latency + simplicity):

```json
{
  "secret":     "shared-secret",   // required — proves the alert is yours
  "symbol":     "{{ticker}}",      // TradingView fills automatically
  "price":      {{close}},         // reference price for the band guard
  "barTime":    "{{time}}",        // signal bar time — the idempotency key component
  "action":     "BUY",             // BUY = open a LONG, SELL = open a SHORT (case-insensitive)
  "strategyId": "chained-lr",      // OPTIONAL (Phase 4 / Batch J.1) — string, [A-Za-z0-9_-]{1,32}
  "firedAt":    "{{timenow}}"      // OPTIONAL (v2 Batch A) — when TradingView fired the alert
}
```

- **`BUY` opens a LONG. `SELL` opens a SHORT.** `SELL` **never** means "close my long" —
  TradingView still never sends exits; the server manages every exit (stop, target, EOD).
- `action` is case-insensitive on the wire (`"sell"`, `" Sell "` → `SELL`). Anything other than
  BUY/SELL is skipped `bad_action`.
- While a position (either side) is open on the symbol, an alert for that symbol in **either**
  direction is skipped `position_exists`. An opposite alert never closes or reverses a position.
- Shorts are intraday (MIS) only; each side must be enabled on the symbol (`allowLong` /
  `allowShort`; short defaults OFF). See §7.

> ### ⚠️ Wire the INDICATOR's alert conditions — NEVER strategy order-fill alerts
>
> Create the TradingView alerts from the **indicator's alert conditions** (KK v9):
> **Condition 3 — BUY, breakout retest confirmed** (`"action":"BUY"`) and
> **Condition 4 — SELL, breakdown retest confirmed** (`"action":"SELL"`).
>
> **Never** wire a *strategy* "order fills" alert (`{{strategy.order.action}}`). A strategy's
> "sell" also fires when it **closes a long**, and BasTrade would read that as "open a SHORT" —
> an unintended short position the moment the strategy exits. (The reverse also holds: a
> strategy "buy" fires when it covers a short.)

### 5.1 The response contract (Wave 2 R2 — durable intake)

**HTTP 200 means "accepted and durable", not "placed".** The webhook authenticates the alert,
commits it to `alert_inbox` (one transaction with its audit row and idempotency key) and answers at
once; the serial alert worker then runs the gauntlet and places the entry (§7). TradingView ignores
the body and cancels after 3 s; it resends on any 5xx except 504 (up to 3 times), so:

| status | body | when | resend? |
|---|---|---|---|
| 200 | `{ok: true, accepted: true, id, traceId}` | stored; the worker will decide it | no |
| 200 | `{ok: true, accepted: false, duplicate: true, id, decision: "SKIP", reason: "duplicate"}` | the same `symbol:action:barTime` is already in the inbox | no |
| 400 | `{ok: false, error: "invalid_json" \| "invalid_strategy_id"}` | malformed; nothing stored | no |
| 401 | `{ok: false, error: "unauthorized"}` | wrong / missing secret (checked in constant time BEFORE anything is stored) | no |
| 413 | `{ok: false, error: "payload_too_large"}` | body over 16 KB | no |
| 503 | `{ok: false, error: "unavailable"}` | the DB or the settings row is unavailable; nothing stored | **yes (wanted)** |

A business outcome (any SKIP reason, a broker rejection) is never an HTTP error: it is recorded on
the inbox row (`GET /api/inbox`), in the audit log and on the alert's trace (`inbox.done`). Error
bodies are generic; broker text is never echoed. Nothing is written to the DB before the secret is verified: rejects are
counted in memory and audited as one coalesced row per reason per minute (review M1). `GET /health`
carries `ready` (the worker has started) and stays 200 while booting so intake keeps flowing. The decision a row gets, and the staleness rule
(`MAX_ALERT_AGE_S`, default 60 s, the trader's decision), are in docs/deploy/README.md.

Set the TradingView alert to **"Once Per Bar Close"** so it can't repeat-fire intrabar.
Everything else (qty, SL%, target%, band%, product, allowed sides) comes from per-symbol config —
not the alert.

**`strategyId` (optional, Phase 4)** — a free-form attribution tag the alert can include so the
Reports tab can group P&L per strategy. Validated at the webhook (length ≤ 32, regex `^[A-Za-z0-9_-]+$`).
Absent or empty → stored as `NULL` (rendered as "default" in reports). The idempotency key is
UNCHANGED (still `symbol+action+barTime`); two strategies firing on the same symbol/bar is a
configuration concern, not silently both run — the second is a `duplicate` skip.

**`firedAt` (optional, v2 Batch A)** — TradingView's `{{timenow}}` placeholder: the time the alert
fired, as an ISO-8601 UTC string (e.g. `"2026-05-23T04:30:00Z"`; an epoch-ms number is also accepted).
The server records it on the alert's trace and derives `tv.delivery` = (our receipt time − `firedAt`),
i.e. how long TradingView took to reach us. **`{{timenow}}` has only SECOND resolution** — it is
truncated to the whole second, so `tv.delivery` is only accurate to about ±1 s (it can even read
slightly negative). Use it to spot multi-second TradingView delays, never for sub-second tuning; our own
stages are timed in microseconds. It is **metadata only**: the decision engine ignores it, it is not part
of the idempotency key, and a missing or unparseable value is ignored (never rejected). Accepted shapes: an
ISO-8601 string with an explicit zone (`Z` or `±hh:mm`), or a 13-digit epoch-ms number/string, at most 40
characters. Anything else is flagged on the trace (`firedAtInvalid`) and not echoed. A computed delay beyond
±1 hour is treated as a wrong clock or a replayed alert, and no `tv.delivery` is recorded.

## 6. Trading rules (locked) → where each lives

| Rule | Value | Lives in |
|---|---|---|
| Instruments | Intraday (MIS→INTRADAY) + Delivery (CNC→DELIVERY), equity | per-symbol `product` |
| Symbol gate | approved list + per-symbol on/off | `symbols` table |
| Sizing | fixed shares per symbol | per-symbol `qty` |
| Stop-loss | fixed %, default **1%** | per-symbol `sl_pct` |
| Target | fixed %, **2%** | per-symbol `target_pct` |
| Order type | Equity (Dec 2026): marketable **LIMIT** entry, **SL-L** stop, LIMIT target, LIMIT flatten / square-off (`limit_sll`; v1's MARKET / SL-M kept as the `market_slm` rollback; `docs/runbooks/order-types.md`). Futures: LIMIT / SL-L. Chosen in ONE place | `src/execution/orderPolicy.ts` |
| Exits | SL or target hit only (+ EOD square-off for MIS) | Execution/OCO |
| Direction | `BUY` → long; `SELL` → short (MIS only); per-symbol `allow_long` (default on) / `allow_short` (default **off**) | engine + `symbols` |
| Short exits | stop = `F·(1+sl%)` (BUY SL-M), target = `F·(1−target%)` (BUY LIMIT), P&L = (entry − exit) × qty, EOD buys back | Execution/OCO |
| Re-entry | **locked out for the day after a stop-loss** exit — per symbol, **either side** (a stopped-out short blocks a long too); a target exit may re-enter | `day_lockout` |
| Positions | 1 per symbol (either side) + global max-open cap | `settings.max_open_positions` |
| Max loss/day | rupee amount → halt new entries | `settings.max_daily_loss` |
| Total capital | **re-confirmed each morning** before trading | `settings.total_capital` + `day_state.capital_confirmed` |
| Price-band guard | per-symbol % floor/ceiling vs `price` | `band_lower_pct`, `band_upper_pct` |
| Dedup | idempotency key = `symbol + action + barTime` | `idempotency` table |

## 7. The decision gauntlet (in order, on every alert)

Since Wave 2 R2 steps 1 and 3 run at the webhook (intake), the rest in the alert worker, which
also applies the staleness bound before step 2, holds live rows until R1's live readiness is met,
and derives `day.deployedCapital` from the lane's pending + open positions (their `capital_charge`).

1. `secret` valid? → else **reject** (401 at intake; nothing stored)
2. `action` is `BUY` or `SELL`? → else reject (`bad_action`)
3. **idempotency:** the `alert_inbox` row's UNIQUE key `symbol+action+barTime` (normalised action); already present? → skip (`duplicate`)
4. symbol on allow-list **and** enabled? → else skip (`symbol_not_allowed`)
   - 4a. `SELL` on a CNC symbol? → skip (`short_requires_mis`) — shorts are intraday only
   - 4b. this side enabled on the symbol (`allow_long` for BUY, `allow_short` for SELL)? → else skip (`side_not_allowed`)
5. symbol **not** stopped-out earlier today (either side)? → else skip (`stopped_out_today`)
6. today's capital **confirmed**? → else skip (`capital_not_confirmed`)
7. kill-switch **armed**? → else skip
8. within trading-hours window? → else skip
9. no existing open (or pending) position for this symbol, on **either** side? → else skip (`position_exists`)
10. open-positions count < `max_open_positions`? → else skip
11. day not halted by `max_daily_loss`? → else skip
12. **price-band guard:** `floor = price·(1−band_lower%)`, `ceil = price·(1+band_upper%)`; in-memory LTP within `[floor, ceil]`? → else skip
13. capital check: `qty × LTP` fits remaining `total_capital`? → else skip
14. → **PLACE**: entry `qty` (`product`) — BUY for a long, SELL for a short; on fill price `F`:
    - **long:** SELL SL-M at `F·(1−sl%)` and SELL LIMIT target at `F·(1+target%)` as an OCO pair;
    - **short:** BUY SL-M at `F·(1+sl%)` (tick-rounded down) and BUY LIMIT target at `F·(1−target%)` (tick-rounded up) as an OCO pair.
    Persist position (with its `side`) + orders. Order types come from the order-type policy
    (`src/execution/orderPolicy.ts`); a future switch to LIMIT / SL-Limit is a policy-only change.

Every step's outcome (place or skip + reason) is written to the audit log.

## 8. Data model (`bun:sqlite`)

- **symbols**: `symbol, enabled, product, qty, sl_pct, target_pct, band_lower_pct, band_upper_pct, allow_long (default 1), allow_short (default 0)`
- **settings**: `kill_switch, max_open_positions, max_daily_loss, total_capital, trading_start, trading_end, webhook_secret`
- **positions**: `id, symbol, side(LONG|SHORT, default LONG), qty, product, entry_price, sl_price, target_price, entry_order_id, sl_order_id, target_order_id, status(open|closed), opened_at, closed_at, exit_reason(stop_loss|target|eod|manual|protect_failed|unfilled), pnl, flatten_order_id` (the protect_failed row's own flatten; the reconciler settles by it). A position's stop / target / flatten always route to the position's persisted `mode`.
- **day_state**: `date, realized_pnl, deployed_capital, trades_count, halted, capital_confirmed`
- **day_lockout**: `date, symbol` (PK both) — symbols stopped-out today, blocked from re-entry
- **idempotency**: `key` (PK) `, ts` — processed signal keys (kept for rollback; since R2 the inbox is the dedup gate)
- **alert_inbox** (Wave 2 R2): `id, trace_id, idem_key (UNIQUE), received_at, source_ip, body (secret redacted), symbol, action, bar_time, price, strategy_id, fired_at, state(received|processing|done|failed|stale), decision, reason, mode, position_id, entry_order_id, held_reason, attempts` — the durable intake; a row is the source of truth for its alert across a crash or restart
- **positions.capital_charge / inbox_id** (Wave 2 R2): the capital the position holds against its lane's cap (equity: qty × reserved LTP, then qty × fill) and the inbox row that opened it
- **audit_log**: `ts, type(webhook|decision|order|error), payload, decision, reason`
- **angel_session**: `jwt_token, feed_token, generated_at`

### 8.1 SQLite durability (Wave 2 R1b — decided)

`openDb` sets `journal_mode=WAL`, `synchronous=FULL` and `busy_timeout=5000` on file DBs
(`src/store/db.ts`), and `closeDb` runs `PRAGMA wal_checkpoint(TRUNCATE)` on graceful shutdown.

| Setting (measured on the production VM, file DB) | one commit, median (p95) | `placeEntry`, median |
|---|---|---|
| rollback journal + FULL (before) | 12.6 ms | 25.1 ms |
| **WAL + FULL (chosen)** | **3.1 ms (5.2 ms)** | **6.7–7.0 ms** |
| WAL + NORMAL | 0.016 ms (0.025 ms) | 0.10 ms |

FULL is kept: the ~10–12 ms of pre-POST commits is negligible next to TradingView's ~4 s alert
delivery and Angel's REST latency; the R2 durable alert inbox requires fsync-durable commits
(with NORMAL a power cut could lose an alert after we already answered 200); and R2 folds the
3–4 pre-POST commits into one transaction per webhook. **R2 measured** (file DB, WAL + FULL): one
commit before the 200 (request → 200 median ≈ 3.3 ms), two before the entry POST (the intake + the
decide/reserve commit; receipt → entry ack median ≈ 8.5 ms vs ≈ 13 ms before). Backups must include `-wal`/`-shm` or use
`VACUUM INTO` (docs/deploy/README.md).

## 9. Dashboard (password-gated)

- **Home / Status**: session-valid indicator + **[Generate session]** (TOTP); **today's capital** confirm field; **KILL-SWITCH**; today's orders / open positions / realized P&L vs daily-loss cap; market clock.
- **Symbols**: table of per-symbol config (all fields in §8 `symbols`) with add/remove + on/off toggles.
- **Positions & Log**: live open positions (+ their SL/target orders); append-only audit log with skip reasons.
- **Settings**: global `settings` + change password + SmartAPI creds (`api_key`, `client_code`, `mpin`, `totp_secret`).
- **Setup helper**: live webhook URL + copy-paste alert JSON for TradingView.
- **Backtest**: run an execution replay over a date range; view trade log + P&L + stats.

## 10. Daily session flow (SmartAPI / TOTP)

Dashboard **[Generate session]** → server builds the current `TOTP` from the stored secret → calls
SmartAPI `generateSession(client_code, mpin, totp)` → stores `jwtToken` (access) + `feedToken` in
`angel_session`, opens the WebSocket feed. No browser redirect (unlike Kite). Token expires at midnight,
so this runs each morning; it can be a button or a scheduled job. Hot path refuses to trade (and surfaces
loudly) if the session is missing/expired or today's capital is unconfirmed.

## 11. Backtesting (both)

- **Strategy signals** — validated in **TradingView's Strategy Tester** on the Pine side. Requirement:
  the live indicator and its backtested form must be signal-for-signal identical (no repaint; alerts fire
  on the same bar logic that the backtest assumes).
- **Execution system** — a **replay engine** feeds historical signals + historical OHLC through the *same*
  Decision Engine and a simulated fill model (apply slippage assumptions, the band guard, caps, lockout,
  EOD square-off) → produces a trade log + P&L + stats. This is what tells us how the *rules* (not just
  the signals) would have performed.

## 12. Non-functional requirements

- **Latency**: pure in-memory decisioning; warm SmartAPI REST client + warm WebSocket feed (LTP in memory,
  no quote round-trip); audit logging done async/after order submission; webhook handler does the minimum
  before firing. Target: webhook-receipt → order-submitted in tens of ms (network to Angel One aside).
- **Testing** (build TDD):
  - *Unit* — Decision Engine rules, sizing, SL/target/band math, idempotency, lockout, capital & loss caps.
  - *Integration* — webhook → engine → order flow against a mocked SmartAPI client + real sqlite.
  - *End-to-end* — full pipeline (incl. dashboard + session flow) against a mock SmartAPI server (paper).
- **Security**: webhook shared secret; session-cookie auth; secrets in env (never committed); allow-list
  gate; kill-switch; idempotency on webhooks.
- **Reliability**: persist all state; reconcile against Angel One on startup + periodically; graceful
  handling of missing session, partial fills, and rejected orders (logged + surfaced, never silently dropped).
- **Observability (v2 Batch A)**: every alert gets a microsecond-resolution trace — see §18.

## 13. Build phasing (walking skeleton first)

- **Phase 0 — skeleton**: one symbol, paper/mock; manual session; webhook → MARKET BUY → SL+target → close. Prove the chain + Azure host + HTTPS + SmartAPI auth + WebSocket LTP. **Verify `smartapi-javascript` runs under Bun** (fall back to lean `fetch` + native WebSocket if not).
- **Phase 1 — brain + dashboard**: full config model, all guardrails (§7), kill-switch, idempotency, lockout, daily capital confirm, audit log, session UI.
- **Phase 2 — backtest engine**: replay harness over the Decision Engine + sim fills.
- **Phase 3 — hardening**: latency tuning, reconciler, full e2e suite, then go-live on small size.

## 14. Decisions (all resolved)

1. **Order type** — MARKET entry (the price-band guard is the price protection), SL-M stop, LIMIT target. ✅
   **Superseded Dec 2026:** NSE refuses algo MARKET orders, so equity defaults to a marketable LIMIT entry
   + SL-L stop (`limit_sll`), with MARKET / SL-M kept as the `market_slm` rollback
   (`docs/runbooks/order-types.md`).
2. **Re-entry** — locked out for the rest of the day after a **stop-loss** exit; a **target** exit may re-enter. ✅
3. **Dedup** — proper **idempotency key** (`symbol+action+barTime`) with a UNIQUE sqlite insert + "Once Per Bar Close" alerts; not a time window. ✅
4. **Total capital** — **re-confirmed each morning** (entries blocked until confirmed). ✅
5. **Hosting** — **Azure, Central India**, static IP **`20.219.30.202`** (register this IP in SmartAPI → My Profile → My APIs). ✅
6. **Broker** — **Angel One SmartAPI** (§16). ✅

## 15. Risks

- **Daily session** — token expires at midnight; the morning session-generate must run before trading. TOTP makes it automatable, but verify Angel One's current SEBI-compliance requirements in Phase 0.
- **Static IP** — order placement requires the registered IP (`20.219.30.202`); orders from other IPs are rejected.
- **SEBI retail-algo framework** — treat as personal/paper tooling; keep size small; paper-test first.
- **Slippage / gaps** — MARKET entries can fill away from `price`; the band guard mitigates but can't
  prevent gap-throughs of the stop. Model conservatively in the backtest.

## 16. Broker decision — Angel One SmartAPI (confirmed)

Chosen over Zerodha / Sharekhan / Nuvama / Globe Capital (the user holds all). Decisive factors: **free**
(no monthly API fee, vs Kite's ₹500/mo for data), an **official Node client** (`smartapi-javascript`),
and full capability at our scale. Zerodha's edges (official *TypeScript* client, larger community) didn't
outweigh free + adequate, and **static IP is now required on both** (SEBI), so there's no hosting penalty.

- **Auth:** TOTP-based `generateSession(client_code, mpin, totp)` → `jwtToken` + `feedToken`. Scriptable; no OAuth redirect (§10).
- **Products:** `INTRADAY` ≈ MIS, `DELIVERY` ≈ CNC. **Order types:** `MARKET`, `STOPLOSS_MARKET` (stop), `LIMIT` (target).
- **Symbols:** SmartAPI uses a numeric `symboltoken` + `tradingsymbol` + `exchange` (NSE) — the adapter maps from the published instrument master.
- **Limits:** ~20 orders/sec; WebSocket ~1000 instruments (far beyond our few symbols).
- **Isolation:** the broker lives behind `src/broker/`, so it stays swappable (Zerodha also has an official client if we ever want redundancy).
- **Implementation decision — lean path, NOT the SDK (Batch C, 2026-05-23):** we removed `smartapi-javascript` and built against it directly. The adapter (`src/broker/`) is a lean `fetch`-based REST client (`smartApiRest.ts`) + a `ws`-based WebSocket feed (`feed.ts`) parsing binary LTP ticks with `binary-parser` (`wsTick.ts`). Why the SDK was dropped: (1) its WebSocketV2 URL is hardcoded → not pointable at a mock for hermetic tests; (2) it resolves public/local IP + MAC on construct via `public-ip`/`address` (network side-effects that can hang in a sandbox); (3) it ships no TypeScript types; and (4) its axios interceptor resolves BOTH success and business errors (HTTP 200 with `status:false`) to `response.data` and never throws — so callers must inspect the `{status, errorcode}` envelope themselves anyway, which our REST client now does (throwing a typed `BrokerError`). Bun risk de-risked: `ws` custom handshake headers (SmartAPI's header auth — Bun's native WebSocket cannot set these) and `binary-parser` codegen both verified working under Bun 1.3.6 against an in-process mock WS server.
- **Tick rounding (requirement):** the Angel adapter (Task 1.4) MUST round all order prices (SL/target/limit) to the ₹0.05 equity tick before submission; add a `roundToTick` helper. Angel One rejects or silently rounds off-tick prices, so raw float math from the SL/target % computation cannot go straight to the broker.

## 17. Paper / Analysis mode (Phase 4)

The whole engine — decision gauntlet, OCO, lockout, halt, reconciler — runs against real
TradingView alerts and the real Angel One LTP feed in **paper mode**: orders go to an
in-process simulator instead of the broker. The seam is the existing `Broker` port (`src/broker/`):
a new `PaperBroker` implements every method, and a thin `RoutingBroker` (also implementing
the port) dispatches each call to either `AngelBroker` or `PaperBroker` based on per-symbol
mode (with a global override).

- **Configurable globally + per-symbol.** `settings.global_paper_mode` is the override (ON by
  default on a fresh DB — fail-safe). `symbols.paper_mode` is the per-symbol flag (only
  consulted when the global is OFF). Flip a symbol from the dashboard's Symbols tab; the
  guard rejects a flip while an active position is open.
- **Isolated day-state.** `day_state` carries TWO sets of counters: live (`realized_pnl`,
  `deployed_capital`, `trades_count`, `halted`) and paper (`paper_*`). The webhook resolves
  each symbol's mode once and feeds `decide()` the matching pair; OrderManager writes to the
  matching pair on fills and exits. A paper bad-day halt does NOT halt the live lane and
  vice versa, and paper capital does not eat into live's budget.
- **Paper fill model (never kinder than the market; Batch B).** MARKET fills at LTP ± one
  adverse slippage step. A SL-M stop fills at the worse of trigger and LTP, plus adverse slippage
  (gap-aware: long `min(trigger, LTP) − slip`, short `max(trigger, LTP) + slip`). A LIMIT target
  fills **at its limit**, never better. EOD square-off force-fills the open protective order at
  LTP and is booked `exit_reason = eod` with **no lockout**. The OCO sibling is cancelled and is
  never reported as filled. Long = sell out, short = buy back.
- **Strategy attribution.** The alert contract gains an OPTIONAL `strategyId` field
  (`[A-Za-z0-9_-]{1,32}`) persisted on `positions.strategy_id`. The Reports tab groups
  closed P&L by `(symbol, strategy_id, mode)`. Absent = "default" bucket.
- **Reports endpoints.** `GET /api/reports/system` (operator health: webhooks total + skip
  histogram, orders placed by mode, latency p50/p95, open-positions snapshot) and
  `GET /api/reports/strategy` (per-group trades, wins, win rate, gross/net P&L, avg win/loss,
  drawdown). Both gated by the dashboard session cookie and both support `?format=csv` for
  spreadsheet export.

## 18. Observability — per-alert tracing (v2 Batch A)

**One trace per alert.** The webhook mints a sortable ULID trace id at receipt and returns it in the
`x-trace-id` response header. The id is stamped on the position row (`positions.trace_id`), every audit
row (`audit_log.trace_id`) and every log line (`traceId`) of the flow. Orders link to the trace through
the position (entry/SL/target order ids), and every broker mark carries its `orderId`. Asynchronous events
(fills, protective orders, exits, reconciler repairs) resume the trace by looking up the order's position.
Propagation uses `AsyncLocalStorage` (`src/observability/traceContext.ts`), so call sites stay thin.

**Clock.** Timestamps are epoch microseconds = `performance.timeOrigin + performance.now()`; durations
come from the monotonic timer only. NTP health (`timedatectl show`, `chronyc tracking`) is checked at boot
and hourly and recorded as `clock.health` on the `sys:clock` trace; it fails soft if the tools are missing.
Because the tracer clock is anchored at process start, each check also records `driftUs` (wall clock minus
tracer clock) and warns (`clock_drift`) above 5 ms: an NTP step after boot biases trace timestamps by that
much until the next restart.

**Stages.** Request path (R2): `webhook.received → webhook.parsed (+ tv.delivery) → secret.checked →
inbox.committed → webhook.response (+ webhook.total)`; the response mark's decision is `ACCEPTED`. The
alert worker resumes the SAME trace id: `inbox.picked → session.gate → engine.inputs (+ ltp.tick_age) →
decide.start → decide.end → order.intent → broker.sent → broker.ack|broker.error → position.pending →
inbox.done` (`inbox.held` while a row waits; `inbox.done` carries the decision, which the trace list's
outcome reads). `decide()` stays pure: the marks bracket it in the worker. Broker marks sit at the `Broker.placeOrder(spec)` call
sites in `orderManager.ts` (entry, stop, target, flatten) and carry the spec's `purpose`, order `side`,
`positionSide`, `kind` and `mode`; `webhook.parsed` and every `position.*` mark carry `side` (LONG/SHORT),
so a trace shows long vs short at a glance. Async: `order.update` (at socket-receipt time;
`+ order.exchange_lag` when the payload has an exchange time, second resolution), `protect.sl.*`,
`protect.target.*`, `position.opened`, `oco.cancel.*`, `position.closed`, `flatten.*`, `reconcile.repair`.
The feed samples `feed.tick_lag` (receipt vs exchange stamp) every Nth tick onto `sys:feed`.
`dur_us` is the monotonic time since the previous mark on the same handle, or for measure stages
(`tv.delivery`, `ltp.tick_age`, `webhook.total`, `order.exchange_lag`, `feed.tick_lag`) the measured value.

**Recording never blocks.** A mark is a clock read plus an array push. Events are batch-flushed into the
append-only `trace_events` table (`trace_id, seq, stage, ts_us, dur_us, attrs`) by a timer, or by a
deferred flush when the buffer fills; nothing is awaited on the webhook path. The buffer is bounded:
overflow drops and counts events. SIGTERM flushes. Attrs are redacted at flush time; each event is
serialised on its own, so one unserialisable value skips only that event (`badEvents`), and flush errors
are logged as `trace_flush_error` at most once a minute. `mark()` never throws into the code it observes. Measured overhead:
about 2 µs per alert (budget: well under 100 µs; enforced by `tests/integration/trace.overhead.test.ts`).

**Read API** (core session auth): `GET /api/traces/:id` (ordered timeline with `sinceStartUs` /
`sincePrevUs`, plus linked audit rows and the position), `GET /api/traces?limit=N` (recent alert traces with
handler/decide/broker/to-fill/fill-to-protected durations and the outcome), and `GET /api/metrics?window=S`,
which adds `traces.stages` (count/p50/p95/p99/max per stage, default 24 h, clamped 60 s–30 d),
`traces.rows` / `traces.truncated` (at most 50 000 newest rows are read), `traces.recorder`
(buffered/dropped/flushed/flushErrors/badEvents) and `clock`. By default the percentiles exclude `sys:*` traces and
rejected alerts (`bad_secret`, `invalid_json`, `invalid_strategy_id`); `?include=system,rejected` opts in.

**Retention and config.** `TRACE_RETENTION_DAYS` (30; pruned daily at 16:00 IST, and at boot only when
boot is outside 09:00–16:00 IST), `TRACE_FLUSH_INTERVAL_MS`
(250), `TRACE_BUFFER_MAX` (10 000), `FEED_TICK_SAMPLE_EVERY` (100; 0 disables), `CLOCK_CHECK_INTERVAL_MS`
(3 600 000).
