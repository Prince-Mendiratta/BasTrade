# 07 — Futures support: code impact audit and design proposal

**Date:** 28 Nov 2026, revised 29 Nov 2026 for Prince's decisions · **Audited:** `.worktrees/v2` at `c225683` (`feat/v2`: long + short, the order-type policy seam, the explainer) · **Status:** read-only audit plus a draft design. Nothing here is built.

**Question:** what would it take to trade **index futures** (NIFTY first, possibly BANKNIFTY and others) with a **fixed number of lots per symbol**, alongside today's NSE cash-equity trading?

**Prince's decisions (29 Nov 2026), which this revision designs around:**

1. **Index futures only.** No stock futures, so no physical settlement and no ban-period logic. The model stays extensible to stock futures later.
2. **Holding is chosen per symbol.** Each symbol is either intraday (`INTRADAY`, squared off every day) or carry-forward (`CARRYFORWARD` / NRML, held across days until its stop or target).
   - Carry-forward is **in scope**, with:
     - overnight protection;
     - re-arming protection at the open;
     - **automatic rollover before expiry**, on a configurable rollover day.
   - A position's contract stays fixed until it is rolled.
   - Margin and leverage risk on carried positions is in scope.
3. **Stop-loss and target can be set in % or in points**, chosen per symbol.
4. **Signal chart (spot NIFTY or the `NIFTY1!` futures chart): not yet decided.** The design supports both, recommends one, and handles the basis in the price-band guard through a per-symbol reference setting.
5. Sizing is a fixed number of lots per symbol.

**How to read this:**
- §2 lists every equity-only assumption in the code, with file:line references.
- §3 is the design.
- §4 is the build order.
- §5 lists the decisions still open.
- §6 lists the risks.

Facts marked **UNVERIFIED** come from general market knowledge, not from a source checked during this audit. Confirm them (through Angel support, a live canary or the scrip master) before any code relies on them. They are collected at the end.

---

## 1. Executive summary

1. **Futures are not a config change.** The code assumes "one alert symbol = one NSE `-EQ` instrument" at every layer:
   - The resolver keeps only NSE `-EQ` rows and looks them up by bare name (`instruments.ts:47,53,63`).
   - The price feed subscribes only to exchangeType 1, NSE cash (`feed.ts:29,194`).
   - The broker re-resolves the instrument from the symbol **on every order** (`angel.ts:138`).
2. **The most dangerous gap is contract identity.**
   - Stop, target and flatten orders are resolved from `spec.symbol` when they are placed, not from the position.
   - After a rollover or a scrip-master refresh, "NIFTY" points at a different contract. The position's protection then goes to the wrong contract: the real position is left unprotected and a second, unintended position is opened.
   - With carry-forward and automatic rollover in scope, this becomes a certainty rather than an edge case.
   - **Fix:** every position stores a **contract snapshot** (exchange, token, tradingsymbol, expiry, lot size), and every follow-up order uses it.
3. **Keep quantity in units** (lots × lot size) everywhere below the engine.
   - NSE futures P&L is points × units, so `realizedPnl` (`side.ts:48`), paper fills and costs stay correct.
   - The engine works out `qty = lots × lotSize` from a lot-size snapshot passed in as data, so it stays pure.
4. **The capital gate is wrong for futures in both directions.**
   - It charges notional value (qty × LTP) against total capital (`decide.ts:133-135`). One NIFTY lot is roughly ₹15–20 lakh notional (UNVERIFIED: lot size × ~26,000), so the gate would block every trade.
   - Checking margin alone would let 8–10× leverage through.
   - **Proposal:** three pure engine gates:
     - a margin budget, using margin per lot cached off the hot path;
     - a notional / leverage cap;
     - a ₹ loss-at-stop limit per trade and per day. For carried positions this includes an **overnight gap allowance**.
5. **Carried positions break today's daily accounting.** This already affects CNC (delivery) positions, but nothing exercises it yet.
   - Each new day's `day_state` row starts with `deployed_capital = 0` (`repositories.ts:938-941`).
   - A position carried into day 2 therefore disappears from the capital check.
   - Its eventual exit subtracts its cost from a row that never counted it.
   - **Fix:** work out deployed capital and margin from the **open positions themselves** (a persisted `capital_charge` per position), not from a per-day counter. R2's "decide + reserve" worker should be built on the same rule.
6. **Overnight protection is the hardest new piece.**
   - Stop and target orders are DAY orders (`angel.ts:150`), so they lapse at the close. GTT is documented only for NSE/BSE delivery (`01-regulation.md:243`), so probably not for futures (UNVERIFIED).
   - A carried position is therefore **unprotected from the close to the next open**.
   - **Design:**
     - mark protection as lapsed after the close;
     - at the open, check the first price and run a pure **re-arm plan**: if the price already gapped through the stop, flatten (a stop-loss exit with the lockout); if it gapped through the target, take profit; otherwise place the stop first, then the target;
     - a software-stop backstop covers the time until the stop is placed.
   - This makes the **08:45 automatic session login mandatory**, which turns that pending decision of Prince's into a requirement for carry-forward.
