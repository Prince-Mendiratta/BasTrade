# 03 — MCX commodity futures: code impact audit and design proposal

**Date:** 3 Dec 2026 · **Audited:** `.worktrees/v2` at `23a91b2` (`feat/v2`, the code now in production: NSE equity long + short, NSE index futures intraday, R1–R3, F1–F6), plus the in-flight branches `feat/v2-r4` (alerting, digest) and `feat/v2-r5` (deploy guard, backups) where they set times · **Status:** read-only audit plus a draft design. Nothing here is built.

**Question:** what would it take to trade **MCX commodity futures** (CRUDEOIL, CRUDEOILM, NATURALGAS, GOLD, GOLDM, SILVERM, …) from TradingView alerts, alongside today's NSE equity and NSE index futures?

**Companion documents (same folder, written in parallel):**
- `01-mcx-exchange.md`: MCX sessions, holidays, partial days, contract specs, expiry and tender rules, costs.
- `02-angel-tradingview-mcx.md`: Angel SmartAPI on MCX (payloads, quantity units, products, websocket, margin, auto square-off) and TradingView on MCX (tickers, `{{exchange}}`, continuous-contract rolls).

This document does not restate their facts. Where the code needs one, it says "see 01" or "see 02", and §5 collects every fact the build needs from them. Facts marked **UNVERIFIED** come from general market knowledge, not from a source checked during this audit.

**How to read this:**
- §1 is the summary.
- §2 lists every NSE/NFO assumption in the code that MCX breaks, with file:line references and a severity.
- §3 is the design.
- §4 is the build order (M0–M9).
- §5 lists the facts needed from 01/02.
- §6 lists the risks, and §7 the trader's and Prince's decisions.

**One correction to check against 01.** The brief says MCX closes at 23:55 "during US daylight saving". My understanding is the reverse: the close is **23:30 while US daylight saving is in force** (mid-March to early November) and **23:55 while it is not** (early November to mid-March), because MCX follows the US markets. 01 must settle it. The design below treats the close as per-date data, so the code does not depend on which way round it is; only the data and the golden test dates do.

---

## 1. Executive summary

1. **Nothing can trade MCX today, and that is by accident, not design.** Three independent layers drop MCX:
   - the resolver keeps only NSE and NFO rows (`src/index.ts:47`, `src/broker/instruments.ts:197,210`);
   - the engine refuses any contract whose exchange is not NFO (`src/engine/futures.ts:139`);
   - the dashboard offers only four NSE indices (`web/app/lib/futures.ts:85`).

   Behind these gates almost every other layer assumes NSE. **Build rule: open these three gates last** (M7), after every downstream consumer is segment-aware. If one gate opened early, the failures below would hit real orders.
2. **MCX is not "FUT on another exchange" until the time model changes.** The code ties futures times to `kind === "FUT"` in 44 places outside the sim and backtest. If an MCX contract were simply `kind: "FUT"`:
   - the square-off would close it at the NFO time, 15:10 (`src/execution/squareOff.ts:137`, `src/execution/eodTimes.ts:91-100`);
   - the exit watchdog would treat it as past its deadline from 15:14 (`src/execution/exitWatchdog.ts:214-221`);
   - the engine would refuse every entry after 15:15 (`src/engine/decide.ts:179`).

   The fix is a **segment dimension** (`NSE_EQ | NSE_FUT | MCX_FUT`) that owns the calendar, the session, Angel's cut-offs, the order rules, the roll rule and the cost schedule (§3.1). MCX stays `kind: "FUT"` (the futures mechanics are shared) with `exchange: "MCX"`.
3. **The calendar is NSE-only, and one predicate rules the whole process.** `nseCalendar().isTradingDay` and `inMarketHours` (09:15–15:30) decide:
   - whether the supervisor may act at all (`src/execution/supervisor.ts:184-186,1314-1317`);
   - the supervisor cadence: 15 s from 09:00 to 15:35, otherwise 5 min (`src/execution/reconcilerLoop.ts:59-68`);
   - whether the square-off runs that day (`src/execution/squareOff.ts:129`);
   - the feed watchdog (`src/bootstrap.ts:401-411`);
   - the alert worker's day gate (`src/execution/alertWorker.ts:565-569`);
   - session auto-mint and the no-session alarm (`src/broker/sessionManager.ts:315-327`, with `dayEnd` 15:30);
   - the scrip refresh (`src/broker/scripMasterRefresh.ts:144`).

   After 15:30 the process is read-only and polls every 5 minutes. An MCX position open at 20:00 would have **no software stop, no protection repair, no feed alarm, and our own square-off would never run**: on an NSE holiday not at all, and on other days at the wrong time. MCX needs its own calendar, with evening-only days and a per-date close. The process-level schedules need the **union** of the enabled segments' sessions (§3.3).
4. **Quantity semantics on MCX are the highest-stakes unknown.**
   - Today `quantity` is sent in units, `lots × lotsize` (`src/broker/angel.ts:287`).
   - P&L is `(exit − entry) × qty` (`src/engine/side.ts:135-137`).
   - Margin plausibility uses `lotSize × LTP` (`src/engine/futures.ts:232-240`).
   - On MCX the quote unit and the lot can differ (for example, GOLD quoted per 10 g with a 1 kg lot), and Angel may count MCX quantity in lots, not units (see 02).

   Getting this wrong means an order up to 100× too large, or P&L and risk off by the price multiplier. **Design:** the contract snapshot carries `qtyUnit` (`units` | `lots`) and `pointValue` (₹ per point per quantity unit), both pinned by the M0 far-LIMIT canary before any code relies on them (§3.9).
5. **Reading an MCX position would crash today.** `toSnapshot` throws "partial FUT snapshot (corrupt row)" for any FUT row whose exchange is not NSE, BSE or NFO (`src/store/repositories.ts:584,598-600`). Every position read would fail. The same NSE/BSE/NFO allowlist sits in:
   - the broker row key (`src/broker/angel.ts:649-652`);
   - the broker-symbol mapping (`src/broker/angel.ts:505-513`). For MCX, Angel's `symbolname` is the underlying, so the supervisor would see our MCX position as gone, or as an orphan.
   - the paper broker (`src/broker/paper.ts:381,401`);
   - the feed plan, which **silently drops** an MCX holding (`src/broker/feedPlan.ts:25,132`).

   These are M1, no-behaviour-change fixes.
