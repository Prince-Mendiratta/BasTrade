#!/usr/bin/env bun
// sim-run — the off-hours PRACTICE SESSION (Wave 2 T1): a full simulated trading day of the REAL core
// against angel-sim, driven by tv-emulate, asserting the golden scenarios through the trace API.
// Runbook: docs/runbooks/practice-session.md.
//
//   bun scripts/sim-run.ts                      # the golden day: 10× in the action, 100× between, and
//                                               # idle time SKIPPED (--clock skip, the default: jumps only
//                                               # to the next pending timer, only when nothing is in flight)
//                                               # (100× keeps the core's 5 s REST read timeout ≥ 50 wall ms)
//   bun scripts/sim-run.ts --clock warp         # the old mode: fast-forward only, no skipping
//   bun scripts/sim-run.ts --days equity,futures   # both days CONCURRENTLY (one process tree each)
//   bun scripts/sim-run.ts --day mcx-winter        # an MCX golden day (src/sim/goldenMcx.ts; --list shows
//                                                  # which scenarios are PENDING M7 Part A)
//   bun scripts/sim-run.ts --speed 20 --warp 400 --seed 7
//   bun scripts/sim-run.ts --only S01,S02 --keep           # a subset; keep the temp dir (DB, core.log)
//   bun scripts/sim-run.ts --flat                           # flat order-update messages, not nested
//   bun scripts/sim-run.ts --poller                         # the core on ANGEL_USE_ORDER_POLLER=1
//   bun scripts/sim-run.ts --fill '{"slippageJitterTicks":2}' --report /tmp/sim.json
//
// SAFETY: everything is on loopback, OS-picked ports, a fresh temp DB, BASTRADE_INSTANCE=test; the core
// gets a BUILT env (no shell / .env inheritance) and refuses to start on simulated time if any Angel URL,
// instance, DB, cache or port is a production one (src/sim/guard.ts). Exit: 0 pass · 1 fail · 2 usage.

import { writeFileSync } from "node:fs";
import { basename, dirname, extname, join } from "node:path";
import { runGoldenDay, formatReport, EQUITY_GOLDEN_DAY, type RunOptions, type RunReport, type SimDay } from "../src/sim/runner.ts";
import { FUTURES_DAY } from "../src/sim/goldenFutures.ts";
import { V3_DAY } from "../src/sim/goldenV3.ts";
import { MCX_DAYS } from "../src/sim/goldenMcx.ts";
import { shutdownAllWorlds } from "../src/sim/world.ts";

/** Wave 2 F4 — the simulated days (`--day`): the T1 equity golden day (default), the futures day and (v3) the GO LONG / GO SHORT / EXIT day. */
const DAYS: Record<string, SimDay> = {
  equity: EQUITY_GOLDEN_DAY,
  futures: FUTURES_DAY,
  v3: V3_DAY,
  // MCX M7 Part B — the MCX golden days (src/sim/goldenMcx.ts): mcx-winter, mcx-summer, mcx-nse-holiday,
  // mcx-holiday, mcx-roll, mcx-tender, mcx-restart.
  ...Object.fromEntries(MCX_DAYS.map((d) => [d.name, d])),
};

class UsageError extends Error {}

