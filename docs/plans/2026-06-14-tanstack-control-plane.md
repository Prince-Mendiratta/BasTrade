# BasTrade Control-Plane — TanStack Start dashboard (migration plan)

> **For agentic workers:** REQUIRED SUB-SKILL: use `superpowers:subagent-driven-development` to implement this plan batch-by-batch. One background implementer (opus) per batch, then a consolidated reviewer (opus); loop fixes back to the same implementer via SendMessage. Relevant skills the implementer MUST invoke: `tanstack-start-best-practices`, `tanstack-router-best-practices`, `tanstack-query-best-practices`, `shadcn`, `better-auth-best-practices`, `ui-ux-pro-max`.
>
> **Prose only — no code in this plan.** TDD throughout: every task writes its failing test first. The new app's green-bar = `bun test` (app suites) + `bunx tsc --noEmit` both clean at the end of each task's commit. **The core's existing 360 Bun tests must remain green and untouched.**

**Goal:** Replace the vanilla dashboard with a high-quality TanStack Start control-plane app (dark+light, floating-sidebar shell, split-screen login, charts) without modifying the live trading core.

**Architecture:** Lean core + control-plane. The existing Bun daemon (engine, broker, webhook, WS feeds, order manager, reconciler, `bun:sqlite`) stays exactly as deployed on `:8080`. A new TanStack Start app serves the dashboard and authenticates the operator with Better Auth; its **server side** is the only thing that talks to the core, by reusing the core's existing login and proxying the core's JSON API. The browser never calls the core directly. At cutover, Caddy routes `/webhook` + `/health` to the core and everything else to the new app.

**Tech stack:** TanStack Start (on Bun) · TanStack Router + Query · Tailwind CSS · shadcn/ui · Better Auth (own SQLite store) · a charting lib (shadcn charts/recharts by default; implementer may add a trading-series lib for the equity curve) · Vitest (unit/component) + Playwright (e2e).

---

## Ground rules (apply to every batch)

- **Do not modify anything under `src/` of the core, `tests/`, `schema.sql`, or the core's `package.json`.** If a task seems to require a core change, STOP and flag it for the orchestrator — the design is meant to need zero core changes.
- The new app lives in a new top-level directory **`web/`** with its own `package.json`, its own `node_modules`, its own test config. It is a sibling of the core, not a rewrite of it.
- The browser talks only to the TanStack app. The TanStack **server** talks to the core at `CORE_BASE_URL` (default `http://127.0.0.1:8080`), authenticating once with the core's `DASHBOARD_PASSWORD` (read from the app's env), holding the resulting session cookie server-side, and re-logging-in on 401. Secrets never reach the browser.
- Every interactive piece is keyboard-accessible, responsive, and works in both themes. Follow `ui-ux-pro-max` for palette, typography, spacing, and states.
- Commit per task. Conventional messages (`feat(web): …`, `test(web): …`, `chore(web): …`).

## Core API surface the app must mirror (read these from the running core / `src/server/*` for exact shapes)

`POST /api/login`, `POST /api/logout`, `GET /api/status`, `GET /api/symbols` (+ mutations), `GET /api/settings` (+ mutations), `GET /api/positions`, `GET /api/log`, `GET /api/metrics`, `POST /api/capital`, `POST /api/session`, `GET /api/reports/system`, `GET /api/reports/strategy` (+ `?format=csv`). The implementer maps each screen to these endpoints and must not invent fields — confirm shapes against `src/server/dashboard.ts`, `reports.ts`, `capital.ts`, `session.ts` and the current `src/dashboard/app.js`.

## File structure (new — all under `web/`)

- `web/` — TanStack Start project root (config, `package.json`, Tailwind, shadcn registry).
- `web/app/routes/` — file routes: `__root`, `/` (Home), `/symbols`, `/positions`, `/reports`, `/settings`, `/setup`, `/login`.
- `web/app/components/` — shell (floating sidebar, top bar, theme toggle), shadcn primitives, charts, data tables, forms, modals.
- `web/app/lib/core-client.ts` — server-only core API client (login + cookie cache + typed proxy helpers).
- `web/app/lib/auth/` — Better Auth server + client config; route guards.
- `web/app/server/` — server functions that wrap `core-client` calls for each screen.
- `web/data/auth.db` — Better Auth's SQLite store (gitignored).
- `web/tests/` — Vitest unit/component tests; `web/e2e/` — Playwright specs.

