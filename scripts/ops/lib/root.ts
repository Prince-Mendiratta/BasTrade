// THE release root, in one place. Every ops tool (deploy, rollback, disk-check, schedule, …) and R4's
// watchdog resolve it here, so they cannot disagree:
//
//   <root> = $BASTRADE_ROOT          every systemd unit sets it (Environment=BASTRADE_ROOT=…, rendered
//                                    by scripts/ops/render-units.ts), and the operator may export it
//          else ~/bastrade           the home of the user running the tool (os.homedir(): $HOME, then
//                                    the passwd entry), e.g. /home/prince-dev/bastrade
//
// and the maintenance flag is <root>/shared/MAINTENANCE unless BASTRADE_MAINTENANCE_FILE says otherwise.
// No user name and no home path is hard-coded anywhere: production moves from user prince to
// prince-dev (5 Dec 2026), and a tool running as one user must never look into another user's home.
//
// Dependency-free on purpose: scripts/health-watchdog.ts imports it without pulling in the deployer.

import { homedir } from "node:os";
import { join } from "node:path";

export type Env = Record<string, string | undefined>;

/** The release root: $BASTRADE_ROOT (trimmed), else <home>/bastrade. */
export function defaultRoot(env: Env = process.env, home: () => string = homedir): string {
  return env.BASTRADE_ROOT?.trim() || join(home(), "bastrade");
}

/** The release root of THIS process (its environment and home at load time). `--root` beats it. */
export const DEFAULT_ROOT: string = defaultRoot();

/**
 * The maintenance flag for a root: BASTRADE_MAINTENANCE_FILE when set (non-blank), else
 * <root>/shared/MAINTENANCE. The watchdog passes its process env (systemd loaded shared/.env into it);
 * the deploy tools pass shared/.env itself (maintenanceFileFor in maintenance.ts). Same function, same
 * root → the same file.
 */
export function maintenancePath(root: string, env: Env = process.env): string {
  return env.BASTRADE_MAINTENANCE_FILE?.trim() || join(root, "shared", "MAINTENANCE");
}
