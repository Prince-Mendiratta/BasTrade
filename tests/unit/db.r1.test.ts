// Wave 2 R1a — additive migrations on an OLD on-disk DB (written BEFORE implementation).
//
// F1: positions gain the contract snapshot columns (inst_*), paper_orders gain exchange +
// symboltoken. Old rows keep NULLs (legacy: follow-ups re-resolve by symbol as before); the
// migration is idempotent and never rewrites an existing row.

import { describe, it, expect, beforeEach, afterEach } from "bun:test";
import { Database } from "bun:sqlite";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { openDb } from "../../src/store/db.ts";
import { positionsRepo } from "../../src/store/repositories.ts";

const INST_COLS = [
  "inst_kind",
  "inst_underlying",
  "inst_exchange",
  "inst_token",
  "inst_tradingsymbol",
  "inst_expiry",
  "inst_lot_size",
  "inst_tick_size",
];

describe("openDb — R1a instrument identity migration", () => {
  let dir: string;
  let dbPath: string;
  let db: Database | undefined;

  beforeEach(() => {
    dir = mkdtempSync(join(tmpdir(), "bastrade-db-r1-"));
    dbPath = join(dir, "bastrade.sqlite");
  });
  afterEach(() => {
    db?.close();
    db = undefined;
    rmSync(dir, { recursive: true, force: true });
  });

  function seedOldShape(): void {
    const old = new Database(dbPath);
    old.exec(
      `CREATE TABLE positions (
         id INTEGER PRIMARY KEY AUTOINCREMENT, symbol TEXT NOT NULL, qty INTEGER NOT NULL,
         entry_price REAL, entry_order_id TEXT, sl_order_id TEXT, target_order_id TEXT,
         status TEXT NOT NULL DEFAULT 'open', opened_at TEXT, closed_at TEXT, exit_reason TEXT, pnl REAL
       );
       CREATE TABLE paper_orders (
         id TEXT PRIMARY KEY, symbol TEXT NOT NULL, side TEXT NOT NULL, qty INTEGER NOT NULL,
         type TEXT NOT NULL, product TEXT NOT NULL, trigger_price REAL, limit_price REAL,
         status TEXT NOT NULL DEFAULT 'open', fill_price REAL, placed_at TEXT NOT NULL,
         filled_at TEXT, mode_at_place TEXT NOT NULL DEFAULT 'paper'
       );
       INSERT INTO positions (symbol, qty, entry_price, entry_order_id, status, opened_at)
         VALUES ('RELIANCE', 10, 2500, 'OLD-1', 'pending', '2026-05-22T04:00:00.000Z');
       INSERT INTO paper_orders (id, symbol, side, qty, type, product, placed_at)
         VALUES ('paper-old', 'RELIANCE', 'BUY', 10, 'MARKET', 'MIS', '2026-05-22T04:00:00.000Z');`,
    );
    old.close();
  }

  const cols = (t: string): string[] =>
    db!.query<{ name: string }, []>(`PRAGMA table_info(${t})`).all().map((r) => r.name);

  it("adds the snapshot columns to positions and the key columns to paper_orders", () => {
    seedOldShape();
    db = openDb(dbPath);
    for (const c of INST_COLS) expect(cols("positions")).toContain(c);
    expect(cols("paper_orders")).toEqual(expect.arrayContaining(["exchange", "symboltoken"]));
  });

  it("leaves old rows' snapshot NULL (legacy follow-ups) and is idempotent", () => {
    seedOldShape();
    db = openDb(dbPath);
    expect(positionsRepo.getByEntryOrderId(db, "OLD-1")!.instrument).toBeNull();
    db.close();
    db = openDb(dbPath);
    for (const c of INST_COLS) expect(cols("positions").filter((x) => x === c)).toHaveLength(1);
    expect(positionsRepo.getByEntryOrderId(db, "OLD-1")!.symbol).toBe("RELIANCE");
  });

  it("creates the orders intent table (unique ordertag) and adds paper_orders.ordertag", () => {
    seedOldShape();
    db = openDb(dbPath);
    expect(cols("orders")).toEqual(
      expect.arrayContaining([
        "id", "position_id", "role", "attempt", "ordertag", "mode", "symbol", "inst_exchange", "inst_token",
        "side", "position_side", "qty", "kind", "product", "trigger_price", "limit_price", "state",
        "broker_order_id", "error", "resolved_via", "trace_id", "created_at", "updated_at",
      ]),
    );
    expect(cols("paper_orders")).toContain("ordertag");
    const idx = db.query<{ name: string; unique: number }, []>("PRAGMA index_list(orders)").all();
    expect(idx.find((i) => i.name === "idx_orders_ordertag")?.unique).toBe(1);
    // Re-open: idempotent.
    db.close();
    db = openDb(dbPath);
    expect(cols("paper_orders").filter((c) => c === "ordertag")).toHaveLength(1);
  });
});
