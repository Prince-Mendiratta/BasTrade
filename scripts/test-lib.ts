// Shared plumbing for the test-tier scripts (scripts/test-*.ts). The tiers and when to run each
// are in docs/testing.md. Nothing here touches the network: it only spawns `bun test`, `tsc` and
// npm in this checkout.

import { existsSync, mkdtempSync, readdirSync, readFileSync, rmSync, statSync } from "node:fs";
import { availableParallelism, loadavg, tmpdir } from "node:os";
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
// Not in the lane: tests/e2e/alerting.e2e.test.ts (R4). Its latency check is RELATIVE (alerting on
// vs off, both in the same run), so contention hits both halves alike; it waits (bounded) until the
// notifier is retrying before it measures. It is ~10 s of mostly waiting, which the parallel batch
// absorbs and the serial lane would not. tmpfs, like the rest.

/**
 * Tests that run code as a CHILD PROCESS (Bun.spawn), which `bun test --changed` cannot see through
 * its import graph: a change anywhere in an entry's import closure selects the test. Every test
 * file that calls Bun.spawn must be listed (tests/unit/testInfra.test.ts enforces it).
 */
export const SPAWNED_ENTRIES: Readonly<Record<string, readonly string[]>> = {
  // the REAL core on the sim clock: src/index.ts + the clock preload
  "tests/sim/simRun.e2e.test.ts": ["src/index.ts", "src/sim/clockPreload.ts"],
  "tests/sim/clock.test.ts": ["src/sim/clockPreload.ts"],
  // R4: the real core with a preload that crashes it on cue
  "tests/e2e/crashHook.e2e.test.ts": ["src/index.ts"],
  "tests/integration/canary.dryRun.test.ts": ["scripts/live-canary.ts"],
  // R5: the ops CLIs, each run as a child process against a temp --root
  // R5: the deployer's fake releases (tests/helpers/fakeRelease.ts) and the migrate-on-a-copy step
  // (the release's own src/store/db.ts); the process-manager tests spawn throwaway bun processes.
  "tests/integration/ops.deploy.test.ts": ["src/store/db.ts", "tests/helpers/fakeRelease.ts"],
  "tests/unit/ops.build.test.ts": ["tests/helpers/fakeRelease.ts"],
  "tests/unit/ops.maintenance.test.ts": ["scripts/ops/lib/maintenance.ts"],
  // ops render: the watchdog asked which flag it obeys; the units CLI; the disk check on BASTRADE_ROOT
  "tests/unit/ops.maintenance.contract.test.ts": ["scripts/ops/lib/maintenance.ts", "scripts/health-watchdog.ts"],
  "tests/unit/ops.templates.test.ts": ["deploy/systemd/bastrade.service.in"],
  "tests/unit/ops.units.test.ts": ["scripts/ops/render-units.ts", "scripts/ops/deploy.ts"],
  "tests/unit/ops.root.test.ts": ["scripts/ops/disk-check.ts"],
  "tests/unit/ops.snapshotCli.test.ts": ["scripts/ops/snapshot-db.ts"],
  "tests/integration/ops.cli.test.ts": ["backup.ts", "decrypt.ts", "deploy.ts", "disk-check.ts", "restore-drill.ts", "rollback.ts", "schedule.ts"].map((f) => `scripts/ops/${f}`),
  "tests/integration/inbox.capital.review.test.ts": ["tests/helpers/lockHolder.ts"],
  // M2: the MCX margin probe and the live canary's MCX dry run
  "tests/integration/mcxCli.test.ts": ["scripts/mcx-margin-probe.ts", "scripts/live-canary.ts"],
  // the skip clock's core-side agent, in a child process (it patches that process's globals)
  "tests/sim/skipAgent.test.ts": ["tests/fixtures/skipAgentChild.ts"],
  // `bun test --parallel` over generated probe files: the preloads are what it exercises
  "tests/unit/networkGuard.parallel.test.ts": ["tests/setup/networkGuard.ts", "tests/setup/testEnv.ts"],
  // `bun test` lists every test file, to check allCoreTestFiles() against Bun's own discovery
  "tests/unit/testInfra.test.ts": ["tests/setup/networkGuard.ts", "tests/setup/testEnv.ts"],
};

/**
 * Modules that spawn ONLY system binaries, never repo code: importing them does not make a test a
 * child-process test (tests/unit/testInfra.test.ts follows every test's import closure).
 */
export const SPAWNS_SYSTEM_ONLY: readonly string[] = [
  "src/observability/clock.ts", // timedatectl / chronyc (the clock-health check)
  "scripts/ops/lib/crypto.ts", // age (backup encryption)
  "scripts/ops/lib/targets.ts", // the az CLI (off-site backup target)
  "scripts/ops/lib/git.ts", // git / tar (the release source)
  "scripts/ops/lib/units.ts", // getent (the unit user's home)
  "tests/integration/ops.gitSource.test.ts", // git (a throwaway repo)
  "tests/unit/ops.crypto.test.ts", // age-keygen
];

