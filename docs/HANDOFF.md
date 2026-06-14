# BasTrade — Orchestrator Handoff (v3)

**Last session ended:** 14 June 2026.
**Read this BEFORE doing anything else.** You are taking over as the orchestrator of this build from the prior session's agent. You start with zero conversation history with Prince. Everything you need is in this repo + this document; if you can't find it here, ask Prince rather than guess.

> **What's changed since v2 (24 May 2026):** Batch J final review was run → it found 1 Critical (paper P&L bleeding to live counters via the reconciler) + 6 Important. That spawned **Batch K**, a 5-task fix-up batch — Critical + 5 of the 6 Importants are sealed; I6 (cross-lane lockout) is documented-as-intentional. Phase 4 is now code-complete and approved. After code-complete, the session pivoted to **operator enablement** — a paper-run deploy plan tailored to Prince's state, a `scripts/seed-demo.ts` that fills the dashboard with realistic data, and a non-technical `docs/trader-review.md` document Prince is sharing with his dad (and his dad's trader friends) for sign-off. **The next move is gated on trader feedback, not more code.**

---

## 1. Who you are, who Prince is, who the trader is

- **You** are the orchestrator: you brainstorm with Prince, write plans, dispatch implementer + reviewer subagents in batches, loop fixes back, and keep the project moving. You own the *whole* process, not just one task. You make documented decisions when they are yours to make; you ask Prince when they aren't.
- **Prince** is a software engineer. He lightly dabbles in trading but is NOT the trading expert. He owns all the tech decisions (broker SDKs, architecture, code quality). He has been decisive, prefers momentum over endless clarification, and dislikes (a) skipping reviews on money paths, (b) jumping to implementation without alignment, and (c) being asked questions whose answer is sitting in the codebase.
- **Prince's dad** is the actual end user — a working trader. Trading-logic decisions (sizing, stop-loss, exits, shorting, re-entry, capital limits, etc.) belong to him. The dad signed off on the v1 rules captured in `docs/specs/trading-decisions.md`. Do NOT silently assume defaults on trading-behaviour questions — surface them for dad's review. The trader-facing review doc (`docs/trader-review.md`) is the channel for that.

---

## 2. What BasTrade is

An automated trading bridge: **TradingView Pine indicators → webhook → Bun/TypeScript server → Angel One (SmartAPI) → real orders on Indian equity**. Entry-only, long-only, MIS + CNC. The whole live system can also be run in **paper mode** (real signals, real LTP feed, simulated fills) with per-symbol promotion to live.

The bridge lives at: `/Users/princemendiratta/Documents/startup/pinescript-agents/BasTrade` — a **separate git repo** nested inside the original Pine starter repo (and gitignored from the parent). Always operate on `BasTrade/`, never the parent. The repo is pushed to **`git@github.com:Prince-Mendiratta/BasTrade.git`**.

Companion side: `BasTrade/pine/` carries the Pine v6 docs and the trader's indicator scripts — that's the **signal side**, separate from the bridge. Coupled only by the webhook contract in `docs/specs/design-spec.md` §5.

---

## 3. The locked v1 trading rules (do NOT change without dad's sign-off)

From `docs/specs/trading-decisions.md` + design-spec §6 (unchanged this session):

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
                                   │  │  EMITS the routed mode       │    │
                                   │  └────────────┬──────────────┘    │
                                   │       ┌───────▼─────┐               │
                                   │       │ OrderManager │               │
                                   │       └───┬──────┬──┘               │
                                   │      paper│      │live              │
                                   │   ┌───────▼┐   ┌─▼──────────┐       │
                                   │   │Paper   │   │AngelBroker │───────┼──► orders
                                   │   │Broker  │   │REST + WS    │      │
                                   │   └────────┘   └──────────────┘      │
                                   │   RoutingBroker honours the          │
                                   │   gauntlet's emitted mode (Batch K   │
                                   │   closed the dual-resolve race)      │
                                   │                                      │
                                   │  SmartAPI WS LTP feed ◄──────────────┼──── live LTP
                                   │  WSOrderUpdates push (poller fallback)│
                                   │  Session manager (TOTP) · Reconciler  │
                                   │   (WHERE mode='live' — Batch K)       │
                                   │  Observability (logger + /api/metrics)│
                                   │  bun:sqlite (config/positions/log)    │
                                   └────────────────────────────────────────┘
