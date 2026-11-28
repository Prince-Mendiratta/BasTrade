# 04 — Testing strategy: sandboxes, off-hours replay, black-box TradingView, and safe live testing

**Date:** 28 Nov 2026 · **Scope:** research only (no code changes) · **Code grounded against:** `/home/prince/BasTrade/.worktrees/v2` (branch `feat/v2`)
**Method:** web research via the crawl4ai skill (Bright Data SERP plus the shared fetch core); primary sources preferred. Every external claim carries a source tag `[Sn]` (see the Sources section). Unverified points are marked **UNVERIFIED**.

---

## Executive summary

1. **No broker sandbox can stand in for Angel One.** Angel SmartAPI has no sandbox: a forum question about one (25 Aug 2026) had no reply, and the docs list only the production endpoints [S1][S2]. The sandboxes that do exist (Upstox, Zerodha Kite, Dhan, Shoonya UAT) test request and response *shapes* for a different broker's API. None documents realistic fills, and none speaks SmartAPI's wire format [S5–S12]. They are therefore of little use for testing our adapter in `src/broker/angel.ts`. Our own mock-SmartAPI is the better investment.
2. **The real off-hours seam is already in our code.** All three Angel endpoints can be overridden by environment variable (`ANGEL_REST_BASE_URL`, `ANGEL_WS_URL`, `ANGEL_ORDER_UPDATE_URL` in `src/config.ts`), and the clock is injected (`AppDeps.now`, `wireApp cfg.now`). A standalone **`angel-sim`** process could speak SmartAPI REST, the binary LTP WebSocket and the JSON order-update WebSocket, and replay recorded ticks or 1-minute candles. That would run the *unmodified production binary in LIVE routing*, so `AngelBroker`, `LtpFeed`, `OrderUpdatesClient`, `OrderManager` and the reconciler all run at any hour. Paper mode cannot do this, because it bypasses the Angel adapter.
3. **Our paper fill model is optimistic in three ways.** These are in `src/broker/paper.ts:263-282`. (a) A stop fills at `trigger − slippage` even when the LTP has gapped far below the trigger. (b) The target LIMIT SELL fills at `limit + slippage`, which is a *better* price, contradicting the file's own "adverse" rule. (c) A limit fills on touch, with no trade-through or queue modelling. Mature simulators make these choices explicit: Nautilus models gap fills at the bar open and makes limit-fill probability configurable; OpenAlgo leaves an SL-L order unfilled when price gaps through its limit [S20][S21][S23].
4. **Order types are moving under us, so the simulator must model them.** Angel's SmartAPI docs say MARKET orders are converted to LIMIT under Market Price Protection (MPP, about 0.5% for cash stocks) [S2][S3]. Angel's April 2026 notice says market and IOC orders are "strictly prohibited for algorithmic trading" [S4]. These two statements conflict (**flagged**), but either way entries become marketable LIMIT orders and stops probably become SL-Limit. Both can *fail to fill*, which neither paper mode nor the current e2e test exercises.
5. **TradingView Bar Replay cannot drive webhooks.** TradingView's own help says server-side alerts "continue to fire based on real-time data", and new alerts cannot be created during replay [S14]. Alerts trigger only on the realtime bar [S16]. For off-hours black-box tests from real TradingView, put an alert on a **24×7 symbol (crypto)** and hard-code an Indian test symbol in its message, pointed at a staging instance. Otherwise use our own emulator.
6. **A TradingView emulator is simple and can be exact.** TradingView POSTs the alert message as the body. A valid-JSON message is sent as `application/json`, anything else as `text/plain`. TradingView posts only to ports 80 and 443, cancels after **3 seconds**, has no IPv6, and sends from four published IPs [S13]. `{{time}}` and `{{timenow}}` are UTC `yyyy-MM-ddTHH:mm:ssZ` [S15]. An emulator that renders one checked-in alert template and posts it to the public URL reproduces production byte for byte, apart from the source IP.
7. **Contract gap found.** The alert messages in `script.pine:278-295` are **plain text** ("BUY CONFIRMED | {{ticker}} @ {{close}} ..."). If they are used as-is, the webhook returns `400 invalid_json` (`src/server/webhook.ts:185-192`). The JSON contract lives only in `docs/specs/design-spec.md` §5. We need a single source-of-truth alert template plus a contract test that renders it, parses it and runs `decide()`.
8. **NSE mock sessions are frequent but are a member-level test.** In H2 2026, NSE ran Capital Market mock sessions on most Saturdays, driven by the Closing Auction Session (CAS) rollout. Examples: 1 Aug, 17 Oct and 28 Nov (today), with 5 Dec referenced [S17][S18][S19]. Their timings differ from normal hours; for example, normal market today runs 10:45–12:00 and 17:00–17:30 [S19]. There is no pay-in or pay-out, and orders are purged between sessions [S18][S19]. Tech-savvy clients are exempt [S4]. Whether Angel routes **retail SmartAPI** orders, and the LTP feed, during a mock is **UNVERIFIED**. Treat it as an optional dress rehearsal and ask Angel first.
9. **The cheapest high-value live test is a far-from-market LIMIT.** Place it during market hours, then modify it and cancel it. It never fills, so it costs ₹0 brokerage (brokerage is charged per *executed* order in our cost model, `src/backtest/costs.ts`). It proves the static-IP path, the `variety` used to cancel (`angel.ts:209`), and, most importantly, the real JSON field names of the order-update WebSocket, which `src/broker/orderUpdates.ts` openly marks as unverified best guesses.
10. **A 1-share round trip costs about ₹12 plus the spread.** That is two orders at the ₹5 brokerage minimum, plus 18% GST, plus trivial statutory charges, per our Angel cost model. It is the only test that proves real fills, the protective OCO pair and MIS behaviour. Run it per symbol before promotion. Note one community report that AMO orders produce *no* order-update WebSocket events [S24], so AMO is a weak off-hours test.
11. **Recommended build order.** P0: alert-contract test, paper fill-model fixes, a live canary script, and a tick and order-update recorder (start recording now). P1: `angel-sim` with a simulated clock and a replay feed, the TradingView emulator, and a trace/test API. P2: a full-day black-box dress rehearsal (emulator plus `angel-sim` at 10×), and real TradingView on crypto to staging. P3: a per-symbol paper-to-live promotion ladder, 1-share live, and opportunistic mock sessions.

---

## 1. Broker sandboxes in India (2026)

### 1.1 Status by broker

