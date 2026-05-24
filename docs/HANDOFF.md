# BasTrade — Orchestrator Handoff

**Last session ended:** 24 May 2026.
**Read this BEFORE doing anything else.** You are taking over as the orchestrator of this build from the prior session's agent. You start with zero conversation history with Prince. Everything you need is in this repo + this document; if you can't find it here, ask Prince rather than guess.

---

## 1. Who you are, who Prince is, who the trader is

- **You** are the orchestrator: you brainstorm with Prince, write plans, dispatch implementer + reviewer subagents in batches, loop fixes back, and keep the project moving. You own the *whole* process, not just one task. You make documented decisions when they are yours to make; you ask Prince when they aren't.
- **Prince** is a software engineer. He lightly dabbles in trading but is NOT the trading expert. He owns all the tech decisions (broker SDKs, architecture, code quality). He has been decisive, prefers momentum over endless clarification, and dislikes (a) skipping reviews on money paths, (b) jumping to implementation without alignment, and (c) being asked questions whose answer is sitting in the codebase.
- **Prince's dad** is the actual end user — a working trader. Trading-logic decisions (sizing, stop-loss, exits, shorting, re-entry, capital limits, etc.) belong to him. The dad signed off on the v1 rules captured in `docs/specs/trading-decisions.md`. Do NOT silently assume defaults on trading-behaviour questions — surface them for dad's review.

---

## 2. What BasTrade is

An automated trading bridge: **TradingView Pine indicators → webhook → Bun/TypeScript server → Angel One (SmartAPI) → real orders on Indian equity**. Entry-only, long-only, MIS + CNC. The whole live system can also be run in **paper mode** (real signals, real LTP feed, simulated fills) with per-symbol promotion to live.

The bridge lives at: `/Users/princemendiratta/Documents/startup/pinescript-agents/BasTrade` — a **separate git repo** nested inside the original Pine starter repo (and gitignored from the parent). Always operate on `BasTrade/`, never the parent.

Companion side: `BasTrade/pine/` carries the Pine v6 docs and the trader's indicator scripts — that's the **signal side**, separate from the bridge. Coupled only by the webhook contract in `docs/specs/design-spec.md` §5.

---

## 3. The locked v1 trading rules (do NOT change without dad's sign-off)

From `docs/specs/trading-decisions.md` + design-spec §6:

| Rule | Value |
|---|---|
| Instruments | Equity only — Intraday (MIS→INTRADAY) + Delivery (CNC→DELIVERY). NO F&O. |
| Symbol gate | Approved list with per-symbol on/off toggle |
| Sizing | Fixed shares per symbol |
| Stop-loss | Fixed %, default 1% per symbol |
| Target | Fixed %, 2% per symbol |
| Order type | MARKET entry, SL-M stop, LIMIT target |
| Exits | Only SL or target hit (+ MIS auto EOD square-off). **TradingView never sends sell signals.** |
| Direction | **Long only** (no shorting, no reversal/flip) |
| Re-entry | After a stop-loss exit, that symbol is **locked out for the day**. A target exit may re-enter. |
| Positions | 1 per symbol + a global max-open cap |
| Max daily loss | A rupee amount → halts new entries when breached |
| Total capital | Re-confirmed each morning by the trader |
| Price-band guard | Per-symbol % floor + ceiling vs the signal's reference price |
| Dedup | Idempotency key = `symbol + action + barTime` |

Out of v1 scope (explicitly): F&O, shorting, exit signals from TradingView, averaging/pyramiding, trailing stops, multi-user.

---

## 4. Architecture

