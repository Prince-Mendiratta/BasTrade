# MCX M7a: supervision follow-ups (report)

Branch `feat/v2-mcx-m7a`, from M1's final `5437c79`, with the latest `feat/v2` merged (`c69ff92`).
These are the parts of M7 that need no MCX order. They come from the M3a, M1 and M2 review carry-overs
in `docs/research/2026-12-03-mcx/03-mcx-code-impact.md` §4 "M7", plus R4/R5's MAINTENANCE follow-up.

Commits: `cc2ab3b` (tests, failing) → `5065d36` (fix) → `c69ff92` (merge `feat/v2`, no conflicts) →
`4fea5bf` (this report). Review (APPROVED_WITH_NITS) follow-up: `68db917` (tests, failing) → the fix
commit after it (one level per kind, the configIssues split, `mcx_checks_error` P2 only, the M7
hand-offs below).

## Results

| Check | Result |
|---|---|
| `bun test --parallel=4` (once, at the end) | **3224 pass, 0 fail** (246 files) |
| `bun run typecheck` | clean |
| Futures golden day (`bun scripts/sim-run.ts --day futures`, once) | **F01–F07 PASS**; invariants I1–I7 hold; no unexplained P1 |
| Review follow-up (touched tests only, as asked) | `tests/integration/mcx.m7a.checks.test.ts`, `tests/unit/notify.catalogue.test.ts`, `tests/unit/mcx.m7a.review.test.ts`, `tests/integration/squareOff.wiring.test.ts`: all pass; typecheck clean |
| New tests | `tests/unit/mcx.m7a.review.test.ts`, `tests/integration/mcx.m7a.checks.test.ts`, `tests/integration/mcx.m7a.supervision.test.ts`, `tests/unit/watchdog.maintenance.test.ts`; `tests/unit/mcx.segment.test.ts` updated (the MCX window is now wired) |

## What was built

### 1. The `reviewedThroughExpiry` warning (M3a review)

- **`src/market/mcx/reviewWatch.ts`** (pure).
  - `mcxWatchedUnderlyings(configs)` returns the ENABLED MCX underlyings. A TradingView MCX ticker gives
    the underlying and its nth: `MCX:NICKEL1!` and `NICKEL2!` give NICKEL, and the largest nth wins.
    A FUT config whose `underlying` is an MCX commodity also counts. NFO futures and equity are excluded.
  - `mcxReviewFindings({ watched, master, today, calendar })` walks today (or the next trading day)
    and the next N = 10 trading days.
  - On each day it finds the contract the resolver **would** pick if the review gate were not there:
    the nth contract that is tradable, or that is "unreviewed" but outside its block and roll windows.
  - The first day that pick is past `reviewedThroughExpiry` is the **stop day**.
    - Stop day today or already passed → **P1 `mcx_review_expired`**.
    - Stop day 1..10 trading days ahead → **P2 `mcx_review_expiring`**, with `tradingDaysLeft`.
    - A weekend counts as the next trading day, as the resolver counts it.
  - Each finding names the commodity (`symbol`, `underlying`), the `contract`, its `expiry`,
    `reviewedThroughExpiry` and the stop `date`. It carries `why` and the remedy `fix`: re-review the
    contract terms in `src/market/mcx/specs.ts` and move `reviewedThroughExpiry`. Both strings are at
    most 160 characters, Telegram's detail limit.
  - A failure for one commodity is listed in `errors` and never hides another commodity's finding.
- **`src/execution/mcxChecks.ts`**, `McxDailyChecks`:
  - runs on every supervisor tick, including the boot catch-up, and does the work at most every 5 minutes;
  - sends each page **at most once per IST day**, using an audit `seen:` marker, so a restart does not
    repeat it;
  - is **silent while MCX is disabled**. "Enabled" defaults to gate 1, `TRADED_EXCHANGES` including
    MCX, which is shut today;
  - with MCX enabled but no MCX master supplied, sends a P2 `mcx_review_check_failed` instead of
    skipping silently.
- **Wired** in `src/bootstrap.ts` `supervisorTick`, after the exit watchdog. `tick()` never throws: a
  failing check, or a failure before the checks run, pages **P2 `mcx_checks_error`** from inside the
  class, once a day per step. Bootstrap no longer re-pages it as a P1 through `tickAlert` (review nit 2).

