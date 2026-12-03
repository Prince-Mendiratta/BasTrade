# Runbook: the end-of-day square-off and the NSE calendar (Wave 2 R3b)

## The times (THE TRADER'S DECISION)

| Setting | Default (proposal) | What it does |
|---|---|---|
| `lastEntryTime` | **14:55** | No new entry after this (IST, inclusive). The entry window ends at the earlier of `tradingEnd` and this. |
| `squareOffTime` | **15:00** | Our own square-off of every open **MIS equity** position, live and paper. Must be before 15:10. |
| `futSquareOffTime` | **15:10** | Our own square-off of every open **MIS futures** position. Must be before 15:15. On a contract's expiry day the expiring contract is out by 15:15 at the latest. |

Set them from the dashboard API (`PUT /api/settings`); the API refuses `squareOffTime ≥ 15:10`,
`futSquareOffTime ≥ 15:15`, either square-off before 09:15, and a `lastEntryTime` that is not
strictly before `squareOffTime`. The futures backtest refuses `--last-entry` after `--square-off`.

**Why the old 15:15 is wrong.** v1 squared paper MIS off at `tradingEnd` (15:15) and did nothing
live. Since 3 Aug 2026 Angel auto-squares equity MIS at **15:10** (₹20 per executed order), so a
15:15 square-off could never run first; and SmartAPI refuses order entry **15:15–15:20**, so it
could not even be placed. Angel squares F&O intraday at **15:20**. From 7 Dec 2026 the closing
auction runs 15:30–15:40 (stop-loss orders on auction stocks are refused 15:15–15:40).
(`docs/research/2026-11-28-algo/01-regulation.md`, `06-futures.md`.)

## What happens at the square-off time

Every supervisor-loop tick (15 s in market hours) and once at boot:

