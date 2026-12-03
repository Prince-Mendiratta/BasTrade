# Test-suite speed and test tiers: the report (feat/v2-testinfra, 2026-12-03)

The rules for which suite runs when are in [`docs/testing.md`](testing.md). This file records what
was measured, what changed and why, and what is left.

## Summary

Every change used to run everything:
- `bun test` serially, about 130 s, usually twice;
- the typecheck;
- the web tests;
- both golden days, 7 + 9 min.

Now there are tiers (`test:quick`, `test:unit`, `test:core`, `test:web`, `test:sims`,
`test:sims:stress`, `test:release`, `test:nightly`, `test:timings`).
- The whole core suite runs in about 20 s, in parallel, with the network guard active in every
  worker.
- Both golden days run concurrently in about 1 min, with results identical to the old mode.
- The golden days no longer flake under load.

## Before and after

| | Before | After |
|---|---|---|
| Core suite | `bun test` serially: 132 s (×2 per change) | `test:core`: **18.6 s** on the merged tree (239 files, 8 workers, load 5); **28.7 / 29.1 / 29.3 s** at `--workers 4`. Before the merge (202 files): 16–24 s, under load 7–14. |
| Flakes | 4 failures in 1 of 10 parallel runs (disk fsync stalls → hook timeouts) | **0 in 23** consecutive `test:core` runs (two loops of 10, then 3 on the merged tree at 4 workers) |
| `bun test`, plain | 132 s | ~70 s (tmpfs, the skip-clock e2e) |
| Typecheck | `tsc --noEmit`: 6.2 s | incremental: 2.1–3.8 s warm, ~6 s cold |
| In-suite sim e2e | 22.5 s | 2.6–3.8 s |
| Equity golden day | 409.5 s (both runs) | 53.6–62 s (merged tree: 53.7 s) |
| Futures golden day | 560.8 s | 42.4–54 s (merged tree: 44.3 s) |
| Both days | ~16 min, one after the other | `test:sims`: ~1 min, concurrently |
| `test:quick`, sample changes | — | engine file: 6.8 s (80 files); web-only file: 10.2 s; docs-only: 0.24 s; comment-only: 0.26 s |
| `test:release` | ~20 min or more | 123 s (core ×2, web, sims). Playwright failed: the browser is missing on this VM, see the end. |

## The 15 slowest files before, and why

These were measured serially on the real disk, before any change. The second column is the same file
in the parallel run on tmpfs, after the changes.

| File | Before | After | Why it was slow |
|---|---|---|---|
| e2e/squareOffDrills | 23.4 s | 1.1 s | 43 tests, each with a fresh FILE DB (WAL + FULL): every commit fsynced on the VM disk |
| sim/simRun.e2e | 22.5 s | 3.8 s | the real core on the sim clock, fast-forward only (30× / 200×) |
| e2e/restartDrills | 8.4 s | 1.2 s | file DB; restarts reopen it (fsync) |
| integration/canary.dryRun | 7.4 s | 7.3 s | spawns `live-canary` (Bun boot ~0.3–1 s each). Three signal tests wait `--settle-ms 1500` to land a signal mid-flow. **Now the batch's critical path.** |
| e2e/r3a.drills | 7.0 s | 1.5 s | file DB + mock-socket reconnect waits |
| e2e/inboxDrills | 6.7 s | 0.9 s | file DB crash / restart drills (fsync) |
| integration/inbox.worker | 5.6 s | 5.7 s | one test waits ~5 s: the order manager's default unknown-order lookup sleeps for real |
| integration/r3a.feedManager | 3.6 s | 3.7 s | real reconnect backoff (40 / 80 / 160 / 320 ms …) and `waitFor` polling |
| integration/inbox.latency | 3.6 s | 4.4 s | 150 webhooks, each with a real fsync, by design (the serial lane, real disk) |
| integration/reconcilerNoSession | 3.0 s | 3.1 s | ~1 s of real waiting in each of 3 tests |
| integration/unknownOrders.angel | 2.6 s | 2.6 s | real REST timeouts (80 ms / 1 s) and stub delays |
| unit/db.r1 | 2.6 s | 0.1 s | migration tests on file DBs (fsync) |
| e2e/tradeProduct | 2.4 s | 0.2 s | file DB |
| integration/gapFlattenRecovery | 2.0 s | 2.3 s | 1 s waits (a timed-out exit while the book is unreadable) |
| integration/trace.overhead | 2.0 s | 1.9 s | a deliberate A/B microbenchmark (the serial lane) |

