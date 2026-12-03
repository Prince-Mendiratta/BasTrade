// PARKED (Prince, 3 Dec 2026: no backups — Azure backs up the VM disk). Kept for later and still
// tested, but NOT installed, and not referenced by the runbooks or the deployer.
// R5 — encrypted backups of the core DB and the dashboard auth DB (audit 05 §4.7, R14).
//
// Per database:
//   1. a consistent snapshot (VACUUM INTO: a read transaction, never a write lock) into a private
//      work dir (0700) on the same disk;
//   2. PRAGMA integrity_check on the snapshot — a corrupt snapshot is never shipped (P1);
//   3. gzip + encrypt to Prince's PUBLIC key (crypto.ts); the plaintext snapshot is deleted;
//   4. the encrypted file is kept locally under <localDir>/store/<tier>/<label>/ and uploaded to the
//      target as <tier>/<label>/<file> (never overwriting);
//   5. one ledger line per DB (<localDir>/ledger.jsonl): when, tiers, sha256, size, key id, target;
//   6. expired copies are pruned locally (and on the target when it allows deletes).
// Outside the quiet windows by default (the same ops schedule as deploys: deploy/ops-schedule.json,
// NSE 08:40–15:40 by default, wider with MCX); `allowMarketHours` permits a read-only snapshot then. Any failure raises P1 `backup_failed`.
//
// On-change backups (runOnChange): a fingerprint of the config the trader sets by hand — settings,
// symbols and the recent days' capital confirm — is compared with the last backed-up one; a change is
// backed up (core DB only, `onchange/` tier) once it has been stable for the debounce.

