# Runbook: a practice session at any hour (Wave 2 T1 — `angel-sim` + `sim-run`)

**What it is:** the REAL core (`src/index.ts`, unmodified, LIVE routing through `AngelBroker`) runs a
whole trading day against **angel-sim**, a fake Angel One on loopback, on a **simulated clock**.
Alerts come from `tv-emulate`, rendered from the checked-in TradingView template. The golden
scenarios are asserted through the trace API, and the §6 invariants I1–I7 must hold at the end.
**Who runs it:** anyone, any time (weekends, nights). It never contacts Angel or production.
**What it costs:** nothing. It uses a fresh temp dir, OS-picked loopback ports, and
`BASTRADE_INSTANCE=test`.

---

## 1. Commands cheat-sheet

```bash
cd /home/prince/BasTrade            # any checkout; nothing is read from .env

# The golden day (≈ 5 min wall): 10× in the action windows, 200× in the quiet stretches between
bun scripts/sim-run.ts

# Variations
bun scripts/sim-run.ts --list                     # the scenarios
bun scripts/sim-run.ts --seed 7                   # another seeded fill / jitter draw
bun scripts/sim-run.ts --speed 20 --warp 400      # faster (less margin for the core's timers)
bun scripts/sim-run.ts --flat                     # FLAT order-update messages instead of NESTED
bun scripts/sim-run.ts --poller                   # the core on ANGEL_USE_ORDER_POLLER=1
bun scripts/sim-run.ts --fill '{"slippageJitterTicks":3,"stopSlippageTicks":2}'
bun scripts/sim-run.ts --only S01,S02 --keep      # a subset; keep the temp dir (DB + core.log)
bun scripts/sim-run.ts --report /tmp/sim.json     # the full report as JSON as well

# A standalone fake Angel, for driving a dev core by hand
bun scripts/angel-sim.ts --symbols RELIANCE:2885:1245,TCS:11536:3400 --speed 10
bun scripts/angel-sim.ts --symbols RELIANCE:2885 --candles ./data/recorded-candles/RELIANCE --path pessimistic
bun scripts/angel-sim.ts --symbols RELIANCE:2885 --ticks ./data/recordings --ticks-day 2026-11-27
#   → prints the ANGEL_* URLs + SIM_CLOCK to give the core. Start the core with:
#   BASTRADE_INSTANCE=test PORT=<free> DB_PATH=/tmp/x/bt.db ANGEL_INSTRUMENT_MASTER_CACHE_PATH=/tmp/x/sm.json \
#     ANGEL_…=… SIM_CLOCK='…' DASHBOARD_PASSWORD=… SESSION_SECRET=… \
#     bun --preload ./src/sim/clockPreload.ts src/index.ts
#   Faults:  curl -s -XPOST 127.0.0.1:<rest>/sim/fault -d '{"kind":"ltp_refuse","ms":20000}'
#   State:   curl -s 127.0.0.1:<rest>/sim/state     Clock: curl -s 127.0.0.1:<rest>/sim/clock
```

**Exit codes (sim-run):** 0 = every scenario, the morning checks and I1–I7 passed. 1 = something
failed: the report lists every failed check with what was seen instead. 2 = a usage error.

**Reading the report.** The config block states the exact test configuration: date, speeds, seed,
the whole fill model, the exchange latency, the settings, and the confirmed capital (rule:
trader-facing results always state their configuration). It also shows:
- one line per scenario with its checks;
- the invariants;
- **per-stage latency** in wall ms (see §5 for how it is measured);
- the P1 alerts the core raised. Several are the expected result of an injected fault;
- the core's error log lines;
- counts and wall time.

---

## 2. What happens (the moving parts)

```
 sim-run (this process)                                   the REAL core (child process)
 ┌────────────────────────────┐   REST / LTP ws / order ws  ┌──────────────────────────────────┐
 │ angel-sim   ◄──────────────┼─────────────────────────────┤ bun --preload src/sim/clockPreload│
 │  matching engine (seeded)  │                             │     src/index.ts (unmodified)     │
 │  replay prices · faults    │   POST /webhook, /api/*     │  temp DB · BASTRADE_INSTANCE=test │
 │ tv-emulate + the scenarios ├────────────────────────────►│  AUTO_MINT_SESSION=1              │
 └────────────────────────────┘                             └──────────────────────────────────┘
          both read SIM_CLOCK (one deterministic wall → sim mapping; no clock server)
```

