# BasTrade Phase 4 — Paper / Analysis Mode

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.
>
> **Prose only — no code in this plan** (same convention as Phase 0–1, 3). Every task is strictly test-first.

**Goal:** Build a "paper mode" that runs the WHOLE live system end-to-end — real TradingView signals, real Angel One LTP feed, the same decision gauntlet, OCO, lockout, halt, reconciler — but routes orders to an in-process simulator instead of the broker. Configurable globally AND per-symbol (per-symbol overrides the global), with isolated state so paper P&L cannot pollute live P&L and vice versa. Adds a Reports tab to the dashboard for system-health and strategy-P&L analysis, with CSV export.

**Architectural principle:** the cleanest seam is the existing `Broker` port. We add a new `PaperBroker` that implements the same port; a thin `RoutingBroker` (also implementing the port) dispatches per-call to either `AngelBroker` or `PaperBroker` based on per-symbol mode (with a global override). The Decision Engine and OrderManager never know the difference — every guardrail still runs.

**Locked decisions (from design dialog):**
- **Binary mode** (per-symbol = paper OR live, never both), with a global toggle that forces everything to paper.
- **Strategy attribution:** the alert contract gains an OPTIONAL `strategyId` (string). Absent = "default" bucket.
- **Slippage:** configurable per-symbol "adverse tick offset" (default ₹0.05 = one tick). MARKET BUY fills at LTP + offset; MARKET SELL at LTP − offset; SL/target trigger ± offset on the wrong side.

**Out of scope (deferred to later phases):**
- "Shadow" mode (live + paper recording in parallel for the same symbol).
- Equity curve charts / drawdown plots (Reports v1 is tables + CSV; charts are v2).
- Backtest replay (Phase 2 was skipped; still skipped).
- Promote-on-threshold (e.g. "auto-promote to live after 20 paper trades + positive P&L over 5 days"). The promote-to-live UX is a confirmed manual action.

**Tech Stack:** Bun + TypeScript (strict, `noUncheckedIndexedAccess`), `bun:sqlite`, `bun test`. **All tests hermetic** — paper fills are driven by injected ticks against an in-process mock LtpSource; no real network anywhere.

---

# Batch I — Paper broker + per-symbol routing (4 tasks)

Goal of the batch: paper orders flow through the WHOLE engine and emit `OrderUpdate FILLED` events that drive the same `OrderManager.handleOrderUpdate` the live path uses. Per-symbol routing works. Paper state isolated from live state.

### Task I.1 — Schema + repo additions for mode + isolation

**Files:**
- Modify: `src/store/schema.sql`, `src/store/db.ts` (additive column migration), `src/store/repositories.ts` (new fields + repo methods).
- Test: `tests/unit/repositories.modeIsolation.test.ts`.

**Behavior:**
- Add `mode TEXT NOT NULL DEFAULT 'live'` (`'paper'` | `'live'`) to `positions` (every position is tagged with how it was routed).
- Add `paper_mode INTEGER NOT NULL DEFAULT 0` to `symbols` (`1` = paper, `0` = live; only meaningful when the symbol is enabled).
- Add `global_paper_mode INTEGER NOT NULL DEFAULT 1` to `settings` (default ON, fail-safe — first deploys paper-trade until the operator opts in to live).
- Add `paper_realized_pnl REAL NOT NULL DEFAULT 0`, `paper_deployed_capital REAL NOT NULL DEFAULT 0`, `paper_trades_count INTEGER NOT NULL DEFAULT 0`, `paper_halted INTEGER NOT NULL DEFAULT 0` to `day_state`. Paper's day-state is isolated from live's; a paper bad-day halt does not halt live and vice versa.
- Add `strategy_id TEXT` to `positions` (optional, set from the Signal when present).
- New table `paper_orders` (id, symbol, side BUY/SELL, qty, type MARKET/STOPLOSS_MARKET/LIMIT, product, trigger_price REAL nullable, limit_price REAL nullable, status open/complete/cancelled, fill_price REAL nullable, placed_at, filled_at). PaperBroker's source of truth. **Partial UNIQUE index** on a composite that prevents nonsense duplicates if needed (decide during implementation).
- Extend `positionsRepo`, `dayStateRepo`, `symbolsRepo`, `settingsRepo` typed accessors with the new columns. Add `paperOrdersRepo` (insert, listOpen, markFilled, markCancelled).

