#!/usr/bin/env bun
// R5 — show the effective quiet windows (deploy/ops-schedule.json, overridden by OPS_QUIET_WINDOWS in
// shared/ops.env or the env; scripts/ops/lib/schedule.ts) and whether a deploy would be refused now.
//
//   bun scripts/ops/schedule.ts [--root <root>]          # default $BASTRADE_ROOT, else ~/bastrade
// Exit: 0 · 1 invalid schedule · 2 usage.

import { calendarFromEnv, deployWindow } from "./lib/marketGuard.ts";
import { loadSchedule } from "./lib/schedule.ts";
import { UsageError, bool, parseArgs, rejectUnknown, rootFrom, sharedEnv } from "./lib/cli.ts";

function main(): number {
  const a = parseArgs(process.argv.slice(2), ["help"]);
  rejectUnknown(a, ["help", "root"]);
  if (bool(a, "help")) {
    console.log("usage: bun scripts/ops/schedule.ts [--root …]");
    return 0;
  }
  const env = sharedEnv(rootFrom(a));
  const s = loadSchedule({ env: { ...env.ops, ...process.env } });
  console.log(`quiet windows (${s.source}):`);
  for (const w of s.quietWindows) console.log(`  ${w.days.padEnd(11)} ${w.from}–${w.to} IST  ${w.name}`);
  console.log(`  special sessions: ${s.specialSessions.block ? `blocked ${s.specialSessions.leadMin} min before open → ${s.specialSessions.trailMin} min after close` : "not blocked"}`);
  const v = deployWindow(new Date(), calendarFromEnv(env.core), { schedule: s });
  console.log(`  now: ${v.blocked ? "BLOCKED" : "open"} — ${v.reason}`);
  return 0;
}

try {
  process.exit(main());
} catch (e) {
  console.error(e instanceof UsageError ? `usage: ${e.message}` : `schedule: ${e instanceof Error ? e.message : String(e)}`);
  process.exit(e instanceof UsageError ? 2 : 1);
}