export function parseSimRunArgs(argv: readonly string[]): RunOptions & { report?: string; list?: boolean; days?: string[] } {
  const o: RunOptions & { report?: string; list?: boolean; days?: string[] } = { speed: 10, warpSpeed: 100, seed: 1, orderUpdateShape: "nested", clock: "skip" };
  const val = (i: number, f: string): string => {
    const v = argv[i + 1];
    if (v === undefined || v.startsWith("--")) throw new UsageError(`${f} needs a value`);
    return v;
  };
  const num = (s: string, f: string, min: number): number => {
    const n = Number(s);
    if (!Number.isFinite(n) || n < min) throw new UsageError(`${f} must be a number ≥ ${min}`);
    return n;
  };
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i]!;
    switch (a) {
      case "--speed":
        o.speed = num(val(i++, a), a, 1);
        break;
      case "--warp":
        o.warpSpeed = num(val(i++, a), a, 1);
        break;
      case "--seed":
        o.seed = Math.trunc(num(val(i++, a), a, 0));
        break;
      case "--only":
        o.only = val(i++, a).split(",").map((s) => s.trim().toUpperCase()).filter(Boolean);
        break;
      case "--day": {
        const d = DAYS[val(i++, a)];
        if (!d) throw new UsageError(`--day must be one of ${Object.keys(DAYS).join(", ")}`);
        o.day = d;
        break;
      }
      case "--days": {
        const ds = val(i++, a).split(",").map((s) => s.trim()).filter(Boolean);
        for (const d of ds) if (!DAYS[d]) throw new UsageError(`--days: each must be one of ${Object.keys(DAYS).join(", ")}`);
        if (ds.length === 0) throw new UsageError("--days needs at least one day");
        o.days = [...new Set(ds)];
        break;
      }
      case "--clock": {
        const c = val(i++, a);
        if (c !== "skip" && c !== "warp") throw new UsageError("--clock must be skip or warp");
        o.clock = c;
        break;
      }
      case "--flat":
        o.orderUpdateShape = "flat";
        break;
      case "--poller":
        o.coreEnv = { ...(o.coreEnv ?? {}), ANGEL_USE_ORDER_POLLER: "1" };
        break;
      case "--fill":
        try {
          o.fill = JSON.parse(val(i++, a)) as RunOptions["fill"];
        } catch {
          throw new UsageError("--fill must be a JSON object of fill-model knobs");
        }
        break;
      case "--keep":
        o.keepDir = true;
        break;
      case "--report":
        o.report = val(i++, a);
        break;
      case "--list":
        o.list = true;
        break;
      default:
        throw new UsageError(`unknown flag ${a}`);
    }
  }
  if (o.days && o.day) throw new UsageError("--day and --days are exclusive");
  if (o.days && o.only) throw new UsageError("--only applies to one day (use --day)");
  // --only is checked against the chosen day's scenarios (after every flag, so --day may come later).
  if (o.only) {
    const known = new Set((o.day ?? EQUITY_GOLDEN_DAY).scenarios().map((x) => x.id));
    for (const id of o.only) if (!known.has(id)) throw new UsageError(`unknown scenario ${id} (known: ${[...known].join(", ")})`);
  }
  return o;
}

/** `--report /x/r.json` for day `d` of a --days run → /x/r.d.json. */
export function dayReportPath(report: string, day: string): string {
  const ext = extname(report) || ".json";
  return join(dirname(report), `${basename(report, extname(report))}.${day}${ext}`);
}

/** --days: one sim-run child per day, concurrently; their output prefixed; exit 0 iff all passed. */
async function runDays(argv: readonly string[], days: readonly string[], report: string | undefined): Promise<number> {
  const rest: string[] = [];
  for (let i = 0; i < argv.length; i++) {
    if (argv[i] === "--days" || argv[i] === "--report") i++;
    else rest.push(argv[i]!);
  }
  const t0 = performance.now();
  const runs = days.map(async (day) => {
    const args = [process.execPath, import.meta.path, "--day", day, ...rest, ...(report ? ["--report", dayReportPath(report, day)] : [])];
    const p = Bun.spawn(args, { stdout: "pipe", stderr: "pipe" });
    children.add(p);
    let verdict = "?";
    let wall = "?";
    const pump = async (s: ReadableStream<Uint8Array>, out: NodeJS.WriteStream): Promise<void> => {
      const dec = new TextDecoder();
      let buf = "";
      const reader = s.getReader();
      for (;;) {
        const { done, value } = await reader.read();
        buf += done ? "" : dec.decode(value, { stream: true });
        const lines = buf.split("\n");
        buf = done ? "" : lines.pop()!;
        for (const l of done ? lines.filter((x) => x !== "") : lines) {
          const m = /══ BasTrade practice session .* — (PASS|FAIL) ══/.exec(l);
          if (m) verdict = m[1]!;
          const w = /^wall time: ([\d.]+ s)/.exec(l);
          if (w) wall = w[1]!;
          out.write(`[${day}] ${l}\n`);
        }
        if (done) return;
      }
    };
    await Promise.all([pump(p.stdout, process.stdout), pump(p.stderr, process.stderr), p.exited]);
    children.delete(p);
    return { day, code: p.exitCode ?? 1, verdict, wall };
  });
  const results = await Promise.all(runs);
  // A day passes only if its exit code AND its printed verdict both say so (they must agree).
  const passed = (r: (typeof results)[number]): boolean => r.code === 0 && r.verdict === "PASS";
  console.log(`\n══ sim-run --days ${days.join(",")} ══`);
  for (const r of results) {
    const mismatch = (r.code === 0) !== (r.verdict === "PASS") ? "  ✗ the exit code and the report verdict DISAGREE" : "";
    console.log(`  ${passed(r) ? "PASS" : "FAIL"}  ${r.day.padEnd(15)} ${r.wall.padStart(8)}  (exit ${r.code}, report ${r.verdict})${mismatch}`);
  }
  console.log(`  wall ${((performance.now() - t0) / 1000).toFixed(1)} s`);
  return results.every(passed) ? 0 : 1;
}

