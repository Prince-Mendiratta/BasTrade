// R5 × R4 — the maintenance flag. While the file exists, R4's watchdog (scripts/health-watchdog.ts)
// does nothing: it does not restart the core and does not page. Agreed path:
// /home/prince/bastrade/shared/MAINTENANCE, overridable with BASTRADE_MAINTENANCE_FILE (both sides).
//
// The deployer and rollback hold it from just before they stop or restart a service until their
// health gate (or the automatic rollback) has finished. The flag is removed in a finally block, by an
// exit hook, and on SIGINT / SIGTERM / SIGHUP (an SSH drop) via releaseOnSignals(). A kill -9 or an
// OOM kill cannot be caught: the file then names a dead pid, and R4's watchdog treats a flag whose
// pid is dead as stale; it also pages when any flag is older than BASTRADE_MAINTENANCE_MAX_MIN (30).
// A flag that already exists belongs to someone else (an operator, the first migration): it is
// neither replaced nor removed.
//
// File format (key=value lines; agreed with R4): reason=…, pid=…, started=<ISO>, host=…, user=…,
// token=… (the token lets release() remove only its own flag). A manual flag (`echo reason > …`) has
// no pid= and is only subject to the age page.

import { existsSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { randomBytes } from "node:crypto";
import { join } from "node:path";
import { hostname, userInfo } from "node:os";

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
    const oneLine = (v: string): string => v.replace(/[\r\n]+/g, " ").trim();
    const body = [`reason=${oneLine(reason)}`, `pid=${process.pid}`, `started=${new Date().toISOString()}`, `host=${hostname()}`, `user=${user}`, `token=${token}`];
    writeFileSync(path, `${body.join("\n")}\n`, { flag: "wx" });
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
        if (existsSync(path) && readFileSync(path, "utf8").includes(`token=${token}`)) rmSync(path, { force: true });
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

let signalsInstalled = false;

/** CLIs: on SIGINT / SIGTERM / SIGHUP (an SSH drop) drop our flags first, then exit 128 + signal. */
export function releaseOnSignals(): void {
  if (signalsInstalled) return;
  signalsInstalled = true;
  const codes: Record<string, number> = { SIGHUP: 1, SIGINT: 2, SIGTERM: 15 };
  for (const sig of ["SIGINT", "SIGTERM", "SIGHUP"] as const) {
    process.on(sig, () => {
      releaseAllMaintenance();
      process.exit(128 + (codes[sig] ?? 0));
    });
  }
}
