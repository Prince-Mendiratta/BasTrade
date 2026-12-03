#!/usr/bin/env bun
// test:release — EVERYTHING, before a production deploy and nightly (docs/testing.md):
//
//   1. test:core ×2  — the core suite twice in a row (the flake check) + the typecheck;
//   2. test:web --e2e — web typecheck + Vitest + both Playwright suites;
//   3. test:sims     — both golden days, concurrently, on the skip-idle clock.
//
//   bun scripts/test-release.ts              # all three, in order, stopping at nothing (a full report)
//   bun scripts/test-release.ts --no-web     # skip the web lane (no Node toolchain on this host)
//
// The phases run one after another, never together: the golden days and the latency lane measure
// wall-clock behaviour, so they must not share the CPU with 8 test workers. Exit 0 only if all passed.

import { join } from "node:path";
import { REPO_ROOT, run, secs } from "./test-lib.ts";

const argv = process.argv.slice(2);
const web = !argv.includes("--no-web");
const bun = process.execPath;
const s = (f: string): string => join(REPO_ROOT, "scripts", f);
const phases: { name: string; cmd: string[] }[] = [
  { name: "test:core ×2", cmd: [bun, s("test-core.ts"), "--repeat", "2"] },
  ...(web ? [{ name: "test:web --e2e", cmd: [bun, s("test-web.ts"), "--e2e"] }] : []),
  { name: "test:sims", cmd: [bun, s("test-sims.ts")] },
];
const results: { name: string; code: number; wallMs: number }[] = [];
const t0 = performance.now();
for (const p of phases) {
  console.log(`\n════ ${p.name} ════`);
  const r = await run(p.cmd);
  results.push({ name: p.name, code: r.code, wallMs: r.wallMs });
}
console.log("\n════ test:release ════");
for (const r of results) console.log(`  ${r.code === 0 ? "PASS" : "FAIL"}  ${r.name.padEnd(16)} ${secs(r.wallMs).padStart(8)}`);
console.log(`  wall ${secs(performance.now() - t0)}`);
process.exit(results.every((r) => r.code === 0) ? 0 : 1);
