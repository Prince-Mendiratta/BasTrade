# Trading rules v3 — GO LONG / GO SHORT / EXIT with reversal: build report

Branch `feat/v2-v3` (from `feat/v2` 0c5a66b; `feat/v2` merged in up to 12e26d5, order types included). Spec:
`docs/specs/trading-decisions-v3-signals.md` (decided by the trader via Prince, 3 Dec 2026). Alert
setup: `docs/specs/tradingview-alert-setup.md`. This report covers the build and the review-v3 fixes.

## What it does

v3 is **opt-in per symbol** (`signalMode: "v3_long_short_exit"`). Every other symbol keeps the v2
rules byte for byte (BUY opens a long, SELL a short, an opposite alert is skipped, exits only via the
stop / target / end of day; an EXIT alert on a v2 symbol is skipped `exit_not_enabled`).

| Alert | Flat | Long | Short |
|---|---|---|---|
| GO LONG (`"action":"BUY"`) | open a long | ignore (`position_exists`) | close the short, **then** open a long |
| GO SHORT (`"action":"SELL"`) | open a short | close the long, **then** open a short | ignore (`position_exists`) |
| EXIT (`"action":"EXIT"`) | ignore (`exit_no_position`) | close the long | close the short |

- **The engine** (`src/engine/decide.ts`, `src/engine/signals.ts`, pure) returns two new decisions:
  `EXIT { close }` and `REVERSE { close, to }`. A close reduces risk, so it skips every ENTRY gate (kill
  switch, capital confirmation, daily-loss halt, lockout, the symbol's enabled flag, the 14:55 last-entry
  time, caps, the price band); it needs only the exchange window (tradingStart..tradingEnd) and its own
  guards (below). The new side of a reversal is **never** decided together with the close.
- **The close** reuses the end-of-day square-off round (`OrderManager.squareOffPosition` with a `signal`
  purpose, via `closeOnSignal`): a readable book, earlier closes settled first, the stop and target
  **proven** cancelled, then ONE flatten of the held quantity as role Q through the exit-capacity guard;
  a failed round re-arms the stop. Its fill books `exit_reason = signal_exit` (EXIT) or `reversal` (no
  lockout). Before the close order, the broker's positions are read (review L4).
- **A reversal is two-phase** (`src/execution/alertWorker.ts`): phase 1 sends the close (a tracked task
  off the serial step); the alert row stays `received`, held `reverse_closing`. Phase 2 runs only once
  the close is **booked** (the fill): the same alert is decided again — now flat, through the whole entry
  gauntlet (lockout, staleness, caps, capital, hours) — and a PLACE goes through the normal reserve +
  send. `OrderManager.onExitSettled` wakes the row at once; while it waits the order book is re-read
  every 3 s (review MED-3). The new entry can only be reserved from a decision that saw the symbol flat,
  so it can never be doubled.
- **Exits of a v3 symbol:** a broker stop in POINTS from the fill (`slPoints`, default **30**), stocks
  included; **no target** by default (`targetMode: "none"`), or `fixed` with `targetPoints`. A no-target
  row never gets a target (entry fill, re-arm, supervisor). The day-end square-off still applies.

## The "strictly earlier bar" rule, and why

An EXIT — or a reversal's close — closes a position only if the position was opened by a **strictly
earlier** bar than the alert's own `{{time}}` (the position's bar comes from the alert that opened it;
without it, its fill must precede the alert's bar opening). Otherwise: `exit_older_than_position`.

Why: the trader's indicator fires **"EXIT (opposite signal)" and "GO SHORT" on the same bar close**. Their
arrival order is not guaranteed:
- EXIT first: it closes the long; the GO SHORT then waits for that close and opens the short.
- GO SHORT first: the reversal closes the long and opens the short **with that bar's time**. The EXIT,
  same bar, must not close the short it was never meant for — with "earlier or equal" it would have.
