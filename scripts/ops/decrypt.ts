#!/usr/bin/env bun
// PARKED (Prince, 3 Dec 2026: no backups — Azure backs up the VM disk). Kept for later and still
// tested, but NOT installed, and not referenced by the runbooks or the deployer.
// R5 — decrypt one backup file into a plain SQLite DB. Run on PRINCE'S machine (the private key never
// goes to the server). Runbook: docs/runbooks/backups.md §Real restore.
//
//   bun scripts/ops/decrypt.ts --key ~/keys/bastrade-backup.key core-20261203T104000Z.sqlite.gz.btbk core.db
//   (an encrypted private key: --passphrase-env NAME reads the passphrase from that env var)
// Refuses to overwrite <out>. Checks PRAGMA integrity_check on the result.
// Exit: 0 ok · 1 failed · 2 usage.

import { existsSync, readFileSync, writeFileSync } from "node:fs";
import { decryptorFromKey, openBackup } from "./lib/crypto.ts";
import { integrityCheck } from "./lib/snapshot.ts";
import { UsageError, parseArgs, rejectUnknown, str } from "./lib/cli.ts";

async function main(): Promise<number> {
  const a = parseArgs(process.argv.slice(2), []);
  rejectUnknown(a, ["key", "passphrase-env", "root"]); // --root is accepted (and ignored) like every ops CLI
  const key = str(a, "key");
  const [input, output] = a.positionals;
  if (!key || !input || !output) throw new UsageError("bun scripts/ops/decrypt.ts --key <private key> <in.btbk|in.age> <out.db>");
  if (existsSync(output)) throw new UsageError(`${output} already exists (never overwritten)`);
  const passEnv = str(a, "passphrase-env");
  const passphrase = passEnv ? process.env[passEnv] : undefined;
  const plain = await openBackup(readFileSync(input), decryptorFromKey(key, passphrase ? { passphrase } : {}));
  writeFileSync(output, plain, { flag: "wx", mode: 0o600 });
  const ic = integrityCheck(output);
  console.log(`${output}: ${plain.length} bytes, integrity_check ${ic}`);
  return ic === "ok" ? 0 : 1;
}

main().then(
  (code) => process.exit(code),
  (e) => {
    console.error(e instanceof UsageError ? `usage: ${e.message}` : `decrypt: ${e instanceof Error ? e.message : String(e)}`);
    process.exit(e instanceof UsageError ? 2 : 1);
  },
);