| Broker | Sandbox / UAT? | What it simulates (documented) | What it doesn't | Source |
|---|---|---|---|---|
| **Angel One (SmartAPI)** | **No.** The docs list only `apiconnect.angelone.in` production endpoints. A forum question "Any idea if there's a Sandbox environment…" (25 Aug 2026) has no answer. | — | — | [S1][S2] |
| **Zerodha Kite Connect** | **Documented but not launched for users.** Docs describe `sandbox.kite.trade` with shared demo credentials `sandboxdemo`, under an `/oms` route prefix, a WebSocket at `ws-sandbox.kite.trade`, and orders/positions/holdings. Kite staff on the forum (Jul and Sep threads, year not shown on the page, so assumed 2026) said "We're yet to launch the sandbox… no ETA". | Order place, modify and cancel. Orders rest `OPEN` and fill when "matched". Orders about 20% or more from the LTP auto-`REJECTED` by the price band. Quotes, LTP, historical data and a ticker. | MARKET orders ("Only LIMIT orders are available for API-based order placement"), GTT, margin calls. | [S5][S6] |
| **Upstox** | **Yes.** A separate sandbox app and token (one per user, valid 30 days), base `sandbox.upstox.com`, and an SDK flag `sandbox=True`. | "Currently supports place, modify, and cancel order APIs". Coverage is being "rolled out in a phased manner". | Most other APIs. A 2026 community thread reports "Market-hours Sandbox trade APIs return 500; funds/positions return 404". Whether fills or order-update events are simulated is not documented (**UNVERIFIED**). | [S7][S8][S9] |
| **Dhan (DhanHQ)** | **Yes.** A DevPortal sandbox (`sandbox.dhan.co/v2`), with no Dhan account or KYC needed (per a Dhan video snippet), and postback URL support. | "Test your API integration, API requests and responses, order workflows, and related automation logic without executing actual market trades." | "Not a paper-trading environment and does not provide live-market simulation using virtual funds." A "closed environment" with no external requests or integrations. | [S10][S11] |
| **Shoonya (Finvasia)** | **UAT on request.** "We provide dedicated UAT testing environments"; credentials differ from production and come from `apisupport@shoonya.com`. Testing on production is "not recommended or allowed". | Not documented publicly (**UNVERIFIED**). | — | [S12] |
| **Fyers** | **No.** Support said "In compliance with regulations, Fyers does not support paper trading" (Sep 2024). Support said again "there isn't a sandbox or paper trading environment" (6 Mar 2026). | — | — | [S25] |
| **Kotak Neo** | **No trade-API sandbox found.** Kotak's general bank API portal advertises a sandbox, but that is the banking API platform, not Neo Trade API (**UNVERIFIED** whether a Neo UAT exists). | — | — | search only |
| **5paisa (Xstream)** | **Unclear.** A 5paisa blog mentions a "sandbox environment" in passing, and no dedicated docs were found (**UNVERIFIED**). | — | — | search only |

A useful secondary cross-check is OneTradeJournal's 14 Oct 2026 comparison. It reaches the same conclusion: Upstox, Kite and Dhan document sandboxes "each with limits", and "a simulated acknowledgement is not evidence that a live order would fill" [S26]. It also notes the SEBI advisory of 4 Nov 2024, which treats public virtual or paper-trading platforms built on live price data as violating the SCRA and the SEBI Act [S26]. That is one reason Indian brokers are cautious about offering paper trading. Our paper mode is private and for our own use, so it is not affected.

### 1.2 Could any of them stand in for our broker adapter?

**Not usefully.** Our adapter's risk lives in Angel-specific details:

- header auth and TOTP session (`src/broker/session.ts`, `totp.ts`);
- `symboltoken` resolution (`instrumentMaster.ts`);
- the `variety` that a cancel must match (`angel.ts:209`, where STOPLOSS vs NORMAL is resolved from the DB);
- tick rounding (`tick.ts`);
- the binary little-endian LTP frame (`wsTick.ts`);
- the JSON order-update feed, whose field names are not yet verified (`orderUpdates.ts`).

A Kite or Upstox sandbox exercises none of these. Building a second adapter only to test against another broker's sandbox would test that other adapter, not ours.

The one transferable idea is the **lifecycle state machine**. Kite's sandbox shows the shape a realistic simulator needs: orders rest `OPEN` until matched, modify and cancel work only while `OPEN`, and orders outside the price band are rejected [S5]. Our `angel-sim` (§3.5) should copy that behaviour.

---

## 2. NSE mock trading sessions

### 2.1 Schedule pattern

- NSE publishes an annual "Contingency Drill / Mock Trading schedule". The 2026 page exists, but its table is loaded client-side and came back empty when fetched [S17]. The 2026 calendar circular is dated 26 Dec 2025 (per search snippet, download no. 71999, referenced by CMTR75479) and could not be retrieved (404). The calendar page's notes say to participate between 10:00 and 15:30 IST and to test live re-login from 18:30 to 19:00 [S17].
- In practice, H2 2026 had **many** Capital Market mock Saturdays tied to the Closing Auction Session (CAS) rollout:
  - 1 Aug 2026 (CMTR75479), with CAS going live in the Equity segment on **3 Aug 2026** [S18a];
  - 17 Oct 2026 (CMTR76920) [S18];
  - 28 Nov 2026 (CMTR77645, today) [S19];
  - 5 Dec 2026, referenced as "(mock)" in CMTR77645 [S19];
  - per search snippets only: 29 Aug, 5 Sep, 12 Sep, 26 Sep, 10 Oct, 7 Nov (**secondary/unverified individually**).
- **Discrepancy:** the brief's list (7 Mar, 9 May, 25 Jul, 8 Aug) could not be confirmed against any circular retrieved here. The cadence observed is far higher than four a year.

### 2.2 Timings (example: today, 28 Nov 2026)

Trading Session-1, from the DR site:

| Phase | Time (IST) |
|---|---|
| Pre-open | 10:30–10:40 |
| Normal market | 10:45–12:00 |
| CAS | 12:01–12:10 |

Trading Session-2 runs pre-open 16:45, normal market **17:00–17:30**, and CAS 17:20–17:30. Live re-login is 18:30–19:00 [S19]. On 17 Oct, the normal market opened at 10:15 and the DR session at 13:00 [S18]. **Each mock has different hours**, and none match 09:15–15:30.

### 2.3 What is real and what is not (from the Annexures)