6. **The alert contract cannot tell NSE from MCX.** `{{ticker}}` gives `CRUDEOIL1!` with no exchange (`contracts/tv-alert.buy.json:3`), and symbol config is keyed by the bare ticker (`src/store/schema.sql:4`). **Proposal:** add an optional `"exchange": "{{exchange}}"`. Key MCX symbols as `MCX:<ticker>` (TradingView's own notation).
   - Every symbol-keyed table keeps working with no migration: positions, lockouts, idempotency, the inbox.
   - An MCX alert can never match an NSE row, and the reverse holds too.
   - NSE alerts with or without the field are byte-identical to today (§3.7).
7. **Day boundaries mostly survive, because MCX ends before midnight.** The IST date stays the trading-day key for the day state, lockouts, idempotency, capital confirmation and `eod_run`. What moves:
   - the capital confirm and session login on **evening-only days** (an NSE holiday with an MCX evening session);
   - the digest time;
   - the nightly backup (16:10, now inside MCX hours: `feat/v2-r5 docs/runbooks/backups.md:17`);
   - the retention prune (16:00, `src/observability/maintenance.ts:59-60`);
   - the deploy guard (08:40–15:40 on NSE days, `feat/v2-r5 scripts/ops/lib/marketGuard.ts:1-12`).

   A literal widening of the deploy guard leaves deploys only 00:00–08:25 on MCX days (§3.6). Prince decides.
8. **Rolls are different on MCX.**
   - Bullion contracts are compulsorily delivery-settled, with a tender period before expiry (see 01). Angel restricts or squares off positions before it (see 02).
   - The roll rule must be "N MCX trading days before the tender start" (bullion) or "before expiry" (energy), counted on the **MCX** calendar. Today it counts NSE days before expiry (`src/broker/instruments.ts:262-275`).
   - Natural gas month spreads can exceed the 2% traded-vs-reference basis bound (`src/engine/futures.ts:31,180-183`), which would skip valid alerts in roll windows. The bound becomes per-segment.
9. **The order policy and the broker checks are NFO-specific.**
   - `assertNfoOrder` (lot multiple, freeze, no MARKET/SL-M, SL-L gap ≤ 2%) runs only when `exchange === "NFO"` (`src/broker/angel.ts:267`). An MCX order would skip every check.
   - The futures policy's bounds are NSE's LPP (`src/execution/orderPolicy.ts:163-207`).
   - The SL-L reprice cap is NFO-only (`src/execution/orderManager.ts:3010-3023`).

   MCX needs `assertMcxOrder` and its own policy bounds once 02 and the canary pin what MCX accepts (§3.10).
10. **The trader's indicator suppresses evening signals.** KK v9 in Intraday mode only fires inside its `0915-1500` session input (`script.pine:37,43-51,178,202`). On MCX charts the trader must widen it (for example `0900-2300`), or no evening alert will ever arrive. This is a trader action, not code.
11. **Already exchange-generic (no change needed):**
    - the feed cache keyed by `exchangeType:token` (`src/broker/feed.ts:20,292`);
    - follow-up orders by the position's contract key (`src/broker/angel.ts:297-358`);
    - `MarginCache` keyed by `exchange:token` (`src/broker/marginCache.ts:89,129`);
    - the order resolver matching by instrument (`src/execution/orderResolver.ts:392-396`);
    - `eod_run.segment` as free text with no CHECK (`src/store/schema.sql:384`);
    - the IST date helpers;
    - the precedent of a per-date close (`nfoCloseTime`, `src/execution/eodTimes.ts:31-38`);
    - `tv-emulate` already renders `{{exchange}}` (`scripts/tv-emulate.ts:108-127`).
12. **Effort:** about **10 batches, 34–40 tasks**: M0 (facts, canary) through M9 (backtest). Intraday-only MCX on paper is **milestone P1, after M7**. Carry-forward on MCX is out of scope until NFO carry-forward (F7/F8) exists; it would add the tender and delivery machinery.

---

## 2. Assumption inventory

**Severity** (assuming MCX were enabled without the fix):
- **C (critical):** a real order of the wrong size, contract or time; an MCX position left unprotected or unsupervised; or a crash on reading positions.
- **H (high):** MCX cannot trade, or is mis-managed in a way that needs a human (for example, a missed square-off left to Angel's RMS).
- **M (medium):** fails closed (skips, alerts), or an ops or observability gap; fix before live.
- **L (low):** copy, labels, docs.

### 2.1 Alert contract and webhook

| file:line | Current assumption | What breaks with MCX | Sev |
|---|---|---|---|
| `contracts/tv-alert.buy.json:3`, `contracts/tv-alert.sell.json:3` | `"symbol": "{{ticker}}"`, no exchange | `CRUDEOIL1!` is ambiguous: Angel lists commodity names on MCX and on NSE's commodity segment (`NCO`, UNVERIFIED, see 02). A future clash with an NSE ticker would route to the wrong row | H |
| `src/server/webhook.ts:231-245` (`parseSignal`) | Known fields only; `exchange` ignored | No way to carry the exchange to the worker | H |
| `src/server/webhook.ts:480` | Idempotency key `symbol:action:barTime` | Fine if the config key carries the exchange (§3.7); otherwise the same bar on NSE and MCX would dedupe each other | M |
| `src/store/schema.sql:4`, `:224-229` | `symbols.symbol` is the PRIMARY KEY; `alert_inbox.symbol` is the bare ticker | Needs the `MCX:` key convention (§3.7), not a composite key: a PK change would touch every symbol-keyed table | M |
| `docs/specs/tradingview-alert-setup.md:104-110` | "Templates are for NSE equity" | Needs MCX templates and the session-input note (§1 item 10) | L |
| `script.pine:37,43-51` | Intraday session `0915-1500` | No MCX evening alerts unless the trader widens the session | H (trader) |

### 2.2 Engine (`src/engine/*`)

| file:line | Current assumption | What breaks with MCX | Sev |
|---|---|---|---|
| `src/engine/types.ts:18` | `InstrumentExchange = "NSE" \| "BSE" \| "NFO"` | MCX unrepresentable in a snapshot | H |
| `src/engine/types.ts:26`; `src/engine/futures.ts:40` | `ContractKind = "EQ" \| "FUT"`; FUT means an NSE index future | Keep FUT (§3.2), but every FUT rule that encodes NSE must be keyed by segment | H |
| `src/engine/futures.ts:133-146` (`contractResolved`, `:139`) | `inst.exchange === "NFO"` | MCX skips `contract_unresolved` (fail closed; this is gate 2 of §1 item 1) | M |
| `src/engine/decide.ts:170-182` | One window: `tradingStart` (09:15) to min(`tradingEnd` 15:15, `futLastEntry`) for every FUT | Every MCX entry after 15:15 skips `outside_hours`; 09:00–09:15 skips too | H |
| `src/engine/decide.ts:186-192`; `src/engine/types.ts:205` | One `futExpiryCutoff` (an NSE time, e.g. 15:00) | MCX expiry days trade to the evening close (see 01); MIS entries would be cut at 15:00 on expiry day. Bullion's tender days are not expiry days, so the rule never fires for them | H |
| `src/engine/decide.ts:151-157`; `src/engine/futures.ts:22-24` | Lockout key `FUT:<underlying>` | `FUT:CRUDEOIL` could collide with an NSE-commodity `CRUDEOIL` (UNVERIFIED). Use `FUT:MCX:<underlying>`; keep `FUT:NIFTY` for NFO (no migration) | M |
| `src/engine/decide.ts:198-204` | One position per underlying **name** | CRUDEOIL and CRUDEOILM are different names but the same exposure. Trader decision (§7) | L |
| `src/engine/futures.ts:92-108` (`futuresConfigured`) | One set of futures settings for all FUT | MCX needs its own last entry, expiry cut-off, basis bound and (decision) margin budget (§3.5) | H |
| `src/engine/futures.ts:58,106`; `:166-171` | `bandRef` spot means an NSE index | No spot for commodities: `spot` must be refused for MCX (it would skip `band_ref_unavailable` today, fail closed) | L |
| `src/engine/futures.ts:31,180-183` | Basis bound 2% (NSE LPP) | Natural gas and crude month spreads can exceed 2% (UNVERIFIED, see 01), so valid alerts skip in roll windows. Make it per segment | M |
| `src/engine/futures.ts:200-226` (`sizeFutures`) | `units = lots × lotSize`; notional `units × ltp`; risk `units × stop` | Wrong when `pointValue ≠ 1` or `qtyUnit = lots` (§3.9). The notional cap and risk gates mis-size | C |
| `src/engine/futures.ts:232-240` (`marginUsable`) | Plausible margin is 5–100% of `lotSize × LTP` | With a multiplier (GOLD per 10 g, 1 kg lot) a correct margin reads as implausible, so `margin_unavailable` (fail closed), or a wrong one passes | M |
| `src/engine/futuresRisk.ts:46` | One `futMarginBudget` for all FUT | NFO and MCX share one budget unless split (§7). If Angel keeps commodity funds separate (see 02), a shared budget is wrong | M |
| `src/engine/futuresRisk.ts:59-64`, `src/engine/futures.ts:243-247` | Open notional `qty × entryPrice`; open risk `qty × \|entry − sl\|` | Needs `pointValue` | C |
| `src/engine/side.ts:135-137` (`realizedPnl`) | `(exit − entry) × qty` | Needs `× pointValue`. Used by the order manager, the supervisor and both replays | C |
| `src/engine/types.ts:156-157,173-180` | `tradingStart`/`tradingEnd`/`lastEntryTime`/`squareOffTime`/`futSquareOffTime` are global | No MCX equivalents | H |

### 2.3 Calendar and hard-coded times

| file:line | Current assumption | What breaks with MCX | Sev |
|---|---|---|---|
| `src/util/calendar.ts:96-114,120` | NSE holiday list; complete until 2026-12-31 | MCX has its own list (see 01). On many NSE holidays MCX opens for the evening session only | H |
| `src/util/calendar.ts:193-199` (`isTradingDay`) | Weekday and not an NSE holiday; special sessions only on weekends, read-only | Cannot express an evening-only weekday (an NSE holiday with MCX 17:00–close, UNVERIFIED times) or an MCX holiday on an NSE trading day | H |
| `src/util/calendar.ts:150-151,202-206` | `MARKET_OPEN` 09:15, `MARKET_CLOSE` 15:30 for every day | MCX 09:00–23:30/23:55 per date (see 01) | H |
| `src/util/calendar.ts:295-306` (`nseCalendar`) | THE process-wide calendar | Must become a per-segment calendar plus a union view | H |
| `src/execution/eodTimes.ts:17-24` | Angel EQ RMS 15:10, F&O RMS 15:20, SmartAPI entry block 15:15–15:20 | MCX RMS time unknown (see 02), likely late evening and DST-dependent. Whether the 15:15–15:20 block applies to MCX is unknown | H |
| `src/execution/eodTimes.ts:31-38` (`nfoCloseTime`) | Per-date NFO close (15:30, then 15:45 from 7 Dec 2026) | Good precedent; MCX needs the same per date (DST) | M |
| `src/execution/eodTimes.ts:49-55,74,91-100` | `EodSegment = "EQ" \| "FUT"`; FUT deadline 15:15 | MCX FUT would square off at 15:10 (**live MCX position closed at 15:10**) | C |
| `src/execution/eodTimes.ts:64-67` (`inSmartApiEntryBlock`) | 15:15–15:20 blocks all FUT orders | Blocks MCX stops and re-arms for 5 minutes if the block is NSE-only (see 02) | M |
| `src/execution/eodTimes.ts:115-140,143` (`validateEodOrder`) | Square-offs between 09:15 and 15:08/15:13 | No MCX times can be validated | H |
| `src/execution/reconcilerLoop.ts:59-68` | 15 s cadence only 09:00–15:35 on NSE days | MCX evening at 5 min: stops reprice, square-off and the exit watchdog run up to 5 min late | C |
| `src/broker/sessionManager.ts:108-114,315-327` | Auto-mint 08:45 and the no-session alarm only on NSE days, before 15:30 | No login and no alarm on evening-only days; a restart after 15:30 never auto-mints | H |
| `src/config.ts:137,143,145` | `AUTO_MINT_AT` 08:45, `NO_SESSION_ALERT_AT` 09:10, `SCRIP_REFRESH_AT` 08:30 | MCX opens 09:00 (UNVERIFIED, see 01): the no-session alarm at 09:10 is after the MCX open | M |
| `src/broker/scripMasterRefresh.ts:94-98,144` | Refresh 08:30–09:15 on NSE days only (parsing blocks the loop ≈190 ms) | The window overlaps the MCX open at 09:00; no refresh on evening-only days | M |
| `src/broker/candles.ts:93-94` | Default session 09:15–15:30 | MCX candles cut at 15:30 | M (backtest) |

### 2.4 Broker: instruments, master, refresh

| file:line | Current assumption | What breaks with MCX | Sev |
|---|---|---|---|
| `src/index.ts:46-47` (`TRADED_EXCHANGES`) | `["NSE", "NFO"]` | MCX rows never loaded (gate 1 of §1 item 1) | H |
| `src/broker/instruments.ts:145,210-234` | Only `exch_seg "NFO"` + `instrumenttype "FUTIDX"` become contracts | MCX rows (instrument type believed to be `FUTCOM`, see 02) are dropped | H |
| `src/broker/instruments.ts:194,231` | `futuresByUnderlying` keyed by `row.name` alone | An MCX and an NSE-commodity `NATURALGAS` would merge into one contract list. Key by `exchange:name` | C (latent) |
| `src/broker/instruments.ts:139-142` | Test rows end in `NSETEST` | MCX test instruments (if any) unknown (see 02) | L |
| `src/broker/instruments.ts:162-175,262-275` (`resolveFuture`) | Roll by NSE trading days to **expiry** | MCX needs the MCX calendar and, for bullion, days to the **tender start** (see 01) | H |
| `src/broker/instruments.ts:226-227` | `freeze_qty` in units | MCX max order size per commodity; field semantics on MCX rows unknown (see 02) | M |
| `src/broker/futuresContracts.ts:23-37,60-116` | `FutureContract.exchange: "NFO"`, `exchangeType: 2`, FUTIDX only | Recorder and canary cannot pick MCX contracts | M |
| `src/broker/instrumentMaster.ts:71` | Default exchanges `["NSE"]` | Fine; the caller passes the list | — |
| `src/broker/scripMasterRefresh.ts:231-253,290-295` | Validation requires NFO FUTIDX rows and every enabled FUT underlying to still resolve | Needs an MCX row count and MCX required futures. The sim then needs an inert MCX row, **exactly the failure fixed in `23a91b2`** | M |
| `src/broker/tick.ts:10`; `src/bootstrap.ts:313-320` | Default tick ₹0.05; paper falls back to 0.05 | MCX ticks are ₹1 or ₹0.10 (UNVERIFIED, see 01). A 0.05 rounding would send off-tick prices | M |

### 2.5 Broker: orders, products, broker views (`src/broker/angel.ts`, `orderSpec.ts`)

| file:line | Current assumption | What breaks with MCX | Sev |
|---|---|---|---|
| `src/broker/angel.ts:251-280` | NFO checks only when `inst.exchange === "NFO"` | An MCX order skips the lot-multiple, freeze, MARKET/SL-M and SL-L checks | C |
| `src/broker/angel.ts:281-295` | `quantity: String(spec.qty)` in units; `duration: "DAY"` | If MCX quantity is in lots (see 02): **an order lots × lotsize times too big**, e.g. 100× for CRUDEOIL (UNVERIFIED lot) | C |
| `src/broker/angel.ts:55-98` (`productType`/`toProduct`) | INTRADAY/DELIVERY/CARRYFORWARD; anything else throws | MCX product names on Angel (INTRADAY/CARRYFORWARD, maybe MARGIN) need confirming (see 02). An unmapped one is audited and ignored (`:520-529`) | M |
| `src/broker/angel.ts:499-513` (`viewSymbol`) | Only NFO rows map by token to our position's symbol | MCX `symbolname` = the underlying (UNVERIFIED), not our `MCX:CRUDEOIL1!`. The supervisor would see our position as gone (booked as an external exit) and the broker row as an orphan (flattened) | C |
| `src/broker/angel.ts:649-652` (`rowKey`) | Exchange in NSE/BSE/NFO | MCX broker rows carry no instrument; orphan flatten falls back to `resolve(symbol)` and fails | C |
| `src/broker/orderSpec.ts:45-109` (`assertNfoOrder`) | NSE rules: no MARKET/SL-M, SL-L gap ≤ 2% (error 16448), freeze − 1 | MCX equivalents unknown (see 02). Needs `assertMcxOrder` | H |
| `src/broker/angel.ts:258-266` (comment) | The F0 canary list for NFO | MCX needs its own canary list (§4 M0) | M |

### 2.6 Feed (`feed.ts`, `wsTick.ts`, `feedPlan.ts`, `feedManager.ts`)

| file:line | Current assumption | What breaks with MCX | Sev |
|---|---|---|---|
| `src/broker/feedPlan.ts:25` | `EXCHANGE_TYPE = {NSE:1, NFO:2, BSE:3}` | No MCX type (believed 5 `mcx_fo`, `src/broker/wsTick.ts:101` comment, UNVERIFIED, see 02) | H |
| `src/broker/feedPlan.ts:131-136` | A held row with an unknown exchange is **skipped silently**; only NFO gets a key label | **An open MCX position has no price feed:** no software stop, no exit reprice, no paper fill | C |
| `src/broker/feedPlan.ts:31,117-121` | Spot tokens for NIFTY/BANKNIFTY only | `spot` must be refused for MCX | L |
| `src/broker/feed.ts:48,361,515,648` | Default exchangeType 1 when absent | An MCX subscription that forgot its type would subscribe an NSE token with the same number | M |
| `src/broker/wsTick.ts` (`parseLtpTick`) | LTP in paise ÷ 100 for every exchange | MCX divisor unconfirmed (currency uses 10⁷; see 02) | H |
| `src/broker/feedManager.ts:283-313`; `src/bootstrap.ts:401-411` | Watchdog only while `inTradingWindow` (NSE 09:15–15:30); staleness clock from the NSE open | No stale-feed alarm or forced reconnect for MCX after 15:30; NSE symbols would raise false alarms if the window simply widened | H |
| `src/bootstrap.ts:752,788-820,848-856` | FUT symbols planned via `resolveFuture` by underlying (NSE) | Needs per-exchange resolution | H |

### 2.7 Margin and paper

| file:line | Current assumption | What breaks with MCX | Sev |
|---|---|---|---|
| `src/broker/marginCache.ts:44-55` | Margin batch with `qty: lotSize` (units); errors say NFO | MCX qty units and whether the margin API covers MCX unknown (see 02) | M |
| `src/broker/paper.ts:96-99,174,317` | Futures paper path only for `exchange === "NFO"`; label regex `^NFO:` | An MCX paper order goes down the equity path: tick 0.05, keyed by symbol. **It never fills** (ticks arrive on `MCX:<token>`) | H |
| `src/broker/paper.ts:262-280` (`lapseDayOrders`) | DAY orders lapse at `nfoCloseTime` | MCX paper stops would lapse at 15:30/15:45 while the position runs to 23:30 | C (paper) |
| `src/broker/paper.ts:381,401,485`; `src/store/repositories.ts:2538,2561` | Paper positions, book and slippage tick recognise NFO only | MCX paper rows keyless; wrong slippage tick | H |

### 2.8 Execution

| file:line | Current assumption | What breaks with MCX | Sev |
|---|---|---|---|
| `src/execution/orderPolicy.ts:163-207,365-388` | `kindAwarePolicy` routes FUT to the NSE futures policy (LPP ±2%, buffer ≤ 1%, SL-L gap < 2%) | MCX would get NSE bounds; MCX's own constraints unknown (see 02) | H |
| `src/execution/orderManager.ts:3010-3023` | SL-L gap clamp only for NFO | An MCX SL-L reprice is unclamped and may be rejected | M |
| `src/execution/orderManager.ts:2840-2844,2851-2854,2877-2886,3306-3310,3411` | `kind === "FUT"` → points exits, margin charge, key label, futures policy | Correct for MCX once the policy and label are segment-aware | M |
| `src/execution/orderManager.ts:2860-2864` (`lockOut`) | `lockoutKeyFor(underlying)` | `FUT:MCX:<u>` (above) | M |
| `src/execution/orderManager.ts:407` | NRML refused unless `futCarryEnabled` | Keep for MCX: carry-forward is out of scope (§7) | — |
| `src/execution/exitWatchdog.ts:109` | Live stops and exits blocked 15:15–15:20 | Blocks MCX needlessly if NSE-only | M |
| `src/execution/exitWatchdog.ts:122-135` | FUT LIMIT entry TTL | Fine for MCX | — |
| `src/execution/exitWatchdog.ts:214-221` (`pastDeadlineMargin`) | FUT deadline 15:15 | From 15:14 every MCX exit counts as "past the deadline": no reprice, exits left to Angel | C |
| `src/execution/squareOff.ts:113,282-286` | Segments EQ/FUT; FUT = `inst_kind = 'FUT'` | MCX MIS swept with NFO at 15:10 | C |
| `src/execution/squareOff.ts:129,139` | Runs only on NSE trading days | On evening-only MCX days our square-off never runs (Angel's RMS + charge, or worse if Angel's RMS misses) | C |
| `src/execution/squareOff.ts:131,291-301` | Expiring-NRML P1 from the NFO time | Fine (NRML off) | — |
| `src/execution/squareOff.ts:303-310` | Coverage P1 for the NSE calendar | MCX calendar coverage also needs a P1 | M |
| `src/execution/supervisor.ts:78` | `instrument.exchange: "NSE" \| "BSE" \| "NFO"` | Type gap | M |
| `src/execution/supervisor.ts:178,184-186,1314-1317` | `canAct` = NSE 09:15–15:30 for the whole pass | After 15:30 no protection repair, orphan flatten or re-arm for MCX rows | C |
| `src/execution/supervisor.ts:404-405` | A flat MIS row after min(square-off, `tradingEnd`) books as `eod` | A trader's manual MCX close at 18:00 books as `eod` (reason only) | L |
| `src/execution/supervisor.ts:504` | FUT re-arm waits out 15:15–15:20 | As above | M |
| `src/execution/alertWorker.ts:565-569` | Any non-NSE-trading day → `outside_hours`, before the symbol lookup | MCX alerts on evening-only days skipped | H |
| `src/execution/alertWorker.ts:248-293` | `futuresSnapshot`: resolve by underlying, spot via NSE tokens | Needs exchange-scoped resolution | H |

### 2.9 Store (`schema.sql`, `db.ts`, repositories)

| file:line | Current assumption | What breaks with MCX | Sev |
|---|---|---|---|
| `src/store/repositories.ts:584,590-612` (`toSnapshot`) | `INST_EXCHANGES = NSE, BSE, NFO`; a FUT row outside it **throws** | **Every positions read crashes** once one MCX row exists | C |
| `src/store/schema.sql:26`; `src/store/repositories.ts:160-161,211,251` | `kind` is 'FUT' or NULL | Fine (MCX is FUT). Needs an `exchange` column on `symbols` (or the `MCX:` key and the underlying's exchange) | M |
| `src/store/schema.sql:120-127` | `inst_exchange` comment NSE/BSE/NFO; no `qty_unit`, `point_value` | Snapshot columns missing (§3.9) | H |
| `src/store/schema.sql:42-43,55-78` | One `trading_start/end`, one futures settings set, EQ/FUT EOD times | MCX settings columns missing (§3.5) | H |
| `src/store/schema.sql:199`; `src/store/repositories.ts:1517-1530` | One `fut_margin_budget` per day | Split or share (§7) | M |
| `src/store/repositories.ts:1128-1135` (`deployedCapital`) | Fallback `qty × entry_price` | Needs `pointValue` for an MCX row with no charge | M |
| `src/store/repositories.ts:729` (`FILL_CHARGE_SQL`) | FUT keeps `capital_charge` | Fine | — |
| `src/store/repositories.ts:2637-2660` | `eod_run.segment: "EQ" \| "FUT"` (TS type; the column is free text) | Add `MCX` | M |
| `src/store/db.ts:220-232` | One-off migration of bare lockouts to `FUT:<u>` | MCX uses `FUT:MCX:<u>` from day one: no migration | — |
| `src/store/schema.sql:283` | `paper_orders.product` comment MIS/CNC | Cosmetic | L |

### 2.10 Day boundaries and operations

| file:line | Current assumption | What breaks with MCX | Sev |
|---|---|---|---|
| `src/server/capital.ts:68` | One capital confirm per IST date | Fine as a rule; but on evening-only days nobody is prompted (next row) | M |
| `feat/v2-r4 src/notify/monitor.ts:6,54,129` | Capital page 09:10–15:30 on NSE days | No page on evening-only days; the 09:10 page is after the MCX open | M |
| `feat/v2-r4 src/notify/digest.ts:1,125-127` | Digest 15:45 on NSE days; "confirm before 09:10" | The digest misses the MCX evening; nothing on evening-only days | M |
| `src/observability/maintenance.ts:59-60` | Prune at 16:00, "outside market hours" = outside 09:00–16:00 | Prune (event-loop blocking) runs during MCX hours | M |
| `src/observability/recorders.ts:206,215` | Recorder maintenance at 16:00 | Same | L |
| `feat/v2-r5 docs/runbooks/backups.md:17`; `feat/v2-r5 scripts/ops/lib/backup.ts:12,139-140` | Nightly backup 16:10 and 08:15; skipped inside 08:40–15:40 | 16:10 is inside MCX hours. The snapshot is read-only (WAL), but the plan forbids long other-process transactions in market hours (`docs/plans/2026-11-28-v2-wave2.md:131`) | M |
| `feat/v2-r5 docs/runbooks/backups.md:125` | Restore drill on the 1st at 17:00 | Inside MCX hours | L |
| `feat/v2-r5 scripts/ops/lib/marketGuard.ts:1-12,53-87` | No deploys 08:40–15:40 on NSE days; NSE holidays open all day | A deploy at 20:00 restarts the core with MCX positions open; NSE holidays with an MCX session are "open" | H |
| `src/broker/sessionManager.ts:125-138` | A session counts only on the IST date it was minted | Fine: MCX ends before midnight. Angel's forced logout time (midnight or later, see 02) bounds the latest MCX bookkeeping | M |
| (none) | Locked rule "total capital re-confirmed each morning" | Needs wording for evening-only days | L |

### 2.11 Backtest (`src/backtest/*`, `scripts/backtest-run.ts`)

| file:line | Current assumption | What breaks with MCX | Sev |
|---|---|---|---|
| `src/backtest/futuresCalendar.ts:64-99` | NSE calendar; monthly expiry = last Tuesday | MCX expiries are per commodity (see 01) | H |
| `src/backtest/contractResolver.ts:20,36,79-83,130` | Synthetic contracts on NFO by NSE monthly expiry; roll by NSE days to expiry | MCX contract cycles (monthly crude, bi-monthly gold) and tender rolls | H |
| `src/backtest/futuresReplay.ts:147-151,343,639` | NFO candles; spot NSE; roll cut-off 15:00 | MCX candles to 23:55; no spot | H |
| `src/backtest/futuresRun.ts:24,206-207,223` | NSE spot tokens; `tradingStart/End` 09:15/15:15; cut-off 15:00 | Per-segment times | H |
| `src/backtest/costs.ts:164-171` | NSE futures schedule (STT 0.05%, NSE txn) | MCX: CTT, MCX transaction charges, agri exemptions (see 01) | H |
| `scripts/backtest-run.ts:341-342`; `src/backtest/report.ts:477` | 09:15/15:15; "EOD square-off at 15:15" | Per-segment config in the report | M |
| `src/broker/candles.ts:44,93-94` | NSE/BSE, 09:15–15:30 | MCX exchange and session; expired MCX contracts probably not available (UNVERIFIED, see 02) | H (data) |

### 2.12 Sim (`src/sim/*`)

| file:line | Current assumption | What breaks with MCX | Sev |
|---|---|---|---|
| `src/sim/angelSim.ts:36,145-146` | `EXCHANGE_TYPE` NSE/NFO/BSE; session 09:15–15:30; pre-open 09:00–09:08 | No MCX feed type; nothing matches after 15:30 | H |
| `src/sim/world.ts:38-51,160,188-205` | `nfo` symbol spec; default tick 0.05; one inert NFO FUTIDX row | Needs an `mcx` spec. Once MCX is a traded exchange, an inert MCX row is needed too (the `23a91b2` failure mode) | H |
| `src/sim/runner.ts:104,106,161,164,213-216` | Day 08:40 → `END` 15:05; fresh tick by 09:16 | MCX days run to ≈ 23:59; fresh-tick check per segment open | H |
| `src/sim/goldenFutures.ts:239-253` | NSE times; `endAt` 15:14 | MCX golden days (§4 M7) | M |
| `src/sim/mockAngelWs.ts:18,102`; `src/sim/matching.ts:21` | Default exchangeType 1; NSE stop-placement rule | MCX type; MCX rules if they differ (see 02) | M |

### 2.13 Canary (`src/canary/canary.ts`, `scripts/live-canary.ts`)

| file:line | Current assumption | What breaks with MCX | Sev |
|---|---|---|---|
| `src/canary/canary.ts:6-18,53-56` | Modes `equity` and `nfo`; NFO offset 1.0–1.9% (NSE LPP); max lot 1000 units | No `mcx` mode. NATURALGAS's lot (1,250 mmBtu, UNVERIFIED) exceeds the 1000 sanity cap; MCX's price-protection band differs (see 02) | H |
| `src/canary/canary.ts:89-97,113` | Window 09:20–15:00 on NSE days | An MCX canary should also run in the evening, on the MCX calendar | M |
| `scripts/live-canary.ts:129,149` | `--mode equity\|nfo` | Add `mcx` | M |

### 2.14 Dashboard (`web/` and the core's dashboard API)

| file:line | Current assumption | What breaks with MCX | Sev |
|---|---|---|---|
| `web/app/lib/futures.ts:85` | `UNDERLYINGS = NIFTY, BANKNIFTY, FINNIFTY, MIDCPNIFTY` | No MCX underlyings (gate 3) | H |
| `web/app/components/symbols/symbol-edit-dialog.tsx:107,131-137,282,310,318,422` | "Index future", "Index", spot for NIFTY/BANKNIFTY, placeholder `NIFTY1!` | Needs "Commodity future (MCX)", an exchange choice, an MCX underlying list, spot hidden | M |
| `web/app/components/symbols/symbols-table.tsx:174-175` | Badge "Index future, intraday" | Show the exchange | L |
| `web/app/lib/futures.ts:54-56` | Hints: notional per lot = `lotSize × price` | Needs `pointValue` | M |
| `web/app/lib/futures.ts:213,215`; `web/app/components/settings/day-end-card.tsx:3-4,18,62-65,115-123` | Caps 15:08 / 15:13; copy about Angel's 15:10/15:20 | MCX times and caps per date (DST) | H |
| `web/app/components/futures/futures-settings-view.tsx:222`; `src/server/futuresSettings.ts:18` | Times ≥ 09:15 | MCX settings separate | M |
| `src/server/dashboard.ts:59,89-106,180-181,243-256` | FUT = index, MIS only; caps against the NSE deadlines | Accept MCX; validate MCX times | H |
| `web/app/server/core-fns.ts:268,363,456-457`; `web/app/server/core-data.ts:92-95,108,298-300,676,747` | "underlying (e.g. NIFTY)"; NFO labels; spot copy | Types and copy | L |
| `web/app/components/home/health-panel.tsx:117-150` | Feed table by symbol; session "today" | Per-segment session state ("MCX open until 23:55"), MCX feed rows | M |
| `web/app/lib/trader-labels.ts:43,47,55,112,117,129,147,148,166` | "index", "past 09:10", "before 15:15", "equity 15:10, F&O 15:20", "NSE holiday list" | Copy per segment | L |
| `src/server/futuresView.ts:147-149,265-288` | Quote endpoint resolves by underlying; NSE spot | Exchange-scoped quote | M |
| `src/dashboard/app.js`, `src/dashboard/index.html:199-200` | Legacy UI with 09:15/15:15 | Retire (already proposed in 07) | L |

### 2.15 Observability and recorder

| file:line | Current assumption | What breaks with MCX | Sev |
|---|---|---|---|
| `src/config.ts:82`; `src/observability/recorders.ts:142-143` | Recorder window 09:00–15:45 | MCX ticks after 15:45 not recorded | M |
| `src/observability/tickRecorder.ts:9-16,64-66` | NSE trading day; NIFTY spot + NFO futures | MCX contracts (current and next) and the MCX calendar | M |
| `src/observability/recorders.ts:36-37,68-73` | NIFTY spot, `futUnderlyings` as NFO | Add MCX underlyings | M |

### 2.16 Docs and rules

| Where | Current | Change | Sev |
|---|---|---|---|
| `CLAUDE.md` "Locked rules (v2)" | Equity + index futures | Add MCX (intraday only) when the trader approves | L |
| `docs/runbooks/square-off.md`, `exit-watchdog.md`, `live-canary.md`, `docs/deploy/README.md:220` | "No order placement outside 09:15–15:30" | Per segment | L |

---

## 3. Proposed design

### 3.1 The segment dimension

A **segment** is one (exchange, instrument class) combination with its own session, calendar, broker cut-offs and order rules:

```ts
// src/market/segments.ts (new; pure, no I/O)
export type Segment = "NSE_EQ" | "NSE_FUT" | "MCX_FUT";

export function segmentOf(i: { kind?: ContractKind; exchange: InstrumentExchange }): Segment {
  if (i.kind === "FUT") return i.exchange === "MCX" ? "MCX_FUT" : "NSE_FUT"; // NFO → NSE_FUT
  return "NSE_EQ";                                                            // NSE / BSE equity
}
```

Each segment has a **profile** of pure functions over an IST date:

| Profile member | NSE_EQ | NSE_FUT | MCX_FUT |
|---|---|---|---|
| `calendar` | NSE | NSE | **MCX** (see 01) |
| `session(date)` → `{open, close}` or null | 09:15–15:30 | 09:15–`nfoCloseTime(date)` | per date: 09:00–23:30/23:55, evening-only days (see 01) |
| `brokerSquareOff(date)` | 15:10 | 15:20 | Angel's MCX intraday cut-off, per date (see 02) |
| `orderBlocks(date)` | [15:15, 15:20) | [15:15, 15:20) | per 02 (possibly none) |
| `squareOffDeadline(date)` | 15:10 | 15:15 | min(MCX cut-off, first block) |
| `dayOrderLapse(date)` | 15:30 | `nfoCloseTime` | MCX close |
| `exchangeType` | 1 | 2 | 5 (see 02) |
| `policy` | equity | NSE futures | MCX futures (§3.10) |
| `assertOrder` | — | `assertNfoOrder` | `assertMcxOrder` |
| `rollRule` | — | days to expiry | days to tender start (bullion) or expiry (energy) |
| `costs` | equity schedule | NSE futures | MCX (CTT; see 01) |
| `maxBasisPctDefault` | — | 2 | per 01 |

**The rule that makes this safe:** every place that today asks `kind === "FUT"` to pick a **time or an exchange rule** asks `segmentOf(snapshot)` instead. The sites are listed in §2 (squareOff, exitWatchdog, supervisor, eodTimes, alertWorker, paper, orderPolicy, orderManager, feedPlan). Places that ask `kind === "FUT"` for **futures mechanics** (lots, a capital charge instead of notional, points exits, contract keys) stay as they are. M1 replaces the first group with byte-identical NSE behaviour before MCX exists.

**Why not a new kind ("COM")?** The futures mechanics (lots, the contract snapshot, margin gates, points exits, LIMIT/SL-L, rolls) are identical. A new kind would duplicate about 30 `kind === "FUT"` branches, and each copy would be a place to forget a fix. The real differences are exchange rules, which is what the segment holds.

### 3.2 Instrument identity

- `InstrumentExchange` gains `"MCX"` (`src/engine/types.ts:18`, `src/store/repositories.ts:584`, `src/broker/angel.ts:651`, `src/broker/paper.ts:401`, `src/execution/supervisor.ts:78`).
- An MCX contract is `{kind: "FUT", exchange: "MCX", token, tradingsymbol, underlying: "CRUDEOIL", expiry, lotSize, tickSize}`, plus two new fields:
  - `qtyUnit: "units" | "lots"`: what Angel's `quantity` counts on this exchange (§3.9);
  - `pointValue`: ₹ of P&L per 1.0 price move per 1 unit of quantity sent.
- The resolver indexes futures by `exchange:underlying`. A new `resolveFuture(exchange, underlying, date, rollRule)` replaces the name-only lookup. The old signature stays as an NFO wrapper, so existing callers are byte-identical.
- MCX contract types held: only the futures type for commodities (believed `FUTCOM`, see 02). Never options on futures (`OPTFUT`), and no MCX index futures unless decided.
- The feed label is `MCX:<token>` (the existing `feedLabel`). The paper broker's label regex and lapse logic become per exchange.
- Broker views: `viewSymbol` and `rowKey` map every futures exchange (NFO, MCX) by `exchange + token` to the position that holds it.

### 3.3 Calendars and sessions

Generalise `TradingCalendar` (`src/util/calendar.ts`) into a **session table per segment**:

```ts
interface DaySession { open: string; close: string; kind: "regular" | "evening_only" | "special" | "partial" }
interface MarketCalendar {
  session(date: string): DaySession | null;   // null = closed
  isTradingDay(date: string): boolean;         // session(date) !== null (and tradeable)
  inSession(at: Date): boolean;
  tradingDaysInRange / nextTradingDay / previousTradingDay / coverageWarning   // as today
}
```

- **NSE calendar:** exactly today's data and behaviour (golden-tested). The weekend special sessions stay read-only.
- **MCX calendar** (data from 01):
  - weekday sessions with a **per-date close**: an explicit list of DST switch dates per year, never computed from a time-zone library, so a missing year fails loudly through `coverageWarning`;
  - MCX holidays;
  - evening-only days (an NSE holiday where MCX opens at, for example, 17:00);
  - partial days;
  - `MCX_HOLIDAYS` / `MCX_CALENDAR_COMPLETE_UNTIL` environment overrides, mirroring NSE's.
- Agri contracts close earlier (see 01). Keep them **out of scope**: one MCX session profile for non-agri futures. A per-commodity close can be added later if agri is ever wanted.
- **The union view** `anySegmentInSession(at, enabledSegments)` drives the process-level schedules: the supervisor cadence, the session auto-mint window, the no-session alarm, the feed watchdog's "market open" (per symbol, by its segment), maintenance windows and the deploy guard.

**The IST date stays the trading-day key** for everything (`day_state`, lockouts, idempotency, `eod_run`, the capital confirm, ordertags). No segment's session crosses midnight, so no "trading date ≠ calendar date" logic is needed. A test asserts that no MCX session closes after 23:59.

### 3.4 Times per segment

| Time | NSE_EQ (today) | NSE_FUT (today) | MCX_FUT (proposed) |
|---|---|---|---|
| Entries from | `tradingStart` 09:15 | `tradingStart` 09:15 | `mcxEntryStart` (default: MCX open + N min; trader) |
| Last entry | `lastEntryTime` 14:55 | `futLastEntry` | **`mcxLastEntryBeforeCutoffMin`** |
| Our square-off | `squareOffTime` 15:00 (cap 15:08) | `futSquareOffTime` 15:10 (cap 15:13) | **`mcxSquareOffBeforeCutoffMin`** |
| Deadline (no orders after) | 15:10 | 15:15 | min(Angel MCX cut-off, MCX order block) for that date |
| Expiry-day cut-off | — | `futExpiryCutoff` | `mcxExpiryCutoffBeforeCloseMin`, plus "no entry in a contract inside its roll window" (§3.8) |

**Why offsets for MCX:** the close and Angel's cut-off move by about 25 minutes at each US DST switch. An absolute 23:40 square-off is valid in winter and too late in summer. An offset ("square off 10 minutes before Angel's cut-off") is right on every date. The dashboard shows the resolved clock time for today and the next DST date, so the trader still sees clock times. **Alternative (§7):** two absolute times, a winter one and a summer one. More to type, same safety.

`squareOffWindow(segment, settings, date)` and `latestSquareOffTime(segment, date, marginS)` take the **date**. The NSE results stay byte-identical. `inSmartApiEntryBlock(now)` becomes `inOrderBlock(segment, now)`.

### 3.5 Settings scoped per segment

| Setting | Scope | Proposal |
|---|---|---|
| Kill switch, global paper mode, webhook secret | Global | Unchanged |
| `maxOpenPositions` | Global | Shared (NSE positions are gone by 15:10; the evening has the whole cap). Optional `mcxMaxOpen` sub-cap (§7) |
| `maxDailyLoss` and the halt | Global per IST date | **One ₹ figure across segments** (it is one account's money). Optional MCX sub-limit (§7) |
| `totalCapital` (morning confirm) | Global | Unchanged; one confirm per IST date (§3.6) |
| Futures margin budget | Per segment | `day_state.fut_margin_budget` (NFO) + new `mcx_margin_budget`, confirmed with the capital. If Angel's commodity funds are a separate ledger (see 02), a separate budget is required, not optional |
| `futLeverageCap`, `maxRiskPerTrade`, `riskBudgetMode` | Shared | Shared (risk is risk), or `mcx_*` overrides (§7) |
| Entry, last entry, square-off, expiry cut-off | Per segment | §3.4 |
| `futMaxBasisPct`, `futMarginMaxAgeS` | Per segment | `mcx_max_basis_pct`, `mcx_margin_max_age_s` |
| Order policy (`fut_*_buffer_pct`, SL-L gap), exit watchdog | Per segment | `mcx_entry_limit_buffer_pct`, `mcx_exit_limit_buffer_pct`, `mcx_stop_limit_gap_pct` (bounds from 02) |
| `futCarryEnabled` | Per segment | MCX carry hard-disabled (no setting) until a separate decision |
| **`mcxEnabled`** | Segment switch | New master switch, **default off**. Off means every MCX symbol SKIPs `segment_disabled` and no MCX feed, refresh validation or schedule is active |

Storage: new nullable columns on `settings` (NULL = not configured, so MCX stays off, the same convention as the F4 futures columns), surfaced through a `futuresSettingsRepo`-style `segmentSettingsRepo`. The engine gets them as part of `EngineSettings`, resolved for the symbol's segment by the caller: `decide()` keeps its signature.

### 3.6 Day boundaries

| Concept | Rule with MCX |
|---|---|
| Trading-day key | The IST date (unchanged) |
| Daily max-loss halt | Realised P&L of all segments on the IST date. A halt at 21:00 stops MCX for the evening; it resets at midnight |
| Capital confirmation | One per IST date, required before the first entry of **any** segment. On an evening-only day the confirm is due before the MCX open; the capital page fires at (first enabled segment open − 5 min) |
| Lockout "until tomorrow" | Until IST midnight (unchanged). An MCX stop at 23:00 locks out for about 55 minutes, which is the rule as written |
| `day_state` reset | First access on the new IST date (unchanged) |
| Session login | Auto-mint at `AUTO_MINT_AT` (08:45) on any day with an enabled segment in session. On evening-only days, at (MCX open − 15 min). The `dayEnd` for the no-session alarm is the latest close among enabled segments. Angel's forced logout (midnight or later, see 02) must come after our last MCX action; the design keeps the last order ≥ 5 min before the MCX close anyway |
| Daily digest | One digest at (last enabled segment close + 5 min), on the union calendar, before 23:59. The 15:45 NSE digest stays if Prince wants two |
| Scrip-master refresh | Daily at 08:30 on any union trading day, finished before the earliest enabled open (09:00 with MCX). Evening-only days refresh at (MCX open − 30 min) |
| Retention prune, recorder maintenance | After the last close (for example 00:05), or before 08:30 |
| Nightly backup | Move 16:10 to 00:10 (after the MCX close) and keep 08:15 |
| Restore drill | Move to a morning slot |
| Deploy guard | Literal widening blocks 08:40 → close + 10 min (≈ 00:05) on every MCX day, including NSE holidays with an evening session: deploys only 00:05–08:40. **Proposal (Prince decides):** keep the NSE window as the hard block, and in MCX hours allow a deploy only when no MCX position is open or pending and no MCX order is working (a "flat" check the guard reads from the DB), with `--emergency` as today |

### 3.7 The alert contract gains `exchange`

New templates (additive; the old ones keep working):

```json
{
  "secret": "PASTE-YOUR-WEBHOOK-SECRET-HERE",
  "symbol": "{{ticker}}",
  "exchange": "{{exchange}}",
  "price": {{close}},
  "barTime": "{{time}}",
  "action": "BUY",
  "strategyId": "kk-v9",
  "firedAt": "{{timenow}}"
}
```

**Webhook rules:**
1. `exchange` is optional. It is upper-cased and trimmed. It must be absent, `""`, `NSE`, `BSE` or `MCX`. TradingView labels NSE index futures as `NSE` too (UNVERIFIED, see 02). Anything else is 400 `invalid_exchange` before any idempotency key is burned, like a bad `strategyId` today.
2. **The config key:** `configKey = exchange === "MCX" ? "MCX:" + symbol : symbol`. That is the key for the symbol lookup, the inbox row, the idempotency key (`configKey:action:barTime`) and the position's `symbol`.
3. **No fall-back across exchanges:**
   - an `exchange: MCX` alert whose `MCX:<ticker>` row does not exist SKIPs `symbol_not_allowed`. It never tries the bare ticker.
   - an alert without `exchange` can never reach an `MCX:` row, because the keys differ.
   - the dashboard refuses to save an MCX-kind symbol under a bare key, and refuses an `MCX:` key on a non-MCX symbol.
4. **Backward compatibility:** NSE alerts, with or without `exchange: "NSE"`, produce exactly today's key, idempotency key and decision. They are pinned by the existing webhook tests plus a new "with `exchange: NSE`" twin.
5. **Why a prefix and not a column:**
   - positions, lockouts, `alert_inbox`, `idempotency`, audit rows, routing lanes and the Reports grouping are all keyed by the symbol text. A prefixed key keeps them all correct with **no migration**;
   - a composite primary key on `symbols` would be a table rebuild plus a change at every one of those keys;
   - the dashboard displays `MCX:CRUDEOIL1!` as "CRUDEOIL1! · MCX".
   - Route parameters carrying a symbol must be URI-encoded (`:` and `!`).
6. **No collisions:** feed labels are `MCX:<digits>`, and config keys are `MCX:<ticker>` (tickers contain letters), so they cannot collide. Lockout keys are `FUT:MCX:<underlying>`.

### 3.8 TradingView ticker → instrument, and rolls

**Mapping:** a symbol row `MCX:CRUDEOIL1!` carries `kind FUT`, `exchange MCX`, `underlying CRUDEOIL` (the MCX `name` in Angel's master), `lots`, and a roll rule. At alert time the worker calls `resolveFuture("MCX", "CRUDEOIL", today, rollRule)`. The result is the contract snapshot used for the entry; every follow-up order uses the position's snapshot (the F1 rule, unchanged).

**Roll rule:** per symbol, `rollBasis` (`expiry` | `tender_start`) and `rollDays` (MCX trading days, counted on the **MCX** calendar):
- **Energy (CRUDEOIL, CRUDEOILM, NATURALGAS, NATGASMINI):** cash-settled (UNVERIFIED, see 01). `rollBasis = expiry` with `rollDays ≥ 1`, so new entries never open in a contract on its last day.
- **Bullion (GOLD, GOLDM, SILVER, SILVERM, …):** compulsory delivery with a tender period (see 01), and Angel's own restriction before it (see 02). `rollBasis = tender_start` with `rollDays ≥ 1`, plus a hard rule: **no entry in a contract inside Angel's restricted window**.
- **Where the tender date comes from:** the master probably carries only the expiry. The tender start is then derived from MCX's contract rule for that commodity (see 01), as data, with a per-commodity table and coverage warnings.
- **Intraday-only first (§7):** a contract is never held across a day. The roll rule only chooses which contract a new entry trades, so no roll orders exist. F8's RollManager is not needed for MCX intraday.

**Band reference:** `CRUDEOIL1!` shows the front contract until TradingView rolls it (TradingView's roll timing on MCX, see 02). If our `rollDays` move entries to the next month earlier, `band_ref = chart_contract` compares the alert price with the contract the chart shows (the nearest unexpired contract), and the basis bound uses the MCX default (`mcx_max_basis_pct`). `spot` is refused for MCX. `traded` is right only when our roll day equals TradingView's.

**Bi-monthly contracts:** GOLD's "next" contract is two months out (UNVERIFIED cycle, see 01). The resolver already sorts by expiry, so "near" and "next" are simply the first two unexpired contracts. The feed plan subscribes both, as for NFO.

### 3.9 Quantity, P&L and notional

Two snapshot fields, persisted on `positions` (`inst_qty_unit`, `inst_point_value`), `paper_orders` and the `orders` intents:

| | Order `quantity` sent | P&L | Notional | Margin plausibility (one lot) |
|---|---|---|---|---|
| Formula | `lots × (qtyUnit === "lots" ? 1 : lotSize)` | `Δprice × qty × pointValue` | `price × qty × pointValue` | `price × lotQty × pointValue` |
| NSE equity | qty (units) | `Δ × qty` | `price × qty` | — |
| NFO | units | `Δ × units` | `price × units` | `price × lotSize` |
| MCX | per 02 and canary | per 02 | per 02 | per 02 |

- EQ and NFO get `qtyUnit = "units"`, `pointValue = 1`. Every existing formula becomes `× 1`, which is byte-identical (golden-tested).
- `realizedPnl(side, entry, exit, qty, pointValue = 1)`, `sizeFutures`, `openRiskOf`, the notional cap, `deployedCapital`'s fallback, Reports exposure, the web hints and the cost model all take the multiplier.
- **The order manager never computes quantity itself:** the engine's intent carries `qty` already in **broker quantity units**, and `lots` separately. The adapters validate `qty % lotQty === 0` against the snapshot.
- **Fail closed:** an MCX contract with no confirmed `qtyUnit`/`pointValue` for its commodity resolves to "unknown" and SKIPs `contract_unresolved`. These values come from a reviewed per-commodity table (filled from 02 and the canary) and must agree with the master's `lotsize`. They are never inferred.

### 3.10 Order policy and broker checks for MCX

- **`assertMcxOrder(spec, facts, prices)`**, shared by `AngelBroker` and `PaperBroker` like `assertNfoOrder`: order types MCX accepts for algo orders, lot multiple, the max order quantity, and any SL-L gap rule. All rules from 02; until then, refuse what is not confirmed.
- **The MCX futures policy:** start from the NFO shape (marketable LIMIT entry, SL-L stop, repricing watchdog), with bounds from MCX's price-protection rules and daily price range (see 01/02). `kindAwarePolicy` becomes `segmentPolicy(segment)`.
- The SL-L reprice clamp (`orderManager.ts:3010-3023`) takes the segment's gap rule.
- The `orderBlocks` of the segment replace `inSmartApiEntryBlock` in the square-off, the exit watchdog and the supervisor's re-arm.

### 3.11 Supervision across the evening

- **Supervisor:** `canAct(s)` becomes `canActFor(row)`, which checks the row's segment's session, so MCX rows are acted on in MCX hours and NSE rows are not touched after 15:30. Orphans (broker rows we do not hold) use the orphan's exchange's segment.
- **Cadence:** 15 s while any enabled segment is in session or within its square-off window; 5 min otherwise.
- **Square-off:** segments `EQ | FUT | MCX`, one `eod_run` row per (date, lane, segment), each on its own calendar and deadline. The NSE segments are unchanged.
- **Exit watchdog:** `pastDeadlineMargin` uses the row's segment deadline for the date.
- **Feed watchdog:** per-symbol staleness only while that symbol's segment is in session, with the staleness clock from that segment's open. The no-tick reconnect uses tokens of in-session segments only.
- **Session:** §3.6. The no-session alarm covers the evening.

### 3.12 Backtest, sim and canary (summary; detail in §4)

- **Backtest:**
  - MCX candles over the full session;
  - MCX expiries from a per-commodity table (or the master for live contracts);
  - `pointValue`-aware P&L;
  - an MCX cost schedule;
  - reports that state the segment, session, square-off offset and data source, per the "results include config" rule.
- **Sim:** `angel-sim` gains `exchangeType` 5, an `mcx` symbol spec, a per-segment session, the MCX calendar and an inert MCX row. Days run to about 23:59.
- **Canary:** an `mcx` mode. One lot (the lot sanity is per commodity), a far LIMIT inside MCX's price protection (see 02), place, modify, cancel. The window is the MCX session on the MCX calendar, evening allowed. **It is the source of truth for `qtyUnit`, `pointValue`, `ordertag` echo, the netqty units in `getPosition`, the order-update fields, and the margin API's quantity**.

---

## 4. Build batches

House rules apply: TDD, separate test and fix commits, hermetic tests, one implementer plus one consolidated reviewer per batch. Batches touching `orderManager.ts`, `angel.ts`, `webhook.ts`, `supervisor.ts` or `squareOff.ts` run in sequence. Sizes are relative to F0–F6.

### M0 — Facts, canary, recording (no product code; start now)

1. Merge 01/02 into a fact table (§5), each with a source. Angel questions for whatever 02 cannot pin.
2. Prince: activate the commodity segment on the trader's Angel account (see 02 for prerequisites), and confirm the static IP and algo registration cover MCX.
3. The **MCX far-LIMIT canary** (`src/canary/canary.ts` gains `mcx` mode; 1 lot of CRUDEOILM or GOLDM, the smallest contracts, UNVERIFIED). Run it once in the day session and once after 20:00. It pins: `quantity` units, the `getPosition`/trade-book netqty units, `ordertag` echo, the order-update message, LIMIT/SL-L acceptance, the margin-batch quantity and response, the tick, and `symbolname`/`exchange` on broker rows.
4. Extend the T0 recorder: MCX current and next contracts for the chosen commodities, window to the MCX close, on the MCX calendar (so the backtest has data later).
5. Trader: widen the KK v9 Intraday session on MCX charts, and decide §7.

**Done when:** the fact table is complete or each gap has an owner; the canary has run in both sessions and its fixtures are committed; the recorder is capturing MCX.

### M1 — Segment seam, no behaviour change (≈ F1)

1. `Segment`, `segmentOf`, and `SegmentProfile` for NSE_EQ and NSE_FUT reproducing today's constants byte for byte (`eodTimes.ts`, the calendar, `inSmartApiEntryBlock`, `nfoCloseTime`).
2. Replace every time or exchange-rule `kind === "FUT"` site with a segment lookup: `squareOff.ts:113,137,221,283`, `exitWatchdog.ts:109,218-219`, `supervisor.ts:405,504`, `paper.ts:174,262-280`, `orderPolicy.ts:365-388`, `orderManager.ts:3010-3023`.
3. `"MCX"` becomes representable everywhere: `InstrumentExchange`, `INST_EXCHANGES`, `rowKey`, `viewSymbol` (by exchange + token for every futures exchange), the paper book, the supervisor type, `EXCHANGE_TYPE` (value from M0), and the feed plan's held rows (never skip silently: an unknown exchange is a P1).
4. Snapshot fields `qtyUnit` and `pointValue` with migrations (EQ/NFO = units/1), and the multiplier through `realizedPnl`, `sizeFutures`, `openRiskOf`, the notional cap and `deployedCapital`.
5. **The three gates stay shut:** `TRADED_EXCHANGES`, `contractResolved`'s NFO check, the dashboard list.

**Done when:**
- the whole suite is green with byte-identical NSE payloads, times and decisions;
- a test inserts an MCX position row and every reader handles it: no throw, a key label, a feed subscription, supervisor matching by key;
- a test proves `pointValue = 1` changes nothing.

### M2 — Calendars and the time model (pure; in parallel with M1 after task 1)

1. `MarketCalendar` with a per-date session table; the NSE calendar on it (golden: every existing calendar test unmodified).
2. The MCX calendar data from 01 (holidays, evening-only days, DST switch dates, partial days), the environment overrides, and coverage warnings.
3. The union view; per-segment `squareOffWindow`, `latestSquareOffTime`, `orderBlocks`, `dayOrderLapse` taking the date; MCX offsets resolved to clock times.
4. `validateEodOrder` per segment.

**Done when:** unit tests pass for a winter MCX day (23:55), a summer day (23:30), both DST switch days, an NSE holiday with an MCX evening session, an MCX holiday on an NSE trading day, and "no session crosses midnight".

### M3 — Instruments, quantity and refresh (after M0 facts, M1)

1. Scrip master: MCX futures rows (type from 02), keyed by `exchange:underlying`; MCX test-row filter; tick, lot and freeze fields; the per-commodity `qtyUnit`/`pointValue` table, cross-checked against `lotsize` (a mismatch fails closed).
2. `resolveFuture(exchange, underlying, date, rollRule)` with the `expiry` and `tender_start` bases on the segment calendar, plus the tender table.
3. The refresh: validate MCX row counts and the enabled MCX underlyings (only when MCX is enabled); the window ends before the earliest enabled open; refresh on union trading days. The sim's inert MCX row.
4. `futuresContracts.ts` generalised (recorder, canary).

**Done when:** fixture tests from a real master excerpt pass (CRUDEOIL monthly, GOLD bi-monthly, a tender-window date, a name present on two exchanges); the refresh tests cover an MCX-enabled and an MCX-disabled config.

### M4 — Engine (pure; `src/engine/*` only; after M1, in parallel with M3)

1. Segment-scoped settings in `EngineSettings` (resolved by the caller); new skip reasons `segment_disabled` and `exchange_mismatch` (the snapshot's exchange is not the symbol's).
2. Hours per segment (`mcxEntryStart`, last entry from the cut-off offset for the date); the MCX expiry-day and roll-window entry rule.
3. `contractResolved` accepts MCX **only when the segment is enabled and the snapshot carries a confirmed `qtyUnit`/`pointValue`**. The lockout key `FUT:MCX:<u>`; `spot` refused for MCX; the basis bound per segment.
4. Margin budget per segment (per §7), `pointValue` in every gate.

**Done when:** each new path has tests, every existing engine test passes unmodified, and an NSE symbol decides byte-identically (the F2 golden).

### M5 — Alert contract, webhook, worker (after M4)

1. The `exchange` field, `configKey`, validation, 400 `invalid_exchange`, and the no-fall-back rule.
2. The worker: the calendar gate by the symbol's segment, after the config lookup; an exchange-scoped `futuresSnapshot`; readiness by the contract label.
3. New `contracts/tv-alert.*.json` (with `exchange`), the `tv-emulate` MCX scenarios, and `docs/specs/tradingview-alert-setup.md` (MCX templates, the session-input note).

**Done when:** integration tests pass for: an MCX alert reaching `MCX:<ticker>`; a bare alert never reaching an MCX row; `exchange: NSE` and an absent exchange behaving identically to today (idempotency key included); an MCX alert on an evening-only day accepted, and on an MCX holiday skipped.

### M6 — Broker, feed, paper, margin, policy for MCX (after M3, M5)

1. `assertMcxOrder` in both adapters; the MCX policy and settings; the segment SL-L clamp.
2. Feed: `exchangeType` for MCX, the MCX LTP divisor (from 02), subscriptions for the active, next and held MCX contracts.
3. Paper: MCX orders keyed by the contract, tick from the snapshot, lot validation, DAY lapse at the MCX close, MCX MIS in the EOD sweep.
4. The margin cache for MCX contracts (quantity per 02); MCX margin health on `/api/metrics`.

**Done when:** an end-to-end run against the mock SmartAPI passes: `MCX:CRUDEOIL1!` alert → MCX LIMIT entry of the right quantity → SL-L and target on the same contract → close, with P&L correct under `pointValue`. A paper MCX stop survives past 15:45 and lapses at the MCX close.

### M7 — Live wiring across the evening, sim golden days (after M2, M6; with R4/R5)

**Carried from the M7a review and order types (2026-12-03):**
- `squareOff.ts` `windowOf()` throws on a null MCX window (e.g. an MCX holiday) before the `tradingDay &&` check. Once MCX_FUT is swept, treat null as "no window today" and page once per row per day.
- The supervisor's `afterClose` uses the default MCX offsets, not the trader's.
- The order-types fast stop pass (`ExitWatchdog`, 2 s) runs only in the NSE market window (09:00–15:35) and every 5 min otherwise. It must cover the MCX session (to 23:55) once MCX is live.

**Carried from the M4 review (2026-12-03):**
- `repositories.ts` `toOpenPosition` never maps `inst_exchange` → `OpenPosition.exchange`. Every live futures row counts against BOTH margin budgets (the safe side, but the per-segment budget is inert until mapped). Do it in M6/M7.
- `orderManager.ts:2889` writes the lockout key `FUT:<u>` for an MCX stop; pass `inst.exchange` when MCX goes live (the engine's legacy `FUT:<u>` match must stay until then).
- M8: the dashboard should read the `*Unknown` deployed-capital flag from `/api/status` (it shows "—" today), and show MCX lockouts.

**Carried from the M3a review (2026-12-03):**
- `reviewedThroughExpiry` shuts a commodity down silently once its listed contracts pass the reviewed expiry (NICKEL ~early Apr 2027, GOLDM ~23 Apr 2027). M7: a P2 warning N days ahead, and a P1 on the day.
- When M3b passes `freezeQty` through, M1 caps orders at `freezeQty − 1` (conservative: CRUDEOIL 99 lots). Revisit after the canary confirms the freeze semantics.
- Follow-up (from R4/R5): an unreadable MAINTENANCE flag is obeyed silently. Page on its mtime after 30 min, like a readable one.

**Carried from the M1 review (2026-12-03):**
- The supervisor's `afterClose` for MCX falls back to NSE `tradingEnd`. Once MCX trades, a flat MCX row after 15:30 would be booked 'eod', and `minHHMM(w.at, tradingEnd)` clamps the MCX window to the NSE close. Make it per segment.
- `expiringCarry` excludes MCX NRML, and `unwired()` checks only MIS rows. MCX NRML in an expiring or tender contract gets no page. Add it when NRML/MCX carry is enabled.
- M6: `marginCache.ts:101`, the paper margin fallback `lotSize * ltp * pct`, ignores `pointValue`/`qtyUnit` (GOLDM 10× over).
- M8/M9: `repositories.ts:1377` (`exposureRupees`), `web/app/lib/futures.ts:55-80` (hints) and the backtest `futuresReplay.ts:558,746` must use `pointValue`.

**Carried from the M2 review (2026-12-03):**
- **The retry deadline on undetected devolvement days.** M2's validator backstop protects the PLANNED square-off, but retries use the normal cut-off as their deadline. Use `latestBeforeDeadline(close − 45)` as the retry deadline whenever a day's devolvement status is "assumed".
- **A stalled devolvement expected set** (`devolvementFromMaster` returns `missing`): raise a P1 `mcx_devolvement_expected_missing` naming the underlyings, with the remedy (pass an explicit `expected` when a series is discontinued). Never a silent stall at asOf − 1.
- **Each scrip refresh** calls `setMcxDevolvementFromMaster(devolvementFromMaster(rows, today, prev))`. Surface `mcxCalendar().configIssues` as a P2/P1.

1. Supervisor `canActFor(row)`; the union cadence; the MCX square-off segment with Angel's MCX cut-off; exit watchdog deadlines; order blocks per segment; feed watchdog per segment.
2. Session auto-mint and the no-session alarm on the union calendar (evening-only days); the capital page and digest on the union calendar (coordinate with R4); prune, recorder maintenance and backup times moved (coordinate with R5); the deploy guard per §3.6 (R5).
3. `mcxEnabled` and the **gates opened**: `TRADED_EXCHANGES` includes MCX when enabled; the engine accepts MCX (M4).
4. **Sim golden scenarios** (`src/sim/goldenMcx.ts`, run by `scripts/sim-run.ts`):

   | Id | Day | Scenario | Proves |
   |---|---|---|---|
   | M01 | Winter weekday (close 23:55) | `MCX:CRUDEOIL1!` BUY 10:05 → target 11:20 | The basic path; the right quantity; P&L × `pointValue` |
   | M02 | same | NSE equity MIS squared off at 15:00 and NFO at 15:10, while an `MCX:GOLDM1!` BUY from 14:30 is **untouched** | Segments never cross |
   | M03 | same | `MCX:NATURALGAS1!` SELL 19:30 → stop 20:10 → lockout; a re-alert at 21:00 SKIPs `stopped_out_today` | Evening supervision, software stop, lockout key |
   | M04 | same | `MCX:GOLDM1!` held at 23:00 → our square-off at (cut-off − offset) → exit `eod`; no order after the deadline | MCX square-off, deadline |
   | M05 | same | Feed stall on MCX tokens at 21:00 → P1 `ltp_symbol_stale` once; no NSE stale alarms in the evening | Per-segment feed watchdog |
   | M06 | same | Restart at 23:10 with an open MCX MIS → the boot catch-up squares off before the cut-off | Restart resilience in the evening |
   | M07 | same | Angel session killed at 20:00 → re-mint; protection repaired | Evening session handling |
   | M08 | Summer weekday (close 23:30) | M04 again: the square-off moves 25 min earlier with the same offset | DST data |
   | M09 | NSE holiday with an MCX evening session | No NSE activity; auto-mint at open − 15 min; capital confirmed before the open; MCX alert at 17:30 trades; square-off at night | Evening-only days |
   | M10 | MCX holiday on an NSE trading day (if 01 lists one) | MCX alerts SKIP; NSE trades normally | Separate calendars |
   | M11 | CRUDEOIL roll-window day | Entries trade the next contract; `chart_contract` band; a basis above the MCX bound SKIPs | Roll rule, basis bound |
   | M12 | GOLDM inside its tender window | Entry refused for the restricted contract; the next contract is used | Tender rule |

5. Drills added to the K list: square-off missed at the MCX deadline; an MCX order rejected for quantity; an MCX row missing from a refreshed master with a position open.

**Done when:** the MCX golden days pass in `angel-sim` with no human action after the morning (or evening) clicks; the existing equity and futures golden days still pass; webhook latency is unchanged.

This is **milestone P1: intraday MCX on paper**.

### M8 — Dashboard (`web/` only; after M5's API shapes; in parallel with M6/M7)

1. Symbol create and edit: kind "Commodity future (MCX)", the MCX underlying list (the trader's closed list), lots with the live ₹ hints (`pointValue`), roll basis and days, band reference (no spot).
2. Settings: the MCX card (master switch, entry start, last-entry and square-off offsets with resolved clock times for today and the next DST date, expiry rule, basis, policy bounds) and the MCX margin budget on Setup's morning confirm.
3. Home: segment status ("MCX open until 23:55; square-off 23:45"), MCX feed rows, the evening session state. Labels updated (`trader-labels.ts`).
4. Reports: exchange column and filter.

**Done when:** Playwright covers creating an MCX symbol, setting the MCX times, and viewing an open evening MCX position.

### M9 — Backtest (after M3/M4; in parallel with M6–M8)

1. MCX candles (full session) and expiries (per-commodity table and master), the MCX calendar, `pointValue` P&L.
2. The MCX cost schedule (from 01), dated.
3. The CLI: `--exchange MCX`, per-segment times, the report stating the exact config and data source.

**Done when:** a 1-month CRUDEOIL MIS report exists from recorded (M0) or Angel candles, stating its source and config.

### Sequence

```
M0 (facts, canary, recorder) ───────────────────────────────┐
M1 (seam) ─┬─ M3 (instruments) ─┐                           │
           ├─ M4 (engine) ──────┼─ M5 (alert) ─ M6 (broker) ─ M7 (evening + gates) [P1 paper]
M2 (calendars, after M1.1) ─────┘                  └─ M8 (dashboard), M9 (backtest)
```

**Going live (MCX intraday):**
- P1 reached;
- at least N paper days, including **at least one evening square-off on each close regime**, or the DST switch rehearsed in the sim if the paper period does not span one;
- a 1-lot live canary trade with the trader's sign-off;
- the evening monitoring arrangement agreed (§7).

---

## 5. Facts needed from 01 and 02

**From 01 (MCX exchange):**
1. Session times for non-agri futures: the open, the close per US DST regime, and the exact DST switch rule and dates for 2026–2027. Is there a pre-open?
2. The MCX holiday list for 2026 and 2027: which days are fully closed, which are evening-only (and their open time), and partial days. The published source and its coverage.
3. Per commodity in scope (CRUDEOIL, CRUDEOILM, NATURALGAS, NATGASMINI, GOLD, GOLDM, SILVER, SILVERM; agri out): lot size, quotation unit, price multiplier (₹ per point per lot), tick, contract cycle (monthly or bi-monthly), expiry rule, settlement (cash or compulsory delivery), and the tender period start rule.
4. Expiry-day trading hours per commodity.
5. Daily price range (DPR) and any price-protection (LPP-like) rules for limit orders; SL order rules (trigger and limit gap).
6. The maximum order quantity per commodity.
7. The cost schedule: CTT (non-agri sell side), MCX transaction charges per group, SEBI fee, stamp duty, Angel brokerage on MCX. Dated.
8. Typical month spreads (crude, natural gas) to size the basis bound.

**From 02 (Angel and TradingView):**
1. Order `quantity` on MCX: units or lots. Angel master `lotsize` semantics for MCX rows (units of the quote, or lots).
2. `getPosition` / trade-book / order-book `netqty` and `qty` units on MCX; `symbolname`, `tradingsymbol` and `exchange` values on MCX rows.
3. MCX product types (INTRADAY, CARRYFORWARD, others).
4. MCX order types accepted for API/algo orders: MARKET, STOPLOSS_MARKET, STOPLOSS_LIMIT, any market protection.
5. Angel's MCX intraday auto square-off time (per DST regime) and its charge.
6. Whether SmartAPI's 15:15–15:20 entry block, or any other block, applies to MCX.
7. The websocket `exchangeType` for MCX, and the LTP price divisor.
8. Scrip master: `exch_seg` value, the `instrumenttype` for commodity futures, MCX test instruments, `freeze_qty` on MCX rows, the expiry format.
9. Margin API (`margin/v1/batch`) support for MCX and the quantity it expects.
10. Angel's restrictions before tender periods: new positions blocked, forced square-off dates, delivery margins.
11. The commodity-segment activation steps; whether commodity funds share the equity/F&O ledger.
12. Algo registration and static-IP requirements for MCX orders.
13. `ordertag` support on MCX orders; the order-update websocket fields for MCX.
14. Angel's session expiry or forced logout time relative to the 23:55 close.
15. `getCandleData` on MCX: intervals, history depth, expired contracts.
16. TradingView: `{{exchange}}` value on MCX and on NSE futures charts; `CRUDEOIL1!` roll timing on MCX (expiry or earlier) and back-adjustment; whether `{{ticker}}` ever includes the exchange.

---

## 6. Risks

1. **Wrong quantity.** If MCX `quantity` is in lots and we send units, a 1-lot order becomes a 100-lot order (UNVERIFIED lot). Mitigation: the canary pins it, there is a per-commodity table, a fail-closed `contract_unresolved`, and the adapter's lot-multiple and max-order checks. **The highest severity.**
2. **An unsupervised evening.** Every NSE-hours gate (supervisor window, cadence, feed watchdog, square-off day gate, session alarms) silently leaves an MCX position alone after 15:30. Mitigation: M1 and M7 change them together, the golden days M03–M07 prove it, and the gates open last.
3. **A position read crash.** One MCX row breaks `toSnapshot` for everything. Mitigation: M1 lands before any MCX row can exist.
4. **Supervisor misreads.** `symbolname` mapping would make our MCX position look external or orphaned, and the supervisor could book or flatten it. Mitigation: matching by exchange + token (M1), plus canary fixtures of real MCX broker rows.
5. **DST and calendar data.** A wrong close date or a missing MCX holiday shifts the square-off by 25 minutes or runs on a closed day. Mitigation: explicit dated data, coverage P1s, golden days on both regimes, and an offset model tied to Angel's cut-off.
6. **Bullion delivery.** An entry in a contract inside its tender window can create a delivery obligation or a broker square-off. Mitigation: intraday only, `tender_start` rolls, and an engine refusal inside the restricted window.
7. **The evening human gap.** A missed square-off at 23:45 falls to Angel's RMS (charged, and not guaranteed). The trader may be asleep. Mitigation: the R4 pages, a conservative square-off offset, and a decision on who watches (§7).
8. **Deploys in the evening.** A restart with MCX positions open runs the boot catch-up mid-session. Mitigation: the deploy guard (§3.6) and the M06 golden.
9. **Basis in roll windows.** Natural gas spreads can exceed the bound and skip good alerts, or a loose bound can let a bad tick size a trade. Mitigation: a per-segment bound from 01's data.
10. **Indicator behaviour.** KK v9 was validated on NSE equities. MCX's 15-hour session and overnight-driven moves change its statistics. Mitigation: an M9 backtest on recorded data and a paper period before live.
11. **Event-loop pauses in the evening.** The scrip refresh (≈ 190 ms), prune and backups were scheduled "after the close". Mitigation: §3.6 moves them past the last close.
12. **Scope creep.** Agri contracts (different closes), options on futures, MCX index futures and carry-forward each add rules. They stay closed until explicit decisions.

---

## 7. Decisions needed

### From the trader (via Prince)

1. **Which commodities**, and on which chart: for example `MCX:CRUDEOIL1!`, `MCX:CRUDEOILM1!`, `MCX:NATURALGAS1!`, `MCX:GOLDM1!`, `MCX:SILVERM1!`. Recommended start: one energy and one bullion mini contract.
2. **Intraday only first** (recommended): no MCX carry-forward until NFO carry-forward (F7/F8) is proven and a separate tender and delivery design exists.
3. **MCX entry window:** entries from (open + N min) and the last entry (M min before Angel's cut-off). Does the trader want the whole evening, or a narrower window (for example 09:00–23:00)?
4. **MCX square-off:** N minutes before Angel's MCX cut-off (recommended: offsets), or two absolute times (winter and summer).
5. **Daily max-loss:** one ₹ limit across NSE and MCX (recommended), or an extra MCX sub-limit. Should an NSE-hours halt also stop the MCX evening?
6. **Max open positions:** shared (recommended), or an MCX sub-cap.
7. **Margin budget:** a separate MCX budget confirmed each morning (recommended; required if Angel keeps commodity funds separate).
8. **Exposure grouping:** do CRUDEOIL and CRUDEOILM (and GOLD/GOLDM) count as one position and one lockout?
9. **Roll days** per commodity: energy before expiry; bullion before the tender start.
10. **Stops and targets** in % or points per commodity, and lots per symbol.
11. **The KK v9 session input on MCX charts** (§1 item 10). Without it, no evening alerts arrive.
12. **Evening monitoring:** who receives the evening pages, until when, and what happens when nobody answers (Angel's RMS as the backstop, and its charge).
13. **The paper period** before MCX goes live, including at least one evening square-off on each close regime.

### From Prince

1. Activate the commodity segment on the trader's Angel account, and run the MCX canary in both sessions (M0).
2. **The deploy guard in MCX hours** (§3.6): a literal window (deploys only about 00:05–08:40 on MCX days), or the NSE window plus a "no open MCX position" check (recommended).
3. Backup, prune and restore-drill times moved past the MCX close (R5).
4. One digest after the last close, or two (15:45 NSE + after the MCX close) (R4).
5. The MCX holiday-calendar source and who updates it yearly (as for NSE).
6. Whether to build M0–M2 now (seam and calendars, no behaviour change) while the trader decides, or wait.
7. Retiring the legacy `src/dashboard` UI (still open from 07).
