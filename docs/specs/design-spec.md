# Auto-Order System — Technical Design Spec

**Date:** 23 May 2026 · **Status:** Draft for review · **Owner (tech):** Prince
**Companion doc:** trader decisions → `2026-05-23-auto-order-system-trading-review.md`

---

## 1. Goal

Place real orders on **Zerodha** automatically when **TradingView indicators** fire entry signals,
applying a configurable set of risk rules, and do it reliably, fast, and testably.

**In scope (v1):** equity long-only entries; server-managed stop-loss + target exits; per-symbol &
global configuration via a password-gated dashboard; daily Zerodha auth; full guardrails; an
execution-replay backtester.

**Out of scope (v1):** F&O, short-selling, exit signals from TradingView, averaging/pyramiding,
trailing stops, multi-user accounts.

---

## 2. Architecture

```
TradingView (entry-only, long)                BUN SERVER  (the brain)                 Zerodha
┌────────────────────────┐                ┌──────────────────────────────────┐
│ indicators fire alerts │  webhook       │ HTTP (Bun.serve)                   │
│ alert(secret,symbol,   │ ─────────────► │  POST /webhook ──┐                 │
│       price)           │  HTTPS:443     │  /api/* (dashboard)                │
└────────────────────────┘                │  /kite/callback  │                 │
                                           │                  ▼                 │
                              you ───────► │  ┌── DECISION ENGINE (pure) ──┐    │
                          (browser, auth)  │  │ rules→ PLACE | SKIP+reason │    │
                                           │  └─────────────┬─────────────┘    │
                                           │     live │            │ backtest  │
                                           │  ┌───────▼──────┐ ┌───▼────────┐  │
                                           │  │ Execution /  │ │ Replay /   │  │
                                           │  │ Order mgr ───┼─┼─► sim fills │  │
                                           │  └──────┬───────┘ └────────────┘  │
                                           │  Kite client (REST) ──────────────┼──► orders
                                           │  Kite ticker (WS) ◄───────────────┼─── live LTP
                                           │  Token mgr · Reconciler           │
                                           │  bun:sqlite (config/positions/log)│
                                           └────────────────────────────────────┘
```

## 3. Core principle — a pure Decision Engine

The heart of the system is a **pure function** (no I/O, no network, no wall clock):

```
decide(signal, marketCtx, config, openPositions, dayState) → Decision
  Decision = { type: "PLACE" | "SKIP", reason, order?, protective? }
```

It runs the full rule gauntlet and returns either an order intent or a skip-with-reason. Two thin
adapters wrap it:

- **Live adapter** — real webhook, real Kite, real clock, in-memory LTP from the ticker.
- **Backtest adapter** — historical signals + historical prices + simulated fills + virtual clock.

Because both feed the *same* engine, the backtest faithfully reflects live behaviour, the rules are
trivially unit-testable, and the hot path is pure in-memory work (→ low latency).

## 4. Components

1. **HTTP layer** (`Bun.serve`): `POST /webhook` (hot path), dashboard API routes, `GET /kite/callback`.
2. **Auth/session**: password login → signed session cookie guards the dashboard + config APIs. The
   webhook is guarded separately by a **shared secret** in the payload.
3. **Decision Engine** (pure): all rules + sizing/SL/target/band math (§7).
4. **Execution / Order manager**: places the entry order, on fill places protective SL + target, manages
   the OCO (one fills → cancel the other), records the position.
5. **State store** (`bun:sqlite`): config, open positions + their protective orders, day state, audit log.
6. **Token manager**: daily Kite login → store `access_token`; hot path checks validity.
7. **Kite ticker (WebSocket)**: subscribes to all allow-listed symbols so **LTP is in-memory** → the
   price-band check needs no REST round-trip (serves the latency goal).
8. **Reconciler**: on startup + periodically, sync our view of positions/orders against Zerodha's actual
   state (handles restarts, manual edits, the ~3:20 PM intraday square-off).
9. **Dashboard** (web UI) + **Backtest engine** (§9, §11).

## 5. The alert contract (TradingView → server)

Entry-only, long-only. Minimal by design (latency + simplicity):

```json
{
  "secret": "shared-secret",   // required — proves the alert is yours
  "symbol": "{{ticker}}",      // TradingView fills automatically
  "price":  {{close}},         // reference price for the band guard
  "action": "BUY"              // only BUY accepted in v1; anything else rejected
}
```

Everything else (qty, SL%, target%, band%, product) comes from per-symbol config — not the alert.

## 6. Trading rules (locked) → where each lives

| Rule | Value | Lives in |
|---|---|---|
| Instruments | Intraday (MIS) + Delivery (CNC), equity | per-symbol `product` |
| Symbol gate | approved list + per-symbol on/off | `symbols` table |
| Sizing | fixed shares per symbol | per-symbol `qty` |
| Stop-loss | fixed %, default **1%** | per-symbol `sl_pct` |
| Target | fixed %, **2%** | per-symbol `target_pct` |
| Exits | SL or target hit only (+ EOD square-off for MIS) | Execution/OCO |
| Direction | long only | engine constant |
| Positions | 1 per symbol + global max-open cap | `settings.max_open_positions` |
| Max loss/day | rupee amount → halt new entries | `settings.max_daily_loss` |
| Total capital | configurable (per day) | `settings.total_capital` |
| Price-band guard | per-symbol % floor/ceiling vs `price` | `band_lower_pct`, `band_upper_pct` |

## 7. The decision gauntlet (in order, on every webhook)

