# Report: the equity order-type swap (`feat/v2-ot`, Dec 2026)

**Prince's decision.** Equity entries become a marketable LIMIT and stops become SL-LIMIT
(STOPLOSS_LIMIT), with the repricing watchdog. The reasons:

- NSE rejects algo MARKET orders (NSE/MSD/67753 §8.1.1.12).
- Angel's own documents contradict each other about MARKET orders.
- SL-M's status at Angel is undocumented.

How to operate it and how to roll back: `docs/runbooks/order-types.md`.

Branch: `feat/v2-ot`, from `feat/v2` at 86da032. `feat/v2` was merged in later, at 73354ab.

## Commits

| SHA | What |
|---|---|
| `d90da67` | A sim fix for the equity golden day, which was already failing on 86da032. The merge later replaced it with `feat/v2`'s version: `src/sim/world.ts` and `tests/sim/worldScripMaster.test.ts` are now identical to `feat/v2`. |
| `1d02d7b` | The order policy: `equityLimitSllPolicy`, `switchableEquityPolicy` (the one switch), `buildOrderPolicy`, and the equity settings with their validation. The futures policy now shares the LIMIT / SL-L spec helpers; its specs are unchanged. |
| `0eb9f1c` | Stored settings: `eq_order_policy`, `eq_entry_buffer_pct`, `eq_exit_buffer_pct`, `eq_stop_limit_gap_pct` and `xw_eq_entry_ttl_s` (NULL means the default), plus `positions.order_policy`. Also `orderSettingsRepo` and `GET/PUT /api/order-settings`, which validates and writes an `ORDER_SETTINGS` audit row with the from → to of the switch. |
| `4032d22` | Order manager and exit watchdog. Each row records the equity policy its entry used, and every later order on it is built with that policy (`policyOf`); a NULL row stays `market_slm`. Equity flatten / square-off is priced off the live LTP, then the last LTP (P1 `flatten_priced_stale`), never the entry fill. `expireEntry` now works for any kind; the watchdog uses `eqEntryTtlS` for equity. `bootstrap.ts` has one delimited line feeding the stored TTL to the watchdog. |
| `8767a1e` | Paper: an equity LIMIT that is crossed when placed fills at the market ± slippage, capped at its limit. A resting LIMIT, or one placed on a cold feed, fills AT its limit. |
| `edf8139` | The flip. `CURRENT_ORDER_POLICY` and the webhook default to `limit_sll`. The webhook reads the stored switch and buffers on every order. Existing tests were updated (below). |
| `f68ab47` | Backtest: `replay` / `replayMultiDay` model `orderPolicy` (default `limit_sll`). The report gets an optional `orderModel`. `scripts/backtest-run.ts` gains `--order-policy` and `--eq-*` flags and always states them. |
| `e2270cd` | Sim and docs: the golden checks select orders by role; new scenarios S18 and S19; this runbook's companion `order-types.md`; the canary items; the `CLAUDE.md` locked rule; README; design-spec decision 1; the exit-watchdog, square-off and practice-session runbooks; the wave-2 plan. |
| `46fb0bf` | `tests/sim/cli.test.ts`: the golden day now has 19 scenarios. |
| `0fd313a` | Merge of `feat/v2` (73354ab). The only conflict was `src/sim/world.ts`; I took `feat/v2`'s version. |
| (this commit) | S18 made deterministic under load. The scenario moves angel-sim's current price at once (new `AngelSim.setPriceNow`) and no longer adds a waypoint at the old price after placement. Previously, under load, the order could be matched on arrival before the price-loop pass caught up, and filled at the old price. Also this report. |

## The defaults are the trader's decision