const children = new Set<ReturnType<typeof Bun.spawn>>();

export interface SimRunDeps {
  runGoldenDay: typeof runGoldenDay;
  writeFile: (path: string, text: string) => void;
  out: (line: string) => void;
  err: (line: string) => void;
}

/**
 * The CLI, minus process.exit: returns the exit code. INVARIANT (tests/sim/cli.test.ts): the code is 0
 * if and only if the printed verdict is PASS. The --report JSON is written BEFORE the verdict is
 * printed, and a failure to write it is folded into the run (a crash → FAIL), so a printed PASS can
 * never be followed by a non-zero exit, nor a FAIL by 0. 2 = usage.
 */
export async function simRunMain(argv: readonly string[], deps: SimRunDeps): Promise<number> {
  let o: ReturnType<typeof parseSimRunArgs>;
  try {
    o = parseSimRunArgs(argv);
  } catch (e) {
    deps.err(`sim-run: ${e instanceof Error ? e.message : String(e)}`);
    return e instanceof UsageError ? 2 : 1;
  }
  if (o.days) return runDays(argv, o.days, o.report);
  const day = o.day ?? EQUITY_GOLDEN_DAY;
  if (o.list) {
    for (const sc of day.scenarios()) deps.out(`${sc.id}  [golden ${sc.golden}]  ${sc.title}${sc.pending ? `  (PENDING: ${sc.pending})` : ""}`);
    return 0;
  }
  let r: RunReport;
  try {
    r = await deps.runGoldenDay(o);
  } catch (e) {
    deps.err(`sim-run: ${e instanceof Error ? e.message : String(e)}`);
    return 1;
  }
  if (o.report) {
    try {
      deps.writeFile(o.report, JSON.stringify(r, null, 2));
    } catch (e) {
      r = { ...r, ok: false, crashes: [...r.crashes, `could not write the --report file ${o.report}: ${e instanceof Error ? e.message : String(e)}`] };
    }
  }
  deps.out(formatReport({ ...r, config: { ...r.config, keepDir: o.keepDir === true } }, day.scenarios()));
  return r.ok ? 0 : 1;
}

if (import.meta.main) {
  // Ctrl-C / kill: stop the core child and angel-sim and remove the temp dir (unless --keep).
  const onSignal = (sig: string): void => {
    console.error(`sim-run: ${sig} — tearing down`);
    for (const c of children) c.kill(sig as NodeJS.Signals);
    void shutdownAllWorlds().finally(() => process.exit(130));
  };
  process.on("SIGINT", () => onSignal("SIGINT"));
  process.on("SIGTERM", () => onSignal("SIGTERM"));
  process.on("SIGHUP", () => onSignal("SIGHUP"));
  const code = await simRunMain(process.argv.slice(2), {
    runGoldenDay,
    writeFile: (path, text) => writeFileSync(path, text),
    out: (l) => console.log(l),
    err: (l) => console.error(l),
  });
  process.exit(code);
}