TDD covers: round-trip a paper position; round-trip a live position; the mode column's NOT NULL default; per-mode counters update independently in `day_state`; `symbolsRepo.get` returns `paperMode` and `enabled` together; the additive migration is no-op on a fresh DB and correctly adds columns on a pre-existing DB lacking them (mirrors prior migration tests).

`bun test` + `bun run typecheck` (0). **Commit:** `feat(store): mode column + paper-state isolation + paper_orders + strategy_id`.

### Task I.2 — `PaperBroker` (simulates orders against the real LTP feed)

**Files:**
- Create: `src/broker/paper.ts` (implements the `Broker` port).
- Modify: `src/broker/types.ts` if a small slippage-config type is helpful.
- Test: `tests/integration/paperBroker.test.ts`.

**Behavior:**
- Implements every `Broker` method: `placeMarketBuy`, `placeMarketSell`, `placeStopLoss`, `placeTarget`, `cancelOrder`, `getLtp`, `listOpenPositions`, `listOrders`, `onOrderUpdate`, `emitOrderUpdate`.
- **Real LTP source:** constructor takes the same `LtpSource` the live system uses (we share the live WebSocket feed; paper doesn't subscribe its own). `getLtp` delegates.
- **Fill simulation:**
  - **MARKET BUY** fills at the *next available* LTP tick + the configured adverse tick offset (so a real-money-like worse-than-LTP fill). MARKET SELL at LTP − offset.
  - **STOPLOSS_MARKET (SL-M):** fills when LTP crosses the trigger (LTP ≤ trigger for an SL on a long); fill price = trigger − offset (adverse).
  - **LIMIT (target):** fills when LTP crosses the limit price (LTP ≥ limit on a long target); fill price = limit + offset (also adverse — favouring the broker, not the trader).
  - Per-symbol slippage config: a tick offset (default ₹0.05). Stored on `symbols` (add `paper_slippage_ticks REAL DEFAULT 1` and read at fill time).
- **LTP tick → fill watcher:** subscribe to the `LtpSource` (an injected callback or polling read), iterate open paper orders for that symbol, fill any that the new LTP has crossed. For SL/target this is the entire mechanism.
- **Emit OrderUpdates:** on each fill, call `emitOrderUpdate({ orderId, status: "FILLED", avgPrice })` — same shape and seam the live AngelBroker uses, so `OrderManager.handleOrderUpdate` runs unchanged.
- **Persistence:** every paper order persists to `paper_orders` (so a restart can resume tracking in-flight ones); fills update both `paper_orders` and the `positions` row's protective columns.
- **EOD square-off:** at end of intraday window (~3:20 PM IST, configurable), force-fill all open paper INTRADAY positions at the current LTP. Mirrors what Angel does for live MIS.
- **Constructor deps:** `{ db, ltpSource, slippageTicks?: (symbol)=>number, now?: ()=>Date }`.

TDD against a stub `LtpSource`:
- A MARKET BUY emits a FILLED OrderUpdate with `avgPrice = ltp + slippage` shortly after placement.
- An SL placed at trigger 2475 (long): no fill at LTP 2490, no fill at LTP 2476; fill at LTP 2474 with `avgPrice = 2475 − offset`.
- A LIMIT (target) at 2550: no fill at 2540; fill at 2551 with `avgPrice = 2550 + offset`.
- `cancelOrder` on an open paper order → status `cancelled`; a subsequent LTP cross does NOT trigger a fill.
- One-shot guard: an SL that already filled does not re-emit if LTP crosses again.
- Restart simulation: persisted open paper orders are reloaded by a fresh `PaperBroker` and still get filled on the next tick.
- EOD: a 3:21 IST clock tick force-fills an open intraday paper position at current LTP, emits a `forced_eod` audit row, and OrderManager closes the position (`exit_reason='eod'`).

`bun test` + `bun run typecheck` (0). **Commit:** `feat(broker): PaperBroker (simulated fills on live LTP, isolated state)`.

### Task I.3 — `RoutingBroker` (per-symbol paper/live dispatch)

**Files:**
- Create: `src/broker/routing.ts` (implements the `Broker` port; holds an `AngelBroker` and a `PaperBroker`, dispatches per call).
- Test: `tests/integration/routingBroker.test.ts`.

**Behavior:**
- Per-call decision: look up the symbol in `symbolsRepo`; if `settings.global_paper_mode === 1` OR `symbol.paper_mode === 1`, dispatch to `PaperBroker`; else to `AngelBroker`.
- Methods that take a `symbol`: trivially route.
- Methods without a symbol (`listOrders`, `listOpenPositions`, `onOrderUpdate`, `cancelOrder` for an existing ID):
  - `listOrders` / `listOpenPositions`: merge results from BOTH brokers, tagged with mode.
  - `onOrderUpdate(handler)`: subscribe `handler` to BOTH brokers' emit streams.
  - `cancelOrder(orderId)`: look up the order's broker (`paper_orders` vs the live broker's tracking) and dispatch.
