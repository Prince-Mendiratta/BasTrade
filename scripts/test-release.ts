#!/usr/bin/env bun
// test:release — EVERYTHING, before a production deploy (docs/testing.md):
//
//   1. test:core ×2      — the core suite twice in a row (the flake check) + the typecheck;
//   2. e2e on the disk   — tests/e2e once more with BASTRADE_TEST_TMPFS=0: the real disk, real
//                          fsyncs (an fsync or commit-count regression hides on tmpfs);
//   3. test:web --e2e    — web typecheck + Vitest + both Playwright suites;
//   4. test:sims:stress  — both golden days, concurrently, on the skip-idle clock, UNDER LOAD (the
//                          core suite running in parallel meanwhile): zero unexplained P1s required.
//
//   bun scripts/test-release.ts              # all of it, in order (a full report: nothing stops early)
//   bun scripts/test-release.ts --no-web     # no Node toolchain on this host
//   bun scripts/test-release.ts --nightly    # test:nightly: + 5. both golden days in the REFERENCE
//                                            # mode (--clock warp, ~10 min), which the skip clock must match
//
// The phases run one after another: the latency lane must not share the CPU with anything. The
// golden days DO run under load, on purpose (the --stress form adds it). Exit 0 only if all passed.

import { join } from "node:path";
import { REPO_ROOT, run, secs } from "./test-lib.ts";

const argv = process.argv.slice(2);
const web = !argv.includes("--no-web");
const nightly = argv.includes("--nightly");
const bun = process.execPath;
const s = (f: string): string => join(REPO_ROOT, "scripts", f);
const phases: { name: string; cmd: string[]; env?: Record<string, string> }[] = [
  { name: "test:core ×2", cmd: [bun, s("test-core.ts"), "--repeat", "2"] },
  { name: "e2e on the real disk", cmd: [bun, s("test-core.ts"), "--no-typecheck", "--workers", "4", "tests/e2e"], env: { BASTRADE_TEST_TMPFS: "0" } },
  ...(web ? [{ name: "test:web --e2e", cmd: [bun, s("test-web.ts"), "--e2e"] }] : []),
  { name: "test:sims:stress", cmd: [bun, s("test-sims.ts"), "--stress"] },
  ...(nightly ? [{ name: "golden days, warp (reference)", cmd: [bun, s("sim-run.ts"), "--days", "equity,futures", "--clock", "warp"] }] : []),
];
const results: { name: string; code: number; wallMs: number }[] = [];
const t0 = performance.now();
for (const p of phases) {
  console.log(`\n════ ${p.name} ════`);
  const r = await run(p.cmd, p.env ? { env: p.env } : {});
  results.push({ name: p.name, code: r.code, wallMs: r.wallMs });
}
console.log(`\n════ test:${nightly ? "nightly" : "release"} ════`);
for (const r of results) console.log(`  ${r.code === 0 ? "PASS" : "FAIL"}  ${r.name.padEnd(30)} ${secs(r.wallMs).padStart(8)}`);
console.log(`  wall ${secs(performance.now() - t0)}`);
process.exit(results.every((r) => r.code === 0) ? 0 : 1);
