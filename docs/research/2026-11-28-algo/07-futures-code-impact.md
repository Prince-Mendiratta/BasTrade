# 07 — Futures support: code impact audit and design proposal

**Date:** 28 Nov 2026 · **Audited:** `.worktrees/v2` at `c225683` (`feat/v2`: long + short, the order-type policy seam, the explainer) · **Status:** read-only audit plus a draft design for Prince and the trader. Nothing here is built.

**Question:** what would it take to trade **futures** (NIFTY 50 index futures first, possibly stock futures) with a **fixed number of lots per symbol**, alongside today's NSE cash-equity trading?

**How to read this.** Section 2 lists every equity-only assumption found in the code, with file:line references. Sections 3–4 propose a design and a build order. Section 5 lists the decisions that belong to the trader and to Prince. Facts marked **UNVERIFIED** come from general market knowledge, not from a source checked during this audit. They must be confirmed (Angel support, a live canary, or the scrip master) before any code relies on them.

---

## 1. Executive summary

1. **Futures are not a config change. The code assumes "one alert symbol = one NSE `-EQ` instrument" all the way down.**
   - The resolver keeps only NSE `-EQ` rows and resolves by bare name (`instruments.ts:47,53,63`).
   - The feed subscribes only to exchangeType 1 (`feed.ts:29,194`).
   - The broker re-resolves the instrument from the symbol **at every order** (`angel.ts:138`).
2. **The most dangerous gap is contract identity.**
   - Stop, target and flatten orders are resolved from `spec.symbol` when they are placed, not from the position.
   - Once "NIFTY" means a new contract (after a rollover or a scrip-master refresh), a position's protection would go to the *wrong contract*. That leaves the real position naked and opens a new one.
   - Fix: every position stores a **contract snapshot** (exchange, token, tradingsymbol, expiry, lot size). Every follow-up order uses that snapshot.
3. **Quantity can stay in units** (lots × lotSize) everywhere below the engine. NSE futures P&L is points × units, so `realizedPnl` (`side.ts:48`), paper fills and costs stay correct. The engine works out `qty = lots × lotSize` from a lot-size snapshot passed in as data, which keeps it pure.
4. **The capital gate is wrong for futures in both directions.**
   - It charges notional (qty × LTP) against total capital (`decide.ts:133-135`). One NIFTY lot is roughly ₹15–20 lakh notional (UNVERIFIED: lot size × ~26,000), so it would block every trade on any normal capital figure.
   - Margin alone would let 8–10× leverage through.
   - Proposal: three engine gates, all pure and all testable in a backtest: a margin budget, a **notional / leverage cap**, and a **₹ risk-at-stop** limit per trade and per day. Margin per lot comes from an Angel API or a cached number, refreshed off the hot path.
5. **The daily-loss halt only counts realised losses** (`orderManager.ts:361-363`). On NIFTY, a 1% stop is about 250–260 points. At current lot sizes that is roughly ₹16–20k per lot per stop (UNVERIFIED lot size), before slippage. A risk-at-stop gate ("realised loss + every open position's loss at its stop + this trade's loss at its stop ≤ daily max loss") is the futures-safe version.
6. **Exits need a points option.** Percentages work mathematically, but traders think of NIFTY in points. Add `exitMode: pct | points` per symbol. The stop/target maths lives in one pure helper (`side.ts:35`), so this is a small change.
7. **Spot chart vs futures chart matters.**
   - If the alert comes from the spot NIFTY chart, the price-band guard compares spot to futures LTP (`decide.ts:125-129`), and the backtest fills at the spot price (`replay.ts:270`). Both are wrong by the basis.
   - Recommendation: the trader alerts from the **futures chart** (`NIFTY1!`). Otherwise the band must reference the underlying index LTP.
8. **Recommend v1 futures = index futures, intraday only (MIS → `INTRADAY`).**
   - Intraday removes rollover of *open* positions, overnight gap risk, re-arming day-validity stops each morning, multi-day margin accounting, and physical settlement.
   - Rollover then only means picking which contract a *new entry* goes to.
   - Carry-forward (`CARRYFORWARD`) and stock futures are a separate, larger batch.
