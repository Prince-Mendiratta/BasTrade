// PARKED (Prince, 3 Dec 2026: no backups — Azure backs up the VM disk). Kept for later and still
// tested, but NOT installed, and not referenced by the runbooks or the deployer.
// R5 — the restore drill (audit 05 §4.7). It NEVER restores over live data: everything happens in a
// fresh private work directory (mkdtemp, 0700), which must not be inside a live database's directory.
//
// Per database label (core, auth):
//   1. find the newest backup on the target (any tier) and download it;
//   2. structural checks, no key needed: the age of the newest backup, the sha256 against the local
//      ledger (proves the copy in storage is the one we uploaded), and — for the built-in envelope —
//      that its key id matches the configured public key;
//   3. with a private key (Prince's machine, or --key-stdin): decrypt + gunzip, PRAGMA integrity_check,
//      open the copy with the CORE'S openDb (its migrations run on the copy, proving today's code
//      opens it) and compare the row counts with the live DB (read-only), when one is given.

import { createHash } from "node:crypto";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, resolve, sep } from "node:path";
import { closeDb, openDb } from "../../../src/store/db.ts";
import { readLedger } from "./backup.ts";
import { backupKind, openBackup, readEnvelopeHeader, type Decryptor } from "./crypto.ts";
import { TIERS, parseRemoteName } from "./retention.ts";
import { integrityCheck, tableCounts } from "./snapshot.ts";
import type { BackupTarget } from "./targets.ts";

export interface DrillDeps {
  target: BackupTarget;
  /** null → structural drill only (the server holds no private key). */
  decryptor: Decryptor | null;
  /** The configured public key's id (crypto.ts publicKeyFingerprint / Encryptor.fingerprint). */
  recipientFingerprint?: string;
  /** The local ledger (backup.ts) to cross-check the sha256 of what was uploaded. */
  ledgerPath?: string;
  /** label → live DB path, for a read-only row-count comparison. */
  liveDbs?: Record<string, string>;
  labels: string[];
  now: () => Date;
  /** Where the private work dir is created (default the OS temp dir). */
  workRoot?: string;
  /** The newest backup must be younger than this (default 36 h). */
  maxAgeHours?: number;
  keepWorkDir?: boolean;
}

export interface DrillItem {
  label: string;
  remoteName: string | null;
  ageHours: number | null;
  bytes: number | null;
  sha256: string | null;
  ledgerMatch: boolean | null;
  kidMatch: boolean | null;
  decrypted: boolean;
  integrity?: string;
  openDb?: string;
  counts?: Record<string, number>;
  liveCounts?: Record<string, number>;
  /** Tables missing from the backup, or with MORE rows than the live DB (a backup is older, so ≤). */
  countDiffs?: string[];
  ok: boolean;
  problems: string[];
}

export interface DrillReport {
  ok: boolean;
  at: string;
  mode: "full" | "structural";
  target: string;
  items: DrillItem[];
}

const TIER_ORDER = new Map(TIERS.map((t, i) => [t, i]));

function assertNotLive(workRoot: string, liveDbs: Record<string, string>): void {
  const real = (p: string): string => (existsSync(p) ? realpathSync(p) : resolve(p));
  const w = real(workRoot) + sep;
  for (const p of Object.values(liveDbs)) {
    const liveDir = real(dirname(p)) + sep;
    if (w.startsWith(liveDir)) throw new Error(`refusing to run the drill inside a live data directory (${liveDir})`);
  }
}

