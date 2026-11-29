# Wave 2 R3b — implementer's report

**Branch:** `feat/v2-r3b` (from `feat/v2` 9e9d62a), not pushed. **Date:** 29 Nov 2026.

**Done-criteria:** `bun test` from the root **1876 pass / 0 fail, twice** (baseline 1824); `tsc --noEmit` clean; the overhead / latency tests and every R1 (K3–K12) and R2 (inbox) drill green.

Operator-facing behaviour is in `docs/runbooks/square-off.md`; this file is the build report.

## Commits (TDD: each test commit precedes its implementation)

- `19f6b0b` test(r3b): NSE trading calendar — primary-source holidays, special sessions, roll days, IST boundaries
- `26bd6d3` feat(r3b): one NSE trading calendar (primary-source 2026 holidays + 15 Jan, special sessions read-only, coverage warning) used by the supervisor window, resolveFuture and the backtest
- `e4128f1` test(r3b): R24 — day_state, lockout and the capital confirm use the IST date on a UTC host
- `7449010` fix(r3b): R24 — the order manager, supervisor, alert worker and capital confirm key days by the IST date
- `90452d7` test(r3b): EOD settings — lastEntryTime / squareOffTime / futSquareOffTime defaults, engine cut-off, dashboard validation, holiday refusal
- `552f803` feat(r3b): EOD settings (lastEntryTime 14:55, squareOffTime 15:00, futSquareOffTime 15:10 — the trader's decision) + engine entry cut-off + dashboard validation against Angel's cut-offs + the worker's calendar gate
- `fe143be` test(r3b): BrokerTrade.product — mapped from producttype; a manual CNC trade neither blocks nor corroborates our MIS row
- `b1928d8` feat(r3b): BrokerTrade.product (Angel producttype, paper, mock); the supervisor's held qty, G1 trade-net, mixed-account and manual-exit reads filter by the row's product
- `a446511` test(r3b): square-off watchdog drills — live/paper, long/short, catch-up 15:03 vs 15:12, K14, idempotent restarts, guard, partials, bounded retries, futures expiry
- `f1e89f8` feat(r3b): our own end-of-day square-off watchdog (live + paper): eod_run run-once record, catch-up before Angel's cut-off, role-Q flatten through the exit-capacity guard, bounded retries + P1, eod booking, supervisor hand-off
- `b9f78c7` test(r3b): wiring — wireApp exposes squareOffOnce (both lanes) and gives the worker the NSE calendar gate
- `83b00f1` feat(r3b): wire the square-off watchdog into the supervisor loop (replaces PaperBroker.runEodSquareOff) and the NSE calendar gate into the alert worker
- `6abf391` docs(r3b): square-off + NSE calendar runbook (the trader's times, why 15:15 is wrong, primary holiday sources, 2027 action); deploy README; I7 in the futures drill
- (this report)

## Holiday source — PRIMARY

Fetched 29 Nov 2026 with the crawl4ai fetch core:
- NSE circular **NSE/FAOP/71777** (12 Dec 2025), 15 weekday holidays for 2026 — https://nsearchives.nseindia.com/content/circulars/FAOP71777.pdf
- NSE's holiday master **`/api/holiday-master?type=trading`** (CM and FO identical): the 15 circular dates **plus 15 Jan 2026** (Municipal Corporation Election – Maharashtra), declared after the circular. F5's third-party list missed it; it is in the past, so only backtests covering that date change.
- Special sessions: **NSE/FAOP/72352** (1 Feb 2026 budget Sunday, 09:15–15:30); **NSE/CMTR/76941 + NSE/FAOP/76940** (8 Nov 2026 muhurat Sunday, CTS from 14:20). Stored as data, **read-only by default**.
- **2027: not published** by NSE as of 29 Nov 2026 (the holiday master and the holidays page carry 2026 only). 26 Jan 2027 kept **provisionally** (scrip master's Mon 25 Jan 2027 expiry). `calendar_coverage_low` P1 daily from 1 Dec 2026.

## Defaults — ALL THE TRADER'S DECISION

| Setting | Default | Enforced limit | Why |
|---|---|---|---|
| `lastEntryTime` | 14:55 | ≤ `squareOffTime` | no entry the square-off would have to undo |
| `squareOffTime` (MIS EQ) | 15:00 | < 15:10 | Angel auto-squares equity MIS at 15:10 (₹20/order) |
| `futSquareOffTime` (MIS FUT) | 15:10 | < 15:15 | SmartAPI refuses orders 15:15–15:20; Angel squares F&O at 15:20; expiring contract out by 15:15 |
| square-off attempts | 3 rounds | — | then stop re-armed + P1 `squareoff_gave_up` |
| "stuck" exit alert | 60 s | — | P1 live / P2 paper |

**Why the old 15:15 is wrong:** it is after Angel's 15:10 RMS (so live it could never run first) and inside SmartAPI's 15:15–15:20 order-entry block. **Deploying this branch changes production:** the migration gives the live DB `last_entry_time = 14:55`, so entries after 14:55 are refused from the first deploy.

## Test table — every new test and its result

| File | Test | Result |
|---|---|---|
| `tests/unit/calendar.test.ts` | has NSE's 15 circular weekday holidays plus the 15 Jan 2026 election holiday | pass |
| `tests/unit/calendar.test.ts` | weekends are closed, ordinary weekdays open | pass |
| `tests/unit/calendar.test.ts` | special sessions are data and READ-ONLY by default (budget Sunday, muhurat Sunday) | pass |
| `tests/unit/calendar.test.ts` | NSE_HOLIDAYS merges on top of the built-in list | pass |
| `tests/unit/calendar.test.ts` | the process calendar reads NSE_HOLIDAYS from the environment | pass |
| `tests/unit/calendar.test.ts` | warns (P1) when the published calendar runs out within 30 days | pass |
| `tests/unit/calendar.test.ts` | roll-day counting matches F5's backtest helper (and the 25 Dec holiday counts as closed) | pass |
| `tests/unit/calendar.test.ts` | the backtest's built-in list IS the shared calendar's | pass |
| `tests/unit/calendar.test.ts` | previous / next trading day step over holidays and weekends | pass |
| `tests/unit/calendar.test.ts` | resolveFuture counts roll days with the NSE calendar by default (no longer weekdays only) | pass |
| `tests/unit/calendar.test.ts` | the scrip master's expiry is authoritative: the Nov 2026 contract expired Mon 23 Nov (24 Nov a holiday) | pass |
| `tests/unit/calendar.test.ts` | 00:00–05:30 IST already belongs to the IST day (R24) | pass |
| `tests/unit/calendar.test.ts` | market hours: 09:15–15:30 IST on a trading day only | pass |
| `tests/unit/calendar.test.ts` | the supervisor's trading window uses the calendar (built-in holidays, no env needed) | pass |
| `tests/integration/istDates.test.ts` | a stop-loss exit at 00:10 IST books P&L and the lockout on the IST date | pass |
| `tests/integration/istDates.test.ts` | the morning capital confirmation confirms the IST date | pass |
| `tests/integration/eodSettings.test.ts` | a fresh DB has lastEntryTime 14:55, squareOffTime 15:00, futSquareOffTime 15:10 | pass |
| `tests/integration/eodSettings.test.ts` | an old on-disk DB picks the columns up on boot (additive migration) | pass |
| `tests/integration/eodSettings.test.ts` | 14:55 is the last minute (inclusive); 14:56 SKIPs outside_hours although tradingEnd is 15:15 | pass |
| `tests/integration/eodSettings.test.ts` | without lastEntryTime the window is unchanged (tradingEnd only) | pass |
| `tests/integration/eodSettings.test.ts` | a malformed lastEntryTime fails CLOSED | pass |
| `tests/integration/eodSettings.test.ts` | accepts a square-off before Angel's 15:10 and a last entry before it | pass |
| `tests/integration/eodSettings.test.ts` | rejects a squareOffTime at or after Angel's 15:10 MIS auto square-off (the old 15:15 is wrong) | pass |
| `tests/integration/eodSettings.test.ts` | rejects a futSquareOffTime at or after 15:15 (SmartAPI refuses orders 15:15–15:20; Angel squares F&O at 15:20) | pass |
| `tests/integration/eodSettings.test.ts` | rejects a lastEntryTime after the square-off time (checked against the stored value too) | pass |
| `tests/integration/eodSettings.test.ts` | rejects malformed times | pass |
| `tests/integration/eodSettings.test.ts` | an alert on an NSE holiday (Christmas, 10:00 IST) SKIPs outside_hours, no order | pass |
| `tests/e2e/tradeProduct.test.ts` | AngelBroker.listTrades maps producttype (INTRADAY → MIS, DELIVERY → CNC) | pass |
| `tests/e2e/tradeProduct.test.ts` | an unmapped producttype reads as unknown (undefined), never as MIS | pass |
| `tests/e2e/tradeProduct.test.ts` | the paper and mock brokers report the product of every trade | pass |
| `tests/e2e/tradeProduct.test.ts` | does not BLOCK our MIS row: a missing stop is re-armed despite the trader's own CNC buy | pass |
| `tests/e2e/tradeProduct.test.ts` | does not CORROBORATE a held MIS row: the trader sold our MIS shares and bought CNC — booked manual, our legs cancelled | pass |
| `tests/e2e/squareOffDrills.test.ts` | EQ starts at squareOffTime, deadline Angel's 15:10; a configured 15:15 is clamped to 15:09 | pass |
| `tests/e2e/squareOffDrills.test.ts` | FUT starts at futSquareOffTime (default 15:10), never after 15:15 — and by 15:15 at the latest on expiry day | pass |
| `tests/e2e/squareOffDrills.test.ts` | MIS LONG at 15:00: target + stop cancelled, ONE tagged MARKET SELL (role Q) for the held qty, booked eod at the real fill, no lockout | pass |
| `tests/e2e/squareOffDrills.test.ts` | MIS SHORT: the square-off is a BUY (the buy-back), booked eod | pass |
| `tests/e2e/squareOffDrills.test.ts` | CNC is never squared off | pass |
| `tests/e2e/squareOffDrills.test.ts` | a partial position (part of the target executed earlier) flattens only the held qty | pass |
| `tests/e2e/squareOffDrills.test.ts` | a stop that executed while we cancelled it is booked as the stop (lockout), and nothing is sold twice | pass |
| `tests/e2e/squareOffDrills.test.ts` | the guard holds: a stop whose cancel is NOT proven blocks the square-off (no oversell); the next tick completes it | pass |
| `tests/e2e/squareOffDrills.test.ts` | a failed flatten is retried (bounded) with a P1 each time; after the last attempt the stop is RE-ARMED and P1 gave_up | pass |
| `tests/e2e/squareOffDrills.test.ts` | down at 15:00, up at 15:03 → the boot tick catches up ONCE; later ticks and restarts send nothing more | pass |
| `tests/e2e/squareOffDrills.test.ts` | up at 15:12 (after Angel's 15:10 cut-off) → NO order, P1 missed; the supervisor books Angel's RMS square-off as eod | pass |
| `tests/e2e/squareOffDrills.test.ts` | K14 — killed between the protective cancel and the square-off exit → resumes with exactly one exit; the supervisor does not re-arm meanwhile | pass |
| `tests/e2e/squareOffDrills.test.ts` | killed after the square-off was sent (its fill missed) → restart: no second exit; the fill is booked from the book | pass |
| `tests/e2e/squareOffDrills.test.ts` | MIS futures square off at futSquareOffTime (15:10), not at the equity 15:00; NRML in the expiring contract is NOT flattened but pages P1 | pass |
| `tests/e2e/squareOffDrills.test.ts` | paper MIS LONG at 15:00: legs cancelled (not force-filled), a MARKET square-off fills on the next tick, booked eod, no lockout | pass |
| `tests/e2e/squareOffDrills.test.ts` | paper MIS SHORT: bought back at the next tick, booked eod | pass |
| `tests/e2e/squareOffDrills.test.ts` | a paper MIS row left open overnight (process down from 14:58 to 09:20 next day) is squared off at once and flagged eod_late | pass |
| `tests/integration/squareOff.wiring.test.ts` | squareOffOnce squares off an open PAPER MIS row at 15:00 IST: legs cancelled, one role-Q paper order | pass |
| `tests/integration/squareOff.wiring.test.ts` | the wired alert worker refuses an entry on an NSE holiday (25 Dec 2026, 10:00 IST) | pass |

**51 new tests, 51 pass.** Plus one new resolveFuture test in `tests/unit/instruments.identity.test.ts`.

## The requested drills → result

| Drill | Test | Result |
|---|---|---|
| Square-off MIS long, live | MIS LONG at 15:00 … | pass |
| Square-off MIS short, live | MIS SHORT: the square-off is a BUY … | pass |
| Square-off MIS long / short, paper | paper MIS LONG / SHORT … | pass |
| Down 15:00, up 15:03 → catch-up runs once | down at 15:00, up at 15:03 … | pass |
| Up 15:12 → no order, supervisor books RMS | up at 15:12 … | pass |
| Idempotent across restarts | 15:03 drill (third core at 15:05 sends nothing) + "killed after the square-off was sent" | pass |
| K14 (kill between cancel and exit) | K14 — killed between the protective cancel and the square-off exit … | pass |
| Guard holds (no oversell) | the guard holds: a stop whose cancel is NOT proven … (I7 checked) | pass |
| Partial position flattens only held qty | a partial position … | pass |
| Failed flatten → retry + P1 | a failed flatten is retried (bounded) … | pass |
| Expiry-day futures | MIS futures square off at futSquareOffTime … NRML pages P1 (I7 via checkMockExitQty) | pass |
| Paper overnight | a paper MIS row left open overnight … eod_late | pass |
| Calendar: holidays, 23 Nov expiry, roll days = F5, IST on UTC host | calendar.test.ts | pass |
| Manual CNC doesn't corroborate / block MIS | tradeProduct.test.ts (both) | pass |

**Invariants:** `checkInvariants` (I1, I2, I4–I7) is asserted at the end of every live mock-SmartAPI drill and mid-drill in the guard test; I7 via `checkMockExitQty` in the futures drill. I3 (inbox) is untouched by R3b and stays covered by the R2 drills. I7 (notifier) is the alert-sink assertions in each drill (codes checked explicitly).

## Existing tests changed (each now matches intended behaviour)

- `tests/unit/instruments.identity.test.ts` — "skips weekends" now injects a weekdays-only calendar (the default is now the NSE calendar); a new test pins the calendar default.
- `tests/unit/backtest.futures.review.test.ts` — 2026 holiday count 15 → 16 (15 Jan, primary source).
- `tests/unit/repositories.test.ts` — the settings shape includes the three new fields.
- `tests/unit/db.test.ts` — the table list includes `eod_run`.
- `tests/e2e/fullPipeline.test.ts` — `isTradingDay: () => true` (its fixture date 23 May 2026 is a Saturday).

## Design notes for the reviewer

- Square-off orders are role **Q** intents (`B<yymmdd>Q…`), sent via `placeFollowUp` → `sendFollowUp`, so the exit-capacity guard applies (Q counts in the flatten slot). Unknown S/T legs are swept first; target then stop are cancelled and each cancel must be **proven**.
- `positions.eod_state` ('squaring' | 'gave_up' | 'done') is written **before** any cancel; the supervisor's held branch skips 'squaring' rows (no re-arm, no naked-deadline flatten). `eod_attempts` bounds the rounds.
- `eod_run (date, lane, segment)`: running / done / missed / failed — the run-once record.
- Supervisor: books a Q fill it finds in the book (missed push); `isLive` treats Q like F (no `orphan_order_reducing` noise); a flat MIS row after min(square-off time, tradingEnd) books `eod`.
- `rearm` was split into a lock-free `rearmUnlocked` so the give-up path can re-arm under the position lock.
- Wiring is additive: `WireConfig.calendar` / `isTradingDay`, `WiredApp.squareOff` / `squareOffOnce`; index.ts calls `squareOffOnce()` after each supervisor pass (boot pass = catch-up). No R3a files touched (`session.ts`, `feed.ts`, `orderUpdates.ts`, `instrumentMaster.ts`).

## Deferred

1. ~~Working MIS entry not cancelled~~ — **FIXED in the fix round:** see "Fix round" below.
2. ~~Naked windows between failed rounds~~ — **FIXED in the fix round.**
3. ~~Backtest parity~~ — **FIXED in the fix round.**
4. `PaperBroker.runEodSquareOff` is **unwired but kept** for its 8 legacy tests (it force-fills protective orders — R25). Delete with those tests in a cleanup.
5. The `web/` (TanStack) dashboard does not expose the three new times — Batch D. The core API validates them.
6. `src/server/reports.ts` date filters are still UTC (presentation over UTC timestamps; left alone).
7. Futures: F2's `futLastEntry` / `futExpiryCutoff` are still not persisted (F4). NRML in an expiring contract is paged, never flattened (F8 rollover is the trader's choice).
8. The live futures square-off is drilled on MockBroker only (the NFO Angel adapter is F3).

## Open questions

1. **The three times** — trader sign-off (14:55 / 15:00 / 15:10 proposed).
2. **Angel's post-7-Dec MIS / F&O auto square-off times** are unpublished; re-verify before 7 Dec and adjust `ANGEL_EQ_MIS_SQUAREOFF` / the futures deadline in `src/execution/eodTimes.ts`.
3. **Does Angel cancel our working SL/target before its RMS square-off?** (audit R07). If not, the 15:12 drill's assumption (legs cancelled) is optimistic; the supervisor's flat path cancels them anyway, but a leg could trigger in between. **Until this is known, the supervisor's flat path is the safety net:** it sees the position flat after the RMS, cancels any of our legs still working and books the row `eod` (two consecutive flat sightings, corroborated by the trade book).
4. **Ordertag echo:** while unverified, a square-off whose send outcome is unknown stays unresolved (P1 `squareoff_unresolved`, nothing new sent) until the cut-off — safe, but it means Angel's RMS (₹20) does the exit.
5. **Order-type policy:** the square-off uses the policy's `flatten` (MARKET today). If the LIMIT swap lands, a non-filling exit raises `squareoff_stuck` after 60 s but is not repriced — the repricing watchdog is still to come.
6. **2027 holidays:** set `NSE_HOLIDAYS` as soon as NSE's 2027 circular is out (P1 from 1 Dec).


## Fix round (lead's request, 29 Nov 2026)

Deferred items 1–3 were folded in, test first.

| Item | Change | Tests (all pass) |
|---|---|---|
| 1. Working MIS entry at the square-off | The watchdog now also takes PENDING MIS rows: `OrderManager.squareOffPending` cancels the entry (proven, under the lock). Nothing filled → row closed `unfilled` (reservation released). Part-filled → the fill is processed (row opens, protected) and the filled qty is squared off **in the same run**. An OPEN row whose entry remainder is still working has it cancelled before the exit (any extra fill grows the row first). Unproven cancel → P1 `squareoff_entry_cancel_unproven`; an entry with no broker id yet → P1 `squareoff_entry_unresolved` (R1 resolves it). | "a MIS entry still working at 15:00 … closed unfilled"; "a part-filled working entry (fill never pushed) … squared off in the same run"; "an OPEN row whose entry remainder is still working …" |
| 2. No naked window between rounds | After ANY failed or unknown exit round the stop is re-armed **in the same tick**, through the guard (P1 `squareoff_stop_rearmed` / `squareoff_stop_not_rearmed`). An unknown exit still counts in the guard, so a stop is refused while it may be in flight — the position then has an exit in flight instead. Invariant: **between rounds a held MIS position has a working stop or an exit in flight.** | "3 failing rounds: after EVERY round the held position has a working stop again …" (asserts the invariant + `checkInvariants` I1/I5/I7 after each round, exactly one working stop, 4 stops placed over 3 rounds, then give-up) |
| 3. Backtest parity | Equity replay squares off at `settings.squareOffTime` (absent = `tradingEnd`), futures replay at `futSquareOffTime`. Equity CLI: `--square-off` (default **15:00**) and `--last-entry` (default **14:55**), validated, with a warning at/after 15:10 (`src/backtest/eodFlags.ts`); futures CLI: `--square-off` (default **15:10**). The equity report states the times in its caveat ("EOD square-off at HH:MM IST; last entry HH:MM IST") and its JSON (`squareOffTime`, `lastEntryTime`); the futures "Exact test setup" Holding row states the square-off time. The pinned equity golden run passes `squareOffTime: "15:15"` explicitly — its bytes are unchanged. | `tests/unit/backtest.squareOff.test.ts` (9 tests: equity 15:00 vs 15:15 vs absent, last-entry skip, CLI defaults/validation/warning, report states the time, futures 15:10, futures CLI + setup row, EQ-only lastEntryTime); `backtest.eq.golden.test.ts` unchanged and passing |

Also: **`lastEntryTime` is now the EQUITY cut-off only**; futures entries keep their own `futLastEntry` (as the task asked for separate futures times). Pinned by a test.

**The earlier June 2026 equity results (`docs/trader-update-2026-06-15.md`, KALYANKJIL 30 days) squared off at 15:15 (3:15 PM).** New runs default to the live 15:00 / 14:55; pass `--square-off 15:15` (and `--last-entry 15:15`) to reproduce the June numbers.

Test-file note: the futures decide assertion in `backtest.squareOff.test.ts` needed a fresh margin timestamp (the fixture's margin was 6 h old at 14:58 → `margin_unavailable`); corrected in the implementation commit.

## Review round (FIX_REQUIRED at 6abf391) — finding → fix → test

Commits: `a520f26` (tests first), `b99ba91` (test adjustments, below), `38bcfe4` (fix), `8516b46` (docs). `bun test` ×2: **1904 pass / 0 fail**; typecheck clean; the pinned equity golden output is unchanged.

| Finding | Fix | Test(s) (all pass; fail on the pre-fix code) |
|---|---|---|
| **H1** an ACKNOWLEDGED cancel counted as proven → late fill → double exit (R-A: 20 sold on 10) | `cancelProven` (used everywhere a cancel gates a placement): proven ONLY when the order book shows the leg cancelled / rejected / complete. After an ack (or an unreadable book) the book is re-read with a backoff (`cancelConfirm`, default 250 + 750 ms; the REST read limiter paces it). Still working / "cancel pending" → unproven: no `markDone`, no `clearLeg`, the guard keeps counting it, no Q. A leg found COMPLETE is booked as that exit. `MockSmartApi.cancelPending()` / `applyPendingCancels()` model Angel's "cancel pending". | squareOffDrills "H1": STOP pending then fills → stop_loss, 10 sold, no Q; TARGET pending → stop untouched, no Q, exits after the cancel lands; PARTIAL fill after the ack → only 7 sold later |
| **H2** a throwing supervisor pass skipped the square-off (both lanes) | `WiredApp.supervisorTick()`: the pass, then the square-off in all cases (its own errors logged); the pass's error re-thrown after. `index.ts` uses it. With Angel unreadable the live square-off holds (`squareoff_cancel_unproven`), paper still squares off. | squareOff.wiring "H2: … supervisor pass THROWS (order book outage at 15:00)" |
| **M1** `squaring` rows were skipped by the supervisor even when naked | `squareOffOwnsProtection`: the supervisor skips a squaring row only if it has a stop pointer or a role-Q exit in flight; otherwise it is handled like any held row (re-arm, naked deadline). Plus (fix round) the stop is re-armed in the same tick after any failed / unknown round. | "M1: squaring with NO working exit and NO stop (killed after a refused exit, before the re-arm) → the supervisor re-arms"; "3 failing rounds … never naked between rounds" |
| **M2** the deadline flip `squaring → gave_up` left no stop | the missed branch calls `ensureStopAfterSquareOff`: held > 0, no stop, no exit in flight → stop re-armed now through the guard (P1 `squareoff_missed_stop_rearmed`) | "M2 (scratch R-B): squareOffTime 15:09, exit refused twice → working stop at 15:10"; "M2: the missed branch re-arms EXPLICITLY …" |
| **M3** pending MIS entries not cancelled | = deferred #1 (fix round, `a8311e4`) | the three "working MIS entries" drills |
| **L1** overnight live MIS booked `manual`, null P&L | a MIS row opened on an earlier IST day, flat now → `eod` + P1 `mis_overnight_eod_unpriced` (P&L null: Angel's trade book has today only — take it from the contract note); runbook "Down across the close" | "L1: a live MIS row still open from YESTERDAY …" |
| **L2** `NSE_HOLIDAYS` for 2027 could not stop the coverage P1 | env `NSE_CALENDAR_COMPLETE_UNTIL` (a valid date later than the built-in one) declares coverage; the P1's `fix` text names both settings; runbook + `.env.example` | calendar "NSE_CALENDAR_COMPLETE_UNTIL declares coverage …"; "the coverage alert tells the operator exactly which two settings to make" |
| **L3** the backtest ignored `NSE_HOLIDAYS` | every backtest default (`futuresCalendar` helpers, `contractResolver`, `futuresReplay`, the futures CLI) uses live's merged calendar (`nseHolidays()` = built-in + `NSE_HOLIDAYS`) | backtest.squareOff "L3: the futures CLI's default holidays include NSE_HOLIDAYS" |
| **L4** a trade of unknown product could corroborate / price our exit | `sameProduct(…, strict)`: STRICT for `exitPriceFromTrades`, `untrackedExitVwap`, the N2 net-agreement and the protect_failed manual match; lenient kept for blocking (N3) and the G1 hold | tradeProduct "L4: … an untracked SELL whose product is unknown → not corroborated (P1), never closed at that price" |
| **L5** missing bounds | API: both square-off times ≥ 09:15; `lastEntryTime` strictly before `squareOffTime`. Futures CLI: `--last-entry` (futLastEntry) ≤ `--square-off` (futLastEntry is not a stored setting yet — F4) | eodSettings "L5 …"; backtest.squareOff "L5: the futures CLI refuses a last entry after the square-off" |
| **L6** header said "'done' is never re-run" | comment now says a done day re-runs only when a MIS row turns up open again (late entry fill) | — (comment) |
| **L7** `resendFlattenCheck` summed all products | filters by the row's product; a re-send refused because the product is not held raises `ResendRefusedError` → no stop re-armed against a flat position (P1 `squareoff_not_held`; the supervisor settles the row) | "L7: a square-off proven absent is NOT re-sent when only the trader's own CNC shares are held" |
| `.env.example` | `NSE_HOLIDAYS` documented as an addition on top of the built-in calendar; `NSE_CALENDAR_COMPLETE_UNTIL`; a note that the EOD times are dashboard settings, not env | — |

**Reviewer scratch (`bun test /tmp/r3b-review/race.test.ts -t REVIEW`, left untouched):**

| Repro | At 6abf391 | Now |
|---|---|---|
| R-A stop cancel acked but pending, then fills | **20 sold** on a 10-share long, row closed, broker −10 | **flipped:** no Q sent (`failed: 1` = cancel_unproven), 10 sold, row `stop_loss`, invariants `[]` |
| R-B 15:09, exit refused, then 15:10 | no stop after the missed flip | stop working at 15:10 (already flipped by the fix round's same-tick re-arm, `a8311e4`; the missed-branch re-arm now guarantees it) |
| R-C naked between failed rounds | ~45 s with no stop | stop working at every tick (flipped in `a8311e4`) |
| R-D supervisor during squaring after a failed exit | no stop | stop working (flipped in `a8311e4`; M1 also covers the no-stop case) |

**Test adjustments in `b99ba91` (explained):**
- The M1 / M2 drills from `a520f26` reached "squaring, no stop, no exit" by refusing the stop too. With the same-tick re-arm, a refused stop falls back to R1's flatten (also never naked), so that state is unreachable that way. The drills now reach it through a kill at `before_send.S` (between the refused exit and its re-arm), which is the real gap.
- The wiring tests used fake leg ids. After H1, a cancel must be proven from the book, so they now place real paper stop / target orders.
- 19 R1 manual-trade fixtures (`addExternalTrade`) now carry `product: "MIS"`. Every Angel trade has a `producttype`, so a trade with NO product is now "unknown", which never corroborates or prices an exit (L4).

**Cost of H1:** a cancel that stays "cancel pending" adds about 1 s of re-reads (paced by the REST limiter) before the round gives up. No production read happens on the webhook hot path.

## Nit round (APPROVED_WITH_NITS)

| Nit | Fix | Test |
|---|---|---|
| N1 a row closed by a leg fill after an unproven cancel kept `eod_state='squaring'` | every close (`onProtectiveFilled`, `closeOpenRow`) sets a squaring row to `done` | H1 "STOP cancel acked but pending …" asserts `eod_state: "done"` |
| N2 a book outage mid-round could leave the row unprotected | (a) each round starts with one order-book read; unreadable → no round, P1 `squareoff_book_unreadable`; (b) a cancel acked then unconfirmable → P1 `squareoff_<leg>_possibly_gone`, the leg stays counted; (c) the supervisor trusts a squaring row's stop only if its snapshot shows it WORKING, so a cancelled one is re-armed on the next readable pass; otherwise the next round proceeds with the exit | squareOffDrills "N2": skip on an unreadable book; acked-then-down → re-armed on the next readable supervisor pass, then the exit, 10 sold; same with no supervisor pass → the next round exits |
| N3 `futLastEntry ≤ futSquareOffTime` only in the CLI | one validator `validateEodOrder` (`eodTimes.ts`) for the API (on stored + requested values) and the futures CLI. `futLastEntry` is not a stored setting yet (F4), so the API check activates as soon as it is | eodSettings "N3 …" |
| N4 (optional) a part-filled pending entry is protected then immediately cancelled | **left as is**: skipping protection means opening the row through a different path than `onEntryFilled`. The churn costs two extra orders, and the row is never naked | — |

The H2 wiring test now expects `squareoff_book_unreadable` (the live round is skipped up front) instead of `squareoff_cancel_unproven`.