import { Database } from "bun:sqlite";
import { createHash } from "node:crypto";
import { appendFileSync, existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, renameSync, rmSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import type { TradingCalendar } from "../../../src/util/calendar.ts";
import type { AlertSink } from "./alert.ts";
import { sealBackup, type Encryptor } from "./crypto.ts";
import { deployWindow } from "./marketGuard.ts";
import type { OpsSchedule } from "./schedule.ts";
import {
  TIERS,
  backupFileName,
  onChangeDecision,
  parseRemoteName,
  selectExpired,
  tiersFor,
  type LedgerEntry,
  type OnChangeState,
  type StoredBackup,
  type Tier,
} from "./retention.ts";
import { integrityCheck, snapshotSqlite } from "./snapshot.ts";
import type { BackupTarget } from "./targets.ts";

export interface BackupSource {
  label: string;
  path: string;
  /** A missing required DB is a failure; a missing optional one is skipped with a log line. */
  required: boolean;
}

export interface BackupDeps {
  sources: BackupSource[];
  encryptor: Encryptor;
  /** <shared>/backups */
  localDir: string;
  target: BackupTarget | null;
  /** Delete expired copies on the target too (only if it supports remove()). */
  remotePrune: boolean;
  now: () => Date;
  calendar: TradingCalendar;
  alert: AlertSink;
  log: (event: string, data?: Record<string, unknown>) => void;
  /** Injectable for tests. */
  snapshot?: (src: string, dest: string) => { bytes: number; ms: number };
  /** The quiet windows (deploy/ops-schedule.json + OPS_* env); default: the NSE rule. */
  schedule?: OpsSchedule;
}

export interface BackupOptions {
  allowMarketHours: boolean;
  onChange: boolean;
  /** Restrict to these labels (default: every source). */
  labels?: string[];
}

export interface BackupFile {
  label: string;
  file: string;
  tiers: Tier[];
  bytes: number;
  sha256: string;
  uploaded: boolean;
}

export interface BackupResult {
  status: "ok" | "skipped" | "failed";
  reason?: string;
  files: BackupFile[];
  errors: string[];
  pruned: { local: string[]; remote: string[] };
}

export interface LedgerLine extends LedgerEntry {
  file: string;
  sha256: string;
  bytes: number;
  kid: string;
  target: string | null;
  uploaded: boolean;
}

export const ledgerPath = (localDir: string): string => join(localDir, "ledger.jsonl");

export function readLedger(localDir: string): LedgerLine[] {
  const p = ledgerPath(localDir);
  if (!existsSync(p)) return [];
  const out: LedgerLine[] = [];
  for (const line of readFileSync(p, "utf8").split("\n")) {
    if (!line.trim()) continue;
    try {
      out.push(JSON.parse(line) as LedgerLine);
    } catch {
      /* a torn last line (crash mid-append) is ignored */
    }
  }
  return out;
}

const sha256 = (b: Buffer): string => createHash("sha256").update(b).digest("hex");
const errText = (e: unknown): string => (e instanceof Error ? e.message : String(e));

/** Every stored backup under <localDir>/store (tier/label/file). */
function listLocalStore(localDir: string): StoredBackup[] {
  const store = join(localDir, "store");
  const out: StoredBackup[] = [];
  for (const tier of TIERS) {
    const td = join(store, tier);
    if (!existsSync(td)) continue;
    for (const label of readdirSync(td)) {
      const ld = join(td, label);
      for (const file of existsSync(ld) ? readdirSync(ld) : []) {
        const p = parseRemoteName(`${tier}/${label}/${file}`);
        if (p) out.push(p);
      }
    }
  }
  return out;
}

export async function runBackup(deps: BackupDeps, opts: BackupOptions): Promise<BackupResult> {
  const now = deps.now();
  const result: BackupResult = { status: "ok", files: [], errors: [], pruned: { local: [], remote: [] } };
  const window = deployWindow(now, deps.calendar, deps.schedule ? { schedule: deps.schedule } : {});
  if (window.blocked && !opts.allowMarketHours) {
    deps.log("backup_skipped_market_hours", { reason: window.reason });
    return { ...result, status: "skipped", reason: `market hours: ${window.reason} (pass --allow-market-hours for a read-only snapshot)` };
  }
  mkdirSync(deps.localDir, { recursive: true, mode: 0o700 });
  const snap = deps.snapshot ?? snapshotSqlite;
  const ledger = readLedger(deps.localDir);
  const sources = deps.sources.filter((s) => !opts.labels || opts.labels.includes(s.label));

  for (const src of sources) {
    const fail = async (msg: string): Promise<void> => {
      result.errors.push(`${src.label}: ${msg}`);
      deps.log("backup_failed", { label: src.label, error: msg });
      await deps.alert("backup_failed", {
        why: `${src.label} DB backup failed: ${msg}`,
        fix: "Trading is not affected. See docs/runbooks/backups.md: check the SAS in shared/ops.env (expired?), disk space and logs/backup.log.",
        label: src.label,
        db: src.path,
        error: msg,
        target: deps.target?.describe() ?? null,
      });
    };
    if (!existsSync(src.path)) {
      if (src.required) await fail(`database ${src.path} does not exist`);
      else deps.log("backup_source_missing", { label: src.label, path: src.path });
      continue;
    }
    const work = mkdtempSync(join(deps.localDir, ".work-"));
    try {
      const plainPath = join(work, `${src.label}.db`);
      const s = snap(src.path, plainPath);
      const integrity = integrityCheck(plainPath);
      if (integrity !== "ok") {
        await fail(`integrity_check on the snapshot failed: ${integrity}`);
        continue;
      }
      const tiers = tiersFor(now, src.label, ledger, { onChange: opts.onChange });
      const file = backupFileName(src.label, now, deps.encryptor.ext);
      const sealed = await sealBackup(readFileSync(plainPath), deps.encryptor, file.replace(/\.(btbk|age)$/, ""));
      rmSync(plainPath, { force: true });
      const digest = sha256(sealed);
      for (const tier of tiers) {
        const dest = join(deps.localDir, "store", tier, src.label, file);
        mkdirSync(dirname(dest), { recursive: true, mode: 0o700 });
        writeFileSync(dest, sealed, { flag: "wx", mode: 0o600 });
      }
      let uploaded = deps.target === null;
      if (deps.target) {
        try {
          for (const tier of tiers) await deps.target.put(join(deps.localDir, "store", tier, src.label, file), `${tier}/${src.label}/${file}`);
          uploaded = true;
        } catch (e) {
          await fail(`upload to ${deps.target.describe()} failed (the encrypted copy is kept locally): ${errText(e)}`);
        }
      }
      const line: LedgerLine = {
        at: now.toISOString(),
        label: src.label,
        tiers,
        file,
        sha256: digest,
        bytes: sealed.length,
        kid: deps.encryptor.fingerprint,
        target: deps.target?.describe() ?? null,
        uploaded,
      };
      appendFileSync(ledgerPath(deps.localDir), `${JSON.stringify(line)}\n`, { mode: 0o600 });
      ledger.push(line);
      result.files.push({ label: src.label, file, tiers, bytes: sealed.length, sha256: digest, uploaded });
      deps.log("backup_ok", { label: src.label, file, tiers, bytes: sealed.length, snapshotMs: s.ms, uploaded });
    } catch (e) {
      await fail(errText(e));
    } finally {
      rmSync(work, { recursive: true, force: true });
    }
  }

  // Retention: local always; the target only when it allows deletes and pruning is on.
  try {
    for (const e of selectExpired(listLocalStore(deps.localDir), now)) {
      rmSync(join(deps.localDir, "store", e.name), { force: true });
      result.pruned.local.push(e.name);
    }
    if (deps.remotePrune && deps.target?.remove) {
      const remote = (await deps.target.list("")).map((r) => parseRemoteName(r.name)).filter((r): r is StoredBackup => r !== null);
      for (const e of selectExpired(remote, now)) {
        await deps.target.remove(e.name);
        result.pruned.remote.push(e.name);
      }
    }
  } catch (e) {
    deps.log("backup_prune_failed", { error: errText(e) });
    result.errors.push(`prune: ${errText(e)}`);
  }
  if (result.pruned.local.length || result.pruned.remote.length) deps.log("backup_pruned", result.pruned);
  if (result.errors.some((e) => !e.startsWith("prune:"))) result.status = "failed";
  return result;
}

// ── on-change ───────────────────────────────────────────────────────────────────────────────

/** sha256 over the hand-set config: settings, symbols, and the last 3 days' capital confirm. */
export function configFingerprint(coreDbPath: string): string {
  const db = new Database(coreDbPath, { readonly: true });
  try {
    db.exec("PRAGMA busy_timeout = 5000");
    const has = (t: string): boolean => db.query("SELECT 1 FROM sqlite_master WHERE type = 'table' AND name = ?").get(t) !== null;
    const parts = {
      settings: has("settings") ? db.query("SELECT * FROM settings ORDER BY id").all() : [],
      symbols: has("symbols") ? db.query("SELECT * FROM symbols ORDER BY symbol").all() : [],
      capital: has("day_state") ? db.query("SELECT date, capital_confirmed, fut_margin_budget FROM day_state ORDER BY date DESC LIMIT 3").all() : [],
    };
    return createHash("sha256").update(JSON.stringify(parts)).digest("hex");
  } finally {
    db.close();
  }
}

const stateFile = (localDir: string): string => join(localDir, "onchange-state.json");

function readState(localDir: string): OnChangeState | null {
  try {
    return JSON.parse(readFileSync(stateFile(localDir), "utf8")) as OnChangeState;
  } catch {
    return null;
  }
}

function writeState(localDir: string, s: OnChangeState): void {
  mkdirSync(localDir, { recursive: true, mode: 0o700 });
  const tmp = `${stateFile(localDir)}.tmp`;
  writeFileSync(tmp, JSON.stringify(s), { mode: 0o600 });
  renameSync(tmp, stateFile(localDir));
}

export interface OnChangeRunOptions {
  debounceMs: number;
  maxWaitMs: number;
  allowMarketHours: boolean;
}

export async function runOnChange(
  deps: BackupDeps,
  o: OnChangeRunOptions,
): Promise<{ action: "none" | "wait" | "backup" | "skipped"; result?: BackupResult }> {
  const core = deps.sources.find((s) => s.label === "core");
  if (!core || !existsSync(core.path)) return { action: "none" };
  const now = deps.now();
  const fp = configFingerprint(core.path);
  const d = onChangeDecision(readState(deps.localDir), fp, now.getTime(), o);
  if (d.action !== "backup") {
    writeState(deps.localDir, d.next);
    return { action: d.action };
  }
  const result = await runBackup({ ...deps, sources: [core] }, { allowMarketHours: o.allowMarketHours, onChange: true });
  if (result.status === "skipped") return { action: "skipped", result };
  if (result.status === "ok") writeState(deps.localDir, d.next);
  return { action: "backup", result };
}