1. `secret` valid? → else **reject**
2. `action == BUY`? → else reject
3. symbol on allow-list **and** enabled? → else skip
4. kill-switch **armed**? → else skip
5. within trading-hours window? → else skip
6. not a duplicate (dedupe window)? → else skip
7. no existing open position for this symbol? → else skip
8. open-positions count < `max_open_positions`? → else skip
9. day not halted by `max_daily_loss`? → else skip
10. **price-band guard:** `floor = price·(1−band_lower%)`, `ceil = price·(1+band_upper%)`;
    in-memory LTP within `[floor, ceil]`? → else skip
11. capital check: `qty × LTP` fits remaining `total_capital`? → else skip
12. → **PLACE**: market BUY `qty` (`product`); on fill price `F`: place SL-M at `F·(1−sl%)` and
    LIMIT target at `F·(1+target%)` as an OCO pair. Persist position + orders.

Every step's outcome (place or skip + reason) is written to the audit log.

## 8. Data model (`bun:sqlite`)

- **symbols**: `symbol, enabled, product, qty, sl_pct, target_pct, band_lower_pct, band_upper_pct`
- **settings**: `kill_switch, max_open_positions, max_daily_loss, total_capital, trading_start, trading_end, dedupe_window_s, webhook_secret`
- **positions**: `id, symbol, qty, entry_price, entry_order_id, sl_order_id, target_order_id, status(open|closed), opened_at, closed_at, exit_reason, pnl`
- **day_state**: `date, realized_pnl, deployed_capital, trades_count, halted`
- **audit_log**: `ts, type(webhook|decision|order|error), payload, decision, reason`
- **kite_session**: `access_token, generated_at`

## 9. Dashboard (password-gated)

- **Home / Status**: token-valid indicator + **[Log in for today]**; **KILL-SWITCH**; today's orders / open positions / realized P&L vs daily-loss cap; market clock.
- **Symbols**: table of per-symbol config (all fields in §8 `symbols`) with add/remove + on/off toggles.
- **Positions & Log**: live open positions (+ their SL/target orders); append-only audit log with skip reasons.
- **Settings**: global `settings` fields + change password + Kite `api_key`/`secret`.
- **Setup helper**: live webhook URL + copy-paste alert JSON for TradingView.
- **Backtest**: run an execution replay over a date range; view trade log + P&L + stats.

## 10. Daily token flow

Dashboard **[Log in for today]** → redirect to Kite login → user does 2FA → Kite redirects to
`/kite/callback?request_token=…` → server exchanges it (with `api_secret`) for the day's `access_token`
→ store in `kite_session`. Hot path refuses to trade (and surfaces loudly) if the token is missing/expired.

## 11. Backtesting (both)

- **Strategy signals** — validated in **TradingView's Strategy Tester** on the Pine side. Requirement:
  the live indicator and its backtested form must be signal-for-signal identical (no repaint; alerts fire
  on the same bar logic that the backtest assumes).
- **Execution system** — a **replay engine** feeds historical signals + historical OHLC through the *same*
  Decision Engine and a simulated fill model (apply slippage assumptions, the band guard, caps, EOD
  square-off) → produces a trade log + P&L + stats. This is what tells us how the *rules* (not just the
  signals) would have performed.

## 12. Non-functional requirements

- **Latency**: pure in-memory decisioning; warm Kite REST client + warm ticker (LTP in memory, no quote
  round-trip); audit logging done async/after order submission; webhook handler does the minimum before
  firing the order. Target: webhook-receipt → order-submitted in tens of ms (network to Zerodha aside).
- **Testing** (build TDD):
  - *Unit* — Decision Engine rules, sizing, SL/target/band math, capital & loss caps.
  - *Integration* — webhook → engine → order flow against a mocked Kite client + real sqlite.
  - *End-to-end* — full pipeline (incl. dashboard + token flow) against Kite **sandbox/paper** or a mock Kite server.
- **Security**: webhook shared secret; session-cookie auth; secrets in env (never committed); allow-list
  gate; kill-switch; dedupe/idempotency on webhooks.
- **Reliability**: persist all state; reconcile against Zerodha on startup + periodically; graceful
  handling of missing token, partial fills, and rejected orders (logged + surfaced, never silently dropped).

## 13. Build phasing (walking skeleton first)

- **Phase 0 — skeleton**: one symbol, paper account, manual token; webhook → market BUY → SL+target → close. Prove the chain + hosting + HTTPS.
- **Phase 1 — brain + dashboard**: full config model, all guardrails (§7), kill-switch, audit log, daily token UI.
- **Phase 2 — backtest engine**: replay harness over the Decision Engine + sim fills.
- **Phase 3 — hardening**: latency tuning, reconciler, full e2e suite, then go-live on small size.

## 14. Assumptions & open items to confirm

1. **Order type** — proposing **market orders** for entry (the price-band guard provides the price
   protection a limit order would), **SL-M** for the stop, **LIMIT** for the target. *Confirm.*
2. **Re-entry after a stop-out same day** — v1 default: allowed if a fresh signal arrives and all caps
   pass (no special lockout). Optional per-symbol "cooldown after exit" could be added. *Confirm.*
3. **Dedupe window** — default ~5s; tune later. *Confirm.*
4. **"Total capital per day"** — interpreted as a configurable cap that's set/confirmed each morning.
   *Confirm whether it should auto-reset daily.*
5. **Hosting** — needs an always-on public-HTTPS host (Railway / Render / Fly / VPS); `cloudflared`/`ngrok`
   for local testing. *Pick one.*

## 15. Risks

- **Daily token** is a manual step (regulatory) — bot is dead until the morning login is done.
- **SEBI retail-algo grey zone** — treat as personal/paper tooling; keep size small; paper-test first.
- **Slippage / gaps** — market entries can fill away from `price`; the band guard mitigates but can't
  prevent gap-throughs of the stop. Model conservatively in the backtest.