7. **Automatic rollover is a two-leg, system-initiated trade.**
   - A RollManager (part of the R1 supervisor's loop) runs once per position per day inside a configurable time window, from `roll_days_before_expiry` trading days before expiry.
   - **Close first, then open:** cancel the old protection → exit the old contract → enter the same side and lots in the next contract → protect.
   - The system is briefly **flat, never doubled and never unprotected**.
   - The new stop and target are shifted by the price gap between the two contracts, so the position keeps the same distance to its stop and target.
   - A pure `decideRoll()` check (margin, leverage, spread sanity) keeps the engine pure.
   - An expiry-day safety net flattens anything still open on an expiring contract.
8. **Points-based exits are a small change.** All the stop/target maths is in one pure helper (`side.ts:35`). Add `exitMode: pct | points` per symbol. On NIFTY, 1% ≈ 250–260 points ≈ ₹16–20k per lot (UNVERIFIED lot size).
9. **Recommendation: alert from the futures chart (`NIFTY1!`), not spot.**
   - KK v9's breakout needs `volume > avg × mult` (`script.pine:59-60,166,190`). The NIFTY spot index carries no traded volume on TradingView (UNVERIFIED but standard). On spot, the strategy would probably never fire unless the volume filter is changed.
   - The basis is handled by a per-symbol `band_ref`:
     - `chart_contract`: the contract `NIFTY1!` shows, which TradingView rolls at expiry;
     - `spot`: the NIFTY index;
     - `traded`: the contract we hold.
   - Plain `traded` is wrong between our roll day and expiry: by then we trade next month, while `NIFTY1!` still shows the expiring month.
10. **"Symbol" means the underlying** for the lockout, one-position-per-symbol and the max-open cap. The contract is a property of each position, and a rolled position counts as the same position.
11. **Sequencing against the R1–R3 resilience work (from the wave-2 plan):**
    - **F1 (contract identity):** a small change, just before R1 or as its task 0, so R1's orders table and supervisor are keyed by contract from day one.
    - **F2 (engine), F5 (backtest), F6 (dashboard):** can run alongside R2 and R3.
    - **F3 (broker, feed, paper) and F4 (live wiring):** after R3.
    - **F7 (carry-forward) and F8 (rollover):** after R1, R3 and F4. They build on R1's supervisor and orders table, and on R3's session auto-login, FeedManager, IST date helper and CNC-overnight machinery.
12. **Effort:** about **8 batches, 30–35 tasks**. Intraday futures (F1–F6) are about 22–26 tasks. Carry-forward plus rollover (F7–F8) add two large batches. **Milestones:**
    - **M1:** intraday futures on paper, after F4.
    - **M2:** carry-forward and rollover on paper, after F8.

    Live trading follows the equity go-live rules: R1–R3 merged, the drills passing, a futures paper period, then a 1-lot canary. Carry-forward goes live only after **at least one paper rollover cycle**.

---

## 2. Assumption inventory

Effort: **S** = under half a day with tests, **M** = 1–2 days, **L** = 3+ days or cross-cutting. Rows marked "stock FUT" are out of scope now; they are kept so the model stays extensible.

### 2.1 Instrument identity

| Area | file:line | Current assumption | Change for futures | Effort |
|---|---|---|---|---|
| Exchange enum | `src/broker/instruments.ts:9` | `"NSE" \| "BSE"` | Add `"NFO"` | S |
| Instrument shape | `src/broker/instruments.ts:11-19` | tradingsymbol, token, tickSize, exchange | Add `kind` (EQ/FUT), `underlying`, `expiry`, `lotSize`, `instrumentType` (FUTIDX now, FUTSTK later). Freeze qty from config | S |
| Scrip-master row | `src/broker/instruments.ts:30-36` | token, symbol, name, exch_seg, tick_size | Also `expiry`, `lotsize`, `instrumenttype` (confirm the names on a real file) | S |
| Resolver filter | `src/broker/instruments.ts:47,52-53` | Default `["NSE"]`; only `-EQ` rows | Add an NFO FUTIDX index: underlying → contracts sorted by expiry. Reject FUTSTK until stock futures are in scope | M |
| Resolve by name | `src/broker/instruments.ts:54,63-66` | Bare name → one instrument | `resolveEquity`, `resolveFuture(underlying, date, rollDays)`, `nextContract(key)`, `byKey(exchange, token)` | M |
| Loader | `src/broker/instrumentMaster.ts:28,54` | 12 h cache; NSE only | Add NFO. The daily refresh (R3) becomes a hard dependency. Positions never need the master to find their own contract | S |
| Tick default | `src/broker/tick.ts:10`; `src/bootstrap.ts:165-169` | 0.05 default and fallback | Use the snapshot tick; **fail closed** for derivatives | S |
| Feed exchange | `src/broker/feed.ts:29,194` | exchangeType 1 only | Group by exchangeType (NFO = 2, UNVERIFIED). The spot index stays on 1 | S |
| Feed token map | `src/broker/feed.ts:64,84,207`; `src/broker/wsTick.ts:72-73` | Keyed by token; the tick drops `exchange_type` | Key by `exchangeType:token`. Tokens repeat across exchanges | S |
| LTP cache key | `src/broker/feed.ts:66,155-164`; `src/broker/types.ts:169-171` | By alert symbol | By instrument key, plus `activeContract(underlying)` and a reference-instrument lookup | M |
| Static subscriptions | `src/broker/feed.ts:82`; `src/bootstrap.ts:291-302` | Fixed when the feed is built | Subscribe to the active contract + the next contract (from the roll window) + every contract with an open position + each band reference instrument. Re-subscribe on changes (R3 FeedManager) | M |
| Candle exchange | `src/broker/candles.ts:44,120-127` | By symbol; NSE/BSE | By contract for that date; `exchange: "NFO"` | M |

### 2.2 Product and order construction

| Area | file:line | Current assumption | Change for futures | Effort |
|---|---|---|---|---|
| Product enum | `src/engine/types.ts:5` | `"MIS" \| "CNC"` | Add `"NRML"`. FUT: MIS = intraday, NRML = carry-forward | S |
| Product → SmartAPI | `src/broker/angel.ts:51-53` | MIS → INTRADAY, else DELIVERY | Total mapping: NRML → CARRYFORWARD. Throw on an unknown value | S |
| SmartAPI → product | `src/broker/angel.ts:56-58` | Anything else → MIS | CARRYFORWARD → NRML. Today a carried position reads back as intraday | S |
| Placement resolves by symbol | `src/broker/angel.ts:138,156-158` | `resolver.resolve(spec.symbol)` per order | **Critical.** `OrderSpec.instrument` comes from the position for every follow-up order | M |
| DAY validity | `src/broker/angel.ts:150` | `duration: "DAY"` | Unchanged, but carry-forward must track lapsed protection (§3.5). AMO for next-day stops is UNVERIFIED on NFO | S |
| Broker position / order symbol | `src/broker/angel.ts:237,261` | `symbolname ?? tradingsymbol` | For NFO, `symbolname` is the underlying, which is ambiguous across contracts. Key by exchange + token | M |
| Qty validation | `src/broker/orderSpec.ts:26-27` | Positive integer | `qty % lotSize === 0`, `qty ≤ freezeQty` (adapter, from the snapshot) | S |
| Order-type policy | `src/execution/orderPolicy.ts:38-48,83-142` | Keyed by purpose and side | Add `kind` and a `roll_exit` / `roll_entry` purpose. The index futures band is about 0.5% (`01-regulation.md:201`), which bounds a marketable-LIMIT buffer. MARKET / SL-M on NFO is UNVERIFIED | M |
| Short rule | `src/engine/decide.ts:70-72`; `src/server/dashboard.ts:52,84,269` | Shorts require MIS | EQ only. FUT shorts are allowed under MIS or NRML | S |
| Dashboard product list | `src/server/dashboard.ts:41,68-70` | MIS/CNC, qty in shares | Per kind: EQ {MIS, CNC} with qty; FUT {MIS, NRML} with lots | S |

### 2.3 Quantity, capital, P&L, costs

| Area | file:line | Current assumption | Change for futures | Effort |
|---|---|---|---|---|
| Symbol config qty | `src/engine/types.ts:34`; `src/store/schema.sql:7` | Shares | Add `lots` (FUT); `qty` means units downstream | S |
| Sizing | `src/engine/decide.ts:158` | `symbolConfig.qty` | `lots × snapshot.lotSize`; the lot size is snapshotted onto the position | S |
| Capital gate | `src/engine/decide.ts:131-135` | Notional ≤ capital − deployed | EQ unchanged; FUT §3.4 | M |
| **Day rollover of deployed capital** | `src/store/repositories.ts:938-941`; `src/execution/orderManager.ts:275,345` | A new date's row starts `deployed = 0`; open and close adjust that day's row | **Carried positions vanish from the cap on day 2, and the exit drives deployed negative** (latent today for CNC). Work out deployed and margin from open rows' `capital_charge` | M |
| Deploy / release | `src/execution/orderManager.ts:281,286,324,356,365`; `src/execution/reconciler.ts:158` | entry × qty | A persisted `capital_charge` (notional for EQ, margin for FUT), recomputed for carried FUT each morning | S |
| Daily-loss halt | `src/execution/orderManager.ts:352-368` | Realised, after the fact | Keep it. Add the pre-trade risk gate. For carried positions, decide whether marked-to-market (MTM) losses count (§5) | S |
| P&L | `src/engine/side.ts:48`; `src/backtest/replay.ts:197` | (exit − entry) × qty | Correct with qty in units (multiplier 1). A roll books the old leg's P&L | S |
| Day state | `src/engine/types.ts:84-99`; `src/store/schema.sql:82-95` | Per-day notional | Margin in use and open risk come from open rows; the day keeps only realised P&L and the trade count | M |
| Morning capital | `src/server/capital.ts:7-10` | One figure | Plus the futures margin budget. Carried positions' margin is refreshed at confirmation time | S |
| Costs | `src/backtest/costs.ts:1-120` | Equity intraday only | Futures schedule (rates UNVERIFIED for 2026); `tradeCost(kind, …)`. A roll costs two extra orders | M |
| Exposure in reports | `src/store/repositories.ts:775`; `src/server/reports.ts:278,295` | entry × qty | Add lots, margin, points, days held, rolls | S |

### 2.4 Prices and exits

| Area | file:line | Current assumption | Change for futures | Effort |
|---|---|---|---|---|
| % only exits | `src/engine/side.ts:35-46`; `src/engine/types.ts:35-36,127-128` | `slPct` / `targetPct` | `exitMode: pct \| points`, plus `slPoints` / `targetPoints` | S |
| Persisted exit spec | `src/store/schema.sql:51-52`; `src/execution/orderManager.ts:196-209` | sl_pct / target_pct | Also `exit_mode`, `sl_points`, `target_points`. Carried positions persist the **absolute levels** for re-arming | S |
| Tick rounding | `src/broker/angel.ts:139-144` | Resolver tick by symbol | Snapshot tick | S |
| Band guard basis | `src/engine/decide.ts:121-129` | `signal.price` vs the traded LTP | Compare against the per-symbol reference LTP (`band_ref`, §3.8); fail closed if it is missing | S |
| Paper slippage | `src/broker/paper.ts:269-271` | Tick by symbol | Tick by instrument key | S |
| Hours | `src/engine/decide.ts:98-104`; `src/store/schema.sql:31-32` | One window | Per-kind last-entry and square-off times, an expiry-day cut-off, a roll window | S |

### 2.5 Exits over time

| Area | file:line | Current assumption | Change for futures | Effort |
|---|---|---|---|---|
| Paper EOD | `src/broker/paper.ts:331-354` | Squares only MIS | FUT MIS is covered. NRML is excluded (correct), but see the next row | S |
| **Paper DAY expiry** | `src/broker/paper.ts:126-139`; `src/store/schema.sql:139` | Paper orders stay `open` forever | To mirror live, NRML protective paper orders must **lapse at the close**, and paper must re-arm and roll like live. Otherwise paper hides the overnight gap risk | M |
| Live EOD | (R3 watchdog) | Broker auto-square of MIS | The watchdog covers FUT MIS and **skips NRML**. Angel's F&O intraday cut-off is UNVERIFIED | S (in R3) |
| Order updates at close | `src/execution/orderManager.ts:147`; `src/broker/orderUpdates.ts` (`toWireStatus`) | Only FILLED is acted on | Lapsed DAY orders surface as cancelled or expired (wording UNVERIFIED). The supervisor marks protection `lapsed` from the order book rather than trusting a message | S |
| Expiry / rollover | (absent) | No expiry | Entry contract by the roll rule; RollManager; expiry-day safety net (§3.6) | L |
| Physical settlement, ban list | (absent) | n/a | Stock FUT only, so out of scope. Leave hooks (`instrumentType`, a gate slot) | none now |
| Date helper | `src/execution/orderManager.ts:449-451`; `src/server/webhook.ts:275` | UTC date | R3's IST helper is a hard prerequisite, plus an NSE holiday calendar for "trading days to expiry" | S (R3) |
| Session before open | `src/server/session.ts` (manual `POST /api/session`) | The trader clicks to log in | Re-arming at 09:15 needs a session. **R3's 08:45 auto-mint becomes mandatory for carry-forward** | S (R3) |

### 2.6 Identity of "the symbol"

| Area | file:line | Current assumption | Change for futures | Effort |
|---|---|---|---|---|
| Alert symbol lookup | `src/server/webhook.ts:259` | Alert ticker = config key | Unchanged key (for example `NIFTY1!` or `NIFTY`), with `kind = FUT`, `underlying = NIFTY` | S |
| Idempotency key | `src/server/webhook.ts:229`; `src/backtest/replay.ts:228` | `symbol:action:barTime` | Unchanged | none |
| LTP for the decision | `src/server/webhook.ts:265-271` | `getLtp(signal.symbol)` | Active-contract LTP, reference LTP, and the snapshot | S |
| One position per symbol | `src/engine/decide.ts:107`; `src/store/repositories.ts:573,588` | By config symbol | By underlying. Roll lineage (`rolled_from_id`) counts as one position | S |
| Lockout | `src/engine/decide.ts:83`; `src/store/schema.sql:98-102`; `src/execution/orderManager.ts:381-383` | `(date, symbol)` | Store the underlying. A roll exit never locks out | S |
| Max-open cap | `src/engine/decide.ts:112` | Counts open rows | A roll is net zero (the old leg is excluded while the new one opens) | S |
| Routing lane | `src/broker/routing.ts:59-61,150,211-212` | By symbol | Unchanged per symbol. The roll's new leg inherits the old position's lane, never a fresh lookup | S |
| Reconcile match | `src/execution/reconciler.ts:282-287` | symbol + qty | By instrument key (inside R1's supervisor) | M (R1) |
| Paper order book | `src/store/schema.sql:130-144`; `src/broker/paper.ts:126-139,256-262` | By symbol | Add `exchange` + `token`, and `validity` / `trade_date` | S |
| Positions table | `src/store/schema.sql:43-73`; `src/store/repositories.ts:463-465,556-563` | No contract fields | Snapshot + carry + roll columns (§3.1) | M |
| Migrations | `src/store/db.ts:24-65` | Additive list | Add the rows | S |

### 2.7 Backtest

| Area | file:line | Current assumption | Change for futures | Effort |
|---|---|---|---|---|
| Ingest qty | `src/backtest/ingest.ts:31,241-247` | Shares | For a `NIFTY1!` export, contracts may mean lots or units (UNVERIFIED; check one real export) | M |
| Fill price | `src/backtest/replay.ts:270` | `fill = signal.price` | Fill from the **traded contract's** candle at signal time; compare the band against the reference candles | M |
| Capital | `src/backtest/replay.ts:198,283` | Notional | `capital_charge` (margin estimate per date) | S |
| Candles | `src/backtest/replay.ts:248`; `src/backtest/multiday.ts:100-109` | Per symbol per day | Per contract per day, plus the reference instrument | M |
| **Independent days** | `src/backtest/multiday.ts:116-131` | Fresh replay state per day; days without signals are skipped | Carry-forward needs **one continuous replay**: positions survive the close, re-arm at the open (gap logic), roll on the roll day, and need candles on days without signals | L |
| EOD | `src/backtest/replay.ts:130,381-399` | One `tradingEnd` | Per-symbol holding: MIS squares off; NRML lapses and re-arms | S |
| Runner | `scripts/backtest-run.ts:86,157,228-232,250,321` | `--qty`, MIS, NSE, equity costs | `--kind fut --lots --holding mis\|nrml --exit pct\|points --roll-days --band-ref`; the report states the full config | M |
| Data | `src/broker/candles.ts:29` | Any date | Expired NFO contracts are probably unavailable (UNVERIFIED). Rolls need **both** contracts' history | L (data) |

### 2.8 Dashboard

| Area | file:line | Current assumption | Change for futures | Effort |
|---|---|---|---|---|
| Types | `web/app/server/core-data.ts:67-68,92-96,104-105` | MIS/CNC, qty | Kind, underlying, lots, lotSize, contract, expiry, holding, exit mode, protection state, roll lineage | S |
| Symbol edit | `web/app/components/symbols/symbol-edit-dialog.tsx:57-59,133` | "Quantity (shares)" | FUT: lots (with units, notional, margin, ₹ at stop and overnight gap ₹), holding, exit mode, roll days, band reference | M |
| Symbols table | `web/app/components/symbols/symbols-table.tsx:127-130` | Product, qty | Kind, holding, lots × lot size, current contract and expiry, next roll date | S |
| Positions | `web/app/components/positions/positions-view.tsx:132,144,191,203` | qty, product | Contract, lots, days held, protection state (armed / lapsed / re-arming), points and ₹ P&L, roll history | M |
| Legacy UI | `src/dashboard/app.js:222,322,346,353` | qty columns | Retire it, or make it read-only | S |

---

## 3. Proposed design

### 3.1 Data model

**Instrument key:** `{ exchange: "NSE" | "NFO"; token: string }`, written as `"NFO:12345"`. Every follow-up order, feed entry and paper order uses the key, never a bare symbol.

**`symbols`: new columns.** All are additive, and the defaults keep today's behaviour.

| Column | Default | Meaning |
|---|---|---|
| `kind` | `'EQ'` | `EQ` or `FUT` |
| `underlying` | NULL (= symbol) | e.g. `NIFTY` for the alert symbol `NIFTY1!` |
| `lots` | NULL | FUT only; a positive integer |
| `product` | (existing) | EQ: MIS/CNC. FUT: **MIS = intraday, NRML = carry-forward** (the per-symbol holding choice) |
| `exit_mode` | `'pct'` | `pct` or `points` |
| `sl_points`, `target_points` | NULL | Used when `exit_mode = 'points'` |
| `band_ref` | `'traded'` | `traded`, `chart_contract` or `spot` (§3.8) |
| `roll_days_before_expiry` | NULL | FUT NRML: trading days before expiry when positions roll and new entries move to the next month. Also applies to MIS entry selection |

**`positions`: new columns.**
- **Snapshot:** `kind`, `underlying`, `exchange`, `symboltoken`, `tradingsymbol`, `expiry`, `lot_size`, `lots`, `tick_size`, `capital_charge`.
- **Exits:** `exit_mode`, `sl_points`, `target_points`.
- **Carry:** `protection_state` (`armed` | `lapsed` | `rearming` | `unprotected_alerted`) and `protection_date` (the IST trading day the current stop and target belong to).
- **Roll:** `rolled_from_id` (NULL for an alert entry), `entry_reason` (`alert` | `roll`), `roll_group_id` (shared along a chain of rolls, so Reports can show one logical trade).
- **New exit reasons:** `roll`, `expiry`, `gap_stop`, `gap_target`.

**`paper_orders`:** `exchange`, `symboltoken`, `validity` (`DAY`), `trade_date`.

**`day_lockout`:** stores the underlying. No migration is needed, because for EQ the underlying equals the symbol.

**`settings`:**
- `fut_leverage_cap`;
- `max_risk_per_trade`;
- `risk_budget_mode`;
- `overnight_gap_allowance_pct` (or points);
- `carry_margin_buffer_pct`;
- `fut_last_entry`, `fut_squareoff`;
- `roll_window_start`, `roll_window_end`;
- `expiry_cutoff`;
- `rearm_delay_s`.

**Capital accounting change:** deployed capital (live and paper) = Σ `capital_charge` of open and pending rows in that lane, plus R2's reservations. `day_state` keeps only per-day realised P&L, trade counts, halts and the capital confirmation.

### 3.2 Engine (still pure)

The `decide(signal, market, symbolConfig, settings, openPositions, day)` signature stays the same, because R2's worker calls it. The new data rides inside the existing arguments:

- `MarketContext.instrument?`: `{ key, kind, lotSize, tickSize, expiry, marginPerLot?, refLtp?, tradingDaysToExpiry? }`, built by the webhook or the replay.
- `SymbolConfig`: `kind`, `underlying`, `lots`, `exitMode`, `slPoints`, `targetPoints`, `bandRef`, `rollDaysBeforeExpiry`.
- `OpenPosition`: `underlying`, `kind`, `product`, `lotSize`, `capitalCharge`, `riskAtStop`, `rolledFromId`.
- `OrderIntent`: `instrument`, `lots`, `lotSize`, `capitalCharge`, and `exit: { mode, sl, target }`. `qty` stays in units.

**Changes to the gate sequence:**

| Step | Change |
|---|---|
| 4a short rule | EQ only |
| new `contract_unresolved` | FUT with no snapshot, or a non-positive lot size or tick |
| 5 lockout, 9 one position | Matched by underlying |
| 8 hours | Per-kind last entry; `expiry_cutoff` backstop |
| 12 band | Against `refLtp` per `bandRef` |
| 13 capital | FUT: margin, leverage, risk at stop (§3.4) |
| 14 PLACE | `qty = lots × lotSize`; carry the snapshot and the exit spec |

**New pure functions,** all unit-tested and shared by the live and backtest adapters:
- `protectiveLevels(side, fill, exit)`: % or points. The % path stays byte-identical to today's.
- `rearmPlan(side, openLtp, slPrice, targetPrice)` returns one of `{ kind: "gap_stop" }`, `{ kind: "gap_target" }` or `{ kind: "arm", sl, target }`.
- `decideRoll(position, nextInstrument, market, settings, day)` returns `ROLL` (with the new levels), `CLOSE` (with a reason) or `WAIT`.
- `shiftLevels(oldSl, oldTarget, oldExitFill, newEntryFill)` returns the levels moved by the price gap between the old and new contracts.

**Golden rule:** every existing engine test passes unmodified, and an EQ symbol with no new fields decides byte-identically.

### 3.3 Broker and adapters

- **Resolver:**
  - `resolveFuture(underlying, onDate, rollDays)`: the nearest contract with expiry ≥ the date, or the next one if it is within `rollDays` trading days of expiry.
  - `nextContract(key)` and `byKey(key)`.
  - Expiry dates come from the master, so exchange holiday shifts are included. Counting trading days needs an NSE holiday calendar.
- **`OrderSpec.instrument`:**
  - For an entry: the intent's key.
  - For a stop, target or flatten: the position's key.
  - For a roll exit: the old key. For a roll entry: the next key.
  - The adapter validates lot multiples, the freeze quantity and the tick.
- **Products:** a total mapping (MIS ↔ INTRADAY, CNC ↔ DELIVERY, NRML ↔ CARRYFORWARD).
- **Broker views:** `BrokerPosition` and `BrokerOrder` carry the instrument, and R1's supervisor matches on it.
  - A CARRYFORWARD row appearing at boot is a carried position, not an orphan.
  - The negative-netqty-means-SHORT logic stays (futures shorts are legitimate).
- **Feed:** subscriptions are keyed by `exchangeType:token`. The feed also needs:
  - the active contract;
  - the next contract (from the start of the roll window);
  - the contract of every open position;
  - each band reference instrument.

  R3's FeedManager re-subscribes on any change.
- **Paper broker:**
  - orders keyed by instrument key, ticks from the snapshot, lot validation;
  - NRML protective orders **lapse at the close** (status `lapsed`), so paper exercises re-arming and rolling exactly like live;
  - FUT MIS orders are included in the EOD sweep.
- **Order policy:** requests carry `kind`.
  - New purposes: `roll_exit` (a marketable LIMIT within the index band) and `roll_entry` (the same).
  - The recommended futures shape, pending the canary: a LIMIT entry, an SL-LIMIT stop and the repricing watchdog.
  - The policy stays the only place order types are chosen.

### 3.4 Risk gates for leverage, including carried positions

All three gates live in the engine. The broker's own margin rejection is the final backstop.

1. **Margin budget (`insufficient_margin`).**
   - Rule: `lots × marginPerLot × (1 + buffer) ≤ futuresMarginBudget − Σ capitalCharge(open FUT)`.
   - `buffer` is `carry_margin_buffer_pct` for NRML. Overnight exchange margin revisions can rise, and the broker squares off on a shortfall.
   - `marginPerLot` comes from Angel's margin-calculator or RMS endpoint (UNVERIFIED paths). It is cached and refreshed **off the hot path**: at session start, every few minutes, and at the morning re-arm for carried positions. Stale data fails closed.
   - **Morning check:** recompute each carried position's `capital_charge`. If margin in use exceeds the budget, block new entries and alert. Never auto-close for margin.
2. **Leverage cap (`notional_cap`).**
   - Rule: `Σ notional(open FUT) + new notional ≤ fut_leverage_cap × confirmed capital`.
   - Deterministic and backtestable. This is the trader's main dial.
3. **Risk at stop (`risk_per_trade` and `risk_budget`).**
   - Per-trade risk: `lots × lotSize × stopDistance`.
   - For NRML, the per-trade risk becomes `max(stopDistance, overnightGapAllowance) × units`, because the stop does not exist overnight.
   - Per-trade check: risk ≤ `max_risk_per_trade`.
   - Daily budget (if enabled): `max(0, −realizedToday) + Σ riskAtStop(open) + thisRisk ≤ maxDailyLoss`.

The existing realised-loss halt is unchanged. Whether a carried position's day-over-day MTM loss counts toward the halt is a trader decision (§5).

### 3.5 Carry-forward: overnight protection and re-arming at the open

**A carried position's day (IST):**

| Time | What happens | Owner |
|---|---|---|
| During market hours | Stop and target are armed (DAY orders, `protection_date = today`) | order manager |
| Close (15:30) to about 15:35 | The broker lapses the DAY orders. The supervisor reads the order book and checks the stop did not fill in the closing minutes. It then sets `protection_state = lapsed` and records the lapse. If the book shows the stop or target **filled**, the normal exit path books it | supervisor (R1) |
| Overnight | Unprotected at the exchange. Optionally place AMO stops (UNVERIFIED on NFO), a later improvement | none |
| 08:45 | Session auto-mint (R3, **mandatory for carry-forward**). Feed connects. Margin is refreshed and `capital_charge` recomputed | R3 SessionManager |
| 09:00–09:15 | Check the broker still shows each carried position (CARRYFORWARD netqty on the same contract and side). A mismatch means an alert and no arming. If F&O has a pre-open call auction, do not place stops in it (UNVERIFIED) | supervisor |
| 09:15 + `rearm_delay_s` | The first fresh tick, then `rearmPlan(...)` | re-arm job |

**`rearmPlan` outcomes:**
- **The price gapped through the stop:** flatten now through the policy. Exit reason `gap_stop`, which counts as a stop-loss for the lockout.
- **The price gapped through the target:** exit now with a marketable limit. Exit reason `gap_target`, no lockout.
- **Otherwise:** place the stop first, then the target. This is the same C1 rule as today: if the stop cannot be placed, flatten. Then `protection_state = armed` with today's date.

Placing a stop that is already through the market would be rejected by the exchange, or would trigger immediately, so the gap check must come first.

**Guarantees:**
- The re-arm runs once per position per day, recorded in R1's orders table with new ordertags (the old day's order ids are dead).
- After a restart it catches up as soon as the server is up.
- **A software stop covers the gaps:** from 09:15 until the stop is acknowledged, and whenever an SL-LIMIT has triggered but not filled, the supervisor watches the LTP and flattens if the stop level is crossed.
- If the session is missing at 09:15, alert loudly and keep trying. The position stays unprotected until a session exists, which is why auto-mint is mandatory.

**Multi-day records:**
- Each position is one row across days.
- P&L is booked on the exit date.
- Reports show days held.
- Capital and margin come from open rows (§3.1), so day boundaries no longer leak.

### 3.6 Automatic rollover

**Rule:**
- A position on contract C rolls once C is within `roll_days_before_expiry` trading days of its expiry, inside `[roll_window_start, roll_window_end]`.
- From the same day, new entries resolve to the next contract.
- The window avoids the open and the close (default proposal: 10:00–14:30).

**RollManager:** a supervisor job that runs once per position per day and catches up after a restart. For each eligible position:

1. **Check** with `decideRoll()`:
   - both contracts have fresh LTPs;
   - the gap between the two contracts' prices is within `max_roll_spread_pct` (a sanity check against bad ticks);
   - the margin and leverage gates pass for the next contract (its margin may be higher);
   - the kill-switch and halt policy (§5) allows it.

   The result is `ROLL`, `CLOSE` (exit only, for example when disarmed or when margin is short) or `WAIT` (stale data; retry next tick).
2. **Cancel the old stop and target.** Then confirm through the order book that neither filled. If one filled, the normal exit already happened, so abort the roll.
3. **Leg A, exit the old contract:**
   - The order is the policy's `roll_exit`, tagged role `R`.
   - On fill: close the old row with exit reason `roll` (no lockout), book its P&L, release its charge.
   - If it does not fill within the timeout, the repricing watchdog takes over. After N attempts, re-arm the old protection, alert, and retry on the next tick.
   - A hard deadline applies (the expiry safety net below).
4. **Leg B, enter the next contract:**
   - Same side, same **lots**, NRML, the same lane and strategy, tagged role `N`.
   - New row: `entry_reason = roll`, `rolled_from_id` and `roll_group_id` set.
   - If the lot size differs between months (NSE revisions), the lots stay fixed, so the units change. Log it and show it.
5. **Protect leg B** with `shiftLevels`: the new stop = the old stop + (leg B fill − leg A fill), and the same for the target. This keeps the same points to the stop and target in economic terms.
   - Alternatives for the trader (§5): recompute from leg B's fill using the symbol's %/points, which resets the distances; or keep the absolute levels (not recommended, because the price gap between contracts distorts them).
   - The stop goes first, and if it cannot be placed, flatten (C1).
6. **If leg B fails or does not fill:** the system is **flat**, which is safe but no longer in the trade. Alert. Retry once inside the window only if the trader opts in (§5).

**Why close first:**
- Opening the next contract first keeps exposure continuous, but it briefly doubles both risk and margin, and a failed exit leaves two positions.
- Closing first is never doubled and never unprotected. Its worst case is a missed move while flat.
- A broker calendar-spread order would do both legs at once. SmartAPI support for it is UNVERIFIED, so it is a possible later improvement.

**Expiry-day safety net:** at `expiry_cutoff` on expiry day (for example 15:00), any position still on an expiring contract is flattened with exit reason `expiry`. Index futures would otherwise cash-settle at the final settlement price, which our books do not model. This also catches intraday MIS entries made on expiry day if `roll_days` is 0.

**Rules interplay:**
- A roll is not a new trade for the max-open cap or the one-position rule (lineage).
- It never triggers the lockout.
- It counts two extra orders in costs and the order rate.
- The leg A P&L counts toward the realised P&L for the day.

**Drills to add (to the K-drill list):**
- a restart between leg A and leg B;
- a stop filling during the cancel step;
- the leg B entry being rejected;
- a lot-size change at the roll;
- the next contract missing from the master or the feed;
- a gap through the stop at the open;
- no session at 09:15;
- an overnight margin increase that breaches the budget.

### 3.7 Backtest

- **Ingest:** a `--kind fut` mode. The meaning of the qty column is checked once against a real `NIFTY1!` export.
- **Continuous replay for NRML:**
  - Replace the independent-day loop (`multiday.ts:116-131`) with one replay that carries positions across days.
  - At each close, protection lapses. At each open, `rearmPlan` runs on the first candle, so gaps are simulated.
  - Positions roll on the roll day at the window-start candle, using `decideRoll` and `shiftLevels`.
  - Candles are needed on days without signals.
- **Prices:**
  - Fill from the traded contract's candles at the signal time.
  - Run the band check against the reference instrument's candles.
  - The roll legs use both contracts' candles at the roll time.
- **Data:**
  - Rolls need both contracts' history. Expired NFO contracts are probably not available through SmartAPI (UNVERIFIED).
  - Start recording NFO candles and ticks now (the T0 recorder).
  - For older history, the report must say "approximate", for example spot + basis.
- **Costs:** a futures schedule with dated rates; a roll adds two orders.
- **Report:** lots, units, points, ₹/point, margin, the largest risk at stop, overnight gaps taken, rolls, days held, and the **exact config** (per the "results include config" rule).

### 3.8 Signal chart and the basis in the band guard

**Recommendation: the futures chart, `NIFTY1!`.**
- The trader's KK v9 indicator requires `volume > avg × mult` for its breakout and breakdown (`script.pine:59-60,166,190`). The NIFTY spot index carries no traded volume on TradingView (UNVERIFIED but standard).
- On spot, the BUY and SELL conditions would probably never fire, unless the volume filter is removed. Removing it changes the strategy the trader validated.
- The futures chart also matches what we trade, except for the roll window below.

**Basis handling (per-symbol `band_ref`):**

| `band_ref` | Compare `signal.price` against | Use when |
|---|---|---|
| `chart_contract` (**recommended with `NIFTY1!`**) | The contract `NIFTY1!` currently shows: the nearest expiry until TradingView rolls at expiry | Alerts come from `NIFTY1!` (with the default roll-on-expiry, no back-adjustment) |
| `spot` | The NIFTY index LTP (NSE, exchangeType 1; token from the master's index rows, UNVERIFIED) | Alerts come from the spot chart |
| `traded` | The contract we would trade | Only when our roll day equals TradingView's (`roll_days = 0`) |

Why not just `traded`:
- From our roll day until expiry, we trade next month while `NIFTY1!` still shows the expiring month.
- The price gap between the two contracts (tens to 100+ points, UNVERIFIED) would make the band reject good alerts, or accept bad ones.

Wiring:
- The feed subscribes to the reference instrument.
- The webhook passes `refLtp`.
- The engine fails closed if `refLtp` is missing.
- Stops and targets are always computed from our actual fill on the traded contract.

### 3.9 Dashboard

- **Symbols:**
  - The kind is chosen at creation.
  - For FUT: underlying, lots, holding (Intraday / Carry-forward), exit mode with % or points, roll days, and band reference.
  - Read-only fields: current and next contract, expiry, next roll date, lot size and units, approximate notional, margin per lot, "1 lot: ₹X at stop, ₹Y on an overnight gap of Z".
- **Positions:**
  - contract, lots, days held;
  - a protection-state badge (armed / lapsed overnight / re-arming / unprotected);
  - points and ₹ P&L;
  - roll history (the lineage chain).
- **Reports:** a kind filter; logical trades grouped by `roll_group_id`; costs including rolls.
- **Settings and Setup:**
  - Leverage cap, risk per trade, risk budget, overnight gap allowance, margin buffer, futures times, roll window, expiry cut-off.
  - The morning confirmation includes the futures margin budget.

---

## 4. Phased build plan

House rules apply: TDD, separate test and fix commits, hermetic tests, one implementer plus one consolidated reviewer per batch. Batches that touch `orderManager.ts`, `webhook.ts` or `angel.ts` run in sequence with R1–R3.

### F0 — Facts and recording (no product code; start now, in parallel with T0 and R1)

1. Angel questions, added to the existing 15:
   - F&O segment activation;
   - NFO quantity units;
   - MARKET / SL-M / SL-LIMIT on NFO, and market protection;
   - the margin-calculator and RMS endpoints;
   - the F&O intraday cut-off;
   - freeze quantities;
   - history for expired contracts;
   - GTT and AMO on NFO and CARRYFORWARD;
   - how DAY orders lapse (the status string);
   - F&O pre-open;
   - calendar-spread orders.
2. An NFO **1-lot far-LIMIT** canary (place, modify, cancel; ₹0), which pins the payloads and order-update fields. Running it is Prince's action. If possible, also a CARRYFORWARD far-LIMIT left to lapse at the close, to see how expiry is reported.
3. Extend the T0 recorder to the current and next NIFTY contracts and the NIFTY index.
4. A one-page explainer for the trader, with ₹ per lot at the stop and on an overnight gap.

**Done when:** the answers are recorded in this doc, the canary has run, and the recorder is capturing NFO.

### F1 — Instrument identity seam (no behaviour change; task 0 of R1, or just before it)

1. The `Instrument` and `ScripMasterRow` fields, `InstrumentKey`, `resolveFuture` / `nextContract` / `byKey`, with fixture tests: near/next selection, the roll rule, lot size, tick.
2. Snapshot columns on positions and paper_orders, plus migrations.
3. `OrderSpec.instrument`, taken from the intent or the position. `AngelBroker.placeOrder` uses `byKey`.
4. A total product mapping (including NRML ↔ CARRYFORWARD), and instrument-keyed `BrokerPosition` / `BrokerOrder`.

**Done when:**
- the suite is green with byte-identical EQ payloads;
- a test proves a follow-up order uses the position's contract after the active contract changes.

### F2 — Pure engine (in parallel with R2/R3; `src/engine/*` only)

1. Type additions and new skip reasons.
2. `protectiveLevels` with % or points; `shiftLevels`.
3. Kind-aware gates: the short rule, `contract_unresolved`, the expiry cut-off, `band_ref`, and the lockout and one-position rule by underlying, with roll lineage.
4. The leverage gates (§3.4), including the overnight gap allowance.
5. `rearmPlan` and `decideRoll`.

**Done when:** each new path has tests, and the existing engine tests pass unmodified.

### F3 — Broker, feed, paper, policy (after R3)

1. Feed: `exchangeType:token`, the active / next / held / reference subscriptions, re-subscribing through the FeedManager.
2. AngelBroker NFO: lot and freeze validation, and the payloads pinned by F0.
3. PaperBroker: instrument keys, ticks from the snapshot, lot validation, the FUT MIS EOD sweep, and **DAY lapse for NRML**.
4. A kind-aware order policy with the `roll_exit` and `roll_entry` purposes.

**Done when:** an end-to-end run against the mock SmartAPI passes: alert `NIFTY1!` → NFO entry of lots × lot size → stop and target on the same contract → close, with the P&L correct.

### F4 — Live wiring for intraday futures (after F3 and R2)

1. The webhook / R2 worker builds the snapshot (active contract, LTP, `refLtp`, margin per lot).
2. The margin cache refresher (off the hot path, fails closed when stale).
3. The capital rewrite: deployed = Σ `capital_charge` of open rows, aligned with R2's reservations.
4. The morning futures margin budget; R3's watchdog gains the futures entry and square-off times and the expiry cut-off.

**Done when:**
- a simulated **intraday** futures day completes in `angel-sim` with no human action;
- webhook latency is unchanged.

This is **milestone M1:** intraday futures on paper.

### F5 — Backtest (in parallel once F2 lands; `src/backtest/*` and `scripts/`)

1. Futures ingest; per-contract and reference candles; fills from the traded contract.
2. **A continuous multi-day replay** with lapse, re-arm and gap handling, plus rolls.
3. The futures cost schedule, including roll legs.
4. The report: lots, points, margin, gaps, rolls, days held, exact config.

**Done when:** a 1-month NIFTY report exists, with one MIS run and one NRML run that includes a roll, each stating its data source.

### F6 — Dashboard (in parallel once F1's API shapes are fixed; `web/` only)

1. Symbol create and edit for FUT, with the live ₹ hints.
2. Positions (protection badge, roll history), Reports (grouping by roll group), Settings.
3. Retire the legacy `src/dashboard` UI, or make it read-only.

**Done when:** Playwright covers creating a FUT symbol and viewing a carried and rolled position.

### F7 — Carry-forward: overnight protection (after R1, R3 and F4)

1. Marking protection as lapsed after the close (from the order book), and the 09:00–09:15 broker-position check.
2. The re-arm job (`rearmPlan`, stop first, run once per day, catch-up) and the software-stop backstop.
3. The morning margin refresh and `capital_charge` recompute, with the budget-breach alert.
4. Drills: a gap through the stop at the open, no session at 09:15, a restart during re-arm, an overnight margin increase.

**Done when:** a 3-day simulated carry in `angel-sim`, including an overnight gap, passes the new drills with the invariants holding.

### F8 — Automatic rollover (after F7)

1. The RollManager (window, run-once, catch-up), `decideRoll`, two-leg close-first execution, ordertag roles `R` and `N`.
2. Leg B protection via `shiftLevels`, roll lineage on the positions, and Reports grouping.
3. The expiry-day safety net.
4. The roll drills (§3.6).

**Done when:**
- a simulated month-end roll passes in `angel-sim` (both contracts replayed), along with every roll drill;
- a paper roll has run on a real expiry cycle.

This is **milestone M2:** carry-forward and rollover on paper.

### Sequence relative to Wave 2

```
T0 ─┬─ F0 (facts, canary, NFO recorder) ────────────────────────────────────┐
    └─ F1 → R1 → R2 → R3 → F3 → F4 [M1 intraday paper] → F7 → F8 [M2 carry paper]
              ├─ F2 (engine; parallel with R2/R3)
              ├─ F5 (backtest; after F2, parallel)
              └─ F6 (dashboard; after F1 shapes, parallel)
```

**Going live:**
- **Intraday futures:** the equity gate (R1–R3 merged, K1–K18 passing), then at least N days of paper trading after M1, then a 1-lot live canary with the trader's sign-off.
- **Carry-forward:** additionally needs M2, **at least one real paper rollover cycle**, and the F7/F8 drills passing.

---

## 5. Decisions

### Decided by Prince (29 Nov 2026)

- Index futures only (NIFTY; possibly BANKNIFTY and others). Stock futures are out of scope, with the model kept extensible.
- Holding is chosen per symbol: intraday or carry-forward. Carry-forward includes overnight protection, re-arming at the open, automatic rollover on a configurable day, a contract that stays fixed until rolled, and margin and leverage controls.
- SL and target in % or points, per symbol.
- A fixed number of lots per symbol.

### Still needed from the trader (via Prince)

1. **Signal chart:** `NIFTY1!` with `band_ref = chart_contract` (recommended, because KK v9 needs volume), or spot with `band_ref = spot`.
2. **Per symbol:** holding, lots, % or points, and the SL and target values.
3. **The rollover day** (trading days before expiry) and the **roll window** (proposed 10:00–14:30).
4. **Stop and target after a roll:** shift by the price gap between the two contracts (recommended), recompute from the new fill, or keep the absolute levels.
5. **Rolling while disarmed or halted:** roll anyway, or just close. Recommended: close.
6. **When the new leg of a roll fails:** stay flat and alert (recommended), or retry once inside the window.
7. **A gap through the stop at the open:** flatten at once (recommended). Confirm it counts as a stop for the day-lockout.
8. **The overnight gap allowance** used in the risk budget for carried positions (for example 1.5–2% or N points).
9. **Whether a carried position's day-over-day MTM loss counts toward the daily max-loss halt**, or only losses realised at exit.
10. **The leverage cap, max ₹ risk per trade, the risk-budget switch, and the futures margin budget and carry margin buffer.**
11. **The futures max-open cap:** shared with equity, or separate.
12. **Futures last-entry and square-off times** for intraday symbols, and the expiry-day cut-off.
13. **The order-type buffer for futures** (index band about 0.5%) and the repricing schedule.
14. **The paper periods:** M1, before intraday goes live; M2 (at least one roll cycle) before carry-forward goes live.

### Still needed from Prince

1. F1 as task 0 of R1 (recommended), or just before it.
2. **R3's 08:45 session auto-mint, which is mandatory once any symbol carries forward.**
3. Activating F&O on the trader's Angel account. Confirm the tech-savvy undertaking covers F&O.
4. Running the NFO canary (and the CARRYFORWARD lapse observation), and sending the Angel questions.
5. The margin data source: Angel's API (cached), or a fixed % estimate.
6. The backtest data plan: start NFO recording now; accept approximate history or not.
7. The NSE holiday calendar source.
8. Retiring the legacy `src/dashboard` UI.

---

## 6. Risks

1. **Wrong-contract orders.** Without F1, a roll or a master refresh sends protection to the wrong contract. This is the highest severity, and it is why F1 comes first.
2. **Leverage magnifies every existing naked-position finding.** Roughly 10× the cost of the equity cases. Nothing goes live before R1–R3 and the drills.
3. **Overnight gaps.** Carried positions are unprotected from 15:30 to the re-arm, and a gap can exceed any stop. The risk budget's gap allowance bounds the *planned* loss, not the worst case. This is the main residual risk the trader accepts by choosing carry-forward.
4. **No session at the open.** Without the auto-mint, carried positions stay unprotected after 09:15. Mitigations: auto-mint, a loud alert, and the software stop once a session exists.
5. **Failures during a roll.** The cancel step can race a stop fill, leg A may not fill, and leg B may fail. The close-first design keeps every outcome flat or protected, never doubled. But a failed leg B leaves the trader out of a trade they intended to hold.
6. **A different lot size at the roll.** Fixed lots mean the units, and so the risk, change. Show it, log it, and run the gates on the new contract.
7. **Expiry handling.** The safety net must run even after a restart. Missing it cash-settles the position outside our books.
8. **Margin increases overnight.** Exchange revisions can create a shortfall the broker squares off without telling us. The morning check alerts; the supervisor must recognise a broker square-off as an external exit.
9. **Token collisions across exchanges** in the feed. Cheap to fix, easy to miss.
10. **Market-order rules on F&O** are unverified. Assume the LIMIT / SL-LIMIT policy until the canary shows otherwise.
11. **Partial fills.** Multi-lot orders, including roll legs, can fill partly. `mapOrderUpdate` forwards only terminal statuses, and R1's adopt-first fill handler must cover partial fills.
12. **The backtest says less than it seems.** Expired-contract data gaps, TradingView's roll differing from ours, and approximate history. Every report states its data source.
13. **The indicator on spot.** If the trader chooses the spot chart, the volume filter will probably suppress every signal. Validate on a spot chart before committing.
14. **Costs and taxes** on futures have changed recently (UNVERIFIED for 2026). Keep the rates in one dated block.
15. **Scope creep.** Stock futures (physical settlement, ban lists) and options stay closed until they are separate, explicit decisions. `instrumentType` and `kind` stay closed enums.

---

## Open facts to confirm (owner: Prince, via F0)

- NFO `quantity` semantics (units or lots); NFO tick sizes; scrip-master `expiry`, `lotsize`, `instrumenttype` field names
- The WebSocket exchangeType for NFO (believed to be 2); the NIFTY index token on NSE
- Angel's margin-calculator and RMS endpoints and fields; how CARRYFORWARD margin compares with INTRADAY
- MARKET / SL-M / SL-LIMIT acceptance for algo NFO orders; the market-protection %
- Angel's F&O intraday auto-square time; the NIFTY freeze quantity
- How a lapsed DAY order is reported (order book status and WebSocket message)
- GTT and AMO support for NFO / CARRYFORWARD; whether F&O has a pre-open call auction
- Calendar-spread order support in SmartAPI
- `getCandleData` for expired NFO contracts
- Whether NIFTY spot shows volume on TradingView (expected: none)
- `NIFTY1!` roll timing and back-adjustment settings on the trader's chart
- The current NIFTY lot size and the futures charge schedule (STT, exchange transaction charge, stamp duty, brokerage)