- **Mode change with open position:** reject (return a clear error / audit `mode_change_rejected_open_position`) if any open or pending position exists for that symbol. Operator must close all positions first.
- Constructor: `{ db, paper, live }`.

TDD:
- A symbol with `paper_mode=1` routes `placeMarketBuy` to PaperBroker; `paper_mode=0` routes to AngelBroker (assert via the mock).
- Global override: `global_paper_mode=1` + `paper_mode=0` → still paper.
- `listOpenPositions` merges entries from both brokers.
- `onOrderUpdate` receives events from both.
- Mode change attempt while open position exists → rejected.

`bun test` + `bun run typecheck` (0). **Commit:** `feat(broker): RoutingBroker (per-symbol paper/live dispatch + mode-change guard)`.

### Task I.4 — Wire RoutingBroker into bootstrap; default fresh DB to global paper mode

**Files:**
- Modify: `src/bootstrap.ts` (build `RoutingBroker` with `AngelBroker` + `PaperBroker` and pass it through where the broker is consumed); `src/index.ts` if any prod-path uses the broker directly.
- Modify: `tests/e2e/fullPipeline.test.ts` — extend the e2e to assert that with `global_paper_mode=1` (the default), a webhook places a PAPER order (no real SmartAPI placeOrder call), then a tick fills it, the OrderManager opens the position, and protective orders also route paper.

**Behavior:**
- `wireApp` constructs PaperBroker + AngelBroker + RoutingBroker; the RoutingBroker is what flows into `createApp`. AngelBroker is still constructed (needed for live data + WSOrderUpdates auth flow) but only invoked for symbols/global where mode = live.
- On a brand-new DB, `settings.global_paper_mode` defaults to `1` (`settingsRepo.ensureDefault` change). Operator must EXPLICITLY toggle global paper off to start placing live orders.

TDD via the e2e test (modified):
- Default global_paper_mode=1: webhook → PaperBroker received the BUY, AngelBroker received NO calls. After a simulated tick, position opens; SL+target route paper too. A duplicate alert is still rejected.
- Global toggle off + symbol paper_mode=0: webhook → AngelBroker received the BUY (existing e2e behavior). The existing assertions still pass.

`bun test` + `bun run typecheck` (0). **Commit:** `feat: wire RoutingBroker; default new DBs to global paper mode`.

---

# Batch J — Strategy attribution, paper-isolated guardrails, reports (5 tasks)

Goal of the batch: the alert contract gains optional `strategyId`; the gauntlet reads the correct per-mode counters (capital, halt) so paper and live never affect each other's risk caps; the dashboard exposes a Reports tab with system + strategy summaries and CSV export; promote-to-live UX is built with a confirm step and an audit row.

### Task J.1 — `strategyId` on the alert contract