---

## Batch 1 — Scaffold, design system, theming, app shell

**Outcome:** the app boots in dev, has the floating-sidebar + main-content shell, true dark/light theming with a persisted toggle, and a working Vitest+Playwright harness — but no real data yet.

**Tasks**
- Scaffold a TanStack Start app under `web/` targeting Bun; add Tailwind and initialize shadcn/ui (its `components.json`, base tokens). Add a root layout. Verify `bun run dev` serves a page and `bunx tsc --noEmit` is clean.
- Define the theme system: light + dark token sets as CSS variables wired into Tailwind, a theme provider that respects system preference and persists the user's choice, and a visible toggle in the shell. Test-first: a component test asserting the toggle flips the document theme attribute and persistence is read on mount.
- Build the **floating-sidebar shell**: a detached, rounded, elevated sidebar with nav items (Home, Symbols, Positions, Reports, Settings, Setup), a top bar (page title, mode banner placeholder, theme toggle, account menu placeholder), and a main content area. Responsive: sidebar collapses to an overlay on narrow viewports. Test-first: render the shell, assert nav items present and active-route highlighting works.
- Stand up the test harness: Vitest config + one passing component test (the theme toggle), and a Playwright config + one smoke spec that loads the shell. Wire `web` test scripts.

**Done when:** dev server renders the themed shell in both modes; theme toggle test + shell test + Playwright smoke pass; typecheck clean.

---

## Batch 2 — Better Auth, split-screen login, route protection, core-client

**Outcome:** the operator logs in via a split-screen page backed by Better Auth; all app routes except `/login` are protected; the server-only core client can authenticate to the core and proxy a call.

**Tasks**
- Configure Better Auth (server + client) with a SQLite store at `web/data/auth.db`, email+password (single operator). Provide a one-time seed path that creates the operator account from app env (operator email + password). Test-first: auth server unit test for successful login and rejected bad password.
- Build the **split-screen login page**: one side a branded/marketing-style panel (product identity, a tasteful visual, theme-aware), the other the sign-in form (validation, error states, loading state, both themes). Test-first: component test for validation + error rendering.
- Add route protection: an authed layout that redirects unauthenticated users to `/login`, and a sign-out action in the account menu. Test-first: guard test (unauthed → redirect; authed → render).
- Implement `web/app/lib/core-client.ts` (server-only): logs into the core with `DASHBOARD_PASSWORD`, caches the session cookie, retries login on 401, and exposes typed GET/POST helpers against `CORE_BASE_URL`. Test-first: unit test with a mocked fetch asserting it logs in once, reuses the cookie, and re-logins after a 401. **No real network in tests.**

**Done when:** login/logout works end-to-end in dev against Better Auth; protected routes redirect; core-client unit tests pass; typecheck clean.

---

## Batch 3 — Read-path data integration + Home / Positions / Symbols / Settings (read)

**Outcome:** the four primary screens render real core data through server functions + TanStack Query.

**Tasks**
- Add server functions wrapping `core-client` for `status`, `symbols`, `positions`, `log`, `settings`. Test-first: each server function unit-tested against a mocked core-client returning representative payloads.
- Add TanStack Query hooks for those endpoints (sensible stale times; the status/positions polled on an interval). Test-first: hook tests with a mocked query client.
- **Home:** mode banner (green PAPER / red LIVE), today's P&L cards (paper and live separately), deployed capital, open-position count, kill-switch state. Test-first: render with mocked status, assert the right values/states.
- **Positions & Log:** a data table of open+closed trades (entry, exit, exit reason, P&L, strategy, mode) and a live activity log including skipped signals with reasons. Test-first: table render + empty state.
- **Symbols (read)** and **Settings (read):** render the symbol universe and global settings as tables/forms in read mode (mutations come in Batch 5). Test-first: render with mocked data.