1. **The simulated clock** (`src/sim/clock.ts`). One spec, `{wallEpochMs, segments:[{at, speed}]}`,
   is computed by every process independently: angel-sim, the driver, and the core through its
   preload. A core restarted mid-run picks the day up exactly where it is. Focus windows run at
   `--speed` and the stretches between them at `--warp`. Time **never jumps**, so every rate-based
   check in the core keeps working: feed staleness, the watchdogs, the supervisor's cadence, and
   alert age.
2. **The guard** (`src/sim/guard.ts`). Sim time is switched on ONLY by the preload. The preload
   refuses to start (exit 78) unless:
   - all four Angel URLs (`ANGEL_REST_BASE_URL`, `ANGEL_WS_URL`, `ANGEL_ORDER_UPDATE_URL`,
     `ANGEL_INSTRUMENT_MASTER_URL`) are **set** (unset means the production default) and point
     at a **loopback** host on a non-production port;
   - `BASTRADE_INSTANCE` is `test` or `dev` (unset means `prod`);
   - `DB_PATH`, `ANGEL_INSTRUMENT_MASTER_CACHE_PATH` and `PORT` are explicit, and not the
     production DB, cache or ports;
   - when recording is on, `RECORDER_DIR` is explicit and not the production one.

   `sim-run` also builds the core's env from scratch. Only PATH, HOME and TMPDIR pass through,
   with `--env-file` pointing at an empty file and the cwd set to the temp dir. So no shell
   variable or `.env` credential can reach the sim core.