```

**Core principle (unchanged):** The Decision Engine is a **pure function** (`decide()`) — no I/O, no clock, no broker reference; everything arrives as arguments. Same engine runs live + (future) backtest replay. This is the load-bearing seam — **never break it**.

**Routing seam (updated post-Batch K):** the engine now emits the resolved `mode` on the `Decision` (derived purely from `settings.globalPaperMode` + `symbolConfig.paperMode`). The webhook + `OrderManager` + `RoutingBroker` all use that single value — no second `resolveMode(symbol)` call exists. `Broker.placeMarketBuy` carries an optional `mode?: 'paper'|'live'` 4th arg that `RoutingBroker` reads; other broker implementations ignore it.

---

## 5. Codebase (current shape, post-Batch K)

```
BasTrade/
  src/
    index.ts            thin entrypoint: auth check → load scrip master → wireApp → reconcile → serve
    bootstrap.ts        production wiring factory (used by index.ts AND tests/e2e)
    config.ts           env loading (auto-loaded from .env by Bun)
    engine/
      decide.ts         pure 13-step §7 gauntlet, IST-aware, fail-safe; EMITS mode on Decision
      types.ts          domain types — Decision now carries mode; OrderIntent has optional mode
    execution/
      orderManager.ts   event-driven fills, OCO, no-naked-position flatten, transactional money writes;
                        lockout comment now documents cross-lane is intentional (Batch K.5)
      reconciler.ts     read-only DB↔broker sync (close orphans, settle protect_failed)
                        SELECT … WHERE mode='live' (Batch K.1 — Critical fix)
      reconcilerLoop.ts periodic timer wrapper
    broker/
      types.ts          Broker port; placeMarketBuy takes optional mode arg (Batch K.3)
      mock.ts           MockBroker (tests only)
      angel.ts          lean fetch SmartAPI client (variety persisted via positions row)
      paper.ts          PaperBroker — simulated fills with tick-offset slippage on the real LTP feed
      routing.ts        RoutingBroker — honours explicit mode arg if present (Batch K.3)
      feed.ts           SmartAPI WS LTP feed (Bun-verified ws + binary-parser)
      orderUpdates.ts   SmartAPI WSOrderUpdates push client (JSON text msgs)
      orderPoller.ts    REST getOrderBook fallback (env-toggle ANGEL_USE_ORDER_POLLER=1)
      session.ts        TOTP (RFC-6238) + generateSession + persistence
      instrumentMaster.ts  scrip-master JSON loader with 12h disk cache
      tick.ts           pure roundToTick helper
      wsTick.ts         pure binary LTP tick parser (paise → rupee)
    server/
      webhook.ts        createApp(); POST /webhook; resolves mode ONCE from settings+symbolConfig (K.3)
      auth.ts           HMAC-signed session cookie
      dashboard.ts      JSON API; mode-flip wraps setPaperMode + audit in db.transaction (K.4)
      reports.ts        /api/reports/system honours ?mode= for positions-derived aggregates; emits a
                        notes[] caveat for audit-log-derived fields (K.4); /api/reports/strategy
      session.ts        /api/session
      capital.ts        /api/capital — per-mode (paper/live) capital confirm
    store/
      schema.sql        canonical schema (additive migrations only)
      db.ts             openDb + additive ALTER TABLE migration list
      repositories.ts   typed accessors; strategy_id="default" filter = NULL bucket (sentinel)
    dashboard/
      index.html        + capital mode selector (paper/live) — K.2
      app.js            confirmCapital posts {amount, mode}; mode-flip modal copy mentions
                        cross-lane lockout (K.5); reports tab shows notes[] caveat (K.4)
      styles.css
    observability/
      logger.ts         tiny structured JSON-line logger; recursive secret redaction (16 keys)
      metrics.ts        in-memory counters + gauges; exposed via /api/metrics
    util/
      redact.ts         shared token-redaction helper
      percentile.ts     pure helper (nearest-rank); used by reports.ts AND dashboard.ts (K.5)
  scripts/
    seed-demo.ts        NEW THIS SESSION: deterministic demo-data seeder
                        (8 symbols, 27 closed paper trades, 2 open, 1 lockout,
                        60 webhook audit, 7 SKIP audit) — see §11
  tests/
    unit/               pure-function + repo + small-component tests (incl. tests/unit/percentile.test.ts)
    integration/        webhook → engine → order manager → broker
                        (incl. tests/integration/reconciler.perModeIsolation.test.ts — Batch K.1)
    e2e/                full app via wireApp against in-process mock SmartAPI HTTP + WS
  docs/
    HANDOFF.md          (you are here)
    trader-review.md    NEW THIS SESSION: non-technical review doc Prince is sharing with dad+traders
    specs/
      design-spec.md    locked design
      trading-decisions.md   the trader's signed-off v1 rules
    plans/
      2026-05-23-bastrade-build-plan.md     Phase 0-1 plan
      2026-05-23-phase-3-hardening.md       Phase 3 plan
      2026-05-24-phase-4-paper-mode.md      Phase 4 plan
      2026-05-24-batch-k-batch-j-fixes.md   NEW THIS SESSION: Batch K plan
    research/
      angelone-smartapi.md   SDK-source-grounded SmartAPI reference
  pine/                 TradingView Pine v6 docs + the trader's indicator scripts (separate from the bridge)
  README.md             paper→live runbook
  CLAUDE.md             per-project instructions for Claude Code
  .env.example          all required env keys
  data/
    bastrade.db         CONTAINS SEEDED DEMO DATA from `scripts/seed-demo.ts` (see §11/§12)
    demo.db             sandbox copy used to validate the seeder
    scripmaster.json    Angel scrip master cache
  package.json          Bun project
  tsconfig.json         strict + noUncheckedIndexedAccess
