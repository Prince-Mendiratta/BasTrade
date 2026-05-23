# BasTrade

Automated order bridge: **TradingView indicator alerts → Zerodha (Kite Connect)**.
A Bun server (the "brain") receives entry signals via webhook, applies configurable risk rules,
places real orders, and manages exits — all controlled from a password-gated dashboard.

> **Status:** scaffolding. The design is locked (see `docs/specs/`); business logic is built
> in phases via the implementation plan. Nothing trades real money until paper-tested.

## The two sides of this repo

| Side | Where | What |
|------|-------|------|
| **Bridge** (the build) | `src/`, `tests/` | Bun server: decision engine, execution, Kite client, dashboard, sqlite, backtest replay |
| **Signal** (your work) | `pine/` | The TradingView Pine indicators that *fire* the alerts, their Strategy-Tester backtests, plus the Pine v6 reference + skills |

They are coupled only by the **webhook contract** (`docs/specs/design-spec.md` §5), so each side can evolve independently.

## Layout

```
src/
  index.ts        runnable server foundation (health check today)
  config.ts       env/config loading
  engine/         pure Decision Engine + domain types  (types.ts done)
  execution/      order manager, OCO, reconciler
  kite/           Kite REST client, ticker (warm LTP), daily token
  store/          bun:sqlite (schema.sql done)
  dashboard/      password-gated web UI
  backtest/       execution-replay engine
tests/            unit · integration · e2e
docs/specs/       design-spec.md, trading-decisions.md
pine/             Pine v6 docs, your indicator/strategy scripts, templates, examples
```

## Locked trading rules (v1)

Equity only, **long-only, entry-only**. Intraday (MIS) + Delivery (CNC). Fixed shares per symbol.
Stop-loss default 1%, target 2% (per symbol). Exits only on SL/target (+ intraday EOD square-off) —
**TradingView never sends sell signals**. One position per symbol + a global max-open cap. Daily
max-loss (₹) halt. Configurable total capital. A per-symbol **price-band guard** skips entries when
the current price has drifted outside a % band around the signal price.

Full detail + the open items still to confirm: `docs/specs/design-spec.md`.

## Develop

```bash
bun install
cp .env.example .env     # fill in secrets
bun run dev              # http://localhost:8080/health
bun test                 # unit + integration + e2e (built TDD)
```

## Hosting

Needs an always-on **public HTTPS** host (TradingView can't reach localhost). Use `cloudflared`/`ngrok`
for local testing. Each morning requires a one-time Zerodha login (token expires ~6 AM).
