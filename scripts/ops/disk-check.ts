#!/usr/bin/env bun
// R5 — host checks for bastrade-disk-check.timer (every 10 min). Raises the core's alert path
// (an `alert:P1:<kind>` audit row, paged by R4's Notifier; plus stderr → journald):
//   • disk_low        free space on the shared state's filesystem below --min-free-gb (default
//                     $DISK_MIN_FREE_GB or 50); re-raised every 6 h while low;
//   • release_damaged the `current` release is missing node_modules / runtime / build output, or a
//                     shared link dangles (e.g. an outside cleanup deleted node_modules).
// State (to avoid re-alerting every 10 min) lives in <root>/shared/ops-state/disk.json.
// <root>: --root (the unit passes it), else $BASTRADE_ROOT (the unit sets it too), else ~/bastrade.
// Exit: 0 healthy · 1 a check failed (alert raised; the unit counts it as success) · 2 usage, or
// <root>/shared missing: a wrong root is a FAILED unit, never a quiet "success".

import { statfs } from "node:fs/promises";
import { existsSync, mkdirSync, readFileSync, realpathSync, renameSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { diskVerdict, releaseIntegrity, type DiskState } from "./lib/diskCheck.ts";
import { UsageError, bool, fileLog, int, opsAlert, parseArgs, rejectUnknown, rootFrom, sharedEnv, str } from "./lib/cli.ts";

const GB = 1024 ** 3;

async function main(): Promise<number> {
  const a = parseArgs(process.argv.slice(2), ["help"]);
  rejectUnknown(a, ["help", "root", "min-free-gb", "path"]);
  if (bool(a, "help")) {
    console.log("usage: bun scripts/ops/disk-check.ts [--min-free-gb 50] [--path <dir>] [--root …]");
    return 0;
  }
  const root = rootFrom(a);
  if (!existsSync(join(root, "shared"))) throw new UsageError(`${join(root, "shared")} does not exist — wrong root? (--root, or BASTRADE_ROOT in the unit)`);
  const env = sharedEnv(root);
  const shared = join(root, "shared");
  const minGb = int(a, "min-free-gb", Number(env.ops.DISK_MIN_FREE_GB ?? process.env.DISK_MIN_FREE_GB ?? 50) || 50, 1);
  const path = str(a, "path") ?? shared;
  const log = fileLog(root, "ops-check.log", true);
  const coreDb = join(shared, "data", "bastrade.db");
  const alert = opsAlert(coreDb, "disk-check");
  let failed = false;

  // 1. Disk free.
  let free: number | null = null;
  let total: number | null = null;
  try {
    const s = await statfs(path);
    free = s.bavail * s.bsize;
    total = s.blocks * s.bsize;
  } catch (e) {
    log("statfs_failed", { path, error: e instanceof Error ? e.message : String(e) });
  }
  const stateDir = join(shared, "ops-state");
  const stateFile = join(stateDir, "disk.json");
  let state: DiskState | null = null;
  try {
    state = JSON.parse(readFileSync(stateFile, "utf8")) as DiskState;
  } catch {
    state = null;
  }
  const v = diskVerdict(free, minGb * GB, state, Date.now());
  const freeGb = free === null ? null : Math.round((free / GB) * 10) / 10;
  const usedPct = free !== null && total ? Math.round((1 - free / total) * 1000) / 10 : null;
  if (v.alert)
    await alert("disk_low", {
      why: `${freeGb ?? "?"} GB free on ${path} (the floor is ${minGb} GB; ${usedPct ?? "?"} % used)`,
      fix: "Free space: `journalctl --disk-usage`, old recordings in shared/data/recordings, other projects' files. The trading DB needs room to write.",
      path,
      freeGb,
      minFreeGb: minGb,
      usedPct,
    });
  if (v.resolved) log("disk_ok_again", { path, freeGb });
  if (v.level === "low") failed = true;
  mkdirSync(stateDir, { recursive: true });
  writeFileSync(`${stateFile}.tmp`, JSON.stringify(v.next));
  renameSync(`${stateFile}.tmp`, stateFile);

  // 2. The current release is whole.
  const current = join(root, "current");
  if (existsSync(join(root, "releases"))) {
    const dir = existsSync(current) ? realpathSync(current) : current;
    const missing = releaseIntegrity(dir);
    if (missing.length) {
      failed = true;
      await alert("release_damaged", {
        why: `the running release ${dir} is missing: ${missing.join(", ")}`,
        fix: "Do NOT restart the services (they would not start). Redeploy or roll back from a healthy release: docs/runbooks/deploy.md.",
        release: dir,
        missing,
      });
    }
  }
  console.log(`disk ${freeGb ?? "?"} GB free (floor ${minGb} GB, used ${usedPct ?? "?"} %): ${v.level}; release: ${failed && v.level === "ok" ? "DAMAGED" : "ok"}`);
  return failed ? 1 : 0;
}

main().then(
  (code) => process.exit(code),
  (e) => {
    console.error(e instanceof UsageError ? `usage: ${e.message}` : `disk-check: ${e instanceof Error ? e.message : String(e)}`);
    process.exit(e instanceof UsageError ? 2 : 1);
  },
);
