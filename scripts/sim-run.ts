#!/usr/bin/env bun
// sim-run — the off-hours PRACTICE SESSION (Wave 2 T1): a full simulated trading day of the REAL core
// against angel-sim, driven by tv-emulate, asserting the golden scenarios through the trace API.
// Runbook: docs/runbooks/practice-session.md.
//
//   bun scripts/sim-run.ts                      # the golden day: 10× in the action, 100× between
//                                               # (100× keeps the core's 5 s REST read timeout ≥ 50 wall ms)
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
import { runGoldenDay, formatReport, EQUITY_GOLDEN_DAY, type RunOptions, type SimDay } from "../src/sim/runner.ts";
import { FUTURES_DAY } from "../src/sim/goldenFutures.ts";
import { V3_DAY } from "../src/sim/goldenV3.ts";
import { shutdownAllWorlds } from "../src/sim/world.ts";

/** Wave 2 F4 — the simulated days (`--day`): the T1 equity golden day (default), the futures day and (v3) the GO LONG / GO SHORT / EXIT day. */
const DAYS: Record<string, SimDay> = { equity: EQUITY_GOLDEN_DAY, futures: FUTURES_DAY, v3: V3_DAY };

class UsageError extends Error {}

export function parseSimRunArgs(argv: readonly string[]): RunOptions & { report?: string; list?: boolean } {
  const o: RunOptions & { report?: string; list?: boolean } = { speed: 10, warpSpeed: 100, seed: 1, orderUpdateShape: "nested" };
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
  // --only is checked against the chosen day's scenarios (after every flag, so --day may come later).
  if (o.only) {
    const known = new Set((o.day ?? EQUITY_GOLDEN_DAY).scenarios().map((x) => x.id));
    for (const id of o.only) if (!known.has(id)) throw new UsageError(`unknown scenario ${id} (known: ${[...known].join(", ")})`);
  }
  return o;
}

if (import.meta.main) {
  // Ctrl-C / kill: stop the core child and angel-sim and remove the temp dir (unless --keep).
  const onSignal = (sig: string): void => {
    console.error(`sim-run: ${sig} — tearing down`);
    void shutdownAllWorlds().finally(() => process.exit(130));
  };
  process.on("SIGINT", () => onSignal("SIGINT"));
  process.on("SIGTERM", () => onSignal("SIGTERM"));
  process.on("SIGHUP", () => onSignal("SIGHUP"));
  try {
    const o = parseSimRunArgs(process.argv.slice(2));
    const day = o.day ?? EQUITY_GOLDEN_DAY;
    if (o.list) {
      for (const s of day.scenarios()) console.log(`${s.id}  [golden ${s.golden}]  ${s.title}`);
      process.exit(0);
    }
    const r = await runGoldenDay(o);
    console.log(formatReport({ ...r, config: { ...r.config, keepDir: o.keepDir === true } }, day.scenarios()));
    if (o.report) writeFileSync(o.report, JSON.stringify(r, null, 2));
    process.exit(r.ok ? 0 : 1);
  } catch (e) {
    console.error(`sim-run: ${e instanceof Error ? e.message : String(e)}`);
    process.exit(e instanceof UsageError ? 2 : 1);
  }
}
