#!/usr/bin/env bun
// R5 — show the effective ops schedule, and render the systemd timer drop-ins from it.
// The schedule: deploy/ops-schedule.json, overridden by OPS_QUIET_WINDOWS / OPS_BACKUP_TIMES /
// OPS_RESTORE_DRILL in shared/ops.env or the env (scripts/ops/lib/schedule.ts).
//
//   bun scripts/ops/schedule.ts                          # the windows, today's verdict, the timer times
//   bun scripts/ops/schedule.ts --render-timers /tmp/t   # writes bastrade-*.timer.d/schedule.conf there
//   sudo cp -r /tmp/t/bastrade-backup.timer.d /tmp/t/bastrade-restore-drill.timer.d /etc/systemd/system/
//   sudo systemctl daemon-reload && systemctl list-timers 'bastrade*'
// Exit: 0 · 1 invalid schedule · 2 usage.

import { mkdirSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { calendarFromEnv, deployWindow } from "./lib/marketGuard.ts";
import { loadSchedule, renderTimerDropins } from "./lib/schedule.ts";
import { UsageError, bool, parseArgs, rejectUnknown, rootFrom, sharedEnv, str } from "./lib/cli.ts";

function main(): number {
  const a = parseArgs(process.argv.slice(2), ["help"]);
  rejectUnknown(a, ["help", "root", "render-timers"]);
  if (bool(a, "help")) {
    console.log("usage: bun scripts/ops/schedule.ts [--render-timers <dir>] [--root …]");
    return 0;
  }
  const env = sharedEnv(rootFrom(a));
  const s = loadSchedule({ env: { ...env.ops, ...process.env } });
  const out = str(a, "render-timers");
  if (out) {
    for (const [rel, text] of Object.entries(renderTimerDropins(s))) {
      const p = join(out, rel);
      mkdirSync(dirname(p), { recursive: true });
      writeFileSync(p, text);
      console.log(`wrote ${p}`);
    }
    return 0;
  }
  console.log(`ops schedule (${s.source}):`);
  for (const w of s.quietWindows) console.log(`  quiet window  ${w.days.padEnd(11)} ${w.from}–${w.to} IST  ${w.name}`);
  console.log(`  special sessions: ${s.specialSessions.block ? `blocked ${s.specialSessions.leadMin} min before open → ${s.specialSessions.trailMin} min after close` : "not blocked"}`);
  console.log(`  nightly backup: ${s.backupTimes.join(", ")} IST · restore drill: day ${s.restoreDrill.dayOfMonth} at ${s.restoreDrill.time} IST`);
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