3. **angel-sim** (`src/sim/angelSim.ts`, extending the drills' `MockSmartApi`):
   - **REST:** login, place, modify, cancel, order book, trade book, positions, holdings and
     quote. It also serves the scrip master at the CDN path.
   - **LTP WebSocket:** Angel's binary LTP frames, with header auth, subscribe and unsubscribe,
     ping/pong, pre-open ticks from 09:00 to 09:08, and a snapshot when you subscribe.
   - **Order-update WebSocket:** JSON in the documented **nested** shape (`order-status`
     AB00–AB11 plus `orderData`) or the **flat** shape, using the field names the canary
     runbook lists.
   - **Matching:** a seeded fill model (`src/sim/matching.ts`) runs on every replayed price
     point. A push sent while the order socket is down is **lost**, and counted as lost.
4. **The scenarios** (`src/sim/golden.ts`) run concurrently, each on its own symbols, with the
   account-wide state choreographed (the file header shows the timeline). Every alert goes
   through `tv-emulate`, with `{{timenow}}` set to sim time. The decision is read from the trace's
   `inbox.done` mark. The position, exit and P&L come back on `GET /api/traces/:id`.

### The golden scenarios

| id | golden # (plan / research §4.4) | scenario |
|---|---|---|
| S01 | 1 | long → target; the stop is cancelled (OCO); a target exit may re-enter |
| S02 | 2 | long → stop → day lockout; the next alert is SKIPped `stopped_out_today` |
| S03 | 15 (short mirror) | short → target (SELL opens a short; the target is a BUY-LIMIT below) |
| S04 | v2 rule | an opposite alert on an open symbol is SKIPped `position_exists` |
| S05 | 3 | a duplicate alert is SKIPped `duplicate`; exactly one entry at the broker |
| S08 | stale | an alert TradingView fired 5 min ago is SKIPped `stale`; no order |
| S16 | 4 | a wrong webhook secret gets 401 and is never decided |
| S06 | 7 (cap) | 5 positions are open, so the 6th is SKIPped `max_positions` |
| S12 | 12 | the order-update socket is down while a target fills; the supervisor heals from the book |
| S10 | session expiry | the session expires mid-day: ONE re-mint, both sockets swap tokens, the next entry trades |
| S11 | 9 (feed drop) | the LTP feed is refused for 20 s: a live alert is HELD, then placed once ticks return |
| S14 | 13 | restart mid-position: the core is SIGKILLed, the stop fills while it is down, and the reboot books `stop_loss` plus the lockout |
| S07 | capital | an entry costing more than the confirmed capital left is SKIPped `insufficient_capital` |
| S09 | 7 (halt) | a big stop takes realized P&L below −₹1 500, so the next entry is SKIPped `daily_loss_halt` |
| S15 | cancel-pending | at the 15:00 square-off Angel only ACKs HDFCBANK's cancels (applied 5 s later): no double sell |
| S13 | 14 | the 15:00 MIS square-off flattens every open position (`eod`); the broker ends flat with nothing working |

The morning is also checked: the auto-mint at 08:45 runs, and the capital is confirmed at 09:05
(the trader's one click, via `POST /api/capital`).

---

## 3. What it proves, and what it doesn't (versus Angel live)

**Proves** (against the production binary, in LIVE routing, at any hour):
- the wiring and lifecycle of the real code path. That covers `AngelBroker` and its payloads,
  `SmartApiRest` (auth, rate-limit waits, timeouts), `LtpFeed` / `parseLtpTick`,
  `WSOrderUpdates` / `mapOrderUpdate` (both shapes), `OrderManager` and the OCO, the supervisor
  and reconciler, the SessionManager (auto-mint, re-mint), the FeedManager (watchdog,
  reconnects), the alert inbox and worker, and the R3b square-off;
- restart and reconnect behaviour: a real SIGKILL of the core, plus socket drop, refuse and
  half-open at the TCP level;
- caps, lockout, halt, staleness and dedup over a full day;
- the invariants I1–I7 on the final state;
- the latency of **our own** code.

**Does NOT prove:**
- **Angel's real wire shapes.** The order-update shape is still the documented guess until the
  live canary pins it (`docs/runbooks/live-canary.md`). The order book's `ordertag` echo is
  **assumed** (the sim echoes it, and `sim-run` sets `ORDERTAG_ECHO_VERIFIED=1` only for the
  sim core).
- **Real fill quality, queue position, or Angel/NSE rejections we have not modelled.** That
  includes MPP conversion of MARKET orders, RMS margin rejections, the 15:15–15:20 entry block,
  and CAS rules.
- **TradingView's own timing and delivery failures,** or the network paths to Angel and
  TradingView.
- **Whether Angel replays order updates after a reconnect.** angel-sim does not. That is the
  pessimistic assumption, and the supervisor must heal.

### Fidelity gaps (what the sim cannot model)

| Gap | Effect |
|---|---|
| Filesystem mtimes are wall time (the scrip-master cache age, recorder files) | When the sim date is ahead of today, the core does a boot "stale cache" refresh from angel-sim. Harmless. |
| `fetch` itself and Bun's native socket timers (ws handshake / close internals) run on wall time | At 10× a network timeout is effectively 10× more lenient in sim terms. |
| The LTP socket sends LTP-mode (1) frames only; quote / snap modes are not encoded | The trading feed only uses LTP mode. The tick recorder is off in the sim. |
| `getCandleData` is not served | The backtest's candle fetch is not exercised (it has its own fixtures). |
| One price per symbol (no bid/ask, depth or volume); intrabar candle paths are a heuristic | Fills are "at LTP ± ticks", not against a book. |
| No margin / RMS model, no MPP, no exchange price-band circuit beyond the configurable ±band | A real RMS reject, or MARKET→LIMIT conversion, is not reproduced unless scripted with `rejectPlaces`. |
| Trace stage durations are sim µs (performance is virtualised too) | The report divides them by the speed in force. That is exact for CPU-bound stages inside one focus window. |
| The OS clock (`timedatectl` / `chronyc`) is read for real by the clock-health check | Its offset is real, and the core's drift check stays ≈ 0 (both clocks are patched). |

---

## 4. How to add a scenario

1. In `src/sim/golden.ts`, add a `Scenario` to `goldenScenarios()`:
   - `id`, `golden` (which plan scenario it covers), `title`;
   - `symbols`: the symbols it **owns**, each with a token, a price and a scripted `path`
     (`[IST time, price]` waypoints, linear between them);
   - `focus`: the sim windows that must run at `--speed`;
   - `run(ctx)`: `await w.sleepUntil("HH:MM:SS")`, `await w.alert(label, {symbol, action, …})`,
     faults on `w.sim` (`expireSession`, `failNextAuthed`, `rateLimitNext`, `bookDown`,
     `ltpFeed` / `orderFeed` `.drop()` / `.refuse(ms)` / `.halfOpen(ms)`, `cancelLatency(fn, ms)`,
     `rejectPlaces(fn)`), the core (`w.core.kill()` / `start()` / `stop()`), then checks:
     `ctx.expect(label, ok, detailWhenFailing)`.
   - Helpers: `decided(ctx, alert, "PLACE"|"SKIP", reason)` (the trace's `inbox.done`),
     `closedWith(ctx, alert, "target"|"stop_loss"|"eod")`, `openProtected(ctx, alert)` (a working
     stop at the broker), `lockedOut(w, symbol)`.
2. **Mind the account-wide state.** Max-open is 5, capital ₹5 L, daily loss ₹1 500, and the
   halt fires at ~09:36. Fit the scenario into the timeline in the file header, or give it a
   window where it cannot change another scenario's outcome. Entries after S09's halt are
   always SKIPped.
3. Run it alone with `--only SXX --keep`, then run the whole day twice. `tests/sim/cli.test.ts`
   pins the scenario count and the one-owner-per-symbol rule: update it.

Fill-model knobs (`--fill` JSON; every one is printed in the report):
- `seed`
- `marketSlippageTicks`
- `slippageJitterTicks`
- `stopSlippageTicks`
- `limitFill` (`touch` | `through`)
- `limitFillProb`
- `limitTimeoutMs`
- `maxFillQtyPerTick` (partial fills)
- `priceBandPct`
- `rejectBreachedStops`

A SELL stop gapped through fills at the gapped price (SL-M). An SL-L whose limit is gapped through
stays **open and unfilled**: the position is unprotected, as on the exchange.

---

## 5. Latency numbers

- **"webhook POST → 200 (client)"** is real wall time measured by `tv-emulate`. It is the number
  that matters against TradingView's 3 s budget.
- **The trace stages** (`handler`, `decide`, `broker`, `toFill`, `fillToProtected`) come from
  `GET /api/traces`. They are converted to wall ms by dividing by the clock speed in force.
- `toFill` includes angel-sim's `exchangeLatencyMs` (150 sim ms), so it is a sim artefact, not
  a production estimate.
- The core's production latency is unaffected: the preload is never loaded in production, and
  `tests/integration/latency.test.ts` and `inbox.latency.test.ts` still gate the hot path.

---

## 6. Real TradingView off-hours (Prince's action — plan T1 item 5)

This is the only way to involve **real TradingView** off-hours. It needs a staging BasTrade
instance on a public hostname. **Never point it at production.**

1. Run a staging core (`BASTRADE_INSTANCE=test`) on the VM on its own port and DB. Put angel-sim
   behind it, or set `global_paper_mode` on. Route a staging hostname (e.g. `staging.<domain>`)
   to it in Caddy, on its own site block. TradingView posts only to ports 80/443, gives up after
   3 s, and has no IPv6.
2. In TradingView, add a small test indicator on a **24×7 crypto** 1-minute chart (e.g. a BTC
   pair):

   ```pine
   //@version=6
   indicator("bastrade staging ping", overlay = true)
   fireTest = input.bool(true, "fire every bar")
   msg = '{"secret":"<STAGING-SECRET>","symbol":"RELIANCE","price":' + str.tostring(close) + ',"barTime":"' + str.format_time(time, "yyyy-MM-dd'T'HH:mm:ss'Z'", "UTC") + '","action":"BUY","strategyId":"tv-staging"}'
   if fireTest and barstate.isconfirmed
       alert(msg, alert.freq_once_per_bar_close)
   ```

   Hard-code a **test symbol** (here `RELIANCE`), because `{{ticker}}` would say BTC. Use the
   staging webhook secret, never the production one.
3. Create an alert on it ("Any alert() function call") with the webhook URL
   `https://staging.<domain>/webhook`. 2FA must be on for webhooks.
4. Watch the alert log's "Webhook status" column and the staging dashboard's traces. Turn the
   alert off when you are done. It fires every minute.
5. Remember that the price in `msg` is BTC's. Set that symbol's band wide on staging, or expect
   `outside_price_band`.

---

## 7. What is injectable (the core is unmodified)

The preload patches the core process's time sources before any core module loads:
- `Date` (`Date.now`, `new Date()`, `Date()`);
- `performance.now` and `performance.timeOrigin`, so trace µs stamps are sim time;
- `setTimeout`, `setInterval`, `clearTimeout` and `clearInterval`, as sim-scaled timers that
  **never fire early**;
- `Bun.sleep` and `AbortSignal.timeout`.

That covers every time source on the core path (audited by grep):
- `src/broker/` — `orderUpdates.ts`, `feed.ts`, `feedManager.ts`, `sessionManager.ts`,
  `smartApiRest.ts` (rate limiter + timeouts), `instrumentMaster.ts`, `scripMasterRefresh.ts`,
  `orderPoller.ts`, `paper.ts`, `session.ts`;
- `src/server/` — `lifecycle.ts` (the boot / drain deadlines), `webhook.ts`, `rejectTally.ts`,
  `auth.ts` (session cookies), `capital.ts`, `reports.ts`;
- `src/execution/` — `alertWorker.ts` (holds, staleness, warm-up), `orderResolver.ts`,
  `reconcilerLoop.ts` (+ `supervisorInterval`), `orderManager.ts`, `supervisor.ts`;
- `src/observability/*` and `src/store/repositories.ts`;
- `wireApp`'s `now` default, plus `src/index.ts`.

Nothing in `src/` was changed to make it injectable. The in-process seams (`WireConfig.now`, the
drills' clocks) are unchanged. Not patched:
- filesystem mtimes;
- the OS clock read by the clock-health check;
- native socket internals.

These are listed in §3.
