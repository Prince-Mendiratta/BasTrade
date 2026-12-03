#!/usr/bin/env bun
// R5 — roll back to the previous release (or a chosen one), optionally restoring the pre-deploy DB
// snapshot. Always asks for a typed confirmation unless --yes. Runbook: docs/runbooks/deploy.md.
//
//   bun scripts/ops/rollback.ts --list                    # releases, markers, which one is current
//   bun scripts/ops/rollback.ts                           # → the newest healthy release older than current
//   bun scripts/ops/rollback.ts --to 20261203T104507Z-86da032ab1c2
//   bun scripts/ops/rollback.ts --restore-db              # ALSO put back the DB as it was before the
//                                                         # current release went live (loses later writes);
//                                                         # right after an AUTO-rollback: as it was before the
//                                                         # FAILED release went live
//   bun scripts/ops/rollback.ts --restore-from <release>  # restore predeploy/<release>/core.db instead
// Flags: --root, --to, --allow-failed, --restore-db, --emergency --reason "…" (inside 08:40–15:40 IST), --yes
// Exit: 0 rolled back · 1 failed · 2 usage · 3 refused · 5 aborted at the prompt.

import { existsSync, realpathSync } from "node:fs";
import { join } from "node:path";
import { calendarFromEnv } from "./lib/marketGuard.ts";
import { loadScheduleSafe } from "./lib/schedule.ts";
import { maintenanceFileFor, releaseOnSignals } from "./lib/maintenance.ts";
import { rollback } from "./lib/deployer.ts";
import { listReleases, readCurrent } from "./lib/releases.ts";
import { SystemdServices } from "./lib/services.ts";
import { waitHealthy } from "./lib/health.ts";
import { UsageError, bool, confirmTyped, fileLog, opsAlert, parseArgs, rejectUnknown, rootFrom, sharedEnv, str } from "./lib/cli.ts";

const BOOLEANS = ["list", "allow-failed", "restore-db", "emergency", "yes", "help"];
const VALUES = ["root", "to", "reason", "restore-from"];

// A ^C, SIGTERM or an SSH drop (SIGHUP) mid-run must not leave R4's watchdog muted. Run deploys in
// tmux anyway (docs/runbooks/deploy.md): a dropped SSH session then does not kill the deploy at all.
releaseOnSignals();

async function main(): Promise<number> {
  const a = parseArgs(process.argv.slice(2), BOOLEANS);
  rejectUnknown(a, [...BOOLEANS, ...VALUES]);
  const root = rootFrom(a);
  if (bool(a, "help")) {
    console.log("usage: bun scripts/ops/rollback.ts [--list] [--to <release>] [--restore-db] [--yes] (see the header)");
    return 0;
  }
  if (bool(a, "list")) {
    const cur = readCurrent(root);
    for (const r of listReleases(root)) {
      const marks = [r.name === cur ? "CURRENT" : "", r.complete ? "" : "incomplete", r.failed ? "FAILED" : "", r.rolledBack ? "ROLLED_BACK" : ""].filter(Boolean).join(" ");
      console.log(`${r.name}  ${marks}`);
    }
    return 0;
  }
  if (bool(a, "emergency") && !str(a, "reason")?.trim()) throw new UsageError("--emergency needs --reason \"<why>\"");
  const env = sharedEnv(root);
  const coreDbRaw = env.core.DB_PATH ? (env.core.DB_PATH.startsWith("/") ? env.core.DB_PATH : join(root, "current", env.core.DB_PATH)) : join(root, "shared", "data", "bastrade.db");
  const coreDb = existsSync(coreDbRaw) ? realpathSync(coreDbRaw) : coreDbRaw;
  const services = new SystemdServices();
  await services.verifyUnitsUse(root);
  const out = await rollback(
    {
      root,
      now: () => new Date(),
      calendar: calendarFromEnv(env.core),
      schedule: loadScheduleSafe({ env: { ...env.ops, ...process.env } }),
      maintenanceFile: maintenanceFileFor(root),
      log: fileLog(root, "deploy.log"),
      source: { resolve: () => Promise.reject(new Error("unused")), export: () => Promise.reject(new Error("unused")) },
      builder: { build: () => Promise.reject(new Error("unused")) },
      preflight: null,
      services,
      health: {
        wait: () =>
          waitHealthy(
            { coreUrl: `http://127.0.0.1:${Number(env.core.PORT ?? 8080)}`, webUrl: `http://127.0.0.1:${Number(env.web.PORT ?? 3000)}` },
            { timeoutMs: 120_000, intervalMs: 1000 },
          ),
        once: () =>
          waitHealthy({ coreUrl: `http://127.0.0.1:${Number(env.core.PORT ?? 8080)}`, webUrl: `http://127.0.0.1:${Number(env.web.PORT ?? 3000)}` }, { timeoutMs: 0 }),
      },
      db: { coreDb, authDb: null },
      keep: 5,
      alert: opsAlert(coreDb, "rollback"),
    },
    {
      ...(str(a, "to") ? { to: str(a, "to")! } : {}),
      allowFailed: bool(a, "allow-failed"),
      restoreDb: bool(a, "restore-db") || str(a, "restore-from") !== undefined,
      ...(str(a, "restore-from") ? { restoreFrom: str(a, "restore-from")! } : {}),
      emergency: bool(a, "emergency"),
      ...(str(a, "reason") ? { reason: str(a, "reason")! } : {}),
      confirm: async (summary) => (bool(a, "yes") ? (console.log(summary), true) : confirmTyped(summary, bool(a, "restore-db") || str(a, "restore-from") !== undefined ? "RESTORE" : "ROLLBACK")),
    },
  );
  console.log(`\n${out.status.toUpperCase()}: ${out.message}`);
  return { rolled_back: 0, failed: 1, refused: 3, aborted: 5 }[out.status];
}

main().then(
  (code) => process.exit(code),
  (e) => {
    console.error(e instanceof UsageError ? `usage: ${e.message}` : `rollback: ${e instanceof Error ? e.message : String(e)}`);
    process.exit(e instanceof UsageError ? 2 : 1);
  },
);