```

**Run commands:**
```
bun install
bun test               (360 pass / 0 fail)
bun run typecheck      (tsc --noEmit — 0 errors)
bun run dev            (Bun.serve with --watch — for local testing)
bun run start          (production entry point)

# NEW THIS SESSION:
bun run scripts/seed-demo.ts                          (seeds ./data/bastrade.db)
DB_PATH=./data/demo.db bun run scripts/seed-demo.ts   (seeds a sandbox DB)
```

**Branch model (CHANGED):**
- `main` is now the working branch. Prince merged `build/phase-0-1` into `main` and pushed to `origin/main`.
- `build/phase-0-1` still exists locally at the same SHA (converged); do NOT keep using it — work on `main`.
- Remote: `git@github.com:Prince-Mendiratta/BasTrade.git`.
- **Update from v2 of this doc: the "never work on main" rule is RETIRED.** Prince made that call when he pushed. New feature work goes on `main` directly OR a fresh feature branch off `main` — ask Prince.

---

## 6. What's been built — phase by phase

| Phase | Status | Outcome |
|---|---|---|
| **0 — Walking skeleton** | ✅ DONE | Toolchain, sqlite init, broker port + MockBroker, minimal `decide`, OCO order manager, webhook end-to-end on the mock. 6 commits. |
| **1 — Production system** | ✅ DONE | Full §7 gauntlet, idempotency, lean SmartAPI REST + WS feed, RFC-6238 TOTP, event-driven fills, no-naked-position flatten, transactional money writes, OCO exits, stop-loss day-lockout, P&L + halt, capital confirm + rollover, HMAC-cookie auth + JSON API, vanilla dashboard, read-only startup reconciler, full e2e against mock SmartAPI HTTP+WS. 11 commits / 5 batches. |
| **2 — Backtest replay** | ❌ SKIPPED | Per Prince. Seam remains for later revival. |
| **3 — Hardening + observability** | ✅ DONE | LTP feed auto-connect, WSOrderUpdates push + REST-poller env-fallback, periodic reconciler loop, variety durability, instrument-master loader tests, webhook latency p50/p95, structured logger + /api/metrics (16-key recursive redaction). 8 commits / 2 batches. |
| **4 — Paper / Analysis mode** | ✅ DONE & REVIEWED | Paper broker, per-symbol routing, per-mode isolated halt+capital, optional `strategyId`, reports JSON+CSV API, dashboard Reports tab + promote UX + global-paper banner. 9 commits / 2 batches (I + J). |
| **K — Batch J review fixes** | ✅ DONE & APPROVED | Reconciler scope filter (Critical), capital UI mode selector, resolve-mode-once on order path (gauntlet emits mode), system-report mode filter + strategyId=default reservation + atomic mode flip, shared percentile helper, cross-lane lockout doc. 6 commits incl. plan. Final review APPROVE. |

**Today (14 June 2026):** 360 tests pass / typecheck 0. Phase 4 + K code-complete and on `main` at `origin/main`.

---

## 7. Current state right now

- **HEAD:** `67481ba` (`docs` — Prince's commit adding `docs/trader-review.md` + `scripts/seed-demo.ts` on top of K.5). On `main`; pushed to `origin/main`. `build/phase-0-1` is at the same SHA.
- **Working tree:** clean. Verify with `git -C /Users/princemendiratta/Documents/startup/pinescript-agents/BasTrade status -s`.
- **Tests:** `bun test` → 360 pass / 0 fail. `bun run typecheck` → 0 errors. All hermetic.
- **DB state:** `./data/bastrade.db` (the default `DB_PATH`) contains the **seeded demo data**, not real trading data. If you `bun run start` and look at the dashboard, you'll see 8 symbols + 27 closed paper trades + 2 open paper positions + a stop-loss lockout — all fictional, from `scripts/seed-demo.ts`. Re-seed any time; the script wipes-and-fills idempotently. The webhook secret in the seeded settings is the literal string `demo-secret-change-me` — change it before any real TradingView alert points at this DB.
- **Operator state:** the Azure VM at static IP `20.219.30.202` is provisioned. **Nothing else operator-side is done** (no SmartAPI app, no TOTP, no TradingView Pro yet, no deploy). See §11 for the full track list.
- **Trader review status:** `docs/trader-review.md` exists. As of session end, Prince is preparing to share it with his dad + his dad's experienced trader friends. **No feedback has come back yet.** The doc ends with 7 explicit review questions — when Prince has answers, work begins on whatever rule changes they trigger.

### Things flagged as NOT defects (carried forward)

These are deliberate design choices the prior reviewers documented; do not re-raise unless the context changes:

1. **System report placeholder fields** (`reconnects`, `halts.{paperHaltMinutes,liveHaltMinutes}`, `sessionDowntimeMinutes`) return 0 / empty. Forward-compatible shape; richer instrumentation lands when the observability stack grows.
2. **Dashboard mode-change handler re-implements `canChangeMode`'s active-position check** using `positionsRepo.hasActiveBySymbol` directly (deps carry generic `Broker` type, not `RoutingBroker`). Functionally identical. If `canChangeMode` ever gains additional checks, the dashboard handler must be swapped.
3. **WSOrderUpdates JSON field-name mapping is best-guess.** `mapOrderUpdate` is pure + unit-tested. Field names inferred from REST order-book shape. First live-creds capture should set `ANGEL_ORDER_UPDATE_DEBUG=1` to confirm. The fallback `ANGEL_USE_ORDER_POLLER=1` is the proven REST poller.
4. **Cross-lane day-lockout spillage on mid-day mode flip** (this session's I6). Today a paper SL locks out the LIVE lane for that symbol for the rest of today (and vice versa). Fail-safe direction (blocks trades, never leaks money). Documented at `src/execution/orderManager.ts:333-343` with the rationale + the exact future-batch path to per-lane lockout. **Do NOT change this without dad's explicit ask.** Prince delegated this judgement call mid-Batch-K.
5. **`audit_log` has no `mode` column.** Batch K's `/api/reports/system?mode=` filter applies to positions-derived aggregates only; webhook count, error count, latency p50/p95, skip histogram remain cross-lane and the response surfaces a `notes[]` caveat that the dashboard renders. A future batch could add the column + migration if the lane-filtered metrics become important.

---

## 8. What's pending (priority order)

1. **Wait for trader feedback on `docs/trader-review.md`.** It ends with 7 explicit questions. Prince is sharing the doc with his dad + trader friends. When the answers come back, expect changes to: the rule defaults (capital, daily loss limit, max-open), the symbol universe, per-symbol overrides, possibly the lockout policy (would reopen I6), possibly new safety checks. **This is the only "Prince-side" work that's gating new code.**
2. **Operator deploy onto the Azure VM** (Track A-E, see §11). HIS to drive, but you may be asked to troubleshoot.
3. **Paper-run begins** once deployed. Many days of `global_paper_mode=1` until the dad-trader is convinced.
4. **Promote symbols to live one at a time** via the dashboard.

**Optional future phases (Prince has not committed):**
- **Phase 5 — Shadow mode** (live + paper recording in parallel for the same symbol).
- **Phase 6 — Reports v2** (equity-curve charts, drawdown plots).
- **Phase 2 (revived) — Backtest replay engine** (same Decision Engine, historical signals + OHLC).
- **audit_log mode column** (small, lifts the notes[] caveat off the system report).
- **Per-lane day_lockout** (only if dad asks).

---

## 9. How we work — the orchestration loop

Skills to invoke at session start with the `Skill` tool:

- `superpowers:using-superpowers` (the meta — auto-prompted at session start)
- `superpowers:brainstorming` (before creative work)
- `superpowers:writing-plans` (when turning a brainstorm into a plan)
- `superpowers:subagent-driven-development` (the orchestration loop you'll run)
- `superpowers:test-driven-development` (implementer subagents follow this)
- `superpowers:verification-before-completion` (no success claim without evidence)

**Standard cycle for new work:**

1. **Brainstorm** with Prince (questions one at a time; 2-3 options with trade-offs; he is decisive — don't loop).
2. **Write a plan** to `docs/plans/YYYY-MM-DD-<topic>.md`. **Prose only** — Prince has been clear he does NOT want code in plans. Break into batches of 2-5 cohesive tasks.
3. **Per batch:**
   a. Dispatch ONE implementer subagent (general-purpose, **opus**) with the full task text + scene-setting + the current HEAD SHA as the BASE. Test-first. Commit per task within the batch.
   b. Dispatch a **consolidated reviewer** (opus) on the batch diff — combine spec compliance + code quality in one prompt (this codebase's established pattern since Phase 4). Reviewer verifies INDEPENDENTLY (reads code, runs tests). Don't trust the implementer's claims.
   c. If issues found: loop fixes back to the SAME implementer via `SendMessage` (preserves context). Re-run the reviewer. Only mark batch complete when the reviewer approves (or finding is explicitly documented as deferred).
4. After all batches in a phase: a **final consolidated review** is fair (it caught the Batch J Critical that became all of Batch K).

**Choices Prince has made about how subagents run (stable across sessions):**
- **Use opus** for ALL subagent dispatches (implementer + reviewers). Stated mid-Phase-1, held since.
- **Batch multiple tasks per implementer** — 2-5 cohesive tasks. Do NOT do one task per agent.
- **Work on `main` now** (the prior "never work on main" rule was retired this session when Prince merged + pushed).

**Discipline that has paid off:**
- **TDD throughout.** Every task has a failing test FIRST.
- **Hermetic tests.** No test ever hits a real Angel One URL. Mock SmartAPI HTTP via `Bun.serve` and a `ws` WebSocketServer for the WS streams.
- **Strict TS** with `noUncheckedIndexedAccess`. Typecheck 0 is part of green.
- **Money-safety bar is high.** Reviews caught: naked-position windows, un-transacted money writes, forever-valid session cookies, forgeable-on-default-secret cookies, wrong binary LTP scaling, paper-prefix collision risk, **reconciler-leaks-paper-into-live (Batch J Critical)**, **dual-resolve-mode race (Batch J I2)**. The pattern is to scrutinise failure edges, not just happy paths.
- **Never log secrets.** Logger redacts 16 known keys recursively. Webhook audit redacts `signal.secret`. Shared helper at `src/util/redact.ts`.

**When NOT to dispatch a reviewer:**
- Trivial doc-only commits.
- Polishing a previously-approved batch with one or two clearly-bounded items.
- When Prince explicitly asks for inline work.

**A judgement call you may have to make (precedent from this session):**
When a review finding has *product/trading-rule* content (e.g. should lockout be per-lane?), surface it for Prince. If he delegates back ("up to u"), default to the **fail-safe direction** (the one that blocks trades, never leaks money) AND document the choice explicitly in code so a future reader can see the rationale. That's what was done for I6.

**Trader-facing output:**
When Prince asks for material to share with traders (charts, docs, briefings), use trader vocabulary (SL, target, drawdown, lockout, MIS, CNC) — never tech vocabulary (webhook, server, engine, broker port). The `docs/trader-review.md` is the established style template.

---

## 10. Decisions Prince has locked — do NOT relitigate

| Decision | Settled because |
|---|---|
| Broker = Angel One SmartAPI | Chosen over Zerodha/Sharekhan/Nuvama/Globe (no API or paid API). |
| Lean fetch REST + `ws` WebSocket (the `smartapi-javascript` SDK was REMOVED) | Hardcoded URL, side-effects, no types, no error semantics. |
| Pure Decision Engine + adapter pattern | Enables paper mode + backtest. |
| Decision Engine now ALSO emits `mode` on the Decision | Closes the dual-resolveMode race (Batch K.3). Engine stays pure — mode is derived from the same (settings, symbolConfig) snapshot the gauntlet evaluates. |
| TOTP seed in `.env` (Path A, automated) | Path B (OAuth daily login) too much friction. |
| Static IP `20.219.30.202` (Azure Central India) | Already provisioned. Mandatory per SEBI/Angel from 1 Apr 2026. |
| Single-user dashboard | One-operator app. |
| BasTrade lives at `pinescript-agents/BasTrade/` (own git repo, pushed to github.com:Prince-Mendiratta/BasTrade) | His call. |
| Phase 2 (backtest replay) skipped | Per Prince. May revive later. |
| Mode is BINARY (per-symbol paper OR live, never both) | Phase 4. Shadow mode = Phase 5 candidate. |
| Slippage = configurable adverse tick offset, default 1 tick | Per-symbol override. |
| `strategyId` OPTIONAL on the alert contract; literal `"default"` is RESERVED | NULL bucket sentinel; rejected at webhook validator (case-insensitive). Batch K.4. |
| Prose-only plans, no code in plan docs | Stated twice. |
| Subagent dispatches use opus | Stated mid-Phase-1. |
| Batch multiple tasks per implementer | Stated mid-Phase-1. |
| Fresh DBs default to `global_paper_mode = 1` | Fail-safe; operator must EXPLICITLY toggle off. |
| Cross-lane day-lockout is intentional (shared across modes) | Fail-safe; revisit only if dad explicitly asks. Documented at `orderManager.ts:333-343`. This session's I6 call. |
| `main` is the working branch | Prince converged + pushed this session. Don't re-fork `build/phase-0-1`. |

---

## 11. Operator activities Prince still owes

**HIS to drive — not yours.** But you should know the order and where he is so you can pace the conversation. Detailed runbook was delivered conversationally this session; consolidated here:

### Where Prince is right now
- **Track A (Angel):** NOT started.
- **Track B (TradingView Pro):** NOT started.
- **Track C (Azure VM):** VM provisioned at `20.219.30.202`. Nothing else.
- **Track D (.env + smoke test):** depends on A.
- **Track E (TradingView wire):** depends on A + B + D.

### Track A — Angel One (longest lead time — KYC/processing)
1. Have a SmartAPI-enabled Angel One trading account.
2. Register the SmartAPI app at `smartapi.angelone.in` → My Profile → Create an App → **Trading API**. App name `BasTrade`. Redirect URL placeholder (`http://localhost/callback`). Save API Key + API Secret (Secret shown once).
3. Enable TOTP at `smartapi.angelbroking.com/enable-totp` → scan QR with authenticator app AND **copy the base32 seed** (NOT the 6-digit code). Goes into `.env` as `ANGEL_TOTP_SECRET`.
4. Whitelist the static IP `20.219.30.202`: My Profile → My APIs → IP whitelist. **Mandatory** since 1 Apr 2026.
5. Yields: `ANGEL_API_KEY`, `ANGEL_CLIENT_CODE`, `ANGEL_MPIN`, `ANGEL_TOTP_SECRET`.

