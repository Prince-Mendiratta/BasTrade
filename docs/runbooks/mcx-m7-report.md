# MCX M7: live wiring across the evening, the gates behind `mcxEnabled`, the MCX golden days (report)

Branch `feat/v2-mcx-m7`, from `347e61b` (`feat/v2` a43ac0a + MCX M5). Merged since: `feat/v2-mcx-m5`
(its final review commits, with `feat/v2` 835bde3) and `feat/v2` 8bd966d (MCX M8, the cal27 calendar batch,
the trader guide). Not pushed. Nothing contacted Angel or production; `.env`, `data/` and systemd untouched.

Scope: `docs/research/2026-12-03-mcx/03-mcx-code-impact.md` §3.6, §3.11, §4 "M7" and every "Carried from…"
list, plus the M3b / M4 / M5 / M6 / M7a reports' M7 hand-offs. Delivered in two parts:

- **Part A (this section): the wiring and the gates behind `mcxEnabled`.** MCX stays OFF by default, and
  with it off NSE / NFO behave exactly as before (argued per change in §A.3, pinned by tests, sims pass).
- **Part B (later): the MCX golden days, the K-list drills, DST.**

## Part A

### A.1 Results (on the merged tree, after `feat/v2` 8bd966d)

| Check | Result |
|---|---|
| `bun run test:core` | **PASS**: 302 files, 4138 pass, 0 fail, 1 skip (8 workers); typecheck clean; latency lane 10 pass |
| `bun run test:sims` | **PASS**: equity 61.9 s, futures 56.0 s; no unexplained P1; no required P1 missing |
| `bun run test:web` | **PASS**: 55 vitest, typecheck clean |
| New tests alone ×5 (`--rerun-each=5`) | 365 pass, 0 fail (73 tests × 5) |

New tests: `tests/unit/mcx.m7.switch.test.ts`, `tests/unit/mcx.m7.cadence.test.ts`,
`tests/integration/mcx.m7.gates.test.ts`, `tests/integration/mcx.m7.evening.test.ts`,
`tests/integration/mcx.m7.feedWatchdog.test.ts`; two added to `tests/integration/mcx.scripRefresh.test.ts`.
Updated (they pinned M1 / M6 placeholders): `mcx.gates.test.ts` (index.ts builds from `tradedExchanges`),
`mcx.segment.test.ts` (the MCX re-arm hold is now Angel's MCX cut-off), `mcx.m6.orders.test.ts` (the bootstrap
planning tests switch MCX on).

### A.2 What was built

**1. The switch and the settings (`src/execution/mcxLive.ts`, store, seams).**
- `mcxEnabled` is MCX M8's stored column (`settings.mcx_enabled`, NULL = OFF). M8's five storage hunks were
  adopted **verbatim** (commit `chore(mcx m7)`), so the branches merged without a conflict.
- **New: the trader's MCX offsets** (M2's `McxEodOffsets`), three nullable columns
  `mcx_entry_start_after_open_min` / `mcx_last_entry_before_cutoff_min` / `mcx_square_off_before_cutoff_min`
  (NULL = M2's defaults 15 / 70 / 40), keys `mcxEntryStartAfterOpenMin` / `mcxLastEntryBeforeCutoffMin` /
  `mcxSquareOffBeforeCutoffMin` on `PUT /api/futures-settings`, validated merged with the stored values by
  M2's `validateSegmentEod` (square-off ≥ 32 min before Angel's cut-off; last entry before it).
  `mcxEodOffsetsOf(stored)` in `src/server/futuresSettings.ts`.
- `mcxLive.ts`: `mcxEnabledIn(db)`, `mcxHeldIn(db, lane?)`, **`mcxSupervisedIn(db, lane?)` = the switch OR an
  MCX row still open / pending**, `mcxOffsetsIn(db)`, `mcxSessionWhenSupervised(db)`, `mcxMarketOpen`,
  `mcxOpenedAt`. Every read is on a timer path and never throws (unreadable = off / defaults).
