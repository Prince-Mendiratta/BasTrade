# BasTrade — Orchestrator Handoff (v4)

> **Update 28 Nov 2026:** the domain moved from `bastrade.prin.se` (lapsed) to **`bastrade.princem.si`** (DNS-only A → 20.219.30.202, Caddy TLS). Old-domain mentions below are historical.

**Last session ended:** 15 June 2026.
**Read this IN FULL before doing anything else.** You are taking over as the orchestrator of this build. You own the *entire* process — brainstorm, plan, dispatch subagents, loop fixes, deploy, keep it moving — not just the next task. You start with **zero conversation history**; everything you need is in this repo + this document. If something isn't here, ask Prince rather than guess.

> **What changed since v3 (14 June 2026):** v3 was written on Prince's laptop for the path `/Users/princemendiratta/...`. **This session ran entirely on the production VM itself**, and we went from "code-complete, waiting on trader feedback" to a **fully deployed, live system** plus a **rebuilt dashboard** and a **working backtest**. Specifically, this session: (1) deployed the core live behind HTTPS; (2) on Prince's direction, **rebuilt the dashboard as a TanStack Start app** (lean-core + control-plane) and cut it over live; (3) restyled it to the **Wise design system**; (4) built a **historical backtest** and ran a **30-day KALYANKJIL** comparison; (5) wrote a **trader-facing report** for Prince's dad. All paths, infra facts, and pending items below are current as of session end.

---

## 0. The single most important orientation facts