### Track B — TradingView
1. TradingView's Webhook URL alert action requires a paid plan (tier-feature split changes — confirm on `tradingview.com/pricing`). Prince can defer paying by using curl in Track D first.

### Track C — Azure VM bring-up
Assuming Ubuntu (most common Azure default; swap apt→dnf for RHEL).
1. SSH; `sudo apt update && sudo apt upgrade -y`.
2. Install Bun 1.3+: `curl -fsSL https://bun.sh/install | bash`; verify `bun --version`.
3. `git clone git@github.com:Prince-Mendiratta/BasTrade.git /opt/bastrade && cd /opt/bastrade && bun install && mkdir -p data`.
4. `bun test` on the box — must show 360 pass.
5. HTTPS termination — recommend Caddy + a domain (two-line config + auto-TLS). Alternative: nginx + certbot. Open port 443 in Azure NSG.
6. Process supervisor — `/etc/systemd/system/bastrade.service` with `ExecStart=<bun path> run start`, `WorkingDirectory=/opt/bastrade`, `EnvironmentFile=/opt/bastrade/.env`, `Restart=always`, `User=<user>`.

### Track D — first `.env` + smoke test
1. Generate secrets: `openssl rand -hex 32` → `SESSION_SECRET`; same → `WEBHOOK_SECRET`.
2. `cp .env.example .env` and fill secrets + the four Angel values from Track A.
3. `sudo systemctl restart bastrade`; `journalctl -u bastrade -f`.
4. `curl https://yourdomain/health` from outside → 200.
5. Log in to the dashboard with `DASHBOARD_PASSWORD`. Green PAPER banner.
6. Generate Session (one click). Confirm Capital with mode=paper. Add ONE symbol with tiny qty.
7. `curl -X POST https://yourdomain/webhook -H 'Content-Type: application/json' -d '{...signal...}'` — validates the pipeline without TradingView.

