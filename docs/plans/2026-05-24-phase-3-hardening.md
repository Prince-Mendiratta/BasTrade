# BasTrade Phase 3 — Hardening + Go-Live Readiness

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.
>
> **Prose only — no code in this plan** (matches the Phase 0–1 convention). Every task is strictly test-first.

**Goal:** Close the documented Phase 1 follow-ups, lift latency/observability to production-grade, and leave the bridge ready to paper-run and then ramp to small real size.

**Architecture:** No new architectural seams. Each item slots into the existing module the build already established (e.g. WSOrderUpdates plugs into `AngelBroker.emitOrderUpdate`; the periodic reconciler reuses `reconcileOnce`; varietyByOrderId persistence is just deriving from the columns that already exist).

**Tech Stack:** Bun + TypeScript (strict, `noUncheckedIndexedAccess`), `bun:sqlite`, `bun test`, `ws`. **All tests hermetic** — no real Angel One network calls; mock HTTP + mock WS via `Bun.serve` and an in-process `WebSocketServer`.

**Scope:** Two batches (G and H), each producing committed, tested code. Out of scope: a fancy metrics stack (Prometheus/Grafana — overkill for v1); a hosted log aggregator (use file-based structured logs you can `tail`/grep, ship later); F&O / shorting / averaging (still v1-locked-out).

**Phase 3 closes with the operator paper-run** (the README checklist). That's user action, not code, so this plan does not own it — but Batch H finishes with the observability pieces the operator actually needs while paper-trading (a clean structured-log stream + a `/api/metrics` snapshot).

---

# Batch G — Production glue (3 tasks)

### Task G.1 — Auto-connect LTP feed inside `POST /api/session`

**Files:**
- Modify: `src/server/session.ts` (the route handler), `src/bootstrap.ts` (expose `connectLtpFeed` and a "enabled subscriptions" helper to the route handler), `src/index.ts` (move the enabledSubscriptions helper into `bootstrap.ts` so the route reuses it).
- Test: `tests/integration/session.test.ts` (extend) or a new `tests/integration/session.feedConnect.test.ts`.

**Behavior:** After `generateSession(...)` succeeds and the tokens are persisted, the route also brings the LTP feed up for every enabled symbol. The connect is best-effort and non-blocking: a feed failure must NOT fail the session route (the operator still has a valid session; the engine fail-safes to `outside_price_band` if LTP is unavailable). Audit a clear row whether the feed connected or fell back to cold.

- [ ] **Step 1** — Write the failing test (hermetic): build the app via `wireApp` against an in-process mock SmartAPI HTTP + mock WS server; seed two enabled symbols in the DB; `POST /api/session` with valid credentials; assert (a) the route returns success, (b) the mock WS server received a subscribe with the two `symboltoken`s, (c) pushing a binary LTP tick on the mock makes `getLtp(symbol)` return the expected rupee value, (d) an audit row of type `decision` reason `ltp_feed_connected` is present.
- [ ] **Step 2** — Run, expect failure (route currently does not connect the feed).
- [ ] **Step 3** — Implement: lift the `enabledSubscriptions` helper from `index.ts` into `bootstrap.ts` and export it; pass the connector + resolver into `createApp` via `AppDeps`; the session route, on success, calls the connector with the current enabled subscriptions and audits the outcome. Existing boot-time auto-connect in `index.ts` keeps working for restarts.
- [ ] **Step 4** — Run, expect PASS.
- [ ] **Step 5** — Failure-path test: make the mock WS handshake reject (e.g. close the socket immediately); assert the route still returns 200 + an audit row reason `ltp_feed_failed` with the error string redacted. Implement until pass.
- [ ] **Step 6** — Commit: `feat(server): auto-connect LTP feed on /api/session (with audit + safe failure)`.

### Task G.2 — Swap REST `OrderPoller` for SmartAPI `WSOrderUpdates` push