- **You are on the production VM** (`prince-remote-dev`, Azure Central India, static IP `20.219.30.202`). This box *is* prod. Be careful — real services are running here.
- **Project root: `/home/prince/BasTrade`** (a standalone git repo). Memory: `/home/prince/.claude/projects/-home-prince-BasTrade/memory/`.
- **The system is LIVE** at `https://bastrade.prin.se` (Practice/paper mode — no real money yet). Two systemd services run it (see §7).
- **Nothing is pushed to `origin` this session.** `main` is ~7 commits ahead of `origin/main`, and the two feature branches are **local-only**. Pushing/merging is pending (Prince's call — see §10).
- **There are 3 active git lines** (see §6): `main`, and two worktrees on feature branches that are NOT yet merged. The live dashboard is currently served *from a worktree* (unusual — see §12).

---

## 1. Who you are, who Prince is, who the trader is

- **You** are the orchestrator. You make documented decisions when they're yours (tech, architecture, code quality, process); you ask Prince when they aren't.
- **Prince** is a software engineer. He owns tech decisions, is decisive, prefers momentum over endless clarification, and dislikes (a) skipping reviews on money/decision paths, (b) jumping to implementation without alignment, (c) being asked things whose answer is in the codebase. This session he was hands-on (gave directions like "use TanStack Start", "use Better Auth", "always prefer background subagents") and pulled you into the deploy.
- **Prince's dad** is the actual end user — a working trader. **Trading-logic decisions are his** (shorting, exits, sizing, re-entry, symbol universe, capital, lockout). Surface these for his review; never silently assume. Trader-facing material uses **trader vocabulary** (SL, target, drawdown, lockout, MIS, ATR, EMA) — never tech vocabulary. Templates: `docs/trader-review.md` and `docs/trader-update-2026-06-15.md`.

---

## 2. What BasTrade is

An automated trading bridge: **TradingView Pine alerts → a Bun/TypeScript core daemon → Angel One (SmartAPI) → real orders on Indian equity**. Entry-only, long-only, MIS + CNC. The whole system runs in **paper mode** (real signals, real LTP feed, simulated fills) with per-symbol promotion to live.

**As of this session it is deployed and live** on the VM, controlled from a TanStack Start dashboard at `https://bastrade.prin.se`.

---

## 3. The locked v1 trading rules (do NOT change without the dad's sign-off)

| Rule | Value |
|---|---|
| Instruments | Equity only — MIS (INTRADAY) + CNC (DELIVERY). No F&O. |
| Symbol gate | Approved list + per-symbol on/off |
| Sizing | Fixed shares per symbol |
| Stop-loss | Fixed %, default 1% |
| Target | Fixed %, 2% |
| Order type | MARKET entry, SL-M stop, LIMIT target |
| Exits | Only SL or target (+ MIS EOD square-off at 15:15). **TradingView never sends sell signals.** |
| Direction | **Long only** (no shorting/flip) |
| Re-entry | After a stop-loss exit, that symbol is **locked out for the day**. Target exits may re-enter. |
| Positions | 1 per symbol + global max-open cap |
| Max daily loss | ₹ amount → halts new entries |
| Total capital | Re-confirmed each morning |
| Price-band guard | Per-symbol % floor/ceiling vs the signal's reference price |
| Dedup | Idempotency key = `symbol + action + barTime` |

**Open trading questions surfaced this session (for the dad — see §10):** the actual strategy (KK v9) trades **long AND short** with **ATR exits**; BasTrade v1 is **long-only with fixed 1%/2%**. So (a) should shorting be added? (b) ATR vs fixed exits? The backtest quantified this.

---

## 4. Architecture (UPDATED — lean core + control-plane)

The system is now **two processes** behind one Caddy reverse proxy:

```
                          Caddy (TLS, bastrade.prin.se)
                          ├─ /webhook , /health  → CORE  (Bun, :8080)
                          └─ everything else      → DASHBOARD (Node, :3000)

CORE (the trading brain — UNCHANGED, the load-bearing seam)        DASHBOARD (control-plane, NEW)
  Bun + TS, src/, systemd bastrade.service, :8080                   TanStack Start app, web/, systemd bastrade-web.service, :3000
  • pure Decision Engine decide() (§ never break this)              • Better Auth (operator login) — Node + better-sqlite3
  • webhook → engine → OrderManager → AngelBroker/PaperBroker       • split-screen login, floating-sidebar shell, dark/light (Wise)
  • SmartAPI WS LTP feed, order updates, reconciler, sqlite         • screens: Home / Positions+Log / Symbols / Reports / Settings / Setup
  • TOTP session, capital, lockout, halt, reports JSON+CSV          • a SERVER-ONLY "core-client" logs into the core + proxies its API
```

**Core principle (unchanged, sacred):** the Decision Engine `decide(signal, market, symbolConfig, settings, openPositions, day) -> Decision` is a **pure function** — no I/O, no clock, no broker ref. Live trading AND backtest replay are adapters around the *same* engine. **Never make it impure.**

**The big architectural decision this session:** Prince said "move the **entire** app to TanStack Start." We **discarded the all-in version** (re-platforming the money-critical daemon into a React SSR framework was high-risk right before going live) in favour of **lean core + control-plane**: the trading core stays exactly as it was (Bun, untouched, all its tests green), and the **new dashboard is a separate TanStack Start app** that talks to the core's existing JSON API. The dashboard's *server side* is the only thing that calls the core — it reuses the core's own login + holds the session cookie; the browser never touches the core. So **zero core changes** were needed for the whole dashboard rebuild.

**Auth boundary:** Better Auth guards the operator at the dashboard layer (the auth Prince/dad *see*). The core's own HMAC-cookie login is reused internally by the dashboard's server-only core-client (`bt_session` cookie, re-login once on 401). This is why the core didn't need to change.

---

## 5. The strategy + the backtest data

- **Strategy:** *KK Intra & Positional v9* — a trendline breakout/retest system (pivots → support/resistance lines), filtered by 200-EMA trend + a volume spike (≥1.3× 20-bar avg). Trades **long and short** with ATR exits (stop 1.5×ATR, target 3×ATR). 4 alert conditions: an early "touch" pair and a confirmed "retest" pair, each buy & sell.
- **Which alert feeds BasTrade:** **Condition 3 — "BUY — Breakout Retest Confirmed"** (the strategy's actual long entry, `buySignal`). Long-only, so the SELL conditions are ignored.
- **Files:** `script.pine` (the Pine source, repo root) and `KK_Intra_and_Positional_version_9_NSE_KALYANKJIL_2026-06-15.csv` (the TradingView "List of Trades" export, repo root — the backtest input).

---

## 6. Codebase & git lines (current shape)

**`main`** — the core daemon (unchanged this session except a test fix + docs + the trader data). The dashboard and backtest are NOT on main yet.
```
src/            core: engine/ (decide.ts, types.ts), execution/, broker/, server/, store/, dashboard/(OLD vanilla — now superseded), observability/, util/
tests/          unit / integration / e2e (bun test)
docs/           HANDOFF.md (this), trader-review.md, trader-update-2026-06-15.md, specs/, plans/, research/
scripts/        seed-demo.ts (note: NO demo data on this VM — data/ is fresh)
script.pine, KK_..._KALYANKJIL_2026-06-15.csv   (trader strategy + backtest input)
.env            (gitignored, 600 — real secrets + Angel creds)  · data/ (gitignored)
.worktrees/     (gitignored) the two feature worktrees below
```

**`feat/tanstack-control-plane`** (worktree `.worktrees/tanstack-control-plane`, HEAD ~`8710489`) — the **new dashboard**, all under `web/`. TanStack Start (Vite) on **Node**, Tailwind v4, shadcn/ui, Better Auth (better-sqlite3), TanStack Query, Recharts, Vitest + Playwright. Built in 6 reviewed batches + a Wise restyle + a Symbols bugfix. `web/server.mjs` (srvx) is the prod entry. `web/DESIGN.md` = the Wise design reference. **Core `src/` is provably untouched on this branch** (diff is web/ + docs/ only).

**`feat/backtest-replay`** (worktree `.worktrees/backtest-replay`, HEAD ~`baab001`) — the **backtest**, additive to the core: `src/broker/candles.ts` (Angel historical candles `getCandleData`), `src/backtest/` (`replay.ts` pure engine-replay, `ingest.ts` TV-CSV parser, `report.ts`, `multiday.ts`), `scripts/backtest-run.ts` (the runner CLI). Reuses `decide()` unchanged.

**Verify exact HEADs/state with `git -C <dir> log --oneline -5` and `git worktree list`.** Both feature branches are **unmerged and unpushed**.

**Test/green-bar state (branch-specific!):**
- `main`: `bun test` core suite green, `bun run typecheck` 0.
- `feat/backtest-replay`: `bun test` = **413 pass / 0** (360 core + 53 backtest), typecheck 0. (Run with the VM clock in mind — IST normalization is tested under `TZ=UTC`.)
- `feat/tanstack-control-plane`: the **core's bun tests still pass** (src/ untouched); the **dashboard has its own suite** — in `web/`: `bunx tsc --noEmit` clean, `bun run test` (Vitest, ~202), Playwright (~9). The dashboard runs on **Node**, so its server tests are Vitest-node, not `bun test`.

---

## 7. Infra & live deployment (NEW — all done this session)

- **Domain:** `bastrade.prin.se` → `20.219.30.202` (Prince set the DNS). **Caddy** terminates TLS (Let's Encrypt, auto-renew) and routes: `/webhook*` + `/health*` → core `:8080`; everything else → dashboard `:3000`. Config: `/etc/caddy/Caddyfile`. **Rollback backup:** `/etc/caddy/Caddyfile.bak.precutover` (restores the core-only routing).
- **Core service:** `systemd bastrade.service` → `bun run src/index.ts`, port 8080, `WorkingDirectory=/home/prince/BasTrade`, `EnvironmentFile=/home/prince/BasTrade/.env`, `Restart=always`.
- **Dashboard service:** `systemd bastrade-web.service` → `node server.mjs`, port 3000, `WorkingDirectory=/home/prince/BasTrade/.worktrees/tanstack-control-plane/web`, `EnvironmentFile=…/web/.env`. **It runs from the worktree** (see §12 gotcha). Unit artifact also at `web`'s `docs/deploy/`.
- **Angel One SmartAPI:** the app is registered, the static IP whitelisted, and **the creds are validated working** (a real `generateSession` mints jwt+feed; historical-candle API confirmed live, 375 RELIANCE candles fetched). Client code `P61210812`. Creds live in `/home/prince/BasTrade/.env` (`ANGEL_API_KEY/CLIENT_CODE/MPIN/TOTP_SECRET`) — gitignored, mode 600. **Never commit `.env`.**
- **Dashboard secrets/operator:** `web/.env` (gitignored, 600) holds `BETTER_AUTH_SECRET`, `OPERATOR_EMAIL=prince.mendi@gmail.com`, `OPERATOR_PASSWORD` (Prince's chosen password — already seeded into `web/data/auth.db`), `CORE_BASE_URL=http://127.0.0.1:8080`, `CORE_DASHBOARD_PASSWORD` (the core's hardened password). The operator account is **seeded** (login verified end-to-end over HTTPS).
- **Node v24** is installed on the VM (the dashboard needs it; the core uses Bun 1.3.14).
- **Security note:** the core's `DASHBOARD_PASSWORD` was hardened this session (it had been a weak ~3-char quoted value). After cutover the core's `/api/login` is no longer publicly routed (Caddy sends only `/webhook`+`/health` to the core), so Better Auth is the only public login. The Angel creds + operator password are in the prior session's chat transcript (Prince can rotate if he cares).

**Redeploy the dashboard** (after any `web/` change): `cd /home/prince/BasTrade/.worktrees/tanstack-control-plane/web && npm run build && sudo systemctl restart bastrade-web`. (Use `npm`, not `bun`, for install/build — better-sqlite3 must build for Node.)

---

## 8. What's been built — phase by phase

| Phase / work | Status | Outcome |
|---|---|---|
| 0 — Walking skeleton | ✅ | toolchain, sqlite, broker port, OCO order manager, webhook e2e |
| 1 — Production system | ✅ | full gauntlet, idempotency, SmartAPI REST+WS, TOTP, fills, OCO, lockout, halt, capital, auth, dashboard, reconciler |
| 2 — Backtest replay | ✅ (revived this session) | see "Backtest" below — the seam was finally used |
| 3 — Hardening + observability | ✅ | feed auto-connect, order updates + poller fallback, reconciler loop, logger + /api/metrics |
| 4 — Paper/Analysis mode | ✅ | paper broker, per-symbol routing, per-mode halt+capital, strategyId, reports JSON+CSV |
| K — Batch J fixes | ✅ | reconciler scope, capital UI, resolve-mode-once, system-report filter, atomic mode flip |
| **Deploy (this session)** | ✅ **LIVE** | Caddy+TLS, systemd, .env, Angel creds validated, core password hardened |
| **Dashboard → TanStack Start (this session)** | ✅ **LIVE** | 6 reviewed batches + Wise restyle + Symbols fix; cut over at `bastrade.prin.se` |
| **Backtest (this session)** | ✅ **RAN** | date-range runner; 30-day KALYANKJIL system-vs-strategy report |

**Dashboard batches (all background opus implementer + consolidated reviewer, approved):** 1 scaffold/theme/floating-sidebar shell; 2 Better Auth + split-screen login + server-only core-client; 3 read-path screens; 4 reports + charts; 5 mutations (promote-to-live, kill-switch, capital, generate-session — security-reviewed: every mutation RPC is auth-gated server-side); 6 deploy wiring (`server.mjs`, systemd/Caddy artifacts). Then: Wise restyle (fixed a dark-mode "black on blue" contrast complaint), and a Symbols bugfix (the server-only `core-client` was leaking into the `/symbols` client bundle via a value-import of `CoreClientError` → extracted to a client-safe module + added a CI regression guard).

**Backtest:** B1 historical candles, B2 pure replay harness around `decide()`, B3 ingest + report + runner — all reviewed; a final review caught a **CRITICAL timezone bug** (offset-less TV timestamps parsed in the host's UTC zone → every signal skipped as `outside_hours` → silently empty backtest) + a drawdown-ordering bug + honesty/halt fixes (all fixed + verified under `TZ=UTC`). Then the ingest parser was fixed for the **real** TV export columns, and the runner extended to a **date range** (per-day fresh-state replay + cross-day aggregation).

**30-day KALYANKJIL result (2026-05-13 → 06-12), for the dad:** BasTrade (long-only, 1%/2%, 3:15) = 5 trades, 80% win, **+₹114.64**, max DD ₹105.76; the strategy's longs (ATR) = 6 trades, 50% win, +₹0.95, DD ₹274.05; **8 shorts dropped** in window (full file = 136 longs / 128 shorts). Caveats: tiny sample, long-only (half the strategy is shorts), idealized fills. Written up in `docs/trader-update-2026-06-15.md`.

---

## 9. How we work — the orchestration loop (READ THIS)

**Skills to invoke at session start (Skill tool):** `superpowers:using-superpowers` (auto), `brainstorming` (before creative work), `writing-plans`, `subagent-driven-development`, `test-driven-development`, `verification-before-completion`, `using-git-worktrees`. For UI work: `ui-ux-pro-max`, `shadcn`. For the stack: `tanstack-start-best-practices`, `better-auth-best-practices`.

**Standard cycle:** brainstorm (one question at a time, 2-3 options + a recommendation; Prince is decisive — don't loop) → write a **prose plan** to `docs/plans/YYYY-MM-DD-*.md` (**NO code in plans** — Prince has said this repeatedly) → per batch: dispatch ONE implementer, then a consolidated reviewer; loop fixes back to the same implementer via SendMessage; only mark complete when the reviewer approves or a finding is explicitly deferred.

**Standing rules Prince has locked about subagents:**
- **Use opus for ALL subagent dispatches.**
- **ALWAYS prefer background subagents** (`run_in_background: true`) — directed this session; run workstreams in parallel, name each agent (so you can SendMessage fix-loops), don't poll (you're re-invoked on completion).
- **Batch 2–5 cohesive tasks per implementer** — not one task per agent.
- **Reviews are non-negotiable on money/decision/security paths.** This session reviews caught: the reconciler-leak Critical (carried), the backtest timezone Critical, the Symbols client-bundle leak, and verified the mutation auth boundary. Implementers verify INDEPENDENTLY (re-run tests, read code, check bundles) — don't trust claims.
- **Same-worktree race:** never run two committing subagents in the same worktree at once. Either sequence them (SendMessage the same agent next) or use separate worktrees.

**Discipline that paid off:** TDD (failing test first; this session we even required *separate* test/impl commits so test-first is auditable); hermetic tests (never hit a real Angel URL — mock it); strict TS, `noUncheckedIndexedAccess`; never log/commit secrets; for trader output use trader vocabulary.

**Judgement calls:** when a review finding is a *trading-rule* matter (shorting, exits), surface it for the dad. When it's tech and Prince delegates, decide + document it in code. For prod-affecting actions (cutover, restarts), confirm with Prince and stage with a rollback.

---

## 10. What's pending (priority order)

1. **Decisions for the dad** (gating real refinement): shorting (the strategy is ~half shorts, dropped by v1)? ATR vs fixed 1%/2% exits? symbol universe? defaults (capital, daily-loss, max-open, per-symbol SL/target)? — surfaced in `docs/trader-update-2026-06-15.md`, awaiting his reply.
2. **Wider/longer backtests** — the runner now does date ranges + real TV exports; run more symbols / the full ~13 months for a sample big enough to trust (the 30-day KALYANKJIL was only ~6 longs).
3. **Operator go-live tasks** (Prince's to drive; you guide): wire the **TradingView alert** (Condition 3 BUY) at `https://bastrade.prin.se/webhook`, *Once Per Bar Close*, body carrying `WEBHOOK_SECRET`; then the morning ritual (Setup → Generate Session → Confirm Capital → enable symbols); **paper-run** for as many days as the dad wants; then **promote symbols to Live one at a time**.
4. **Housekeeping (parked — Prince's call):** **merge** `feat/tanstack-control-plane` + `feat/backtest-replay` → `main`; **relocate** the dashboard out of the worktree to `/home/prince/BasTrade/web` and repoint `bastrade-web.service`; **push** to `origin` (nothing is pushed yet); **re-sign** the GPG-unsigned feature-branch commits (see §12).

**Parked / minor (do only if asked):** the trader doc can be rendered to PDF / pasted / tone-tweaked (Prince was offered, hadn't chosen); a stray Angel **API Secret** sits on a comment line in the core `.env` (unused — we don't need it; harmless); the v3 carry-overs below.

**Carried from v3 (still open, lower priority):** `audit_log` has no `mode` column (system-report cross-lane caveat); per-lane day-lockout (only if the dad asks); Phase 5 (shadow mode) / Phase 6 (reports v2) — Prince hasn't committed.

---

## 11. Decisions locked — do NOT relitigate

| Decision | Why |
|---|---|
| Broker = Angel One SmartAPI; lean `fetch` REST + `ws` (SDK removed) | v1/v2 calls |
| Pure Decision Engine + adapters; engine emits `mode` | load-bearing seam; backtest is a 2nd adapter |
| **Dashboard = a separate TanStack Start app (lean core + control-plane), NOT the all-in re-platform** | this session — keep the money-path daemon untouched/low-risk |
| **Better Auth for the operator; core's own login reused internally by the server-only core-client** | dashboard auth without changing the core |
| **Dashboard runs on Node + better-sqlite3; core on Bun** | TanStack Start/Better Auth are Node-first; the VM has Node 24 |
| Tailwind v4 + shadcn/ui + Recharts; **Wise design system** (`web/DESIGN.md`) | Prince's call; fixed the dark-mode contrast |
| Backtest: **Condition 3** BUY feeds BasTrade; **1%/2%** exits; **long-only**; KALYANKJIL **qty 29** | trader-confirmed for the test |
| **opus for all subagents; ALWAYS background; batch 2–5 tasks; prose-only plans** | Prince, stable across sessions |
| Fresh DBs default to `global_paper_mode = 1` | fail-safe |
| `main` is the working branch (the old "never work on main" rule is retired) | from v3 |
| TOTP seed in `.env` (Path A) · static IP `20.219.30.202` · single-user | from v1–v3 |

---

## 12. Constraints & gotchas (READ — these will bite you)

1. **The dashboard is served from a git WORKTREE** (`.worktrees/tanstack-control-plane/web`). That's unusual for prod. Redeploy = build there + `sudo systemctl restart bastrade-web`. Cleaner long-term: merge to main + relocate to `/home/prince/BasTrade/web` (parked housekeeping).
2. **GPG signing hangs for subagents** (`commit.gpgsign=true`, pinentry can't prompt). Subagents commit with `-c commit.gpgsign=false` → feature-branch commits are **unsigned**. Your own interactive `main` commits sign fine. Re-sign at merge if Prince wants signed history.
3. **Dashboard install/build uses `npm`, not `bun`** — `better-sqlite3` is a native module that must build for the Node runtime. There are two lockfiles by design (bun.lock for dev/test, package-lock.json for the Node runtime).
4. **The VM clock is UTC.** Anything date/time-sensitive must normalize to **IST (+05:30)** — this caused the backtest CRITICAL bug. The engine is IST-aware; new date code must be too. (A previously-passing test was also date-fragile and was fixed this session.)
5. **SmartAPI historical-candle API rate-limits** rapid sequential calls (HTTP 403). The runner has `--fetch-delay-ms` (default 1500) pacing + one retry.
6. **The candle endpoint constant** (`CANDLE_DATA_PATH` in `src/broker/candles.ts`) wasn't in the research doc — it was a best-guess, now **validated live** (works). Don't "fix" it.
7. **`curl --compressed` + grep on saved HTML gives false negatives** (encoding). To inspect served HTML, use raw `curl <url> | head -c N`.
8. **`.env` (core + `web/.env`) are gitignored, mode 600, hold real secrets + Angel creds + the operator password.** NEVER commit them or echo their values. `data/` is gitignored. Root `*.png` is gitignored (screenshot junk).
9. **Two services, two runtimes:** `bastrade.service` (core, Bun, :8080) and `bastrade-web.service` (dashboard, Node, :3000), both fronted by Caddy. Restarting either is a prod action.
10. **Money-path / engine untouched:** all dashboard + backtest work is provably additive to / separate from the core `src/`. Keep it that way — the `decide()` engine and the order manager are sacred.
11. **No demo data on this VM** (unlike v3's note). `data/` is fresh; the core DB is created on first run, `global_paper_mode=1`.
12. **e2e auth (dashboard)** uses its own seeded e2e sqlite, separate from the real `web/data/auth.db`.

---

## 13. Memory system

At `/home/prince/.claude/projects/-home-prince-BasTrade/memory/` (auto-loaded `MEMORY.md`). Files (recreated this session — the old machine's didn't migrate):
- `MEMORY.md` — index.
- `auto-order-system.md` — running project state (current through this session: deploy, dashboard, backtest, Wise, Symbols fix).
- `prefer-background-subagents.md` — the always-background directive.
- `trader-is-the-end-user.md` — the dad-is-the-trader fact + how to apply it.

**Action:** read `MEMORY.md` at start; update `auto-order-system.md` after meaningful changes.

---

## 14. How to run the backtest

The runner is `scripts/backtest-run.ts` on **`feat/backtest-replay`** (worktree `.worktrees/backtest-replay`). It needs the core's `.env` for Angel creds. Example (the 30-day run we did):
```
cd /home/prince/BasTrade/.worktrees/backtest-replay
bun --env-file=/home/prince/BasTrade/.env run scripts/backtest-run.ts \
  --symbols KALYANKJIL --from 2026-05-13 --to 2026-06-12 \
  --trades /home/prince/BasTrade/KK_Intra_and_Positional_version_9_NSE_KALYANKJIL_2026-06-15.csv \
  --qty 29
```
`--date` still works (single day). It mints a session, fetches real 1-min candles per signal-day, replays the strategy's confirmed **long** entries through `decide()` + simulates 1%/2% + 3:15 exits, and writes a system-vs-strategy report (console + `data/backtest/*.md`/`.json`). Read-only — it never places orders. To run a new symbol, get its TradingView "List of Trades" CSV export (see `docs/trader-update`/the conversation for the steps), and pass `--symbols X --trades file.csv --qty N`.

---

## 15. The exact "first thing to do" list

1. Read this whole doc.
2. `cd /home/prince/BasTrade && git status -s && git log --oneline -8 && git worktree list` — confirm the 3 lines, all clean, nothing pushed.
3. Confirm the system is live: `curl -s https://bastrade.prin.se/health` (→ 200) and `sudo systemctl is-active bastrade bastrade-web caddy`.
4. Read `MEMORY.md` + `auto-order-system.md`.
5. Read `docs/trader-update-2026-06-15.md` (what the dad has) and skim `docs/plans/2026-06-14-*.md` (the dashboard + backtest plans).
6. Sanity-check green bars per branch (§6) only if you're about to build on one.
7. **Ask Prince what mode we're in** — likely one of: (A) trader feedback from the dad → rule changes; (B) wider backtests; (C) operator go-live (wire TradingView, paper-run); (D) the merge/push/relocate housekeeping; (E) Phase 5/6; (F) something else. **Don't auto-start.**

## 16. Shorthands
- **"Continue."** = proceed without asking again; execute.
- **"What's next / what's left?"** = give a clear ordered list (pending → milestones → operator tasks).
- **"Are you sure? Web search and confirm."** = do the web search, verify, cite sources. He's been right to ask.

---

**End of handoff (v4, 15 June 2026). The system is live; the next moves are the dad's feedback and the go-live wiring. Good luck.**