- **No financial obligation:** "Trades during mock sessions will not result in any fund pay-in or pay-out" [S18][S19].
- **Order purge:** "All outstanding orders will be cleared before each session" [S18][S19].
- **Eligibility is member-level:** members enabled for CM trading are eligible, "using existing User IDs, IPs, and Box ID mappings from the live environment". Members set branch and user limits beforehand [S18][S19]. The circular addresses brokers (trading members), not end clients.
- **Retail algo clients:** Angel's April 2026 FAQ says, "As a Tech-savvy client hosting your own logic, you are not required to participate in mandatory monthly mock trading sessions" [S4]. Participation is optional, not mandatory.
- **UNVERIFIED (important):**
  - whether Angel's OMS accepts retail SmartAPI orders during a mock, and routes them to the mock exchange;
  - whether the SmartAPI market-data WebSocket streams mock prices;
  - whether the order-update WebSocket fires.

  A search snippet from the Kite forum ("You can fetch, place orders and live market prices in the mock trading session") suggests Zerodha does this, but the page could not be opened, and it says nothing about Angel. **Action:** email Angel SmartAPI support before planning around this. (The address `smartapi@angelone.in` appears in admin replies on the SmartAPI forum, per a search snippet.)

### 2.4 Using a mock session as a dress rehearsal (if Angel confirms routing)

1. On Friday, read the circular for that Saturday's session windows.
2. Set `trading_start`/`trading_end` to the mock window. The hours gate is at `src/engine/decide.ts:74-78`. Set one test symbol to LIVE at qty 1, with `global_paper_mode` OFF *only for that symbol* (routing rule at `src/broker/routing.ts:57-61`).
3. Fire alerts with the TradingView emulator (§4.3). Real TradingView will not fire on mock prices, because TradingView charts show its own data feed.
4. Assert the full lifecycle: entry → order-update FILLED → SL and target placed → one fills → the other is cancelled → reconciler clean.
5. Expect the **order purge** between Session-1 and Session-2. That is a free test of the reconciler's handling of orders that vanish at the broker (`src/execution/reconciler.ts`).
6. Restore Monday's settings with a scripted, audited reset, so the mock window cannot leak into live trading.

**What it proves:** the real Angel OMS lifecycle and the order-update WebSocket, with zero financial risk. **What it doesn't:** realistic prices, liquidity or slippage (mock price formation is **UNVERIFIED**), TradingView signal generation, or normal-hours timing.

---

## 3. Offline / market-off-hours testing

### 3.1 How mature projects do it

| Project | Mechanism | Lesson for us |
|---|---|---|
| **NautilusTrader** | A simulated exchange with a matching engine and pluggable fill models. The "same strategy and execution-algorithm code can run across backtest and live" [S22]. Bar execution turns each bar into 4 synthetic L1 updates: O→H→L→C by default, or "adaptive", which visits the extreme nearest the open first. It is "a deterministic heuristic, not a reconstruction" [S21]. Stop gaps: "If the bar opens beyond the trigger, the order fills at the simulated market price… a SELL stop at 100 can fill at 90" [S20]. `prob_fill_on_limit` and `prob_slippage` are optional and seedable [S23]. | Make the intrabar path and the fill model **explicit configuration**, seeded and reported with every run. Model gaps at the open. |
| **OpenAlgo Sandbox ("Analyzer mode")** | A local walk-forward engine on real broker prices, in a separate `sandbox.db`, with a background thread polling every 5 s. It applies the full statutory charges, auto square-off and T+1 [S27]. Fill rules: MARKET at ask or bid; LIMIT fills at the limit when the LTP crosses; **SL-L SELL fills only if `ltp <= trigger and ltp >= limit`** (so a gap-through leaves it unfilled); SL-M at bid [S27]. Analyzer mode routes operations to the sandbox "instead of the live broker" [S28]. | This is the closest analogue to our PaperBroker. Its SL-L rule is exactly the gap-through risk we will face if stops move to SL-Limit. |
| **QuantConnect LEAN paper** | `DefaultBrokerageModel` "fills market orders immediately and completely", using the bid/ask spread when available [S29]. | Simple paper is acceptable for the lifecycle, but it is optimistic. Label it so. |
| **Freqtrade dry-run** | Orders are simulated and "not posted to the exchange"; only read-only exchange calls are made. Market orders fill "based on orderbook volume… maximum slippage of 5%"; limits fill "once the price reaches the defined level" or time out. It uses a separate dry-run database [S30]. | Separate database per mode (we already have `paper_orders`), plus an *unfilled-timeout* concept for LIMIT entries. |

### 3.2 The seams in our code

| Seam | Where | Use in off-hours testing |
|---|---|---|
| Angel endpoints | `src/config.ts`: `ANGEL_REST_BASE_URL`, `ANGEL_WS_URL`, `ANGEL_ORDER_UPDATE_URL`, `ANGEL_INSTRUMENT_MASTER_URL` | Point the **production binary** at `angel-sim` |
| Clock | `AppDeps.now` (`src/server/webhook.ts`), `wireApp cfg.now` (`src/bootstrap.ts:137`), `PaperBroker.now` | Drive with a **simulated clock** so the hours gate, day-state and EOD square-off follow replay time |
| Price feed | `TickSource` / `LtpSource` (`src/broker/types.ts`), implemented by `LtpFeed` (`src/broker/feed.ts`) | Either feed `LtpFeed` from a fake WebSocket (preferred, since it exercises binary parsing), or inject a `ReplayTickSource` in-process for fast unit-level runs |
| Order updates | `Broker.onOrderUpdate` → `OrderManager.handleOrderUpdate`; WebSocket client `src/broker/orderUpdates.ts`; poller fallback `ANGEL_USE_ORDER_POLLER` | `angel-sim` pushes JSON order updates, or serves `getOrderBook` for the poller path |
| Candles | `src/broker/candles.ts` (`getCandleData`) — works off-hours | Source of 1-minute bars for replay |
| Existing mock | `tests/e2e/fullPipeline.test.ts` (in-process `Bun.serve` + `ws` mock) | Seed code for `angel-sim`. Today the e2e test drives fills with `wired.live.emitOrderUpdate(...)` (line 332), **not** through the order-update WebSocket, so that path is unexercised end to end |
| Timers | `ReconcilerLoop` uses real `setInterval` (`src/execution/reconcilerLoop.ts:57`) | At 10× or 100× replay, scale the interval, or make the loop tick on simulated time |

### 3.3 Market replay design — "replay through the real live path"

**Component A: `angel-sim`** (new, e.g. `tools/angel-sim/`, a Bun process started by `scripts/sim-run.ts`). It is a stand-alone fake Angel exchange with four parts:

1. **REST:** `loginByPassword`, `generateTokens`, `placeOrder`, `modifyOrder`, `cancelOrder`, `getOrderBook`, `getTradeBook`, `getPosition`, `getCandleData`. These are the paths already captured in the e2e mock.
2. **Market-data WebSocket:** emits the same binary little-endian LTP frames that `parseLtpTick` decodes (`src/broker/wsTick.ts`), honours the subscribe frame, and answers `ping`.
3. **Order-update WebSocket:** pushes JSON updates using the *recorded real field names* once the live canary (§5.1) captures them.
4. **Matching engine:** each replayed tick moves an L1 price; resting orders are matched by a pluggable **fill model** (§3.4).