- `bootstrap.ts` fills M5's worker seams from the store (`mcxWorkerDeps(db)`): `mcx.settings` = M4's
  `McxSettings` keys (`mcxEngineSettingsOf`, M8's), `mcx.offsets` = the trader's offsets. Re-read per alert.
- M8's dashboard day view (`src/server/mcxView.ts`) now resolves with the stored offsets, so Home / Settings
  show the times the core squares off at.

**2. The gates, opened only by the switch.**
- **Gate 1:** `tradedExchanges(on)` (`src/market/segment.ts`) = `TRADED_EXCHANGES` (NSE + NFO) when off,
  + MCX when on. `src/index.ts` builds the boot resolver from `tradedExchanges(mcxEnabledIn(wired.db))`, and
  the scrip refresher's `exchanges` is now a getter re-read at every refresh.
- **The feed, the margin cache and the feed-health labels** plan an enabled `MCX:<ticker>` symbol only while
  MCX is on. Off: nothing is planned and nothing is paged (before, M6 paged a P2 "MCX futures are not loaded"
  for such a symbol). A HELD MCX contract is still subscribed by its snapshot whatever the switch says.
- **The live square-off** sweeps `MCX_FUT` while MCX is supervised (below). The paper sweep was M6's.
- `McxDailyChecks` reads the stored switch (M7a's `enabled` hand-off), so the cal27 coverage check and the
  review / devolvement checks follow it.

**3. The MCX square-off (`src/execution/squareOff.ts`).**
- `mcxLive` dep (bootstrap: `mcxSupervisedIn(db, "live")`): the LIVE lane adds `MCX_FUT`, on the MCX calendar,
  at **the trader's offset** before Angel's MCX cut-off (`mcxOffsets`), the deadline Angel's cut-off (the
  missed branch from deadline − 60 s, M7a's devolvement retry limit). `squareoff_segment_unwired` no longer
  fires for a supervised live MCX row.
- **A null MCX window** (MCX closed today, or the calendar has no data for today) is "no window today": the
  row is never swept at a guessed time and pages **`squareoff_no_window` once per row per IST day** (P1 live,
  P2 paper). Never a throw (M6 had already removed the throw).
- The MCX calendar's coverage is NOT paged here: `feat/v2`'s cal27 batch pages it from `McxDailyChecks`
  (P2 `mcx_calendar_coverage_low`), which M7 now feeds the stored switch. (M7 had a P1 of the same kind; it
  was removed at the merge: one level per kind.)

**4. The supervisor (`src/execution/supervisor.ts`).**
- **`canActFor(row)`**: every placement decision asks the row's (or the broker order's / orphan's) segment:
  NSE rows the NSE trading window, exactly as before; MCX rows `mcxTradingWindow` (bootstrap: the MCX
  session while MCX is supervised). Orphan orders: an early return only when both windows are closed.
- **From Angel's MCX cut-off** (close − 15, − 45 on a devolvement day) the MCX profile's `inRearmHold` is
  true: Angel accepts no fresh intraday order and its RMS owns the row. The supervisor pages **P1
  `mcx_cutoff_hold`** (once per row per day) instead of a re-arm that would be refused; the square-off's
  missed branch re-arms before the cut-off (as NSE equity's) and never from it.
- `afterClose` ('eod' vs 'manual') uses the trader's offsets (`mcxOffsets`) — the M7a carry-over.

**5. The evening schedules, on the union while MCX is supervised.**
- **Cadence:** `supervisorInterval(now, isTradingDay, mcxSupervised)` = 15 s in NSE hours (unchanged) and
  from 15 min before the MCX open to 5 min after its close; `fastStopsInterval` (the 2 s stop pass) follows
  it. Exposed as `wired.supervisorInterval` / `wired.fastStopsInterval`; `index.ts` uses them.
- **Session:** `SessionManager.extraSession` (bootstrap: `mcxSessionWhenSupervised`). An NSE day runs to the
  MCX close (a session lost at 20:00 is auto-minted again); an evening-only day (an NSE holiday) auto-mints
  at the MCX open − 15 (16:45) and pages `no_session` at the MCX open + 10 (17:10, 09:10's analogue). This is
  the M5 hand-off: an MCX alert on an evening-only day no longer waits on an NSE-only auto-mint.
- **Capital page** (R4's monitor, through `startAlerting`): the same union day (17:10 on an evening-only day;
  until the MCX close on an NSE day).
- **Feed watchdog per market** (`FeedManager.markets`): a subscription's staleness is watched only while ITS
  market is open (exchangeType 5 = MCX while supervised, everything else NSE hours); the no-tick reconnect
  runs only when some subscription's market is open. Without `markets`, one market for every subscription —
  the old code path, now a special case of the same loop.
- **Health model:** market hours = NSE hours OR the MCX session while supervised (so `supervisor_failing`,
  `supervisor_stale` and the readiness checks cover the evening); the open instant is the MCX open in the
  MCX evening.
- **Exit-watchdog deadlines** were already per segment (M1 / M7a); no change needed.

**6. Carry-overs closed here.**
- The MCX lockout key: an MCX stop-loss locks `FUT:MCX:<u>` (`orderManager.ts` `lockOut`, M4's key); NFO
  still `FUT:<u>`.
- M3b: P1 **`scrip_refresh_window_empty`** (once a day, MCX on) when `SCRIP_REFRESH_AT` is at or after the
  MCX open — the daily refresh would never run.
- Trader labels for `squareoff_no_window`, `mcx_cutoff_hold`, `scrip_refresh_window_empty`.

### A.3 Why NSE / NFO are unchanged with MCX off

With `mcxEnabled` unset and no MCX row: `tradedExchanges(false)` is `TRADED_EXCHANGES`; the feed / margin /
label plans skip only `MCX:` symbols; `mcxLive` is false (the live square-off segments are NSE's); the
supervisor's NSE rows use the same window and the orphan-order early return reduces to the old one;
`supervisorInterval` / `fastStopsInterval` return the NSE value first and add nothing; `extraSession` is null,
so the SessionManager's and the capital page's day is exactly the configured NSE one; `FeedManager.markets`
never opens "MCX" and every subscription is NSE, so the loop computes the old values; the health model ORs
false; the worker reads the MCX seams only for MCX symbols; NFO's lockout key is unchanged. The golden days
(`test:sims`) pass.

### A.4 Decisions taken here (flag if you disagree)

1. **"MCX supervised" = the switch OR an MCX row held.** Everything that protects a position (the live MCX
   square-off, the evening cadence, the 2 s stop pass, the feed watchdog's MCX hours, the session's MCX day)
   follows it, so switching MCX off mid-evening never abandons an open MCX position. New entries follow the
   switch alone (`segment_disabled`).
2. **Turning MCX on takes effect for contracts at the next scrip refresh (08:30) or a restart** (the resolver
   is built from the switch). Until then MCX alerts SKIP `contract_unresolved`, the feed pages the P2 "MCX
   futures are not loaded", and the daily checks page P2 `mcx_review_check_failed`. Turning it OFF is
   immediate (`segment_disabled`, nothing planned).
3. **The MCX margin budget** is M8's stored `mcx_margin_budget`, not a morning-confirmed `day_state` figure
   (03 §3.5 proposed confirming it with the capital). The trader sets it on Settings → MCX.
4. **The MCX offsets are stored** (three columns) though M8's Settings card does not edit them yet: the API
   accepts them, the core and the dashboard view use them. Unset = M2's defaults.
5. **No re-arm from Angel's MCX cut-off** (P1 `mcx_cutoff_hold`): Angel refuses fresh intraday orders then.
6. **The no-session / capital page on an MCX-only day is the MCX open + 10 min** (17:10), the auto-mint the
   open − 15 (16:45).

### A.5 Not done in Part A (owners)

- **Prince / R4 / R5 decisions (03 §7 "From Prince" 2–4), no code here:** the daily digest is still 15:45
  (one after the MCX close?); the trace prune is 16:00 by default — inside MCX hours: with MCX on set
  `TRACE_PRUNE_AT` / `TRACE_PRUNE_BLOCKED_IST` to a slot outside MCX hours (env, `maintenanceScheduleFromEnv`); the nightly
  backup at 16:10 (systemd timer, R5) and the deploy guard (R5) are not MCX-aware.
- **After the canary:** `freezeQty − 1` (M1's cap) and the `qtyUnit` / `pointValue` table (`MCX_SPEC_UNVERIFIED`).
- **MCX NRML** (`expiringCarry`, `unwired`): carry-forward is hard-disabled; nothing to page.
- **M8 follow-up:** an editor for the three offset keys on Settings → MCX (the API accepts them).
- **Part B:** the golden days M01–M12, the K-list drills, DST.