A late EXIT (TradingView's queue) is honoured past `MAX_ALERT_AGE_S`, but the same rule stops it from
closing a NEWER position. Both orders are tested (integration) and the rule is unit-tested.

## Guards (SKIP / HOLD) and pages (P1 / P2)

| Kind | Type | When |
|---|---|---|
| `exit_not_enabled` | SKIP | an EXIT on a v2 (entry-only) symbol |
| `exit_no_position` | SKIP | an EXIT with nothing to close (e.g. the 30-point stop filled first — no double exit) |
| `exit_strategy_mismatch` | SKIP | the EXIT / reversal's `strategyId` is not the position's (another indicator) |
| `exit_older_than_position` | SKIP | the position came from the same or a later bar (or the order cannot be proven) |
| `entry_cancelled` | EXIT reason | (after OT) the EXIT came while the entry LIMIT still worked: the entry was cancelled (proven), closed `unfilled` |
| `position_pending` | HOLD → SKIP | the position's entry is not known at the broker yet (no order id); held up to `MAX_ALERT_AGE_S` |
| `reverse_closing` | HOLD | a reversal waiting for its close to be booked |
| `reverse_close_failed` | SKIP + **P1** | the reversal's close failed / ended unfilled: no new side, the stop kept or re-armed |
| `exit_close_failed` | failed + **P1** | an EXIT's close failed, or the exchange acked then rejected / cancelled it (stop re-armed at once) |
| `exit_broker_flat` | SKIP + **P1** | (L4) a readable book shows Angel no longer holds it (positions, + holdings for a carried CNC long): nothing sent, the legs left untouched; the supervisor's two-pass rule settles the row. A data:null / unreadable read is unknown → the normal close runs |
| `delayed_data_alert` | SKIP + **P1** | an ENTRY from a delayed chart (`{{exchange}}` ending `_DLY`), any symbol; a delayed reversal's new side |
| `delayed_data_exit` | **P2** | a delayed chart's EXIT / reversal close — still acted on (closing reduces risk) |
| `exit_position_pending` | **P1** | an EXIT gave up waiting for its position's entry to fill |
| `bar_time_invalid` | SKIP | (L6) a v3 entry whose `{{time}}` cannot be read (no EXIT could ever close it) |
| `invalid_exit_config` | SKIP | also: a v3 EQUITY stop wider than 10% of the LTP (MED-2), a bad stop / target |
| `bad_action` | SKIP | anything but BUY / SELL / EXIT |
| `invalid_exchange` | 400 | (L5) `exchange` present but not a 1–32 char string — nothing stored |

A failed reversal round also shows the square-off machinery's own `squareoff_stop_rearmed` P1. Every
kind has a trader label (`web/app/lib/trader-labels.ts`; R4's alert catalogue test passes). New exit
reasons `signal_exit` ("EXIT alert") and `reversal` ("Reversed") are labelled on the Positions page.

## Settings and defaults

| Setting | Default | Notes |
|---|---|---|
| `signalMode` (per symbol) | `v2_entry_only` | `v3_long_short_exit` opts in; an edit that omits it keeps the stored one |
| `slPoints` (per symbol) | 30 (when unset) | v3 stop in points, equity too; equity: refused above 10% of the LTP (engine + save time) |
| `targetMode` (per symbol, v3) | `none` | `fixed` requires `targetPoints > 0`; refused on a v2 symbol |
| `reverseSettleMs` (worker) | 3000 | order-book re-read cadence of a waiting reversal |
| alert `exchange` | — | `"exchange": "{{exchange}}"` on all three templates; extra fields (`sl`, `reason`, `interval`) ignored |

Data: `symbols.signal_mode / target_mode`, `positions.target_mode / exit_signal`, `alert_inbox.exchange`
(all nullable; NULL = v2). Dashboard: the symbol dialog's "Signals" choice, "Broker stop (points)" (30),
"No target / Target in points", and for a share the stop in ₹ (points × shares) and, given a price, as a
% (warning above 3%). Contracts: `contracts/tv-alert.{buy,sell,exit}.json`.

## Review-v3 fixes (FIX_REQUIRED at 49d30a4)

- **HIGH-1** — a close the exchange acks, then rejects / cancels: `OrderManager.afterSignalCloseEnded`
  runs under the position lock from the push path (`otherExitFill`) AND the order-book paths
  (`recordSquareOffFill`, `settleSignalClose`): the stop (and a target, if any) is re-armed at once, the
  row stops being squared off, P1 `exit_close_failed` / `reverse_close_failed` — whatever the alert row's
  state. A reversal row is never stale-finished while its position is still open (its close must settle
  first); a waiting reversal that sees the close failed SKIPs `reverse_close_failed` without a second P1.
- **MED-2** — equity stop cap 10% of the LTP (engine `invalid_exit_config`, the API at save time, the UI ₹/%).
- **MED-3** — the hold loop re-reads the order book every 3 s (`settleSignalClose`: never sends).
- **L4** — broker-holds check (re-review HIGH fixed: it runs BEFORE any leg is cancelled; data:null is
  unknown; carried CNC holdings count; a flat book → P1, legs untouched). **L5** — `invalid_exchange`. **L6** — `bar_time_invalid`.
- **`_DLY`** (lead's decision) — a delayed EXIT is honoured + P2; delayed entries / new sides refused.
- **L7** (documented only) — an EXIT followed at once by a GO LONG while the EXIT's close still works:
  the GO LONG is skipped `position_exists` and not retried.

- **Re-review HIGH (from the L4 fix)** — the broker-holds check now runs BEFORE any leg is cancelled;
  `data:null` / unreadable → unknown → the normal close; carried CNC holdings count; flat → P1, legs left.
- **Race found by the v3 day (once):** the supervisor re-armed from a snapshot taken before the order
  manager's own re-arm of a failed close → the guard refused a second stop (P1 noise). `rearm` now skips a
  leg placed after the caller's `snapshotAt`.

## After the order-types (OT) merge

- `insertPending` writes BOTH `order_policy` (OT) and `target_mode` (v3), 31 columns / placeholders; v3's
  `signal` parameter and `noTarget` guards kept where OT switched to `policyOf(pos)` (protect, re-arm,
  the square-off probe and flatten). The paper reversal test now moves the price inside the
  marketable-LIMIT buffer (equity exits are `limit_sll`).
- **New:** an EXIT / reversal against a PENDING (still-working LIMIT) entry cancels it under the lock
  (`cancelPendingEntryUnlocked`) instead of waiting: nothing filled → closed `unfilled` (EXIT
  `entry_cancelled`; a reversal decides its new side at once); part-filled → the filled part is protected
  and then closed by the round; an unproven cancel → P1 `exit_close_failed` / `reverse_close_failed`.
  The engine no longer skips `position_pending` for a pending row (its guards still apply).

## Tests and results (final HEAD)

| Run | Result |
|---|---|
| `bun run test:core` (batch, typecheck, latency lane) | 3690 pass, 0 fail, 1 skip (281 files); tsc clean; latency lane 10/10 (one earlier run: a flaky R5 `ops.deploy` case, 3/3 alone) |
| web `tsc` + vitest | clean; 47 files, 400 tests (before the OT merge); `v3-symbols` 7/7 after |
| `v3Signals` alone ×5 | 35/35 each time |
| v3 day `bun scripts/sim-run.ts --day v3` | **PASS** — V01–V07, I1–I8 + I3 hold, P1s exactly as required |
| equity golden day `bun scripts/sim-run.ts` | **PASS** — 19/19, I1–I8 + I3 hold, no unexplained P1 |

New tests: `tests/unit/decide.v3.test.ts`, `tests/unit/side.v3.test.ts`, `tests/unit/store.v3.test.ts`,
`tests/integration/v3Signals.test.ts` (MockBroker + PaperBroker, 31 cases), `tests/integration/dashboard.v3.test.ts`,
`tests/integration/supervisor.v3.test.ts`, contract cases in `tests/contract/alertContract.test.ts`, tv-emulate
cases, `web/tests/v3-symbols.test.tsx`, `web/server-tests/v3-core-mutations.test.ts`, and the v3 sim day
`src/sim/goldenV3.ts`:

| Scenario | Proves |
|---|---|
| V01 | long → EXIT: 30-point stop, no target ever, stop proven cancelled, booked `signal_exit`, no lockout |
| V02 | long → GO SHORT on a SLOW (5 s) exchange: the short is sent only after the long's close FILLED; never doubled (−10) |
| V03 | the reversal's close REJECTED at placement: no short, the long keeps a working stop, P1 |
| V04 | the stop fills first: `stop_loss` + lockout; the EXIT is `exit_no_position`, no second exit |
| V05 | EXIT from another `strategyId` skipped; its own EXIT closes |
| V06 | `NSE_DLY` entry refused + P1, no order |
| V07 | EXIT close ACKED then REJECTED on arrival: a new stop at once, P1 `exit_close_failed`, broker still +5; a later EXIT closes |

Earlier runs on the loaded VM (load average ~29) failed only the P1 audit on `supervisor_stale` /
`ltp_no_ticks` / `ltp_symbol_stale` during the 100× fast-forward; a control run of plain `feat/v2`
failed the same way, so that is R4's health monitor under load, not v3. Quiet runs pass.

## Mutation proof

In a /tmp copy, the worker was mutated to open the new side as soon as the close was SENT (the engine
fed a position list without the closing row, and phase 2 started on "placed"):
- The first try passed V02: angel-sim fills in 150 ms, which hid the race. V02 was then strengthened to
  run its reversal on a 5 s exchange (`angel-sim setExchangeLatency`).
- Against the mutant, V02 then **FAILS**: "the short entry was sent only AFTER the long's close filled —
  closeFilled 09:35:06, shortSent 09:35:01". The real code passes it.
- The same mutant fails 7 integration tests in `tests/integration/v3Signals.test.ts`.

## Commits (v3 only; merges of `feat/v2` omitted)

Engine: 4e16778, e4107ea (tests) · 2aaa1dd · ed750a5 (test) · fb87f55. Flow: acf194d (tests) · dcc943e ·
e66ab13. Supervisor: 60825b4 (test) · b1c5a91. Contract / doc / tv-emulate: 8493dfc, e3020bf (tests) ·
ddec355. Dashboard: e78e851, 628681f (tests) · 31c5bc4. Web: dacd78e (tests) · 1113ceb. Sim: 0621e2d,
8937a99. Docs: 840ac38. After merging feat/v2: 49d30a4. Review fixes: 7d9ea6a, 25bd813 (tests) · b23405e,
edfc023 · a97e678 (docs).

## Open items

**For the trader / Prince to confirm:**
1. Do stocks move to v3, or stay on v2? (Per symbol; v2 is the default.)
2. The 30-point stop per instrument (NIFTY ≈ ₹1,950 / lot; commodities differ widely). Stocks are capped at 10% of the price.
3. Keep the day lockout after a stop-loss? (Kept: a stopped-out symbol also blocks a reversal's new side that day.)
4. A late GO LONG / GO SHORT does nothing (not even the close half); a late EXIT is honoured.
5. EXIT and a reversal's close run even with the kill switch off, the symbol disabled, after 14:55 or after the daily-loss halt (market open only).
6. The "strictly earlier bar" rule above.
7. `"action":"EXIT"` (no EXIT_LONG / EXIT_SHORT); a delayed chart's EXIT is acted on.

**Engineering, later:** backtests report v3 EXIT / REVERSE as skips (not replayed). The "already tried" record of a reversal is
in memory: after a crash, a failed reversal close may be retried once within `MAX_ALERT_AGE_S`.
`pine/scripts/s1-alerts.md` still says EXIT is not acted on — update it when v3 is live.