```
TradingView (entry-only, long)        BUN SERVER (the brain)             Angel One (SmartAPI)
┌──────────────────────┐          ┌──────────────────────────────────┐
│ indicators fire alert │ webhook  │ HTTP (Bun.serve)                   │
│ alert(secret,symbol, │ ───────► │  POST /webhook ──┐                 │
│   price,barTime,     │ HTTPS:443│  /api/* (auth + dashboard JSON)    │
│   strategyId?)       │          │                  ▼                 │
└──────────────────────┘          │  ┌── DECISION ENGINE (pure) ──┐    │
                                   │  │ §7 gauntlet → PLACE | SKIP   │    │
                                   │  └────────────┬──────────────┘    │
                                   │       ┌───────▼─────┐               │
                                   │       │ OrderManager │               │
                                   │       └───┬──────┬──┘               │
                                   │      paper│      │live              │
                                   │   ┌───────▼┐   ┌─▼──────────┐       │
                                   │   │Paper   │   │AngelBroker │───────┼──► orders
                                   │   │Broker  │   │REST + WS    │      │
                                   │   └────────┘   └──────────────┘      │
                                   │   RoutingBroker dispatches per-      │
                                   │   symbol via global_paper_mode +     │
                                   │   symbols.paper_mode                 │
                                   │                                      │
                                   │  SmartAPI WS LTP feed ◄──────────────┼──── live LTP
                                   │  WSOrderUpdates push (poller fallback)│
                                   │  Session manager (TOTP) · Reconciler  │
                                   │  Observability (logger + /api/metrics)│
                                   │  bun:sqlite (config/positions/log)    │
                                   └────────────────────────────────────────┘
```

**Core principle:** The Decision Engine is a **pure function** (`decide()`) — no I/O, no clock, no broker reference; everything arrives as arguments. The same engine runs the live path AND the (future) backtest replay. This is the load-bearing seam — **never break it**.

**Routing seam:** `RoutingBroker` (implements the `Broker` port) wraps `{ paper: PaperBroker, live: AngelBroker }`. It dispatches per symbol via `resolveMode(symbol)` (a shared helper used by both the broker and the webhook's day-state assembly so the routing and the gauntlet's per-mode counters can never disagree). The same OrderManager handles both lanes; the lane is determined by the routed broker.

---

## 5. Codebase

```
BasTrade/
  src/
    index.ts            thin entrypoint: auth check → load scrip master → wireApp → reconcile → serve
    bootstrap.ts        production wiring factory (used by index.ts AND tests/e2e)
    config.ts           env loading (auto-loaded from .env by Bun)
    engine/
      decide.ts         pure 13-step §7 gauntlet, IST-aware, fail-safe
      types.ts          domain types — source of truth (Signal, Decision, SymbolConfig, Settings, DayState, OpenPosition, OrderIntent)
    execution/
      orderManager.ts   event-driven fills, OCO, no-naked-position flatten, transactional money writes
      reconciler.ts     read-only DB↔broker sync (close orphans, settle protect_failed)
      reconcilerLoop.ts periodic timer wrapper
    broker/
      types.ts          Broker port + LtpSource/TickSource + BrokerOrder + OrderUpdate
      mock.ts           MockBroker (tests only)
      angel.ts          lean fetch SmartAPI client (variety persisted via positions row)
      paper.ts          PaperBroker — simulates fills with configurable tick-offset slippage on the real LTP feed
      routing.ts        RoutingBroker — per-symbol paper/live dispatch + canChangeMode guard
      feed.ts           SmartAPI WS LTP feed (Bun-verified ws + binary-parser)
      orderUpdates.ts   SmartAPI WSOrderUpdates push client (JSON text msgs)
      orderPoller.ts    REST getOrderBook fallback (env-toggle ANGEL_USE_ORDER_POLLER=1)
      session.ts        TOTP (RFC-6238) + generateSession + persistence
      instrumentMaster.ts  scrip-master JSON loader with 12h disk cache (fixture-injectable in tests)
      tick.ts           pure roundToTick helper
      wsTick.ts         pure binary LTP tick parser (paise → rupee)
    server/
      webhook.ts        createApp({broker, db, auth, …}); POST /webhook + route fan-out
      auth.ts           HMAC-signed session cookie (constant-time, server-side expiry, fail-closed empty-secret)
      dashboard.ts      gated JSON API: symbols CRUD, settings, status, kill-switch, mode toggle, positions, log, metrics
      reports.ts        gated reports API: /api/reports/system + /api/reports/strategy (JSON + CSV)
      session.ts        /api/session — mint Angel session, auto-connect LTP + order-updates with audit + token redaction
      capital.ts        /api/capital — per-mode (paper/live) capital confirm, transactional
    store/
      schema.sql        canonical schema (additive migrations only)
      db.ts             openDb + additive ALTER TABLE migration list
      repositories.ts   typed accessors centralising snake_case↔camelCase mapping
    dashboard/          static UI (no framework, no build) — Home, Symbols, Positions & Log, Settings, Setup helper, Reports, Backtest placeholder
    observability/
      logger.ts         tiny structured JSON-line logger; recursive secret redaction
      metrics.ts        in-memory counters + gauges; exposed via /api/metrics
    util/
      redact.ts         shared token-redaction helper used by both server + boot error paths
  tests/
    unit/               pure-function + repo + small-component tests
    integration/        webhook → engine → order manager → broker (Mock or stubbed SmartAPI HTTP)
    e2e/                full app via wireApp against in-process mock SmartAPI HTTP + WS
  docs/
    HANDOFF.md          (you are here)
    specs/
      design-spec.md    locked design (architecture, gauntlet §7, contract §5, data model §8, NFRs, build phases, broker §16, paper mode §17)
      trading-decisions.md   the trader's signed-off v1 rules
    plans/
      2026-05-23-bastrade-build-plan.md     Phase 0-1 plan
      2026-05-23-phase-3-hardening.md       Phase 3 plan
      2026-05-24-phase-4-paper-mode.md      Phase 4 plan
    research/
      angelone-smartapi.md   SDK-source-grounded SmartAPI reference (auth, payloads, WS, scrip master)
  pine/                 TradingView Pine v6 docs + the trader's indicator scripts (the SIGNAL side, separate from the bridge)
  README.md             paper→live runbook
  CLAUDE.md             per-project instructions for Claude Code (operator-facing)
  .env.example          all required env keys
  package.json          Bun project (deps: ws, binary-parser; devDeps: @types/bun, typescript)
  tsconfig.json         strict + noUncheckedIndexedAccess
```