**Files:**
- Modify: `src/engine/types.ts` (`Signal` gains `strategyId?: string`).
- Modify: `src/server/webhook.ts` — accept `strategyId` in the parsed JSON; pass through to OrderManager so it lands on `positions.strategy_id`.
- Modify: `docs/specs/design-spec.md` §5 — document the new optional field.
- Test: `tests/integration/strategyAttribution.test.ts`.

**Behavior:**
- Optional field in the JSON body; missing or empty → stored as `null` (interpreted in reports as "default").
- Length cap (e.g. ≤32 chars) + character-set sanity (alphanumeric + dash/underscore) — reject longer/malformed payloads with a clean 400.
- `positions.strategy_id` is set at insertion (the webhook passes it into the OrderManager and ultimately the repo).
- Idempotency key UNCHANGED — still `symbol + action + barTime`. Two different strategies firing on the same symbol/bar should be a configuration question, not silently both run; the second is `duplicate`.

TDD: alerts with and without `strategyId`; rejection of an over-long or malformed value; verifying the value flows to the persisted position.

`bun test` + `bun run typecheck` (0). **Commit:** `feat(engine): optional strategyId on the alert contract`.

### Task J.2 — Per-mode isolated gauntlet inputs (paper halt + capital don't touch live)

**Files:**
- Modify: `src/engine/types.ts` — `DayState` carries either the live or paper counters as `realizedPnl`/`deployedCapital`/`halted` already; we just need to pass the RIGHT pair based on the position's mode.
- Modify: `src/server/webhook.ts` — when assembling `decide()` inputs, pick the per-mode counters from `day_state` (paper vs live) based on the symbol's resolved mode (the same logic as the broker router).
- Modify: `src/execution/orderManager.ts` — on entry/exit/halt updates, mutate the per-mode columns, NOT the cross-mode ones. (e.g. a paper fill updates `paper_realized_pnl`, not `realized_pnl`.)
- Modify: `src/server/capital.ts` — `/api/capital` accepts an optional `mode` query/body parameter; default `live`; sets the corresponding `*_total_capital` (or in `settings`, a `paper_total_capital` separate from `total_capital`). Add the column in this task if it isn't already in I.1.
- Test: `tests/integration/perModeIsolation.test.ts`.

**Behavior:** a paper-only halt does NOT halt the live trading lane on the same day, and vice versa. A paper symbol's capital deployment does not count against live's `total_capital`. The `decide` gauntlet is unchanged in logic — it just receives the mode-correct day state.

TDD: trip the paper daily-loss halt → live symbol still trades; trip the live halt → paper still trades; paper capital does not show up in live's deployed total.

`bun test` + `bun run typecheck` (0). **Commit:** `feat(engine): per-mode isolated halt + capital accounting`.

### Task J.3 — Reports JSON API (system + strategy)

**Files:**
- Create: `src/server/reports.ts` (`handleReportsApi(req, deps)` for the new routes).
- Modify: `src/server/webhook.ts` — route `/api/reports/*` through the gated middleware.
- Modify: `src/store/repositories.ts` — add the read-only aggregation queries (`positionsRepo.summarize({from, to, mode, symbol, strategyId})` returning per-symbol/per-strategy aggregates; `auditRepo.skipReasonHistogram({from, to})`; etc.).
- Test: `tests/integration/reports.test.ts`.

**Behavior:**
- `GET /api/reports/system?from=&to=&mode=` → returns: webhooks total, webhooks by skip reason (histogram), orders placed by mode (paper vs live), errors total, average + p50/p95 webhook latency, reconnects total, time-halted-minutes (paper vs live), trades count, snapshot of current open positions.
- `GET /api/reports/strategy?from=&to=&mode=&symbol=&strategyId=` → returns rows of `{ symbol, strategyId, mode, trades, wins, losses, winRate, grossPnl, netPnl, avgWin, avgLoss, maxDrawdown, avgTimeInTradeSec, exposureRupees }`. Net P&L applies the simulated slippage on paper rows.
- Both routes support `?format=csv` — returns text/csv with a header row + one row per group; otherwise JSON.
- Gated like every `/api/*` route.