### Track E — TradingView alert
1. Open indicator in TradingView.
2. Create alert → Once Per Bar Close → Webhook URL `https://yourdomain/webhook`.
3. Body:
   ```json
   {"secret":"<WEBHOOK_SECRET>","symbol":"{{ticker}}","price":{{close}},"barTime":"{{time}}","action":"BUY","strategyId":"<strat>"}
   ```

### Pine signal side
Add `alert()` calls to the indicators in `pine/` that should fire.

---

## 12. Constraints & gotchas

1. **`./data/bastrade.db` IS DEMO DATA right now.** The seeder ran against the default DB path this session. If you `bun run start` you'll see fake trades + fake symbols. If Prince wants a clean DB for a real run, either delete it or re-seed via `DB_PATH=./data/demo.db bun run scripts/seed-demo.ts` (the script honours `DB_PATH`).
2. **The seeded `webhook_secret` is the literal `demo-secret-change-me`.** Change it via the Settings tab (or `.env` + Settings UI) before any real alert points at this DB. Settings table also has `kill_switch=1` (armed) and `global_paper_mode=1` (paper).
3. **Anthropic plan-limit signal:** the May 2026 weekly limit (resets May 26 22:30 IST) was a one-off. If a subagent terminates with a similar message, pause subagent dispatches and ask Prince whether to continue inline.
4. **Test fixtures and `global_paper_mode`:** because the fail-safe default is `1` (paper), any test that needs to assert LIVE semantics MUST explicitly seed `global_paper_mode=0`. Multiple existing tests already do this.
5. **`paper-` order id prefix is the routing key for `cancelOrder`.** Only `PaperBroker` mints IDs starting with `paper-`. SmartAPI IDs are numeric. Hypothetical SmartAPI contract violation acceptable trade-off; do not add a DB lookup on the cancel hot path unless asked.
6. **Schema additive-migration mechanism:** `src/store/db.ts` runs `PRAGMA table_info` + `ALTER TABLE … ADD COLUMN` for any column missing from an old on-disk DB. Every new column MUST be added to that migration list AND to `schema.sql`.
7. **MockBroker vs RoutingBroker in tests:** money-safety tests use `MockBroker` directly (not routed). That's fine. E2E tests exercise RoutingBroker end-to-end.
8. **`OrderManager.modeFromOrderId` invariant:** the broker's order-id prefix is the broker-side source of truth for `positions.mode`. The intent's mode (Batch K) picks the broker, so the two should always agree. Documented at `orderManager.ts:87-90`; not asserted at runtime.
9. **`canChangeMode` checks both `open` AND `pending` rows.** Don't let a mode flip slip through while an entry order is in flight.
10. **EOD square-off for paper** is driven from the reconciler loop's tick (`src/index.ts` calls `wired.paper.runEodSquareOff(new Date())` on every loop). No-ops outside the trading window.
11. **Logger writes to `process.stdout` by default.** Tests inject a buffer sink via `setLogger`.

