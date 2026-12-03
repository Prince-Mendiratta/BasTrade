#!/usr/bin/env bun
// test:sims — both golden days (equity + futures) CONCURRENTLY, on the skip-idle sim clock.
//
//   bun scripts/test-sims.ts                      # both days, skip clock, seed 1
//   bun scripts/test-sims.ts --seed 7 --report /tmp/sims.json   # → /tmp/sims.equity.json + /tmp/sims.futures.json
//   bun scripts/test-sims.ts --clock warp         # the old fast-forward mode (minutes longer)
//
// A thin wrapper over `bun scripts/sim-run.ts --days equity,futures` (any extra flags pass through).
// Each day is its own process tree (its own angel-sim, core, temp dir, OS-picked ports). Run it when
// docs/testing.md says so: order flow, timing, the session/feeds, square-off, the sim, the scrip
// master — and before every production deploy (test:release).

import { join } from "node:path";
import { REPO_ROOT } from "./test-lib.ts";

const argv = process.argv.slice(2);
const proc = Bun.spawn([process.execPath, join(REPO_ROOT, "scripts", "sim-run.ts"), "--days", "equity,futures", ...argv], {
  cwd: REPO_ROOT,
  stdout: "inherit",
  stderr: "inherit",
});
for (const sig of ["SIGINT", "SIGTERM", "SIGHUP"] as const) process.on(sig, () => proc.kill(sig));
process.exit(await proc.exited);
