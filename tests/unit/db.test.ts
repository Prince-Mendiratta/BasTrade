// Task 0.2 — SQLite store initialization test
// Verifies that openDb() creates an in-memory DB with all 8 schema tables applied.
// Also covers the additive-column migration (regression test for the "no such column"
// trap on an existing on-disk DB whose positions table predates the new columns).

import { describe, it, expect, beforeEach, afterEach } from "bun:test";
import { Database } from "bun:sqlite";
import { mkdtempSync, rmSync } from "fs";
import { tmpdir } from "os";
import { join } from "path";
import { openDb } from "../../src/store/db.ts";
import { positionsRepo } from "../../src/store/repositories.ts";

const EXPECTED_TABLES = [
  "symbols",
  "settings",
  "positions",
  "day_state",
  "day_lockout",
  "idempotency",
  "audit_log",
  "angel_session",
];

describe("openDb", () => {
  let db: Database | undefined;

  afterEach(() => db?.close());

  it("creates all 8 schema tables in an in-memory database", () => {
    db = openDb(":memory:");

    // Exclude internal SQLite tables (e.g. sqlite_sequence created by AUTOINCREMENT).
    const rows = db
      .query<{ name: string }, []>(
        "SELECT name FROM sqlite_master WHERE type='table' AND name NOT LIKE 'sqlite_%' ORDER BY name"
      )
      .all();

    const tableNames = rows.map((r) => r.name).sort();
    const expectedSorted = [...EXPECTED_TABLES].sort();

    expect(tableNames).toEqual(expectedSorted);
  });
});

describe("openDb — additive column migration on an existing on-disk DB", () => {
  let dir: string;
  let dbPath: string;
  let db: Database | undefined;

  beforeEach(() => {
    // Use a real on-disk file: a fresh ":memory:" connection can never reproduce the
    // "old shape" trap, which only bites when an existing DB is re-opened.
    dir = mkdtempSync(join(tmpdir(), "bastrade-db-"));
    dbPath = join(dir, "bastrade.sqlite");
  });

  afterEach(() => {
    db?.close();
    db = undefined;
    rmSync(dir, { recursive: true, force: true });
  });

  it("adds product/sl_price/target_price to an OLD positions table, and insertOpen works", () => {
    // 1. Simulate a pre-migration DB: a positions table WITHOUT the new columns.
    const old = new Database(dbPath);
    old.exec(
      `CREATE TABLE positions (
         id              INTEGER PRIMARY KEY AUTOINCREMENT,
         symbol          TEXT NOT NULL,
         qty             INTEGER NOT NULL,
         entry_price     REAL,
         entry_order_id  TEXT,
         sl_order_id     TEXT,
         target_order_id TEXT,
         status          TEXT NOT NULL DEFAULT 'open',
         opened_at       TEXT,
         closed_at       TEXT,
         exit_reason     TEXT,
         pnl             REAL
       )`,
    );
    const before = old
      .query<{ name: string }, []>("PRAGMA table_info(positions)")
      .all()
      .map((r) => r.name);
    expect(before).not.toContain("product");
    expect(before).not.toContain("sl_price");
    expect(before).not.toContain("target_price");
    old.close();

    // 2. Re-open through openDb → migration must add the missing columns.
    db = openDb(dbPath);
    const after = db
      .query<{ name: string }, []>("PRAGMA table_info(positions)")
      .all()
      .map((r) => r.name);
    expect(after).toContain("product");
    expect(after).toContain("sl_price");
    expect(after).toContain("target_price");

    // 3. The real regression: insertOpen (the live order path) must now succeed.
    const id = positionsRepo.insertOpen(db, {
      symbol: "RELIANCE",
      qty: 10,
      product: "MIS",
      entryPrice: 2500,
      slPrice: 2475,
      targetPrice: 2550,
      openedAt: new Date("2026-05-23T04:30:00.000Z"),
      entryOrderId: "mock-1",
      slOrderId: "mock-2",
      targetOrderId: "mock-3",
    });
    expect(id).toBeGreaterThan(0);
    expect(positionsRepo.getOpen(db).length).toBe(1);
  });
});