1. For each open MIS row (CNC and NRML are **never** squared off):
   1. `eod_state='squaring'` is written first, so the supervisor will not re-arm the legs.
   2. Unknown legs are swept (R1's rules), then the **target**, then the **stop** are cancelled and
      each cancel is **proven**: the ORDER BOOK must show the leg cancelled / rejected / complete.
      **An acknowledged cancel is not proof** — Angel can hold it "cancel pending" and the leg can
      still fill; the book is re-read with a short backoff, and a leg still working ends the round
      (`squareoff_cancel_unproven`): it keeps protecting and the guard keeps counting it. A leg that
      executed meanwhile is booked as that exit (a stop keeps its lockout) and nothing else is sent.
   3. ONE exit for the **held** quantity (partial exits excluded) is sent through the order policy's
      `flatten` as role **Q** (`B<yymmdd>Q…` tag), through the exit-capacity guard: a marketable LIMIT
      off the live price for equity `limit_sll` (the default since Dec 2026) and futures, a MARKET for a
      legacy `market_slm` position (`docs/runbooks/order-types.md`). A LIMIT the market leaves behind is
      repriced by the exit watchdog; with no price at all the round sends nothing and keeps the stop
      (P1 `squareoff_unpriced`).
   4. Its fill books the row **`eod`**, no lockout, P&L at the real average fill.
2. When no MIS row is left, the day's `eod_run` row (date, lane, segment) becomes `done`.

The window between "cancel proven" and "exit filled" is seconds long; that is accepted (§4.5:
keeping the stop working while selling risks a double sell, which opens a short).

### Restarts and catch-up

- **Down at 15:00, up before 15:10:** the boot tick squares off at once (the catch-up).
- **Up at or after 15:10 (equity) / 15:15 (futures):** **no exit** (Angel's RMS owns the position);
  P1 `squareoff_missed`, `eod_run='missed'`. A held row with no stop and no exit in flight gets its
  **stop re-armed** right away (`squareoff_missed_stop_rearmed`) so Angel's RMS is not the only
  backstop. The supervisor books what Angel's RMS did as `eod`, at the trade-book price.
- **The safety margin (`SQUAREOFF_DEADLINE_MARGIN_S`, default 60 s):** no live round STARTS later
  than this before the deadline (to the second — 15:09:00 still squares off, 15:09:01 does not), and
  is re-checked after the session wait and before each position. A round started at 15:09:5x could
  land its exit at 15:10 (or a future's inside SmartAPI's 15:15–15:20 block). Those rows take the
  missed branch above. Every wait inside a round (the session readiness, the token re-place) stops
  30 s before the deadline.
- **The configurable times are capped accordingly:** `squareOffTime` ≤ 15:08 and `futSquareOffTime`
  ≤ 15:13 at the default margin (the deadline minus `SQUAREOFF_DEADLINE_MARGIN_S`, rounded down to a
  whole minute — `latestSquareOffTime` in `src/execution/eodTimes.ts`, the one validator the
  dashboard API and the futures CLI share). A later value is refused, because it would always be
  "missed".
- **Futures at or after 15:15:** inside SmartAPI's order-entry block no stop is re-armed (it would be
  rejected, then cascade into a flatten and P1 noise): the row is left to Angel's 15:20 F&O RMS, with
  the single P1 `squareoff_missed`. The supervisor's own re-arm obeys the same block for futures
  (15:15–15:20): no stop order, one P1 `fut_entry_block_hold`, re-armed by the first pass after 15:20.
- **Down across the close (overnight):** a LIVE MIS row still open in the DB next morning was
  squared off by Angel's RMS while we were down. The supervisor sees it flat, cancels any leg still
  working and books it **`eod`** with P&L **null** (Angel's trade book only covers today) and P1
  `mis_overnight_eod_unpriced`: take the price from that day's contract note. A PAPER MIS row from
  an earlier day is squared off at the next tick instead (P2 `eod_late`).
- **The supervisor pass failing does not stop the square-off:** each loop tick runs the square-off
  after the supervisor pass even when that pass throws (an order-book outage, a session error).
  With Angel unreadable, the live square-off holds (`squareoff_cancel_unproven`, nothing blind is
  sent) and paper still squares off.
- **Idempotent:** a `done` day does nothing more unless a MIS row turns up open again (a late
  entry fill), which is squared off too; a square-off order already sent is settled (read back)
  before anything new is sent, so a restart never sells twice. A square-off whose send outcome is
  unknown is resolved by tag first; if that cannot be proven either way it stays counted by the
  guard and pages `squareoff_unresolved` (nothing new is sent).

### Working entries at the square-off

A MIS entry still working at the square-off time is **cancelled** (never taken into Angel's
cut-off). Nothing filled → the row closes `unfilled`; part-filled → that quantity is squared off in
the same run. An open row's still-working entry remainder is cancelled before its exit.

### Failures

- A cancel that cannot be proven → P1 `squareoff_cancel_unproven`, nothing sent this tick (the
  guard would refuse anyway); the stop keeps protecting the position.
- A refused / failed / unknown exit → P1 `squareoff_failed` (or `squareoff_unresolved`), and the
  **stop is re-armed in the same tick** through the guard (P1 `squareoff_stop_rearmed`): between
  rounds a held MIS position always has a working stop or an exit in flight. The next round repeats
  cancel → exit. After **3** rounds P1 `squareoff_gave_up` fires and the protection stays; Angel's
  15:10 RMS is then the backstop. `eod_run='failed'`.
- The supervisor leaves a `squaring` row to the watchdog only while it is protected (a stop or an
  exit in flight). A `squaring` row with neither (e.g. killed between a refused exit and its
  re-arm) is treated as naked: re-armed, then the naked deadline.
- A square-off proven absent and NOT re-sent because the position is no longer held in that
  product (the trader closed it) re-arms nothing (P1 `squareoff_not_held`); the supervisor settles it.
- **Order-book outage:** each round first reads the order book; unreadable → the round does
  nothing (P1 `squareoff_book_unreadable`). If a cancel was acknowledged and the book THEN became
  unreadable, the leg may already be gone (P1 `squareoff_stop_possibly_gone` / `…target…`): it stays
  counted (no second exit), and the next readable pass re-checks it first — the supervisor re-arms
  a stop it finds cancelled, or the next round carries on with the exit.
- An exit still working after 60 s → `squareoff_stuck` (P1 live, P2 paper).
- No Angel session today → P1 `squareoff_no_session` (no live order can be placed).

### Paper

Same watchdog, same times. A paper MIS row from an earlier IST day (the process was down over the
close) is squared off at once and flagged P2 `eod_late`; its exit (a marketable LIMIT off the live
price, or MARKET for a legacy position) fills on the next tick that reaches it (with the usual adverse
slippage). `PaperBroker.runEodSquareOff` (which force-filled the protective
orders, booking some as stop-losses — R25) is no longer wired.

### Futures (expiry day)

MIS futures square off at `futSquareOffTime`. An **NRML** position in a contract expiring today is
**not** flattened (rollover is F8, the trader's choice) but pages P1 `expiry_contract_open` from
the futures square-off time.

### Open question: does Angel cancel our legs before its RMS square-off?

Unverified (audit R07; on the list for Angel). **Until we know, the supervisor's flat path is the
safety net:** after Angel's RMS squares a position off, the supervisor sees it flat (two consecutive
passes, corroborated by the trade book), cancels any of our stop / target legs still working, and
books the row `eod` at the RMS price — so a leftover leg cannot open a reverse position for long.

### Backtests

The equity and futures backtests square off when live would: `--square-off` (equity default 15:00,
futures 15:10) and `--last-entry` (equity, 14:55); every report states the time used. **The June
2026 equity results squared off at 15:15** — pass `--square-off 15:15 --last-entry 15:15` to
reproduce them.

## The NSE calendar (`src/util/calendar.ts`)

One calendar for the supervisor window, `resolveFuture`'s roll days, the square-off, the alert
worker (an alert on a non-trading day SKIPs `outside_hours`) and the futures backtest.

- **2026 — PRIMARY sources, fetched 29 Nov 2026:** NSE circular NSE/FAOP/71777 (12 Dec 2025; 15
  weekday holidays) and NSE's holiday master (`/api/holiday-master?type=trading`, CM = FO), which
  adds **15 Jan 2026** (Municipal Corporation Election – Maharashtra), declared after the circular.
- **Special sessions** (data, **read-only** by default — no entries, no square-off, the supervisor
  does not act): 1 Feb 2026 budget Sunday 09:15–15:30 (NSE/FAOP/72352); 8 Nov 2026 muhurat Sunday,
  CTS from 14:20 (NSE/CMTR/76941, NSE/FAOP/76940).
- **2027:** NSE had **not** published it on 29 Nov 2026. Only 26 Jan 2027 is included,
  provisionally (the scrip master's Monday 25 Jan 2027 expiry implies it). From **1 Dec 2026** the
  watchdog pages P1 `calendar_coverage_low` daily. **Action:** when NSE publishes the 2027 circular,
  (1) add its weekday holidays to `NSE_HOLIDAYS` (comma-separated `YYYY-MM-DD`) in `.env`, (2) set
  `NSE_CALENDAR_COMPLETE_UNTIL=2027-12-31` to declare that coverage — setting `NSE_HOLIDAYS` alone
  does NOT stop the P1 — and (3) restart. Later, fold them into the built-in list
  (`NSE_HOLIDAY_LIST`, `NSE_CALENDAR_COMPLETE_UNTIL` in `src/util/calendar.ts`).
- Expiries come from the scrip master (authoritative): e.g. the Nov 2026 contract expired Mon 23 Nov
  because 24 Nov was a holiday.

All "today" day keys (day_state, lockout, capital confirmation) are the **IST** date (R24).
