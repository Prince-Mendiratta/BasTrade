#!/usr/bin/env bun
// PARKED (Prince, 3 Dec 2026: no backups — Azure backs up the VM disk). Kept for later and still
// tested, but NOT installed, and not referenced by the runbooks or the deployer.
// R5 — encrypted backups of the core DB and the dashboard auth DB. Runbook: docs/runbooks/backups.md.
// Run by bastrade-backup.timer (nightly) and bastrade-backup-onchange.timer (every 2 min, --on-change).
//
//   bun scripts/ops/backup.ts                         # nightly: both DBs, outside market hours
//   bun scripts/ops/backup.ts --allow-market-hours    # a read-only snapshot during the session
//   bun scripts/ops/backup.ts --on-change --allow-market-hours   # only if the config changed (debounced)
//   bun scripts/ops/backup.ts --target dir:/tmp/fake-container   # override the target (tests, drills)
// Flags: --root, --labels core,auth, --target, --allow-market-hours, --on-change
// Exit: 0 ok or nothing to do · 1 failed (a P1 was raised) · 2 usage.

import { calendarFromEnv } from "./lib/marketGuard.ts";
import { loadScheduleSafe } from "./lib/schedule.ts";
import { encryptorFromRecipient } from "./lib/crypto.ts";
import { runBackup, runOnChange, type BackupDeps } from "./lib/backup.ts";
import { backupConfig } from "./lib/backupConfig.ts";
import { UsageError, bool, fileLog, opsAlert, parseArgs, rejectUnknown, rootFrom, sharedEnv, str } from "./lib/cli.ts";

const BOOLEANS = ["allow-market-hours", "on-change", "help"];
const VALUES = ["root", "labels", "target"];

async function main(): Promise<number> {
  const a = parseArgs(process.argv.slice(2), BOOLEANS);
  rejectUnknown(a, [...BOOLEANS, ...VALUES]);
  if (bool(a, "help")) {
    console.log("usage: bun scripts/ops/backup.ts [--on-change] [--allow-market-hours] [--labels core,auth] [--target …]");
    return 0;
  }
  const root = rootFrom(a);
  const env = sharedEnv(root);
  const cfg = backupConfig(root, env.ops, { ...(str(a, "target") ? { target: str(a, "target")! } : {}) });
  const log = fileLog(root, "backup.log");
  const deps: BackupDeps = {
    sources: [
      { label: "core", path: cfg.coreDb, required: true },
      { label: "auth", path: cfg.authDb, required: false },
    ],
    encryptor: encryptorFromRecipient(cfg.recipient),
    localDir: cfg.localDir,
    target: cfg.target,
    remotePrune: cfg.remotePrune,
    now: () => new Date(),
    calendar: calendarFromEnv(env.core),
    schedule: loadScheduleSafe({ env: { ...env.ops, ...process.env } }),
    alert: opsAlert(cfg.coreDb, "backup"),
    log,
  };
  if (bool(a, "on-change")) {
    const r = await runOnChange(deps, { debounceMs: cfg.debounceMs, maxWaitMs: cfg.maxWaitMs, allowMarketHours: bool(a, "allow-market-hours") });
    if (r.action !== "none") log("onchange", { action: r.action, status: r.result?.status ?? null });
    return r.result?.status === "failed" ? 1 : 0;
  }
  const labels = str(a, "labels")?.split(",").map((s) => s.trim()).filter(Boolean);
  const r = await runBackup(deps, { allowMarketHours: bool(a, "allow-market-hours"), onChange: false, ...(labels ? { labels } : {}) });
  console.log(`${r.status.toUpperCase()}${r.reason ? `: ${r.reason}` : ""}${r.errors.length ? `\n${r.errors.join("\n")}` : ""}`);
  for (const f of r.files) console.log(`  ${f.label}: ${f.file} → ${f.tiers.join(",")} (${f.bytes} B, uploaded=${f.uploaded})`);
  return r.status === "failed" ? 1 : 0;
}

main().then(
  (code) => process.exit(code),
  (e) => {
    console.error(e instanceof UsageError ? `usage: ${e.message}` : `backup: ${e instanceof Error ? e.message : String(e)}`);
    process.exit(e instanceof UsageError ? 2 : 1);
  },
);