TDD: seed a small set of paper + live closed positions (a mix of wins and losses across two symbols and two `strategyId`s); call each endpoint; assert the aggregates are mathematically correct (win rate, gross/net P&L, drawdown), filters work, and CSV mode returns valid CSV with the expected header + row counts.

`bun test` + `bun run typecheck` (0). **Commit:** `feat(server): reports API (system + strategy P&L + CSV)`.

### Task J.4 — Dashboard Reports tab + promote-to-live confirm UX

**Files:**
- Modify: `src/dashboard/index.html` (add the Reports tab markup), `src/dashboard/app.js` (filters, fetch calls, table rendering, CSV download links), `src/dashboard/styles.css` (table styles, the prominent paper/live mode pill).
- Modify: `src/dashboard/app.js` Symbols tab — add a `mode` pill column showing paper/live; add a "Promote to Live" / "Switch to Paper" button per row; the live promotion requires a confirm modal with copy like "Switching `<symbol>` to LIVE will route the next entry signal to your real broker account. Proceed?".
- Modify: `src/server/dashboard.ts` — extend `POST /api/symbols/:symbol/mode` (audited; the mode-change-with-open-position guard from I.3 still applies).
- Test: `tests/e2e/dashboard.reports.test.ts`.

**Behavior:**
- Reports tab loads the system summary by default; tabs/segmented control to switch to Strategy view. Filters: date range, mode (all/paper/live), symbol, strategyId. CSV download button per panel.
- Symbols tab clearly marks paper vs live for each row; promote-to-live confirmation modal blocks accidental clicks; an audit row of type `decision` with reason `mode_changed:paper→live` (or vice versa) is appended.
- Global paper toggle in Settings tab is hard to miss (large warning banner when off: "LIVE mode armed for any symbol not flagged paper").

TDD (hermetic, no headless browser): assert the served HTML contains the new Reports tab + the mode pill + promote button; the JS references the new endpoints; the full API flow (filter changes, CSV download) round-trips.

`bun test` + `bun run typecheck` (0). **Commit:** `feat(dashboard): reports tab + promote-to-live confirm UX + paper/live pills`.

### Task J.5 — Documentation + paper-run runbook update

**Files:**
- Modify: `README.md` — replace the "Paper-run checklist" section with a richer "Paper → Live runbook":
  1. Deploy fresh → defaults to global paper mode ON.
  2. Operator generates session + confirms capital (same as before).
  3. Operator points TradingView alerts at `/webhook` with optional `strategyId`.
  4. System paper-trades for N days; operator watches the **Reports** tab.
  5. When confidence is built per symbol/strategy, operator opens Symbols → toggles that symbol to LIVE (confirm modal); next entry signal places a real order.
  6. **Going fully live** (rare/end-state): operator toggles the global paper off in Settings (extra-loud confirmation).
- Modify: `docs/specs/design-spec.md` — new short §17 "Paper / Analysis mode" summarising the seam (`Broker` port, `RoutingBroker`, per-symbol mode, paper-isolated day-state, reports).

**Behavior:** documentation only; no code or tests required beyond reading what changed.

`bun test` (still green, no new tests) + `bun run typecheck` (0). **Commit:** `docs: paper→live runbook + design-spec §17`.

---

## After Batch J

Phase 4 is code-complete. The system can be deployed against a real Angel One account in **paper mode by default**, run for as long as the operator wants, with daily reports showing both:

- **System health** (latency, skip-reason histogram, reconnects, halt-time, errors) — *"is the bridge doing what it should?"*
- **Strategy P&L** (per symbol, per `strategyId`, by mode) — *"are my strategies actually making money?"*

Promoting a single symbol/strategy to live is a one-click (confirmed) toggle. The operator never has to flip the entire system to live until they're ready; symbols graduate one at a time.

## Explicit non-goals

- Shadow mode (live + paper recording in parallel) — Phase 5 if desired.
- Equity-curve plots / drawdown charts — table + CSV is v1; charts later.
- Auto-promote (e.g. "after 20 paper trades and positive P&L over 5 days, switch to live") — that's policy, not code; operator decides.
- Backtest replay (Phase 2) — still skipped.
