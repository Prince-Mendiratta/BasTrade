# Testing: which suite runs when

Every small change used to run everything: the serial core suite twice (~2 min each), the typecheck,
the web tests and both golden days (~7 + ~9 min). Now there are **tiers**. Pick the smallest tier the
table below allows, and run the bigger ones only where it says so.

All core tiers run from the repo root. They keep the suite-wide **network guard** active in every
parallel worker (tests/setup/networkGuard.ts, proven by tests/unit/networkGuard.parallel.test.ts):
no test can reach production, Angel One, or the VM's live services on :8080 / :3000 / :8787.

## The tiers

| Script | What it runs | Typical wall time | When |
|---|---|---|---|
| `bun run test:quick` | What your change can affect: the core typecheck (incremental) and `bun test --changed` (parallel) plus a mapping layer; the web lane only if `web/` changed. It prints the plan. | 3–12 s | While coding, as often as you like. |
| `bun run test:unit` | `tests/unit` only, in parallel. | ~1 s | A quick sanity pass on pure logic. |
| `bun run test:core` | The **whole** core suite **once**: typecheck ‖ every test file in parallel, then the serial latency lane. | 15–20 s (up to ~27 s when the VM is busy) | Before every commit you hand over. Before every merge into `feat/v2`. |
| `bun run test:web` | Web typecheck + Vitest. Add `-- --e2e` for both Playwright suites. | ~15 s (+ Playwright) | Any change under `web/`. Playwright uses fixed ports 47613–47616 (`E2E_*_PORT` to override), so run only one Playwright suite at a time on this VM. |
| `bun run test:sims` | Both golden days (equity + futures) **concurrently**, on the skip-idle sim clock. | ~1 min (was 7 + 9 min) | When the table says so (order flow, timing, session/feeds, square-off, the sim, the scrip master). |
| `bun run test:sims:stress` | Both golden days **under load**: the core suite runs in parallel, back to back, until the days end. `-- --pairs 3` runs 3 pairs (6 sims) at once. Zero unexplained P1s required. | ~2 min | After a change to the sim clock or to anything timing-related; part of `test:release`. |
| `bun run test:release` | `test:core` **×2** (the flake check) → `test:web --e2e` → `test:sims:stress`, one after another. | ~4 min + Playwright | Before every production deploy. Nightly. |
| `bun run test:timings` | The core suite with a per-file and per-test timing report. `-- --write` refreshes `tests/timings.json`. | ~25 s | When the suite feels slow, or after adding slow tests. |
| `bun test` | Plain Bun: the whole core suite, serially, in one process (tmpfs and the guard still apply). | ~70 s (was ~130 s) | Still works (the deploy pre-flight may use it). Prefer `test:core`. |

Run the core suite twice **only** in `test:release`. Everywhere else, once is enough.

Playwright needs the browser build its version expects. If `test:web -- --e2e` fails with
"Executable doesn't exist at …/ms-playwright/chromium_headless_shell-NNNN", run this once:
`cd web && npx playwright install chromium`. On 2026-12-03 this VM's cache held build 1243, but
Playwright 1.60 wants 1223.

## What changed → what to run

`test:quick` applies the first rows automatically and prints which files it chose and why. When it
says "golden days: run `bun run test:sims`", do that before you hand over.

| You changed | Run | Notes |
|---|---|---|
| Docs or comments only (`*.md`, `docs/`, `pine/`, comment/whitespace edits in code) | nothing | `test:quick` compares the parsed token streams, so it says "nothing to run". |
| `web/**` only | `test:web` | Add `-- --e2e` if you changed routes, flows, the core client or a Playwright spec. |
| A test file or a test helper only | `test:quick` | It selects the tests that import the helper. |
| **A new test** | Run it **alone ×5**: `bun test ./tests/…/x.test.ts --rerun-each=5`. Then `test:core`. | It catches order and timing flakiness before it reaches everyone. |
| `src/engine/**`, `src/store/**`, `src/observability/**`, `src/util/**`, `src/server/**` (dashboard API), `src/backtest/**`, `src/canary/**`, `scripts/**` | `test:core` | |
| Order flow: `src/execution/**` (order manager, exits, square-off, reconciler, supervisor) | `test:core` + `test:sims` | |
| Session, feeds, order updates, the scrip master: `src/broker/**` | `test:core` + `test:sims` | |
| Process wiring and timing: `src/index.ts`, `src/bootstrap.ts`, `src/server/webhook.ts`, `lifecycle.ts`, `session.ts` | `test:core` + `test:sims` | |
| The sim: `src/sim/**`, `scripts/sim-run.ts`, `scripts/angel-sim.ts`, `scripts/tv-emulate.ts` | `test:core` + `test:sims` | |
| A DB migration (`src/store/schema.sql`, `db.ts` migrations) | `test:core` + `test:sims` | The real core boots on it in the sim. |
| `package.json`, `bun.lock`, `tsconfig.json`, any `bunfig.toml`, `tests/setup/**` | `test:core` (+ `test:web` for web deps) | `test:quick` runs the whole core suite for these. |
| A production deploy | `test:release` | |