### 2. The unreadable MAINTENANCE flag (R4/R5 follow-up)

- `readMaintenanceFile(path, { now, hostname, isAlive, maxMin, fs })` in `src/notify/watchdogCheck.ts`.
  `scripts/health-watchdog.ts` now calls it, and its private catch branch is gone.
- An **unreadable** flag (the file exists but reading it throws):
  - is still **obeyed**;
  - is aged by its **mtime**;
  - goes `overdue` after `maxMin` (30), exactly like a readable flag, so it sends `maintenance_stale` and
    repeats it every 10 minutes;
  - is reported by the page, which says the flag file is **UNREADABLE** and includes the error.
- If even its mtime cannot be read, the age is unknown: the flag is obeyed but not called overdue.
  `existsSync` already returns false when stat fails, so in practice this is a race only.
- Readable flags behave as before.

### 3. M2 carry-overs

- **(a) The retry deadline on "assumed" devolvement days.**
  - M2's `brokerCutoff` already returns close − 45 whenever the day's status is not "no". The deadline is
    therefore close − 45 on "assumed" days, and the square-off's per-round check (`tooLate`: now >
    deadline − margin) stops retries at `latestBeforeDeadline(close − 45)`.
  - M7a makes this real: it wires the MCX profile's `squareOffWindow` to M2's
    `squareOffWindowFor("MCX_FUT", …)`.
  - A square-off test pins it with the MCX segment injected. On Mon 1 Feb 2027 ("assumed"; close 23:55;
    deadline 23:10):
    - a round still starts at 23:08:59;
    - at 23:09:01 the watchdog takes the missed branch, with P1 `squareoff_missed` and deadline 23:10;
    - on a known normal day (4 Dec 2026), the same 23:09:01 still retries (deadline 23:40).
- **(b) P1 `mcx_devolvement_expected_missing`.**
  - Fires when the process calendar's master derivation (`mcxDevolvementFromMaster()`) has `missing`
    underlyings.
  - It names the underlyings (`underlyings`, and `why`) and gives the remedy: pass an explicit
    `expected` set without a discontinued series, or re-run the scrip refresh.
  - It is sent once per day and is silent while MCX is disabled.
  - The refresh hook `setMcxDevolvementFromMaster` is M3b's; this check reads whatever it last set.
- **(c) `mcxCalendar().configIssues`** (split by the review, nit 1).
  - An **ignored** entry while MCX is enabled → **P1 `mcx_calendar_config_ignored`**: MCX trades on the
    built-in calendar for those dates, not on what was configured.
  - An entry **applied with a warning** ("applied, check it": a deliberate override), and every issue
    while MCX is disabled → **P2 `mcx_calendar_config_issue`**. A standing override never pages P1
    every day.
  - Covers boot (the first tick) and every day after; each payload lists its issues.

### 4. M1 carry-over: the supervisor's `afterClose` per segment

- `src/execution/supervisor.ts`: the end time used for "flat → 'eod'" is now the **row's segment's**.
  - NSE rows: `settings.tradingEnd`, byte-identical. The `minHHMM(w.at, end)` clamp is unchanged for NSE.
  - MCX rows: today's MCX session close, and the MCX window is `squareOffWindowFor("MCX_FUT")`. The
    defaults give square-off at 23:00 against Angel's 23:40 in winter.
  - Result: a flat MCX row at 16:00 or 22:59 is booked `manual`, and at 23:05 `eod`.
  - On a day MCX does not trade, nothing is `eod` by the clock; only the overnight rule applies.
