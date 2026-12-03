#!/usr/bin/env bun
// test:core — the FULL core suite, once, in parallel, plus the typecheck. Run it before every
// commit you hand over and before every merge into feat/v2 (docs/testing.md).
//
//   bun scripts/test-core.ts                     # typecheck ‖ parallel batch, then the latency lane
//   bun scripts/test-core.ts --repeat 2          # the batch + lane twice (the flake check: test:release)
//   bun scripts/test-core.ts --workers 4                    # a shared VM with many agents: fewer workers
//   bun scripts/test-core.ts --no-typecheck --verbose
//   bun scripts/test-core.ts tests/unit          # only files under these paths (the lane still applies)
//
// Phases:
//   1. typecheck (`tsc --noEmit --incremental`) CONCURRENTLY with
//   2. the parallel batch: every core test file except the latency lane, `bun test --parallel=N`
//      (N = --workers / BASTRADE_TEST_WORKERS, else load-aware: min(8, cores/2, max(2, cores − load
//      average))), slowest files first (tests/timings.json), a 15 s default per-test timeout;
//   3. the latency lane (scripts/test-lib.ts LATENCY_LANE), serially, after the batch.
// Every worker preloads the network guard and the tmpfs temp dirs (bunfig.toml → tests/setup/).
// Exit 0 only if every phase passed. Output: a summary; a failing phase's full output.

import { LATENCY_LANE, allCoreTestFiles, bunTestCmd, countsText, coreTypecheckCmd, defaultWorkers, run, secs, summarize, workersNote, type RunResult } from "./test-lib.ts";
import { sweepTestTmpfs } from "../tests/setup/tmpfs.ts";

export interface CoreOptions {
  typecheck: boolean;
  repeat: number;
  workers: number;
  verbose: boolean;
  /** Path prefixes to restrict to (empty = all). */
  paths: string[];
}

export function parseCoreArgs(argv: readonly string[]): CoreOptions {
  const o: CoreOptions = { typecheck: true, repeat: 1, workers: defaultWorkers(), verbose: false, paths: [] };
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i]!;
    const val = (): string => {
      const v = argv[++i];
      if (v === undefined) throw new Error(`${a} needs a value`);
      return v;
    };
    if (a === "--no-typecheck") o.typecheck = false;
    else if (a === "--verbose") o.verbose = true;
    else if (a === "--repeat") o.repeat = Math.max(1, Math.trunc(Number(val())) || 1);
    else if (a === "--workers") o.workers = Math.max(1, Math.trunc(Number(val())) || 1);
    else if (a.startsWith("--")) throw new Error(`unknown flag ${a}`);
    else o.paths.push(a.replace(/^\.\//, ""));
  }
  return o;
}

/** Split files into the parallel batch and the serial latency lane. */
export function planCore(files: readonly string[]): { batch: string[]; lane: string[] } {
  const lane = new Set(LATENCY_LANE);
  return { batch: files.filter((f) => !lane.has(f)), lane: files.filter((f) => lane.has(f)) };
}

interface Phase {
  name: string;
  result: RunResult;
  ok: boolean;
  detail: string;
}

/** Run a batch + lane (and optionally the typecheck alongside the batch). Returns the phases. */
export async function runCore(files: readonly string[], o: Pick<CoreOptions, "typecheck" | "workers" | "verbose">): Promise<Phase[]> {
  const { batch, lane } = planCore(files);
  const phases: Phase[] = [];
  const quiet = !o.verbose;
  const tsc = o.typecheck ? run(coreTypecheckCmd(), { quiet }) : null;
  if (batch.length > 0) {
    const r = await run(bunTestCmd(batch, { parallel: o.workers }), { quiet });
    const s = summarize(r.output);
    phases.push({ name: `batch (${o.workers} workers)`, result: r, ok: r.code === 0, detail: `${countsText(s)} · ${workersNote(o.workers)}` });
  }
  if (tsc) {
    const r = await tsc;
    phases.push({ name: "typecheck (tsc)", result: r, ok: r.code === 0, detail: r.code === 0 ? "clean" : `${(r.output.match(/error TS/g) ?? []).length} errors` });
  }
  if (lane.length > 0) {
    const r = await run(bunTestCmd(lane, { timings: false }), { quiet });
    const s = summarize(r.output);
    phases.push({ name: "latency lane (serial)", result: r, ok: r.code === 0, detail: countsText(s) });
  }
  return phases;
}

export function printPhases(title: string, phases: readonly Phase[], wallMs: number): void {
  console.log(`\n── ${title} ──`);
  for (const p of phases) console.log(`  ${p.ok ? "PASS" : "FAIL"}  ${p.name.padEnd(26)} ${secs(p.result.wallMs).padStart(8)}  ${p.detail}`);
  console.log(`  wall ${secs(wallMs)}`);
}

if (import.meta.main) {
  let o: CoreOptions;
  try {
    o = parseCoreArgs(process.argv.slice(2));
  } catch (e) {
    console.error(`test-core: ${(e as Error).message}`);
    process.exit(2);
  }
  const files = allCoreTestFiles().filter((f) => o.paths.length === 0 || o.paths.some((p) => f.startsWith(p)));
  if (files.length === 0) {
    console.error(`test-core: no test files under ${o.paths.join(", ")}`);
    process.exit(2);
  }
  let failed = false;
  const t0 = performance.now();
  for (let i = 1; i <= o.repeat; i++) {
    const r0 = performance.now();
    const phases = await runCore(files, { ...o, typecheck: o.typecheck && i === 1 });
    printPhases(o.repeat > 1 ? `test:core run ${i}/${o.repeat}` : "test:core", phases, performance.now() - r0);
    for (const p of phases) {
      if (!p.ok) {
        failed = true;
        if (!o.verbose) console.log(`\n── ${p.name}: output ──\n${p.result.output}`);
      }
    }
  }
  sweepTestTmpfs();
  if (o.repeat > 1) console.log(`\n${failed ? "FAIL" : "PASS"}  ${o.repeat} runs, total ${secs(performance.now() - t0)}`);
  process.exit(failed ? 1 : 0);
}
