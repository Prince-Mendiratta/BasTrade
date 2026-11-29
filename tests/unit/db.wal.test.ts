// Wave 2 R1b item 0 — SQLite durability + latency (pulled forward from R2), written BEFORE the change.
//
// A file-backed DB opens in WAL mode with synchronous=FULL and a busy_timeout, so a commit no
// longer rewrites a rollback journal and a concurrent reader/writer waits instead of failing
// with SQLITE_BUSY. ":memory:" keeps its in-memory journal. closeDb() checkpoints the WAL into
// the main file (graceful shutdown) so a plain copy of bastrade.db is complete afterwards.

import { describe, it, expect, beforeEach, afterEach } from "bun:test";
import { Database } from "bun:sqlite";
import { existsSync, mkdtempSync, rmSync, statSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { BUSY_TIMEOUT_MS, closeDb, openDb } from "../../src/store/db.ts";

let dir: string;
let path: string;
beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), "bastrade-wal-"));
  path = join(dir, "bastrade.db");
});
afterEach(() => rmSync(dir, { recursive: true, force: true }));

const pragma = (db: Database, p: string): unknown => Object.values(db.query(`PRAGMA ${p}`).get() as object)[0];

describe("openDb — durability pragmas", () => {
  it("a file DB is WAL + synchronous FULL + busy_timeout", () => {
    const db = openDb(path);
    expect(String(pragma(db, "journal_mode")).toLowerCase()).toBe("wal");
    expect(pragma(db, "synchronous")).toBe(2); // FULL
    expect(pragma(db, "busy_timeout")).toBe(BUSY_TIMEOUT_MS);
    expect(BUSY_TIMEOUT_MS).toBeGreaterThanOrEqual(5000);
    closeDb(db);
  });

  it("an old rollback-journal DB is converted on open, idempotently, without touching its rows", () => {
    const old = new Database(path);
    old.exec("CREATE TABLE positions (id INTEGER PRIMARY KEY AUTOINCREMENT, symbol TEXT NOT NULL, qty INTEGER NOT NULL, entry_order_id TEXT, sl_order_id TEXT, target_order_id TEXT, status TEXT NOT NULL DEFAULT 'open'); INSERT INTO positions (symbol, qty) VALUES ('RELIANCE', 10);");
    expect(String(pragma(old, "journal_mode")).toLowerCase()).toBe("delete");
    old.close();
    for (let i = 0; i < 2; i++) {
      const db = openDb(path);
      expect(String(pragma(db, "journal_mode")).toLowerCase()).toBe("wal");
      expect(db.query<{ n: number }, []>("SELECT COUNT(*) n FROM positions").get()!.n).toBe(1);
      closeDb(db);
    }
  });

  it("':memory:' keeps the in-memory journal (tests stay fast)", () => {
    const db = openDb(":memory:");
    expect(String(pragma(db, "journal_mode")).toLowerCase()).toBe("memory");
    expect(pragma(db, "busy_timeout")).toBe(BUSY_TIMEOUT_MS);
    db.close();
  });

  it("closeDb checkpoints the WAL into the main file (a plain copy is then complete)", () => {
    const db = openDb(path);
    db.exec("INSERT INTO settings (id) VALUES (1)");
    closeDb(db);
    // After a TRUNCATE checkpoint the -wal file is gone or empty.
    const wal = `${path}-wal`;
    expect(!existsSync(wal) || statSync(wal).size === 0).toBe(true);
    const ro = new Database(path, { readonly: true });
    expect(ro.query<{ n: number }, []>("SELECT COUNT(*) n FROM settings").get()!.n).toBe(1);
    ro.close();
  });

  it("a second connection waits on a write lock instead of failing immediately (busy_timeout)", () => {
    const a = openDb(path);
    const b = openDb(path);
    a.exec("BEGIN IMMEDIATE");
    const t0 = performance.now();
    b.exec("PRAGMA busy_timeout = 150"); // keep the test quick; the point is it WAITS
    expect(() => b.exec("INSERT INTO settings (id) VALUES (1)")).toThrow();
    expect(performance.now() - t0).toBeGreaterThanOrEqual(100);
    a.exec("ROLLBACK");
    closeDb(b);
    closeDb(a);
  });
});
