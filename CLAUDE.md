# BasTrade — Claude Code Instructions

## What this project is
An automated order bridge: **TradingView indicator alerts → Angel One (SmartAPI)**. A **Bun + TypeScript**
server (the "brain") receives entry signals via webhook, applies risk rules, places real orders, manages
exits, and is controlled from a password-gated dashboard. This is **not** the Pine Script authoring
assistant it was scaffolded from — the `pine/` folder and the `pine-*` skills are here only to help
author/maintain the TradingView indicators that *generate* the signals.

## Read first
- `docs/specs/design-spec.md` — the technical design (architecture, decision engine, contract, data model, gauntlet, NFRs, build phases, broker).
- `docs/specs/trading-decisions.md` — the trading rules signed off by the end user (the trader).

## Locked rules (v2: long + short)
Equity + **index futures** (fixed lots, **intraday MIS only** — carry-forward/NRML is hard-disabled until F7;
futures entries are LIMIT and stops SL-L because algo MARKET is refused on NFO; see `docs/plans/2026-11-28-v2-wave2.md`
Futures) · entry-only · **BUY opens a LONG, SELL opens a SHORT** (SELL never closes a long; TradingView
never sends exits) · per-symbol `allowLong` (default on) / `allowShort` (default **off**) · **shorts MIS only** ·
MIS + CNC longs · fixed shares/symbol · equity entries a marketable **LIMIT** and stops **SL-L** (one stored setting,
`eq_order_policy`: `limit_sll` default, `market_slm` = the legacy MARKET / SL-M rollback; a switch never touches an open
position; see `docs/runbooks/order-types.md`; order types live ONLY in `src/execution/orderPolicy.ts`) ·
SL 1% / target 2% (per symbol; a short's stop is above the fill, target below) · exits only via SL/target
(+ intraday EOD square-off / buy-back) · **day-lockout after a stop-loss exit, per symbol, either side**
(target exits may re-enter) · one position/symbol (either side; an opposite alert is skipped) + global
max-open cap · daily max-loss (₹) halt · **total capital re-confirmed each morning** · per-symbol price-band
guard · **idempotency key** (`symbol+action+barTime`) for dedup · wire TradingView **indicator alert
conditions** (KK v9 Condition 3 BUY / Condition 4 SELL), **never strategy order-fill alerts** — with ONE
exception (decided by Prince, 2026-12-04): the trader's chosen **single strategy alert** ("Order fills
only", message exactly `{{strategy.order.alert_message}}`), where every order carries its own BasTrade
JSON in `alert_message` (open BUY → `BUY`, open SELL → `SELL`, every close → `EXIT`; a v3 symbol, e.g.
NIFTY1! with `pine/scripts/s2.pine`; `docs/specs/tradingview-alert-setup.md` "One alert for a strategy").
Indicator alerts remain supported.
**v3 is opt-in per symbol** (`signalMode: "v3_long_short_exit"`; default `v2_entry_only` = the rules
above, unchanged; `docs/specs/trading-decisions-v3-signals.md`): GO LONG / GO SHORT / EXIT alerts ·
an opposite alert closes the position (cancel-proven → flatten) and opens the other side only after
the close is **booked** · EXIT closes only its own `strategyId`'s position from an earlier bar, even
late · broker stop in **points** (default 30, per symbol; stocks ≤ 10% of the price), **no target** by
default · a delayed chart's (`{{exchange}}` `*_DLY`) entry is refused, its EXIT still closes.

## Architecture principle
A **pure Decision Engine** (`src/engine`): `decide(signal, market, symbolConfig, settings, openPositions, day) -> Decision`
with no I/O. Live trading and backtest replay are two adapters around the *same* engine. Keep the SmartAPI
WebSocket feed warm so LTP is in-memory (low latency, no REST round-trip on the hot path).

## Broker — Angel One SmartAPI
Free; official Node client `smartapi-javascript`. Auth = TOTP `generateSession(client_code, mpin, totp)` —
scriptable, no OAuth redirect. Products: `INTRADAY`≈MIS, `DELIVERY`≈CNC. Orders: `LIMIT`, `STOPLOSS_LIMIT` (what we
send), `MARKET`, `STOPLOSS_MARKET` (legacy rollback only). Symbols use a numeric `symboltoken`. The broker lives behind `src/broker/` and is swappable.
Verify `smartapi-javascript` runs under Bun early (fall back to lean `fetch` + native WebSocket if not).

## Infra
Host: **Azure Central India**, static IP **`20.219.30.202`** (must be registered in the SmartAPI portal).
Public HTTPS required for TradingView webhooks.

## How to work here
- **TDD**: write tests first — unit (engine rules/math, idempotency, lockout, caps), integration (webhook→engine→order, mocked SmartAPI + real sqlite), e2e (full pipeline against a mock SmartAPI server).
- **Testing** — `docs/testing.md` has the "what changed → what to run" table. In short:
  - `bun run test:quick` while coding;
  - `bun run test:core` (whole suite once, parallel, plus the typecheck) before every hand-over and every merge;
  - add `test:web` / `test:sims` where the table says so, and `test:release` before a deploy.

  New tests must be parallel-safe. Run a new test alone ×5.
- **Minimum latency** on the webhook→order path: no blocking work, async logging, warm clients.
- **Security**: secrets only via `.env`/`config.ts`; webhook guarded by shared secret; dashboard by session auth.
- Follow `src/engine/types.ts` and `src/store/schema.sql` as the source of truth for shapes.
- Do **not** reintroduce the Pine-authoring machinery (file-lock hooks, auto-greetings, video analyzer) from the original starter.

## Status
Design locked; all open items resolved (see design-spec.md §14). Next: a phased, test-driven build plan
(walking skeleton first: one symbol → paper order → SL/target → close).