The merge added `e2e/alerting` (R4): 10.5 s of mostly waiting. It now shares the
batch's critical path with `canary.dryRun`.

## Parallel-safety fixes

- **Temp dirs on tmpfs** (`tests/setup/testEnv.ts`, preloaded right after the network guard by
  every `bunfig.toml`):
  - each test PROCESS gets `TMPDIR=/dev/shm/bastrade-test-<uid>/<pid>`, named by pid because
    `--isolate` re-runs the preload for every file with a fresh `process.env`;
  - the directories of dead workers are swept at the next preload and after `test:core`;
  - `BASTRADE_TEST_TMPFS=0` opts out;
  - this removed the fsync stalls that made parallel runs time out. It also removed most of the
    wall time.
- **The real disk where the fsync IS the budget.** `diskTmpdir()` in `tests/helpers/tmp.ts` is used
  by:
  - `inbox.latency`;
  - `inbox.flood`'s real alert.

  R4's `alerting.e2e` failed on tmpfs after the merge. It assumed its webhook run would outlast the
  notifier's retry backoff, which held only on a slow disk. It now waits (bounded) until the
  notifier is failing and retrying, and then measures. So it runs on tmpfs again: it was a timing
  race, not a durability need.
- **The serial latency lane** runs `inbox.latency`, `inbox.flood`, `latency`, `trace.overhead` and
  `recorder.overhead` alone, after the batch.
- **The network guard, proven in every worker.** `tests/unit/networkGuard.parallel.test.ts` runs 6
  probe files under `bun test --parallel=3`:
  - each probe swaps the guard's inner implementations for recorders;
  - it then tries production, Angel and the VM's live ports through fetch, the global WebSocket, the
    `ws` client, `node:http(s)` and `Bun.connect`;
  - every call must throw "Network blocked in tests" with the recorders untouched, in ≥ 2 distinct
    worker pids.
- **Already safe.** No test used a fixed port or a shared path. The 4 tests that change `process.env`
  restore it.
