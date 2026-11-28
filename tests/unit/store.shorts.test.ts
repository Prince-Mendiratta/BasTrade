// Batch B (v2) — data model for shorts: positions.side + symbols.allow_long/allow_short.
// Written BEFORE implementation (TDD: red → green).
//
//   • A fresh DB has the columns with fail-safe defaults (side 'LONG', allow_long 1, allow_short 0).
//   • An OLD on-disk DB (pre-shorts shape) gains them via the additive migration: existing
//     positions read back as LONG, existing symbols as long-on / short-off.
//   • Repos round-trip side and the two switches (camelCase ↔ snake_case).

import { describe, it, expect, beforeEach, afterEach } from "bun:test";
import { Database } from "bun:sqlite";
import { mkdtempSync, rmSync } from "fs";
import { tmpdir } from "os";
import { join } from "path";
import { openDb } from "../../src/store/db.ts";
import { positionsRepo, symbolsRepo } from "../../src/store/repositories.ts";
import type { SymbolConfig } from "../../src/engine/types.ts";

const CFG: SymbolConfig = {
  symbol: "RELIANCE",
  enabled: true,
  product: "MIS",
  qty: 10,
  slPct: 1,
  targetPct: 2,
  bandLowerPct: 0,
  bandUpperPct: 50,
};

function cols(db: Database, table: string): Map<string, { dflt: string | null; notnull: number }> {
  const rows = db
    .query<{ name: string; dflt_value: string | null; notnull: number }, []>(`PRAGMA table_info(${table})`)
    .all();
  return new Map(rows.map((r) => [r.name, { dflt: r.dflt_value, notnull: r.notnull }]));
}

describe("schema — shorts columns on a fresh DB", () => {
  let db: Database;
  beforeEach(() => (db = openDb(":memory:")));
  afterEach(() => db.close());

  it("positions.side defaults to 'LONG'; symbols.allow_long=1 / allow_short=0", () => {
    expect(cols(db, "positions").get("side")).toEqual({ dflt: "'LONG'", notnull: 1 });
    expect(cols(db, "symbols").get("allow_long")).toEqual({ dflt: "1", notnull: 1 });
    expect(cols(db, "symbols").get("allow_short")).toEqual({ dflt: "0", notnull: 1 });
  });
});

describe("migration — an old on-disk DB gains the shorts columns additively", () => {
  let dir: string;
  let path: string;
  let db: Database | undefined;

  beforeEach(() => {
    dir = mkdtempSync(join(tmpdir(), "bastrade-shorts-"));
    path = join(dir, "old.sqlite");
    // A pre-shorts shape: positions + symbols WITHOUT the new columns, with a live row each.
    const old = new Database(path);
    old.exec(`
      CREATE TABLE symbols (symbol TEXT PRIMARY KEY, enabled INTEGER NOT NULL DEFAULT 1,
        product TEXT NOT NULL DEFAULT 'MIS', qty INTEGER NOT NULL, sl_pct REAL NOT NULL DEFAULT 1.0,
        target_pct REAL NOT NULL DEFAULT 2.0, band_lower_pct REAL NOT NULL DEFAULT 0.0,
        band_upper_pct REAL NOT NULL DEFAULT 50.0);
      INSERT INTO symbols (symbol, qty) VALUES ('RELIANCE', 10);
      CREATE TABLE positions (id INTEGER PRIMARY KEY AUTOINCREMENT, symbol TEXT NOT NULL,
        qty INTEGER NOT NULL, entry_price REAL, entry_order_id TEXT, sl_order_id TEXT,
        target_order_id TEXT, status TEXT NOT NULL DEFAULT 'open',
        opened_at TEXT, closed_at TEXT, exit_reason TEXT, pnl REAL);
      INSERT INTO positions (symbol, qty, entry_price, status, opened_at, exit_reason, pnl, closed_at)
        VALUES ('RELIANCE', 10, 2500, 'closed', '2026-05-22T04:30:00.000Z', 'target', 500, '2026-05-22T05:00:00.000Z');
    `);
    old.close();
  });
  afterEach(() => {
    db?.close();
    rmSync(dir, { recursive: true, force: true });
  });

  it("existing symbols read back long-on / short-off; existing positions read back LONG", () => {
    db = openDb(path);
    const cfg = symbolsRepo.get(db, "RELIANCE")!;
    expect(cfg.allowLong).toBe(true);
    expect(cfg.allowShort).toBe(false);
    const closed = positionsRepo.getRecentClosed(db, 10);
    expect(closed[0]!.side).toBe("LONG");
  });

  it("is idempotent (re-opening the migrated DB is a no-op)", () => {
    openDb(path).close();
    db = openDb(path);
    expect(cols(db, "positions").has("side")).toBe(true);
  });
});

