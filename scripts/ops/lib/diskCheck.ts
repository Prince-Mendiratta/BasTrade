// R5 — host checks run by the bastrade-disk-check timer (every 10 min):
//   • disk free on the shared state's filesystem: P1 `disk_low` below DISK_MIN_FREE_GB (default 50 GB;
//     the root disk is shared with other projects and ~76 % full), re-raised every 6 h while low, one
//     log line when it recovers. The core's own recorder floor (RECORDER_MIN_FREE_GB, 10 GB) stops
//     tick recording long before the trading DB could run out of room.
//   • the `current` release is still whole: an outside cleanup that deleted node_modules (as happened
//     this week) or a dangling shared link raises P1 `release_damaged` BEFORE the next restart would
//     crash-loop on it.

import { existsSync, statSync } from "node:fs";

export interface DiskState {
  low: boolean;
  lastAlertAt: number | null;
}

export const DISK_REALERT_MS = 6 * 3_600_000;

export function diskVerdict(
  freeBytes: number | null,
  minFreeBytes: number,
  state: DiskState | null,
  now: number,
  realertMs = DISK_REALERT_MS,
): { level: "ok" | "low"; alert: boolean; resolved: boolean; next: DiskState } {
  const low = freeBytes === null || freeBytes < minFreeBytes;
  const prev = state ?? { low: false, lastAlertAt: null };
  if (!low) return { level: "ok", alert: false, resolved: prev.low, next: { low: false, lastAlertAt: null } };
  const alert = !prev.low || prev.lastAlertAt === null || now - prev.lastAlertAt >= realertMs;
  return { level: "low", alert, resolved: false, next: { low: true, lastAlertAt: alert ? now : prev.lastAlertAt } };
}

/** What a runnable release must contain (relative to the release root). Links into shared/ are followed. */
export const RELEASE_REQUIRED: readonly string[] = [
  "RELEASE.json",
  "runtime/bun",
  "runtime/node",
  "src/index.ts",
  "node_modules",
  "web/server.mjs",
  "web/node_modules",
  "web/node_modules/better-sqlite3",
  "web/dist/server/server.js",
  "web/dist/client",
  ".env",
  "data",
  "web/.env",
  "web/data",
];

/** The required paths missing from `releaseDir` (existsSync follows symlinks: a dangling link counts as missing). */
export function releaseIntegrity(releaseDir: string): string[] {
  try {
    if (!statSync(releaseDir).isDirectory()) return ["(the release directory itself)"];
  } catch {
    return ["(the release directory itself)"];
  }
  return RELEASE_REQUIRED.filter((p) => !existsSync(`${releaseDir}/${p}`));
}
