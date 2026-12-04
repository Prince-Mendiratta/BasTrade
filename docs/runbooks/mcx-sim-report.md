# MCX M7 Part B: the MCX golden days and drills (report)

Branch `feat/v2-sim-mcx`, from `feat/v2` 9b0da2a. M7 Part A (`feat/v2-mcx-m7` 290a9da, its report
committed) is merged in `8130641`. Nothing here contacted Angel or production: every run used loopback,
angel-sim, a temp DB and `BASTRADE_INSTANCE=test`.

Scope: `docs/research/2026-12-03-mcx/03-mcx-code-impact.md` §4 "M7" items 4 and 5 (the golden table
M01–M12 and the K-list drills), and the angel-sim MCX support they need.

## Results (on `f1a99ec`, Part A merged)

| Check | Result |
|---|---|
| `bun run test:quick -- --base feat/v2-mcx-m7` | **PASS**: 9 files, 77 pass, 0 fail; typecheck clean |
| New tests alone ×5 (`tests/sim/mcxSim.test.ts`, `tests/sim/mcxDays.test.ts`, `--rerun-each=5`) | 100 pass, 0 fail |
| The 8 MCX days, once, concurrently (`--days mcx-…`, skip clock, seed 1) | **7 PASS, 1 FAIL** (`mcx-roll`: core bug F1, reported) |
| `test:sims` (equity, futures) | Not run (no full suites, as asked). The existing days are unchanged by construction; see "Existing days" |

| Day | Date (IST) | Wall | Scenarios | P1s raised (all explained) |
|---|---|---|---|---|
| `mcx-winter` | Mon 7 Dec 2026 | 184 s | M01 9/9 · M02 13/13 · M03 8/8 · M04 6/6 · M05 1/1 · M07 5/5 · K25R 8/8 · K26 5/5 | calendar_coverage_low, feed_handshake_rejected (M07), ltp_symbol_stale (M05), squareoff_gave_up (K25R) |
| `mcx-summer` | Wed 28 Oct 2026 | 90 s | M08 8/8 | none |
| `mcx-nse-holiday` | Tue 24 Nov 2026 | 57 s | M09 5/5 | none |
| `mcx-holiday` | Tue 8 Dec 2026 | 43 s | M10 5/5 | calendar_coverage_low |
| `mcx-roll` | Fri 18 Dec 2026 | 47 s | **M11 FAIL 1/6** (F1). 6/6 with F1 fixed locally (not committed) | calendar_coverage_low |
| `mcx-tender` | Thu 3 Dec 2026 | 47 s | M12 7/7 | calendar_coverage_low |
| `mcx-restart` | Wed 9 Dec 2026 | 107 s | M06 5/5 · K27 7/7 | calendar_coverage_low, squareoff_unpriced ×2 + squareoff_failed ×2 (F2) |
| `mcx-missed` | Thu 10 Dec 2026 | 98 s | K25 6/6 | calendar_coverage_low, squareoff_missed (required) |

The invariants I1–I8 and inbox I3 hold on every day. The morning checks pass on every day. No core
error log lines appeared apart from the P1s listed. `calendar_coverage_low` is the R3b boot page on a
date within 30 days of the end of the NSE holiday list (31 Dec 2026). It is a day-level allowance
(`SimDay.allowsP1`, 08:40–09:00).

**Exact configuration (a simulation's, not the trader's):**
- Every MCX day: capital ₹50,00,000; NFO margin budget ₹20,00,000; `mcxEnabled` on;
  `mcxMarginBudget` ₹20,00,000; max open 8; daily loss ₹2,00,000.
- Futures dials: leverage cap 5; risk per trade ₹20,000; risk budget daily; NFO last entry 15:00;
  expiry cut-off 14:30; margin max age 420 s.
- Symbols: 1 lot, MIS, SL 1%, target 2%, bandRef traded (M11: chart_contract), shorts allowed.
- MCX offsets: M2's defaults (entry from open + 15, last entry cut-off − 70, square-off cut-off − 40).
- angel-sim: the fill model's defaults (seed 1); exchange latency 150 ms; nested order updates.
- MCX sessions: 09:00–23:55 in winter, 23:30 in summer, 17:00–23:55 on 24 Nov. Angel's RMS runs at
  the MCX cut-off: 23:40 in winter, 23:15 in summer. NSE/NFO keep ticking (without matching) 15:30–15:45.
