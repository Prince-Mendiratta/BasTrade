// R5 × R4 — the maintenance flag. While the file exists, R4's watchdog (scripts/health-watchdog.ts)
// does nothing: it does not restart the core and does not page. Agreed path:
// /home/prince/bastrade/shared/MAINTENANCE, overridable with BASTRADE_MAINTENANCE_FILE (both sides).
//
// The deployer and rollback hold it from just before they stop or restart a service until their
// health gate (or the automatic rollback) has finished. The flag is removed in a finally block, by an
// exit hook, and by the CLIs' SIGINT/SIGTERM handlers, so a crashed run never leaves the watchdog
// muted. A flag that already exists belongs to someone else (an operator, the first migration): it
// is neither replaced nor removed.

import { existsSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { randomBytes } from "node:crypto";
import { join } from "node:path";
import { userInfo } from "node:os";

export function maintenancePath(root: string, env: Record<string, string | undefined> = process.env): string {
  return env.BASTRADE_MAINTENANCE_FILE?.trim() || join(root, "shared", "MAINTENANCE");
}

export interface MaintenanceHold {
  path: string;
  /** False when the flag already existed (it is then left alone). */
  created: boolean;
  release(): void;
}

const live = new Set<MaintenanceHold>();
let exitHook = false;

/** Release every flag this process still holds (exit hook, signal handlers). */
export function releaseAllMaintenance(): void {
  for (const h of [...live]) h.release();
}

export function holdMaintenance(path: string, reason: string): MaintenanceHold {
  const token = randomBytes(8).toString("hex");
  let user = "unknown";
  try {
    user = userInfo().username;
  } catch {
    /* keep "unknown" */
  }
  let created = false;
  try {
    writeFileSync(path, `${reason}\nstarted ${new Date().toISOString()} by ${user} (pid ${process.pid})\ntoken ${token}\n`, { flag: "wx" });
    created = true;
  } catch (e) {
    if ((e as NodeJS.ErrnoException).code !== "EEXIST") throw e;
  }
  let released = !created;
  const hold: MaintenanceHold = {
    path,
    created,
    release() {
      if (released) return;
      released = true;
      live.delete(hold);
      try {
        if (existsSync(path) && readFileSync(path, "utf8").includes(`token ${token}`)) rmSync(path, { force: true });
      } catch {
        /* best effort: never throw from a release */
      }
    },
  };
  if (created) {
    live.add(hold);
    if (!exitHook) {
      exitHook = true;
      process.on("exit", releaseAllMaintenance);
    }
  }
  return hold;
}