**Files:**
- Create: `src/broker/orderUpdates.ts` (the new `WSOrderUpdates` client implementing the same downstream contract — emits via `AngelBroker.emitOrderUpdate`).
- Modify: `src/index.ts` (start the push client instead of the poller; keep the poller class as a documented fallback you can re-enable via env, do not delete the file).
- Test: `tests/integration/orderUpdates.test.ts`.

**Behavior:** Connect to `wss://tns.angelone.in/smart-order-update` (URL configurable via env, defaulting to that), header-auth (`x-client-code`, `Authorization: Bearer <jwt>`, `x-api-key`, `x-feed-token`), parse the **JSON text** messages (not binary — research §3), normalize each into the same `OrderUpdate { orderId, status, avgPrice? }` shape the poller emits, and call `broker.emitOrderUpdate(...)`. Reconnect + re-authenticate on drop. Stale-detection: if no message + no broker heartbeat for N seconds (e.g. 30s), force a reconnect.

- [ ] **Step 1** — Write the failing test against an in-process mock WS server: stand up the app via `wireApp`; start the push client; have the mock server accept the handshake (assert the required headers are present), then push a JSON message representing a FILLED order with `averageprice`; assert the system processes it (a `pending` position row gets promoted to `open` via the existing `handleOrderUpdate` path). Then a CANCELLED message; assert the existing OCO/cancel path runs. Then a REJECTED message; assert it audits without crashing.
- [ ] **Step 2** — Run, expect failure (no push client yet).
- [ ] **Step 3** — Implement the WS client + the JSON-message-to-OrderUpdate mapping (use the SmartAPI field names per research §3; **verify the exact field names against a live capture or community samples — note in the code if any field is assumed**). One-way state guard (same as the poller): never re-emit a terminal status.
- [ ] **Step 4** — Run, expect PASS.
- [ ] **Step 5** — Reconnect test: server drops the socket; client reconnects within a small backoff and reauthenticates; subsequent messages still drive `emitOrderUpdate`. Implement until pass.
- [ ] **Step 6** — Wire `index.ts` to start the push client when a session exists. Keep `OrderPoller` and add an `ANGEL_USE_ORDER_POLLER=1` env fallback to swap it back in (single-character production rollback if the push feed turns out flaky on day one).
- [ ] **Step 7** — Commit: `feat(broker): WSOrderUpdates push feed (poller kept as env-toggle fallback)`.

### Task G.3 — Periodic reconciler timer

**Files:**
- Create: `src/execution/reconcilerLoop.ts` (a small timer wrapper around the existing `reconcileOnce`).
- Modify: `src/index.ts` (start it at boot, stop on SIGINT/SIGTERM alongside the order-update client).
- Test: `tests/unit/reconcilerLoop.test.ts`.

**Behavior:** Run `reconcileOnce` on a configurable interval (default e.g. 5 min — far below the 1 req/s budget). Skip a tick if a previous reconcile is still in flight (no stacked runs). Log + audit each completion summary (rows touched). `stop()` halts cleanly.

- [ ] **Step 1** — Write the failing unit test against a small fake `reconcileOnce` counter: start the loop with `intervalMs: 20`, advance time / await a few ticks, assert it ran ~3 times; never stacked (set the fake to be slow on one tick, assert no overlap); `stop()` halts; subsequent ticks do not run.
- [ ] **Step 2** — Run, expect failure.
- [ ] **Step 3** — Implement the loop class with the same setInterval + `polling` flag pattern as `OrderPoller`; expose `start()`/`stop()`/`runOnce()` (for boot priming).
- [ ] **Step 4** — Run, expect PASS.
- [ ] **Step 5** — Wire into `index.ts` (start after boot; SIGINT/SIGTERM stops it). Confirm `bun test` still green.
- [ ] **Step 6** — Commit: `feat(execution): periodic reconciler loop`.

---

# Batch H — Durability, tests, latency, observability (4 tasks)

### Task H.1 — `varietyByOrderId` restart durability