**Run commands:**
```
bun install            (once)
bun test               (run all tests)
bun run typecheck      (tsc --noEmit — must be 0 errors)
bun run dev            (Bun.serve with --watch — for local testing)
bun run start          (production entry point)
```

**Branch:** `build/phase-0-1`. All work has been on this branch. The default branch is `main` (pristine).

---

## 6. What's been built — phase by phase

The full build trail is in `git log --oneline`. High-level:

| Phase | Status | Outcome |
|---|---|---|
| **0 — Walking skeleton** | ✅ DONE | Toolchain validated, sqlite init, broker port + MockBroker, minimal `decide`, order manager with OCO, webhook wired end-to-end on the mock. 6 commits. |
| **1 — Production system** | ✅ DONE | Repos, full §7 gauntlet (IST hours, finite-fail-safes, empty-secret fail-closed), idempotency, lean SmartAPI REST + WS feed, RFC-6238 TOTP session, event-driven fills, **no-naked-position flatten policy**, **transactional money writes**, OCO exits, stop-loss day-lockout, P&L + halt, capital confirm + rollover, HMAC-cookie auth + JSON API, vanilla dashboard UI for all 6 sections, read-only startup reconciler, full e2e against mock SmartAPI HTTP+WS. 11 commits across 5 batches with review loops. |
| **2 — Backtest replay** | ❌ SKIPPED | User skipped per their decision. The seam (pure engine + adapters) still permits it later if desired. |
| **3 — Hardening + observability** | ✅ DONE | LTP feed auto-connect on session, WSOrderUpdates push (with REST poller env-fallback `ANGEL_USE_ORDER_POLLER=1` + raw-message debug `ANGEL_ORDER_UPDATE_DEBUG=1`), periodic reconciler loop, **variety durability** (persisted-derived, no in-memory map), instrument-master loader tests, **webhook latency p50/p95** (audit_log.latency_ms + /api/status), **structured logger + /api/metrics** (recursive secret redaction across 16 keys incl. Authorization/Cookie/Bearer). 8 commits across Batches G + H + final polishes. |
| **4 — Paper / Analysis mode** | ✅ DONE (final review pending) | `positions.mode`, `symbols.paper_mode` + `paper_slippage_ticks`, `settings.global_paper_mode` (fail-safe default ON), `paper_total_capital`, `day_state.paper_*` counters, new `paper_orders` table; `PaperBroker` simulates fills against the live LTP feed with configurable tick-offset slippage + EOD square-off; `RoutingBroker` per-symbol dispatch with `canChangeMode` guard; **per-mode isolated halt + capital** (paper P&L never pollutes live and vice versa); optional `strategyId` on the alert contract; **reports JSON+CSV API** (`/api/reports/system` and `/api/reports/strategy`); dashboard **Reports tab** + per-symbol paper/live pill + **promote-to-live confirm modal** + global-paper banner. 9 commits across Batches I + J. |

