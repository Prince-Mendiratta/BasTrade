// Task 0.2 — SQLite store initialization test
// Verifies that openDb() creates an in-memory DB with all 8 schema tables applied.

import { describe, it, expect, afterEach } from "bun:test";
import type { Database } from "bun:sqlite";
import { openDb } from "../../src/store/db.ts";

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