- `src/market/segmentProfile.ts`: the MCX profile's `squareOffWindow` is wired (the M7 hook).
  - Its other consumer is the exit watchdog's `pastDeadlineMargin`, for role-Q orders only, and no MCX
    Q order exists yet.
  - `dayOrderLapse` stays null (M6's), and MCX is **still not in `SQUARE_OFF_SEGMENTS`**:
    `squareoff_segment_unwired` still sends its page.
- `src/execution/squareOff.ts`:
  - a `segments` dependency (default `SQUARE_OFF_SEGMENTS`; production unchanged) lets tests inject
    MCX_FUT;
  - an MCX segment reads its trading day from the MCX calendar, not the NSE one. The test is Guru Nanak
    Jayanti, 24 Nov 2026: NSE is closed and MCX has an evening session, and the square-off runs at 22:30.

### 5. Trader labels

New labels in `web/app/lib/trader-labels.ts`; the alert-catalogue test passes. Each kind has **one
level**, and its label's tone matches it (review nit 2; a test checks every emit site in the class):

| Kind | Level | Tone |
|---|---|---|
| `mcx_review_expired` | P1 | urgent |
| `mcx_devolvement_expected_missing` | P1 | urgent |
| `mcx_calendar_config_ignored` | P1 | urgent |
| `mcx_review_expiring` | P2 | warn |
| `mcx_review_check_failed` | P2 | warn |
| `mcx_calendar_config_issue` | P2 | warn |
| `mcx_checks_error` | P2 | warn |

`maintenance_stale` already had a label.

## Decisions taken here (flag if you disagree)

- **"MCX enabled" is gate 1** (`TRADED_EXCHANGES` includes MCX), because there is no `mcxEnabled`
  flag yet. `McxDailyChecks` takes `enabled: () => boolean` so M7 can pass its flag.
- **Pages repeat once per IST day.** P1 `mcx_review_expired` is sent again every day the commodity
  stays stopped, and P2 `mcx_review_expiring` every day of the 10-day lead. The check is daily by
  design.
- **The P1/P2 split for configIssues** follows what the entry did and whether MCX is enabled: ignored
  while enabled is P1 (`mcx_calendar_config_ignored`); applied-with-a-warning, or anything while MCX is
  disabled, is P2 (`mcx_calendar_config_issue`). Devolvement-missing is silent while MCX is disabled,
  because only the MCX square-off reads that data.
- **A real-calendar subtlety.** MCX's 2027 holiday list is not published, so `completeUntil` is
  31 Dec 2026, and M3a adds a buffer day to 2027 contracts' windows. On the real calendar NICKEL's
  stop day is therefore 8 Apr 2027, one trading day earlier than on a complete calendar. The warning
  follows the resolver exactly. The integration test was corrected for this in the fix commit.

## Hand-offs

- **M3b (instruments/refresh):** pass `master: () => <parsed MCX master>` to
  `new McxDailyChecks({ db, now })` in `src/bootstrap.ts`. Until then, MCX enabled would page P2
  `mcx_review_check_failed` daily. Also call
  `setMcxDevolvementFromMaster(devolvementFromMaster(rows, today, prev))` on each refresh; check (b)
  reads it.
- **M7 (gates / square-off):**
  - when MCX joins `SQUARE_OFF_SEGMENTS`, the per-segment trading day, the wired window and the retry
    deadline are already in place;
  - **a null MCX window must not throw** (review). In `src/execution/squareOff.ts` `runSegment`
    (lines ~155–167), `windowOf()` throws when the segment's window is null, and it is called for
    every open/pending MIS row BEFORE the `tradingDay &&` check. The MCX window is null on a day MCX
    does not trade (an MCX holiday such as 25 Dec, or past the calendar's data). Once MCX_FUT is
    swept, an MCX row on such a day would make `runSegment` throw on every tick: P1 `squareoff_error`
    each tick, and the segment's other MCX rows skipped. M7 must treat null as "no window today" (skip
    the row, never sweep it at a guessed time) and page once per row per day;
  - **`afterClose` uses the default MCX offsets**, not the trader's: the supervisor calls
    `profile.squareOffWindow(today, { settings })` with no `mcx` input, so the MCX square-off time it
    compares against is `DEFAULT_MCX_EOD_OFFSETS`' (23:00 in winter). Pass the stored offsets there
    (and in the exit watchdog) when they become settings;
  - the square-off's `coverage()` still reads the NSE calendar only. MCX's `coverageWarning`
    (holidays, verified closes, devolvement days) is not paged yet;
  - pass the trader's MCX offsets (`input.mcx`) once they are stored settings;
  - pass `enabled` to `McxDailyChecks` if `mcxEnabled` becomes a config flag.
- **Not touched:** `canActFor(row)`, the union cadence, the feed watchdog per segment, and the MCX
  DAY-order lapse. These are the rest of M7 and M6.