export async function restoreDrill(deps: DrillDeps): Promise<DrillReport> {
  const workRoot = deps.workRoot ?? tmpdir();
  assertNotLive(workRoot, deps.liveDbs ?? {});
  mkdirSync(workRoot, { recursive: true });
  const work = mkdtempSync(join(workRoot, "bastrade-drill-"));
  const now = deps.now();
  const maxAge = deps.maxAgeHours ?? 36;
  const ledger = deps.ledgerPath && existsSync(deps.ledgerPath) ? readLedger(dirname(deps.ledgerPath)) : [];
  const items: DrillItem[] = [];
  try {
    const all = (await deps.target.list("")).map((e) => ({ e, p: parseRemoteName(e.name) })).filter((x) => x.p !== null);
    for (const label of deps.labels) {
      const item: DrillItem = { label, remoteName: null, ageHours: null, bytes: null, sha256: null, ledgerMatch: null, kidMatch: null, decrypted: false, ok: false, problems: [] };
      items.push(item);
      const mine = all
        .filter((x) => x.p!.label === label)
        .sort((a, b) => b.p!.at.getTime() - a.p!.at.getTime() || (TIER_ORDER.get(a.p!.tier)! - TIER_ORDER.get(b.p!.tier)!));
      const newest = mine[0];
      if (!newest) {
        item.problems.push(`no backup of ${label} on ${deps.target.describe()}`);
        continue;
      }
      item.remoteName = newest.e.name;
      item.ageHours = Math.round(((now.getTime() - newest.p!.at.getTime()) / 3_600_000) * 10) / 10;
      if (item.ageHours > maxAge) item.problems.push(`the newest ${label} backup is ${item.ageHours} h old (limit ${maxAge} h)`);
      const local = join(work, `${label}.enc`);
      try {
        await deps.target.get(newest.e.name, local);
      } catch (e) {
        item.problems.push(`download failed: ${e instanceof Error ? e.message : String(e)}`);
        continue;
      }
      const blob = readFileSync(local);
      item.bytes = blob.length;
      item.sha256 = createHash("sha256").update(blob).digest("hex");
      const file = newest.e.name.split("/").pop()!;
      const rec = ledger.find((l) => l.label === label && l.file === file);
      if (rec) {
        item.ledgerMatch = rec.sha256 === item.sha256;
        if (!item.ledgerMatch) item.problems.push("the downloaded file's sha256 differs from the ledger (altered or corrupted in storage)");
      }
      const kind = backupKind(blob);
      if (kind === "rsa") {
        try {
          const h = readEnvelopeHeader(blob);
          if (deps.recipientFingerprint) {
            item.kidMatch = h.kid === deps.recipientFingerprint;
            if (!item.kidMatch) item.problems.push(`encrypted for key ${h.kid}, but the configured key is ${deps.recipientFingerprint}`);
          }
        } catch (e) {
          item.problems.push(`bad envelope: ${e instanceof Error ? e.message : String(e)}`);
          continue;
        }
      } else if (kind === "unknown") {
        item.problems.push("not an encrypted BasTrade backup (unknown format)");
        continue;
      }
      if (deps.decryptor) {
        let plain: Buffer;
        try {
          plain = await openBackup(blob, deps.decryptor);
          item.decrypted = true;
        } catch (e) {
          item.problems.push(`decrypt failed: ${e instanceof Error ? e.message : String(e)}`);
          continue;
        }
        const restored = join(work, `${label}.restored.db`);
        writeFileSync(restored, plain, { flag: "wx", mode: 0o600 });
        item.integrity = integrityCheck(restored);
        if (item.integrity !== "ok") {
          item.problems.push(`integrity_check: ${item.integrity}`);
          continue;
        }
        if (label === "core") {
          try {
            closeDb(openDb(restored));
            item.openDb = "ok";
          } catch (e) {
            item.openDb = e instanceof Error ? e.message : String(e);
            item.problems.push(`the core's openDb failed on the restored copy: ${item.openDb}`);
          }
        }
        item.counts = tableCounts(restored);
        const live = deps.liveDbs?.[label];
        if (live && existsSync(live)) {
          item.liveCounts = tableCounts(live);
          item.countDiffs = [];
          for (const [t, n] of Object.entries(item.liveCounts)) {
            const b = item.counts[t];
            if (b === undefined) item.countDiffs.push(`${t}: missing from the backup`);
            else if (b > n) item.countDiffs.push(`${t}: backup ${b} > live ${n}`);
          }
          if (item.countDiffs.length) item.problems.push(`row counts: ${item.countDiffs.join("; ")}`);
        }
      }
      item.ok = item.problems.length === 0;
    }
  } finally {
    if (!deps.keepWorkDir) rmSync(work, { recursive: true, force: true });
  }
  return {
    ok: items.length > 0 && items.every((i) => i.ok),
    at: now.toISOString(),
    mode: deps.decryptor ? "full" : "structural",
    target: deps.target.describe(),
    items,
  };
}
