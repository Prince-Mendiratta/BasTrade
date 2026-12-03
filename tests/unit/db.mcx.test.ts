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
import { GOLDM_JAN } from "../helpers/mcx.ts";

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

  it("the boot backfill of a missing capital charge takes the point value: NFO qty × entry (unchanged), GOLDM × 0.1, unknown MCX stays NULL (→ fail closed)", () => {
    db = openDb(dbPath);
    const ins = db.query(
      `INSERT INTO positions (symbol, qty, product, status, mode, entry_price, opened_at, inst_kind, inst_underlying, inst_exchange, inst_token, inst_tradingsymbol, inst_expiry, inst_lot_size, inst_tick_size, inst_qty_unit, inst_point_value, capital_charge)
       VALUES (?, ?, 'MIS', 'open', 'live', ?, '2026-12-04T04:00:00.000Z', 'FUT', ?, ?, ?, ?, '2027-01-05', ?, 1, ?, ?, NULL)`,
    );
    ins.run("NIFTY1!", 65, 25_700, "NIFTY", "NFO", "58875", "NIFTY29DEC26FUT", 65, null, null);
    ins.run("MCX:GOLDM1!", 100, 130_000, "GOLDM", "MCX", "578779", "GOLDM05JAN27FUT", 100, "units", 0.1);
    ins.run("MCX:GOLDM2!", 100, 130_000, "GOLDM", "MCX", "578780", "GOLDM05FEB27FUT", 100, null, null);
    db.close();
    db = openDb(dbPath); // the backfill runs at every boot
    const charge = (sym: string) => db!.query<{ c: number | null }, [string]>("SELECT capital_charge AS c FROM positions WHERE symbol = ?").get(sym)!.c;
    expect(charge("NIFTY1!")).toBe(65 * 25_700);
    expect(charge("MCX:GOLDM1!")).toBe(1_300_000); // 100 × 1,30,000 × 0.1 — not ₹1.3 crore
    expect(charge("MCX:GOLDM2!")).toBeNull(); // unknown value: never × 1
    expect(positionsRepo.deployedCapital(db, "live")).toBe(Number.POSITIVE_INFINITY); // …so the lane fails closed
  });
});

describe("insertPending — FAIL-SAFE at the write", () => {
  it("refuses a snapshot whose point value is unknown (an MCX one without its pair, or one marked unusable); NFO / EQ unchanged", () => {
    const db = openDb(":memory:");
    const pending = (instrument: Parameters<typeof positionsRepo.insertPending>[1]["instrument"]) =>
      positionsRepo.insertPending(db, { symbol: "X", qty: 100, product: "MIS", entryOrderId: null, slPct: 1, targetPct: 2, mode: "paper", ...(instrument ? { instrument } : {}) });
    const { pointValue: _pv, ...noPv } = GOLDM_JAN;
    const { qtyUnit: _qu, ...noUnit } = GOLDM_JAN;
    expect(() => pending(noPv)).toThrow(/point value/);
    expect(() => pending(noUnit)).toThrow(/point value/);
    expect(() => pending({ ...GOLDM_JAN, pointValue: null })).toThrow(/point value/);
    expect(() => pending({ ...GOLDM_JAN, pointValue: 0 })).toThrow(/point value/);
    expect(db.query<{ n: number }, []>("SELECT COUNT(*) AS n FROM positions").get()!.n).toBe(0);
    expect(pending(GOLDM_JAN)).toBeGreaterThan(0);
    expect(pending({ kind: "FUT", underlying: "NIFTY", exchange: "NFO", token: "58875", tradingsymbol: "NIFTY29DEC26FUT", expiry: "2026-12-29", lotSize: 65, tickSize: 0.1 })).toBeGreaterThan(0);
    expect(pending({ kind: "EQ", underlying: "X", exchange: "NSE", token: "1", tradingsymbol: "X-EQ", lotSize: 1, tickSize: 0.05 })).toBeGreaterThan(0);
    expect(pending(undefined)).toBeGreaterThan(0);
    db.close();
  });
});
