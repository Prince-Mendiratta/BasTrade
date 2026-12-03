// R5 — the deploy's database steps, both BEFORE the switch:
//   1. predeployBackup: a consistent snapshot (VACUUM INTO, read-only on the source) of the core DB
//      and the dashboard auth DB into <shared>/backups/predeploy/<release>/ — the point a
//      `rollback --restore-db` returns to.
//   2. migrateOnCopy: the NEW release's own code (its runtime/bun + src/store/db.ts) opens a COPY of
//      that snapshot — running its additive migrations — and integrity-checks it. A migration that
//      throws stops the deploy while the old release is still running and the live DB is untouched.
// The live DB is opened by the new code only after the switch, by the new core itself.

import { chmodSync, copyFileSync, existsSync, mkdirSync, mkdtempSync, readdirSync, renameSync, rmSync, statSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { snapshotSqlite } from "./snapshot.ts";
import { START } from "./services.ts";

export interface PredeployBackup {
  dir: string;
  core: string | null;
  auth: string | null;
}

export function predeployDir(sharedDir: string, release: string): string {
  return join(sharedDir, "backups", "predeploy", release);
}

export function predeployBackup(sharedDir: string, release: string, dbs: { coreDb: string; authDb: string | null }): PredeployBackup {
  const dir = predeployDir(sharedDir, release);
  mkdirSync(dir, { recursive: true, mode: 0o700 });
  const one = (src: string | null, name: string): string | null => {
    if (!src || !existsSync(src)) return null;
    const dest = join(dir, name);
    snapshotSqlite(src, dest);
    chmodSync(dest, 0o600);
    return dest;
  };
  return { dir, core: one(dbs.coreDb, "core.db"), auth: one(dbs.authDb, "auth.db") };
}

/** Keep the newest `keep` pre-deploy snapshot dirs (names sort chronologically), never `protect`. */
export function prunePredeploy(sharedDir: string, keep: number, protect: Iterable<string>): string[] {
  const root = join(sharedDir, "backups", "predeploy");
  if (!existsSync(root)) return [];
  const keepSet = new Set(protect);
  const dirs = readdirSync(root).filter((n) => statSync(join(root, n)).isDirectory()).sort();
  const drop = dirs.slice(0, Math.max(0, dirs.length - keep)).filter((n) => !keepSet.has(n));
  for (const n of drop) rmSync(join(root, n), { recursive: true, force: true });
  return drop;
}

export interface MigrateResult {
  ok: boolean;
  ms: number;
  tables?: number;
  error?: string;
}

/** Run the release's openDb on a copy of `snapshot` with the release's own bun. Never touches the live DB. */
export async function migrateOnCopy(releaseDir: string, snapshot: string, workParent: string): Promise<MigrateResult> {
  const t0 = performance.now();
  mkdirSync(workParent, { recursive: true, mode: 0o700 });
  const work = mkdtempSync(join(workParent, ".migrate-"));
  try {
    const copy = join(work, "copy.db");
    copyFileSync(snapshot, copy);
    const script = join(work, "check.ts");
    writeFileSync(
      script,
      `import { Database } from "bun:sqlite";
import { openDb, closeDb } from ${JSON.stringify(join(releaseDir, "src", "store", "db.ts"))};
const path = process.argv[2]!;
closeDb(openDb(path));
const db = new Database(path, { readonly: true });
const ic = db.query("PRAGMA integrity_check").all().map((r: any) => r.integrity_check).join("; ");
const tables = (db.query("SELECT count(*) AS n FROM sqlite_master WHERE type = 'table'").get() as { n: number }).n;
db.close();
if (ic !== "ok") { console.error("integrity_check after migration: " + ic); process.exit(2); }
console.log(JSON.stringify({ tables }));
`,
    );
    const proc = Bun.spawn([join(releaseDir, START.core.exec), script, copy], {
      cwd: work,
      env: { PATH: process.env.PATH ?? "/usr/bin:/bin", HOME: process.env.HOME ?? work, TMPDIR: work, BUN_RUNTIME_TRANSPILER_CACHE_PATH: "0" },
      stdin: "ignore",
      stdout: "pipe",
      stderr: "pipe",
    });
    const [out, err, code] = await Promise.all([new Response(proc.stdout).text(), new Response(proc.stderr).text(), proc.exited]);
    const ms = Math.round(performance.now() - t0);
    if (code !== 0) return { ok: false, ms, error: (err.trim() || out.trim() || `exit ${code}`).slice(-2000) };
    const last = out.trim().split("\n").pop() ?? "{}";
    return { ok: true, ms, tables: (JSON.parse(last) as { tables: number }).tables };
  } finally {
    rmSync(work, { recursive: true, force: true });
  }
}

/**
 * Replace the live DB file with `from` — ONLY with the core stopped. The -wal/-shm of the old file
 * are removed first (an old WAL replayed onto the restored file would corrupt it); the new file is
 * renamed into place atomically.
 */
export function swapDbFile(livePath: string, from: string): void {
  const tmp = `${livePath}.restore-tmp`;
  rmSync(tmp, { force: true });
  copyFileSync(from, tmp);
  chmodSync(tmp, 0o600); // the DB holds positions, P&L and the session: owner-only (review-r5 LOW)
  rmSync(`${livePath}-wal`, { force: true });
  rmSync(`${livePath}-shm`, { force: true });
  renameSync(tmp, livePath);
}
