// Shared plumbing for the test-tier scripts (scripts/test-*.ts). The tiers and when to run each
// are in docs/testing.md. Nothing here touches the network: it only spawns `bun test`, `tsc` and
// npm in this checkout.

import { readdirSync, statSync } from "node:fs";
import { availableParallelism } from "node:os";
import { join, relative, resolve } from "node:path";

export const REPO_ROOT = resolve(import.meta.dir, "..");

/**
 * The SERIAL latency lane: tests whose assertion is a wall-clock budget (p50/p95 ceilings,
 * microsecond overheads, an fsync'd commit on the real disk). scripts/test-core.ts runs them alone,
 * one file at a time, after the parallel batch, so 8 busy workers cannot make their numbers lie.
 * A new latency-budget test belongs here (docs/testing.md).
 */
export const LATENCY_LANE: readonly string[] = [
  "tests/integration/inbox.latency.test.ts", // webhook budget on a file DB, WAL + FULL (real disk)
  "tests/integration/inbox.flood.test.ts", // a real alert's 200 < 500 ms during a 1500-request flood (real disk)
  "tests/integration/latency.test.ts", // 100 sequential webhooks: p50 < 25 ms, p95 < 75 ms
  "tests/integration/trace.overhead.test.ts", // tracing adds < 100 µs (median, paired)
  "tests/integration/recorder.overhead.test.ts", // the raw recorder adds < 10 µs / < 200 µs (median, paired)
];

/**
 * Tests that run code as a CHILD PROCESS (Bun.spawn), which `bun test --changed` cannot see through
 * its import graph: a change anywhere in an entry's import closure selects the test. Every test
 * file that calls Bun.spawn must be listed (tests/unit/testInfra.test.ts enforces it).
 */
export const SPAWNED_ENTRIES: Readonly<Record<string, readonly string[]>> = {
  // the REAL core on the sim clock: src/index.ts + the clock preload
  "tests/sim/simRun.e2e.test.ts": ["src/index.ts", "src/sim/clockPreload.ts"],
  "tests/sim/clock.test.ts": ["src/sim/clockPreload.ts"],
  "tests/integration/canary.dryRun.test.ts": ["scripts/live-canary.ts"],
  "tests/integration/inbox.capital.review.test.ts": ["tests/helpers/lockHolder.ts"],
  // `bun test --parallel` over generated probe files: the preloads are what it exercises
  "tests/unit/networkGuard.parallel.test.ts": ["tests/setup/networkGuard.ts", "tests/setup/testEnv.ts"],
};

/** Changes here can alter EVERY test (preloads, runner config, deps): run the whole core suite. */
export const CORE_GLOBAL_FILES: readonly RegExp[] = [
  /^package\.json$/,
  /^bun\.lock$/,
  /^tsconfig\.json$/,
  /(^|\/)bunfig\.toml$/,
  /^tests\/setup\//,
  /^types\//,
];

/** The committed per-file durations that make --parallel start the slowest files first. */
export const TIMINGS_FILE = "tests/timings.json";

/**
 * Parallel workers: BASTRADE_TEST_WORKERS, else half the cores capped at 8 (this VM is shared:
 * 8 of 16 cores measured as fast as 12 — the slowest file is the critical path past 8).
 */
export function defaultWorkers(): number {
  const env = Number(process.env.BASTRADE_TEST_WORKERS);
  if (Number.isInteger(env) && env > 0) return env;
  return Math.max(2, Math.min(8, Math.floor(availableParallelism() / 2)));
}

/** Every core test file, repo-relative, sorted. */
export function allCoreTestFiles(): string[] {
  const out: string[] = [];
  const walk = (dir: string): void => {
    for (const name of readdirSync(dir)) {
      const p = join(dir, name);
      if (statSync(p).isDirectory()) {
        if (name !== "fixtures" && name !== "node_modules") walk(p);
      } else if (name.endsWith(".test.ts")) out.push(relative(REPO_ROOT, p));
    }
  };
  walk(join(REPO_ROOT, "tests"));
  return out.sort();
}

export interface RunResult {
  code: number;
  wallMs: number;
  /** Combined stdout + stderr (also streamed unless quiet). */
  output: string;
}

/** Run a command in the repo root, streaming its output (unless quiet) and capturing it. */
export async function run(cmd: string[], opts: { quiet?: boolean; env?: Record<string, string | undefined>; cwd?: string; prefix?: string } = {}): Promise<RunResult> {
  const t0 = performance.now();
  const proc = Bun.spawn(cmd, {
    cwd: opts.cwd ?? REPO_ROOT,
    env: { ...process.env, ...(opts.env ?? {}) },
    stdout: "pipe",
    stderr: "pipe",
  });
  const chunks: string[] = [];
  const pump = async (s: ReadableStream<Uint8Array>, out: NodeJS.WriteStream): Promise<void> => {
    const dec = new TextDecoder();
    const reader = s.getReader();
    for (;;) {
      const { done, value } = await reader.read();
      if (done) return;
      const text = dec.decode(value, { stream: true });
      chunks.push(text);
      if (!opts.quiet) out.write(opts.prefix ? text.replace(/^(?=.)/gm, opts.prefix) : text);
    }
  };
  await Promise.all([pump(proc.stdout, process.stdout), pump(proc.stderr, process.stderr), proc.exited]);
  return { code: proc.exitCode ?? 1, wallMs: performance.now() - t0, output: chunks.join("") };
}

/** The core typecheck: full `tsc --noEmit`, incremental (≈2 s warm, ≈6 s cold). */
export function coreTypecheckCmd(): string[] {
  return [join(REPO_ROOT, "node_modules", ".bin", "tsc"), "--noEmit", "--incremental", "--tsBuildInfoFile", join(REPO_ROOT, "node_modules", ".cache", "bastrade", "tsc-core.tsbuildinfo")];
}

/** `bun test` over explicit files (./-prefixed so each is an exact path, not a substring filter). */
export function bunTestCmd(files: readonly string[], opts: { parallel?: number; timings?: boolean; extra?: string[] } = {}): string[] {
  const cmd = [process.execPath, "test"];
  if (opts.parallel && opts.parallel > 1) cmd.push(`--parallel=${opts.parallel}`);
  if (opts.timings !== false) cmd.push(`--timings=${TIMINGS_FILE}`);
  cmd.push(...(opts.extra ?? []));
  cmd.push(...files.map((f) => (f.startsWith("./") || f.startsWith("/") ? f : `./${f}`)));
  return cmd;
}

/** "Ran N tests across M files" / pass / fail counts from bun test output. */
export function summarize(output: string): { pass: number; fail: number; files: number } {
  const num = (re: RegExp): number => Number(re.exec(output)?.[1] ?? 0);
  return { pass: num(/^\s*(\d+) pass/m), fail: num(/^\s*(\d+) fail/m), files: num(/across (\d+) files?/) };
}

export const secs = (ms: number): string => `${(ms / 1000).toFixed(1)} s`;
