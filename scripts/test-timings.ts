#!/usr/bin/env bun
// test:timings — where the core suite's time goes. Runs the suite exactly as test:core does
// (parallel batch, then the serial latency lane) and reports per-FILE wall time (Bun's own
// --update-timings measure) and the slowest individual tests (junit).
//
//   bun scripts/test-timings.ts                 # the report (top 15 files, top 15 tests)
//   bun scripts/test-timings.ts --serial        # one process, no contention: each file's own cost
//   bun scripts/test-timings.ts --top 25 --json /tmp/timings.json
//   bun scripts/test-timings.ts --write         # also refresh tests/timings.json (the --parallel
//                                               # scheduling seed: slowest files start first)
//
// How to read it (docs/testing.md, "Reading the timing report"): the parallel wall time is bounded
// below by the SLOWEST FILE (one file never splits across workers), so the top of the file list is
// the critical path. A file far above its siblings usually waits on something: a real sleep, a sim
// clock, a child process, an fsync'd DB on the real disk.

import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { allCoreTestFiles, bunTestCmd, defaultWorkers, REPO_ROOT, run, secs, summarize, TIMINGS_FILE } from "./test-lib.ts";
import { planCore } from "./test-core.ts";
import { sweepTestTmpfs } from "../tests/setup/tmpfs.ts";

interface TestRow {
  file: string;
  name: string;
  ms: number;
}

function parseJunit(xml: string): TestRow[] {
  const rows: TestRow[] = [];
  for (const m of xml.matchAll(/<testcase name="([^"]*)"[^>]*?time="([\d.]+)"[^>]*?file="([^"]*)"/g)) {
    rows.push({ name: m[1]!.replace(/&quot;/g, '"').replace(/&amp;/g, "&").replace(/&lt;/g, "<").replace(/&gt;/g, ">").replace(/&apos;/g, "'"), ms: Number(m[2]) * 1000, file: m[3]! });
  }
  return rows;
}

if (import.meta.main) {
  const argv = process.argv.slice(2);
  let serial = false;
  let write = false;
  let top = 15;
  let jsonOut: string | null = null;
  let workers = defaultWorkers();
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i]!;
    if (a === "--serial") serial = true;
    else if (a === "--write") write = true;
    else if (a === "--top") top = Number(argv[++i]) || 15;
    else if (a === "--json") jsonOut = argv[++i] ?? null;
    else if (a === "--workers") workers = Number(argv[++i]) || workers;
    else {
      console.error(`test-timings: unknown argument ${a}`);
      process.exit(2);
    }
  }
  const dir = mkdtempSync(join(tmpdir(), "bastrade-timings-"));
  const files: Record<string, number> = {};
  const tests: TestRow[] = [];
  const phases: { name: string; wallMs: number; summary: ReturnType<typeof summarize>; code: number }[] = [];
  const t0 = performance.now();
  try {
    const all = allCoreTestFiles();
    const groups = serial ? [{ name: "serial (1 process)", files: all, parallel: 1 }] : (() => {
      const { batch, lane } = planCore(all);
      return [
        { name: `batch (${workers} workers)`, files: batch, parallel: workers },
        { name: "latency lane (serial)", files: lane, parallel: 1 },
      ];
    })();
    for (const [i, g] of groups.entries()) {
      const t = join(dir, `t${i}.json`);
      const x = join(dir, `j${i}.xml`);
      const r = await run(bunTestCmd(g.files, { parallel: g.parallel, timings: false, extra: [`--timings=${t}`, "--update-timings", "--reporter=junit", `--reporter-outfile=${x}`] }), { quiet: true });
      phases.push({ name: g.name, wallMs: r.wallMs, summary: summarize(r.output), code: r.code });
      if (r.code !== 0) console.log(`\n── ${g.name}: FAILED — output ──\n${r.output}`);
      try {
        Object.assign(files, (JSON.parse(readFileSync(t, "utf8")) as { files: Record<string, number> }).files);
      } catch {
        /* no timings written */
      }
      try {
        tests.push(...parseJunit(readFileSync(x, "utf8")));
      } catch {
        /* no junit written */
      }
    }
  } finally {
    rmSync(dir, { recursive: true, force: true });
    sweepTestTmpfs();
  }
  const wall = performance.now() - t0;
  const sorted = Object.entries(files).sort((a, b) => b[1] - a[1]);
  const sum = sorted.reduce((s, [, v]) => s + v, 0);
  console.log(`\n── core suite timings (${serial ? "serial" : `${workers} workers + serial latency lane`}) ──`);
  for (const p of phases) console.log(`  ${p.code === 0 ? "PASS" : "FAIL"}  ${p.name.padEnd(24)} ${secs(p.wallMs).padStart(8)}  ${p.summary.files} files, ${p.summary.pass} pass, ${p.summary.fail} fail`);
  console.log(`  wall ${secs(wall)} · sum of per-file times ${secs(sum)} · ${sorted.length} files`);
  console.log(`\n  slowest ${top} files (wall ms each; the first is the parallel critical path)`);
  for (const [f, ms] of sorted.slice(0, top)) console.log(`  ${secs(ms).padStart(8)}  ${((100 * ms) / Math.max(1, sum)).toFixed(1).padStart(5)} %  ${f}`);
  const byDir: Record<string, number> = {};
  for (const [f, ms] of sorted) byDir[f.split("/")[1] ?? "?"] = (byDir[f.split("/")[1] ?? "?"] ?? 0) + ms;
  console.log(`\n  by directory: ${Object.entries(byDir).sort((a, b) => b[1] - a[1]).map(([d, ms]) => `${d} ${secs(ms)}`).join(" · ")}`);
  console.log(`\n  slowest ${top} tests`);
  for (const t of [...tests].sort((a, b) => b.ms - a.ms).slice(0, top)) console.log(`  ${secs(t.ms).padStart(8)}  ${t.file}  › ${t.name.slice(0, 90)}`);
  if (jsonOut) writeFileSync(jsonOut, JSON.stringify({ mode: serial ? "serial" : "parallel", workers, wallMs: wall, phases, files, tests }, null, 2));
  if (write) {
    const seed = { version: 1, files: Object.fromEntries(sorted.map(([f, ms]) => [f, Math.round(ms)])) };
    writeFileSync(join(REPO_ROOT, TIMINGS_FILE), `${JSON.stringify(seed, null, 2)}\n`);
    console.log(`\n  wrote ${TIMINGS_FILE} (${sorted.length} files)`);
  }
  process.exit(phases.every((p) => p.code === 0) ? 0 : 1);
}