## Who runs what

- **While coding:** `bun run test:quick`.
- **An agent, before reporting or handing over a commit:** `bun run test:core`, once, green. Add
  `test:web` and `test:sims` where the table says so. Paste the summary block (the `── test:core ──`
  lines) into the report. A new test also gets its ×5 solo run.
- **The lead, before merging into `feat/v2`:** `bun run test:core` on the merged tree. Add `test:web`
  if the merge touches `web/`, and `test:sims` if anything in the merge is in a `test:sims` row.
- **Before a production deploy, and nightly:** `bun run test:release`.

## How the core suite runs (`test:core`)

1. **The typecheck** (`tsc --noEmit --incremental`, ~2 s warm, ~6 s cold) runs alongside step 2.
2. **The parallel batch:** every core test file except the latency lane, in
   `bun test --parallel=N` (N = `BASTRADE_TEST_WORKERS`, else min(8, cores / 2): the VM is shared,
   and 12 workers measured no faster than 8). Each file runs in a fresh global (`--isolate`, Bun's
   default with `--parallel`). The slowest files start first (`tests/timings.json`).
3. **The latency lane**, serially, after the batch: the tests whose assertion is a wall-clock
   budget (`scripts/test-lib.ts` `LATENCY_LANE`). They are not measured against 8 busy workers.

**Temp dirs live on tmpfs.** `tests/setup/testEnv.ts` (preloaded after the guard) points `TMPDIR` at
`/dev/shm/bastrade-test-<uid>/<pid>` for each test process. The stores keep the production pragmas
(WAL + `synchronous=FULL`), but an fsync on tmpfs is free. It was most of the old wall time: on this
VM's disk, `squareOffDrills` alone took 22.8 s; on tmpfs it takes 0.95 s. Parallel fsyncs on the disk
also stalled each other into hook timeouts. Tests whose budget **is** the fsync (the webhook latency
budget) use `diskTmpdir()` from `tests/helpers/tmp.ts` and run in the latency lane. Set
`BASTRADE_TEST_TMPFS=0` to run everything on the real disk.

## Writing tests that stay parallel-safe

- **Ports:** always `port: 0` (or `freePort()`), never a fixed number.
- **Files:** `mkdtempSync(join(tmpdir(), "bastrade-…-"))`, removed in `afterEach` / `finally`. Never a
  fixed path, never the repo tree.
- **Globals:** restore anything you swap (`process.env.X`, `setLogger`, `Date`). Bun isolates files
  from each other, but tests within one file share a global.
- **Timing budgets:** a p50/p95 or µs-overhead ceiling goes in the latency lane (`LATENCY_LANE` in
  `scripts/test-lib.ts`). Use `diskTmpdir()` only if the fsync is part of the budget.
- **Child processes:** a test that `Bun.spawn`s code must list it in `SPAWNED_ENTRIES` in
  `scripts/test-lib.ts`, so `test:quick` selects it when that code changes.
  `tests/unit/testInfra.test.ts` enforces this.
- **Real sleeps:** wait for a condition, not for a fixed time. A fixed sleep slows every run, and
  under load it is either too short (a flake) or too long (wasted time).

## `test:quick` in detail

1. **The changes:** `git diff --name-only <base>` plus untracked files. `<base>` is `HEAD` by default.
   With `--base feat/v2` it is the merge-base, so you get what this branch changed.