| Setting | Default | Bounds | Basis |
|---|---|---|---|
| `orderPolicy` | `limit_sll` | `limit_sll` \| `market_slm` | NSE rule above |
| `eqEntryBufferPct` | 0.2 % | > 0, ≤ 0.5 % | Angel's cash market-price-protection band is about 0.5 %; the futures default is 0.2 % |
| `eqExitBufferPct` | 0.2 % (a separate setting) | > 0, ≤ 0.5 % | Same |
| `eqStopLimitGapPct` | 0.5 % | > 0, < 2 % | Same as futures; no NSE cap is known for equity (NFO's is 2 %) |
| `eqEntryTtlS` | 30 s | > 0, ≤ 600 s | Same as futures |

How the policy treats each order:

- **Stop:** the SL-L keeps the legacy trigger and its rounding (LONG nearest, SHORT down). The stop
  level the trader sees is therefore unchanged; only the order type changes.
- **Target:** byte-identical to v1.
- **Entry:** the LIMIT is rounded so it never pays more than the buffer.
- **Invalid settings:** new entries are refused, while stops and exits use the defaults.

## How it behaves

- **The switch never changes a working order.** Each position records its entry's policy
  (`positions.order_policy`). Its stop, target, re-arms, resizes, flatten and square-off all use
  that policy. A switch applies only to positions opened after it.
- **The exit watchdog now covers equity.** The F3 / F4 code was already kind-agnostic, and the
  tests here prove it on equity:
  - SL-L gap-through: the limit is repriced; then the target and stop are cancelled (proven) and
    one LIMIT flatten is sent; act by hand if that fails.
  - Exit reprice.
  - Entry TTL: unfilled → cancelled (proven) → closed `unfilled`; a part-fill is kept and
    protected.
- **No price at all:** a square-off round cancels nothing and keeps the stop
  (P1 `squareoff_unpriced`).

## Tests

| Check | Result |
|---|---|
| `bun test` from the root, run twice | 2453 / 2453 pass, both runs (after the merge) |
| `bun test --parallel` (final HEAD) | 2453 / 2453 pass (31 s) |
| `tsc --noEmit` (final HEAD) | clean |
| Equity golden day (`bun scripts/sim-run.ts`), run alone after the merge | PASS (exit 0): 19 scenarios + morning, invariants I1–I7 + I3 hold, no unexplained P1 |
| Futures golden day (`--day futures`) | PASS (exit 0): 7 / 7, invariants hold, no unexplained P1 |
| Both golden days run concurrently (final HEAD, load avg 8–10) | Futures PASS (exit 0). Equity: all 19 scenarios + morning PASS and invariants hold, but the run exits 1 on ONE unexplained `ltp_no_ticks` P1 at 13:36:40, in a 100× fast-forward stretch with no scenario activity. That is load-induced (see the note below). |
| Webhook latency (`inbox.latency`, 3 paired runs vs 86da032) | Unchanged: handler p50 3.68–3.78 ms (new) vs 3.72–3.88 ms (base); receipt → entry ack p50 8.6–8.8 vs 8.6–9.1 ms |
| R1–R3 drills (restart K3–K12, inbox K1/K2/K19/K24, R3a, square-off) | Pass, running under `limit_sll` |

Load note: under machine load (other worktrees' sims and suites, or the two golden days run
together), the 100× fast-forward stretches can stall the core's event loop long enough to fire
`ltp_no_ticks` / `ltp_symbol_stale`. Those P1s land in stretches with no scenario activity and are
unrelated to order types; every scenario passed in those runs, and the runs on a quieter machine
were clean. An earlier concurrent run also exposed a real timing race in S18 (the order matched
before angel-sim's price loop caught up); that is fixed in the last commit.

New tests:

| File | Tests | Covers |
|---|---|---|
| `tests/unit/orderPolicy.equity.test.ts` | 29 | Entry / stop / target / flatten specs, rounding, the 0.5 % band, settings validation and getters, the switch's routing and fallback, `kindAwarePolicy` pass-through, `buildOrderPolicy`, `CURRENT_ORDER_POLICY` |
| `tests/integration/eqOrderTypes.test.ts` | 18 | Live lane on the mock SmartAPI: LIMIT / SL-L payloads (long and short), a cold feed refuses the entry, `market_slm` rollback, the switch with a position open (both directions), pre-swap NULL rows, flatten priced off the live, stale and absent LTP, entry TTL (unfilled, part-fill, a separate `eqEntryTtlS`, MARKET never expired), SL-L gap-through (reprice → `stop_loss`; 3 reprices → flatten; SL-M untouched), exit reprice |
| `tests/integration/paperEqLimit.test.ts` | 10 | Paper: marketable vs resting LIMIT, the cap at the limit, run-away then return, the SELL mirror, cold feed, SL-L trigger then limit, and the paper lane end to end (TTL → `unfilled`; gap → reprice → `stop_loss` + lockout) |
| `tests/integration/orderSettings.test.ts` | 8 | Repo round-trip, NULL = default, `positions.order_policy`, validation, `GET/PUT /api/order-settings` + audit, auth |
| `tests/integration/eqOrderWiring.test.ts` | 1 | Through `wireApp`: a stored 0.1 % buffer prices the entry, a stored 10 s TTL expires it, and `PUT orderPolicy=market_slm` makes the NEXT entry MARKET |
| `tests/unit/backtest.orderPolicy.test.ts` | 14 | `limit_sll` misses (BUY and SELL), the default model, buffer sensitivity, `market_slm` = v1, gap exits at the open (LONG and SHORT), the entry minute exempt, report wording, and byte-identity without `orderModel` |

Sim scenarios in `src/sim/golden.ts`, both mutation-proven in a `/tmp` copy:

- **S18 — equity LIMIT entry TTL** (09:33:10). BPCL's LIMIT BUY at ₹300.60. The price jumps 1.2 %
  the moment it is placed, so the order rests. After the 30 s TTL it is cancelled and closed
  `unfilled`: nothing filled, flat, no stop.
  **Mutation:** with `expireEntry` restored to its pre-swap guard
  (`if (!pos || pos.instrument?.kind !== "FUT") return "skipped"`), S18 fails 2 of 7 checks. The
  row stays `pending` and the entry stays `open` at the broker.
- **S19 — equity SL-L gap-through** (09:31:30, after S14's reboot). An IOC long. The price jumps
  200 → 196 in 1 ms, below the SL-L's ≈197.05 limit. The exit watchdog reprices it, it fills, and
  the row is booked `stop_loss` with the lockout; flat.
  **Mutation:** with `checkGappedStop` returning `none` for a non-FUT row, S19 fails 5 of 8
  checks. The row stays open, the watchdog never acts, and 5 shares are still held.

## Existing tests changed, and why

**Run under the new default; expectations updated.** These drills now find orders by their
ordertag ROLE (E, S, T, F / Q / X), not their order type, because under `limit_sll` the entry,
target and every flatten are LIMITs and the stop is an SL-L.

- `tests/e2e/restartDrills.test.ts` (K3–K12): new helpers `entries`, `stops`, `workingStops`,
  `workingTargets` and `flattens`. `rejectPlaces` and `onPlaced` match by role.
- `tests/e2e/r3a.drills.test.ts`: `working("STOP" | "TARGET")`, `entriesAt` by role, and the M1 leg
  loop is renamed to STOP / TARGET.
- `tests/e2e/inboxDrills.test.ts` (K1, K2, K19, K24): entries and stops by role.
- `tests/e2e/squareOffDrills.test.ts`:
  - The live square-off is now a LIMIT SELL at 2,500 × 0.998 = 2,495; it was MARKET.
  - The paper drills warm the feed before the (now LIMIT) entry, as production always does.
  - The overnight paper drill feeds the new day's price before the 09:20 square-off, because the
    LIMIT is priced off the LTP.
- `tests/e2e/fullPipeline.test.ts`: the BUY is a LIMIT at 2505; the stop is STOPLOSS_LIMIT with
  price 2462.6; paper counts the SL-L and the open target LIMIT.

**Given a warm LTP.** A `limit_sll` entry or flatten reads the price; MARKET never did, and
production never places without a warm LTP. Order type is incidental to what these tests check.

- `exitLifecycle`, `exitPartials`, `fillHandler`, `protection`, `protectFailedSettle`,
  `orderManager`, `r1Followup`, `istDates`, `tracingCannotAlterFlow`, `modeRouting`
- `unknownOrders` (in `build()`), `r1Review3` (F6), `orderUpdates` (G.2), `futCarryDisabled`
  (equity CNC), `r3a.review.m1` (`AuthFlakyBroker`)

**Kind expectations updated to LIMIT / SL-L, with prices.**

- `orderIntents`: entry LIMIT 2505, stop SL-L with limit 2475 × 0.995, flatten LIMIT 2495. The
  ordertag tests build their spec with the legacy policy (any well-formed spec will do).
- `instrumentIdentity`, OrderManager block: the stop is STOPLOSS_LIMIT; the failed-stop flatten is
  a LIMIT SELL.
- `shortLifecycle`: SELL LIMIT 2495, BUY SL-L, BUY LIMIT flatten 2505. The paper buy-back warms
  the feed first.
- `webhook.shorts`: the SHORT entry is a LIMIT; the paper long EOD warms the feed first.
- `unknownOrders.angel`: LIMIT → STOPLOSS_LIMIT → LIMIT; the late stop is an SL-L.
- `modeRouting`: the paper short's feed is warmed before entry; the flatten "mode" test passes a
  quote.

**Pinned explicitly to the legacy policy (`MARKET_SLM_LIMIT_POLICY` / `market_slm`).** These pin
the v1 broker payloads, or a v1 rule, byte for byte. The rollback keeps all of that unchanged.

- `tests/integration/brokers.shorts.test.ts`: the MockBroker / Paper / Angel / Routing adapters'
  v1 payloads.
- `tests/integration/instrumentIdentity.test.ts`, adapter block: keyed vs legacy payload bytes.
- `tests/integration/smartApiRest.timeout.test.ts`: any well-formed spec.
- `tests/integration/paperFills.test.ts`: the SL-M paper fill model. Its EOD tests now warm the
  feed and run under the default.
- `tests/unit/orderPolicy.test.ts`: the legacy LONG / SHORT specs. The seam test's custom policy is
  built on the legacy one, and the well-formedness test covers both variants.
- `tests/unit/orderPolicy.futures.test.ts`: "equity passes through `kindAwarePolicy` unchanged"
  now checks both variants (`market_slm` = v1, default = `equityLimitSllPolicy`).
- `tests/integration/exitWatchdog.test.ts`: "an SL-M is never touched" and "a MARKET entry is never
  expired" pin `market_slm` (via `useLegacyEquity()`). The defaults test gains `eqEntryTtlS: 30`,
  a new setting.
- `tests/unit/replay.test.ts`: the target-re-entry and dedupe tests pin `market_slm`. Their
  synthetic candles run away from a 0.2 % limit (the next minute's low of 101 is above a 100.2
  LIMIT), and they test the lockout and dedupe rules, not the order type.

**Other**

- `tests/helpers/futCore.ts`: `buildFutCore` / `restartMgr` accept an optional `policy`.
- `tests/sim/cli.test.ts`: 17 → 19 golden scenarios.
- The pinned equity backtest golden (`tests/unit/backtest.eq.golden.test.ts`) is unchanged and
  byte-identical under the new default. Its candles never miss a 0.2 % limit or gap a stop, and its
  report passes no `orderModel`.

## Backtest

`orderPolicy` defaults to `limit_sll`, the live default. On 1-minute candles:

- **Entry:** fills at the signal price unless the NEXT minute never trades inside the limit (BUY:
  its low is above the limit; SELL: its high is below). That is an `unfilled` outcome: no trade, no
  capital, no slot, no lockout.
- **Stop:** a candle that OPENS through the stop exits at that open (live, the watchdog would
  reprice). The entry minute's own open is never read as a gap.
- **`market_slm`:** v1, byte for byte.

The report states the policy and its settings, plus "Unfilled entries: N", but only when the run
passes `orderModel`. The CLI always does, under the trader-results rule; pinned outputs therefore
do not change. The futures backtest report still does not state its order types (always LIMIT /
SL-L).

## Canary items (`docs/runbooks/live-canary.md` §4 item 7)

1. **Does Angel accept STOPLOSS_LIMIT on NSE equity** (variety STOPLOSS, INTRADAY and DELIVERY)?
   - ₹0 check: a BUY SL-L with its trigger far above the LTP, then cancel it.
   - Behaviour check: a 1-share probe.
   - If Angel rejects it, every stop is rejected and the position is flattened at once
     (`protect_failed`). Roll back immediately: `PUT /api/order-settings {"orderPolicy":"market_slm"}`.
2. **What does Angel report while the SL-L waits for its trigger, and after it triggers?** Record
   the order book's `orderstatus` and the order-update push's status and code. We assume "trigger
   pending" / AB10, then "open". The gap-through watchdog keys on the price, not on this status.
3. **Is a MODIFY of a triggered equity SL-L accepted?** The gap-through reprice depends on it. If it
   is refused, the watchdog escalates to cancel + LIMIT flatten sooner.
4. **Is a marketable equity LIMIT accepted as a LIMIT, or converted / rejected under MPP?** And is a
   CANCEL of a working equity LIMIT entry accepted (the entry TTL)?

## Known gaps / follow-ups

- **Exchange price band:** the 0.5 % cap keeps limits inside every NSE price band, except when a
  stock trades within the buffer of its circuit. The exchange then rejects the order. This is
  documented, not coded.
- **Dashboard:** the TanStack dashboard (`web/`) has no UI for `/api/order-settings` yet; the
  settings are API-only.
- **Paper modify:** paper does not re-evaluate "marketable" on a MODIFY. A repriced exit keeps the
  flag it had when placed, which for a marketable exit is already true.

## Review round (review-ot at 0fd313a): the fixes

This round made one fix commit after merging `feat/v2` at 8639e5c (merge `9cb3955`). All fixes were
test-first.

| # | Finding | Fix | Tests |
|---|---|---|---|
| 1 HIGH | S18 was racy. Matching on arrival reads angel-sim's last replayed price, so the runaway could land after the LIMIT arrived and it filled. | Already fixed in 7132c4c: the scenario calls `AngelSim.setPriceNow` at placement, and no waypoint at the old price is added after placement. | Equity day run 3 times (below) |
| 2 MED | A NULL `order_policy` meant `market_slm`. `protectOrphan` inserted without a policy, so an adopted orphan got an SL-M stop and a MARKET flatten even under `limit_sll`. | (a) The column migration backfills `market_slm` on existing equity rows once, on the run that adds the column; FUT / NFO rows keep NULL. (b) `policyOf` maps NULL to the CURRENT setting, failing toward the types NSE accepts. (c) `protectOrphan` records `currentEquityPolicy()`. | `orderSettings` (migration backfill: once, EQ only); `eqOrderTypes` (NULL follows the setting; a backfilled row stays legacy; an orphan records `limit_sll` and gets an SL-L) |
| 3 MED | Watchdog timing. On the 15 s loop, a gapped SL-L was repriced 15–30 s after the gap and flattened about 60–75 s after. | `ExitWatchdog.tickStops()` runs the stop step alone on its own 2 s timer (`startFastStops` / `stopFastStops` / `idleFastStops`). The timer starts with the reconciler loop and stops and drains with R4's timers. It reads the in-memory LTP and calls REST only when it acts; rows mid-escalation are left to the 15 s tick. The runbooks now give the real timings: reprice about 5–7 s after the gap, flatten about 20–28 s after, entry TTL acts within TTL + 15 s. | `tests/integration/exitWatchdog.fast.test.ts` (7): 2 s cadence → reprice at 6 s; TTL and exit reprice not run by the fast pass; flattening rows skipped with no REST; a quiet book makes no REST call; no overlapping passes; stop is final; idle waits; errors contained |
| 4 LOW | No end-to-end rollback coverage; no invariant for MARKET under `limit_sll`. | (a) Restart drill K6 under `market_slm`. (b) A square-off drill under `market_slm` (MARKET Q). (c) Sim invariant **I8**: no tagged NSE MARKET or STOPLOSS_MARKET reaches the broker unless its row's `order_policy` is `market_slm`. It is checked in every drill and both golden days. | `restartDrills`, `squareOffDrills`, `eqOrderTypes` (I8 negative and positive) |
| 5 | Floors and `hasOwn`. | `eqEntryBufferPct` / `eqExitBufferPct` ≥ 0.05 %; `eqEntryTtlS` ≥ 5 s. `Object.hasOwn` for the unknown-key check in `orderSettings.ts` and `futuresSettings.ts` (`{"hasOwnProperty":null}` was a 500, now a 400). | `orderPolicy.equity`, `orderSettings` (both endpoints) |
| 5a | A paper target placed after the price passed it filled at market, better than its limit. | Cap: a target is never marketable in paper (equity and NFO), so it fills AT its limit and the "never better" header rule holds. | `paperEqLimit` |
| 5b | Below about ₹5, 0.2 % is under one tick, so the BUY limit rounds onto the LTP. | A marketable LIMIT (entry, flatten, roll legs) is at least ONE tick through the quote when the tick is known (`OrderRequestBase.tickSize`, passed by the order manager from the snapshot or the resolver). The 1-tick floor wins over the 0.5 % cap only where the cap cannot hold one tick. | `orderPolicy.equity` (₹4 BUY → 4.01, SELL → 3.99, flattens, ₹1 → 1.01); `eqOrderTypes` (end to end: ₹4, tick ₹0.01 → LIMIT 4.01) |

One existing test changed in this round: `tests/integration/squareOff.wiring.test.ts`. Its two tests
insert rows protected by SL-M legs and expect a MARKET square-off. Those rows are now marked
`market_slm`, which is what the migration does to a pre-swap row; with NULL they would follow the
current setting.

## Review round 2 (review-ot at fc5415f: APPROVED_WITH_NITS)

| Nit | Fix | Test |
|---|---|---|
| The `order_policy` ALTER and its backfill UPDATE were separate steps; a crash between them would leave legacy rows NULL, which now means `limit_sll`. | `src/store/db.ts`: the column is added and backfilled in ONE transaction (`backfillOrderPolicy`). A failed backfill rolls the column back, and the next boot does both. | `orderSettings`: with a trigger that aborts every UPDATE, `openDb` throws and the column is NOT there; after the trigger is dropped, the row is backfilled `market_slm`. |
| The 2 s stop pass re-read the book every 2 s, indefinitely and overnight, when a stop's LTP was past its trigger but its order was not working (or a kept stop's limit could not move). | `checkGappedStop` reports `not_working` for that case. The fast pass backs off per stop: 10 s, then every 30 s (`FAST_STOPS_BACKOFF_MS`). The backoff resets when the outcome or the stop's order id changes. The 15 s tick is unchanged. | `exitWatchdog.fast`: book reads at 6, 16, 46, 76 s instead of every 2 s; a re-armed stop (new id) is acted on at once; an exhausted kept stop with nothing to move backs off too. |

