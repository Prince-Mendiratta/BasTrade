# BasTrade

Automated order bridge: **TradingView indicator alerts → Angel One (SmartAPI)**.
A Bun server (the "brain") receives entry signals via webhook, applies configurable risk rules,
places real orders, and manages exits — all controlled from a password-gated dashboard.

> **Status:** Phase 0–1 complete — full pipeline wired end-to-end against a mock SmartAPI
> server in tests (`tests/e2e/fullPipeline.test.ts`). Ready to paper-run; see the checklist
> below. Nothing trades real money until you walk through it on tiny size first.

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
**MARKET** entries (the price-band guard is the price protection); stop-loss default 1%, target 2%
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

## Hosting

Runs on **Azure, Central India**, static IP `20.219.30.202` (register it in the SmartAPI portal — order
placement is rejected from other IPs). Needs always-on **public HTTPS** (TradingView can't reach
localhost; use `cloudflared`/`ngrok` for local testing). Each morning, generate the SmartAPI session
(TOTP-based, one click) and confirm today's capital before trading.

## Paper-run checklist (first time live)

Before pointing a TradingView alert at the server with real money, walk through this once
on tiny size on a low-volatility symbol. Every step is reversible.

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
   POST `/webhook`. On a brand-new disk the DB is created with safe defaults (kill switch OFF,
   `maxOpenPositions=5`, `maxDailyLoss=0`, `totalCapital=0`, hours `09:15–15:15`, empty webhook
   secret) — you'll fill these from the dashboard.

4. **Point a TradingView alert** at `https://<your-host>/webhook`, message *Once Per Bar Close*,
   body (no whitespace required):
   ```json
   {"secret":"<WEBHOOK_SECRET>","symbol":"{{ticker}}","price":{{close}},"barTime":"{{time}}","action":"BUY"}
   ```
   Use Webhook URL (HTTP), Method POST. SELL alerts are intentionally ignored — exits run on
   server-side SL/target.

5. **Each trading morning**: open the dashboard, log in, click *Generate Session* (mints the daily
   TOTP-authenticated SmartAPI session) and *Confirm Capital* (records today's total capital
   cap). The engine refuses to trade without both — and refuses to trade outside trading hours,
   or while kill-switch is OFF, or with an unconfirmed capital.

6. **Start small**: enable ONE low-volatility symbol with tiny quantity (e.g. 1 share at most a
   few hundred rupees notional). Watch the dashboard's *Recent log* — every webhook should land
   as either a `PLACE` decision (an order goes through) or a `SKIP` with a clear reason. Verify
   protective SL+target orders appear on Angel's order book within a second of the entry fill.

7. **Grow gradually**: once a few full lifecycles (entry → exit) round-trip cleanly, raise the
   quantity, then add more symbols. Re-confirm capital each morning. The reconciler runs on boot
   to align the DB to Angel's view if anything was squared off externally (Angel's ~3:20 PM RMS
   intraday close, manual cancel from the broker app, etc.).