- **Load-aware workers.** min(8, cores / 2, max(2, cores − load average)). Parallel runs use a 15 s
  default per-test timeout (a test's own timeout wins). See "A shared VM with many agents" in
  `docs/testing.md`.
- **Pinned by tests.** `tests/unit/testInfra.test.ts` checks:
  - the preload order in every `bunfig.toml`;
  - the lane;
  - the script's test-file list against Bun's own discovery;
  - the spawn map: every test whose IMPORT CLOSURE spawns repo code is declared or exempted with a
    reason;
  - the load-aware default;
  - `test:quick`'s classification and mention scan, including the ASI and directive cases.

## What is left serial, and why

- **The latency lane** (5 files, ~7–15 s depending on load). Their assertions are wall-clock
  budgets. Measured against 8 busy workers they would be meaningless, or flaky. `test:quick` runs
  them in the parallel batch (speed over rigour); `test:core` never does.
- **Tests inside one file.** Bun runs them one after another. `canary.dryRun`'s three 2.1 s signal
  tests and `alerting.e2e` (10.5 s) set the batch's floor (~8–11 s). Going faster means changing
  those feature tests, which is out of scope here.
- **`test:release`'s phases**, one after another: core ×2, e2e on the disk, web, sims. The lane
  must not share the CPU. The golden days run under load ON PURPOSE (`--stress`).
- **The two golden days run concurrently** with each other, each in its own process tree.

## The rules: what changed → what to run

This is the short form; [`docs/testing.md`](testing.md) has the full table and who runs what.

| You changed | Run |
|---|---|
| Comments or whitespace only, in code | nothing. `test:quick` proves it: the same AST, the same directives, no parse error. |
| Docs, `*.pine`, fixtures, any non-code file | `test:quick`. Its mention scan runs every test that reads the file. |
| `web/**` only | `test:web`, plus `-- --e2e` for flows, routes or Playwright specs |
| A new test | run it alone ×5 (`--rerun-each=5`), then `test:core` |
| engine, store, observability, util, backtest, canary, notify, config, dashboard, scripts | `test:core` |
| `src/server/**` (the API the dashboard consumes) | `test:core` + `test:web -- --e2e` |
| `src/execution/**`, `src/broker/**`, `index.ts`, `bootstrap.ts`, `src/sim/**`, sim scripts, `schema.sql` / `db.ts` | `test:core` + `test:sims` |
| `package.json`, `bun.lock`, `tsconfig.json`, any `bunfig.toml`, `tests/setup/**` | `test:core` |
| A production deploy | `test:release` (nightly: `test:nightly`) |

Agents run `test:core` once before handing over, plus web and sims where the table says. The lead
runs `test:core` on the merged tree before merging. The core suite runs twice only inside
`test:release`.

## The golden days: the skip-idle clock

- **The design.** A shared, memory-mapped offset JUMPS the sim time over idle stretches. It jumps
  only when both processes report nothing in flight, and only up to the earliest pending timer of
  either process. Timers fire at their due sim times, in order. Details are in
  `src/sim/skipClock.ts`.
- **One flow speed.** While something is in flight, time flows at the focus speed (10×) all day.
- **The lease.** A stalled process freezes the time instead of letting it race ahead.
- **Results are identical to the old mode** (`--clock warp`) on seed 1. Reports were diffed on
  scenario checks, morning checks, P1 kinds and counts, P1 verdict, invariants, crashes and counts:
  - equity: 2 warp runs and 6 skip runs, all identical;
  - futures: warp run 2 and 6 skip runs, all identical. Warp run 1 failed on its own: an
    `ltp_no_ticks` P1 at 10:17:50, a load stall at 100×.
- **The flake under load.** It was reproduced and fixed, and the P1 rules are unchanged. Sim time
  was derived from wall time, so a stalled process lost `stall × speed` of sim time. The result was
  no ticks (→ `ltp_no_ticks` / `ltp_symbol_stale`), or a REST read past its 5 s sim timeout
  (`positions_unreadable` at 13:03:43, seen with 6 sims + load). The fix is the flow speed plus the
  lease.

**The stress check** (`test:sims:stress`, part of `test:release`). The days run while the core suite
runs in parallel, back to back:

| Run | Result |
|---|---|
| 1 pair, load average ~30 | PASS |
| 3 pairs (6 sims) + load, 3 rounds | 18 / 18 days PASS, 0 unexplained P1s |
| The same 3-pair setup, before the fix | 1 of 6 days failed |

## test:quick: verified on sample changes

| Change | Plan | Wall |
|---|---|---|
| `src/engine/decide.ts` | 80 files (90 after the merge): `bun test --changed` plus the sim e2e, which the mapping adds because it spawns `src/index.ts` | 6.8 s |
| `web/app/lib/format.ts` | no core tests; web typecheck + `vitest --changed` (21 files) | 10.2 s |
| `docs/testing.md` with no reader, or an unread plan doc | nothing | 0.24 s |
| A comment in `decide.ts` | `noop` | 0.26 s |
| `src/server/static.ts` | 64 tests, plus the web lane and a Playwright reminder | — |
| `src/dashboard/app.js` | 63 tests: no test imports it, so the mention scan finds `static.ts`'s readers | — |
| `docs/specs/tradingview-alert-setup.md`, `README.md`, `script.pine` | `alertContract.test.ts` and the others that read them | — |
| `tests/fixtures/backtest/eq-golden.md` | `backtest.eq.golden.test.ts` | — |

## Playwright

`test:web -- --e2e` failed on 2026-12-03 because Playwright 1.60 wants chromium headless shell
build 1223, and `~/.cache/ms-playwright` held 1243. It worked on 30 Nov (F6 ran 23 browser tests),
so this week's machine-wide cleanup probably removed the build. To reinstall, run once from `web/`:
`cd web && npx playwright install chromium`.

The cache is global to the user, so it was NOT reinstalled here. That is Prince's call. Playwright
also uses fixed ports 47613–47616, so run one Playwright suite at a time on this VM.

## Fixed after the review: the F-1 test on a fake clock

`r3a.feedManager`'s "F-1 (T1) — no false alarm at the open" asserted 20 ms windows of REAL time. It
failed once in 46 runs under 6 sims + 8 workers. It now runs on a fake clock: `setSystemTime` freezes
`Date.now()`, which the watchdog, the feed and the order-update client all read. The watchdog is
stepped in 5 ms steps of fake time, and a forced reconnect completes while that time stands still.

The meaning is the same: no alarm before the open + window, and an alarm after it. The check is now
exact, too: `ltp_no_ticks` at the open + 125 ms, `ltp_symbol_stale` at + 165 ms, and
`order_updates_down` at + 125 ms, counted from the open. Results:
- alone ×5: 90 / 90 tests passed;
- ×10 under a 2-pair stress run: 10 / 10. That stress run itself passed: 4 / 4 days, and 0
  failures in the 5 core-suite runs it used as load.

## Known, not fixed

- **`canary.dryRun` (7.3 s) and `alerting.e2e` (10.5 s)** bound the batch at ~8–11 s. Both wait
  more than they compute.
- **`inbox.worker`'s 5 s test.** Its unknown-order lookup sleeps for real.
