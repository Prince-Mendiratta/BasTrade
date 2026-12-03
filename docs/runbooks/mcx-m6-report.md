# MCX M6: broker, feed, paper, margin and order policy for MCX (report)

Branch `feat/v2-mcx-m6`, from `2ea90b9` (`feat/v2` 12e26d5 + M3b 8cf16ac). At the end, the latest
`feat/v2` (`53c6d5e`, with v3 signals and M3b's review fix `1a40793`) was merged in with no conflicts.
`feat/v2-mcx-m3b` was then already contained.

Commits: `f6c2e33` (tests, failing) → `e10dc37` (fix) → `6be0649` (test, failing: unknown exchange → P1)
→ `ae2db02` (fix) → `e8bbe4b` (merge `feat/v2`) → `b64728f` (this report) → `dcf3f2f` (merge `feat/v2`
`c0c0b5b`: M3b's final boot guard `168a47a` and M4; no conflicts — M4's `OpenPosition.exchange` declaration
is the same text as M6's).

**After the second merge (`dcf3f2f`):** `test:core` PASS — 287 files, 3897 pass, 0 fail, 1 skip; typecheck
clean; latency lane 10 pass. `test:sims` PASS — equity 66.3 s, futures 61.2 s; I1–I8 + inbox I3 hold; no
unexplained P1. With M4 in, `toOpenPosition`'s `exchange` now feeds M4's per-segment margin budgets.

## Results

| Check | Result |
|---|---|
| `bun run test:core` (merged tree) | **PASS**: batch 285 files, 3752 pass, 0 fail, 1 skip (8 workers); typecheck clean; latency lane 10 pass |
| `bun run test:sims` (merged tree) | **PASS**: equity 62.7 s, futures 60.1 s. Invariants I1–I8 (+ inbox I3) hold; no unexplained P1 |
| New tests, solo ×5 (`--rerun-each=5`) | 310 pass, 0 fail (62 tests × 5) |
| `bun run test:web` | **Not run**: `web/node_modules` is missing in this worktree, and agents do not install it. No `web/` file changed |

New tests:
- `tests/unit/mcx.m6.orderSpec.test.ts`
- `tests/unit/mcx.m6.policy.test.ts`
- `tests/unit/mcx.m6.feedMargin.test.ts`
- `tests/integration/mcx.m6.orders.test.ts` (the DONE WHEN tests)

Updated tests, which pinned M1's placeholders:
- `mcx.gates.test.ts`: the adapters now refuse an MCX order they cannot vouch for, with MCX codes instead of `MCX_NOT_ENABLED`. `CURRENT_ORDER_POLICY` builds MCX as LIMIT / SL-L.
- `mcx.segment.test.ts`: the MCX DAY lapse and the SL-L cap are wired.
- `mcx.m1.readers.test.ts`: a paper MCX row is now wired to the square-off (no `squareoff_segment_unwired`). Live rows still page it.
- `exitWatchdog.test.ts`: the defaults gain `mcxEntryTtlS: 30`.
- `feedPlan.test.ts`: `FeedPlan` gains `unsupported`.

## DONE WHEN

All of these run against the real OrderManager, with the resolver loaded as M7 will build it (`["NSE", "NFO", "MCX"]`).

- **Live, against the stateful mock SmartAPI** (`tests/integration/mcx.m6.orders.test.ts`):
  - The contract resolved for `MCX:CRUDEOIL1!` on 7 Dec 2026 is `CRUDEOIL18DEC26FUT` / 576264 (lot 100, ₹1 tick, units, pointValue 1).
  - The entry payload is `LIMIT BUY`, `INTRADAY`, `DAY`, `quantity "100"`, `price "6012"` (6000 × 1.002, rounded down), `exchange "MCX"`.
  - After a fill at 6005:
    - the stop is an SL-L on token 576264: `variety STOPLOSS`, trigger 5945, limit 5915;
    - the target is a LIMIT at 6125.
  - The stop fills at 5940: closed `stop_loss`, P&L = −65 × 100 × 1.
  - **GOLDM, 2 lots, pointValue 0.1:**
    - quantity is `"200"`;
    - the target fill books (132,702 − 130,100) × 200 × **0.1**, not × 200 (which was 10× over).
  - A SHORT mirrors it: SELL LIMIT entry 5988, then a BUY SL-L with trigger 6054 and limit 6086.
- **Paper, the same flow:**
  - Fills come only from ticks on `MCX:<token>`. A tick on `NFO:<same token>` never fills it.
  - Slippage and rounding use the snapshot's ₹1 tick.
  - P&L is × pointValue.
- **The paper MCX stop survives past 15:45** (NFO's close on 7 Dec):
  - at 15:46 the NFO stop has lapsed; the MCX SL-L is still `open`;
  - at 23:54 it is still `open`;
  - at 23:55 (the MCX close) it is `lapsed`, and the position stays open (a lapse books nothing);
  - an evening tick (20:00) through the trigger fills it;
  - an MCX order left over from the previous day lapses before the next day's first tick is evaluated.
- **The golden days are unchanged:** `test:sims` passes, and I8 (the order-types payload invariant) holds.

## What was built

### 1. `assertMcxOrder`, the MCX order policy and settings, and the SL-L clamp

- **`assertMcxOrder(spec, facts, prices)`** in `src/broker/orderSpec.ts` is shared by `AngelBroker.buildPayload` (place and modify) and `PaperBroker.checkContract` (place and modify). It runs after tick rounding and before anything is sent or stored. The checks, in order:

  | Code | What it refuses |
  |---|---|
  | `MCX_EXCHANGE` | the spec's key or the contract is not on MCX |
  | `MCX_ORDER_TYPE` | anything but LIMIT and STOPLOSS_LIMIT |
  | `MCX_PRODUCT` | any product but MIS / INTRADAY. NRML stays hard-disabled for every purpose |
  | `MCX_LOT_UNKNOWN` | no lot size |
  | `MCX_QTY_UNIT_UNKNOWN` | no quantity unit (never assumed) |
  | `MCX_LOT_MULTIPLE` | quantity is not a positive multiple of one lot's broker quantity |
  | `MCX_FREEZE_UNKNOWN` | an entry with no maximum order size known |
  | `MCX_FREEZE_QTY` | an entry with qty ≥ freezeQty, so one order stays strictly below MCX's maximum (CRUDEOIL 99 lots, as M1's cap). An exit at or above it goes out with P1 `exit_above_freeze`, as on NFO |
  | `MCX_TICK_UNKNOWN`, `MCX_TICK` | no tick known, or a price off the contract tick |
  | `MCX_SL_LIMIT_SIDE` | an SL-L limit on the wrong side of its trigger |
  | `MCX_SL_LIMIT_GAP` | an SL-L gap above 2% |
- **Quantity unit: ONE place.**
  - `mcxQtyPerLot(facts)` reads the snapshot's `qtyUnit`: `units` → lotsize, `lots` → 1, unknown → refuse.
  - The value itself comes only from M3a's spec table (`src/market/mcx/specs.ts`, `qtyUnit: "units"`, UNVERIFIED until canary C2/C3). If the canary says "lots", only that table changes. The freeze is converted into the same unit.
- **Where the facts come from:**
  - The adapters take the lot size, quantity unit and freeze quantity from the master (`byKey`), else from the spec's stored snapshot. The freeze comes from the master only, so the gate-shut resolver refuses MCX entries (`MCX_FREEZE_UNKNOWN`).
  - A snapshot whose `qtyUnit` disagrees with the master's is refused with `INSTRUMENT_MISMATCH`, as a lot-size mismatch already is.
  - `withInstrument` (order manager, 3 lines) now copies `qtyUnit` onto the spec's `InstrumentRef`. It is absent on every NSE / NFO snapshot, so their specs are byte-identical.
- **The MCX policy** is `mcxOrderPolicy` in `src/execution/orderPolicy.ts`.
  - Same shapes as NFO: a marketable LIMIT entry, an SL-L stop, a LIMIT target and a LIMIT flatten. Never MARKET.
  - Settings and bounds are MCX's own, so an NFO setting never moves MCX:
    - the entry and exit buffers must be > 0 and ≤ **0.5%** (Angel's tighter commodity MPP reading, gold);
    - the SL-L gap must be > 0 and < **2%**.
  - Defaults are 0.2 / 0.2 / 0.5 (09 §12 item 6). **The trader decides.**
  - `kindAwarePolicy(eq, fut, mcx?)` routes MCX_FUT to `mcx`. Without an MCX policy it still refuses. MCX rollover legs are refused, because carry-forward MCX is out of scope.
  - `buildOrderPolicy({ mcxSettings })` is wired in `src/server/webhook.ts`. `CURRENT_ORDER_POLICY` includes the MCX policy.
- **Stored settings:** `mcx_entry_limit_buffer_pct`, `mcx_exit_limit_buffer_pct`, `mcx_stop_limit_gap_pct` and `xw_mcx_entry_ttl_s`.
  - They are nullable and NULL means the code default. They are added by the `db.ts` migration (columns only, no row rewrite).
  - They are read through `futuresSettingsRepo` as `mcxEntryLimitBufferPct`, `mcxExitLimitBufferPct`, `mcxStopLimitGapPct` and `mcxEntryTtlS`. `PUT /api/futures-settings` validates them together with `validateMcxOrderSettings`.
  - `mcxOrderSettingsOf` reads them, and the exit watchdog uses `mcxEntryTtlS` (default 30 s) for MCX LIMIT entries.
- **The segment SL-L clamp:** the MCX_FUT profile's `slLimitGapMaxPct` = `MCX_SL_LIMIT_GAP_MAX_PCT` (2%, UNVERIFIED: 09 U14, canary C5). The order manager's reprice clamp and gap check already read the profile, so no order-manager change was needed for it.

### 2. Feed

- **exchangeType 5** for MCX was already in `EXCHANGE_TYPE` (M1). Every planned MCX contract subscribes on it.
- **The LTP divisor** is `ltpDivisor(exchangeType)` in `wsTick.ts`: 100 for types 1–5 (02 §3: paise for everything but currencies).
  - `parseLtpTick` divides by the exchange's divisor.
  - An exchangeType with no divisor (for example cde_fo 13, which uses 10^7) yields **no price**, never a wrong one.
- **Subscriptions:** an enabled `MCX:<ticker>` FUT symbol is planned through `resolveMcxFuture` with its ticker's rule (M3b's `enabledMcxFutures`). It never goes through the NFO name lookup. It subscribes:
  - the active contract;
  - the next listed contract (the roll target, kept warm);
  - for bandRef `chart_contract`, TradingView's front contract (nth 1).

  bandRef `spot` is refused for MCX with a P2 (there is no spot index). Held MCX contracts were already subscribed by their snapshot (M1). `futuresContractsToday` (the margin cache) and `enabledSymbolLabels` (feed health) use the same routing.
- **An unknown exchange is never silent:**
  - a contract an enabled symbol resolves to on an exchange the feed cannot subscribe goes into `FeedPlan.unsupported`, and bootstrap pages **P1 `feed_exchange_unsupported`**;
  - a held one was already P1 `feed_held_unsubscribed` (M1);
  - with the gate shut, every MCX symbol is a P2 `feed_subscription_problem` ("MCX futures are not loaded"), never an NFO lookup of CRUDEOIL.

### 3. Paper

- **Orders and fills:**
  - MCX orders take the contract path (`placeContract`, formerly `placeNfo`). They are keyed by exchange + token and filled only by `MCX:<token>` ticks.
  - Prices are rounded to the snapshot tick, and slippage is the snapshot tick.
  - The order is lot-validated and checked by `assertMcxOrder`, with DAY validity.
  - `paperOrdersRepo.listOpen(symbol)` excludes MCX rows, as it excludes NFO.
- **DAY lapse:** the MCX profile's `dayOrderLapse` is wired to M2's `dayOrderLapse("MCX_FUT", date)`: 23:55 or 23:30, and "00:00" on a closed day.
  - `lapseDayOrders` lapses MCX at that close, not at 15:30 or 15:45.
  - If the MCX calendar throws, only today's MCX orders are left for the next day; NFO's lapse never fails with it.
- **The EOD sweep:** `PAPER_SQUARE_OFF_SEGMENTS` = NSE_EQ, NSE_FUT, MCX_FUT.
  - The paper lane squares MCX MIS off at the MCX square-off time (M2's window: 23:00 on a normal winter day), with an MCX LIMIT exit that fills on the next tick, booked `eod`.
  - **The live lane stays NSE-only** (`SQUARE_OFF_SEGMENTS`, M7). A live MCX MIS row still pages P1 `squareoff_segment_unwired`.
  - The M7a carry-over is fixed for MCX: `windowOf()` returns null on a day MCX does not trade, instead of throwing. Only an earlier day's paper row is swept then.
  - A paper MCX sweep with nothing open writes **no** `eod_run` row, so production state is unchanged while MCX is off.

### 4. Margin

- `AngelMarginSource` asks `margin/v1/batch` for one lot in broker quantity (`qtyPerLot`: GOLDM 100, `exchange "MCX"`). An unknown unit asks nothing. The NFO request is byte-identical (qty = lotSize).
- **`marginCache.ts:101` fixed.** The paper fallback is `qtyPerLot × LTP × pointValue × pct`. GOLDM was 10× over and ZINC 1000× under. An unknown unit or point value gives no fallback quote, so the engine fails closed. NFO is the same float operations × 1.
- **MCX margin health on `/api/metrics`:** each `margins` health row gains `exchange` (NFO or MCX). MCX contracts appear through `futuresContractsToday`.
- **`OpenPosition.exchange`** is mapped from `inst_exchange` (`f2Fields`, used by `getOpen` / `toOpenPosition`).
  - The field declaration in `src/engine/types.ts` is **copied verbatim from M4** (`feat/v2-mcx-m4`), so the two branches merge without a conflict there.
  - Per-segment margin budgets work once M4 is in.

### 5. The gates stay shut

- **Gate 1:** `TRADED_EXCHANGES` is still NSE + NFO, and the production resolver has no MCX contract (`mcx.gates.test.ts`).
- **Gate 2:** the engine is unchanged by M6 (M4 owns it).
- **Gate 3:** the dashboard is unchanged.
- With the gate shut, an MCX entry reaching either adapter is refused (`MCX_FREEZE_UNKNOWN`, or `MCX_QTY_UNIT_UNKNOWN` without a unit).
- **NSE / NFO are unchanged:**
  - policy specs are pinned equal to `futuresOrderPolicy` and `equityLimitSllPolicy`;
  - NFO feed plans and margin requests are pinned;
  - the golden days pass with I8.

### Also changed

`src/sim/mockSmartApi.ts` now treats MCX like NFO (a contract exchange):
- trades and positions are keyed by exchange + token;
- `symbolname` is the underlying;
- `getPosition` reports the real exchange.

This was needed for MCX order books in tests. The sims are unchanged (no MCX rows).

## Facts used, and what is UNVERIFIED (canary / Angel)

| Item | Value in code | Status |
|---|---|---|
| Order quantity | lots × the master's lotsize (`qtyUnit: "units"`, M3a's table; read only via `mcxQtyPerLot`) | UNVERIFIED: canary C2/C3 |
| Accepted order types | LIMIT, STOPLOSS_LIMIT (MCX refuses algo MARKET/IOC: CTCL §11.4.6) | SL-L acceptance: canary C5 |
| SL-L gap cap | 2% (NSE's, as the bound) | UNVERIFIED: 09 U14, canary C5 |
| Max order size | qty < freeze_qty (master units; no "+1") | UNVERIFIED: Angel question 10 |
| Buffer cap | 0.5% (Angel's gold MPP; crude 1%) | 02 §2.1 (Angel's pages contradict each other) |
| LTP divisor (type 5) | 100 | Docs + SDK; canary confirms the ticks |
| Margin API quantity for MCX | one lot in broker quantity | Canary |
| Defaults 0.2 / 0.2 / 0.5 %, TTL 30 s | | **The trader decides** |

## Hand-offs

**To M7:**
1. Live MCX square-off: add MCX_FUT to `SQUARE_OFF_SEGMENTS`, with the evening supervision and Angel's MCX cut-off.
2. **The supervisor tick runs every 5 min after 15:35.** The paper MCX sweep therefore fires within 5 minutes of 23:00 once MCX symbols exist. The 2 s fast stop pass and the feed watchdog are NSE hours only. All need M7's union cadence.
3. The MCX lockout key (`orderManager.ts` `lockOut`, `FUT:<u>`): untouched.

**To M5** (the alert worker's `futuresSnapshot`): resolve an MCX contract with `resolveMcxFuture`, and price it with `margins.quoteFor`. The margin cache already prices MCX contracts through `futuresContractsToday`.

**To M8:**
1. The four new `mcx*` keys on `/api/futures-settings`.
2. `exchange` on the margins health rows.

**Not changed:** `feed.ts` still defaults a subscription with no `exchangeType` to 1. Every planned subscription carries its type; the feed plan is where an unknown exchange is caught.

## Review round (APPROVED_WITH_NITS)

Commits: `899d546` (tests, failing) → `0284c68` (fix) → `a28e4ce` (merge `feat/v2` `2b27869`, with
ops-render) → `ea64e74` (trader labels for the two new alert kinds; the alert catalogue test requires them).

1. **`OpenPosition.exchange` coverage** (`tests/integration/mcx.m6.orders.test.ts`):
   - MCX, NFO and NSE equity rows report their exchange.
   - A legacy FUT row with a NULL `inst_exchange` has no `exchange`.
   - At engine level (M4's `futuresRiskGate`): an MCX row's charge never reduces NFO headroom, and an NFO row's never reduces MCX's. A NULL-exchange row's charge reduces both.
2. **`lapseDayOrders` scope** (`src/broker/paper.ts`):
   - Only MCX's lapse time is caught. On a failure, today's MCX orders are kept, and they lapse before the next day's first tick.
   - The failure pages **P2 `paper_mcx_lapse_failed`** once per IST day.
   - NSE_FUT's lapse time throws as it did before M6.
   - The lapse-time source is injectable (`dayOrderLapseOf`; default: the segment profile).
3. **Schema:** `src/store/schema.sql` now declares `mcx_entry_limit_buffer_pct`, `mcx_exit_limit_buffer_pct`, `mcx_stop_limit_gap_pct` and `xw_mcx_entry_ttl_s`. The `db.ts` migrations stay.
4. **The MCX SL-L clamp:**
   - The problem: the adapters round the trigger toward the fill and the limit away from it, which can push the gap past 2%. For example, a CRUDEOIL 1.99% setting gave 5826 against a 5945 trigger, 2.0017%, which the adapter refused.
   - The fix: the MCX policy now pulls the limit to the widest on-tick price within `MCX_SL_LIMIT_GAP_MAX_PCT` of the rounded trigger (5827 in that example).
   - The order manager now passes the tick to futures stop requests. NFO's stop never reads it, so its spec is unchanged.
   - Pinned for every in-scope MCX tick, both sides, gaps up to the 2% setting bound and prices from 20 ticks up.

Results on the merged tree (`ea64e74`):
- `test:core` PASS: 290 files, 3947 pass, 0 fail, 1 skip; typecheck clean; latency lane 10 pass.
- `tests/unit/mcx.m6.review.test.ts` alone ×5: 35 pass, 0 fail.
- Targeted suites (exit watchdog, futures order manager, paper futures, equity order types, Angel NFO, MCX gates / segment / readers, feed plan, M4 decide, testInfra): 304 pass, 0 fail.
- `test:sims` was not re-run (targeted tests only, as asked).
- `test:web` was not run: `web/node_modules` is missing. The only `web/` change is two entries in the label map (`web/app/lib/trader-labels.ts`).
