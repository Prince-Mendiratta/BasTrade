// R5 — consistent SQLite snapshots for backups and the pre-deploy copy.
//
// `VACUUM INTO` runs as ONE READ transaction on the source: in WAL mode (the core's mode since R1b)
// a reader never blocks the writer and is never blocked by it, so a snapshot of the live DB never
// stalls an alert. The output is a single self-contained, defragmented file (no -wal/-shm).
// The source is opened READ-ONLY where SQLite allows it; otherwise with `PRAGMA query_only` — the
// snapshot code can never write to the source. busy_timeout covers a checkpoint in progress.
//
// RUNBOOK NOTE (R2 review): no tool may hold a LONG WRITE transaction on the live DB during market
// hours (bun:sqlite blocks the core's event loop for up to busy_timeout). This module only reads.

import { Database } from "bun:sqlite";
import { existsSync, statSync } from "node:fs";
import { resolve } from "node:path";

const BUSY_TIMEOUT_MS = 5000;

function openSource(path: string): Database {
  try {
    const db = new Database(path, { readonly: true });
    db.exec(`PRAGMA busy_timeout = ${BUSY_TIMEOUT_MS}`);
    db.query("SELECT count(*) FROM sqlite_master").get(); // forces the open (WAL needs -shm)
    return db;
  } catch {
    const db = new Database(path, { readwrite: true, create: false });
    db.exec(`PRAGMA busy_timeout = ${BUSY_TIMEOUT_MS}`);
    db.exec("PRAGMA query_only = 1");
    return db;
  }
}

/** Snapshot `src` into the NEW file `dest` (refuses to overwrite). */
export function snapshotSqlite(src: string, dest: string): { bytes: number; ms: number } {
  if (!existsSync(src)) throw new Error(`snapshot: source ${src} does not exist`);
  if (resolve(src) === resolve(dest)) throw new Error("snapshot: destination is the source");
  if (existsSync(dest)) throw new Error(`snapshot: destination ${dest} already exists (never overwritten)`);
  // A stray -wal / -shm beside the destination (a half-undone earlier attempt) would be replayed onto
  // the fresh copy the first time it is opened, corrupting it: refuse until it is cleaned up.
  for (const ext of ["-wal", "-shm"]) {
    if (existsSync(`${dest}${ext}`)) throw new Error(`snapshot: a stray ${dest}${ext} exists (from an earlier attempt?); remove it first`);
  }
  const t0 = performance.now();
  const db = openSource(src);
  try {
    db.query("VACUUM INTO ?").run(dest);
  } finally {
    db.close();
  }
  return { bytes: statSync(dest).size, ms: Math.round(performance.now() - t0) };
}

/** `PRAGMA integrity_check` → "ok", or the problems found (or the open error). */
export function integrityCheck(path: string): string {
  let db: Database | null = null;
  try {
    db = new Database(path, { readonly: true });
    const rows = db.query<{ integrity_check: string }, []>("PRAGMA integrity_check").all();
    const msgs = rows.map((r) => r.integrity_check);
    return msgs.length === 1 && msgs[0] === "ok" ? "ok" : msgs.join("; ") || "no result";
  } catch (e) {
    return `error: ${e instanceof Error ? e.message : String(e)}`;
  } finally {
    db?.close();
  }
}

/** Row count of every user table. */
export function tableCounts(path: string): Record<string, number> {
  const db = new Database(path, { readonly: true });
  try {
    const tables = db
      .query<{ name: string }, []>("SELECT name FROM sqlite_master WHERE type = 'table' AND name NOT LIKE 'sqlite_%' ORDER BY name")
      .all()
      .map((r) => r.name);
    const out: Record<string, number> = {};
    for (const t of tables) out[t] = db.query<{ n: number }, []>(`SELECT count(*) AS n FROM "${t.replace(/"/g, '""')}"`).get()?.n ?? 0;
    return out;
  } finally {
    db.close();
  }
}
