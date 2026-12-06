# Dashboard: the simple layout (Dec 2026)

Branch `feat/v2-simple-ux`. The dashboard had eight pages and a daily form. Now it has four pages and
one morning button. Paper trading needs no daily paperwork. Every engine rule and safety gate is
unchanged.

## The four pages

| Page | What it is for |
|---|---|
| **Today** (`/`) | One status line: "Ready: paper trading NIFTY1!", or "Not ready: <the one thing to do>" with the button that fixes it. **Start the day**. Health strip (Angel login, prices, trading on/paused, paper/live, market). Today's P&L, open positions and the latest alerts in plain words. Health details fold away at the bottom. |
| **Trades** (`/trades`) | Tabs: Positions (open + recent closed, P&L), Alerts (every TradingView alert and what was done with it, from the core's alert inbox), Reports, System log (the raw audit log). |
| **Symbols** (`/symbols`) | The table, one-click **Add NIFTY futures**, and a shorter Add dialog. |
| **Settings** (`/settings`) | Trading (paper/live, take new trades = the kill switch, webhook URL + secret), Money & risk, the TradingView alert helpers (the one strategy alert first), Advanced (folded). |

Old URLs still work: `/setup` → Today, `/positions` → Trades, `/reports` → Trades → Reports,
`/futures` → Settings → Advanced. `/latency` is still a page ("Alert timing"), linked from Advanced.

## The morning

**Start the day** does, in one click:

1. the Angel login (`POST /api/session`), if there is no session from **today** (IST). Yesterday's
   session does not count (`/api/status` `sessionToday`);
2. only if a symbol trades **live**: today's capital confirmation (`POST /api/capital`, mode live) with
   the **saved** live capital and the saved futures margin budget. The trader's rule "capital
   re-confirmed each morning" stays for live; it is one click instead of a form.

Paper needs nothing else:

- **Paper capital confirms itself.** The worker treats the paper lane as confirmed when a paper
  capital above ₹0 is saved (`src/execution/standingCapital.ts`). The shared day flag
  (`day_state.capital_confirmed`) is never written for it, so switching to live later in the day
  still needs the morning click. `decide()`'s `capital_not_confirmed` gate itself is unchanged.
- **The futures margin budget is a standing setting** (`settings.fut_margin_budget_standing`,
  `futMarginBudgetStanding` on `PUT /api/futures-settings`). The budget in force is the one confirmed
  for today, else the standing one (`dayStateRepo.effectiveFutMarginBudget`). `/api/status`
  `futMarginBudget` is that budget; `futMarginBudgetToday` and `futMarginBudgetStanding` are its parts.
- The 09:05 capital page (Telegram) and the digest no longer nag when only paper trades and a paper
  capital is saved. A live symbol keeps both.

## First-run defaults

On boot (`src/index.ts` → `wireApp({ firstRunDefaults: true })`), once (marker
`settings.first_run_defaults_at`), never overwriting a value that is set:

| Setting | Default | Applied when |
|---|---|---|
| Leverage cap | 5 | NULL |
| Max ₹ risk per futures trade | 7,000 | NULL |
| Last futures entry | 15:00 | NULL, and not after the futures square-off |
| Expiry-day cut-off | 14:30 | NULL |
| Daily max-loss | ₹15,000 | 0 (= off) |
| Kill switch | armed | brand-new database only |
| Max open positions | 1 | brand-new database only |

An existing database keeps its kill switch and max open (a disarmed switch may be the trader's
choice). One audit row (`FIRST_RUN_DEFAULTS`) names what was applied. Tests that build an app keep
the schema defaults unless they pass the flag.

**On the production database** this means: any of the four futures values still empty gets its
default, and a daily max-loss of 0 becomes ₹15,000. Nothing else changes.

## Symbols

- **Add NIFTY futures** (shown while `NIFTY1!` is not configured): the one-strategy-alert setup from
  `docs/specs/tradingview-alert-setup.md`. Paper, 1 lot, Long / short / exit, short on, a 100-point
  safety-net stop at the broker, no target, near-month band reference, price band 1 % / 1 %, roll 0.
- **The Add dialog** asks for: the market, the TradingView symbol, Signals, lots (or shares), the
  safety-net stop, and Long / Short. Automatic defaults:
  - futures default to **Long / short / exit**, which turns **Short on**;
  - a `*1!` ticker names its index and uses the **near-month** band reference;
  - price band 1 / 1, roll 0.

  Product, index, chart price, roll and price band sit under **More settings**, which opens by itself
  when one of them has an error.
- A new symbol saves its Long / Short switches with it (`POST /api/symbols` with `create: true`). An
  edit sends a changed switch through the audited sides route; turning Short on for a live symbol
  still asks first.

## Settings → Money & risk

One form over two routes: paper capital, live capital, daily loss limit and max open positions
(`PUT /api/settings`, which now also takes `paperTotalCapital` / `totalCapital` > 0 without
confirming the day), and the futures margin budget and max loss per futures trade
(`PUT /api/futures-settings`). Only changed values are sent.

## Checks

- Core: `tests/integration/simpleUx.standing.test.ts`, `simpleUx.notify.test.ts`,
  `simpleUx.firstRun.wiring.test.ts`, `tests/unit/firstRunDefaults.test.ts`.
- Web: `tests/today-lib.test.ts`, `money-risk-lib.test.ts`, `symbol-presets.test.ts`,
  `settings-simple.test.tsx`, `strategy-alert.test.tsx` (the four commands pinned byte for byte to the
  setup guide), `symbols-preset-route.test.tsx`.
- Playwright specs are updated for the new pages; they need the browser build Playwright 1.60 expects
  (see `docs/testing.md`).