2. **Each file is classified:**
   - docs → nothing;
   - a comment- or whitespace-only edit → nothing;
   - `web/` → the web lane;
   - a suite-global file → the whole core suite;
   - core code → Bun's `--changed` import-graph selection;
   - any other file (fixtures, contracts, `schema.sql`) → the tests that mention it, directly or
     through a module they import.
3. **The mapping layer** adds what an import graph cannot see:
   - **Child processes.** The sim e2e runs `src/index.ts` as a child process, so a change anywhere
     in the core's import closure selects it. The same goes for `live-canary`, the lock holder and
     the clock preload.
   - **Data files** that are read with `fs`.
4. **It runs** the core typecheck alongside the selected files in parallel. Selected latency-lane
   files run in the parallel batch here, which trades rigour for speed; `test:core` still runs them
   serially. Then it runs the web lane.
5. `bun scripts/test-affected.ts --list` prints the plan without running anything.

## Reading the timing report (`bun run test:timings`)

```
── core suite timings (8 workers + serial latency lane) ──
  PASS  batch (8 workers)            …      files / pass / fail
  PASS  latency lane (serial)        …
  wall …  · sum of per-file times …  · N files

  slowest 15 files (wall ms each; the first is the parallel critical path)
  …
  slowest 15 tests
  …
```

- **Wall vs sum.** The sum of per-file times divided by the worker count is the floor if the work
  spread perfectly. The real floor is the **slowest single file**, because a file never splits across
  workers. When the top file is close to the batch wall time, that file is the critical path.
  Splitting it or speeding it up is the only way to go faster.
- **Why a file is slow.** It is almost always waiting, not computing. Look for:
  - a real `Bun.sleep` or `setTimeout`;
  - a sim clock running at a fixed speed;
  - a spawned child process (`bun run script.ts` costs ~0.3–1 s to boot);
  - an fsync'd DB on the real disk;
  - a deliberately slow loop (a 1500-request flood, 150 alerts, 300k rows).
- `--serial` measures each file alone (its own cost, no contention). The default measures it as
  `test:core` runs it.
- After adding slow tests, refresh the scheduling seed: `bun run test:timings -- --write`, and commit
  `tests/timings.json`.

## The golden days (`test:sims`, `scripts/sim-run.ts`)

`sim-run` boots the REAL core against angel-sim on a simulated clock. The runbook is
`docs/runbooks/practice-session.md`.

- **`--clock skip` (the default): skip idle stretches.** The clock JUMPS over time in which nothing
  can happen. It jumps only when both processes are provably idle, and only up to the earliest
  pending timer of either process, so no timer fires early and none is skipped. "Provably idle"
  means:
  - no request, response body, socket handshake, child process or file write is in flight;
  - every socket message has been received;
  - both event loops have settled.

  While anything is in flight, time FLOWS. In skip mode it flows at ONE speed, the focus speed
  (10×), all day. The idle stretches are jumped anyway, so the warp speed only ever applied while
  something was in flight. That is exactly where 100× hurt: a 5 s REST read was 50 ms of wall
  time. The warp speed still paces angel-sim's price loop and the poll pauses, as before.
- **Stalls freeze time (the lease).** Every clock is clamped to a lease that the driver extends only
  ~20 ms of wall time ahead, and only while the core's heartbeat is fresh. If either process stalls
  (a loaded VM, GC), the time freezes instead of racing ahead, and it resumes from where it froze.
  This is the fix for the "golden day flakes under load" P1s (`ltp_no_ticks`, `ltp_symbol_stale`,
  `positions_unreadable` at random times): in the old mode, a 150 ms stall at 100× was 15 s of sim
  time with no ticks. The report's `skip-idle clock` line counts the freezes. The P1 rules are
  unchanged. Details are in `src/sim/skipClock.ts`.
- **`--clock warp`: the old mode.** Fast-forward only: 10× in the focus windows, 100× between them.
  It has no lease, so it still flakes under load. A futures run failed that way on a busy VM.
- **`--days equity,futures`** runs both days concurrently, each in its own process tree with its own
  ports and temp dir. `test:sims` is exactly that.
- **The in-suite sim e2e** (`tests/sim/simRun.e2e.test.ts`, part of `test:core`) runs a short day on
  the skip clock.
