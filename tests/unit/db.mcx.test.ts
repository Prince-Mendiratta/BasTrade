// MCX M1 — the snapshot's quantity unit and point value on positions (03 §3.9). Written BEFORE the code.
//
// positions gain inst_qty_unit / inst_point_value. Nullable, no default: NULL = "units" / 1, which is
// what every existing EQ and NFO row is — the migration rewrites no row, and an existing NFO row reads
// back exactly as before (no new keys on its snapshot).

import { describe, it, expect, beforeEach, afterEach } from "bun:test";
import { Database } from "bun:sqlite";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { openDb } from "../../src/store/db.ts";
import { positionsRepo } from "../../src/store/repositories.ts";

describe("openDb — MCX M1 snapshot columns", () => {
  let dir: string;
  let dbPath: string;
  let db: Database | undefined;

  beforeEach(() => {
    dir = mkdtempSync(join(tmpdir(), "bastrade-db-mcx-"));
    dbPath = join(dir, "bastrade.sqlite");
  });
  afterEach(() => {
    db?.close();
    db = undefined;
    rmSync(dir, { recursive: true, force: true });
  });

  const cols = (d: Database) => d.query<{ name: string; type: string; dflt_value: unknown; notnull: number }, []>("PRAGMA table_info(positions)").all();

  it("a fresh DB has both columns, nullable with no default", () => {
    db = openDb(":memory:");
    const c = cols(db);
    expect(c.find((x) => x.name === "inst_qty_unit")).toMatchObject({ type: "TEXT", dflt_value: null, notnull: 0 });
    expect(c.find((x) => x.name === "inst_point_value")).toMatchObject({ type: "REAL", dflt_value: null, notnull: 0 });
  });

  it("an existing DB gains them; its NFO row keeps NULLs and reads back unchanged (units / 1)", () => {
    db = openDb(dbPath);
    db.exec("ALTER TABLE positions DROP COLUMN inst_qty_unit");
    db.exec("ALTER TABLE positions DROP COLUMN inst_point_value");
    db.query(
      `INSERT INTO positions (symbol, qty, product, status, mode, entry_order_id, inst_kind, inst_underlying, inst_exchange, inst_token, inst_tradingsymbol, inst_expiry, inst_lot_size, inst_tick_size)
       VALUES ('NIFTY1!', 65, 'MIS', 'pending', 'live', 'E1', 'FUT', 'NIFTY', 'NFO', '58875', 'NIFTY29DEC26FUT', '2026-12-29', 65, 0.1)`,
    ).run();
    db.close();
    db = openDb(dbPath);
    expect(cols(db).map((c) => c.name)).toEqual(expect.arrayContaining(["inst_qty_unit", "inst_point_value"]));
    const raw = db.query<{ u: string | null; v: number | null }, []>("SELECT inst_qty_unit AS u, inst_point_value AS v FROM positions").get()!;
    expect(raw).toEqual({ u: null, v: null });
    expect(positionsRepo.getById(db, 1)!.instrument).toEqual({
      kind: "FUT", underlying: "NIFTY", exchange: "NFO", token: "58875", tradingsymbol: "NIFTY29DEC26FUT", expiry: "2026-12-29", lotSize: 65, tickSize: 0.1,
    });
    // Idempotent.
    db.close();
    db = openDb(dbPath);
    expect(cols(db).filter((c) => c.name === "inst_point_value")).toHaveLength(1);
  });
});
