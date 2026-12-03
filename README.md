# BasTrade

Automated order bridge: **TradingView indicator alerts → Angel One (SmartAPI)**.
A Bun server (the "brain") receives entry signals via webhook, applies configurable risk rules,
places real orders, and manages exits — all controlled from a password-gated dashboard.

> **Status:** Phase 0–1 + 3 + 4 complete — full pipeline wired end-to-end against a mock
> SmartAPI server in tests (`tests/e2e/fullPipeline.test.ts`). Ships with a built-in
> **paper-mode simulator** behind the same Broker port the live SmartAPI client uses;
> fresh DBs default to global paper mode on (fail-safe). Promote individual symbols to
> live from the dashboard once you've watched the Reports tab convince you. Nothing
> trades real money until you flip a symbol off paper.

## The two sides of this repo

| Side | Where | What |
|------|-------|------|
| **Bridge** (the build) | `src/`, `tests/` | Bun server: decision engine, execution, broker (SmartAPI) client, dashboard, sqlite, backtest replay |
| **Signal** (your work) | `pine/` | The TradingView Pine indicators that *fire* the alerts, their Strategy-Tester backtests, plus the Pine v6 reference + skills |

They are coupled only by the **webhook contract** (`docs/specs/design-spec.md` §5), so each side can evolve independently.

## Layout

```
src/
  index.ts        thin process entrypoint (auth check → scrip-master → wireApp → reconcile → serve)
  bootstrap.ts    production wiring factory (used by index.ts AND the e2e test)
  config.ts       env/config loading
  engine/         pure Decision Engine + domain types
  execution/      order manager (fills, OCO, lockout, P&L), startup reconciler
  broker/         Angel One SmartAPI client, WebSocket LTP feed, daily TOTP session, order poller
  server/         webhook handler, dashboard JSON API, auth, capital/session routes, static
  store/          bun:sqlite + typed repositories + schema
  dashboard/      static control-panel UI
tests/            unit · integration · e2e (all hermetic — mock SmartAPI HTTP+WS)
docs/specs/       design-spec.md, trading-decisions.md
docs/research/    angelone-smartapi.md (build-ready reference)
pine/             Pine v6 docs, your indicator/strategy scripts, templates, examples
```

## Locked trading rules (v1)

Equity only, **long-only, entry-only**. Intraday (MIS) + Delivery (CNC). Fixed shares per symbol.
marketable **LIMIT** entries and **SL-LIMIT** stops (since Dec 2026 — NSE refuses algo MARKET orders;
the legacy MARKET / SL-M is kept as a rollback setting, `docs/runbooks/order-types.md`); stop-loss default 1%, target 2%
(per symbol). Exits only on SL/target (+ intraday EOD square-off) — **TradingView never sends sell
signals**. After a **stop-loss** exit a symbol is **locked out for the day** (a target exit may
re-enter). One position per symbol + a global max-open cap. Daily max-loss (₹) halt. **Total capital
re-confirmed each morning.** A per-symbol **price-band guard** skips entries when the current price has
drifted outside a % band around the signal price. Duplicate alerts are dropped via an **idempotency key**
(`symbol+action+barTime`).

Full detail + the (now resolved) decisions: `docs/specs/design-spec.md`.

## Develop

```bash
bun install
cp .env.example .env     # fill in secrets (SmartAPI creds + webhook/dashboard secrets)
bun run dev              # http://localhost:8080/health
bun test                 # unit + integration + e2e (built TDD)
```

Every `bun test` run preloads `tests/setup/networkGuard.ts` (registered in `bunfig.toml`). It
makes `fetch`, the global `WebSocket` and the `ws` client throw `Network blocked in tests: <url>`
for any of these:

- production (`bastrade.princem.si`, `20.219.30.202`);
- Angel One (`*.angelone.in`, `*.angelbroking.com`);
- the VM's local services: :8080, :80 and :443 on any local address, and :3000 and :8787 on any
  host.

Tests run their own servers on OS-picked loopback ports, which stay allowed. The guard also covers
`fetch.preconnect`, `node:http`/`node:https` `request`/`get` and `Bun.connect`. What remains uncovered
is listed in the header of `tests/setup/networkGuard.ts`.

**Always run `bun test` from the repo root.** Bun reads `bunfig.toml` from the current directory
only. `tests/` and each test directory have their own `bunfig.toml` preloading the guard as a
backstop, and a test fails if one is missing. Run from anywhere else, no guard is installed.

### TradingView alerts and the emulator

The exact text to paste into the TradingView alert dialog lives in
`contracts/tv-alert.buy.json` (Condition 3) and `contracts/tv-alert.sell.json` (Condition 4).
`tests/contract/alertContract.test.ts` checks it against `parseSignal` and `decide()`. The trader's
setup guide is `docs/specs/tradingview-alert-setup.md`. Note that the Pine script's own built-in
messages are plain text and are rejected as `invalid_json`.

`scripts/tv-emulate.ts` sends the same alert TradingView would. It checks for a 200 within 3 s,
prints the `x-trace-id`, and with `--follow` prints the trace timeline:

```bash
read -rs TV_EMULATE_SECRET && export TV_EMULATE_SECRET   # or --secret-file; never inline / on argv
bun scripts/tv-emulate.ts --one --symbol RELIANCE --action BUY --price 1245.25 [--follow]
bun scripts/tv-emulate.ts --duplicate | --bad-secret | --text-plain   --symbol … --price …
bun scripts/tv-emulate.ts --csv <List-of-Trades.csv> --symbol KALYANKJIL --speed 60 [--dry-run]
```

The default target is `http://127.0.0.1:8799/webhook`. The emulator only sends to a target whose
`/health` reports `service: "bastrade"` and `instance: "dev"` or `"test"`. The server sets
`instance` from `BASTRADE_INSTANCE`, and an unset value reports `"prod"`. The emulator also refuses
any address that reaches production: the public host, the static IP, or any local address on
:8080/:80/:443. It never follows redirects. `--i-know-this-is-prod` overrides the production checks.
The full options are in the setup guide.

## Hosting

Runs on **Azure, Central India**, static IP `20.219.30.202` (register it in the SmartAPI portal — order
placement is rejected from other IPs). Needs always-on **public HTTPS** (TradingView can't reach
localhost; use `cloudflared`/`ngrok` for local testing). Each morning, generate the SmartAPI session
(TOTP-based, one click) and confirm today's capital before trading.

## Paper → Live runbook (Phase 4)

A brand-new deployment defaults to **global paper mode ON** — every webhook routes through
the in-process simulator, no real orders are placed. Promote symbols to live one at a time,
on your schedule, after the Reports tab convinces you.

1. **Register the static IP** `20.219.30.202` in the SmartAPI portal (My Profile → My APIs → IP
   whitelist). Order placement from any other IP is rejected before it reaches the engine.

2. **Fill `.env`** (copy from `.env.example`):
   - `DASHBOARD_PASSWORD` — long; the operator login.
   - `SESSION_SECRET` — long random string; HMAC key for the dashboard session cookie. An empty
     value will refuse to start the server (fail-closed).
   - `WEBHOOK_SECRET` — the shared secret TradingView puts in each alert body (matches
     `settings.webhook_secret` in the DB).
   - `ANGEL_API_KEY`, `ANGEL_CLIENT_CODE`, `ANGEL_MPIN`, `ANGEL_TOTP_SECRET` — SmartAPI
     credentials. The TOTP secret is the base32 string Angel One shows when you enable 2FA.

3. **Deploy** to Azure Central India (or wherever your static IP lives). Bun 1.3+; `bun install`
   then `bun run start`. Reverse-proxy `:8080` behind HTTPS (Caddy / nginx) so TradingView can
   POST `/webhook`. On a brand-new disk the DB is created with safe defaults: **global paper
   mode ON**, kill switch OFF, `maxOpenPositions=5`, `maxDailyLoss=0`, `totalCapital=0`,
   `paperTotalCapital=0`, hours `09:15–15:15`, empty webhook secret. You fill these from the
   dashboard.

4. **Point a TradingView alert** at `https://<your-host>/webhook`, message *Once Per Bar Close*,
   body (no whitespace required):
   ```json
   {"secret":"<WEBHOOK_SECRET>","symbol":"{{ticker}}","price":{{close}},"barTime":"{{time}}","action":"BUY","strategyId":"chained-lr"}
   ```
   Use Webhook URL (HTTP), Method POST. The optional `strategyId` (string, `[A-Za-z0-9_-]{1,32}`)
   groups trades on the Reports tab by strategy — leave it out and they bucket as "default".
   SELL alerts are intentionally ignored — exits run on server-side SL/target.

5. **Each trading morning**: open the dashboard, log in, click *Generate Session* (mints the daily
   TOTP-authenticated SmartAPI session) and *Confirm Capital*. The capital page accepts a `mode`
   — confirm paper's cap if you're paper-trading, live's cap once you start promoting symbols.
   Both lanes can be confirmed; `capital_confirmed` is shared (one confirm covers both for the day).
   The engine refuses to trade without a session + confirmed capital, outside trading hours, or
   with the kill switch disarmed.

6. **Paper-trade until the Reports tab convinces you**: leave global paper mode ON. Add the
   symbols you want to test, set tiny `qty` values, point TradingView at the webhook. The
   Reports tab's *System* view shows latency, skip-reason histogram, paper vs live order counts,
   and the current open-positions snapshot. The *Strategy* view groups closed P&L by
   `(symbol, strategyId, mode)` with trades / win rate / gross+net P&L / drawdown — filter by
   date range, mode, symbol, or strategyId, and download CSV from either sub-view.

7. **Promote ONE symbol to live** when its paper numbers are good: Symbols tab → that row's
   *Promote to Live* button → confirm in the modal. The next entry signal for that symbol now
   routes real money. The mode-change guard rejects the flip while an active position is open;
   close it first. The audit log records every flip (`mode_changed:paper->live`).

8. **Going fully live** is the rare end-state: Settings → uncheck **Global paper mode** (the
   banner across the top flips from green "paper" to loud "LIVE armed"). Symbols not flagged
   paper will now route real money. Most operators never need this — graduating symbols one at
   a time is the safer pattern.

The reconciler runs on boot to align the DB to Angel's view if anything was squared off
externally (Angel's ~3:20 PM RMS intraday close, manual cancel from the broker app, etc.).