The replay source is either (a) recorded ticks (§3.5) or (b) Angel 1-minute candles expanded into a synthetic intrabar path:
- `OHLC` (Nautilus default);
- `adaptive` [S21];
- `pessimistic`, which visits the extreme adverse to each open position first. This matches our backtest's "stop-loss wins the tie" rule (`src/backtest/replay.ts:336-366`).

Speed is set by `--speed 1|10|100`, mapping simulated time to wall time.

**Component B: simulated clock.** `angel-sim` owns simulated time and exposes `GET /sim/clock`. BasTrade gets a `SIM_CLOCK_URL` (or a shared-memory clock in-process) used for `now`. Hard guard: the simulated clock is honoured only when the REST base URL is *not* `apiconnect.angelone.in`. The clock should not be able to move in production.

**Component C: `ReplayTickSource`** (`src/broker/replayFeed.ts`), a pure in-process `TickSource` for fast deterministic tests that don't need sockets. Inject it into `PaperBroker({ ltpSource })` and the webhook's `LtpSource`.

Why A over C for the main harness: A runs `AngelBroker`, `LtpFeed`, the order-update client, tick rounding, cancel-variety lookup, reconciliation against `getOrderBook`, and the paper/live router. That is everything paper mode skips. C is kept for fast unit and integration tests.

**Speed caveats:**
- The `LtpFeed` staleness check uses wall-clock receipt time (10 s default in `feed.ts`). At 100× with sparse candles, synthetic ticks must still arrive at least every few wall seconds, or `getLtp` will throw "stale". Emit heartbeat re-ticks.
- TradingView's 3-second timeout [S13] does not apply to the emulator, but measure against it anyway.

### 3.4 Fill-model checklist (and fixes to `src/broker/paper.ts`)