9. **"Symbol" should mean the underlying** for lockout, one-position-per-symbol and the max-open cap. The contract is a property of each position. A stop-out on NIFTY futures locks NIFTY for the day, whichever contract it was. (Trader decision: whether a stock-futures stop also locks that stock's cash trading.)
10. **Backtesting futures has a data problem.**
    - SmartAPI candles for **expired** contracts are probably not available (UNVERIFIED), so history is limited to live contracts.
    - Start recording NFO 1-minute candles and ticks now (extend the T0 recorder).
    - For older history, label any spot-plus-basis approximation clearly.
11. **Sequencing.**
    - Land a small **instrument-identity seam (F1) just before, or as task 0 of, R1**, so R1's `orders` intent table and PositionSupervisor are keyed by instrument from day one.
    - Pure engine work (F2), backtest (F5) and dashboard (F6) can run in parallel with R2/R3.
    - The broker, feed and live wiring (F3/F4) come **after R3**, because they depend on R3's FeedManager, daily scrip-master refresh, square-off watchdog and IST date helper.
12. **Effort:**
    - Intraday index futures: about **6 batches, about 22–26 tasks**, roughly twice the size of Wave 1's shorts work.
    - Carry-forward and stock futures: **1–2 more batches**, the largest single piece being overnight protection.
    - No futures symbol goes Live before the same go-live gate as equity (R1–R3 merged, drills passed), followed by a futures paper period and a 1-lot canary.

---

## 2. Assumption inventory

Effort: **S** = under half a day with tests, **M** = 1–2 days, **L** = 3+ days or cross-cutting.

### 2.1 Instrument identity

| Area | file:line | Current assumption | Change for futures | Effort |
|---|---|---|---|---|
| Exchange enum | `src/broker/instruments.ts:9` | `Exchange = "NSE" \| "BSE"` | Add `"NFO"` (and `"BFO"` if BSE derivatives are ever wanted) | S |
| Instrument shape | `src/broker/instruments.ts:11-19` | tradingsymbol, token, tickSize, exchange only | Add `kind` (EQ/FUT), `underlying`, `expiry`, `lotSize`, `instrumentType` (FUTIDX/FUTSTK); freeze qty from config (not in the master, UNVERIFIED) | S |
| Scrip-master row | `src/broker/instruments.ts:30-36` | Reads token, symbol, name, exch_seg, tick_size | Also read `expiry`, `lotsize`, `instrumenttype` (fields present in OpenAPIScripMaster.json NFO rows; confirm names on a real file) | S |
| Resolver filter | `src/broker/instruments.ts:47,52-53` | Default `["NSE"]`; keeps only rows ending `-EQ` | Build a second index for NFO rows with instrumenttype FUTIDX/FUTSTK, keyed by underlying → contracts sorted by expiry | M |
| Resolve by name | `src/broker/instruments.ts:54,63-66` | One map, bare name → one instrument, first match wins | Split into `resolveEquity(symbol)`, `resolveFuture(underlying, date, rollRule)` and `byKey(exchange, token)`. `byKey` is how every follow-up order finds its contract | M |
| Loader | `src/broker/instrumentMaster.ts:28,54` | 12 h cache; `exchanges ?? ["NSE"]` | Pass NFO. New month contracts appear and expired tokens vanish, so the daily refresh (R3) is a hard dependency. Positions must not need the master to find their own contract (snapshot) | S |
| Tick default | `src/broker/tick.ts:10`; `src/bootstrap.ts:165-169` | `DEFAULT_TICK = 0.05`; paper falls back to 0.05 when a symbol is not in the master | Derivatives must take the tick from the contract snapshot and **fail closed** if it is missing. Never default | S |
| Feed exchange | `src/broker/feed.ts:29,194` | `NSE_CM = 1`; a single `tokenList` entry with exchangeType 1 | Group subscriptions by exchangeType (NFO = 2 in SmartAPI WebSocket 2.0; UNVERIFIED constant, confirm). NSE index LTP (for a spot-referenced band) stays on 1 | S |
| Feed token map | `src/broker/feed.ts:64,84,207`; `src/broker/wsTick.ts:72-73` | `tokenToSymbol` keyed by token only; the parsed tick drops `exchange_type` | Tokens are unique only *within* an exchange, so key by `exchangeType:token` and return `exchange_type` from `parseLtpTick`. Without this an NSE token and an NFO token with the same number collide | S |
| LTP cache key | `src/broker/feed.ts:66,155-164`; `src/broker/types.ts:169-171` | LTP cached and read by alert symbol | Cache by instrument key. Keep a separate "underlying → active contract" map for the webhook. During a contract roll both contracts must be subscribed | M |
| Static subscriptions | `src/broker/feed.ts:82`; `src/bootstrap.ts:291-302` | Subscriptions are fixed when the feed is built; `enabledSubscriptions` resolves symbol → token once | Subscribe to the active contract **plus every contract with an open position**, re-subscribing when the active contract changes. This belongs to R3's FeedManager | M |
| Candle exchange | `src/broker/candles.ts:44,120-127` | Resolves by symbol; comment says equity uses NSE/BSE | Resolve the contract that was active **on that date** (roll rule), then call with `exchange: "NFO"` | M |

### 2.2 Product and order construction

| Area | file:line | Current assumption | Change for futures | Effort |
|---|---|---|---|---|
| Product enum | `src/engine/types.ts:5` | `"MIS" \| "CNC"` | Add `"NRML"` (carry-forward). Futures use MIS or NRML; CNC is equity only | S |
| Product → SmartAPI | `src/broker/angel.ts:51-53` | MIS → INTRADAY, anything else → DELIVERY | MIS → INTRADAY, CNC → DELIVERY, NRML → CARRYFORWARD. An unknown product must throw, not fall through to DELIVERY | S |
| SmartAPI → product | `src/broker/angel.ts:56-58` | DELIVERY/CNC → CNC, **anything else → MIS** | CARRYFORWARD → NRML. Today a carry-forward futures position would be read back as MIS, and the supervisor would treat it as intraday | S |
| Placement resolves by symbol | `src/broker/angel.ts:138,156-158` | `resolver.resolve(spec.symbol)` on every order | **Critical.** `OrderSpec` must carry the instrument key. Stop, target and flatten use the position's snapshot, never the current active contract | M |
| Broker position / order symbol | `src/broker/angel.ts:237,261` | `symbolname ?? tradingsymbol` | For NFO, `symbolname` is the underlying. It is ambiguous across contracts and versus the cash stock. Key broker positions and orders by `exchange + token` (or tradingsymbol) | M |
| Qty validation | `src/broker/orderSpec.ts:26-27` | Positive integer | Adapter-level check: `qty % lotSize === 0` and `qty ≤ freezeQty`, both from the snapshot. The exchange rejects odd lots, and an order above the freeze limit is rejected unless sliced (UNVERIFIED freeze values) | S |
| Order-type policy | `src/execution/orderPolicy.ts:38-48,83-142` | Keyed by purpose and side only | Add `kind` (and tick and band hints) to the request, so a futures policy can differ. MARKET and SL-M status on NFO via SmartAPI is UNVERIFIED. The research gives exchange bands of about 0.5% (index futures) and about 1% (stock futures) (`01-regulation.md:201`), which bounds a marketable-LIMIT buffer. Still policy-only: the manager does not change | M |
| Short rule | `src/engine/decide.ts:70-72`; `src/server/dashboard.ts:52,84,269` | Shorts require MIS (cash shorts cannot be carried) | For FUT, shorting is ordinary. MIS or NRML both work if carry-forward is chosen, so the rule applies to EQ only. The dashboard validator must match | S |
| Dashboard product list | `src/server/dashboard.ts:41,68-70` | `PRODUCTS = ["MIS","CNC"]`; qty is a positive integer number of shares | Validate per kind: EQ {MIS, CNC} with qty; FUT {MIS, NRML} with lots | S |

### 2.3 Quantity, capital, P&L, costs

| Area | file:line | Current assumption | Change for futures | Effort |
|---|---|---|---|---|
| Symbol config qty | `src/engine/types.ts:34`; `src/store/schema.sql:7` | `qty` = fixed shares | Add `lots` for FUT. Keep `qty` meaning *units* everywhere downstream | S |
| Sizing | `src/engine/decide.ts:158` | `qty: symbolConfig.qty` | FUT: `qty = lots × snapshot.lotSize`. Lot sizes are revised by NSE periodically, so never hard-code them. Snapshot the lot size onto the position | S |
| Capital gate | `src/engine/decide.ts:131-135` | qty × LTP ≤ totalCapital − deployed | Kind-aware: EQ unchanged. FUT uses margin budget + notional cap + risk-at-stop (§3.4) | M |
| Deploy on fill | `src/execution/orderManager.ts:281,286` | deployed += qty × fill (notional) | Add the **persisted `capital_charge`** computed at entry (notional for EQ, margin for FUT) | S |
| Release on exit | `src/execution/orderManager.ts:324,356,365`; `src/execution/reconciler.ts:158` | Release entry × qty | Release the same persisted `capital_charge`. Otherwise margin drift between entry and exit leaks capital | S |
| Daily-loss halt | `src/execution/orderManager.ts:352-368` | Realised P&L ≤ −maxDailyLoss halts *after* the fact | Keep it, and add the pre-trade risk-at-stop gate. A single futures stop can be most of the daily limit | S |
| P&L | `src/engine/side.ts:48`; `src/backtest/replay.ts:197` | (exit − entry) × qty | Correct for NSE futures when qty = units (multiplier 1 per unit). Document it, and add a `multiplier` parameter defaulting to 1 only if a non-unit contract is ever traded | S |
| Day state | `src/engine/types.ts:84-99`; `src/store/schema.sql:82-95` | `deployedCapital` is notional, per date | Add margin-in-use and open risk-at-stop (derived from open positions, not stored). Carry-forward positions span dates. CNC already has this latent issue | M |
| Morning capital | `src/server/capital.ts:7-10` | One total-capital figure, used as the notional deployment cap | Also confirm a futures margin budget (or a fraction of capital), each morning, as with equity (trader decision) | S |
| Costs | `src/backtest/costs.ts:1-120` | Angel equity-intraday schedule only | Add a futures schedule: brokerage (flat per order at Angel, UNVERIFIED), STT on the sell leg, NSE futures transaction charge, stamp duty on the buy leg, SEBI fee, GST. All rates UNVERIFIED for 2026: take them from Angel's charges page. `tradeCost` gains `kind` | M |
| Exposure in reports | `src/store/repositories.ts:775`; `src/server/reports.ts:278,295` | `exposureRupees = entry × qty` | Keep notional, but label it. Add lots, margin and points columns for FUT | S |

### 2.4 Prices and exits

| Area | file:line | Current assumption | Change for futures | Effort |
|---|---|---|---|---|
| % only exits | `src/engine/side.ts:35-46`; `src/engine/types.ts:35-36,127-128` | `slPct` / `targetPct` | Add `exitMode: "pct" \| "points"` with `slPoints` / `targetPoints`. 1% of NIFTY is about 250–260 points | S |
| Persisted exit spec | `src/store/schema.sql:51-52`; `src/execution/orderManager.ts:196-209` | `sl_pct` / `target_pct` on the pending row, used to derive levels after restart | Also persist `exit_mode`, `sl_points` and `target_points` so a restart derives the same levels | S |
| Tick rounding | `src/broker/angel.ts:139-144` | The resolver's tick for the symbol | The snapshot's tick for the contract. Directed rounding is already side-aware (Batch B) | S |
| Band guard basis | `src/engine/decide.ts:121-129` | `signal.price` vs LTP of the traded instrument | If the alert comes from the spot chart, compare `signal.price` with the **underlying index LTP** (`bandRef: "underlying"`). A futures chart needs no change. Defaults (`band_lower_pct = 0`) would reject any futures-at-discount tick against a spot price | S |
| Paper slippage | `src/broker/paper.ts:269-271` | `tickSizeFor(symbol)` × ticks | Tick by instrument key | S |
| Hours | `src/engine/decide.ts:98-104`; `src/store/schema.sql:31-32` | One window for everything | NFO trades 09:15–15:30 (no closing auction). Angel's intraday F&O auto-square time is UNVERIFIED. Add a per-kind last-entry time and square-off time, plus an expiry-day cut-off | S |

### 2.5 Exits over time: square-off, carry, expiry

| Area | file:line | Current assumption | Change for futures | Effort |
|---|---|---|---|---|
| Paper EOD | `src/broker/paper.ts:331-354` | Squares only `product === "MIS"` at `trading_end` | Intraday futures (MIS) are included automatically. NRML is excluded like CNC, so a carry-forward policy is needed | S |
| Live EOD | (none: Angel's MIS auto-square at 15:10; R3 adds our watchdog) | Relies on the broker | R3's watchdog must cover FUT MIS with its own time. There is no closing auction on NFO, but Angel's cut-off still applies (UNVERIFIED) | S (inside R3) |
| Day-validity stops | `src/broker/angel.ts:150` (`duration: "DAY"`) | Stops expire at close; MIS never needs them overnight | NRML positions are **naked overnight** and need a 09:15 re-arm. GTT is documented for NSE/BSE DELIVERY/MARGIN only (`01-regulation.md:243`), so probably not NFO (UNVERIFIED) | L (carry only) |
| Expiry / rollover | (absent) | No expiry concept | Pick the contract at entry with a roll rule. Intraday: nothing to roll. Carry: square off by the roll cut-off, plus a hard guard against holding into expiry | M / L |
| Physical settlement | (absent) | n/a | Stock futures held at expiry are physically settled, and margins rise in expiry week (UNVERIFIED schedule). Force-close at E−N. Does not apply to index futures (cash settled) | M (stock FUT only) |
| F&O ban list | (absent) | n/a | A stock in the F&O ban period accepts no fresh positions. Add a gate fed by NSE's daily ban list (stock futures only) | S |
| Date helper | `src/execution/orderManager.ts:449-451`; `src/server/webhook.ts:275` | `toISOString().slice(0,10)`, a **UTC** date | Already on R3's list (IST date helper). Multi-day carry and roll-day arithmetic make it a hard prerequisite, along with an NSE holiday calendar for "trading days to expiry" | S (R3) |

### 2.6 Identity of "the symbol" in rules and records

| Area | file:line | Current assumption | Change for futures | Effort |
|---|---|---|---|---|
| Alert symbol lookup | `src/server/webhook.ts:259` | `symbolsRepo.get(signal.symbol)`; the alert ticker is the config key | Keep the alert ticker as the config key (for example `NIFTY1!` from the futures chart, `NIFTY` from spot) with `kind = FUT, underlying = NIFTY` | S |
| Idempotency key | `src/server/webhook.ts:229`; `src/backtest/replay.ts:228` | `symbol:action:barTime` | Unchanged. The alert ticker is still the right dedup identity | none |
| LTP for the decision | `src/server/webhook.ts:265-271` | `broker.getLtp(signal.symbol)` | LTP of the active contract (and the underlying, when the band uses spot), plus the instrument snapshot for `decide()` | S |
| One position per symbol | `src/engine/decide.ts:107`; `src/store/repositories.ts:573,588` | Matched by config symbol | Match by **underlying**, so `NIFTY` and `NIFTY1!`, or two contracts, cannot double up | S |
| Lockout | `src/engine/decide.ts:83`; `src/store/schema.sql:98-102`; `src/execution/orderManager.ts:381-383` | `(date, symbol)` | Store and read the **underlying**. For EQ the underlying equals the symbol, so existing rows need no migration | S |
| Max-open cap | `src/engine/decide.ts:112` | Counts all open rows | Unchanged count, but the trader may want a separate futures cap (decision) | S |
| Routing lane | `src/broker/routing.ts:59-61,150,211-212` | Paper or live mode and the mode guard by symbol | Unchanged (per config symbol). `getLtp` moves to instrument key | S |
| Reconcile match | `src/execution/reconciler.ts:282-287` | Matches a broker order by `symbol` + `qty` | Match by instrument key. R1's supervisor replaces this, so build it keyed correctly | M (inside R1) |
| Paper order book | `src/store/schema.sql:130-144`; `src/broker/paper.ts:126-139,256-262` | Keyed by symbol; product comment says MIS/CNC | Add `exchange` + `token`; fill by instrument key | S |
| Positions table | `src/store/schema.sql:43-73`; `src/store/repositories.ts:463-465,556-563` | No contract, lots or lot-size fields | Add the snapshot columns (§3.1) | M |
| Migrations | `src/store/db.ts:24-65` | Additive column list | Add a row per new column, as before | S |

### 2.7 Backtest

| Area | file:line | Current assumption | Change for futures | Effort |
|---|---|---|---|---|
| Ingest qty | `src/backtest/ingest.ts:31,241-247` | `Quantity / Qty / Contracts / Size (qty)` = shares | For a TradingView futures export, "contracts" may mean lots or units depending on the symbol's point value (UNVERIFIED: check one real `NIFTY1!` export). The strategy-baseline P&L uses TradingView's point value | M |
| One symbol per file | `src/backtest/ingest.ts:60-61` | The export has no symbol column | Unchanged, but the symbol is now an underlying with a contract per date | S |
| Fill price | `src/backtest/replay.ts:270` | `fill = bs.price` (the signal price) | With a spot-chart alert, fill from the **traded contract's** candle at signal time. With a futures-chart alert (`NIFTY1!`, a continuous series), TradingView's roll can differ from ours | M |
| Capital in replay | `src/backtest/replay.ts:198,283` | Notional | Same `capital_charge` logic as live: margin from a per-date estimate | S |
| Candles per symbol | `src/backtest/replay.ts:248`; `src/backtest/multiday.ts:100-109` | One candle series per symbol per day | One per **contract** per day, chosen by the roll rule | M |
| EOD in replay | `src/backtest/replay.ts:130,381-399` | One `tradingEnd` | Per-kind square-off time | S |
| Runner | `scripts/backtest-run.ts:157,228-232,250,321,86` | `--qty` shares, `product: "MIS"`, NSE resolver, `fetchDayCandles(symbol)`, equity costs | `--kind fut --lots N`, NFO resolver, contract-per-date candles, futures costs, and a report stating lots, lot size, points/% and margin (the "trader results include config" rule) | M |
| Data availability | `src/broker/candles.ts:29` | Any date works for equity | SmartAPI history for **expired** NFO contracts is probably unavailable (UNVERIFIED). Backtests then cover only live contracts (about 1–3 months) unless we record our own data | L (data, not code) |

### 2.8 Dashboard

| Area | file:line | Current assumption | Change for futures | Effort |
|---|---|---|---|---|
| Types | `web/app/server/core-data.ts:67-68,92-96,104-105` | `product: "MIS" \| "CNC"`, `qty` | Add kind, underlying, lots, lotSize, contract, expiry, exit mode, points | S |
| Symbol edit | `web/app/components/symbols/symbol-edit-dialog.tsx:57-59,133` | "Quantity (shares)", integer | FUT: "Lots", with the lot size, units and approximate notional, margin and ₹ at stop shown live. Points or % exits | M |
| Symbols table | `web/app/components/symbols/symbols-table.tsx:127-130` | Product badge, qty | Kind badge, lots × lot size, current contract and expiry | S |
| Positions | `web/app/components/positions/positions-view.tsx:132,144,191,203` | qty, product | Contract, lots, points P&L and ₹ P&L, margin | S |
| Legacy UI | `src/dashboard/app.js:222,322,346,353` | qty columns | Either retire it or add read-only kind/lots columns. Do not maintain two editors | S |

---

## 3. Proposed design

### 3.1 Data model

**Instrument key.** `InstrumentKey = { exchange: "NSE" | "NFO"; token: string }`, stringified as `"NFO:12345"`. Every follow-up order, every feed entry and every paper order uses this key, never a bare symbol.

**Contract snapshot** (taken at entry and stored on the position):
- `kind` (`EQ` | `FUT`)
- `underlying`
- `exchange`, `symboltoken`, `tradingsymbol`
- `expiry` (for FUT)
- `lot_size`, `lots`
- `tick_size`
- `capital_charge` (₹ reserved at entry: notional for EQ, margin for FUT)

**`symbols` (new columns, all additive with defaults that keep today's behaviour):**

| Column | Default | Meaning |
|---|---|---|
| `kind` | `'EQ'` | `EQ` or `FUT` |
| `underlying` | NULL (= symbol) | e.g. `NIFTY` for alert symbol `NIFTY1!` |
| `lots` | NULL | FUT only, positive integer; `qty` stays for EQ |
| `exit_mode` | `'pct'` | `pct` or `points` |
| `sl_points`, `target_points` | NULL | Used when `exit_mode = 'points'` |
| `band_ref` | `'traded'` | `traded` (compare to the traded instrument) or `underlying` (spot index LTP) |
| `roll_days` | NULL | FUT: trading days before expiry at which new entries move to the next month |
| `product` | (existing) | EQ: MIS/CNC. FUT: MIS/NRML |

**`positions`:** the snapshot columns above, plus `exit_mode`, `sl_points` and `target_points` (restart-safe, like `sl_pct` today).

**`paper_orders`:** `exchange`, `symboltoken`.

**`day_lockout`:** the column stays `symbol`, but it stores the **underlying**. For EQ that is the same value, so no data migration is needed.

**`settings`:**
- `fut_leverage_cap` (max total futures notional as a multiple of confirmed capital)
- `max_risk_per_trade` (₹ at stop)
- `risk_budget_mode` (off / on: "open risk at stops counts against the daily max loss")
- `fut_last_entry`, `fut_squareoff` (HH:MM)

**`day_state`:** `fut_margin_budget_confirmed` (₹), if the trader wants a separate morning figure.

### 3.2 Engine (still pure)

Keep the `decide(signal, market, symbolConfig, settings, openPositions, day)` signature. R2's worker calls it, so the signature must not churn. Pass the new data inside the existing arguments:

- `MarketContext.instrument?` is the snapshot for the contract the resolver picked: `{ key, kind, lotSize, tickSize, expiry, marginPerLot?, underlyingLtp?, inBanList? }`. The webhook (or the replay) builds it. The engine never resolves anything.
- `SymbolConfig` gains `kind`, `underlying`, `lots`, `exitMode`, `slPoints`, `targetPoints`, `bandRef`.
- `OpenPosition` gains `underlying`, `kind`, `lotSize`, `capitalCharge`, and `riskAtStop` (₹, derived from entry, stop and qty).
- `OrderIntent` gains `instrument` (key), `lots`, `lotSize`, `capitalCharge`, and an `exit: { mode, sl, target }` spec. `qty` stays in units.

**Gate changes, in the existing order:**

| Step | Change |
|---|---|
| 4 symbol gate | unchanged |
| 4a `short_requires_mis` | EQ only. FUT shorts are allowed under MIS (and NRML if carry is chosen) |
| new 4c `contract_unresolved` | FUT with no snapshot, or a non-positive lot size or tick: fail closed |
| new 4d `fno_ban` | stock FUT whose snapshot says it is in the ban list |
| 5 lockout | match `underlying` |
| 8 hours | per-kind last entry; for FUT also `expiry_cutoff` when the snapshot's expiry is today and past the cut-off (a backstop: the resolver should already have rolled) |
| 9 one position | match `underlying` |
| 12 band | when `bandRef = underlying`, compare against `instrument.underlyingLtp` (fail closed if missing) |
| 13 capital | EQ: unchanged. FUT: three sub-gates, §3.4 |
| 14 PLACE | `qty = lots × lotSize`; carry the snapshot and the exit spec |

`side.ts`: `protectiveLevels(side, fill, exit)` takes `exit = { mode: "pct" | "points", sl, target }`. Points mode: a LONG stop is `fill − sl`, a SHORT stop is `fill + sl`, and the reverse for targets. The pct path stays byte-identical. `realizedPnl` is unchanged.

**Golden rule for the batch:** every existing engine test passes unmodified. An EQ symbol with no new fields set produces a byte-identical decision.

### 3.3 Broker and adapters

- **Resolver:**
  - Keep `resolve(symbol)` for EQ, for back-compat.
  - Add `resolveFuture(underlying, onDate, rollDays)`: take the FUT contracts of the underlying with expiry ≥ the date, sorted by expiry. Take the first; if it is within `rollDays` trading days of expiry, take the next.
  - Add `byKey(key)` for follow-up orders.
  - The expiry dates come from the master (so holiday shifts are already in them). "Trading days" needs an NSE holiday calendar.
- **`OrderSpec.instrument`:**
  - Entry: the intent's key.
  - Stop, target and flatten: the **position's** key.
  - `AngelBroker.placeOrder` uses `byKey`. It falls back to `resolve(symbol)` only for legacy EQ specs with no key.
  - Adapter checks: lot multiple, freeze qty and tick from the snapshot.
- **Products:** a total mapping MIS ↔ INTRADAY, CNC ↔ DELIVERY, NRML ↔ CARRYFORWARD. An unknown value throws.
- **Broker views:** `BrokerPosition` and `BrokerOrder` gain `instrument` (exchange + token or tradingsymbol). The supervisor (R1) and the reconciler match on it.
- **Feed:**
  - Subscriptions carry `exchangeType`.
  - The subscribe frame groups `tokenList` by exchange.
  - The cache is keyed by `exchangeType:token`.
  - An `activeContract(underlying)` map answers the webhook.
  - Optionally subscribe to the underlying index (spot band), on NSE with exchangeType 1 (the index token is UNVERIFIED; take it from the master's index rows).
  - Re-subscribing when the active contract rolls is the FeedManager's job (R3).
- **Paper:**
  - Orders are keyed by instrument.
  - The tick comes from the snapshot.
  - Paper rejects a qty that is not a lot multiple, as the exchange would.
  - The EOD sweep already covers MIS. NRML is excluded like CNC.
- **Order policy:** add `kind` to the request. Two policies can coexist: `CURRENT_ORDER_POLICY` becomes a function of `kind` (still one module). For futures, the recommended shape (pending the canary) is the same as the equity recommendation: a marketable LIMIT entry with a buffer inside the exchange band (index about 0.5%, stock about 1%), an SL-LIMIT stop, and the repricing watchdog.

### 3.4 Risk gates for leverage

Recommendation: **all three of the following, in the engine**, so backtest and live agree. Broker-side margin rejection stays as the final backstop.

1. **Margin budget** (`insufficient_margin`):
   - Rule: `lots × marginPerLot × (1 + buffer) ≤ futuresMarginBudget − Σ capitalCharge(open FUT)`.
   - `marginPerLot` comes from Angel's margin-calculator API, or from the RMS limits endpoint (both UNVERIFIED: endpoint and fields to be pinned by the canary). It is **fetched off the hot path** at session start and every few minutes, cached, and handed in as data.
   - If the cached value is older than N minutes, fail closed. In the backtest, use a fixed % of notional per date.
2. **Leverage / notional cap** (`notional_cap`):
   - Rule: `Σ notional(open FUT) + lots × lotSize × LTP ≤ futLeverageCap × confirmedCapital`.
   - Needs no API and is deterministic. This is the trader's main dial.
3. **Risk at stop** (`risk_per_trade` and `risk_budget`):
   - Per trade: `lots × lotSize × stopDistance ≤ maxRiskPerTrade`.
   - Per day, if enabled: `max(0, −realizedPnl) + Σ riskAtStop(open) + thisTradeRisk ≤ maxDailyLoss`.
   - This turns the after-the-fact halt into a pre-trade bound. Gaps and SL-LIMIT non-fills can still exceed it, and the risk section says so.

The existing daily-loss halt stays exactly as it is (realised, per lane). Paper uses its own budget, as it does today.

### 3.5 Contract resolution and rollover

- **Selection:** at decision time the webhook calls `resolveFuture(underlying, todayIST, rollDays)`. That gives the snapshot for `decide()`. The position stores the snapshot, and its contract **never changes after entry**.
- **Intraday (recommended for v1):**
  - Positions close the same day, so rollover only changes which contract *new* entries use.
  - On roll day the feed subscribes to the next month. The previous contract stays subscribed while any position on it is open.
- **Carry-forward (only if the trader wants it):**
  - Day-validity stops are re-armed at 09:15. This shares machinery with CNC overnight protection (R3 item 5). If GTT is unavailable for NFO, the position is unprotected overnight and at the open gap.
  - **No automatic roll of an open position in v1.** A position still open at the roll cut-off is closed by the system at the cut-off (a system exit, like EOD).
  - Auto-roll (close the old contract, open the next) is a new behaviour: the system would *open* a position without an alert. That is a trader decision, and not recommended for v1.
  - Stock futures: a hard force-close at E−N trading days, against physical settlement.
  - Daily MTM: the broker settles futures MTM daily. Our books keep P&L as realised on close. The daily-loss halt for carried positions should consider the day's MTM change (trader decision).

### 3.6 Backtest

- **Ingest:** a `--kind fut` mode. The qty column is interpreted as lots or units per a flag, verified once against a real `NIFTY1!` export. The baseline P&L uses TradingView's own values.
- **Candles:** per (contract, date), chosen by the same `resolveFuture` rule, from `getCandleData` with `exchange: "NFO"`. If expired contracts are unavailable:
  - (a) Start recording NFO 1-minute candles and ticks now, as an extension of T0's recorder. This is the long-term answer.
  - (b) For older history, replay on spot-index candles with a stated basis assumption, and label the report as "approximate (spot + basis)".
- **Fill:** from the traded contract's candle at the signal time, not from `signal.price`, when the signal comes from the spot chart. Keep `fill = signal.price` when the signal comes from the futures chart. Report how far TradingView's continuous-contract roll differs from ours.
- **Costs:** `tradeCost(kind, side, entry, exit, qty)`, with a futures schedule whose rates are taken from Angel's page at build time and dated in the code comment.
- **Report:** lots, lot size, units, points per trade, ₹/point, margin used, the largest risk at stop, and the exact config (memory rule).

### 3.7 Dashboard

- **Symbols:**
  - Choose the kind when creating a symbol.
  - For FUT: underlying, lots, product (Intraday / Carry-forward), exit mode (% or points), roll days, and band reference.
  - Read-only: current contract, expiry, lot size, units, approximate notional, cached margin per lot, and ₹ lost at stop. Show "1 lot at 1% stop ≈ ₹X" next to the lots field.
- **Positions:** contract (e.g. `NIFTY DEC FUT`), lots × lot size, points and ₹ P&L, capital charge.
- **Reports:** a kind filter; lots and margin columns.
- **Settings and Setup:**
  - Leverage cap, max risk per trade, the risk-budget toggle, futures last-entry and square-off times.
  - The morning confirmation includes the futures margin budget, if the trader chooses one.

---

## 4. Phased build plan

House rules apply: TDD, test then fix commits, hermetic tests, one implementer plus one consolidated reviewer per batch. Batches that touch `orderManager.ts`, `webhook.ts` or `angel.ts` run in sequence with R1–R3.

### F0 — Facts and decisions (no product code; start now, parallel with T0/R1)

1. The trader's decisions in §5, collected with a one-page explainer that shows ₹-per-lot examples.
2. Angel facts, asked through the existing 15-question channel plus new questions:
   - Is the F&O segment active on the account?
   - Is NFO `quantity` in units?
   - MARKET and SL-M behaviour on NFO.
   - The margin API endpoint and fields.
   - The intraday F&O auto-square time.
   - Freeze quantities.
   - Is historical data available for expired contracts?
   - GTT on NFO.
3. Extend the T0 live canary with an **NFO far-LIMIT, 1 lot** place, modify and cancel (₹0). It pins the NFO payload and order-update fields. Running it is Prince's action.
4. Extend the T0 recorder to record ticks for the active NIFTY futures contract every market day.

**Done when:** answers are written into this doc's open-facts list, the canary has run once, and the recorder is capturing NFO.

### F1 — Instrument identity seam (no behaviour change; land just before, or as task 0 of, R1)

1. `Instrument` / `ScripMasterRow` fields, the `InstrumentKey` type, and resolver `resolveFuture` and `byKey`, with fixture tests for near/next selection, the roll rule, lot size and tick.
2. Positions and paper_orders snapshot columns plus migrations. `insertPending` writes the snapshot (EQ: today's values).
3. `OrderSpec.instrument`, set by the order manager from the intent (entry) or the position (follow-ups). `AngelBroker.placeOrder` uses `byKey`.
4. Total product mapping (MIS/CNC/NRML ↔ INTRADAY/DELIVERY/CARRYFORWARD) and instrument-keyed `BrokerPosition` / `BrokerOrder`.

**Done when:**
- the full suite is green with **byte-identical EQ payloads** (snapshot test);
- a new test proves a follow-up order uses the position's key even after the resolver's active contract changes.

**Why now:** R1's `orders` intent table and supervisor are then keyed by instrument from the start, instead of being retrofitted.

### F2 — Pure engine for futures (parallel with R2/R3; `src/engine/*` only)

1. Type additions (`SymbolConfig`, `MarketContext.instrument`, `OpenPosition`, `OrderIntent`, new `SkipReason`s).
2. Points exits in `side.ts`.
3. Kind-aware gates: short rule, `contract_unresolved`, `fno_ban`, expiry cut-off, band reference, underlying-keyed lockout and one-position.
4. The three leverage gates (§3.4), with sizing `lots × lotSize`.

**Done when:** each new gate has gauntlet tests, and the existing engine tests pass unmodified.

**Coordination:** R2 changes how the webhook *calls* `decide()`, but not its signature, so the two batches only share `types.ts`, and only additively.

### F3 — Broker, feed, paper and policy (after R3)

1. Feed: exchangeType grouping, `exchangeType:token` cache, active-contract map, underlying-index subscription, and re-subscribing on roll through the R3 FeedManager.
2. AngelBroker NFO: lot and freeze validation, and the payloads pinned by the F0 canary.
3. PaperBroker: instrument-keyed orders, snapshot tick, lot validation, intraday-futures EOD.
4. Order policy keyed by `kind`, with the futures LIMIT/SL-L buffers set by the trader's decision.

**Done when:** an e2e run against the mock SmartAPI with an NFO fixture passes: alert `NIFTY1!` → NFO entry of lots × lotSize → stop and target on the **same** contract → close → P&L correct. `angel-sim` (T1) speaks NFO.

### F4 — Live wiring and risk data (after F3; touches `webhook.ts`, so sequence it after R2)

1. The webhook / R2 worker builds the snapshot (active contract, LTP, underlying LTP, cached margin per lot, ban flag).
2. The margin-per-lot cache refresher (off the hot path, fails closed when stale), plus the daily NSE ban-list fetch for stock futures.
3. The morning capital confirm gains a futures margin budget. R3's square-off watchdog gains futures last-entry and square-off times, plus the expiry-day cut-off.

**Done when:**
- a fully simulated futures day in `angel-sim` completes with no human action;
- the webhook latency budget is unchanged (no REST call on the hot path).

### F5 — Backtest (parallel with R1–R3 once F2 lands; `src/backtest/*` and `scripts/` only)

1. Ingest of TradingView futures exports (lots vs units flag, verified on a real file).
2. Contract-per-date candles with the roll rule; fill from the traded contract when the alert comes from spot.
3. Futures cost schedule (dated rates) and `tradeCost(kind, …)`.
4. Report: lots, points, margin, risk at stop, exact config.

**Done when:** a 1-month NIFTY futures backtest report exists that states its config and its data source (live contracts, recorded data, or spot + basis).

### F6 — Dashboard (parallel with R2/R3 once F1's API shapes are fixed; `web/` only)

1. Symbol create and edit for FUT, with live ₹-at-stop and margin hints.
2. Positions and Reports columns; Settings for the leverage and risk dials.
3. Retire the legacy `src/dashboard` editor, or make it read-only.

**Done when:** the Playwright flows cover creating a FUT symbol and seeing a FUT position.

### F7 — Carry-forward and stock futures (only if the trader chooses them; after R3 and F4)

1. NRML lifecycle: overnight re-arm at 09:15 (shared with CNC overnight protection), multi-day capital charge, and roll cut-off square-off.
2. Stock futures: physical-settlement force-close at E−N and the ban-list gate wired in.
3. Daily-MTM handling in the halt (per the trader's decision) and a K-drill for "naked overnight futures".

**Done when:** a multi-day simulated run with a roll cut-off and an overnight gap passes the new drills.

### Sequence relative to Wave 2

```
T0 ─┬─ F0 (facts, canary, NFO recorder) ───────────────────────────────┐
    └─ F1 (identity seam) → R1 → R2 → R3 → F3 → F4 → T1(+NFO) → futures paper → 1-lot canary
                            ├─ F2 (engine) ─┘ (parallel with R2/R3)
                            ├─ F5 (backtest, after F2) (parallel)
                            └─ F6 (dashboard, after F1 shapes) (parallel)
                                                   F7 only if carry/stock futures, after F4
```

**Go-live for futures:** the equity gate (R1–R3 merged, K1–K18 passing), plus at least N days of futures paper trading (the trader sets N), plus a 1-lot live canary with the trader's sign-off.

---

## 5. Decisions needed

### The trader (via Prince)

1. **Index or stock futures.** Recommend NIFTY index futures only for v1. Stock futures add physical settlement, ban lists and higher margins in expiry week.
2. **Intraday-only or carry-forward.** Recommend intraday only. Carry-forward means unprotected overnight gaps (day-validity stops) and roll handling.
3. **Lots per symbol** (for example NIFTY = 1 lot). This should be decided with the ₹-at-stop figure in front of the trader.
4. **SL/target in points or %**, and the values. On NIFTY, 1% ≈ 250–260 points, about ₹16–20k per lot at current lot sizes (UNVERIFIED lot size).
5. **The chart used for signals:** the futures chart (`NIFTY1!`, recommended) or the spot NIFTY chart. If spot: the band compares against the spot index, and backtest fills take the futures price.
6. **The rollover day:** how many trading days before expiry new entries move to next month (for example 1–2 for index futures; at least 5 for stock futures if they are ever used).
7. **The leverage cap:** maximum total futures notional as a multiple of confirmed capital.
8. **Max ₹ risk per trade**, and whether open risk at stops counts against the daily max loss (recommended: yes).
9. **A futures margin budget:** a separate morning-confirmed figure, or a share of total capital.
10. **Lockout and one-position scope:** per underlying (recommended). Should a stop on stock futures also lock that stock's cash trading?
11. **A separate max-open cap for futures**, or a shared one.
12. **Futures last-entry and square-off times** (NFO runs to 15:30; Angel's intraday F&O cut-off is UNVERIFIED).
13. **The order-type buffer for futures** (index band about 0.5%) and the repricing schedule.
14. **Carry only:** whether open positions roll automatically (not recommended) or close at the cut-off, and whether daily MTM counts toward the halt.
15. **The futures paper period** before a live canary, and sign-off at each ladder step.

### Prince (tech/ops)

1. Whether F1 lands just before R1 or as R1's task 0 (recommended: task 0, so one reviewer sees the seam and the intent table together).
2. Activating the F&O segment on the trader's Angel account (income proof). Check that the tech-savvy undertaking covers F&O.
3. Running the NFO canary and sending the new Angel questions (F0).
4. The source of margin data: Angel's margin API (cached) or a fixed % estimate.
5. The backtest data strategy: start NFO recording now; accept spot + basis for older history or not.
6. The NSE holiday calendar source (needed for "trading days to expiry").
7. Retiring the legacy `src/dashboard` UI rather than extending it.

---

## 6. Risks

1. **Wrong-contract orders.** Without the F1 snapshot, a rollover or master refresh sends a position's stop or flatten to a different contract. The result is a naked real position plus a new unintended one. This is the highest-severity item, and it is why F1 comes first.
2. **Leverage makes every existing failure mode bigger.** A naked futures position (the R1 findings) costs roughly 10× more than the equity cases those findings assumed. Futures must not go live before R1–R3 and the drills.
3. **A stop can lose more than planned.** A gap through an SL-M, or an SL-LIMIT that does not fill, can lose far more than the configured points. The risk-at-stop gate assumes the stop fills. The repricing watchdog is essential, not optional.
4. **Overnight gaps (carry-forward).** DAY stops expire. If GTT is not available on NFO, the position is unprotected from 15:30 to the next open. This is the main reason to stay intraday.
5. **Expiry and physical settlement.** A stock futures position held into expiry is physically settled, with margin steps-up beforehand (UNVERIFIED schedule). Index futures settle in cash at the expiry settlement price.
6. **Lot size and token churn.** NSE revises lot sizes, and tokens change every month. Hard-coded values or stale caches lead to rejections or wrong sizing. Always use the snapshot, refresh daily, and fail closed.
7. **Token collisions across exchanges** in the feed (§2.1) produce silently wrong LTPs, which affect bands, paper fills and limits. This is cheap to fix but easy to miss.
8. **Market-order rules on F&O.** MARKET and SL-M treatment for algo orders on NFO through Angel is unverified. Assume the LIMIT/SL-LIMIT policy until the canary proves otherwise.
9. **Partial fills.** Multi-lot orders can fill partially. `mapOrderUpdate` (`src/broker/orderUpdates.ts`) forwards only terminal statuses, so a partly filled, then cancelled entry is invisible today. This also applies to equity under a LIMIT policy. R1's adopt-first fill handler must cover it.
10. **Freeze quantity.** Orders above the exchange freeze limit are rejected (UNVERIFIED limits). This is unlikely at 1–2 lots, but the adapter must check it.
11. **The backtest says less than it seems.** It may only cover live contracts, TradingView's continuous-contract roll differs from ours, and spot + basis is an approximation. Reports must state their data source.
12. **Costs and taxes change.** STT and exchange charges on futures have changed recently and may change again (UNVERIFIED for 2026). Rates live in one dated constant block.
13. **Regulatory.** F&O needs segment activation. Algo rules (the order-type ban, static IP, the tech-savvy undertaking) apply equally. SEBI's retail F&O measures are aimed mostly at options, but check that nothing new applies to futures before going live.
14. **Scope creep into options.** Nothing here supports options (strikes, premiums, greeks). The `kind` enum should stay closed (`EQ | FUT`) until options are a separate, explicit decision.

---

## Open facts to confirm (owner: Prince, via F0)

- NFO `quantity` semantics in SmartAPI (units vs lots); NFO tick sizes from the master
- WebSocket 2.0 exchangeType for NFO (believed to be 2) and the NIFTY index token on NSE
- Scrip-master NFO field names: `expiry`, `lotsize`, `instrumenttype`
- Angel's margin calculator and RMS endpoints: paths, request and response fields
- MARKET / SL-M / SL-LIMIT acceptance for algo NFO orders, and the market-protection %
- Angel's intraday F&O auto-square time; freeze quantities for NIFTY
- `getCandleData` for expired NFO contracts
- GTT support for NFO / CARRYFORWARD
- The current NIFTY lot size and the current futures charge schedule (STT, exchange transaction charge, stamp duty, brokerage)