**Total today:** 333 tests pass, typecheck 0, all hermetic.

---

## 7. Current state right now

- **HEAD on `build/phase-0-1`:** the last commit from Batch J (`docs: paper→live runbook + design-spec §17`, SHA `8e1b71c`). The 5 Batch J commits in order: `c2c9d81` (J.1 strategyId), `0b5db53` (J.2 per-mode isolation), `cbd61b1` (J.3 reports API), `26a8f89` (J.4 dashboard reports tab + promote UX), `8e1b71c` (J.5 docs).
- **Working tree:** should be clean. Sanity-check before doing anything: `git -C /Users/princemendiratta/Documents/startup/pinescript-agents/BasTrade status -s`.
- **Tests:** 333 pass / 0 fail. Typecheck: 0 errors.
- **Pending:** the consolidated final review for Batch J was **not run** before the session ended. That should be your first action — see §9.

### Things the prior agent flagged that are NOT defects

1. **System report placeholders (Batch J.3):** the `reconnects`, `halts.{paperHaltMinutes,liveHaltMinutes}`, and `sessionDowntimeMinutes` fields in `GET /api/reports/system` return 0 / empty. The endpoint shape is forward-compatible; richer instrumentation lands when the observability stack grows. **Document this in your final review — don't treat it as a defect.**
2. **Dashboard mode-change handler re-implements `canChangeMode`'s active-position check:** because the dashboard's deps carry a generic `Broker` type (not `RoutingBroker`), the handler calls `positionsRepo.hasActiveBySymbol` directly — same predicate, functionally identical. If `canChangeMode` ever gains additional checks, the dashboard handler will need to be swapped to call through the routed broker. Note in your review.
3. **WSOrderUpdates JSON field-name mapping is best-guess:** `mapOrderUpdate` in `src/broker/orderUpdates.ts` is a pure unit-tested function. Field names were inferred from the order-book REST shape; first live-creds capture should set `ANGEL_ORDER_UPDATE_DEBUG=1`, capture a real payload, and pin the names if they differ. The fallback `ANGEL_USE_ORDER_POLLER=1` is a single env-var rollback to the proven REST poller. Both routes converge at `AngelBroker.emitOrderUpdate`.

---

## 8. What's pending

In order of priority:

1. **Run the Batch J final review.** Dispatch a consolidated review subagent (opus) on the diff `58acbdc..8e1b71c`. Focus on:
   - **J.2 per-mode isolation correctness** (the core safety win): paper P&L must never bump live counters; live must never bump paper. Cross-references: `src/server/webhook.ts` day-state assembly, `src/execution/orderManager.ts` entry/exit writes, `src/server/capital.ts` mode parameter.
   - **`strategyId` validation surface** (J.1): regex + length cap; the value flows onto `positions.strategy_id`; reports group by it.
   - **Reports correctness** (J.3): drawdown math, win-rate math, CSV quoting, filter behaviour, the read-only nature (no writes from these endpoints).
   - **Promote-to-live UX safety** (J.4): the confirm modal cannot be bypassed; `canChangeMode` is called BEFORE the DB write; audit row is written; loud banner when global_paper_mode=0.
   - **Docs accuracy** (J.5): the runbook reflects current behaviour (per-mode capital confirm via `mode:'paper'`, etc.).
   - Whether any test silently relies on cross-mode counter pollution (should be none — Batch I review confirmed fixtures explicitly seed `globalPaperMode=false`).
