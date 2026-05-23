# BasTrade Build Plan — Phases 0 & 1

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development (recommended) or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.
>
> **Note:** by request, this plan contains **no code** — tests and implementations are described behaviorally. Each task is still strictly test-first (write the failing test, watch it fail, implement minimally, watch it pass, commit). Follow `docs/specs/design-spec.md` and `src/engine/types.ts` + `src/store/schema.sql` as the source of truth for exact shapes.

**Goal:** Build a paper-tradeable automated bridge that turns TradingView entry alerts into Angel One (SmartAPI) orders, applying the locked risk rules, controlled by a password-gated dashboard.

**Architecture:** A pure Decision Engine (no I/O) at the core, wrapped by a live adapter. Webhook → engine → order manager → broker port. SQLite (`bun:sqlite`) holds all state. The broker is a swappable port with a Mock implementation (for tests) and an Angel One implementation (live). Warm WebSocket LTP feeds the price-band guard.

**Tech Stack:** Bun + TypeScript (strict), `bun:sqlite`, `bun test`, `smartapi-javascript`, native `Bun.serve` + WebSocket.

**Scope:** Phase 0 (walking skeleton on a Mock broker) + Phase 1 (full engine, Angel One adapter, dashboard). Phases 2–3 are separate plans.

---

## File Structure

