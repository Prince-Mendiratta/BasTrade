#!/usr/bin/env bun
// PARKED (Prince, 3 Dec 2026: no backups — Azure backs up the VM disk). Kept for later and still
// tested, but NOT installed, and not referenced by the runbooks or the deployer.
// R5 — the restore drill. NEVER restores over live data (everything happens in a private temp dir).
// Runbook: docs/runbooks/backups.md §Restore drill.
//
// On the server (bastrade-restore-drill.timer, monthly) — no private key there, so a STRUCTURAL drill:
//   bun scripts/ops/restore-drill.ts
// Full drill, private key streamed over SSH from Prince's machine (never written to the server's disk):
//   ssh prince@vm 'cd /home/prince/bastrade/current && runtime/bun scripts/ops/restore-drill.ts --key-stdin' < ~/keys/bastrade-backup.key
// Full drill on Prince's own machine against a downloaded copy of the container:
//   bun scripts/ops/restore-drill.ts --key ~/keys/bastrade-backup.key --source dir:/path/to/download --no-live
// Flags: --root, --key <file> | --key-stdin, --source azure|azure-cli|dir:/path, --labels core,auth,
//        --no-live (skip the live row-count comparison), --max-age-h <n>, --json, --keep-work-dir
// Exit: 0 drill passed · 1 drill failed (a P1 was raised when run on the server) · 2 usage.

import { existsSync } from "node:fs";
import { join } from "node:path";
import { decryptorFromKey, encryptorFromRecipient } from "./lib/crypto.ts";
import { restoreDrill } from "./lib/restoreDrill.ts";
import { backupConfig, makeTarget } from "./lib/backupConfig.ts";
import { UsageError, bool, int, opsAlert, parseArgs, rejectUnknown, rootFrom, sharedEnv, str } from "./lib/cli.ts";

const BOOLEANS = ["key-stdin", "no-live", "json", "keep-work-dir", "help"];
const VALUES = ["root", "key", "source", "labels", "max-age-h", "passphrase-env"];

async function main(): Promise<number> {
  const a = parseArgs(process.argv.slice(2), BOOLEANS);
  rejectUnknown(a, [...BOOLEANS, ...VALUES]);
  if (bool(a, "help")) {
    console.log("usage: bun scripts/ops/restore-drill.ts [--key <file> | --key-stdin] [--source …] (see the header)");
    return 0;
  }
  const root = rootFrom(a);
  const env = sharedEnv(root);
  const onServer = existsSync(join(root, "shared"));
  const fileEnv = env.ops;
  const sourceSpec = str(a, "source");
  // Prince's machine may have no ops.env: then --source is required and BACKUP_RECIPIENT is optional.
  const cfg = onServer || process.env.BACKUP_RECIPIENT ? backupConfig(root, fileEnv, sourceSpec ? { target: sourceSpec } : {}) : null;
  const target = cfg?.target ?? (sourceSpec ? makeTarget(sourceSpec, { ...fileEnv, ...process.env }) : null);
  if (!target) throw new UsageError("no backup source: pass --source azure|dir:/path (and the BACKUP_AZURE_* env for azure)");
  let keyText: string | null = null;
  if (bool(a, "key-stdin")) keyText = await new Response(Bun.stdin.stream()).text();
  else if (str(a, "key")) keyText = str(a, "key")!;
  const passEnv = str(a, "passphrase-env");
  const passphrase = passEnv ? process.env[passEnv] : undefined;
  const decryptor = keyText ? decryptorFromKey(keyText.trim().startsWith("-----BEGIN") ? keyText : keyText.trim(), passphrase ? { passphrase } : {}) : null;
  keyText = null;
  const labels = str(a, "labels")?.split(",").map((s) => s.trim()).filter(Boolean) ?? ["core", "auth"];
  const rep = await restoreDrill({
    target,
    decryptor,
    ...(cfg ? { recipientFingerprint: encryptorFromRecipient(cfg.recipient).fingerprint, ledgerPath: join(cfg.localDir, "ledger.jsonl") } : {}),
    ...(cfg && !bool(a, "no-live") ? { liveDbs: { core: cfg.coreDb, auth: cfg.authDb } } : {}),
    labels,
    now: () => new Date(),
    maxAgeHours: int(a, "max-age-h", cfg?.maxAgeHours ?? 36, 1),
    keepWorkDir: bool(a, "keep-work-dir"),
  });
  if (bool(a, "json")) console.log(JSON.stringify(rep, null, 2));
  else {
    console.log(`restore drill (${rep.mode}) against ${rep.target}: ${rep.ok ? "PASSED" : "FAILED"}`);
    for (const i of rep.items) {
      console.log(`  ${i.label}: ${i.remoteName ?? "-"}  age ${i.ageHours ?? "?"} h  ledger ${i.ledgerMatch ?? "n/a"}  key ${i.kidMatch ?? "n/a"}  decrypted ${i.decrypted}${i.integrity ? `  integrity ${i.integrity}` : ""}${i.openDb ? `  openDb ${i.openDb}` : ""}`);
      for (const p of i.problems) console.log(`    PROBLEM: ${p}`);
    }
    if (rep.mode === "structural") console.log("  (structural only: the full drill needs Prince's private key — see the runbook)");
  }
  if (!rep.ok && onServer && cfg) {
    const problems = rep.items.flatMap((i) => i.problems.map((p) => `${i.label}: ${p}`));
    await opsAlert(cfg.coreDb, "restore-drill")("restore_drill_failed", {
      why: `the ${rep.mode} restore drill failed: ${problems.join("; ").slice(0, 400)}`,
      fix: "Trading is not affected. See docs/runbooks/backups.md §4; check logs/backup.log and that tonight's backup succeeds.",
      mode: rep.mode,
      problems,
    });
  }
  return rep.ok ? 0 : 1;
}

main().then(
  (code) => process.exit(code),
  (e) => {
    console.error(e instanceof UsageError ? `usage: ${e.message}` : `restore-drill: ${e instanceof Error ? e.message : String(e)}`);
    process.exit(e instanceof UsageError ? 2 : 1);
  },
);
