#!/usr/bin/env bun
// test:sims — both golden days (equity + futures) CONCURRENTLY, on the skip-idle sim clock.
//
//   bun scripts/test-sims.ts                      # both days, skip clock, seed 1
//   bun scripts/test-sims.ts --seed 7 --report /tmp/sims.json   # → /tmp/sims.equity.json + /tmp/sims.futures.json
//   bun scripts/test-sims.ts --clock warp         # the old fast-forward mode (minutes longer)
//
//   bun scripts/test-sims.ts --stress             # test:sims:stress — the same, UNDER LOAD: the core
//                                                 # suite (minus the latency lane) runs in parallel, back
//                                                 # to back, until the days end
//   bun scripts/test-sims.ts --stress --pairs 3   # three concurrent equity+futures pairs (6 sims) + the load
//
// A thin wrapper over `bun scripts/sim-run.ts --days equity,futures` (extra flags pass through). Each
// day is its own process tree (its own angel-sim, core, temp dir, OS-picked ports). Run it when
// docs/testing.md says so: order flow, timing, the session/feeds, square-off, the sim, the scrip
// master — and before every production deploy (test:release runs the --stress form).
//
// --stress PASSES only if every day passes, i.e. with ZERO unexplained P1s (sim-run's verdict is
// unchanged: every P1 must be explained by a scenario's fault and window). The load's own bun test
// results are reported but are not the verdict (a few core tests assert wall-clock windows that a
// machine this loaded can miss).

import { basename, dirname, extname, join } from "node:path";
import { LATENCY_LANE, REPO_ROOT, allCoreTestFiles, bunTestCmd, maxWorkers, secs } from "./test-lib.ts";

const argv = process.argv.slice(2);
const stress = argv.includes("--stress");
const pairsIdx = argv.indexOf("--pairs");
const pairs = pairsIdx >= 0 ? Math.max(1, Math.trunc(Number(argv[pairsIdx + 1])) || 1) : 1;
const reportIdx = argv.indexOf("--report");
const report = reportIdx >= 0 ? argv[reportIdx + 1] : undefined;
const pass: string[] = [];
for (let i = 0; i < argv.length; i++) {
  if (argv[i] === "--stress") continue;
  if (argv[i] === "--pairs" || argv[i] === "--report") {
    i++;
    continue;
  }
  pass.push(argv[i]!);
}

const children = new Set<ReturnType<typeof Bun.spawn>>();
for (const sig of ["SIGINT", "SIGTERM", "SIGHUP"] as const) {
  process.on(sig, () => {
    for (const c of children) c.kill(sig);
    process.exit(130);
  });
}

const simRun = (k: number): ReturnType<typeof Bun.spawn> => {
  const rep = report ? ["--report", pairs > 1 ? join(dirname(report), `${basename(report, extname(report))}.${k}${extname(report) || ".json"}`) : report] : [];
  const p = Bun.spawn([process.execPath, join(REPO_ROOT, "scripts", "sim-run.ts"), "--days", "equity,futures", ...pass, ...rep], {
    cwd: REPO_ROOT,
    stdout: stress || pairs > 1 ? "pipe" : "inherit",
    stderr: stress || pairs > 1 ? "pipe" : "inherit",
  });
  children.add(p);
  return p;
};

if (!stress && pairs === 1) {
  const p = simRun(1);
  process.exit(await p.exited);
}

// ── stress: the sims, plus the whole core suite in parallel, back to back ──
const t0 = performance.now();
let done = false;
const load = { runs: 0, failedRuns: 0, failures: [] as string[] };
let loadProc: ReturnType<typeof Bun.spawn> | null = null;
const loader = (async () => {
  if (!stress) return;
  // the latency lane is left out: its wall-clock budgets mean nothing on a machine this loaded
  const lane = new Set(LATENCY_LANE);
  const files = allCoreTestFiles().filter((f) => !lane.has(f));
  while (!done) {
    // the full worker count on purpose (not the load-aware default): this IS the load
    const p = Bun.spawn(bunTestCmd(files, { parallel: maxWorkers() }), { cwd: REPO_ROOT, stdout: "pipe", stderr: "pipe" });
    loadProc = p;
    children.add(p);
    const [out, err] = await Promise.all([new Response(p.stdout).text(), new Response(p.stderr).text(), p.exited]);
    children.delete(p);
    if (done) break; // still running when the days ended: we stopped it, it is not a result
    load.runs += 1;
    if (p.exitCode !== 0) {
      load.failedRuns += 1;
      const text = out + err;
      const named = [...text.matchAll(/^\(fail\) (.*?)(?: \[[\d.]+m?s\])?\s*$/gm)].map((m) => m[1]!.slice(0, 140));
      const errs = [...text.matchAll(/^(?:error|# Unhandled error[^\n]*)[:\s]+(.*)$/gm)].map((m) => m[0]!.slice(0, 140));
      load.failures.push(...(named.length ? named : errs.length ? errs.slice(0, 2) : [`exit ${p.exitCode}`]));
    }
  }
})();
const sims = Array.from({ length: pairs }, (_, i) => i + 1).map(async (k) => {
  const p = simRun(k);
  const [out, err] = await Promise.all([new Response(p.stdout as ReadableStream).text(), new Response(p.stderr as ReadableStream).text(), p.exited]);
  children.delete(p);
  const text = out + err;
  const unexplained = [...text.matchAll(/^\[(\w+)\] P1 alerts NOT explained by a scenario's fault \+ window: (.*)$/gm)].map((m) => `${m[1]}: ${m[2]}`);
  const days = [...text.matchAll(/^\s+(PASS|FAIL)\s+(equity|futures)\s+([\d.]+ s)/gm)].map((m) => `${m[2]} ${m[1]} ${m[3]}`);
  return { k, code: p.exitCode ?? 1, unexplained, days, text };
});
const results = await Promise.all(sims);
done = true;
const lp = loadProc as ReturnType<typeof Bun.spawn> | null;
lp?.kill("SIGTERM");
await loader;

console.log(`\n══ test:sims${stress ? " --stress" : ""} (${pairs} × equity+futures${stress ? ` + the core suite in parallel, ${maxWorkers()} workers, back to back` : ""}) ══`);
for (const r of results) {
  console.log(`  ${r.code === 0 ? "PASS" : "FAIL"}  pair ${r.k}: ${r.days.join(" · ")}`);
  for (const u of r.unexplained) if (!/: none$/.test(u)) console.log(`          unexplained P1s — ${u}`);
  if (r.code !== 0 && r.days.length === 0) console.log(r.text.split("\n").slice(-30).join("\n"));
}
if (stress) {
  console.log(`  load: ${load.runs} completed parallel core-suite runs, ${load.failedRuns} with a failure${load.failures.length ? ` (${[...new Set(load.failures)].join("; ")})` : ""}`);
}
console.log(`  wall ${secs(performance.now() - t0)}`);
process.exit(results.every((r) => r.code === 0) ? 0 : 1);