---

## 13. Memory system

Located at `/Users/princemendiratta/.claude/projects/-Users-princemendiratta-Documents-startup-pinescript-agents/memory/`. The auto-memory system loads `MEMORY.md` into context at session start.

Files there:
- `MEMORY.md` — the index (under 200 lines).
- `auto-order-system.md` — running project context (updated this session through Batch K completion).
- `trader-is-the-end-user.md` — the dad-is-the-trader fact + how to apply it.

**Action when you start:** read `MEMORY.md` (it's auto-loaded). Update `auto-order-system.md` after any major change — the prior agent (this session) updated it through Batch K. Next material update would land when trader feedback drives rule changes.

---

## 14. The exact "first thing to do" list (updated for this handover)

The next move is gated on Prince. **Do NOT auto-dispatch any subagents.** The work likely coming next is one of:

(A) **Trader feedback arrives** → small rule-change tweaks (defaults in `settings`, symbol universe, per-symbol overrides, possibly the lockout policy). Plan + small batch.
(B) **Prince hits a deploy issue** on Tracks A-E and wants help troubleshooting. Inline work, possibly small fixes to CLAUDE/README/runbook.
(C) **Prince signals Phase 5 / Phase 6** is on. Brainstorm → plan → batches.
(D) **Something unexpected.** Ask.

Concrete first steps:

1. Read this whole doc.
2. `cd /Users/princemendiratta/Documents/startup/pinescript-agents/BasTrade && git status -s && git log --oneline -10` to confirm state.
3. `bun test` (expect 360 pass) and `bun run typecheck` (expect 0 errors).
4. Read `docs/trader-review.md` so you know what the trader is being asked.
5. Read `docs/plans/2026-05-24-batch-k-batch-j-fixes.md` so you understand Batch K (the last build the prior agent shipped).
6. Read the memory file `auto-order-system.md`.
7. **Ask Prince what mode he's in** — trader feedback iteration, deploy troubleshooting, Phase 5/6, or something else. Don't assume.

---

## 15. If Prince says "Continue."

His shorthand for "you have my approval; proceed without asking again." Don't ask clarifying questions back — execute.

## 16. If Prince says "What are the next steps?" / "What's left?"

Give a clear ordered list — pending tasks first, then phase-level milestones, then operator activities. He values being able to see the path.

## 17. If Prince questions a recommendation ("Are you sure? Web search and confirm")

Do the web search. He's been right to ask. Verify facts before standing behind them, and always include Sources when WebSearch is used.

## 18. Where the next agent's prompt is

See the message Prince sends you — he'll give you a short prompt + a pointer to this doc. Read this doc fully before responding.

---

**End of handoff (v3, 14 June 2026). Good luck.**
