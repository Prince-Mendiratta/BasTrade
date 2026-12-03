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
  // Phase 4 / Batch I.1 — PaperBroker's own order book.
  "paper_orders",
  // v2 Batch A — append-only high-resolution trace events.
  "trace_events",
  // Wave 2 R1a — write-ahead order intents.
  "orders",
  // Wave 2 R2 — the durable alert inbox.
  "alert_inbox",
  // Wave 2 R3b — the end-of-day square-off's run-once record.
  "eod_run",
  // Wave 2 R4 — the notifier's cursor + delivered-at keys, and the health write probe.
  "notify_state",
  "notify_sent",
  "health_probe",
  // MCX M1 — a lane's segment halted for the IST day (a close of unknown P&L, missing MCX point value).
  "segment_halt",
];

describe("openDb", () => {
  let db: Database | undefined;

  afterEach(() => db?.close());

  it("creates all schema tables in an in-memory database", () => {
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

  it("adds product/sl_price/target_price/sl_pct/target_pct to an OLD positions table, and insertOpen works", () => {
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
    expect(after).toContain("sl_pct");
    expect(after).toContain("target_pct");

    // The order-id uniqueness indexes were (re)created after the columns were ensured.
    const indexes = db
      .query<{ name: string }, []>("PRAGMA index_list(positions)")
      .all()
      .map((r) => r.name);
    // R1 review: plain lookup indexes (a duplicate id must never make an ack throw).
    expect(indexes).toContain("idx_positions_entry_order_id_lookup");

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

describe("positions order-id uniqueness (M5)", () => {
  let db: Database | undefined;
  afterEach(() => db?.close());

  it("R1 review: a duplicate entry_order_id is NOT a throw (an ack must never fail to record); it is index-backed", () => {
    db = openDb(":memory:");
    db.query(
      "INSERT INTO positions (symbol, qty, product, entry_order_id, status) VALUES ('RELIANCE', 10, 'MIS', 'broker-1', 'pending')",
    ).run();
    // Was a UNIQUE index (a loud failure) — but a throw AFTER the broker acknowledged an order left
    // the leg live and untracked. Duplicates are now P1-audited where ids are recorded.
    expect(() =>
      db!
        .query(
          "INSERT INTO positions (symbol, qty, product, entry_order_id, status) VALUES ('RELIANCE', 10, 'MIS', 'broker-1', 'pending')",
        )
        .run(),
    ).not.toThrow();
    const plan = db.query<{ detail: string }, []>("EXPLAIN QUERY PLAN SELECT * FROM positions WHERE entry_order_id = 'broker-1'").all();
    expect(plan.some((r) => r.detail.includes("idx_positions_entry_order_id_lookup"))).toBe(true);
  });

  it("multiple NULL order ids are allowed (partial index): closed rows without ids coexist", () => {
    db = openDb(":memory:");
    // Two rows with NULL sl_order_id must NOT collide (the index is WHERE ... NOT NULL).
    db.query("INSERT INTO positions (symbol, qty, product, status) VALUES ('A', 1, 'MIS', 'closed')").run();
    db.query("INSERT INTO positions (symbol, qty, product, status) VALUES ('B', 1, 'MIS', 'closed')").run();
    expect(
      db.query<{ n: number }, []>("SELECT COUNT(*) AS n FROM positions").get()!.n,
    ).toBe(2);
  });
});

describe("openDb — v2 observability migration (Batch A)", () => {
  let dir: string;
  let dbPath: string;
  let db: Database | undefined;

  beforeEach(() => {
    dir = mkdtempSync(join(tmpdir(), "bastrade-db-obs-"));
    dbPath = join(dir, "bastrade.sqlite");
  });
  afterEach(() => {
    db?.close();
    db = undefined;
    rmSync(dir, { recursive: true, force: true });
  });

  it("adds positions.trace_id + audit_log.trace_id to OLD tables, creates trace_events + indexes", () => {
    const old = new Database(dbPath);
    old.exec(
      `CREATE TABLE positions (
         id INTEGER PRIMARY KEY AUTOINCREMENT, symbol TEXT NOT NULL, qty INTEGER NOT NULL,
         entry_price REAL, entry_order_id TEXT, sl_order_id TEXT, target_order_id TEXT,
         status TEXT NOT NULL DEFAULT 'open', opened_at TEXT, closed_at TEXT, exit_reason TEXT, pnl REAL
       );
       CREATE TABLE audit_log (
         id INTEGER PRIMARY KEY AUTOINCREMENT, ts TEXT NOT NULL, type TEXT NOT NULL,
         payload TEXT, decision TEXT, reason TEXT
       );`,
    );
    old.close();

    db = openDb(dbPath);
    const cols = (t: string) =>
      db!.query<{ name: string }, []>(`PRAGMA table_info(${t})`).all().map((r) => r.name);
    const idx = (t: string) =>
      db!.query<{ name: string }, []>(`PRAGMA index_list(${t})`).all().map((r) => r.name);

    expect(cols("positions")).toContain("trace_id");
    expect(cols("audit_log")).toContain("trace_id");
    expect(cols("trace_events")).toEqual(["id", "trace_id", "seq", "stage", "ts_us", "dur_us", "attrs"]);
    expect(idx("positions")).toContain("idx_positions_trace_id");
    expect(idx("audit_log")).toContain("idx_audit_log_trace_id");
    expect(idx("trace_events")).toEqual(
      expect.arrayContaining(["idx_trace_events_trace", "idx_trace_events_stage_ts", "idx_trace_events_ts"]),
    );
    // Re-opening is a no-op (idempotent migration).
    db.close();
    db = openDb(dbPath);
    expect(cols("positions").filter((c) => c === "trace_id").length).toBe(1);
  });
});