**Files:**
- Modify: `src/broker/angel.ts` (remove the in-memory `varietyByOrderId` map; derive variety from the `positions` row by order id).
- Modify: `src/store/repositories.ts` (add `positionsRepo.findVarietyForOrderId(orderId)` returning `"STOPLOSS"` if the id is in the `sl_order_id` column of any row, else `"NORMAL"` — covers entry, target, and SL).
- Test: `tests/unit/angelBroker.varietyDurability.test.ts`.

**Behavior:** A restart loses no information. When `cancelOrder(orderId)` is called, AngelBroker looks the orderId up against the persisted columns (`entry_order_id`/`sl_order_id`/`target_order_id`) and uses `STOPLOSS` for SL rows, `NORMAL` otherwise.

- [ ] **Step 1** — Write the failing test: insert a pending position with a known `sl_order_id="x1"`; construct a fresh `AngelBroker` (no in-memory state); call `cancelOrder("x1")`; assert the SmartAPI payload sent to the mock has `variety: "STOPLOSS"`. Then insert another with `entry_order_id="e1"`; `cancelOrder("e1")`; assert `variety: "NORMAL"`. An unknown id defaults to `NORMAL` (logged WARN).
- [ ] **Step 2** — Run, expect failure (today the in-memory map is empty after construction → defaults to NORMAL).
- [ ] **Step 3** — Implement the repo helper + adapter change. Remove the in-memory map. Update any sites that wrote to it (likely just `placeStopLoss` / `placeTarget` / `placeMarketBuy`).
- [ ] **Step 4** — Run, expect PASS. Confirm the full suite stays green.
- [ ] **Step 5** — Commit: `fix(broker): persist-derived order variety (restart durable)`.

### Task H.2 — Instrument-master loader unit tests

**Files:**
- Test: `tests/unit/instrumentMaster.test.ts` (new).

**Behavior:** Cover the loader's three real branches: (a) fresh cache miss → fetch + write file + parse + return resolver, (b) cache hit within freshness window → no network call, (c) stale cache → re-fetch + overwrite. Plus malformed JSON → loud error (never returns a half-built resolver).

- [ ] **Step 1** — Write the failing tests using a temp directory for `cachePath` and a `Bun.serve` mock for the master URL. Cases: fresh-miss (asserts an HTTP call was made + the resolver works), within-freshness (precreate the cache, set the URL to a server that would 500; assert no call, resolver works), stale (precreate the cache with a mtime older than maxAge; assert a refetch happens), corrupt JSON on disk (precreate `{bad json` and a working server; assert the loader refetches + recovers OR throws if no URL — pick the strict behavior in the test).
- [ ] **Step 2** — Run, expect failure if any case isn't covered by the existing implementation; otherwise just record the green run.
- [ ] **Step 3** — If any case fails, harden the loader minimally (e.g. catch a JSON.parse error on the cache and treat as stale). Keep the implementation small; tests are the deliverable here.
- [ ] **Step 4** — Run, expect PASS.
- [ ] **Step 5** — Commit: `test(broker): instrument-master loader cache + corrupt-JSON behavior`.

### Task H.3 — Hot-path latency measurement + targeted tuning

**Files:**
- Modify: `src/server/webhook.ts` (record per-stage timing on the webhook handler — parse, secret check, idempotency insert, repo reads, decide, order placement; the existing audit log adds a `latencyMs` column or the timings go into the JSON payload).
- Modify: `src/store/schema.sql` (+ migration) to add a `latency_ms INTEGER` column on `audit_log` (additive — uses the existing migration mechanism).
- Modify: `src/server/dashboard.ts` to surface a rolling p50/p95 of recent webhook latency in `GET /api/status`.
- Test: `tests/integration/latency.test.ts`.

