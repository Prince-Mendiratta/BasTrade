# BasTrade — Claude Code Instructions

## What this project is
An automated order bridge: **TradingView indicator alerts → Zerodha (Kite Connect)**. A **Bun + TypeScript**
server (the "brain") receives entry signals via webhook, applies risk rules, places real orders, manages
exits, and is controlled from a password-gated dashboard. This is **not** the Pine Script authoring
assistant it was scaffolded from — the `pine/` folder and the `pine-*` skills are here only to help
author/maintain the TradingView indicators that *generate* the signals.

## Read first
- `docs/specs/design-spec.md` — the technical design (architecture, decision engine, contract, data model, NFRs, build phases, open items).
- `docs/specs/trading-decisions.md` — the trading rules signed off by the end user (the trader).

## Locked rules (v1)
Equity only · long-only · entry-only · MIS + CNC · fixed shares/symbol · SL 1% / target 2% (per symbol) ·
exits only via SL/target (+ intraday EOD square-off) — **TradingView never sends sell signals** ·
one position/symbol + global max-open cap · daily max-loss (₹) halt · configurable total capital ·
per-symbol price-band guard around the signal price.

## Architecture principle
A **pure Decision Engine** (`src/engine`): `decide(signal, market, symbolConfig, settings, openPositions, day) -> Decision`
with no I/O. Live trading and backtest replay are two adapters around the *same* engine. Keep the Kite
ticker warm so LTP is in-memory (low latency, no REST round-trip on the hot path).

## How to work here
- **TDD**: write tests first. Coverage spans unit (engine rules/math), integration (webhook→engine→order with mocked Kite + real sqlite), and e2e (full pipeline against Kite sandbox/mock).
- **Minimum latency** on the webhook→order path: no blocking work, async logging, warm clients.
- **Security**: secrets only via `.env`/`config.ts`; webhook guarded by shared secret; dashboard by session auth.
- Follow `src/engine/types.ts` and `src/store/schema.sql` as the source of truth for shapes.
- Do **not** reintroduce the Pine-authoring machinery (file-lock hooks, auto-greetings, video analyzer) from the original starter.

## Open items still to confirm with the user
Order type (proposing market + band guard), re-entry cooldown after a stop-out, dedupe window, whether
total-capital resets daily, and the hosting target. See `design-spec.md` §14.