**Done when:** the four screens show live core data in dev; server-function + hook + render tests pass; typecheck clean.

---

## Batch 4 — Reports + charts

**Outcome:** the Reports screen presents strategy and system reports with charts and CSV export.

**Tasks**
- Server functions + hooks for `reports/system` and `reports/strategy` (with date/mode/symbol/strategy filters), plus a CSV passthrough that streams the core's `?format=csv`. Test-first: server-function tests with mocked core-client; assert filters are forwarded and the cross-lane `notes[]` caveat is surfaced.
- **Strategy report:** filterable table (symbol × strategy × mode: trades, win-rate, gross/net P&L, max drawdown) with a CSV download button. Test-first: render + filter interaction.
- **Charts (both themes, accessible):** equity curve, P&L by group, win-rate, and a drawdown chart, derived from the report data. Keep chart-data transforms in pure helpers. Test-first: unit-test the transforms (report rows → chart series) and a render smoke for each chart.
- **System report:** webhook volume, latency p50/p95, skip-reason histogram, open snapshot — rendering the core's cross-lane caveat note where applicable. Test-first: render with mocked system payload.

**Done when:** Reports renders charts + tables from live data, CSV downloads, transforms unit-tested; typecheck clean.

---

## Batch 5 — Mutations + control actions

**Outcome:** every control the operator needs works, proxied to the core, with confirmations preserved.

**Tasks**
- Symbols: toggle on/off and edit qty / SL% / target% / band%, and **Promote to Live** (modal must carry the cross-lane day-lockout note from the current UX). Server functions proxy the core mutations; optimistic update or refetch on success. Test-first: mutation server-function tests + the promote modal's confirm flow.
- Settings: edit global rules (max-open, daily-loss, trading window, global paper toggle, webhook secret) and the kill-switch. Test-first: mutation flow + validation.
- Capital: per-mode (paper/live) capital confirm matching the core's `{amount, mode}` contract, with the mode selector. Test-first: posts the selected mode; assert the right lane.
- Setup: **Generate Session** (proxies `POST /api/session`, surfaces success/Angel error), confirm-capital, and a read-only panel showing the TradingView webhook URL + how to wire it. Test-first: session action success + error rendering.

**Done when:** all mutations work in dev against the core; confirmations intact; mutation tests pass; typecheck clean. **Still zero core changes.**

---

## Batch 6 — Deploy wiring + cutover

**Outcome:** the app is production-served alongside the core, with Caddy routing and a systemd unit, and the runbook updated.

**Tasks**
- Production build of the `web` app on Bun; document the build + serve commands. Add a `bastrade-web.service` systemd unit (own port, e.g. `:3000`, `Restart=always`, `EnvironmentFile`).
- Update the Caddyfile: route `/webhook` and `/health` to the core (`:8080`), everything else to the web app (`:3000`). Keep TLS as-is.
- Playwright e2e against the running stack (login → see live data → exercise one read and one mutation against a non-destructive setting in paper mode).
- Update `README.md` runbook + this repo's deploy notes to describe the two-process topology. Provide a cutover checklist and a rollback (revert Caddy to serve the core's built-in dashboard).

**Done when:** the new dashboard is reachable over HTTPS, the webhook still reaches the core, e2e passes, runbook updated. Cut over only on green.

---

## Out of scope / explicitly not touched
- The core `src/`, `tests/`, `schema.sql`, `bun:sqlite` DB, and the 360 Bun tests (must stay green throughout).
- The webhook contract and the engine. The dashboard is a control-plane only.
- The 1-day backtest (separate plan, parallel workstream).

## Definition of done (whole migration)
- All 6 batches reviewer-approved; `web` Vitest + Playwright suites green; `web` typecheck clean; **core `bun test` still 360/0**.
- New dashboard live over HTTPS, webhook unaffected, runbook updated, rollback documented.
