// Suite-wide test environment (test-infra). Preloaded for EVERY `bun test` run, right AFTER the
// network guard (tests/setup/networkGuard.ts), via `[test] preload` in every bunfig.toml.
//
// TEMP DIRS ON TMPFS. Most of the suite's wall time used to be fsync: the stores open FILE-backed
// SQLite in a temp dir with the production pragmas (WAL + synchronous=FULL), and every commit is
// fsynced. On this VM's network disk one fsync costs milliseconds, and 8 parallel workers fsyncing
// at once stall each other into hook timeouts (tests/e2e/squareOffDrills.test.ts: 22.8 s on /tmp,
// 0.95 s on tmpfs). So every test process points TMPDIR at its own directory on /dev/shm:
//
//   /dev/shm/bastrade-test-<uid>/<pid>      one per test PROCESS (each --parallel worker)
//
// os.tmpdir() reads TMPDIR at call time, so every `mkdtempSync(join(tmpdir(), …))` in the suite
// lands there. Child processes a test spawns (the sim core, live-canary) inherit it. The pragmas are
// unchanged; only the medium is RAM.
//
// THE REAL DISK STAYS AVAILABLE: BASTRADE_TEST_DISK_TMPDIR holds the original temp dir. Tests whose
// assertion IS the fsync cost (the webhook latency budget) use it through tests/helpers/tmp.ts
// `diskTmpdir()`, and run in the serial latency lane (scripts/test-core.ts).
//
// OPT OUT: BASTRADE_TEST_TMPFS=0 keeps TMPDIR untouched (e.g. to reproduce a disk-only failure).
// No /dev/shm (or not writable) → TMPDIR is left alone, silently.
//
// Under `--parallel` (which implies --isolate) the preload re-runs for every test FILE in a fresh
// global, with a fresh copy of process.env and of `process` listeners. The directory is therefore
// named by the pid alone (idempotent: every file of a worker shares it), not by a random suffix.
//
// CLEANUP: tests remove what they create; an emptied per-pid directory is removed by the next
// preload's sweep once its pid is gone (an isolated global's "exit" listener does not reliably fire,
// and a SIGKILLed worker runs none), and by scripts/test-core.ts after its run. A crashed run cannot
// leak RAM for longer than until the next test run.

import { existsSync, mkdirSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { TEST_TMPFS_ROOT, sweepTestTmpfs } from "./tmpfs.ts";

const SHM = "/dev/shm";

function setup(): void {
  // The ORIGINAL temp dir (the real disk). A child process inherits the parent's value, never tmpfs.
  if (process.env.BASTRADE_TEST_DISK_TMPDIR === undefined) process.env.BASTRADE_TEST_DISK_TMPDIR = tmpdir();
  if (process.env.BASTRADE_TEST_TMPFS === "0" || !existsSync(SHM)) return;
  const mine = join(TEST_TMPFS_ROOT, String(process.pid));
  try {
    mkdirSync(TEST_TMPFS_ROOT, { recursive: true, mode: 0o700 });
    if (!existsSync(mine)) {
      sweepTestTmpfs();
      mkdirSync(mine, { recursive: true, mode: 0o700 });
    }
  } catch {
    return; // not writable: stay on the default temp dir
  }
  process.env.TMPDIR = mine;
}

setup();
