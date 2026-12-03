// R5 — consistent SQLite snapshots (VACUUM INTO): a read transaction on the source, so it never
// holds a write lock and never blocks the core's writer (WAL mode).
import { afterEach, describe, expect, test } from "bun:test";
import { Database } from "bun:sqlite";
import { existsSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { integrityCheck, snapshotSqlite, tableCounts } from "../../scripts/ops/lib/snapshot.ts";

const dirs: string[] = [];
const open: Database[] = [];
afterEach(() => {
  for (const db of open.splice(0)) db.close();
  for (const d of dirs.splice(0)) rmSync(d, { recursive: true, force: true });
});
function tmp(): string {
  const d = mkdtempSync(join(tmpdir(), "r5-snap-"));
  dirs.push(d);
  return d;
}
/** A WAL database like the core's, with the writer connection left open (as the running core does). */
function liveDb(path: string): Database {
  const db = new Database(path);
  open.push(db);
  db.exec("PRAGMA journal_mode = WAL; PRAGMA synchronous = FULL; PRAGMA busy_timeout = 5000; PRAGMA wal_autocheckpoint = 0;");
  db.exec("CREATE TABLE t (id INTEGER PRIMARY KEY, v TEXT); CREATE TABLE u (id INTEGER PRIMARY KEY);");
  const ins = db.prepare("INSERT INTO t (v) VALUES (?)");
  // One committed transaction (one fsync): the rows still sit in the WAL (autocheckpoint is off),
  // and the fixture stays fast on a loaded, shared disk.
  db.transaction(() => {
    for (let i = 0; i < 100; i++) ins.run(`row-${i}`);
  })();
  db.exec("INSERT INTO u DEFAULT VALUES");
  return db;
}

describe("snapshotSqlite", () => {
  test("captures committed rows still in the WAL into ONE self-contained file", () => {
    const d = tmp();
    const src = join(d, "live.db");
    liveDb(src);
    expect(existsSync(`${src}-wal`)).toBe(true);
    const dest = join(d, "snap.db");
    const r = snapshotSqlite(src, dest);
    expect(r.bytes).toBeGreaterThan(0);
    expect(existsSync(`${dest}-wal`)).toBe(false);
    expect(integrityCheck(dest)).toBe("ok");
    expect(tableCounts(dest)).toEqual({ t: 100, u: 1 });
  });

  test("does not block, and is not blocked by, a writer holding an open write transaction", () => {
    const d = tmp();
    const src = join(d, "live.db");
    const writer = liveDb(src);
    writer.exec("BEGIN IMMEDIATE");
    writer.exec("INSERT INTO t (v) VALUES ('uncommitted')");
    const t0 = performance.now();
    snapshotSqlite(src, join(d, "snap.db"));
    expect(performance.now() - t0).toBeLessThan(4500); // a blocked snapshot would wait busy_timeout (5 s)
    writer.exec("COMMIT"); // the writer was never blocked by the snapshot
    expect(tableCounts(join(d, "snap.db")).t).toBe(100); // the uncommitted row is not in it
  });

  test("never overwrites an existing file and refuses a missing source", () => {
    const d = tmp();
    const src = join(d, "live.db");
    liveDb(src);
    writeFileSync(join(d, "exists.db"), "x");
    expect(() => snapshotSqlite(src, join(d, "exists.db"))).toThrow(/exists/);
    expect(() => snapshotSqlite(join(d, "nope.db"), join(d, "out.db"))).toThrow();
    expect(() => snapshotSqlite(src, src)).toThrow();
  });

  test("refuses a destination with a stray -wal / -shm (a retry would replay an old WAL onto the copy)", () => {
    const d = tmp();
    const src = join(d, "live.db");
    liveDb(src);
    writeFileSync(join(d, "new.db-wal"), "stale");
    expect(() => snapshotSqlite(src, join(d, "new.db"))).toThrow(/-wal/);
    writeFileSync(join(d, "other.db-shm"), "stale");
    expect(() => snapshotSqlite(src, join(d, "other.db"))).toThrow(/-shm/);
  });

  test("integrityCheck reports a corrupt file", () => {
    const d = tmp();
    writeFileSync(join(d, "bad.db"), Buffer.concat([Buffer.from("SQLite format 3\u0000"), Buffer.alloc(4096, 7)]));
    expect(integrityCheck(join(d, "bad.db"))).not.toBe("ok");
  });
});
