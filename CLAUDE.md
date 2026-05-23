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

## Locked rules (v1)
Equity only · long-only · entry-only · MIS + CNC · fixed shares/symbol · **MARKET** entry · SL 1% / target 2%
(per symbol) · exits only via SL/target (+ intraday EOD square-off) — **TradingView never sends sell signals** ·
**day-lockout after a stop-loss exit** (target exits may re-enter) · one position/symbol + global max-open cap ·
daily max-loss (₹) halt · **total capital re-confirmed each morning** · per-symbol price-band guard ·
**idempotency key** (`symbol+action+barTime`) for dedup.

## Architecture principle
A **pure Decision Engine** (`src/engine`): `decide(signal, market, symbolConfig, settings, openPositions, day) -> Decision`
with no I/O. Live trading and backtest replay are two adapters around the *same* engine. Keep the SmartAPI
WebSocket feed warm so LTP is in-memory (low latency, no REST round-trip on the hot path).

## Broker — Angel One SmartAPI
Free; official Node client `smartapi-javascript`. Auth = TOTP `generateSession(client_code, mpin, totp)` —
scriptable, no OAuth redirect. Products: `INTRADAY`≈MIS, `DELIVERY`≈CNC. Orders: `MARKET`, `STOPLOSS_MARKET`,
`LIMIT`. Symbols use a numeric `symboltoken`. The broker lives behind `src/broker/` and is swappable.
Verify `smartapi-javascript` runs under Bun early (fall back to lean `fetch` + native WebSocket if not).

## Infra
Host: **Azure Central India**, static IP **`20.219.30.202`** (must be registered in the SmartAPI portal).
Public HTTPS required for TradingView webhooks.

## How to work here
- **TDD**: write tests first — unit (engine rules/math, idempotency, lockout, caps), integration (webhook→engine→order, mocked SmartAPI + real sqlite), e2e (full pipeline against a mock SmartAPI server).
- **Minimum latency** on the webhook→order path: no blocking work, async logging, warm clients.
- **Security**: secrets only via `.env`/`config.ts`; webhook guarded by shared secret; dashboard by session auth.
- Follow `src/engine/types.ts` and `src/store/schema.sql` as the source of truth for shapes.
- Do **not** reintroduce the Pine-authoring machinery (file-lock hooks, auto-greetings, video analyzer) from the original starter.

## Status
Design locked; all open items resolved (see design-spec.md §14). Next: a phased, test-driven build plan
(walking skeleton first: one symbol → paper order → SL/target → close).