describe("symbolsRepo — allowLong / allowShort", () => {
  let db: Database;
  beforeEach(() => (db = openDb(":memory:")));
  afterEach(() => db.close());

  it("a config without the switches is stored long-on / short-off (fail-safe defaults)", () => {
    symbolsRepo.upsert(db, CFG);
    const got = symbolsRepo.get(db, "RELIANCE")!;
    expect(got.allowLong).toBe(true);
    expect(got.allowShort).toBe(false);
  });

  it("round-trips explicit switches", () => {
    symbolsRepo.upsert(db, { ...CFG, allowLong: false, allowShort: true });
    const got = symbolsRepo.get(db, "RELIANCE")!;
    expect(got.allowLong).toBe(false);
    expect(got.allowShort).toBe(true);
  });

  it("setSides updates only the switches given", () => {
    symbolsRepo.upsert(db, CFG);
    symbolsRepo.setSides(db, "RELIANCE", { allowShort: true });
    expect(symbolsRepo.get(db, "RELIANCE")!).toMatchObject({ allowLong: true, allowShort: true });
    symbolsRepo.setSides(db, "RELIANCE", { allowLong: false });
    expect(symbolsRepo.get(db, "RELIANCE")!).toMatchObject({ allowLong: false, allowShort: true });
  });
});

describe("positionsRepo — side", () => {
  let db: Database;
  beforeEach(() => (db = openDb(":memory:")));
  afterEach(() => db.close());

  it("insertPending without a side stores LONG", () => {
    const id = positionsRepo.insertPending(db, {
      symbol: "RELIANCE",
      qty: 10,
      product: "MIS",
      entryOrderId: "e-1",
      slPct: 1,
      targetPct: 2,
    });
    expect(positionsRepo.getByEntryOrderId(db, "e-1")!.side).toBe("LONG");
    expect(id).toBeGreaterThan(0);
  });

  it("a SHORT pending row round-trips through the record, active and closed views", () => {
    const id = positionsRepo.insertPending(db, {
      symbol: "RELIANCE",
      qty: 10,
      product: "MIS",
      entryOrderId: "e-2",
      slPct: 1,
      targetPct: 2,
      side: "SHORT",
    });
    expect(positionsRepo.getByEntryOrderId(db, "e-2")!.side).toBe("SHORT");
    expect(positionsRepo.getActive(db)[0]!.side).toBe("SHORT"); // pending view

    positionsRepo.promoteToOpen(db, id, {
      entryPrice: 2500,
      slPrice: 2525,
      targetPrice: 2450,
      slOrderId: "s-2",
      targetOrderId: "t-2",
      openedAt: new Date("2026-05-23T04:30:00.000Z"),
    });
    expect(positionsRepo.getActive(db)[0]!.side).toBe("SHORT"); // open view
    expect(positionsRepo.getOpen(db)[0]!.side).toBe("SHORT");
    expect(positionsRepo.getOpenByProtectiveOrderId(db, "s-2")!.side).toBe("SHORT");

    positionsRepo.close(db, id, "target", 500, new Date("2026-05-23T05:00:00.000Z"));
    expect(positionsRepo.getRecentClosed(db, 5)[0]!.side).toBe("SHORT");
  });

  it("insertOpen accepts a side (default LONG)", () => {
    positionsRepo.insertOpen(db, {
      symbol: "TCS",
      qty: 1,
      entryPrice: 100,
      slPrice: 101,
      targetPrice: 98,
      product: "MIS",
      openedAt: new Date("2026-05-23T04:30:00.000Z"),
      entryOrderId: "e-3",
      slOrderId: "s-3",
      targetOrderId: "t-3",
      side: "SHORT",
    });
    expect(positionsRepo.getOpenBySymbol(db, "TCS")!.side).toBe("SHORT");
  });
});