| Behaviour | Current paper | Recommended (paper **and** `angel-sim`) |
|---|---|---|
| Stop (SL-M) on a gap | fills at `trigger − slip` even if the LTP is far below (`paper.ts:273-276`) | fill at `min(trigger, ltp) − slip`, as Nautilus does for a gap at the open [S20] |
| Stop-limit (SL-L), likely needed after the April 2026 rules | not modelled | trigger at `ltp ≤ trigger`, fill only if `ltp ≥ limit`, else rest unfilled (OpenAlgo rule [S27]). Raise an alert, because the position is unprotected |
| Target LIMIT SELL | fills at `limit + slip` (`paper.ts:277-281`), which is *favourable*, contradicting the header's "adverse" rule | fill at the limit. Optionally require a trade-through by at least 1 tick, or use `prob_fill_on_limit` < 1 [S23] |
| Entry | MARKET at `ltp + slip` | marketable LIMIT: `limit = ltp + k·tick`, capped by MPP (about 0.5% for cash [S3]). Fill if the next tick ≤ limit; otherwise rest, then time out and cancel (a Freqtrade-style `unfilledtimeout` [S30]) |
| Partial fills | none | optional `maxFillQtyPerTick`. Low priority for qty-1 to qty-10 equity, but the OCO must handle `filledshares < qty` |
| Price band rejections | none | reject limits outside a configured band (Kite's sandbox documents about 20% band rejections [S5]). This is needed to test far-LIMIT canaries in simulation |
| Determinism | deterministic | keep it; any probability must be seeded (`random_seed` [S23]) and printed in the run report (see `trader-results-include-config` memory) |

Shorts (v2 wave 1, `docs/plans/2026-11-28-v2-wave1.md`) mirror every row: a BUY stop on a gap up fills at `max(trigger, ltp) + slip`.

### 3.5 Record live ticks to replay later

- **`TickRecorder`** (`src/observability/tickRecorder.ts`): subscribe via `LtpFeed.onTick` and append `(recv_ts_ms, symbol, ltp)` to a daily NDJSON or sqlite file in batches. Writes are async and batched, never on the webhook path (CLAUDE.md "async logging").
- Also record **raw order-update WebSocket messages**. A debug dump exists already (`ANGEL_ORDER_UPDATE_DEBUG=1` per `orderUpdates.ts`); make it a redacted persistent recorder. These become golden fixtures for `mapOrderUpdate` and for `angel-sim`.
- Also record **webhook bodies plus arrival timestamps**; the secret is already redacted in the audit log (`webhook.ts:101-113`). This gives a "replay yesterday exactly" test: same alerts, same ticks, same clock.
- Start recording **now**. Every market day without recording is a lost replay fixture.

### 3.6 What offline replay proves and what it doesn't

**Proves:** the wiring and lifecycle of the real code path; restart and reconnect logic (kill `angel-sim` sockets mid-run); the reconciler; EOD square-off; caps, lockout and halt over a full day; latency of our own code.

**Doesn't prove:** real fill quality, queue position, Angel-specific rejections we haven't seen yet, TradingView signal timing, or network paths to Angel and TradingView.

---

## 4. Black-box testing from a TradingView alert

### 4.1 TradingView facts that matter

- **Delivery:** TradingView sends a POST with the alert message as the body. A valid-JSON message gets the `application/json` content type, anything else `text/plain` [S13].
- **Network:** only ports 80 and 443 are accepted. A request is cancelled if the server "takes longer than three seconds". There is no IPv6. Source IPs are `52.89.214.238`, `34.212.75.30`, `54.218.53.128` and `52.32.178.7`. Webhooks "may occasionally fail", and the alert log has a "Webhook status" column. 2FA is required for webhooks [S13].
- **Placeholders:**
  - `{{ticker}}`, `{{exchange}}`, `{{close}}`, `{{open}}`, `{{high}}`, `{{low}}` and `{{volume}}` describe the triggering bar;
  - `{{time}}` is the bar time in UTC, `yyyy-MM-ddTHH:mm:ssZ`;
  - `{{timenow}}` is the fire time, to the second;
  - `{{interval}}` may return "1" in some cases;
  - `{{plot_0..19}}` and `{{plot("Name")}}` give plot values;
  - strategy-only placeholders include `{{strategy.order.action}}` ("buy"/"sell"), `{{strategy.order.price}}` and `{{strategy.order.alert_message}}`.
  - Placeholders in `alertcondition()` messages work in Pine v4 or later [S15].
- **Frequency:** "Once per bar close" triggers only when the bar closes [S31]. `alert()` frequencies are `alert.freq_once_per_bar` (the default), `alert.freq_once_per_bar_close` and `alert.freq_all`. Strategies recalculate at bar close by default. Alerts "only trigger in the realtime bar" [S16].
- **Bar Replay:** "server-side alerts continue to fire based on real-time data; new server-side alerts cannot be created in replay" [S14]. **So Bar Replay cannot generate webhook traffic from historical bars.**
- **No "fire now" button** is documented. A Reddit feature request for a manual "Trigger now" shows none exists (secondary) [S32].

### 4.2 Making a real Pine alert fire on demand

1. **A test indicator on a 24×7 symbol** (e.g. a BTC pair on a 1-minute chart). Add an input `fireTest` and code:

   ```pine
   if fireTest and barstate.isconfirmed
       alert(msg, alert.freq_once_per_bar_close)
   ```

   `msg` is the BasTrade JSON with a **hard-coded test symbol**, because `{{ticker}}` would say BTC. This fires every minute at any hour. This is the only way to involve **real TradingView** off-hours.
2. **A permissive copy of the production indicator.** Use a loosened threshold input on a liquid NSE stock during market hours to get a real signal quickly. This tests the *real* alert template and the real `{{close}}`/`{{time}}` substitution.
3. **Point test alerts at staging, not production.** Use a second BasTrade instance (or the same VM on another hostname or port 443 route) with `global_paper_mode` on, or with `angel-sim` behind it. TradingView only needs a public 80/443 URL [S13].

### 4.3 A synthetic "TradingView emulator"

`scripts/tv-emulate.ts`:

- **Template:** reads the single source-of-truth template `contracts/tv-alert.template.json`. Add this file; today the contract lives only in `design-spec.md` §5. It substitutes `{{ticker}}`, `{{close}}`, `{{time}}` and `{{timenow}}` using TradingView's documented formats: UTC `Z` time, fixed-point decimals [S15].
- **Request:** POSTs to the **public HTTPS URL** (through Caddy, `docs/deploy/Caddyfile`) with `Content-Type: application/json; charset=utf-8`, matching TradingView's own cURL example [S13]. It adds no special headers, because TradingView can't send custom headers.
- **Checks:** asserts HTTP 200 well under **3 s** and records the latency.
- **Modes:**
  - `--one` sends a single alert;
  - `--csv <TV List-of-Trades>` re-fires a day's entries, reusing `src/backtest/ingest.ts`, at their bar times against `angel-sim`'s simulated clock;
  - `--duplicate` re-sends a body to test idempotency;
  - `--bad-secret` and `--text-plain` send the plain-text body that `script.pine`'s current messages would produce, to test the rejection paths.
- **Fidelity limits:** the source IP is not one of TradingView's (only relevant if we add an IP allow-list; if we do, the emulator must be allowed separately). It also cannot reproduce TradingView's own delivery delays or failures.

### 4.4 Asserting end-to-end outcomes

- **Correlation ID:** TradingView can't add headers, so carry it in the body. Either reuse `strategyId` (`[A-Za-z0-9_-]{1,32}`, validated in `webhook.ts:117-140`) as `test-<runId>`, or add an optional `testRunId` field. The idempotency key `symbol:action:barTime` (`webhook.ts:219`) already identifies the alert uniquely.
- **Trace API:** the v2 wave-1 observability work adds per-alert traces (`docs/plans/2026-11-28-v2-wave1.md`). Expose `GET /api/trace/:idemKey`, behind dashboard auth, returning the ordered stages: received → audit → idempotency → decision (with reason) → entry order id → fill → SL and target ids → exit → P&L. The black-box test polls it.
- **Golden scenarios** (each is an emulator script plus an `angel-sim` price path plus expected trace):
  1. PLACE → fill → target hit → OCO cancel → re-entry allowed.
  2. PLACE → stop hit → **day lockout** → next alert SKIP `stopped_out_today`.
  3. Duplicate alert → SKIP `duplicate`.
  4. Bad secret → SKIP. Note that the key is consumed, by design (`webhook.ts:11-14`).
  5. Outside hours → SKIP `outside_hours`.
  6. Price-band violation → SKIP.
  7. Max-open cap and daily-loss halt.
  8. Kill switch off → SKIP `kill_switch_off`.
  9. Stale feed → SKIP, no trade.
  10. Gap through the stop (validates the §3.4 fix).
  11. Entry LIMIT not filled → timeout → cancel → no position.
  12. Order-update WebSocket drops mid-trade → reconciler heals.
  13. Restart mid-position → resumes protection.
  14. EOD MIS square-off.
  15. v2 shorts: mirrored scenarios 1, 2 and 14.

### 4.5 Contract tests (Pine message ↔ parser)

`tests/contract/alertContract.test.ts`:

1. Render `contracts/tv-alert.template.json` with TradingView-formatted sample values. Assert it is valid JSON, which means TradingView will send `application/json` [S13]. Assert that `parseSignal` and `decide()` produce PLACE for a seeded config.
2. **Snapshot the Pine side.** Extract every `alertcondition(... message=...)` and `alert(...)` string from `script.pine` (and `pine/`). Assert that any message intended for the webhook *is* the template, or assert that the docs require pasting the template into the alert dialog. **Today they are plain text and would produce `invalid_json`** (`script.pine:278-295`; `webhook.ts:185-192`).
3. Assert unquoted numeric `{{close}}` (`"price": {{close}}`) and quoted `"{{time}}"` render to valid JSON for edge values, e.g. `1245.25` [S15].
4. Assert the v2 rule that strategy order-fill alerts are *not* used. Their `{{strategy.order.action}}` "sell" also fires on closing a long [S15], as already noted in the v2 plan.

---

## 5. Safe live testing with the real broker

### 5.1 Techniques

| Technique | How | Proves | Doesn't prove | Cost / risk |
|---|---|---|---|---|
| **Far-from-market LIMIT canary** (do first) | During market hours: BUY LIMIT qty 1, about 5–10% below the LTP but inside the stock's daily price band (Kite documents band rejections at about 20% [S5]; Angel cash-band rules not re-verified here). Then modify, then cancel. A script `scripts/live-canary.ts` with `ANGEL_ORDER_UPDATE_DEBUG=1`. | Static-IP order path [S2][S4], session, `symboltoken`, tick rounding, modify and cancel `variety` (`angel.ts:209`), **real order-update WebSocket field names** (`orderUpdates.ts` "FIELD-NAME CAVEAT"), the `getOrderBook` shape for the reconciler | Fills, avgPrice, OCO, SL/target behaviour | ₹0 brokerage (executed orders only, per `src/backtest/costs.ts`). Risk: a mistyped price fills. Mitigate with a hard cap of qty = 1 and a pre-check that the limit is ≤ 0.9 × LTP |
| **Far stop-loss canary** | After a 1-share fill, the protective SL sits far below anyway. Additionally, place and cancel an SL far below. | STOPLOSS variety and cancel path | Gap behaviour | ₹0 |
| **1-share live round trip** | A cheap, liquid stock at qty 1, MIS, real alert (or emulator) → full lifecycle, then let target, stop or EOD exit | Real fill, avgPrice, OCO placement and cancel, MIS square-off, P&L bookkeeping vs the contract note | Slippage at real size, capacity | About ₹12 plus the spread per round trip (2 × ₹5 min brokerage + 18% GST + small STT/stamp/exchange fees, per the cost model). A worst-case loss of about 1% of one share (the stop). |
| **AMO orders off-hours** | Place after hours; Angel says "All the orders placed after market hours will be treated as AMO orders" [S2], using `variety: NORMAL` (since Mar 2025) [S24] | Auth, payload acceptance off-hours | A community post reports AMO orders produce **no order-update WebSocket events** [S24] (unanswered, so **UNVERIFIED**). An AMO goes to the exchange next morning, so you must remember to cancel it | Risk of an unintended morning fill. Low value, use sparingly |
| **NSE mock session** | §2.4 | Exchange-side lifecycle with no pay-in or pay-out [S19] | Real prices; Angel routing **UNVERIFIED** | ₹0. Risk: settings left in mock mode |
| **Per-symbol promotion** | Already supported: `symbol.paper_mode`, global `global_paper_mode` (defaults TRUE), `canChangeMode` (`routing.ts`) | Gradual exposure | — | — |

### 5.2 Kill switches and guards (existing, plus proposed)

- **Existing:**
  - `POST /api/kill-switch` (audited; `src/server/dashboard.ts:308-316`), which the engine checks at gauntlet step 7 (`decide.ts:67-70`);
  - `global_paper_mode`, which is fail-safe ON;
  - the daily max-loss halt and max-open cap;
  - the `ANGEL_USE_ORDER_POLLER` rollback hatch (`config.ts`).
- **Proposed:**
  - A **`live_max_qty` per symbol** during promotion, enforced in the broker layer as well as the engine (belt and braces).
  - A **canary allow-list**: live orders are allowed only for listed symbols during the promotion window.
  - **Test-tag quarantine**: any alert whose `strategyId` starts with `test-` is forced to paper unless an explicit `ALLOW_LIVE_TESTS=1` is set.
  - A **"flatten all" button** that cancels working orders and market-sells (or marketable-limit-sells) every open live position. Today `placeMarketSell` exists for flatten (`types.ts`), but no operator route was found.
  - A **sim-clock guard** (§3.3).
  - An **endpoint guard**: refuse to start if `ANGEL_REST_BASE_URL` is production *and* `SIM_*` variables are set, or vice versa.
- **Broker-side kill switch:** Upstox documents a kill-switch API [S8]. Whether Angel exposes an account-level kill switch is **UNVERIFIED**.

### 5.3 Regulatory and operational constraints that shape live tests

- Orders must originate from the registered static IP (from 1 Apr 2026). The IP may be changed at most once a calendar week. The threshold is 10 orders per second per exchange segment [S4]. Run canaries **from the Azure VM**, never from a laptop.
- MARKET/IOC prohibited for algos per Angel's notice [S4], versus MARKET converted to LIMIT under MPP per the SmartAPI docs [S2][S3]. **Conflict, flagged.** Verify with the first canary what happens to an API MARKET order, ideally a 1-share one during hours. The existing `placeMarketBuy` sends `ordertype: MARKET` (`angel.ts:117-118`).
- **CAS change to end-of-day:** since 3 Aug 2026, CAS securities have a closing-auction phase at the end of the normal market [S18a]. The mock timetables show "Normal Market close time for CAS securities" before "CAS Open" [S18a][S19]. Check whether this interacts with our 15:15 MIS square-off and Angel's own MIS auto-square-off (**cross-reference the broker research**).

---

## 6. Recommended layered testing strategy

| # | Layer | Proves | Tooling (where it plugs in) | When | Exit criteria |
|---|---|---|---|---|---|
| L1 | **Unit** | Engine rules and math, idempotency, lockout, caps, tick rounding, `mapOrderUpdate` | `bun test tests/unit` (exists); add golden fixtures from recorded order-update messages | Every commit | Green; every SKIP reason covered on both sides |
| L2 | **Integration** | webhook → engine → broker port → OrderManager with real sqlite | `tests/integration` (exists); add the fixed paper fill model (§3.4) and LIMIT-entry timeout tests | Every commit | Green |
| L3 | **Contract** | The Pine/TradingView message ↔ parser agree | **New** `contracts/tv-alert.template.json` + `tests/contract/alertContract.test.ts` (§4.5) | Every commit, and whenever the Pine script or alert template changes | Template renders to valid JSON and produces PLACE; no plain-text webhook messages |
| L4 | **E2E mock-SmartAPI** | Full app wiring, hermetic | `tests/e2e/fullPipeline.test.ts`; **extend** it to deliver fills through the order-update **WebSocket** instead of `emitOrderUpdate` (line 332) | Every commit | All 15 golden scenarios (§4.4) green in-process |
| L5 | **Offline replay (off-hours)** | The real production binary in LIVE routing against a simulated exchange over a full day | **New** `angel-sim` + sim clock + `scripts/sim-run.ts --date D --speed 10` + `tv-emulate --csv`; replay from `TickRecorder` files or Angel candles (§3.3–3.5) | Nightly and before each deploy; on demand on weekends | Trace for every alert matches the expected end state; reconciler reports zero drift; no unhandled errors; latency within budget |
| L6 | **Paper on live data (market hours)** | Signal-to-decision parity with real ticks and the real TradingView signal stream | Existing PaperBroker via `global_paper_mode`; `TickRecorder` on | Daily during market hours, for every new symbol or strategy for ≥ N days (trader decides N) | Paper P&L within tolerance of the backtest on the same day (`scripts/backtest-run.ts`); zero lifecycle anomalies |
| L7 | **Black-box TradingView** | Real TradingView → public HTTPS → Caddy → app | Crypto 24×7 test alert to **staging** (§4.2) off-hours; permissive production-template alert during hours; TradingView alert log "Webhook status" [S13] | After any webhook, Caddy or DNS change; weekly | Delivered, `200` in < 3 s, trace complete, correct SKIP/PLACE |
| L8 | **NSE mock session** (optional) | Angel OMS and exchange lifecycle with no financial obligation | §2.4 runbook + emulator | Only after Angel confirms SmartAPI routing; opportunistically on mock Saturdays | Full lifecycle observed; settings restored and audited |
| L9 | **Live canary + 1-share** | Real broker plumbing and fills | `scripts/live-canary.ts` (far-LIMIT place/modify/cancel), then qty-1 live via the promotion ladder | Canary: once, then after every broker-adapter change. 1-share: per symbol before promotion | Canary: order-update field names captured and pinned; cancel works for both varieties. 1-share: fill, OCO, exit and P&L reconcile to the contract note |
| L10 | **Scaled live** | Production | Per-symbol promotion (`paper_mode` off), `live_max_qty` ramp, kill switch | After L9 passes per symbol | Trader sign-off; daily reconcile clean |

### 6.1 Build order (priority)

**P0, this week (cheap, removes the biggest unknowns):**
1. `contracts/tv-alert.template.json` + contract test (§4.5). Fix the plain-text Pine messages or document pasting the template.
2. Paper fill-model fixes (§3.4): gap-aware stop, target at the limit (not better), optional trade-through, LIMIT-entry timeout. TDD in `tests/integration/paperBroker.test.ts`.
3. `scripts/live-canary.ts`: far-LIMIT place/modify/cancel from the VM. Capture real order-update payloads and pin `mapOrderUpdate`.
4. `TickRecorder` + redacted order-update recorder (§3.5). Start collecting fixtures every trading day.

**P1, next (the off-hours engine):**
5. `angel-sim` (REST + binary LTP WebSocket + order-update WebSocket + matching engine with configurable fill model), seeded from the e2e mock.
6. Simulated clock + guard; scale `ReconcilerLoop` timers; heartbeat re-ticks for staleness.
7. `scripts/tv-emulate.ts` (template-driven, CSV replay, negative cases).
8. Trace API `GET /api/trace/:idemKey`, built on the v2 wave-1 observability work.
9. Extend L4 e2e to go through the order-update WebSocket.

**P2, black box:**
10. `scripts/sim-run.ts`: full-day dress rehearsal (emulator + `angel-sim` at 10×) with the golden-scenario assertions. This is the "practice session" the owner asked for.
11. A crypto-symbol Pine test alert pointed at a staging hostname (real TradingView off-hours).

**P3, live ramp:**
12. Guards: `live_max_qty`, canary allow-list, `test-` quarantine, flatten-all route, endpoint/sim guard.
13. Per-symbol 1-share promotion runbook (the trader's decision on N days and on the ramp).
14. Mock-session runbook, **only after** Angel confirms SmartAPI behaviour in mocks.

---

## Sources

All accessed **28 Nov 2026** unless noted. PRIMARY = the vendor's, exchange's or project's own docs or staff statements. SECONDARY = third-party.

| ID | Source | Date | Type |
|---|---|---|---|
| S1 | Angel SmartAPI forum, "Sandbox" (unanswered question) — https://smartapi.angelone.in/smartapi/forum/topic/5655/sandbox | post 25 Aug 2026 | PRIMARY (vendor forum; absence of an answer) |
| S2 | Angel SmartAPI docs, Orders (endpoints, varieties, ordertypes, AMO, MPP conversion, static-IP validation) — https://smartapi.angelbroking.com/docs/Orders | accessed 28 Nov 2026 | PRIMARY |
| S3 | Angel One, "Market Price Protection (MPP)" — https://www.angelone.in/news/product-updates/market-price-protection-mpp-on-angel-one-safeguarding-your-orders | accessed 28 Nov 2026 | PRIMARY |
| S4 | Angel One, "What's Changing in Angel One's SmartAPI Access from April 1, 2026" (static IP, 10 OPS, MARKET/IOC prohibited, tech-savvy mock exemption) — https://www.angelone.in/news/market-updates/what-s-changing-in-angel-one-s-smartapi-access-from-april-1-2026 | updated 13 Mar 2026 | PRIMARY |
| S5 | Zerodha Kite Connect v3, Sandbox — https://kite.trade/docs/connect/v3/sandbox/ | accessed 28 Nov 2026 | PRIMARY |
| S6 | Kite forum, "Sandbox user credentials" (staff: "yet to launch") — https://kite.trade/forum/discussion/16121/sandbox-user-credentials ; "Sandbox env how to login…" (staff: "no ETA") — https://kite.trade/forum/discussion/16239/sandbox-env-how-to-login-to-test-in-paper-trading-in-kite-sandbox | Jul 21 / Sep 8–17 (year not shown; assumed 2026) | PRIMARY |
| S7 | Upstox, Sandbox APIs — https://upstox.com/developer/api-documentation/sandbox/ ; API overview ("Currently supports place, modify, and cancel order APIs") — https://upstox.com/developer/api-documentation/api-overview/ | accessed 28 Nov 2026 | PRIMARY |
| S8 | Upstox, Build using sandbox (SDK flag); API overview lists Kill Switch API — https://upstox.com/developer/api-documentation/build-using-sandbox/ | accessed 28 Nov 2026 | PRIMARY |
| S9 | Upstox community, tag page listing thread "Market-hours Sandbox trade APIs return 500; funds/positions return 404" — https://community.upstox.com/tag/member-question/8 | 2026 | SECONDARY (user report) |
| S10 | Dhan support: "What can I test using the DhanHQ Sandbox?" — https://dhan.co/support/platforms/dhanhq-api/what-can-i-test-using-the-dhanhq-sandbox/ ; "Can I use DhanHQ Sandbox for paper trading…?" — https://dhan.co/support/platforms/dhanhq-api/can-i-use-dhanhq-sandbox-for-paper-trading-with-virtual-money-and-live-market-data/ ; "Can I make external requests…?" — https://dhan.co/support/platforms/dhanhq-api/can-i-make-external-requests-or-connect-external-systems-from-the-sandbox/ | accessed 28 Nov 2026 | PRIMARY |
| S11 | OpenAlgo docs, Dhan (Sandbox) — https://docs.openalgo.in/connect-brokers/brokers/dhan-sandbox ; DhanHQ sandbox base `https://sandbox.dhan.co/v2/` (SERP) | "last updated 21 days ago" | SECONDARY |
| S12 | Shoonya FAQ: testing on production / UAT — https://shoonya.com/faq/api/can-i-perform-testing-on-the-production-api-environment/ ; https://shoonya.com/faq/api/uat-vs-production-credentials/ | accessed 28 Nov 2026 | PRIMARY |
| S13 | TradingView, "How to configure webhook alerts" (IPs, ports 80/443, 3 s timeout, no IPv6, content type, 2FA) — https://www.tradingview.com/support/solutions/43000529348-how-to-configure-webhook-alerts/ | accessed 28 Nov 2026 | PRIMARY |
| S14 | TradingView, "How do I turn Bar Replay on?" (server-side alerts fire on real-time data in replay) — https://www.tradingview.com/support/solutions/43000474024-how-do-i-turn-bar-replay-on/ ; "Bar Replay: how and why…" — https://in.tradingview.com/support/solutions/43000712747-bar-replay-how-and-why-to-test-a-strategy-in-the-past/ | accessed 28 Nov 2026 | PRIMARY |
| S15 | TradingView, "How to use a variable value in alert" (placeholders and formats) — https://in.tradingview.com/support/solutions/43000531021-how-to-use-a-variable-value-in-alert/ | accessed 28 Nov 2026 | PRIMARY |
| S16 | Pine Script v6 User Manual, Alerts (realtime-only, `alert.freq_*`, order-fill events) — https://www.tradingview.com/pine-script-docs/concepts/alerts/ | accessed 28 Nov 2026 | PRIMARY |
| S17 | NSE, Contingency Drill / Mock Trading schedule for 2026 (page; table not rendered) — https://www.nseindia.in/resources/exchange-communication-contingency-drill-calendar | accessed 28 Nov 2026 | PRIMARY |
| S18 | NSE circular NSE/CMTR/76920, mock trading on Sat 17 Oct 2026 (timings, Annexures 1–2: no pay-in/out, order purge, eligibility) — https://nsearchives.nseindia.in/content/circulars/CMTR76920.pdf | 16 Oct 2026 | PRIMARY |
| S18a | NSE circular NSE/CMTR/75479, mock trading on Sat 1 Aug 2026; CAS live from 3 Aug 2026 — https://nsearchives.nseindia.com/content/circulars/CMTR75479.pdf | 30 Jul 2026 | PRIMARY |
| S19 | NSE circular NSE/CMTR/77645, mock trading on Sat 28 Nov 2026 (timings; 5 Dec 2026 mock referenced; Annexures) — https://nsearchives.nseindia.com/content/circulars/CMTR77645.pdf | 27 Nov 2026 | PRIMARY |
| S20 | NautilusTrader, Fill Prices and Matching (stop gap fills with bars) — https://nautilustrader.io/docs/latest/concepts/backtesting/fill-prices-and-matching/ | accessed 28 Nov 2026 | PRIMARY |
| S21 | NautilusTrader, Bar-Based Execution (O-H-L-C vs adaptive) — https://nautilustrader.io/docs/latest/concepts/backtesting/bar-execution/ | accessed 28 Nov 2026 | PRIMARY |
| S22 | NautilusTrader, Live Trading (same code backtest/live) — https://nautilustrader.io/docs/latest/concepts/live/ | accessed 28 Nov 2026 | PRIMARY |
| S23 | NautilusTrader, Fill Models (`prob_fill_on_limit`, `prob_slippage`, `random_seed`) — https://nautilustrader.io/docs/latest/concepts/backtesting/fill-models/ | accessed 28 Nov 2026 | PRIMARY |
| S24 | SmartAPI forum, "Update on AMO and Normal Order API Changes" (admin: AMO via `variety: NORMAL`; user: no WebSocket updates for AMO) — https://smartapi.angelone.in/smartapi/forum/topic/5177/update-on-amo-and-normal-order-api-changes | admin 4 Mar 2025; user 7 Jun 2025 | PRIMARY (admin) / SECONDARY (user report) |
| S25 | Fyers community: "Paper Trading environment for Fyers API" — https://fyers.in/community/t/paper-trading-environment-for-fyers-api/13412 ; "API testing" — https://fyers.in/community/t/api-testing/22435 | 13 Sep 2024; 6 Mar 2026 | PRIMARY (staff replies) |
| S26 | OneTradeJournal, "Paper trading API India: what broker sandboxes actually test" — https://onetradejournal.com/trading-apis/paper-trading-api-india | checked by author 14 Oct 2026 | SECONDARY |
| S27 | OpenAlgo, Design doc 07: Sandbox Architecture (Analyzer Mode), including `_process_order` fill rules — https://docs.openalgo.in/developers/design-documentation/configuration | accessed 28 Nov 2026 | PRIMARY (project docs) |
| S28 | OpenAlgo blog, "Understanding OpenAlgo Sandbox Mode" — https://blog.openalgo.in/understanding-openalgo-sandbox-mode-your-risk-free-testing-ground-for-algorithmic-trading-ce4ab18f690b ; SERP snippet of OpenAlgo userguide "Analyzer Mode routes… instead of the live broker" | accessed 28 Nov 2026 | PRIMARY (project) |
| S29 | QuantConnect, Paper Trading brokerage (fills) — https://www.quantconnect.com/docs/v2/cloud-platform/live-trading/brokerages/quantconnect-paper-trading | accessed 28 Nov 2026 | PRIMARY |
| S30 | Freqtrade, Configuration: Using Dry-run mode / considerations — https://www.freqtrade.io/en/stable/configuration/ | accessed 28 Nov 2026 | PRIMARY |
| S31 | TradingView, "Differences between alert frequencies" — https://in.tradingview.com/support/solutions/43000474415-differences-between-alert-frequencies/ | accessed 28 Nov 2026 | PRIMARY |
| S32 | Reddit r/TradingView, "Allow manually trigger an Alert…" (feature request) — https://www.reddit.com/r/TradingView/comments/1b19tr9/allow_manually_trigger_an_alert_regardless_of_the/ | SERP snippet only | SECONDARY |

**Internal references (repo, not external claims):**
- `src/config.ts`, `src/bootstrap.ts`, `src/server/webhook.ts`, `src/server/dashboard.ts`
- `src/engine/decide.ts`
- `src/broker/{types,routing,paper,angel,feed,wsTick,orderUpdates,candles,tick}.ts`
- `src/execution/{orderManager,reconciler,reconcilerLoop}.ts`
- `src/backtest/{replay,ingest,costs}.ts`
- `tests/e2e/fullPipeline.test.ts`
- `script.pine`, `docs/specs/design-spec.md` §5, `docs/plans/2026-11-28-v2-wave1.md`

**Open verification items:**
1. Whether Angel routes SmartAPI orders and data during NSE mock sessions.
2. MARKET order handling for API orders after April 2026: rejected, or converted under MPP.
3. The real JSON field names of the order-update WebSocket.
4. Whether AMO orders emit order-update events.
5. Whether Angel has an account-level kill switch.
6. Upstox sandbox fill and order-update behaviour.
7. Shoonya UAT capabilities.
8. The full 2026 NSE mock calendar (circular dated 26 Dec 2025).