**Create:**
- `src/broker/types.ts` — the `Broker` port interface + order/position result shapes. The seam that keeps the broker swappable.
- `src/broker/mock.ts` — `MockBroker` implementing `Broker`: records calls, returns deterministic simulated fills. Used by all tests and Phase-0 wiring.
- `src/broker/angel.ts` — `AngelBroker` implementing `Broker` via `smartapi-javascript` (REST): maps `MIS→INTRADAY`/`CNC→DELIVERY`, `MARKET`/`STOPLOSS_MARKET`/`LIMIT`, resolves `symboltoken`.
- `src/broker/feed.ts` — SmartAPI WebSocket subscriber; maintains an in-memory `symbol → ltp` map; exposes a `getLtp(symbol)` read.
- `src/broker/session.ts` — TOTP-based `generateSession` flow; persists/loads `angel_session`.
- `src/store/db.ts` — opens `bun:sqlite`, applies `schema.sql`, exposes the DB handle.
- `src/store/repositories.ts` — typed accessors grouped per table: `symbolsRepo`, `settingsRepo`, `positionsRepo`, `dayStateRepo`, `lockoutRepo`, `idempotencyRepo`, `auditRepo`.
- `src/engine/decide.ts` — the pure `decide(...)` function (signature from `types.ts`) implementing the §7 gauntlet + sizing/SL/target/band math.
- `src/execution/orderManager.ts` — turns a `PLACE` decision into live orders: entry → on-fill protective SL + target, OCO management, position persistence, lockout-on-stop-loss.
- `src/execution/reconciler.ts` — startup/periodic sync of our positions/orders against the broker.
- `src/server/webhook.ts` — `POST /webhook` handler: parse, secret-check, idempotency, build engine inputs, call `decide`, hand `PLACE` to the order manager, audit.
- `src/server/auth.ts` — password login + signed session cookie middleware.
- `src/server/session.ts` — `POST /api/session` (mint SmartAPI session) + `POST /api/capital` (confirm today's capital).
- `src/server/dashboard.ts` — dashboard JSON API (symbols CRUD, settings, status, kill-switch, positions, log).
- `src/dashboard/` — static UI (HTML/CSS/JS) for the six dashboard sections.
- `tests/unit/`, `tests/integration/`, `tests/e2e/` — test homes.

**Modify:**
- `src/index.ts` — wire routes (webhook, auth, session, dashboard) and start the feed/reconciler.
- `src/store/schema.sql` — already authored; only touch if a task needs a new column.

**Already done (do not recreate):** `src/config.ts`, `src/engine/types.ts`, `src/store/schema.sql`.

---

# PHASE 0 — Walking Skeleton (Mock broker, one symbol, end-to-end)

Goal of the phase: a single webhook produces an entry + protective orders against the **Mock broker** and a persisted position — proving the whole chain, host, and HTTPS before any real-money concerns.

### Task 0.1: Bootstrap & dependency spike

**Files:**
- Test: `tests/unit/bootstrap.test.ts`
- Modify: none

- [ ] **Step 1: Write a failing smoke test.** A test that imports `config` from `src/config.ts` and asserts `config.port` is a number, and asserts `Bun.serve` exists. (Confirms the toolchain runs.)
- [ ] **Step 2: Run it, expect failure** only if deps aren't installed. Run `bun install`, then `bun test tests/unit/bootstrap.test.ts`. Expect PASS.
- [ ] **Step 3: Dependency spike.** In a throwaway scratch test, import `smartapi-javascript` and instantiate its main class with a dummy key. Run it under Bun. Record the outcome in `docs/specs/design-spec.md` §16 (works / needs polyfill / fall back to `fetch`). Delete the scratch test.
- [ ] **Step 4: Confirm health endpoint.** Start `bun run dev`, curl `http://localhost:8080/health`, expect the JSON `{ ok: true }`. Stop the server.
- [ ] **Step 5: Commit.** Message: `chore: confirm Bun toolchain + smartapi-javascript compatibility`.

### Task 0.2: SQLite store initialization

**Files:**
- Create: `src/store/db.ts`
- Test: `tests/unit/db.test.ts`

- [ ] **Step 1: Write the failing test.** A test that opens an in-memory DB via the (not-yet-written) `openDb` helper, then queries sqlite's table list and asserts all eight tables from `schema.sql` exist (`symbols, settings, positions, day_state, day_lockout, idempotency, audit_log, angel_session`).
- [ ] **Step 2: Run it, expect failure** — `openDb` undefined.
- [ ] **Step 3: Implement minimally.** `db.ts` exports `openDb(path)` that creates a `bun:sqlite` Database and executes the contents of `schema.sql`. Support an in-memory path for tests.
- [ ] **Step 4: Run it, expect PASS.**
- [ ] **Step 5: Commit.** `feat(store): sqlite init + schema apply`.

### Task 0.3: Broker port + Mock broker

**Files:**
- Create: `src/broker/types.ts`, `src/broker/mock.ts`
- Test: `tests/unit/mockBroker.test.ts`

- [ ] **Step 1: Define the port (no test yet — it's a type).** `Broker` interface methods: `placeMarketBuy(symbol, qty, product)`, `placeStopLoss(symbol, qty, triggerPrice, product)`, `placeTarget(symbol, qty, limitPrice, product)`, `cancelOrder(orderId)`, `getLtp(symbol)`, `listOpenPositions()`. Each returns a typed result (order id / ltp / position list). Document each in a comment.
- [ ] **Step 2: Write the failing test for MockBroker.** Assert that calling `placeMarketBuy` returns a unique order id, records the call, and that a configurable `setLtp(symbol, price)` makes `getLtp` return that price.
- [ ] **Step 3: Run it, expect failure** — `MockBroker` undefined.
- [ ] **Step 4: Implement MockBroker.** In-memory: stores placed orders with incrementing ids, a settable LTP map, and a way for tests to mark an order "filled" at a price.
- [ ] **Step 5: Run it, expect PASS.**
- [ ] **Step 6: Commit.** `feat(broker): broker port + mock implementation`.

### Task 0.4: Minimal decision (skeleton path)

**Files:**
- Create: `src/engine/decide.ts`
- Test: `tests/unit/decide.skeleton.test.ts`

- [ ] **Step 1: Write failing tests** for three behaviors only (full gauntlet comes in Phase 1): (a) wrong `secret` → SKIP `bad_secret`; (b) `action` other than `BUY` → SKIP `bad_action`; (c) an enabled, allow-listed symbol with valid secret/action → PLACE with an `OrderIntent` carrying the symbol, the configured `qty`, `product`, and the `slPct`/`targetPct`.
- [ ] **Step 2: Run, expect failure** — `decide` undefined.
- [ ] **Step 3: Implement the minimal `decide`** covering only those three branches; return PLACE for the happy path. Leave a clear comment that the remaining gauntlet steps land in Task 1.2.
- [ ] **Step 4: Run, expect PASS.**
- [ ] **Step 5: Commit.** `feat(engine): minimal decision path (secret/action/place)`.

### Task 0.5: Order manager — entry + protective OCO (against Mock)

**Files:**
- Create: `src/execution/orderManager.ts`
- Test: `tests/integration/orderManager.test.ts`

- [ ] **Step 1: Write the failing test** (using MockBroker + in-memory DB): given a PLACE `OrderIntent`, the order manager (1) calls `placeMarketBuy`; (2) when the test marks that order filled at price F, it places a stop-loss at `F·(1−slPct)` and a target at `F·(1+targetPct)`; (3) writes one `positions` row with status `open` and the three order ids.
- [ ] **Step 2: Run, expect failure** — order manager undefined.
- [ ] **Step 3: Implement minimally** the entry→fill→protective sequence and the position persistence, using the Broker port and `positionsRepo`.
- [ ] **Step 4: Run, expect PASS.**
- [ ] **Step 5: Commit.** `feat(execution): entry + protective OCO placement`.

### Task 0.6: Webhook wired end-to-end (skeleton)

**Files:**
- Create: `src/server/webhook.ts`
- Modify: `src/index.ts`
- Test: `tests/integration/webhook.skeleton.test.ts`

- [ ] **Step 1: Write the failing integration test.** Build the app with MockBroker + in-memory DB and one enabled symbol in `symbols`. POST a valid alert body to `/webhook`. Assert: the Mock received a `placeMarketBuy` for that symbol/qty, and (after simulating the fill) an `audit_log` row of type `order` exists.
- [ ] **Step 2: Run, expect failure** — route not handled.
- [ ] **Step 3: Implement the webhook handler** to parse the body, call `decide`, and on PLACE invoke the order manager; write audit rows for the decision. Wire it into `src/index.ts`.
- [ ] **Step 4: Run, expect PASS.**
- [ ] **Step 5: Manual smoke.** Start `bun run dev`, POST a sample alert with `curl`, observe the audit log / mock behavior. Document the curl invocation in `README.md` under a "Local smoke test" note.
- [ ] **Step 6: Commit.** `feat(server): end-to-end webhook skeleton on mock broker`.

**End of Phase 0:** a single alert flows webhook → decision → mock entry → protective orders → persisted position. Tag/commit as the skeleton baseline.

---

# PHASE 1 — Full Brain, Angel One Adapter, Dashboard

### Task 1.1: Store repositories

**Files:**
- Create: `src/store/repositories.ts`
- Test: `tests/unit/repositories.test.ts`

- [ ] **Step 1: Write failing tests** for each repo's round-trip: insert/read a symbol config; read/update settings (single row); upsert today's `day_state` and toggle `capital_confirmed`/`halted`; add and query a `day_lockout` row; insert an idempotency key and detect a duplicate; append and read `audit_log`; create an open position and mark it closed with a reason + pnl.
- [ ] **Step 2: Run, expect failure** — repos undefined.
- [ ] **Step 3: Implement the repositories** as thin typed wrappers over prepared statements, one group per table, matching the shapes in `types.ts` and `schema.sql`.
- [ ] **Step 4: Run, expect PASS.**
- [ ] **Step 5: Commit.** `feat(store): typed repositories for all tables`.

### Task 1.2: Full decision-engine gauntlet

**Files:**
- Modify: `src/engine/decide.ts`
- Test: `tests/unit/decide.gauntlet.test.ts`

- [ ] **Step 1: Write failing tests, one per gauntlet rule** (§7), each asserting the correct SKIP reason in isolation: `symbol_not_allowed` (unlisted/disabled), `stopped_out_today` (symbol in lockout), `capital_not_confirmed`, `kill_switch_off`, `outside_hours` (clock injected), `position_exists`, `max_positions`, `daily_loss_halt`, `outside_price_band` (LTP below floor and above ceiling — two cases), `insufficient_capital`. Plus happy-path PLACE when all pass. Plus math tests: fixed `qty`, SL price = `F·(1−slPct)`, target = `F·(1+targetPct)`, band floor/ceiling computation.
- [ ] **Step 2: Run, expect failures** for the not-yet-implemented branches.
- [ ] **Step 3: Implement the full gauntlet** in `decide`, in the exact order of §7, returning the first failing reason. Keep it pure (all inputs are arguments; the clock is `market.now`).
- [ ] **Step 4: Run, expect PASS.**
- [ ] **Step 5: Commit.** `feat(engine): complete decision gauntlet + sizing/SL/target math`.

### Task 1.3: Idempotency gate in the webhook

**Files:**
- Modify: `src/server/webhook.ts`
- Test: `tests/integration/idempotency.test.ts`

- [ ] **Step 1: Write the failing test.** POST the same alert (same `symbol+action+barTime`) twice. Assert the first results in an order and the second is skipped with reason `duplicate`, and only one position exists.
- [ ] **Step 2: Run, expect failure** — duplicate currently re-processes.
- [ ] **Step 3: Implement** the idempotency-key build (`symbol+action+barTime`) and an atomic insert via `idempotencyRepo`; on conflict, short-circuit to a `duplicate` audit + skip, before any broker call.
- [ ] **Step 4: Run, expect PASS.**
- [ ] **Step 5: Commit.** `feat(server): idempotency-key dedup on webhook`.

### Task 1.4: Angel One broker adapter (REST)

**Files:**
- Create: `src/broker/angel.ts`
- Test: `tests/integration/angelBroker.test.ts` (against a mock SmartAPI HTTP server, not the real API)

- [ ] **Step 1: Write failing tests** that stand up a local mock HTTP server mimicking SmartAPI's order endpoints, then assert `AngelBroker.placeMarketBuy` sends the correct payload (`producttype` INTRADAY for MIS / DELIVERY for CNC, `ordertype` MARKET, `transactiontype` BUY, `exchange` NSE, resolved `symboltoken`, `quantity`), and that `placeStopLoss` sends `STOPLOSS_MARKET` and `placeTarget` sends `LIMIT`.
- [ ] **Step 2: Run, expect failure** — `AngelBroker` undefined.
- [ ] **Step 3: Implement `AngelBroker`** against the `Broker` port using `smartapi-javascript` (or the `fetch` fallback decided in 0.1), including a `symboltoken` lookup loaded from the instrument master file (cached on startup).
- [ ] **Step 4: Run, expect PASS.**
- [ ] **Step 5: Commit.** `feat(broker): Angel One SmartAPI adapter`.

### Task 1.5: SmartAPI session (TOTP)

**Files:**
- Create: `src/broker/session.ts`, `src/server/session.ts`
- Modify: `src/index.ts`
- Test: `tests/integration/session.test.ts`

- [ ] **Step 1: Write failing tests.** (a) Given a known TOTP secret, the session module produces a valid 6-digit TOTP (verify against a known vector). (b) `POST /api/session` calls the mock SmartAPI `generateSession`, stores `jwt_token`+`feed_token` in `angel_session`, and returns success. (c) The webhook refuses to trade (skip + audit) when no valid session exists.
- [ ] **Step 2: Run, expect failure.**
- [ ] **Step 3: Implement** TOTP derivation from the stored secret, the `generateSession` call + persistence, and a session-validity check used by the hot path.
- [ ] **Step 4: Run, expect PASS.**
- [ ] **Step 5: Commit.** `feat(broker): TOTP daily session + /api/session route`.

### Task 1.6: WebSocket feed (warm LTP)

**Files:**
- Create: `src/broker/feed.ts`
- Modify: `src/index.ts`
- Test: `tests/integration/feed.test.ts`

- [ ] **Step 1: Write the failing test** against a mock WebSocket server: on subscribe to a symbol, an incoming tick updates the in-memory map so `getLtp(symbol)` returns the latest price; a stale/missing LTP is reported as such (so the band guard can skip rather than use a bad price).
- [ ] **Step 2: Run, expect failure.**
- [ ] **Step 3: Implement** the feed: connect with the `feed_token`, subscribe to all enabled symbols, maintain `symbol → {ltp, ts}`, reconnect on drop.
- [ ] **Step 4: Run, expect PASS.**
- [ ] **Step 5: Commit.** `feat(broker): warm WebSocket LTP feed`.

### Task 1.7: Exit lifecycle, OCO, and stop-loss lockout

**Files:**
- Modify: `src/execution/orderManager.ts`
- Test: `tests/integration/exitLifecycle.test.ts`

- [ ] **Step 1: Write failing tests** (MockBroker order updates): (a) when the **stop-loss** order fills → position closed with `exit_reason=stop_loss`, the target order is cancelled, realized pnl recorded, and the symbol is added to today's `day_lockout`; (b) when the **target** fills → closed with `exit_reason=target`, stop cancelled, pnl recorded, and **no** lockout row added; (c) day-level realized pnl crossing `max_daily_loss` sets `day_state.halted`.
- [ ] **Step 2: Run, expect failure.**
- [ ] **Step 3: Implement** the order-update handling, OCO cancellation, pnl/day-state updates, and the stop-loss-only lockout (per the locked re-entry rule).
- [ ] **Step 4: Run, expect PASS.**
- [ ] **Step 5: Commit.** `feat(execution): exit lifecycle, OCO, stop-loss day-lockout`.

### Task 1.8: Daily capital confirm + day rollover

**Files:**
- Create: `src/server/session.ts` capital handler (extend), or `src/server/capital.ts`
- Test: `tests/integration/capital.test.ts`

- [ ] **Step 1: Write failing tests.** (a) `POST /api/capital` sets today's `total_capital` and `capital_confirmed=true`. (b) On a new date, `day_state` rolls over: `capital_confirmed` resets to false, lockouts cleared, counters zeroed. (c) The gauntlet skips with `capital_not_confirmed` until confirmed.
- [ ] **Step 2: Run, expect failure.**
- [ ] **Step 3: Implement** the capital-confirm route and the day-rollover logic (a "ensure today's day_state" helper called on each webhook/startup).
- [ ] **Step 4: Run, expect PASS.**
- [ ] **Step 5: Commit.** `feat(server): daily capital confirmation + day rollover`.

### Task 1.9: Auth + dashboard API

**Files:**
- Create: `src/server/auth.ts`, `src/server/dashboard.ts`
- Modify: `src/index.ts`
- Test: `tests/integration/dashboard.test.ts`

- [ ] **Step 1: Write failing tests.** (a) Unauthenticated requests to `/api/*` (except the webhook) are rejected; a correct password login sets a session cookie that then grants access. (b) Symbols CRUD round-trips through the API. (c) Settings update persists. (d) The kill-switch toggle flips `settings.kill_switch`. (e) A status endpoint returns session-valid, capital-confirmed, kill-switch state, open positions count, and today's pnl.
- [ ] **Step 2: Run, expect failure.**
- [ ] **Step 3: Implement** password+signed-cookie auth middleware and the dashboard JSON API routes over the repositories.
- [ ] **Step 4: Run, expect PASS.**
- [ ] **Step 5: Commit.** `feat(server): auth + dashboard JSON API`.

### Task 1.10: Dashboard UI (static)

**Files:**
- Create: `src/dashboard/` (index page + the six sections), served by `src/index.ts`
- Test: `tests/e2e/dashboard.ui.test.ts` (drive the served pages headlessly; assert key controls render and call the right endpoints)

- [ ] **Step 1: Write a failing e2e test** that loads the dashboard, logs in, and asserts: the Home shows the kill-switch + capital-confirm + generate-session controls; the Symbols page lists a seeded symbol; toggling enable calls the API.
- [ ] **Step 2: Run, expect failure** — pages not served.
- [ ] **Step 3: Implement** the static UI for the six sections (Home/Status, Symbols, Positions & Log, Settings, Setup helper, Backtest placeholder) wired to the dashboard API. Keep it simple and server-rendered or a small vanilla SPA.
- [ ] **Step 4: Run, expect PASS.**
- [ ] **Step 5: Commit.** `feat(dashboard): static UI for all sections`.

### Task 1.11: Startup reconciler

**Files:**
- Create: `src/execution/reconciler.ts`
- Modify: `src/index.ts`
- Test: `tests/integration/reconciler.test.ts`

- [ ] **Step 1: Write the failing test.** Given DB positions that disagree with the (mock) broker's reported positions/orders, the reconciler resolves them: positions the broker no longer shows are marked closed (reason `eod`/`manual`), and an audit row records each correction.
- [ ] **Step 2: Run, expect failure.**
- [ ] **Step 3: Implement** the reconcile pass and call it on startup (and expose it for a periodic timer).
- [ ] **Step 4: Run, expect PASS.**
- [ ] **Step 5: Commit.** `feat(execution): startup reconciler`.

### Task 1.12: Full wiring + e2e on a mock SmartAPI server

**Files:**
- Modify: `src/index.ts`
- Test: `tests/e2e/fullPipeline.test.ts`

- [ ] **Step 1: Write the failing e2e test.** Stand up the whole app against a mock SmartAPI HTTP+WebSocket server: generate a session, confirm capital, arm the kill-switch, push a tick so LTP is in-band, POST an alert → assert a real (mocked) order is placed, protective orders follow on fill, the position appears in the dashboard status, and a duplicate alert is ignored.
- [ ] **Step 2: Run, expect failure** until wiring is complete.
- [ ] **Step 3: Implement** the remaining wiring in `src/index.ts` (feed start, reconciler on boot, all routes) so the e2e passes.
- [ ] **Step 4: Run the full suite** (`bun test`) and confirm unit + integration + e2e all pass.
- [ ] **Step 5: Paper-run checklist.** Document in `README.md` the go-live-on-paper steps: register IP `20.219.30.202`, fill `.env`, deploy to Azure, point a TradingView alert (Once Per Bar Close) at the webhook, confirm one round-trip on a single low-risk symbol with tiny qty.
- [ ] **Step 6: Commit.** `feat: full pipeline wired + e2e green`.

**End of Phase 1:** a complete, password-controlled, guard-railed system that paper-trades a configured symbol list end-to-end against Angel One.

---

## Out of scope (separate plans)

- **Phase 2 — Backtest replay engine:** the backtest adapter around `decide` + a simulated fill model over historical OHLC (`docs/specs/design-spec.md` §11). Planned after Phase 1.
- **Phase 3 — Hardening & go-live:** latency tuning/measurement, periodic reconciler, broader e2e, monitoring/alerts, then live on small size.
- **Pine signal side:** adding `alert()`/webhook JSON + Strategy-Tester parity to the indicators in `pine/` — tracked separately.