**Behavior:** Measure on every webhook. Surface p50/p95 over the last N (e.g. 100) entries to the dashboard. Optimize the obvious wins (e.g. batch the audit writes per webhook into one transaction; warm-cache `settingsRepo.get`/`symbolsRepo.get` lookups if profiling shows they dominate; ensure no allocation in the hot path that's not necessary). Target: end-to-end webhook handling under ~20ms in tests; flag if it exceeds.

- [ ] **Step 1** — Write the failing latency test: post a webhook against the in-process app + MockBroker; assert that an `audit_log` row exists with `latency_ms` set + finite; the dashboard's `/api/status` returns a `latencyP50` + `latencyP95` field after a few requests.
- [ ] **Step 2** — Run, expect failure (columns + fields not present yet).
- [ ] **Step 3** — Implement: schema column + migration; record start time at handler entry, write `latency_ms` on the final audit row of the webhook; in `/api/status`, compute p50/p95 from the last 100 webhook latency rows.
- [ ] **Step 4** — Run, expect PASS.
- [ ] **Step 5** — Profile the hot path: add a perf assertion (in a separate test) that 100 webhook POSTs against the in-process app + mock complete with p50 under ~25ms. If it fails, apply the obvious tuning (batch audit inserts, cache lookups). Document the result.
- [ ] **Step 6** — Commit: `feat(observability): webhook latency measurement + p50/p95 in status`.

### Task H.4 — Production observability: structured logs + metrics snapshot

**Files:**
- Create: `src/observability/logger.ts` (a tiny structured-log helper: one JSON line per event with `ts/level/event/...fields`, redacting known secrets), `src/observability/metrics.ts` (in-memory counters: webhooks total, webhooks by skip reason, orders placed, errors, current open positions, today's realized P&L, last reconcile timestamp). Both small, no new deps.
- Modify: `src/server/webhook.ts`, `src/server/dashboard.ts`, `src/execution/orderManager.ts`, `src/broker/feed.ts`, `src/broker/orderUpdates.ts`, `src/execution/reconciler.ts` to emit structured-log events at key transitions (replace any ad-hoc `console.log`). Add a gated `GET /api/metrics` route returning the counters as JSON (operator's "what is the bot doing?" snapshot).
- Test: `tests/integration/observability.test.ts`.

**Behavior:** No external system, no new deps. The output is a stream of JSON lines on stdout (operator can `tail -f` or pipe to a file) and a `/api/metrics` endpoint. **Never log secrets** — the logger redacts known sensitive field names (`secret`, `password`, `jwtToken`, `feedToken`, `totp`, `webhookSecret`).

- [ ] **Step 1** — Write the failing test: capture stdout while posting two webhooks (one PLACE, one SKIP duplicate) and force one order to fail; assert (a) a JSON-line per key event exists with the expected `event` names + redacted secrets, (b) `GET /api/metrics` returns the right counts after, (c) `webhookSecret` and any token never appears in the stdout capture.
- [ ] **Step 2** — Run, expect failure (no structured logger yet).
- [ ] **Step 3** — Implement the logger + the counters; replace existing `console.log`/`console.warn` calls in `index.ts` and the modules listed above; add `GET /api/metrics` (gated, like all `/api/*`).
- [ ] **Step 4** — Run, expect PASS. Confirm the full suite green + typecheck 0.
- [ ] **Step 5** — Commit: `feat(observability): structured logger + /api/metrics counters`.

---

## After Batch H

Phase 3 is code-complete. The remaining items are operator activities, fully documented in `README.md`'s **Paper-run checklist**:
1. Register IP `20.219.30.202` in the SmartAPI portal.
2. Fill `.env` (the dashboard + Angel + webhook secrets).
3. Deploy to Azure Central India.
4. Point one TradingView alert at `https://<host>/webhook` (Once Per Bar Close + the §5 JSON body).
5. Each morning: `Generate Session` + `Confirm Capital`.
6. Start with one low-volatility symbol at tiny qty.
7. Grow gradually after a few clean entry→exit round-trips.

The structured log + `/api/metrics` from H.4 are how the operator confirms during step 6 that everything is doing what the dashboard says it's doing.

## Explicitly out of scope (these are deferred)

- F&O, short-selling, exit-signals from TradingView, averaging/pyramiding, trailing stops (v1 locks).
- Phase 2 (backtest replay engine) — skipped by user decision.
- A hosted metrics stack (Prometheus/Grafana). `/api/metrics` + structured logs are the v1 surface; ship to an aggregator later if needed.
