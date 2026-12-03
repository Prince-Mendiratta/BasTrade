# 10 — MCX commodity futures: code impact audit and design proposal

**Date:** 3 Dec 2026 · **Audited:** `.worktrees/v2` at `23a91b2` (`feat/v2`, the commit production runs: equity long + short, NFO index futures intraday, R1–R3) · **Status:** read-only audit plus a draft design. Nothing here is built.

**Question:** what would it take to trade **MCX commodity futures** thoroughly, intraday first, with a **fixed number of lots per symbol**, alongside today's NSE equity and NFO index futures?

**Companion doc:** `09-mcx.md` (the MCX and Angel facts) was not yet written when this audit finished. Every MCX or Angel fact this design depends on is therefore listed in §2 as an **assumption (A1–A15)**. Where 09 confirms or corrects one, the matching row of this doc changes with it.

**How to read this:**
- §1 is the summary.
- §2 lists the facts: what was verified (code, a scratch run, Angel's real scrip master) and what is assumed.
- §3 lists every NSE/NFO assumption in the code that MCX breaks: assumption → file:line → what breaks → the fix.
- §4 is the design: data model, per-exchange trading calendars, engine, broker, watchdogs, sim, dashboard, operations.
- §5 is the build plan, batches M0–M9.
- §6 lists the decisions needed. §7 lists the risks. §8 gives the size estimate.

Effort in the tables: **S** = under half a day with tests, **M** = 1–2 days, **L** = 3+ days or cross-cutting.

---

## 1. Executive summary

1. **MCX is not "another futures exchange".** The NFO work (F1–F6) built most of what MCX needs: the contract snapshot, lots × lot size, the margin and leverage gates, LIMIT/SL-L orders, the entry TTL and the gap-through watchdog. But the code still assumes three things that MCX breaks everywhere:
   - **One trading day, 09:15–15:30, on the NSE calendar.** MCX trades 09:00–23:30/23:55 on its own calendar (A1–A3).
   - **₹ P&L = price move × quantity.** On MCX, Angel's `lotsize` is in the commodity's own unit, not in price units (verified below), so a separate **price multiplier** is needed.
   - **Every derivative is on NFO.** There are 84 `"NFO"` literals in 20 files.

2. **Verified on Angel's real scrip master (the production cache, 3 Dec 2026): `lotsize` is not a ₹ multiplier.**
   - GOLD has `lotsize "1"`: a 1 kg lot quoted per 10 g, so the multiplier is ₹100 per ₹1 move.
   - GOLDM has `lotsize "100"`: a 100 g lot quoted per 10 g, so ₹10 per ₹1.
   - ZINC has `lotsize "5"`: 5 MT quoted per kg, so ₹5,000 per ₹1.
   - CRUDEOIL (100), SILVER (30) and NATURALGAS (1250) happen to match.

   A scratch run of the current `realizedPnl` on 1 lot of GOLDM moving ₹100 books **₹10,000**; the contract spec says ₹1,000 (A7). On ZINC moving ₹1 it books **₹5**, against ₹5,000. Risk at the stop, the leverage cap, the daily-loss halt, costs and reports are all off by the same factor.
   - **Fix:** a snapshotted `multiplier` (₹ per 1.0 price move per quantity unit), taken from a sourced, dated MCX contract-spec table, which fails closed on any underlying not in the table.

3. **The most dangerous live bug: the supervisor would see a live MCX position as flat, then cancel its stop and target.**
   - `angel.ts:viewSymbol` (505–513) and `rowKey` (650–653) only map NFO rows to our position. An MCX broker row reports Angel's `symbolname` (for example `GOLDM`) with no instrument key.
   - Our row is keyed `GOLDM1!`. `supervisor.positionNet` (639–643) matches by symbol and finds 0. The trade-book net also finds 0, so the two "agree".
   - The supervisor then books an external exit and **cancels the legs**, while the real broker position becomes an alert-only orphan.
   - This must be fixed (in M2) before any MCX order can exist.

4. **After 15:30 nothing supervises an MCX position.** Five separate mechanisms are wired to NSE hours:
   - **The supervisor is read-only outside 09:15–15:30.** `canAct()` uses one global window (`supervisor.ts:184-186`, `makeTradingWindow` 1314–1317). No re-arm, no naked flatten, no cancels.
   - **Its cadence drops to 5 minutes after 15:35.** `supervisorInterval` (`reconcilerLoop.ts:62-69`); a scratch run gives 15000 / 300000 / 300000 ms at 10:00 / 20:00 / 23:20. The square-off watchdog and the exit watchdog run on the same tick, so the 5 s gap-through and the 30 s entry TTL become 5 minutes.
   - **The feed watchdog stops after 15:30.** It is idle outside one global `marketOpen()` (`feedManager.ts:287-293`), so a dead MCX feed at 20:00 pages nobody.
   - **The square-off watchdog squares every MIS future at 15:10.** It selects `inst_kind = 'FUT'` (`squareOff.ts:282-289`), so an MCX position is flattened at the NFO time, and live it lands in the "missed" P1 branch every day.
   - **Paper DAY orders lapse at the F&O close for NFO only** (`repositories.ts:2558-2565`). Paper MCX orders do not take the NFO path at all (`paper.ts:174`, `NFO_LABEL_RE` at 99), so **they never fill**.

5. **The fix is a first-class time model: one `MarketCalendar` per exchange** (NSE cash, NFO, MCX), with:
   - sessions per commodity group;
   - holidays with half-day sessions (MCX "morning closed, evening open");
   - DST-driven closes;
   - coverage warnings.

   A `MarketClock` facade answers two kinds of question: per position ("is *this* row's market in session; what is its square-off and deadline") and for the whole process ("is *any* active market open": cadence, deploy guard, session day-end). Every consumer in §3.1 moves from "the NSE calendar" to one of these two questions. This is the largest and riskiest batch (M5).

6. **Data model recommendation: keep `kind: "FUT"` and add an `exchange` (`NFO` | `MCX`) plus an exchange profile. Do not add a new kind `COMM`.**
   - There are 82 `FUT` kind checks in 25 files: the margin gates, NRML refusal, the entry TTL, the futures policy, `inst_kind = 'FUT'` SQL. All of them are *correct* for MCX.
   - A new kind would have to be added to every one of them. Worse, SQL written as `inst_kind IS NOT 'FUT'` (for example `squareOff.ts:283`) would silently treat a `COMM` row as **equity**.
   - What genuinely differs (calendar, multiplier, order rules, costs) belongs to the exchange and the commodity group, not to the kind.

7. **The IST day still holds.** The latest MCX close (23:55) is before midnight, so `day_state`, the lockout, the daily halt and `eod_run` keyed by IST date still work.
   - **One new edge:** P&L is booked to the date at the moment of booking (`orderManager.today()`). If Angel's RMS square-off at about 23:30 is booked after 00:00 (the process was down, or the book unreadable), the loss lands in **tomorrow's** daily-loss halt.
   - **Fix:** book to the exit's trading date.
   - **Calendar rule:** any session close must be ≤ 23:59; this is asserted at build time.

8. **Operations move into the night.**
   - Two jobs sit inside the MCX session: R4's 15:45 digest and 16:00 trace prune, and R5's 16:10 backup and 17:00 restore drill.
   - R5's deploy guard (08:40–15:40) protects NSE only. On a day with MCX enabled it must become the union, 08:25–00:05, or allow a deploy when MCX is **flat and disarmed** (recommended; §4.9).
   - Night-time P1 pages (for example `squareoff_missed` at 23:2x) need a decision from Prince.

9. **Effort:** about **10 batches, 34–40 tasks**.
   - **Milestone MCX-P (non-agri intraday on paper)** comes after M6.
   - **MCX-L (a 1-lot live canary)** comes after a paper period and the M0 facts.
   - This is somewhat larger than intraday NFO (F1–F6, 22–26 tasks), because the time model cuts across everything.
   - Agricultural commodities, MCX options (`OPTFUT`), MCX index futures (`FUTIDX` on MCX) and carry-forward stay out of scope.

---

## 2. Facts

### 2.1 Verified

**Code:** every file:line in §3 was read at `23a91b2`.

**Scratch runs** (`/tmp/mcxaudit/confirm*.ts`, importing the real modules, read-only):

| # | Probe | Result |
|---|---|---|
| 1 | `buildResolver(rows, ["NSE","NFO","MCX"])` with MCX FUTCOM rows | `resolveFuture("GOLDM", …)` throws "no unexpired future"; `byKey(MCX:575011)` throws. **MCX rows are dropped silently.** |
| 2 | `contractResolved(MCX snapshot)` | `false` → every MCX alert would SKIP `contract_unresolved` |
| 3 | `supervisorInterval` at 10:00 / 15:40 / 20:00 / 23:20 | 15000 / 300000 / 300000 / 300000 ms |
| 4 | `nseCalendar().inMarketHours(20:00)` | `false` |
| 5 | `planFeedSubscriptions` with a **held** MCX contract | `[]`: the open position gets no price |
| 6 | `squareOffWindow("FUT")` | `{at: "15:10", deadline: "15:15"}` for every future |
| 7 | `realizedPnl` GOLDM 1 lot (qty 100) +₹100; ZINC 1 lot (qty 5) +₹1 | ₹10,000 and ₹5 (spec A7: ₹1,000 and ₹5,000) |
| 8 | Reading an open FUT row with `inst_exchange = 'MCX'` | `getById` **throws** "partial FUT snapshot (corrupt row)" (`INST_EXCHANGES`, `repositories.ts:584`); `getActive` does not. Every order-manager / supervisor path that calls `getById` fails for the row |

**Angel's scrip master** (the production cache `data/scripmaster.json`, written 3 Dec 2026 11:40 by the boot loader; read locally, no network):
- MCX has 18,006 rows: FUTCOM 163, OPTFUT 16,700, OPTIDX 720, COMDTY 400, AMXIDX 17 and **FUTIDX 6** (MCXBULLDEX, MCXMETLDEX). Note that **FUTIDX also exists on MCX**.
- Row shape: `{token, symbol: "GOLDM05JAN27FUT", name: "GOLDM", expiry: "05JAN2027", strike: "0.000000", lotsize: "100", instrumenttype: "FUTCOM", exch_seg: "MCX", tick_size: "100.000000", freeze_qty: "10000"}`. The strike is `0.000000` (NFO uses `-1.000000`). The tick is in paise, as on NFO.
- `lotsize` / tick (₹) / `freeze_qty`:

  | Underlying | lotsize | Tick | freeze_qty |
  |---|---|---|---|
  | GOLD | 1 | ₹1 | 10 |
  | GOLDM | 100 | ₹1 | 10000 |
  | GOLDGUINEA | 8 | ₹1 | |
  | GOLDPETAL | 1 | ₹1 | |
  | SILVER | 30 | ₹1 | 600 |
  | SILVERM | 5 | ₹1 | |
  | SILVERMIC | 1 | ₹1 | |
  | CRUDEOIL | 100 | ₹1 | 10000 |
  | CRUDEOILM | 10 | ₹1 | |
  | NATURALGAS | 1250 | ₹0.10 | |
  | NATGASMINI | 250 | ₹0.10 | |
  | COPPER | 2500 | ₹0.05 | |
  | ZINC | 5 | ₹0.05 | |
  | ALUMINIUM | 5 | ₹0.05 | |
  | LEAD | 5 | ₹0.05 | |
  | NICKEL | 250 | ₹0.10 | |
  | COTTON | 25 | ₹10 | |

  `freeze_qty` is in the same unit as `lotsize`.
- **Expiry cycles:**
  - GOLD: 04DEC26, 05FEB27, 05APR27, … (bi-monthly).
  - GOLDM: the 5th of every month.
  - SILVER: Dec, Mar, May, Jul, Sep.
  - SILVERM: end of Feb, Apr, Jun, Aug, Nov.
  - CRUDEOIL: around the 19th of every month.
  - NATURALGAS: around the 25th.
  - COPPER and ZINC: the last trading day of the month.
  - **GOLD04DEC26 expires tomorrow**, relative to this audit's date.
- **Token collisions:** **117 tokens are shared between MCX and NSE/NFO**, and 2 MCX FUTCOM tokens collide with BSE. Anything keyed by token alone is wrong.
- **Name collision:** `SILVER` is both an MCX FUTCOM underlying and an NSE `-EQ` name. No MCX FUTCOM name equals an NFO FUTIDX name today.

### 2.2 Assumptions to confirm (owner: 09-mcx.md, then the M0 canary)

| # | Assumption (designed against; **UNVERIFIED**) | Where it bites |
|---|---|---|
| A1 | Non-agri hours are 09:00–23:30 while the US is on daylight time and 09:00–23:55 otherwise. Agri closes at 17:00, and some agri contracts (cotton, kapas?) at 21:00 | Calendar, entry window, square-off |
| A2 | The DST switch follows US DST (2nd Sunday of March, 1st Sunday of November), announced by an MCX circular. The exact first IST day of each regime is to be confirmed | Calendar data |
| A3 | MCX publishes its own holiday list **per session**: many NSE holidays are "morning closed, evening open" (from 17:00); some days are fully closed; the reverse also occurs | Calendar data, alert gate |
| A4 | SmartStream `exchangeType` for MCX is **5** (mcx_fo). The binary LTP is in paise (÷100) as on NSE (`wsTick.ts:77` divides every exchange by 100) | Feed, sim |
| A5 | Angel's MCX intraday auto square-off is a fixed time per group, DST-dependent (perhaps about 23:00 in summer and about 23:25 in winter for non-agri). Is there an order-entry block before it, like SmartAPI's NSE 15:15–15:20? | Square-off deadline, exit watchdog |
| A6 | **Quantity unit on MCX:** either units = lots × `lotsize` (as on NFO) or lots. The same question applies to `getPosition.netqty` and to the margin API's `qty` | Orders, the supervisor's matching, margin |
| A7 | Contract specs, giving ₹ per 1.0 price move per lot: GOLD 100, GOLDM 10, GOLDPETAL 1, GOLDGUINEA 1, SILVER 30, SILVERM 5, SILVERMIC 1, CRUDEOIL 100, CRUDEOILM 10, NATURALGAS 1250, NATGASMINI 250, COPPER 2500, ZINC / ALUMINIUM / LEAD 5000, NICKEL 250 | P&L, every ₹ gate |
| A8 | Physically settled contracts (bullion, base metals) have a tender / delivery period of N days before expiry. Angel blocks new positions in it and squares off existing ones | Contract selection, a new gate |
| A9 | MCX algo order rules: whether MARKET / SL-M are allowed for algos; whether there is an SL-L limit–trigger gap cap; the price band for limit orders (the daily price range) | Order policy, `assertNfoOrder` |
| A10 | Costs: CTT 0.01% of the sell side on non-agri futures (agri exempt), MCX transaction charges, stamp duty 0.002% of the buy side, SEBI fee ₹10/crore, Angel brokerage ₹20/order, GST 18% | Costs, backtest |
| A11 | Margin is SPAN + ELM, plus any additional or special margin MCX imposes. Angel's `margin/v1/batch` accepts MCX tokens | Margin cache |
| A12 | TradingView's `GOLDM1!` is the front month and rolls at expiry with no back-adjustment, and it shows volume | Band reference, the indicator |
| A13 | An Angel session (JWT) stays valid until midnight, so it covers 23:55, and both WebSockets stay up all evening | Session manager, feed |
| A14 | MCX `freeze_qty` has the same semantics as NFO's (the exchange limit + 1?). GOLD's is `10` against a lot size of `1` | Freeze checks |
| A15 | On its expiry day an MCX contract trades until the normal close (or stops earlier) | Expiry gate |

---

## 3. Assumption inventory

Rows are grouped by area; each row is assumption → file:line → what breaks under MCX → the fix → effort.

### 3.1 Market hours and the "trading day"

| Area | file:line | Assumption today | What breaks with MCX | Fix | Effort |
|---|---|---|---|---|---|
| The calendar | `src/util/calendar.ts:96-120,150-151,166-264,295-306` | One NSE calendar: `MARKET_OPEN` 09:15, `MARKET_CLOSE` 15:30, an NSE holiday list, special sessions read-only | No MCX holidays, no half-day sessions, no evening session, no DST, no commodity groups | `MarketCalendar` per exchange (§4.2). The NSE one is today's class behind the interface | L |
| Supervisor window | `src/execution/supervisor.ts:100,178,184-186,1314-1317`; `bootstrap.ts:368-371,660` | `canAct()`: one global window, `nseCalendar().inMarketHours` | After 15:30 every MCX row is **read-only**: no re-arm (348), no naked flatten (474, 673–675), no orphan cancels (856), no reopen (1082). On an NSE holiday with the MCX evening open, nothing acts all day | `canActOn(row)`: the row's market in session (§4.5) | M |
| Supervisor cadence | `src/execution/reconcilerLoop.ts:62-69`; `index.ts:133` | 15 s from 09:00 to 15:35 on NSE days, else 5 min | Evening MCX supervision, square-off and exit-watchdog steps run every **5 min** (scratch #3) | 15 s while **any active market** is in session (± lead and trail) | S |
| Alert worker gate | `src/execution/alertWorker.ts:125-128,566-569`; `bootstrap.ts:375` | `isTradingDay` = the NSE calendar for every symbol | An MCX alert on an NSE holiday with the MCX evening open SKIPs `outside_hours`. An NSE trading day on which MCX is shut would let MCX through | The calendar of the **symbol's** market | S |
| Engine hours | `src/engine/decide.ts:169-182` | `tradingStart` (09:15) … `min(tradingEnd 15:15, futLastEntry)` for every future | **No MCX entry after 15:15**, and none from 09:00 to 09:15 | MCX uses `market.entryWindow` computed by the caller (§4.3). EQ and NFO stay byte-identical | S |
| Engine expiry cut-off | `src/engine/decide.ts:184-192`; `types.ts:205` | One `futExpiryCutoff` HH:MM, NSE-timed | A 14:30 cut-off means nothing on MCX, and A8's tender period is not modelled | A per-market cut-off, plus a new `tender_period` gate (§4.3) | S |
| Square-off segments | `src/execution/squareOff.ts:113,137,282-289` | Segments `["EQ","FUT"]`; FUT = `inst_kind = 'FUT'` | **MCX MIS is squared off at 15:10** (NFO time). Live, after 15:14 it goes to the "missed" branch: P1 `squareoff_missed` daily, and `ensureStopAfterSquareOff` | Segments per market and group: `EQ`, `NFO`, `MCX_NONAGRI` (agri later). `openMis` filters by exchange (§4.5) | M |
| Angel deadlines | `src/execution/eodTimes.ts:18-24,49-55,91-100,115-140` | EQ 15:10; FUT 15:15 (the block) and Angel's 15:20; a 60 s margin; `latestSquareOffTime(EQ\|FUT)` | No MCX deadline. `validateEodOrder` caps every futures square-off at 15:13 | A per-market, per-date deadline table (A5, DST); `latestSquareOffTime(market, date)` | S |
| Entry block | `src/execution/eodTimes.ts:64-67`; `squareOff.ts:221`; `supervisor.ts:501-504`; `exitWatchdog.ts:109` | SmartAPI's 15:15–15:20 block applies to everything | The exit watchdog skips **all live work** 15:15–15:20, MCX included; the missed branch skips MCX stops at 15:15 | `profile.entryBlock(date)` per **position** market. MCX: none until A5 says otherwise | S |
| Feed watchdog | `src/broker/feedManager.ts:56-64,284-293`; `bootstrap.ts:401-410` | One `marketOpen()` (the NSE window) and one `marketOpenAt` (the NSE open) | Idle after 15:30 → **a dead MCX feed in the evening is never detected**. Union hours would instead page `ltp_symbol_stale` for every quiet NSE token in the evening | Judge each subscription only while **its** market is in session; reconnect when at least one in-session subscription is silent (§4.5) | M |
| Session manager | `src/broker/sessionManager.ts:47-51,112-114,315-327` | `isTradingDay` NSE; `dayEndAt` 15:30 (no auto-mint or `no_session` P1 after it); `noSessionAlertAt` 09:10 | An MCX-only day (NSE holiday) gets no auto-mint. A restart at 18:00 with no session does not auto-mint (re-mints still run) | `isTradingDay` = any active market; `dayEnd` = the latest active close; the alert at the earliest active open (08:55 with MCX) | S |
| Recorder | `src/config.ts:82`; `observability/tickRecorder.ts:61-66`; `recorders.ts:50-80`; `broker/futuresContracts.ts:60-68,94-111` | Window 09:00–15:45, NSE weekdays; NFO FUTIDX and the NIFTY spot only; exchangeType 2 hard-coded | No MCX ticks are recorded, and no backtest data accumulates | Per-market windows; extract MCX FUTCOM (exchangeType 5) for the configured underlyings | S |
| Canary | `src/canary/canary.ts:20,89-97,112-113,165-205` | 09:20–15:00 on NSE days; NFO's 1.0–1.9% offset (LPP); NFO lot cap 1000 units | Cannot run an MCX canary | An `--exchange MCX` mode: an MCX window, an MCX price band (A9), an MCX lot sanity check | S |
| Paper DAY lapse | `src/broker/paper.ts:58-62,96,266-280`; `repositories.ts:2558-2565`; `eodTimes.ts:31-38` | Lapses at the NFO close (15:30 → 15:45 from 7 Dec 2026); the SQL is `exchange = 'NFO'` | MCX DAY orders must lapse at the MCX close (A1/A2), not 15:45 | `listExpiredDay(market, closeOf(date, group))` | S |
| "After close" booking | `src/execution/supervisor.ts:404-405,577` | Flat MIS row after `min(squareOffAt FUT, tradingEnd)` → `eod`, else `manual` | A flat MCX row at 16:00–23:00 is labelled `eod` (wrong label in reports; no lockout difference) | `afterClose` per market | S |

### 3.2 IST day boundaries and the jobs pinned to clock times

The evening session ends by 23:55, inside the IST date, so `day_state` (capital confirmation, the daily halt, the lockout) keeps working as long as the calendar asserts every close ≤ 23:59. The jobs pinned to clock times are another matter.

| Job | file:line | Time | MCX impact | Fix | Effort |
|---|---|---|---|---|---|
| P&L day attribution | `src/execution/orderManager.ts:3357` (`today()`), used at every close commit (2623–2665) | IST date **when booked** | Angel's RMS square-off at about 23:30 (A5), booked after 00:00 (process down, book unreadable) → the loss counts against **tomorrow's** daily-loss halt and lockout | Book to the exit's trading date (the fill's exchange time; else the session it fell in). Rare, but a money-correctness bug | S |
| Morning capital confirmation | `src/server/capital.ts`; R4's capital page at 09:10 (v2-r4) | Before 09:15 | MCX opens 09:00: an unconfirmed day SKIPs `capital_not_confirmed` for MCX from 09:00 to 09:10 | Page at the earliest active open (08:55) | S |
| Scrip refresh | `index.ts:224-260`; `config.ts:145` | 08:30 on NSE days | On an MCX-only day it does not run (the master is a day old). The MCX open (09:00) is after 08:30, so the time is fine | `isTradingDay` = any active market | S |
| Auto-mint | `config.ts:137`; `sessionManager.ts:319` | 08:45 | Before 09:00, fine; blocked on MCX-only days (above) | Same as above | — |
| `no_session` P1 | `config.ts:143`; `sessionManager.ts:326` | 09:10 | After the MCX open | The earliest active open − 5 min | S |
| Margin refresh | `bootstrap.ts:437-446`; `marginCache.ts:148-159` | Every 5 min while a session is usable | Fine in the evening. It keeps calling Angel after 23:55 until the JWT dies (wasteful) | Gate on "any active market in session" | S |
| R4 digest | `v2-r4/src/notify/digest.ts:1`; `v2-r4/src/config.ts:242` | 15:45 on NSE days | The day is not over: MCX keeps trading 8 more hours; MCX-only days get no digest | A second, MCX day-end digest after the MCX square-off, or one digest the next morning (decision P6) | S |
| R4 trace prune | `v2-r4/src/observability/maintenance.ts:59-60` | 16:00, market window 09:00–16:00 | A large DELETE inside the MCX session (latency on the hot path) | Run after the latest active close (00:15) | S |
| R5 backup | `v2-r5/deploy/systemd/bastrade-backup.timer:9-10` | 16:10 and 08:15 | 16:10 is mid-session | 00:15 and 08:15 on days with MCX enabled | S |
| R5 restore drill | `v2-r5/deploy/systemd/bastrade-restore-drill.timer:6` | 17:00 on the 1st | Mid-session | 00:30 | S |
| R5 deploy guard | `v2-r5/scripts/ops/lib/marketGuard.ts:1-12` | 08:40–15:40 on NSE days | Deploys allowed during the MCX evening, mid-position | The union of active markets (08:25–00:05), or the "MCX flat and disarmed" exception (§4.9) | S |
| apt upgrades | `v2-r5/deploy/host/apt-daily-upgrade.timer.override.conf` | Weekends 16:30 | MCX is shut on weekends, so this is fine | — | — |

### 3.3 Instrument identity

| Area | file:line | Assumption today | What breaks with MCX | Fix | Effort |
|---|---|---|---|---|---|
| Exchange enum | `src/engine/types.ts:18`; `supervisor.ts:78` | `"NSE" \| "BSE" \| "NFO"` | No MCX | Add `"MCX"` | S |
| Resolver | `src/broker/instruments.ts:145,177,187-235` | Equity rows on NSE/BSE; derivatives only `exch_seg === "NFO"` + FUTIDX | MCX FUTCOM rows are **dropped silently** (scratch #1) | An MCX branch: FUTCOM only (never MCX FUTIDX / OPTFUT), the same expiry / lot / tick validation, `freezeQty` | S |
| `resolveFuture` key | `src/broker/instruments.ts:194,231-233,255-275` | `futuresByUnderlying` keyed by the **name** only | Exchange-blind: a future name clash between NFO and MCX would merge contracts | Key by `(exchange, underlying)`; `resolveFuture(underlying, date, rollDays, { exchange, calendar })` | S |
| Roll-day calendar | `src/broker/instruments.ts:162-175,266` | Trading days to expiry counted on the NSE calendar | MCX roll and tender counts are wrong on MCX/NSE holiday mismatches | Use the market's calendar | S |
| Snapshot | `src/engine/types.ts:29-40`; `instruments.ts:111-124` | `lotSize` = units per lot; P&L in price × units | No multiplier, quantity unit or session group | Add `multiplier?`, `qtyUnit?`, `sessionGroup?`, `instrumentType?` (§4.1) | S |
| Stored snapshot | `src/store/repositories.ts:584,590-615`; `schema.sql:117-127` | `INST_EXCHANGES` = NSE/BSE/NFO | An MCX FUT row **throws** on `getById` (scratch #8) | Add MCX; new `inst_*` columns; migrations | S |
| Feed exchangeType | `src/broker/feedPlan.ts:24-25`; `feed.ts:48,57-58` | `{NSE:1, NFO:2, BSE:3}` | MCX has no exchangeType → `addKey` skips it | Add `MCX: 5` (A4) | S |
| Held contracts in the feed plan | `src/broker/feedPlan.ts:132-136`; `bootstrap.ts:800-812` | Held `NFO` → key label; otherwise equity by symbol; an unknown exchange is skipped | **A held MCX position gets no price** (scratch #5). With no snapshot, the bootstrap fallback resolves the alert symbol as NSE equity (a config named `SILVER` would subscribe the NSE ETF) | Derivative exchanges → key label | S |
| Feed labels | `feedPlan.ts:31-34`; `orderManager.ts:2879,3307`; `paper.ts:99,460-462` | `feedLabel` is generic `${exchange}:${token}`, but paper's regex and the query are NFO-only | Paper never matches `MCX:<token>` ticks to orders | Label regex `^(NFO\|MCX):(\d+)$`; `listOpenByKey(exchange, token)` | S |
| Broker row → our symbol | `src/broker/angel.ts:464,505-513,547,587` | `viewSymbol` maps NFO rows to our position by token; others keep `symbolname` | **§1 item 3:** the supervisor sees the live MCX position as flat and cancels its legs | Map every derivative exchange by `(exchange, token)` | S |
| Broker row key | `src/broker/angel.ts:650-653` | `rowKey` only for NSE/BSE/NFO | No instrument on MCX positions, orders or trades → orphan matching by symbol only | Add MCX | S |
| Paper instrument on rows | `src/broker/paper.ts:381,401` | Paper positions and orders carry a key only for NFO / NSE / BSE | Paper MCX rows lose their key | Add MCX | S |
| Scrip refresh validation | `src/broker/scripMasterRefresh.ts:58,85,183,228-236,282,290-294`; `index.ts:47,215-216,246-250` | `TRADED_EXCHANGES = ["NSE","NFO"]`; a FUTIDX count baseline; `requiredFutures` by underlying | A new master that lost every MCX row would be accepted; `requiredFutures` is exchange-blind | Add `"MCX"`; a FUTCOM count baseline (≥ 90% of the previous); `requiredFutures` with the exchange. **The 23a91b2 lesson:** sim days must then carry an inert MCX FUTCOM row | S |
| Tick fallback | `src/broker/tick.ts:10`; `paper.ts:118,133,485` | 0.05 default; paper's equity tick is `tickSizeFor(symbol)` | An MCX order on the equity path would slip by ₹0.05 instead of ₹1 | The snapshot tick only; fail closed (as for NFO) | S |
| Symbol identity | `src/store/schema.sql:24-33`; `webhook.ts` | Alert ticker = config key; `underlying` | `GOLDM1!` works. `SILVER` collides between NSE equity and MCX as a bare key (an operator problem only) | The dashboard warns on a bare ticker that is also an NSE equity name | S |

### 3.4 Engine (`decide`, `futures.ts`, `futuresRisk.ts`, `side.ts`)

| Area | file:line | Assumption today | What breaks with MCX | Fix | Effort |
|---|---|---|---|---|---|
| Contract check | `src/engine/futures.ts:133-146` (139) | `exchange === "NFO"` | Every MCX entry → `contract_unresolved` (scratch #2) | `exchange === symbolConfig.exchange ?? "NFO"`; MCX also needs `multiplier > 0` and `tradingDaysToExpiry` | S |
| Sizing | `src/engine/futures.ts:200-226` | `units = lots × lotSize`; `notional = units × ltp`; `lotNotional = lotSize × ltp`; risk = `units × perUnit` | ₹ off by the multiplier: GOLD ×1/100, GOLDM ×10, ZINC ×1/1000 (A7) | `valueUnits = units × multiplier`; notional, lot notional and risk scale by it. multiplier 1 → byte-identical | S |
| Margin plausibility | `src/engine/futures.ts:36,232-240` | Margin per lot is 5%–100% of `lotSize × ltp` | **An accidental guard:** live GOLD / GOLDM / ZINC margins fail it (closed). The **paper fallback** margin (`marginCache.ts:101`, `lotSize × ltp × 15%`) is self-consistent, so it **passes**, and paper then sizes and books with the wrong ₹ | Use `lotSize × multiplier × ltp`, and the same in the fallback | S |
| Open notional / risk | `src/engine/futuresRisk.ts:59-64,73-78`; `futures.ts:243-247` | `qty × entryPrice`; `qty × \|entry − stop\|` | Open MCX positions are mis-valued in the leverage cap and the daily risk budget | `OpenPosition.multiplier`; `positionsRepo.getActive` populates it | S |
| P&L | `src/engine/side.ts:135`; callers `orderManager.ts:1573-1574,2600-2601`; `backtest/futuresReplay.ts:558,746`; `backtest/replay.ts` | `(exit − entry) × qty` | Booked P&L, the daily halt and reports are off by the multiplier (scratch #7) | `realizedPnl(side, entry, exit, qty, multiplier = 1)`; every caller passes the snapshot's | S |
| Points exits | `src/engine/side.ts:39-128` | Points in price units, snapped to the snapshot tick | Correct in price space. Only the ₹ views need the multiplier | Unchanged; label points per commodity ("₹ per 10 g") | none |
| Lockout key | `src/engine/futures.ts:22-24`; `decide.ts:151-157`; `orderManager.ts:2857-2863` | `FUT:<underlying>` | GOLD and GOLDM are separate underlyings, so a GOLD stop-out does not lock GOLDM (the trader may expect it to). The key is exchange-blind | `lockoutKeyFor(exchange, group)`: NFO keeps `FUT:NIFTY` (no migration); MCX `MCX:<lockoutGroup>`, the group defaulting to the underlying (decision T2) | S |
| One position per underlying | `src/engine/decide.ts:198-204` | `(p.underlying ?? p.symbol) === underlying` | Exchange-blind (no clash today) | Compare `(exchange, lockoutGroup)` | S |
| Band reference | `src/engine/futures.ts:166-183`; `alertWorker.ts:274-285`; `feedPlan.ts:28-31,114-120` | `spot` = an NSE index token (NIFTY/BANKNIFTY); basis bound `futMaxBasisPct` default 2% (NSE LPP) | There is no MCX spot feed (the COMDTY rows are unverified as streamable). Front-month spreads can exceed 2% (crude near expiry; silver contango) | MCX allows `traded` \| `chart_contract`; `spot` → `band_ref_invalid`. A per-market basis bound (decision T6) | S |
| Expiry / tender | `src/engine/decide.ts:184-192`; `types.ts:205` | Only the contract's own expiry day matters | Physical delivery: new entries must avoid the tender window (A8) | `InstrumentContext.tradingDaysToExpiry` (the caller, from the MCX calendar) and `minRollDays` from the spec table. Gate `tender_period` when `tradingDaysToExpiry ≤ minRollDays`. Absent → fail closed for MCX | S |
| NRML | `src/engine/decide.ts:109-113`; `orderManager.ts:407` | NRML futures refused until F7 | None: keyed on `kind === "FUT"`, so it covers MCX automatically (one reason not to add a new kind) | Unchanged | none |
| Spec presence | (new) | — | An MCX underlying with no spec row has an unknown multiplier | SKIP `mcx_spec_unknown` (fail closed) | S |

### 3.5 Broker, paper, order policy, margin

| Area | file:line | Assumption today | What breaks with MCX | Fix | Effort |
|---|---|---|---|---|---|
| Live order checks | `src/broker/angel.ts:257-279` (267); `orderSpec.ts:44,62-108` | `if (inst.exchange === "NFO") assertNfoOrder(...)` | **An MCX order skips every check**: lot multiple, freeze, no-MARKET, SL-L side and gap | `assertDerivativeOrder(spec, profile, facts, prices)`: NFO byte-identical; MCX by its profile (A6, A9, A14) | S |
| Payload | `src/broker/angel.ts:281-295` | `exchange: inst.exchange`; `quantity: spec.qty`; producttype INTRADAY | Shape probably fine (`exchange: "MCX"`). **Quantity unit unknown** (A6) | `profile.qtyUnit`, canary-pinned; refuse MCX until it is set | S |
| Product mapping | `src/broker/angel.ts:62-95` | MIS ↔ INTRADAY etc. | Probably the same on MCX (A6 canary) | Unchanged | none |
| SL-L gap cap | `src/execution/orderManager.ts:3010-3023`; `orderPolicy.ts:205-207` | NFO: ≤ 2% (16448); equity: none | MCX gets no cap (fine if none exists; rejected if one does) | `profile.slLimitGapMaxPct` | S |
| Order policy | `src/execution/orderPolicy.ts:198-230,388`; `orderManager.ts:3306-3342` | `kindAwarePolicy(EQ, FUT)`; one set of `fut_*` buffers validated against NSE's LPP | MCX would use NFO's buffers and limits; the MCX band differs (A9) | Route FUT by exchange: `{NFO: futuresOrderPolicy(nfo), MCX: futuresOrderPolicy(mcx)}` with MCX buffer limits from its profile. LIMIT entry + SL-L stop until A9 says otherwise | S |
| Paper placement | `src/broker/paper.ts:49,174,197-264,317` | NFO → `placeNfo` (checks, snapshot tick, DAY validity); otherwise the equity path | MCX takes the **equity** path: no lot check, equity tick, never filled (labels) | `placeDerivative` for NFO \| MCX | S |
| Paper fill matching | `src/broker/paper.ts:99,460-462`; `repositories.ts:2535-2552` | `NFO_LABEL_RE`; `listOpen` excludes `exchange IS NOT 'NFO'` | **Paper MCX orders never fill** | Derivative label regex; `listOpen` excludes all derivative exchanges | S |
| Paper lapse | §3.1 | | | | |
| Margin source | `src/broker/marginCache.ts:44-52` | `qty: contract.lotSize` (NFO: one lot in units); the error text says "NFO:" | If MCX quantity is in lots (A6), the batch asks for 100 lots of GOLDM → implausible → fails closed | One lot in `profile.qtyUnit` | S |
| Margin fallback | `src/broker/marginCache.ts:94-102` | `lotSize × ltp × pct` | Wrong ₹ for MCX, and self-consistent with the wrong plausibility check (§3.4) | `lotSize × multiplier × ltp × pct` | S |
| Margin budget | `src/execution/alertWorker.ts:296-303`; `day_state.fut_margin_budget` | One futures margin budget, confirmed each morning | NFO and MCX share it (one Angel account, A11) | Shared by default; an optional MCX budget (decision T7) | S |
| Order updates | `src/broker/orderUpdates.ts` | Keyed by order id / ordertag | Unaffected, if the ordertag is accepted and echoed on MCX (A-canary) | Canary item | none |

### 3.6 Watchdogs and the supervisor

| Area | file:line | Assumption today | What breaks with MCX | Fix | Effort |
|---|---|---|---|---|---|
| Matching held vs broker | `src/execution/supervisor.ts:634-643`; `angel.ts:505-513` | `positionNet(symbol)`; NFO symbol mapped by token | §1 item 3 (legs cancelled, row closed) | M2 mapping; a drill: a live MCX position at the broker is never booked flat | S |
| Orphan type | `src/execution/supervisor.ts:70-79` | `instrument?: NSE\|BSE\|NFO` | An MCX orphan has no key → flattened by symbol (impossible) | Add MCX | S |
| Windows, cadence | §3.1 | | | | |
| Square-off | §3.1 | | | | |
| Exit watchdog | `src/execution/exitWatchdog.ts:103-118` | `blocked = inSmartApiEntryBlock(now)` for the whole lane | MCX gap-through and reprice are paused 15:15–15:20 for no reason (if A5 says MCX has no block) | `blocked` per position, from its profile | S |
| Expiring carry | `src/execution/squareOff.ts:291-301` | NRML on an expiring NFO contract → P1 | NRML is refused, so only the exchange filter is needed | Filter by exchange | S |
| Calendar coverage P1 | `src/execution/squareOff.ts:303-313` | NSE `coverageWarning` | MCX holiday data runs out silently | One warning per active calendar | S |

### 3.7 Costs and backtest

| Area | file:line | Assumption today | What breaks with MCX | Fix | Effort |
|---|---|---|---|---|---|
| Cost schedule | `src/backtest/costs.ts:90-102` (equity), `164-279` (futures: STT 0.05% sell, NSE ₹182.99/cr + IPFT) | `tradeCost("EQ"\|"FUT", …)`, value = price × qty | MCX has CTT not STT (agri exempt), MCX transaction charges, a different stamp rate (A10); value needs the multiplier | `tradeCost({kind, exchange, group}, …)`: a dated MCX schedule; value = price × qty × multiplier | M |
| Futures replay | `src/backtest/futuresReplay.ts:15-16,41,147-151,215,225,341-343,558,639-647,746` | NFO hard-coded; NSE calendar; MIS square-off at `futSquareOffTime` (else `tradingEnd`); margin `marginPct × lotSize × LTP`; P&L without multiplier | Wrong exchange, calendar, square-off time, margin and P&L | Market-aware: the MCX calendar and square-off, the multiplier, the snapshot's exchange | M |
| Contract resolver | `src/backtest/contractResolver.ts:20,33-36,83` | `exchange: "NFO"`, FUTIDX | No MCX contracts | Exchange-parametrised | S |
| Futures calendar | `src/backtest/futuresCalendar.ts:12-28` | Re-exports the NSE calendar | Same as above | Take a `MarketCalendar` | S |
| Multi-day replay | `src/backtest/multiday.ts:116-131` | Independent IST days | **Holds:** an MCX session (09:00–23:55) sits inside one IST date, and also inside one UTC date (23:55 IST = 18:25 UTC) | Unchanged; assert bars ≤ the session close | none |
| Candles | `src/broker/candles.ts:44,120-127` | Equity by symbol; NFO by contract | `exchange: "MCX"` is presumably accepted; expired-contract history is unknown | By contract with `exchange: "MCX"`; start recording now (M0) | S |
| Runner / report | `scripts/backtest-run.ts`; `futuresRun.ts:274`; `futuresReport.ts` | "index futures (NFO FUTIDX)" | Wrong label and config statement | State the exchange, commodity, multiplier, session and square-off ("results include config") | S |

### 3.8 Sim and testing

| Area | file:line | Assumption today | What breaks with MCX | Fix | Effort |
|---|---|---|---|---|---|
| Sim exchangeType | `src/sim/angelSim.ts:36,156-159,409` | `{NSE:1, NFO:2, BSE:3}`; unknown → `?? 1` | MCX ticks would go out as exchangeType 1, and **117 tokens collide with NSE** | Add `MCX: 5`; an unknown exchange throws | S |
| Sim session | `src/sim/angelSim.ts:52-58,145-146,162-163,582,635-642,686` | One continuous session 09:15–15:30, a pre-open 09:00–09:08 | No MCX matching after 15:30 | Sessions per exchange (MCX 09:00 to 23:30/23:55; a holiday evening from 17:00) | M |
| Sim price key | `src/sim/angelSim.ts:564-568`; `mockSmartApi.ts:158,238,305-307,338` | `exchange === "NFO"` → tradingsymbol, else symbolname | MCX orders are keyed by `GOLDM` (shared across expiries) | Derivative exchanges → tradingsymbol | S |
| Sim scrip rows | `src/sim/world.ts:38,145,160-205` | `nfo` symbols get FUTIDX rows; an inert FUTIDX row on equity-only days | No MCX rows; the refresh validation (once MCX is traded) would refuse a master without FUTCOM | `mcx` symbols with FUTCOM rows (lotsize in commodity units, tick in paise, freeze); an inert FUTCOM row when MCX is traded | S |
| Invariants | `src/sim/invariants.ts:45` | `exchange === "NFO"` → match by key | MCX matched by symbol | Derivative exchanges | S |
| Golden day | `src/sim/goldenFutures.ts`; `golden.ts` | One NSE day, 09:00–15:30 | No evening, DST or holiday-evening coverage | Three MCX golden days (§4.7) | L |

### 3.9 Dashboard (`web/`)

| Area | file:line | Assumption today | What breaks with MCX | Fix | Effort |
|---|---|---|---|---|---|
| Symbol form | `web/app/components/symbols/symbol-edit-dialog.tsx:1-12,46,107,115,131-148` | `kind: EQ\|FUT`; "index"; spot only for NIFTY/BANKNIFTY; points are "index points" | No market choice; wrong wording; MCX spot allowed | A market selector (NSE equity / NSE index future / MCX commodity); commodity list from the spec table; no spot; points "₹ per 10 g" etc.; roll days ≥ `minRollDays` | M |
| Hints | `web/app/components/symbols/futures-hints.tsx:49-119`; `web/app/lib/futures.ts:14-80` | "N units"; stop ₹ = points × lotSize × lots | "100 units" of GOLDM means grams; the ₹ hints are off by the multiplier | Show "1 lot = 100 g · ₹10 per ₹1 move · ₹10 per tick"; multiply every ₹ | S |
| Underlyings list | `web/app/lib/futures.ts:84-89` | `UNDERLYINGS` = 4 NSE indices | — | A list per market | S |
| Day-end card | `web/app/components/settings/day-end-card.tsx:3-4,18,62-63,115-123`; `web/app/lib/futures.ts:212-236` | EQ 15:08, FUT 15:13 caps; Angel 15:10 / 15:20 text | No MCX times | An MCX section: last entry and our square-off, with today's Angel deadline (DST) shown and validated server-side | S |
| Futures settings | `web/app/lib/futures.ts:102-160` | One set of `fut_*` fields, "NSE caps it below 2%" | MCX buffers and basis differ | An MCX group in the market settings (§4.1) | S |
| Lockout label | `web/app/lib/futures.ts:266-275`; `trader-labels.ts:43` | `FUT:` prefix = "index" | An `MCX:` key reads as a symbol | Parse `MCX:`; "this commodity" wording | S |
| Positions / reports | `web/app/components/positions/positions-view.tsx`; `reports/futures-report.tsx`; `repositories.ts:1305-1383` (exposure `entry × qty` at 1354) | ₹ = price × qty | Exposure and ₹ views off by the multiplier | A market badge; multiply the ₹ views; filter by market | S |
| Health panel | `web/app/components/home/health-panel.tsx:45` | "before 09:15"; one feed state | No per-market state | Sessions now ("NSE closed · MCX open until 23:30"); feed staleness per market | S |
| Reason labels | `web/app/lib/trader-labels.ts`; `web/app/lib/latency.ts` | F2 reasons | New reasons unlabelled | Labels for `tender_period`, `mcx_spec_unknown` | S |
| Server API | `src/server/dashboard.ts:88-190,250,539-543`; `futuresSettings.ts:72`; `futuresView.ts:147,252-288` | `kind FUT`; NFO deadlines; the quote API resolves on the NSE calendar with the NSE spot | No exchange field; wrong caps; MCX quotes fail | Validate `exchange`; MCX underlying in the spec table; MIS only; no spot; MCX deadlines; market-aware quote | M |

### 3.10 Settings and storage

| Area | file:line | Today | Change | Effort |
|---|---|---|---|---|
| `symbols` | `src/store/schema.sql:24-33` | kind, underlying, lots, exit_mode, band_ref, roll_days | **+ `exchange`** (NULL = NFO for FUT), **+ `lockout_group`** (NULL = underlying) | S |
| `settings` | `src/store/schema.sql:42-78` | `trading_start/end`, the `fut_*` set, `last_entry_time`, `square_off_time`, `fut_square_off_time` | **A new `market_settings` table keyed by market** (§4.1) instead of 10 more columns; NFO keeps its `fut_*` columns (no migration of live data) | S |
| `positions` | `src/store/schema.sql:117-127` | `inst_*` snapshot | **+ `inst_multiplier`, `inst_qty_unit`, `inst_session_group`, `inst_instrument_type`**; `inst_exchange` may be `MCX` | S |
| `eod_run` | `src/store/schema.sql:381-391` | `segment` TEXT, no CHECK | New segment values (`NFO`, `MCX_NONAGRI`); the existing `FUT` rows mean NFO | S |
| `day_state` | `schema.sql:199` | `fut_margin_budget` | Optional `mcx_margin_budget` (decision T7) | S |
| Migrations | `src/store/db.ts:24-65` | Additive list | Add the rows; defaults keep EQ / NFO behaviour | S |
| API validation | §3.9 Server API | | | |

### 3.11 Operations

See §3.2 for the jobs pinned to clock times, and §4.9 for the design.

---

## 4. Proposed design

### 4.1 Data model

**Recommendation: `kind: "FUT"` + `exchange: "NFO" | "MCX"` + an exchange profile + a commodity spec table. No new kind.**

| | `kind: "FUT"` + `exchange` (recommended) | New kind `COMM` |
|---|---|---|
| The 82 `FUT` kind checks (margin gates, NRML refusal, entry TTL, futures policy, `inst_kind = 'FUT'` SQL) | Correct for MCX as they stand | Every one needs `\|\| COMM`. `inst_kind IS NOT 'FUT'` (`squareOff.ts:283`) **fails open**: MCX squared off at the *equity* time, and could reach equity paths |
| The 84 `NFO` literals | The audit list: each becomes an exchange-profile lookup | Same work, plus the above |
| What actually differs | Calendar, multiplier, order rules, costs: all per exchange or commodity group | Same; the kind adds nothing |

**Exchange profile** (static, in code; one per derivative exchange):

```ts
interface DerivativeExchangeProfile {
  exchange: "NFO" | "MCX";
  wsExchangeType: 2 | 5;                         // A4
  qtyUnit: "units" | "lots" | null;              // A6: null = unknown → orders refused
  allowedKinds: readonly OrderKind[];            // NFO: LIMIT, STOPLOSS_LIMIT; MCX: same until A9
  slLimitGapMaxPct: number | null;               // NFO 2 (error 16448); MCX: A9
  limitBandPct: number | null;                   // NFO LPP 2; MCX: A9 (bounds the policy buffers)
  entryBlock(date: string): { from: string; to: string } | null;   // NFO 15:15–15:20; MCX: A5
  autoSquareOff(date: string, group: SessionGroup): string;         // NFO 15:20; MCX: A5 (DST)
}
```

**MCX contract-spec table** (static, dated, every row sourced; a missing row → `mcx_spec_unknown`):

```ts
interface McxSpec {
  underlying: string;           // "GOLDM"
  group: "MCX_NONAGRI";         // agri out of scope v1
  priceUnit: string;            // "10 g"     (for labels)
  lotUnit: string;              // "100 g"
  pointValuePerLot: number;     // ₹ per 1.0 price move per lot (A7): GOLDM 10
  physical: boolean;            // delivery-settled (A8)
  minRollDays: number;          // trading days before expiry: no entry at or inside this (tender buffer)
  source: string;               // circular / spec page + date
}
```

**The multiplier.** A position's `qty` is always **the quantity Angel's order and `netqty` use** (keeping the supervisor's matching exact). The snapshot stores:
- `multiplier` = ₹ per 1.0 price move per qty unit = `pointValuePerLot / (qtyUnit === "lots" ? 1 : lotSize)`.
  - GOLDM with units: 10 / 100 = **0.1**.
  - GOLD: 100 / 1 = **100**.
  - ZINC: 5000 / 5 = **1000**.
  - CRUDEOIL: 100 / 100 = **1**.
  - NSE and NFO: absent = **1**, so every existing path is byte-identical.
- P&L = (exit − entry) × qty × multiplier, rounded to paise.

**Cross-checks** that keep the multiplier honest (all fail closed):
- Margin plausibility on `lotSize × multiplier × ltp`.
- At the canary: Angel's position-book multiplier fields, if present, and the contract note's ₹ P&L.
- A unit test that pins every spec row against the real scrip master's `lotsize`.

**Columns:**

| Table | New column | Default | Meaning |
|---|---|---|---|
| `symbols` | `exchange` | NULL (= NFO for FUT) | `NFO` \| `MCX` |
| | `lockout_group` | NULL (= underlying) | MCX: e.g. `GOLD` for both GOLD and GOLDM (decision T2) |
| `positions` | `inst_multiplier` | NULL (= 1) | ₹ per price point per qty unit |
| | `inst_qty_unit` | NULL (= units) | `units` \| `lots` |
| | `inst_session_group` | NULL | `MCX_NONAGRI` (picks the calendar, square-off and deadline) |
| | `inst_instrument_type` | NULL | `FUTIDX` \| `FUTCOM` |
| `market_settings` (new) | `market` (PK) | — | `MCX` (NFO may move here later) |
| | `enabled` | 0 | **A per-market arm switch** (MCX off until the trader turns it on; decision T9) |
| | `entry_start`, `last_entry`, `square_off_time` | NULL | HH:MM per group (`MCX_NONAGRI`); NULL = not configured → `futures_not_configured` |
| | `entry_limit_buffer_pct`, `exit_limit_buffer_pct`, `stop_limit_gap_pct` | NULL | Validated against the profile |
| | `max_basis_pct` | NULL | Band-reference basis bound |
| | `trade_holiday_sessions` | 0 | Trade MCX sessions on NSE holidays (decision T8) |

**Engine types (additive):**
- `InstrumentExchange += "MCX"`.
- `ContractSnapshot.multiplier?`, `qtyUnit?`, `sessionGroup?`, `instrumentType?`.
- `InstrumentContext.tradingDaysToExpiry?` (required for MCX).
- `SymbolConfig.exchange?`, `lockoutGroup?`.
- `OpenPosition.multiplier?`, `exchange?`.
- `MarketContext.entryWindow?: { from: string; to: string }` (required for MCX).
- `SkipReason += "tender_period" | "mcx_spec_unknown" | "market_disarmed"`.

### 4.2 Per-market trading calendars: a first-class concept

```ts
// src/util/markets.ts — pure, no clock, no I/O
type MarketId = "NSE" | "NFO" | "MCX";
type SessionGroup = "NSE_CM" | "NSE_FO" | "MCX_NONAGRI" | "MCX_AGRI";   // agri reserved
interface SessionWindow { open: string; close: string }               // IST HH:MM; close ≤ "23:59" (asserted)

interface MarketCalendar {
  readonly market: MarketId;
  isTradingDay(date: string, group?: SessionGroup): boolean;           // at least one session
  sessions(date: string, group?: SessionGroup): readonly SessionWindow[];  // 0, 1 or 2
  inSession(at: Date, group?: SessionGroup): boolean;
  openOf(date: string, group?: SessionGroup): string | null;           // first open
  closeOf(date: string, group?: SessionGroup): string | null;          // last close
  tradingDaysToExpiry(date: string, expiry: string): number;
  nextTradingDay(date: string): string; previousTradingDay(date: string): string;
  readonly completeUntil: string;
  coverageWarning(today: string, withinDays?: number): { completeUntil: string; daysLeft: number } | null;
}
```

**NSE / NFO.**
- Today's `TradingCalendar`, behind the interface, with no behaviour change.
- NFO is the same calendar with the F&O close (`nfoCloseTime`: 15:30, then 15:45 from 7 Dec 2026).
- The R3b golden rule applies: every existing calendar test passes unmodified.

**MCX:**
- **Holidays per session half.** Each entry is `{ date, name, morning: "open" | "closed", evening: "open" | "closed", confirmed, source }`. The morning is 09:00–17:00 and the evening 17:00–close (A3). Env overrides follow the NSE pattern (`MCX_HOLIDAYS` with an `:M` / `:E` suffix, `MCX_CALENDAR_COMPLETE_UNTIL`).
- **DST periods.** An explicit table `{ from, to, nonAgriClose: "23:30" | "23:55", source }` from MCX circulars. An algorithmic US-DST fallback (A2) is used only past the table, and it raises `coverageWarning`.
- **Groups.** `MCX_NONAGRI` runs from 09:00 to the DST close. `MCX_AGRI` (17:00 / 21:00, A1) is reserved, not built in v1.
- **Assertion:** no close after 23:59 (the IST day invariant, §1 item 7).

**`MarketClock`** is the process facade. It is built from the calendars plus the **active markets**: markets with an enabled symbol, or an open or pending position. It is re-evaluated each tick.

| Question | Consumers |
|---|---|
| `inSession(market, group, at)` (per row / per symbol) | supervisor `canActOn`, alert gate, square-off, exit watchdog block, paper lapse, feed staleness per subscription, `afterClose` |
| `anyActiveInSession(at)` (± lead/trail) | supervisor cadence, feed reconnect, margin refresh, recorder |
| `dayEnd(date)` = latest active close | session manager `dayEnd`, prune, backup, digest |
| `firstOpen(date)` = earliest active open | `no_session` P1, the capital page |
| `deployBlocked(at)` = union of active sessions widened by lead/trail | the R5 deploy guard |
| `squareOff(market, group, date, settings)` → `{at, deadline, entryBlock}` | the square-off watchdog, day-end validation |

**An MCX intraday day (IST), summer and winter** (A1, A5 placeholders):

| Time | What happens |
|---|---|
| 08:15 | Morning backup (R5) |
| 08:30 | Scrip refresh (any active market trading today) |
| 08:45 | Auto-mint |
| 08:55 | `no_session` P1; capital page (earliest active open − 5 min) |
| **09:00** | **MCX open.** MCX entries allowed from `entry_start` (cadence 15 s from 08:55) |
| 09:15 / 15:30 | NSE open / close. EQ square-off 15:00, NFO 15:10, NFO DAY lapse 15:45: **none of them touch MCX rows** |
| 15:45 | NSE digest (R4), if kept |
| ~23:00 / ~23:25 | **MCX last entry** (`last_entry`) |
| ~23:10 / ~23:35 | **Our MCX square-off** (`square_off_time` ≤ Angel's deadline − margin) |
| ~23:20 / ~23:45 | Angel's MCX auto square-off (A5): the deadline |
| **23:30 / 23:55** | **MCX close.** Paper MCX DAY orders lapse; MCX day-end digest |
| 00:00 | IST date rolls: `day_state`, lockout, `eod_run` |
| 00:15 | Trace prune, evening backup (moved) |

### 4.3 Engine (pure; the signature unchanged)

**Golden rule:** every existing engine test passes unmodified. An EQ or NFO symbol with no new fields decides byte-identically. Extend the F2 golden harness (`tests/unit/decide.futures.golden.test.ts`) with NFO cases that also carry `multiplier: 1` and `exchange: "NFO"` explicitly.

| Step | Change for an MCX symbol (`kind FUT`, `exchange MCX`) |
|---|---|
| 4c `futures_not_configured` | Plus: the MCX market settings are complete (entry start, last entry, square-off, buffers) |
| new `market_disarmed` | `market_settings.enabled` is off (after 4c, before 4e) |
| new `mcx_spec_unknown` | No `multiplier > 0` on the snapshot (the caller found no spec row) |
| 4e `contract_unresolved` | The exchange matches the config; `tradingDaysToExpiry` is present |
| 5, 9 lockout / one position | Key `MCX:<lockoutGroup>`; matched on (exchange, group) |
| 8 `outside_hours` | `now ∈ market.entryWindow` (the caller: `[max(open, entry_start), min(last_entry, close)]`, from the market calendar for today; a holiday evening gives `[17:00, …]`). **Absent → SKIP** (fail closed). `tradingStart` / `tradingEnd` are ignored for MCX |
| new `tender_period` | `tradingDaysToExpiry ≤ minRollDays` (bullion and base metals: physical delivery) |
| 8a `expiry_cutoff` | Implied by the tender gate (≥ 1 day); kept as a backstop |
| 12 band | `spot` → `band_ref_invalid`; the basis bound uses `market_settings.max_basis_pct` |
| 13 leverage gates | Every ₹ uses `valueUnits = units × multiplier`; open positions use their own multiplier |
| 14 PLACE | The intent carries the snapshot (with multiplier, qty unit and group). `qty` = the wire quantity (units or lots per A6) |

**Worked example** (illustrative prices; A7 specs):

| Contract | Example LTP | 1 lot (Angel qty) | ₹ per ₹1 move | 1% stop distance | ₹ at the stop |
|---|---|---|---|---|---|
| GOLDM | 1,30,000 per 10 g | 100 | 10 | ₹1,300 | ₹13,000 (current code: ₹1,30,000) |
| CRUDEOIL | 6,000 per bbl | 100 | 100 | ₹60 | ₹6,000 (unchanged) |
| ZINC | 280 per kg | 5 | 5,000 | ₹2.80 | ₹14,000 (current code: ₹14) |

### 4.4 Broker, paper, policy and margin

- **`assertDerivativeOrder(spec, profile, facts, prices)`** replaces `assertNfoOrder`, with NFO error codes and behaviour unchanged. MCX checks:
  - order kinds ∈ `profile.allowedKinds`;
  - a lot multiple in `profile.qtyUnit` (with `qtyUnit` null, every MCX order is refused: `MCX_QTY_UNIT_UNKNOWN`);
  - freeze (A14);
  - SL-L side, and the gap if `slLimitGapMaxPct` is set.
- **`AngelBroker`:**
  - `viewSymbol` and `rowKey` for every derivative exchange (the M2 must-fix);
  - `exchange: "MCX"` in payloads;
  - the profile check before sending.
- **`PaperBroker`:**
  - `placeDerivative` for NFO | MCX;
  - label regex `^(NFO|MCX):(\d+)$`;
  - `listOpen` excludes derivative exchanges;
  - lapse per (exchange, group) close;
  - snapshot tick;
  - instrument keys on rows.
- **Order policy:** `kindAwarePolicy(eq, fut)` becomes `segmentPolicy({ EQ: eq, NFO: futuresOrderPolicy(nfo), MCX: futuresOrderPolicy(mcx) })`.
  - The MCX buffers come from `market_settings`, validated against `profile.limitBandPct`.
  - It stays LIMIT entry + SL-L stop + LIMIT target + marketable-LIMIT flatten until the canary and A9 say otherwise.
  - `orderPolicy.ts` remains the only place order types are chosen.
- **Margin:**
  - The margin source sends one lot in `qtyUnit`.
  - The fallback uses `lotSize × multiplier × ltp × pct`.
  - The refresh runs while any active market is in session.
  - Contracts are keyed `exchange:token` (already).

### 4.5 Watchdogs and the time consumers

- **Supervisor:**
  - `canActOn(s, row)` = the row's market in session.
  - An orphan's market comes from its broker key.
  - A row without a snapshot (legacy equity) uses NSE.
  - The cadence is `MarketClock.anyActiveInSession`.
  - `afterClose(row)` comes from the row's market square-off.
- **Square-off watchdog:**
  - Segments come from `MarketClock`: `EQ`, `NFO` (stored as today's `FUT`, so existing `eod_run` rows keep their meaning), `MCX_NONAGRI`.
  - Each segment has its own `at` (`market_settings.square_off_time`), `deadline` (`profile.autoSquareOff(date, group)`) and `entryBlock`.
  - `openMis` filters on `COALESCE(inst_exchange,'NFO')` and the session group.
  - The P1 texts name the market.
- **Exit watchdog:** `blocked` is computed per position from its profile.
- **Feed manager:**
  - Each subscription carries `market` and `group`.
  - The stale-symbol and no-tick checks only count subscriptions whose market is in session.
  - `marketOpenAt` is per market.
  - The reconnect fires when at least one in-session subscription has been silent for `noTickReconnectMs`.
- **Session manager:**
  - `isTradingDay` = any active market;
  - `dayEnd` = `MarketClock.dayEnd(date)`;
  - the `no_session` P1 at `firstOpen − 5 min`.
- **Alert worker:** the gate uses the symbol's market calendar; `resolveFuture` uses the MCX calendar; the caller builds `entryWindow` and `tradingDaysToExpiry`.
- **P&L date:** close commits take the exit's trading date (§3.2 first row).

### 4.6 Costs and backtest

- **Costs:** `tradeCost({kind, exchange, group}, side, entry, exit, qty, multiplier, dates)`. An MCX schedule, dated with `effectiveFrom` like the futures one. Its rates are A10 and must be sourced in 09 before use. Every value is price × qty × multiplier.
- **Replay:** `futuresReplay` gets the market calendar, the market's square-off and the snapshot multiplier. Margin = `marginPct × lotSize × multiplier × LTP`.
- **Data:** record MCX ticks from M0. Candles come by contract with `exchange: "MCX"`. If expired-contract history is unavailable (unknown), the report says so.
- **Report:** states the exchange, commodity, spec row (multiplier source), session, square-off time and roll / tender days (the "results include the exact config" rule).

### 4.7 Sim and the MCX golden days

- **angel-sim:** exchangeType 5; sessions per exchange (and per DST date); MCX scrip rows; derivative price keys; an inert FUTCOM row when MCX is traded (the 23a91b2 lesson).
- **Three golden days.** The scenarios are the acceptance test for M5; the settings are the simulation's own, not the trader's.

**Day C (summer, close 23:30):**

| # | Scenario |
|---|---|
| C01 | 09:05 `GOLDM1!` BUY → target. The **MCX open precedes NSE's**; LIMIT entry, SL-L stop on the same contract; P&L in ₹ with multiplier 0.1 |
| C02 | 11:00 `CRUDEOIL1!` held through 15:00 / 15:10 / 15:45. **The EQ and NFO square-offs and the NFO lapse leave it alone**; target at 18:30 |
| C03 | 19:00 `GOLD1!` SELL → stop. Lockout `MCX:GOLD`; with `lockout_group = GOLD`, a 19:30 `GOLDM1!` alert SKIPs `stopped_out_today` |
| C04 | 20:00 the stop of an MCX position disappears at the broker. **The evening supervisor re-arms it** (it used to be read-only); a naked hold is flattened after `nakedMaxMs` |
| C05 | 20:30 an MCX token stops ticking → P1 `ltp_symbol_stale` for that token only (the quiet NSE tokens never page) |
| C06 | 22:50 `SILVERM1!` held → **our square-off at 23:10** → exit `eod`; no `squareoff_missed` |
| C07 | 23:15 an alert after `last_entry` → `outside_hours`; an alert on a contract inside `minRollDays` → `tender_period` |
| C08 | A restart at 21:00 → the boot pass acts on MCX rows; a restart at 23:40 → the RMS square-off is booked to **today** |
| C09 | A 1-lot `ZINC1!` round trip: ₹ P&L asserted with multiplier 1000 |

**Day D (winter, close 23:55):** C06 again with our square-off at 23:35 and Angel's deadline at its winter time. An entry at 23:30 is valid only if before `last_entry`.

**Day E (an NSE holiday with the MCX morning closed and the evening open):**
- A 11:00 MCX alert → `outside_hours`.
- A 17:30 entry trades (if `trade_holiday_sessions`).
- The supervisor acts in the evening although the NSE calendar says "holiday".
- An NSE alert all day → `outside_hours`.

**Drills to add:**
- a live MCX position at the broker is **never** booked flat or has its legs cancelled (§1 item 3);
- the MCX quantity-unit mismatch is refused;
- an unknown commodity → `mcx_spec_unknown`;
- the DST switch day;
- calendar coverage expiring;
- the evening session expires (A13) → re-mint;
- a token collision between MCX and NSE (the same token number, different prices).

### 4.8 Dashboard

- **Symbols:** a market selector, then:
  - commodity (from the spec table), lots, band reference (traded / near-month), exits in % or ₹ points;
  - roll days (≥ `minRollDays`, shown as "moves to the next contract N trading days before expiry");
  - lockout group.
- **Read-only figures:** contract and expiry; "1 lot = 100 g · ₹10 per ₹1 move · ₹10 per tick"; notional, margin per lot, ₹ at the stop.
- **Settings:**
  - an MCX card: arm switch, entry start, last entry, our square-off, with **today's Angel deadline** and DST shown;
  - holiday-evening trading, MCX order buffers, basis bound;
  - the margin budget (shared or separate).
- **Positions and reports:** a market badge; every ₹ figure multiplier-aware; a market filter; costs per market.
- **Health:** market sessions now; per-market feed health; calendar coverage per market.
- **Labels:** the new reasons, the `MCX:` lockout key, "contract" instead of "index".

### 4.9 Operations

- **Deploy guard** (decision P4). The recommended rule on days with MCX enabled: block the union of active sessions (08:25–00:05), **except** when MCX is disarmed (`market_settings.enabled = 0`) and no MCX position is open or pending. The R5 deploy script checks this through `/health/ready`.
  - Listen-first boot makes a restart a matter of seconds, but a restart with open MCX legs at 22:00 is exactly what the guard exists to prevent.
  - The `--emergency` override stays.
- **Backups and prune:** 00:15 (after the latest close) and 08:15. The restore drill at 00:30 on the 1st.
- **Digest:** keep the 15:45 NSE digest and add an MCX day-end digest after the MCX square-off; or move to one digest at 08:00 the next morning (decision P6).
- **Night pages:** P1s such as `squareoff_missed`, `naked_hold_escalation` and `ltp_symbol_stale` can now fire between 17:00 and 23:55. Telegram routing and quiet hours are decision P5. **Recommendation:** P1 always pages; P2 is held until morning.
- **VM:** no change (apt upgrades already run at weekends); the static IP is unchanged.

---

## 5. Build batches

House rules apply: TDD (tests first), separate test and fix commits, hermetic tests, one implementer plus one consolidated reviewer per batch. Batches touching `orderManager.ts`, `supervisor.ts`, `squareOff.ts`, `angel.ts` or `repositories.ts` run **one at a time and after R4 / R5 / OT merge** (`r4-impl`, `r5-impl` and `ot-impl` are in flight).

### M0 — Facts, recording, canary prep (no product code except the recorder; start now)

1. **Fold 09-mcx.md into §2:** settle A1–A15 with sources. The MCX holiday list for 2026 and 2027 (per session half); the DST periods; the contract specs (A7) with circulars.
2. **Angel questions:**
   - activation of the commodity segment;
   - **the quantity unit for orders, `netqty` and the margin API (A6)**;
   - algo MARKET / SL-M on MCX (A9);
   - the MCX intraday auto square-off times per group and DST, and any entry block (A5);
   - tender-period handling (A8);
   - session validity until 23:55 (A13);
   - the ordertag echo on MCX;
   - expired-contract candles.
3. **Recorder:** MCX FUTCOM ticks (exchangeType 5) for the candidate underlyings, an MCX window until the close (S).
4. **A trader one-pager:** the candidate contracts with ₹ per lot at a 1% stop (the multiplier table), the evening hours and the tender rule.

**Done when:** every A-row is confirmed or corrected with a source; the recorder captures MCX; the canary plan (M9) is written.
**Risk:** low. **Parallel with:** everything.

### M1 — Market calendars (pure; `src/util/*` + tests)

1. The `MarketCalendar` interface; the NSE / NFO adapter (no behaviour change; the R3b tests pass unmodified).
2. The MCX calendar: holidays per session half, DST periods + fallback, the `MCX_NONAGRI` group, env overrides, coverage, the ≤ 23:59 assertion.
3. `MarketClock`: active markets, the per-row and union queries, `squareOff(market, group, date)`, `deployBlocked`.

**Done when:** table tests cover a summer day, a winter day, the DST switch days, a morning-closed holiday, a fully closed holiday, a weekend, coverage expiry; the existing calendar suite is green unmodified.
**Risk:** medium (data correctness). **Parallel with:** M2, M3.

### M2 — Instrument identity (the identity seam: no MCX order can be sent yet)

1. `InstrumentExchange += MCX`; the resolver's MCX FUTCOM branch; `resolveFuture` keyed by (exchange, underlying) with a calendar option; `byKey`.
2. The spec table + profile (with `qtyUnit: null` until the canary); the snapshot with multiplier, qty unit, group, instrument type; `INST_EXCHANGES`; new columns + migrations.
3. **`viewSymbol` / `rowKey` for MCX** (live and paper), the orphan type, the feed plan's `EXCHANGE_TYPE.MCX = 5` and held contracts.
4. Scrip refresh: `TRADED_EXCHANGES += MCX`, the FUTCOM baseline, exchange-aware `requiredFutures`; the sim's inert FUTCOM row.

**Done when:**
- the suite is green with byte-identical EQ and NFO payloads;
- a test proves **a live MCX broker position is matched to its row by (exchange, token)**, never seen as flat;
- an MCX row round-trips `getById`;
- a pinned test checks each spec row's `lotsize` against a fixture taken from the real master.

**Risk:** medium (touches `angel.ts` and `repositories.ts`). **Serial** after OT.

### M3 — Engine (pure; `src/engine/*` + tests)

1. The multiplier through sizing, the margin plausibility check, open notional and risk, and `realizedPnl(…, multiplier = 1)`.
2. `exchange` in `contractResolved`; `entryWindow` for MCX; `tender_period`, `mcx_spec_unknown`, `market_disarmed`.
3. The exchange-aware lockout and one-position rule (the NFO `FUT:` key unchanged); band-reference rules; the per-market basis bound.
4. The golden harness extended (NFO with an explicit `multiplier: 1` / `exchange: NFO` is identical).

**Done when:** every new path is tested, the existing engine tests pass unmodified, and the §4.3 worked examples are asserted.
**Risk:** low. **Parallel with:** M1, M2 (after the M2 type shapes are agreed: a short types-first commit).

### M4 — Broker, paper, policy, margin, money paths

1. `assertDerivativeOrder` + the profile; MCX payloads; refuse MCX while `qtyUnit` is null.
2. Paper: `placeDerivative`, label regex, `listOpen` exclusion, lapse per market close, snapshot tick, keys on rows.
3. `segmentPolicy` (MCX buffers from `market_settings`); per-profile SL-L gap clamp in the order manager.
4. Margin source qty unit and fallback; **the multiplier in every P&L and exposure path** (order manager closes, supervisor external exits, reports exposure); P&L booked to the exit's trading date.

**Done when:** an end-to-end mock run passes: `GOLDM1!` alert → MCX LIMIT entry of 1 lot → SL-L + target on the same contract → close, with ₹ P&L = Δ × qty × multiplier.
**Risk:** high (the money paths). **Serial** after M2 and R4/R5/OT.

### M5 — The time-consumer rewiring (the cross-cutting batch)

1. Supervisor: `canActOn(row)`, cadence from `MarketClock`, `afterClose(row)`.
2. Square-off: market and group segments, per-market deadline and entry block, `openMis` by exchange, `eod_run` segment names.
3. Exit watchdog block per row; the feed watchdog per subscription market; the session manager's day end and first open; the alert-worker gate per symbol market; the margin refresh gated on active sessions.
4. Calendar coverage P1s per market; `/health` and `/api/metrics` with per-market session state.

**Done when:** a sim day with an MCX position held from 11:00 to 23:10 shows no square-off at 15:10, a 15 s cadence until 23:30, an evening re-arm, an evening stale-feed P1 for MCX only, our square-off before the deadline; and the existing golden day (equity + NFO) is unchanged.
**Risk:** **highest** (it touches every timer; an error either squares off too early or leaves the evening unsupervised). **Serial** after M1, M2, M4.

### M6 — Sim + MCX golden days

1. angel-sim: exchangeType 5, sessions per exchange and date, MCX rows, derivative price keys.
2. Golden days C, D, E (§4.7) and the new drills.

**Done when:** C, D and E pass with no human action beyond the morning confirm; the drills pass; the equity and NFO golden days are unchanged.
**This is milestone MCX-P:** non-agri intraday MCX on paper.
**Risk:** medium. **After** M5.

### M7 — Dashboard (`web/` only; once the M2/M4 API shapes are fixed)

The symbol form, hints, MCX settings card (with today's deadline), positions and reports with the multiplier, health per market, labels; server API validation.

**Done when:** Playwright covers creating an MCX symbol, the hints for GOLDM and ZINC, saving MCX times (a deadline violation refused), and viewing an MCX position.
**Risk:** low. **Parallel with:** M5, M6.

### M8 — Backtest and costs (after M3)

The MCX cost schedule (sourced A10); market-aware futures replay; contract resolver; a report with the full config.

**Done when:** a 1-month GOLDM (or CRUDEOIL) MIS report exists from recorded or Angel candles, stating its data source and costs.
**Risk:** low (data availability). **Parallel with:** M4–M7.

### M9 — Operations and live gating

1. R4: the MCX day-end digest (or the morning digest); the capital page at the first open; night-page routing.
2. R5: the deploy guard (union + "MCX flat and disarmed" exception); backup, prune and drill times.
3. Canary `--exchange MCX` (a 1-lot far LIMIT: place, modify, cancel; ₹0), which pins A6 (quantity unit), the payload, the ordertag echo, the order-update fields and `netqty`. It also reads the position-book multiplier fields if present. **Running it is Prince's action.**
4. Runbooks: the MCX evening, a DST switch, MCX holiday data refresh.

**Done when:** the guard and the jobs are tested; the canary has run and `profile.qtyUnit` is set from it (the only change that lets an MCX order leave the process).
**Risk:** medium. **Parallel with:** M6, M7.

### Sequence

```
now ─┬─ M0 (facts, recorder, Angel questions) ─────────────────────────────────┐
     ├─ M1 (calendars, pure) ─────────┐                                         │
     ├─ M3 (engine, pure) ────────────┤                                         │
     └─ (R4, R5, OT merge) → M2 → M4 → M5 → M6 [MCX-P: paper] → paper period → canary (M9) → MCX-L
                                  ├─ M7 (dashboard; after M2/M4 shapes)
                                  ├─ M8 (backtest; after M3)
                                  └─ M9 ops (parallel with M6/M7; canary needs M0 answers)
```

**Going live (MCX-L):**
- M0–M6 merged and the golden days passing;
- at least N paper trading days, including evenings, a DST-regime day if one falls in the window, and an MCX holiday evening if one falls in it;
- the M9 canary run;
- the trader's sign-off;
- 1 lot of one commodity first.

Carry-forward (NRML) on MCX stays behind F7 / F8, which must also handle MCX tender and delivery.

---

## 6. Decisions

### Prince

| # | Decision | Recommendation |
|---|---|---|
| P1 | The data model: `kind FUT` + `exchange`, or a new kind `COMM` | `FUT` + `exchange` (§4.1) |
| P2 | Activate the commodity segment on the trader's Angel account; confirm the algo undertaking covers MCX | Needed before any canary |
| P3 | Send the Angel questions (M0) and run the MCX canary (M9) | — |
| P4 | Deploy policy on MCX days: a union freeze (08:25–00:05), or allowed when MCX is flat and disarmed | Flat-and-disarmed exception, `--emergency` kept |
| P5 | Night pages (17:00–23:55): who gets them, and quiet hours | P1 always pages; P2 waits until morning |
| P6 | Digest: 15:45 + an MCX day-end digest, or one digest at 08:00 next morning | 15:45 + MCX day-end |
| P7 | Backup and prune move to 00:15 on MCX days | Yes |
| P8 | Sequencing: M1 / M3 now (pure, in parallel); M2 → M4 → M5 after R4 / R5 / OT | Yes |
| P9 | The MCX holiday and DST data source and owner (MCX circulars; yearly refresh, like NSE_HOLIDAYS) | Prince, with the coverage P1 |

### The trader (via Prince)

| # | Decision | Notes / default proposed |
|---|---|---|
| T1 | Which commodities, and lots each | Start with one mini contract (GOLDM or CRUDEOILM): small ₹ per tick |
| T2 | Lockout grouping: does a GOLD stop-out also lock GOLDM (same metal)? | Proposal: group by metal (`GOLD`, `SILVER`, `CRUDE`, `NATGAS`) |
| T3 | Trade the evening session at all, or mornings only (09:00–17:00)? | It changes every operational cost above |
| T4 | MCX entry start, last entry, our square-off (per DST regime) | Proposal: entries 09:15–22:45 (summer) / 23:10 (winter); square-off 15 min before Angel's deadline |
| T5 | Roll / tender buffer per commodity (`minRollDays`, roll days) | Proposal: physical contracts move to the next contract ≥ 5 trading days before expiry (A8 decides the floor) |
| T6 | Band reference and basis bound for MCX | `chart_contract` with `GOLDM1!`; basis 3% (crude near expiry can exceed 2%) |
| T7 | Margin budget: shared with NFO, or a separate MCX budget | Shared, with an optional MCX cap |
| T8 | Trade MCX sessions on NSE holidays (evening-only days)? | Default off (read-only, like NSE special sessions) until he opts in |
| T9 | A separate MCX arm switch (kill switch per market) | Yes: MCX starts disarmed |
| T10 | Exit mode per commodity: % or ₹ points (per 10 g, per bbl, …) | % first (simpler to explain) |
| T11 | Max-open cap and daily max-loss: shared across NSE + MCX (one IST day) | Shared |
| T12 | MCX order buffers and the reprice schedule (within the MCX band, A9) | After A9 |
| T13 | The paper period length before MCX-L, including evenings | ≥ 10 trading days |

---

## 7. Risks

1. **A wrong multiplier.** Every ₹ figure (P&L, risk at the stop, leverage cap, daily halt, costs) is off by 10–1000×. Mitigations: the sourced spec table, the plausibility gate on the true notional, a pinned master test, a canary P&L check against the contract note, and fail closed on an unknown commodity. **The paper fallback margin currently bypasses the accidental guard** (§3.4), so paper results would look plausible and be wrong.
2. **The supervisor booking a live MCX position flat** and cancelling its legs (§1 item 3). This is the highest severity, and it is why M2 lands before any MCX order can be sent (`qtyUnit: null` keeps MCX refused until the M9 canary).
3. **An unsupervised evening.** Until M5, nothing acts on an MCX row after 15:30, and the feed watchdog is blind. MCX must not be armed before M5 + M6.
4. **The quantity unit (A6).** Units vs lots wrong means 100× orders (GOLDM) or orders rejected. The profile refuses MCX until the canary pins it; the lot-multiple and freeze checks are the second line.
5. **Angel's MCX deadline and DST (A5, A2).** A wrong deadline means Angel's RMS squares off first (charged, unpriced), or our square-off runs inside a block. The deadline table is dated; the day-end card shows today's.
6. **The session or feed dying late evening (A13).** Re-mint runs at any hour (not gated by `dayEnd`), but a P1 at 23:00 needs someone awake.
7. **The tender / delivery period (A8).** Entering a physically settled contract in its tender window risks delivery obligations or a forced square-off by Angel. The `tender_period` gate and `minRollDays` make it fail closed.
8. **Calendar data (A3).** Half-day MCX holidays are easy to mistype. Mitigations: an explicit per-half table, coverage P1s, Day E.
9. **Token collisions** (117 MCX↔NSE/NFO tokens). Any token-only key is wrong; the sim's `?? 1` fallback hides it. Fix: every key is `exchange:token`; unknown exchanges throw.
10. **P&L across midnight.** A late booking lands in tomorrow's daily halt; fixed by booking to the exit's trading date.
11. **Operations friction.** The deploy window shrinks to the night on MCX days; the flat-and-disarmed exception keeps day work possible.
12. **Scope creep.** Agri (its own closes), MCX options (`OPTFUT`), MCX index futures (FUTIDX on MCX), carry-forward and NCDEX stay closed. `instrumentType` and `sessionGroup` stay closed enums.

---

## 8. Size estimate

| Batch | Tasks | Size | Notes |
|---|---|---|---|
| M0 | 3–4 | S (code) | Mostly research + Prince's Angel actions |
| M1 | 3–4 | M–L | Pure, but data-heavy |
| M2 | 4 | M | Identity + the supervisor-matching must-fix |
| M3 | 4 | M | Pure |
| M4 | 4–5 | L | Money paths |
| M5 | 4–5 | L | Cross-cutting timers; the riskiest |
| M6 | 2–3 | L | Three golden days + drills |
| M7 | 3–4 | M | `web/` only |
| M8 | 2–3 | M | Costs need sourced rates |
| M9 | 3–4 | M | R4 / R5 changes + canary + runbooks |
| **Total** | **34–40** | | About the size of F1–F6 (22–26 tasks) plus the time-model rewrite (about 12) |

**Critical path:** (R4/R5/OT) → M2 → M4 → M5 → M6, then the paper period and the canary. M1, M3, M7, M8 and M9 run alongside it.

---

## Open facts to confirm (owner: Prince via M0; 09-mcx.md first)

- MCX hours per group, and the exact DST switch days in IST (A1, A2).
- MCX holidays 2026–2027 per session half (A3).
- The SmartStream exchangeType for MCX, and the LTP price divisor (A4).
- Angel's MCX intraday auto square-off times per group and DST regime, and any order-entry block (A5).
- **The quantity unit on MCX for orders, `getPosition.netqty` and `margin/v1/batch`** (A6).
- The contract spec (₹ per point per lot) for every candidate commodity (A7), and whether Angel's position book carries a multiplier.
- Tender / delivery periods per commodity, and Angel's handling of them (A8).
- MCX algo order types, any SL-L gap cap, and the limit price band (A9).
- The MCX cost schedule: CTT, transaction charges, stamp, Angel brokerage (A10).
- Angel's margin batch on MCX tokens; SPAN + ELM + additional margin (A11).
- `GOLDM1!` roll timing, back-adjustment and volume on TradingView (A12).
- Session (JWT) and WebSocket validity until 23:55 (A13).
- MCX `freeze_qty` semantics (A14); MCX expiry-day hours (A15).
- The ordertag echo on MCX orders; how lapsed MCX DAY orders are reported.
- Whether MCX `COMDTY` rows (e.g. `GOLDCOM`, token 114) stream as a spot reference.