- Margins per unit: CRUDEOIL/CRUDEOILM 1,200; NATURALGAS/NATGASMINI 75; GOLDM 1,040; SILVERM 7,600;
  ALUMINI 25,000.
- Contracts and tokens: verbatim from Angel's 3 Dec 2026 master (`tests/fixtures/mcx/`). Lot, tick
  and freeze come from `src/market/mcx/specs.ts`.

## What was built

### 1. angel-sim speaks MCX (`src/sim/angelSim.ts`)
- **Sessions per exchange.**
  - NSE/NFO keep `session`, which may now be `null` (an NSE holiday).
  - MCX gets its own `mcxSession` (absent = MCX does not trade today). Matching, ticking and the close
    (open orders cancelled) are per exchange.
  - A day with no MCX session takes exactly the old code paths.
  - The sessions are **declared by the day**, not read from the core's calendar.
    `tests/sim/mcxDays.test.ts` cross-checks each day's declaration against M2's calendars, including
    the devolvement status the core derives from that day's own master. A calendar bug cannot hide
    in the sim.
- **Ticks:** exchangeType 5 frames in paise, which the production `parseLtpTick` divides by 100. They
  flow through the evening.
- **MCX order rules**, as an RMS rejection after the ack (Angel's async "rejected"). An MCX order is
  refused for any of:
  - MARKET or SL-M;
  - a quantity that is not a positive multiple of the lot;
  - a quantity above the maximum order size (the master's `freeze_qty`);
  - a price off the tick.

  NSE/NFO orders are never checked here.
- **Drill controls:**
  - `setMcxMaxOrderQty(token, qty)` (K26): the exchange's maximum is tighter than the master's.
  - `muteTokens` (M05): named tokens stop ticking; the socket stays up.
  - `rmsSquareOffMcx` / `mcxRmsAt` (K25, K25R): Angel's RMS at its MCX cut-off. It cancels our working
    orders on the contract, then closes with an untagged MARKET at the LTP.
  - `setServedInstruments` (K27): the downloadable master changes; the exchange does not.
- **`postClose`** (opt-in): NSE/NFO keep ticking without matching. See F3.

### 2. The sim world (`src/sim/world.ts`)
- `SimSymbol.mcx`: a FUTCOM row built from the spec table, and the trader's config `MCX:<ticker>`
  (kind FUT, 1 lot, MIS).
- Master-only contracts (next month, chart front) are declared without an alert symbol.
- **Option rows** (`mcxOptionRows`, OPTFUT/OPTIDX on the 3 Dec master's expiry dates) are added on any
  MCX day. Without them every expected underlying is "missing", so every day is ASSUMED a
  devolvement day: 45-minute-early cut-off, and P1 `mcx_devolvement_expected_missing`.
- One inert NSE equity row on an MCX-only day. The refresh refuses a master with "no equity rows"
  (the same reason the inert NFO/MCX rows exist).
- `mcxSettings` is seeded only where the build stores the switch (`MCX_SWITCH_STORED`). `w.mcxOn`
  says whether it was. `writeDb` lets a drill change the world while the core is down.

### 3. The runner (`src/sim/runner.ts`, `scripts/sim-run.ts`)
Per-day settings:
- `start`;
- `morning` (mint by / capital at / fresh tick by);
- `nseSession`, `mcxSession`, `mcxRmsAt`, `postClose`;
- `mcxSettings`, `coreEnv`, `allowsP1`.

**`Scenario.pending`:** reported `PEND` with its note, never run, symbols not seeded. A day whose every
selected scenario is pending boots nothing and prints `NOTHING RAN`. No scenario is pending now; the
mechanism carried the pre-Part-A state.

The MCX days are registered as `--day mcx-winter|mcx-summer|mcx-nse-holiday|mcx-holiday|mcx-roll|mcx-tender|mcx-restart|mcx-missed`.
`--list` marks pending scenarios.

### 4. The scenarios (`src/sim/goldenMcx.ts`)
The table's ids. Every scenario on a day trades its own commodity: the one-position rule and the
lockout match by underlying.

| Id | Day | What it proves (checks) |
|---|---|---|
| M01 | winter | `MCX:CRUDEOIL1!` BUY 10:05: a LIMIT BUY of 100 (1 lot) on MCX 576264, INTRADAY. Never the next month. SL-L and target on the same contract. Target. P&L = the broker's round trip × pointValue 1 |
| M02 | winter | RELIANCE MIS squared off at 15:00 and NIFTY1! at 15:10 (eod), while the GOLDM long from 14:30 keeps the SAME working stop. No Q/F/X or extra stop on GOLDM; no MCX square-off order at all. On a build without the switch it proves the switch-off side instead (`segment_disabled`, nothing reaches MCX) |
| M03 | winter | NATURALGAS SHORT 19:30 (1,250). The stop fills at 20:06; P&L × 1. The lockout is `FUT:MCX:NATURALGAS` and never `FUT:NATURALGAS`. Re-alert 21:00: `stopped_out_today` |
| M04 | winter | M02's GOLDM long is still open at 22:59:30. The square-off order goes out at 23:00 (within the minute). Exit eod; P&L × **0.1**. Flat; nothing of ours after 23:40 |
| M05 | winter | CRUDEOILM muted 21:00–21:03: exactly one P1 `ltp_symbol_stale`, for `MCX:576265`, in 21:00–21:04. No NSE stale page all evening (any would fail the run) |
| M06 | restart | Core down 22:58–23:10 with NATGASMINI MIS open. Still held at the broker at 23:10. The boot catch-up squares off after 23:10 and before 23:40; exit eod |
| M07 | winter | Session killed at 20:00 with both sockets dropped, SILVERM long open: exactly one re-mint, one working stop |
| M08 | summer | M04 on a 23:30 close: the square-off at 22:35 (25 min earlier, same offset), deadline 23:15 |
| M09 | NSE holiday | Boot 16:30; minted by 16:50; capital confirmed 16:50; fresh MCX tick by 17:01. RELIANCE alert: `outside_hours`. CRUDEOIL BUY 17:30 trades. Square-off at 23:00 (eod). No NSE/NFO order all day |
| M10 | MCX holiday | `MCX_HOLIDAYS=2026-12-08` (configured: MCX's built-in list has no full MCX-only closure). MCX alert: `outside_hours`, nothing reaches MCX. RELIANCE trades to its target |
| M11 | roll | CRUDEOIL18DEC26FUT's expiry day, bandRef chart_contract: a 5% basis SKIPs `outside_price_band`. A 0.83% basis trades CRUDEOIL19JAN27FUT, never the expiring contract; target |
| M12 | tender | GOLDM04DEC26FUT in its tender period: `MCX:GOLDMZ2026` SKIPs `contract_unresolved`. `MCX:GOLDM1!` trades GOLDM05JAN27FUT; target; P&L × 0.1 |
| K25 | missed | K15 for MCX. Core down 22:50–23:45, across our 23:00 square-off and Angel's 23:40 cut-off. Angel's RMS closes it and cancels our stop. The restarted core sends NOTHING, pages P1 `squareoff_missed` (required) and books eod from the trade book; P&L × 1 |
| K25R | winter | K25's live-core twin: the exchange refuses the square-off. P1 `squareoff_gave_up` (required); a NEW stop is re-armed. Still open at 23:39:30; Angel's RMS closes it at 23:40; booked eod. Nothing of ours from 23:40 |
| K26 | winter | ALUMINI 2 lots while the exchange's maximum is 1 lot: one entry of 2, rejected ("maximum order size"), never re-sent. The position never opens; the broker is flat |
| K27 | restart | CRUDEOILM long. While the core is down, its row leaves Angel's master and the trader disables the symbol. The restarted core loads that master, still squares off on the stored contract (576265, never the next month) and books eod; P&L × 1 |

## Findings

**F1 (core bug, HIGH for chart_contract users; reported to mcx-m7-impl; M11 fails until fixed).**
The two sides disagree on which contract is "the chart":
- `src/broker/feedPlan.ts` (MCX, bandRef chart_contract) subscribes `resolveMcxFuture(u, today, {nth: 1})`.
  That is OUR roll-aware pick.
- The worker reads `resolveMcxEntry(...).chart`, TradingView's series: the nth UNEXPIRED contract
  (`src/broker/mcxInstruments.ts:251-256`).

On a roll or tender-block day these differ, and the chart contract is never priced. So **every
chart_contract MCX alert SKIPs `band_ref_unavailable`** on CRUDEOIL's expiry day, and on any day a
front contract is blocked.

A local patch confirmed this: planning the chart contract the way `resolveMcxEntry` does made M11 pass
6/6. The patch is not committed: `feedPlan.ts` belongs to M7 Part A.

**F2 (alert noise, MEDIUM; for the owner of the square-off).** A restart after the square-off time with
a FUTURES MIS row open (MCX here; NFO is the same) pages P1 `squareoff_unpriced` and P1
`squareoff_failed` for each row:
- the boot catch-up's first round runs before the feed's first tick;
- a futures flatten is never priced off the entry, so the round cannot price it;
- the next round (15 s later) squares off normally.

The trader gets two "square-off failed" pages for a square-off that succeeds. M06 allows them in
23:10–23:11 until someone decides. Options: skip the round quietly until the first tick or a grace
period, or page only when the deadline nears.

**F2 fixed (4 Dec 2026, `feat/v2-friday-fixes`):** right after boot, a row whose exit has no price yet
waits quietly, up to 30 s after the first watchdog tick and never past the live deadline minus the
margin; still unpriced after that, the same two P1s as before. NSE equity and NFO alike; a priceable row
(or a MARKET flatten) is squared off at once, as before. Test: `tests/integration/squareOff.bootPrice.test.ts`.

**F3 (question for Prince; sim-side fixed).** The core counts the whole 15:30 minute as NSE market
hours: `inSession` uses inclusive HH:MM, so 15:30:00–15:30:59 is in. angel-sim stopped NSE ticks at
15:30:00, so the first MCX day paged `ltp_no_ticks` at 15:30:12. The existing days end before 15:30
and never saw it.

angel-sim now keeps NSE/NFO ticking 15:30–15:45 on the MCX days; NFO trades to 15:45 from 7 Dec
anyway. **If Angel's real equity feed goes silent at 15:30:00**, production with only NSE equity
subscribed would page `ltp_no_ticks` / `ltp_symbol_stale` at about 15:30:15 every day. Worth one look
at a live 15:30. **On the Monday watch list:** the move runbook (`2026-12-05-move-to-prince-dev.md`, M7)
says to watch for `ltp_no_ticks` around 15:30, as the feed may go silent at the new 15:30 stock close.

**F4 (semantics, for the K-list).** A square-off the exchange refuses is not "missed". It gives up
after `DEFAULT_SQUAREOFF_ATTEMPTS` (3) rounds at about 23:01, re-arms the stop, and leaves the row to
Angel's RMS. "Missed" (`squareoff_missed`) needs the core to be past the deadline with the row still
open, that is, down across it. So the K-list item is K25 (an outage) on its own day. The refusal path
is kept as K25R on the winter day.

## Decisions taken here (flag if you disagree)
1. **New days and dates.**
   - M06 and K27 are on their own day (`mcx-restart`): the outage would clash with M04's 23:00 square-off.
   - K25 is on `mcx-missed`.
   - M11 is on CRUDEOIL's real expiry day (18 Dec) and M12 on GOLDM04DEC26's real tender day (3 Dec).
   - All tokens and expiries are real.
2. **M04 squares off M02's GOLDM position** (`goldmHeld`). Both scenarios name GOLDM and the
   one-position rule is per underlying. On `--only M04` (or another day) it opens its own at 22:00.
3. **M10 uses a CONFIGURED MCX holiday** (`MCX_HOLIDAYS`). MCX's 2026 list has no full MCX closure on an
   NSE trading day.
4. **K-list numbering.** K25 (missed), K26 (quantity) and K27 (master row) continue the audit's K1–K24.
   K25R is the extra refusal variant.
5. **The MCX days are not in `test:sims`.** They cost about 3 minutes of wall time concurrently. Adding
   them is the owner's call once F1 is fixed. `docs/testing.md` says when to run them by hand.

## Existing days (equity, futures, v3)
Unchanged by construction; `test:sims` was not run. With no MCX session, `postClose` or `mcxRmsAt`,
angel-sim takes exactly the old paths:
- the NSE close returns early as before;
- the pre-open is the same;
- MCX checks apply only to MCX orders;
- `simSymbol` for NFO is unchanged.

The world adds rows only for `s.mcx` symbols or an equity-less day, and every existing day has equity.
The runner's defaults reproduce the old labels, focus window, symbols, env and config keys.

## Left / hand-offs
- **mcx-m7-impl:** fix F1. Re-run `bun scripts/sim-run.ts --day mcx-roll`; M11 should pass 6/6.
- **Square-off owner:** decide F2.
- **Prince:** F3 at a live 15:30.
- **Not covered:**
  - **The DST switch day itself** (Mon 2 Nov 2026 / Mon 15 Mar 2027). Each regime has its own day
    (M04 vs M08); the switch dates are M2's unit tests.
  - **An option-devolvement day** (Angel's cut-off close − 45). Every day here has a "no" status.
  - **MCX on the paper lane.**