/** Tests whose import closure holds a repo-code spawner they never call — and why. */
export const SPAWN_NOT_CALLED: Readonly<Record<string, string>> = {
  "tests/sim/world.test.ts": "constructs SimWorld (temp dir, scrip master, OWNER file) but never boots the core",
  "tests/sim/worldScripMaster.test.ts": "constructs SimWorld to read its scrip master rows; never boots the core",
  "tests/sim/cli.test.ts": "parses the sim-run / angel-sim arguments only",
  "tests/sim/skipClock.test.ts": "constructs a skip-clock SimWorld to test its stall `fatal`; never boots the core",
  "tests/sim/mcxSim.test.ts": "MCX M7 Part B: constructs SimWorld to read its MCX rows and runs angel-sim in-process; never boots the core",
  "tests/sim/mcxDays.test.ts": "MCX M7 Part B: reads the MCX days' rows (SimWorld) and runs an all-pending day, which boots nothing",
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

/** The most workers we ever start by default: half the cores, capped at 8 (12 measured no faster). */
export function maxWorkers(): number {
  return Math.max(2, Math.min(8, Math.floor(availableParallelism() / 2)));
}

/**
 * Parallel workers: BASTRADE_TEST_WORKERS (or a script's --workers), else LOAD-AWARE:
 * min(8, cores/2, max(2, cores − load average)). This VM is shared: with ~6 agents each running
 * 8 workers plus sims the load average reached 28, and slow tests timed out. Each run now takes only
 * the cores that are free (2 at the least).
 */
export function defaultWorkers(): number {
  const env = Number(process.env.BASTRADE_TEST_WORKERS);
  if (Number.isInteger(env) && env > 0) return env;
  const free = Math.floor(availableParallelism() - (loadavg()[0] ?? 0));
  return Math.max(2, Math.min(maxWorkers(), free));
}

/** "N workers" plus why, for the summaries. */
export function workersNote(n: number): string {
  const why = process.env.BASTRADE_TEST_WORKERS ? "BASTRADE_TEST_WORKERS" : `load ${(loadavg()[0] ?? 0).toFixed(1)} on ${availableParallelism()} cores`;
  return `${n} workers, ${why}`;
}

/**
 * The default per-test (and hook) timeout in a parallel run: 15 s instead of Bun's 5 s
 * (BASTRADE_TEST_TIMEOUT_MS overrides). A loaded VM stretches the slow file-DB and sim tests;
 * a test that sets its own timeout keeps it. A hung test now fails after 15 s, not 5.
 */
export function parallelTimeoutMs(): number {
  const env = Number(process.env.BASTRADE_TEST_TIMEOUT_MS);
  return Number.isInteger(env) && env > 0 ? env : 15_000;
}

/** Bun's test-file name patterns: *.test.*, *_test.*, *.spec.*, *_spec.* (js/jsx/ts/tsx). */
export const TEST_FILE = /(\.|_)(test|spec)\.(ts|tsx|js|jsx|mts|cts|mjs|cjs)$/;

/** Every core test file, repo-relative, sorted (tests/unit/testInfra.test.ts checks it against Bun's own list). */
export function allCoreTestFiles(): string[] {
  const out: string[] = [];
  const walk = (dir: string): void => {
    for (const name of readdirSync(dir)) {
      const p = join(dir, name);
      if (statSync(p).isDirectory()) {
        if (name !== "fixtures" && name !== "node_modules") walk(p);
      } else if (TEST_FILE.test(name)) out.push(relative(REPO_ROOT, p));
    }
  };
  walk(join(REPO_ROOT, "tests"));
  return out.sort();
}

/** The test files `bun test` itself discovers from the repo root (listed via a no-match filter + junit). */
export async function bunDiscoveredTestFiles(): Promise<string[]> {
  const dir = mkdtempSync(join(tmpdir(), "bastrade-list-"));
  const out = join(dir, "list.xml");
  try {
    await run([process.execPath, "test", `--parallel=${defaultWorkers()}`, "-t", "^\\b\\B$", "--reporter=junit", `--reporter-outfile=${out}`], { quiet: true });
    if (!existsSync(out)) return [];
    const xml = readFileSync(out, "utf8");
    return [...new Set([...xml.matchAll(/<testsuite name="([^"]+)" file="([^"]+)"/g)].map((m) => m[2]!).filter((f) => TEST_FILE.test(f)))].sort();
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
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
  if (opts.parallel && opts.parallel > 1) cmd.push(`--parallel=${opts.parallel}`, `--timeout=${parallelTimeoutMs()}`);
  if (opts.timings !== false) cmd.push(`--timings=${TIMINGS_FILE}`);
  cmd.push(...(opts.extra ?? []));
  cmd.push(...files.map((f) => (f.startsWith("./") || f.startsWith("/") ? f : `./${f}`)));
  return cmd;
}

/** "Ran N tests across M files" / pass / fail / skip / todo counts from bun test output. */
export function summarize(output: string): { pass: number; fail: number; skip: number; todo: number; files: number } {
  const num = (re: RegExp): number => Number(re.exec(output)?.[1] ?? 0);
  return { pass: num(/^\s*(\d+) pass/m), fail: num(/^\s*(\d+) fail/m), skip: num(/^\s*(\d+) skip/m), todo: num(/^\s*(\d+) todo/m), files: num(/across (\d+) files?/) };
}

/** "N files, P pass, F fail[, S skip][, T todo]". */
export function countsText(s: ReturnType<typeof summarize>): string {
  return `${s.files} files, ${s.pass} pass, ${s.fail} fail${s.skip ? `, ${s.skip} skip` : ""}${s.todo ? `, ${s.todo} todo` : ""}`;
}

export const secs = (ms: number): string => `${(ms / 1000).toFixed(1)} s`;