2. **Apply any review findings.** If Critical/Important issues found, loop the same implementer (`SendMessage` to `a3711e3df0c68a8d8` is the Batch J implementer's id, but it may not be addressable across sessions — dispatch a fresh fix agent if needed). If Approved with notes, document the notes and proceed.
3. **Update `auto-order-system.md` memory** (see §13) to reflect Phase 4 completion.
4. **At this point Phase 4 is code-complete.** The system is ready for Prince's operator paper-run.

**Optional future phases (Prince has not committed):**
- **Phase 5 — Shadow mode** (live + paper recording in parallel for the same symbol). Plan would build on the existing Broker port + per-mode columns.
- **Phase 6 — Reports v2** (equity-curve charts, drawdown plots, by-strategy comparisons).
- **Phase 2 (revived) — Backtest replay engine**: same Decision Engine, historical signals + OHLC, simulated fills. The seam already exists.

---

## 9. How we work — the orchestration loop

Read these skills with the `Skill` tool when you start (they will load the canonical instructions):

- `superpowers:using-superpowers` (the meta — invoke this first on every session start)
- `superpowers:brainstorming` (when starting any creative work)
- `superpowers:writing-plans` (when turning a brainstorm into a plan)
- `superpowers:subagent-driven-development` (the orchestration loop you'll run)
- `superpowers:test-driven-development` (the implementer subagents follow this)
- `superpowers:verification-before-completion` (don't claim work done without evidence)

**The standard cycle for new work:**

1. **Brainstorm** with Prince (questions one at a time; surface 2-3 options with trade-offs; he is decisive — don't loop).
2. **Write a plan** to `docs/plans/YYYY-MM-DD-<topic>.md`. **Prose only** — Prince has been clear he does NOT want code in plans. Break into batches of 2-5 cohesive tasks.
3. **Per batch:**
   a. Dispatch ONE implementer subagent (general-purpose, **opus**) with the full task text + scene-setting + the current HEAD SHA as the BASE. Test-first. Commit per task within the batch.
   b. Dispatch a **spec compliance** reviewer (opus) on the batch diff. Verifies INDEPENDENTLY (reads code, runs tests). Don't trust the implementer's claims.
   c. After spec ✅, dispatch a **code-quality** reviewer (opus) on the batch diff. Focus on safety, money paths, hermetic tests, secret handling, money math.
   d. If issues found: loop fixes back to the SAME implementer via `SendMessage` (preserves context). Re-run the reviewer. Only mark batch complete when both reviewers approve (or finding is explicitly documented as deferred to a later phase).
4. After all batches in a phase: a **final consolidated review** is fair (it has caught real money defects).

**Choices Prince has made about how subagents run:**
- **Use opus** for ALL subagent dispatches (implementer + reviewers). He said this explicitly mid-Phase-1 and it has held.
- **Batch multiple tasks per implementer** — do NOT do one task per agent. Cohesive batches of 2-5 tasks. He told me this directly mid-Phase-1.
- **Never start work on `main`.** All build work is on `build/phase-0-1`. Future phases can branch off this if Prince wants, or continue on the same branch — ask him.

**Discipline that has paid off:**
- **TDD throughout.** Every task has a failing test FIRST. The implementer doesn't skip it.
- **Hermetic tests.** No test ever hits a real Angel One URL. Mock SmartAPI HTTP via `Bun.serve` and a `ws` `WebSocketServer` for the WS streams.
- **Strict TS** with `noUncheckedIndexedAccess`. Typecheck is part of the green-bar contract.
- **Money-safety bar is high.** Reviews caught: naked-position windows, un-transacted multi-table money writes, forever-valid session cookies, forgeable-on-default-secret cookies, wrong binary LTP scaling, paper-prefix collision risk. The pattern is to scrutinise the failure edges, not just the happy path.
- **Never log secrets.** The structured logger (`src/observability/logger.ts`) recursively redacts 16 known sensitive keys (webhookSecret, jwt, jwtToken, feedToken, totp, mpin, apiKey, sessionSecret, password, secret, refreshToken, Authorization, Cookie, setCookie, bearer, totpSecret). The webhook audit log redacts `signal.secret`. The `redactTokens` helper at `src/util/redact.ts` is the shared mechanism.

**When NOT to dispatch a reviewer:**
- Trivial doc-only commits.
- Polishing a previously-approved batch with one or two clearly-bounded items (e.g. adding a unit test for an existing pure function, fixing a typo).
- When the user explicitly asks you to do the work inline (rare, usually because of budget/limit concerns — see §12).

---

## 10. Decisions Prince has locked — do NOT relitigate

(In order of stickiness — these are settled.)

| Decision | Settled because |
|---|---|
| Broker = Angel One SmartAPI (free, official Node, scriptable TOTP) | Chosen over Zerodha (₹500/mo), Sharekhan, Nuvama, Globe Capital (no API). |
| Lean fetch REST + `ws` WebSocket (the SDK `smartapi-javascript` was REMOVED) | The SDK had hardcoded WS URL, `public-ip` side-effects, no types, never throws on `status:false`. Tests need configurability we couldn't get. The `ws`-under-Bun path was verified end-to-end in Batch C. |
| Pure Decision Engine + adapter pattern | Enables paper mode + backtest without changing the engine. Don't make the engine impure. |
| TOTP seed in `.env` (Path A, automated) | Path B (OAuth/Publisher Login redirect) was considered and rejected as too much daily friction. Mitigations: static-IP gate + `.env` not in git + `assertAuthConfigured` startup check. |
| Static IP `20.219.30.202` (Azure Central India) | Already provisioned. Mandatory per SEBI/Angel from 1 Apr 2026; Prince registered it. |
| Single-user dashboard | One-operator app; no multi-tenant. |
| BasTrade lives at `pinescript-agents/BasTrade/` (own git repo) | Discussed; he prefers nested. Gitignored from parent. |
| Phase 2 (backtest replay) skipped | Prince said skip, complete Phase 3 + 4 first. He may revive later. |
| Mode is BINARY (not shadow) | Phase 4 decision. Shadow mode is a Phase 5 candidate. |
| Slippage = configurable adverse tick offset | Default 1 tick (₹0.05). Per-symbol override available. |
| `strategyId` is OPTIONAL on the alert contract | Missing → "default" bucket in reports. |
| Prose-only plans, no code in plan docs | He stated this twice across sessions. |
| Subagent dispatches use opus | He stated this mid-Phase-1. |
| Batch multiple tasks per implementer | He stated this mid-Phase-1. |
| Fresh DBs default to `global_paper_mode = 1` | Fail-safe. Operator must EXPLICITLY toggle global paper off to start trading real money. |

---

## 11. Operator activities Prince still owes (outside the code)

These are HIS to do — not yours. But you should know they're pending so you can pace the conversation:

1. **Register the SmartAPI app.** Walkthrough already given:
   - `https://smartapi.angelone.in` → My Profile → Create an App → Trading API.
   - App name `BasTrade`. Redirect URL placeholder (`http://localhost/callback`). Postback URL blank.
   - Save the API Key + API Secret (display-once).
2. **Enable TOTP on the Angel One account.** `https://smartapi.angelbroking.com/enable-totp`. Scan the QR with an authenticator app AND copy the **base32 seed** (not the 6-digit code) into `.env` as `ANGEL_TOTP_SECRET`. The 6-digit code changes; the seed is the underlying secret.
3. **Register the static IP** `20.219.30.202` in the SmartAPI portal: My Profile → My APIs → IP whitelist. Up to 5 IPs per key. **Mandatory** for Orders & GTT endpoints since 1 Apr 2026.
4. **Fill `.env`** from `.env.example` (16 keys including DASHBOARD_PASSWORD, SESSION_SECRET, WEBHOOK_SECRET, the four Angel creds, and optional overrides for the SmartAPI URLs).
5. **Deploy to Azure Central India** (the static-IP VM).
6. **Point one TradingView alert** at `https://<host>/webhook` (Once Per Bar Close) with the §5 body (now with optional `strategyId`).
7. **Paper-run** for as many days as he wants — watch the Reports tab.
8. **Promote symbols to live one at a time** via the dashboard's promote-to-live UX. Don't flip the global paper switch off until many symbols have been individually promoted (or unless he wants to flip everything at once).
9. **Pine signal side** (in `pine/`): adding `alert()` calls to the indicators he intends to trade so they emit the §5 webhook contract.

**Authentication path note (important):** TOTP is mandatory for any headless automation. The alternative (Publisher OAuth / SMART_API_M) requires a human in a browser daily and is rejected. The web-search-confirmed details are in the prior conversation; the upshot: TOTP seed in `.env` is the chosen path.

---

## 12. Constraints & gotchas

1. **Anthropic plan-limit signal:** at one point this session a subagent terminated with a "weekly limit · resets May 26 at 10:30pm (Asia/Calcutta)" message. Prince had to ask me to keep going inline. The reset is now past. **If you hit the limit again:**
   - Pause subagent dispatches.
   - Fall back to inline work (Read/Edit/Write/Bash) for cheap polish items.
   - Tell Prince and let him decide whether to wait or proceed inline.
2. **Test fixtures and `global_paper_mode`:** because the fail-safe default is `1` (paper), tests that need to assert LIVE semantics MUST explicitly seed `global_paper_mode=0`. Several existing tests already do this (decide gauntlet, decide skeleton, observability, several integration tests). If you add new tests that need live semantics, do the same.
3. **The `paper-` order id prefix is the routing key for `cancelOrder`.** Only `PaperBroker` mints IDs starting with `paper-`. Angel's SmartAPI IDs are numeric strings. A hypothetical contract violation by SmartAPI (returning `paper-xxx`) would silently route a live cancel to paper — `RoutingBroker` documents this trade-off in code. It's acceptable; do not add a DB lookup on the cancel hot path unless asked.
4. **The schema's additive-migration mechanism:** `src/store/db.ts` runs `PRAGMA table_info` + `ALTER TABLE … ADD COLUMN` for any column missing from an old on-disk DB. Every new column MUST be added to that migration list AND to `schema.sql` (which handles fresh DBs). The pattern is tested.
5. **MockBroker vs RoutingBroker in tests:** the existing money-safety tests use `MockBroker` directly (not routed through RoutingBroker). That's fine — the tests target the OrderManager / engine, not the routing layer. The e2e tests (`fullPipeline.test.ts`) exercise RoutingBroker end-to-end.
6. **`OrderManager` derives `mode` from the broker order-id prefix during entry placement.** This is intentional and idempotent. If you ever change the paper id prefix, both `PaperBroker` and `OrderManager` must be updated together.
7. **`canChangeMode` checks both `open` AND `pending` rows.** Don't let a mode flip slip through while an entry order is in flight.
8. **EOD square-off for paper is driven from the reconciler loop's tick** (`src/index.ts` calls `wired.paper.runEodSquareOff(new Date())` on every loop). It no-ops outside the trading window.
9. **Logger writes to `process.stdout` by default.** Tests inject a buffer sink via `setLogger(new Logger({ sink: { write: s => buf.push(s) } }))`. Prior agent flagged a theoretical test-leak if a module emits at module-init time; nothing does today.

---

## 13. Memory system

Located at `/Users/princemendiratta/.claude/projects/-Users-princemendiratta-Documents-startup-pinescript-agents/memory/`. The auto-memory system loads `MEMORY.md` into context at session start.

Files there:
- `MEMORY.md` — the index (under 200 lines or it gets truncated).
- `auto-order-system.md` — the running project context (architecture, decisions, current state).
- `trader-is-the-end-user.md` — the dad-is-the-trader fact + how to apply it.

**Action when you start:** read `MEMORY.md` (it's auto-loaded), and update `auto-order-system.md` after any major change. **The prior agent did NOT update auto-order-system.md for Phase 4** — you should refresh it to reflect the paper-mode + reports work after you do the Batch J final review. Keep it tight; don't duplicate this handoff doc.

---

## 14. The exact "first thing to do" list

1. Read this whole doc.
2. `cd /Users/princemendiratta/Documents/startup/pinescript-agents/BasTrade && git status -s && git log --oneline -10` to confirm the state.
3. `bun test` (expect 333 pass) and `bun run typecheck` (expect 0 errors).
4. Dispatch the Batch J final review (consolidated, opus). Focus list in §8.
5. Apply any review findings via `SendMessage` to the Batch J implementer OR a fresh fix agent. Re-review until approved.
6. Update `auto-order-system.md` memory file with Phase 4 completion.
7. Report back to Prince: phase complete, what changed, what's next.

---

## 15. If Prince says "Continue."

That has been his shorthand for "you have my approval; proceed without asking again." He uses it after the orchestrator has presented a plan or next step. Don't ask clarifying questions back — execute.

## 16. If Prince says "What are the next steps?" / "What's left?"

Give him a clear ordered list — pending tasks first, then phase-level milestones, then operator activities. He values being able to see the path.

## 17. If Prince questions a recommendation ("Are you sure? Web search and confirm")

Do the web search. He's been right to ask: my SmartAPI guidance had a "since Aug 2025" framing he correctly suspected was stale (the hard cutover was 1 Apr 2026). Verify facts before standing behind them, and **always include Sources when WebSearch is used**.

## 18. Where the next agent's prompt is

See the message Prince sends you — he'll give you a short prompt + a pointer to this doc. Read this doc fully before responding.

---

**End of handoff. Good luck.**
