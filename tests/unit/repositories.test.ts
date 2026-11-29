// Task 1.1 — Store repositories round-trip tests.
// Written BEFORE implementation (TDD: red → green).
//
// Each repo encapsulates ALL snake_case↔camelCase mapping for its table. These tests
// round-trip each repo against an in-memory DB (insert/read/update), so the mapping
// lives in exactly one place and is verified here.

import { describe, it, expect, beforeEach, afterEach } from "bun:test";
import type { Database } from "bun:sqlite";
import { openDb } from "../../src/store/db.ts";
import {
  symbolsRepo,
  settingsRepo,
  positionsRepo,
  dayStateRepo,
  lockoutRepo,
  idempotencyRepo,
  auditRepo,
  angelSessionRepo,
} from "../../src/store/repositories.ts";
import type { SymbolConfig } from "../../src/engine/types.ts";

const RELIANCE: SymbolConfig = {
  symbol: "RELIANCE",
  enabled: true,
  product: "MIS",
  qty: 10,
  slPct: 1,
  targetPct: 2,
  bandLowerPct: 0,
  bandUpperPct: 50,
  // Phase 4: read-back includes these (defaults), so the fixture pins them too so
  // .toEqual comparisons match. paperMode=false / paperSlippageTicks=1 mirror the schema.
  paperMode: false,
  paperSlippageTicks: 1,
  // Batch B: read-back includes the per-side switches (defaults long ON / short OFF), so the
  // fixture pins them too for the .toEqual round-trip.
  allowLong: true,
  allowShort: false,
};

describe("symbolsRepo", () => {
  let db: Database;
  beforeEach(() => (db = openDb(":memory:")));
  afterEach(() => db.close());

  it("upsert + get round-trips a SymbolConfig (camelCase ↔ snake_case)", () => {
    expect(symbolsRepo.get(db, "RELIANCE")).toBeUndefined();
    symbolsRepo.upsert(db, RELIANCE);
    expect(symbolsRepo.get(db, "RELIANCE")).toEqual(RELIANCE);
  });

  it("upsert overwrites an existing row", () => {
    symbolsRepo.upsert(db, RELIANCE);
    const updated: SymbolConfig = { ...RELIANCE, qty: 25, product: "CNC" };
    symbolsRepo.upsert(db, updated);
    expect(symbolsRepo.get(db, "RELIANCE")).toEqual(updated);
  });

  it("list returns all symbols; listEnabled filters disabled", () => {
    symbolsRepo.upsert(db, RELIANCE);
    symbolsRepo.upsert(db, { ...RELIANCE, symbol: "TCS", enabled: false });
    expect(symbolsRepo.list(db).map((s) => s.symbol).sort()).toEqual(["RELIANCE", "TCS"]);
    expect(symbolsRepo.listEnabled(db).map((s) => s.symbol)).toEqual(["RELIANCE"]);
  });

  it("setEnabled toggles the enabled flag", () => {
    symbolsRepo.upsert(db, RELIANCE);
    symbolsRepo.setEnabled(db, "RELIANCE", false);
    expect(symbolsRepo.get(db, "RELIANCE")!.enabled).toBe(false);
    symbolsRepo.setEnabled(db, "RELIANCE", true);
    expect(symbolsRepo.get(db, "RELIANCE")!.enabled).toBe(true);
  });
});

describe("settingsRepo", () => {
  let db: Database;
  beforeEach(() => {
    db = openDb(":memory:");
    // settings has no default row; seed the single id=1 row.
    db.query(
      `INSERT INTO settings (id, kill_switch, max_open_positions, max_daily_loss, total_capital, trading_start, trading_end, webhook_secret)
       VALUES (1, 0, 5, 0, 0, '09:15', '15:15', '')`,
    ).run();
  });
  afterEach(() => db.close());

  it("get reads the single settings row mapped to camelCase", () => {
    const s = settingsRepo.get(db);
    expect(s).toEqual({
      killSwitch: false,
      maxOpenPositions: 5,
      maxDailyLoss: 0,
      totalCapital: 0,
      tradingStart: "09:15",
      tradingEnd: "15:15",
      webhookSecret: "",
      // Phase 4 columns: schema default sets global_paper_mode=1 (fail-safe ON), and
      // paper_total_capital=0. An INSERT that omits them picks up these defaults.
      globalPaperMode: true,
      paperTotalCapital: 0,
      // R3b — end-of-day defaults (the trader's decision; a proposal).
      lastEntryTime: "14:55",
      squareOffTime: "15:00",
      futSquareOffTime: "15:10",
    });
  });

  it("update applies a partial and persists across reads", () => {
    settingsRepo.update(db, { killSwitch: true, totalCapital: 500000, webhookSecret: "sek" });
    const s = settingsRepo.get(db);
    expect(s.killSwitch).toBe(true);
    expect(s.totalCapital).toBe(500000);
    expect(s.webhookSecret).toBe("sek");
    // Untouched fields are preserved.
    expect(s.maxOpenPositions).toBe(5);
    expect(s.tradingStart).toBe("09:15");
  });

  it("update with an empty partial is a no-op (does not throw)", () => {
    expect(() => settingsRepo.update(db, {})).not.toThrow();
    expect(settingsRepo.get(db).maxOpenPositions).toBe(5);
  });
});

describe("positionsRepo", () => {
  let db: Database;
  beforeEach(() => (db = openDb(":memory:")));
  afterEach(() => db.close());

  it("insertOpen + getOpen round-trips an OpenPosition", () => {
    const openedAt = new Date("2026-05-23T04:00:00.000Z");
    positionsRepo.insertOpen(db, {
      symbol: "RELIANCE",
      qty: 10,
      entryPrice: 2500,
      slPrice: 2475,
      targetPrice: 2550,
      product: "MIS",
      openedAt,
      entryOrderId: "mock-1",
      slOrderId: "mock-2",
      targetOrderId: "mock-3",
    });

    const open = positionsRepo.getOpen(db);
    expect(open.length).toBe(1);
    expect(open[0]).toEqual({
      symbol: "RELIANCE",
      qty: 10,
      entryPrice: 2500,
      slPrice: 2475,
      targetPrice: 2550,
      product: "MIS",
      openedAt,
      side: "LONG", // Batch B: positions carry their side (default LONG)
    });
  });

  it("getOpenBySymbol returns only the matching open position", () => {
    positionsRepo.insertOpen(db, {
      symbol: "RELIANCE",
      qty: 10,
      entryPrice: 2500,
      slPrice: 2475,
      targetPrice: 2550,
      product: "MIS",
      openedAt: new Date("2026-05-23T04:00:00.000Z"),
      entryOrderId: "mock-1",
      slOrderId: "mock-2",
      targetOrderId: "mock-3",
    });
    expect(positionsRepo.getOpenBySymbol(db, "RELIANCE")).toBeDefined();
    expect(positionsRepo.getOpenBySymbol(db, "TCS")).toBeUndefined();
  });

  it("close marks the row closed and excludes it from getOpen", () => {
    const id = positionsRepo.insertOpen(db, {
      symbol: "RELIANCE",
      qty: 10,
      entryPrice: 2500,
      slPrice: 2475,
      targetPrice: 2550,
      product: "MIS",
      openedAt: new Date("2026-05-23T04:00:00.000Z"),
      entryOrderId: "mock-1",
      slOrderId: "mock-2",
      targetOrderId: "mock-3",
    });

    const closedAt = new Date("2026-05-23T06:00:00.000Z");
    positionsRepo.close(db, id, "target", 500, closedAt);

    expect(positionsRepo.getOpen(db).length).toBe(0);
    expect(positionsRepo.getOpenBySymbol(db, "RELIANCE")).toBeUndefined();

    const row = db
      .query<
        { status: string; exit_reason: string; pnl: number; closed_at: string },
        [number]
      >("SELECT status, exit_reason, pnl, closed_at FROM positions WHERE id = ?")
      .get(id);
    expect(row!.status).toBe("closed");
    expect(row!.exit_reason).toBe("target");
    expect(row!.pnl).toBe(500);
    expect(row!.closed_at).toBe(closedAt.toISOString());
  });
});

describe("dayStateRepo", () => {
  let db: Database;
  beforeEach(() => (db = openDb(":memory:")));
  afterEach(() => db.close());

  it("ensureToday inserts a default row when absent and is idempotent", () => {
    expect(dayStateRepo.get(db, "2026-05-23")).toBeUndefined();
    const s1 = dayStateRepo.ensureToday(db, "2026-05-23");
    expect(s1).toEqual({
      date: "2026-05-23",
      realizedPnl: 0,
      deployedCapital: 0,
      tradesCount: 0,
      halted: false,
      capitalConfirmed: false,
      stoppedOutToday: [],
      // Phase 4 paper-isolated counters — schema defaults are 0/false.
      paperRealizedPnl: 0,
      paperDeployedCapital: 0,
      paperTradesCount: 0,
      paperHalted: false,
    });
    // Calling again does not overwrite a row already mutated.
    dayStateRepo.update(db, "2026-05-23", { capitalConfirmed: true });
    const s2 = dayStateRepo.ensureToday(db, "2026-05-23");
    expect(s2.capitalConfirmed).toBe(true);
  });

  it("update applies a partial of flags + numbers", () => {
    dayStateRepo.ensureToday(db, "2026-05-23");
    dayStateRepo.update(db, "2026-05-23", {
      capitalConfirmed: true,
      halted: true,
      deployedCapital: 25000,
      realizedPnl: -1500,
      tradesCount: 3,
    });
    const s = dayStateRepo.get(db, "2026-05-23")!;
    expect(s.capitalConfirmed).toBe(true);
    expect(s.halted).toBe(true);
    expect(s.deployedCapital).toBe(25000);
    expect(s.realizedPnl).toBe(-1500);
    expect(s.tradesCount).toBe(3);
  });

  it("get reflects lockout symbols are NOT part of day_state (separate repo)", () => {
    // dayStateRepo.get does not populate stoppedOutToday — that comes from lockoutRepo.
    dayStateRepo.ensureToday(db, "2026-05-23");
    expect(dayStateRepo.get(db, "2026-05-23")!.stoppedOutToday).toEqual([]);
  });
});

describe("lockoutRepo", () => {
  let db: Database;
  beforeEach(() => (db = openDb(":memory:")));
  afterEach(() => db.close());

  it("add + listSymbols round-trips, dedups, and is date-scoped", () => {
    lockoutRepo.add(db, "2026-05-23", "RELIANCE");
    lockoutRepo.add(db, "2026-05-23", "TCS");
    lockoutRepo.add(db, "2026-05-23", "RELIANCE"); // dup → ignored by PK
    lockoutRepo.add(db, "2026-05-24", "INFY"); // other day

    expect(lockoutRepo.listSymbols(db, "2026-05-23").sort()).toEqual(["RELIANCE", "TCS"]);
    expect(lockoutRepo.listSymbols(db, "2026-05-24")).toEqual(["INFY"]);
    expect(lockoutRepo.listSymbols(db, "2026-05-25")).toEqual([]);
  });

  it("clear removes only the given day's lockouts", () => {
    lockoutRepo.add(db, "2026-05-23", "RELIANCE");
    lockoutRepo.add(db, "2026-05-24", "INFY");
    lockoutRepo.clear(db, "2026-05-23");
    expect(lockoutRepo.listSymbols(db, "2026-05-23")).toEqual([]);
    expect(lockoutRepo.listSymbols(db, "2026-05-24")).toEqual(["INFY"]);
  });
});

describe("idempotencyRepo", () => {
  let db: Database;
  beforeEach(() => (db = openDb(":memory:")));
  afterEach(() => db.close());

  it("tryInsert returns true the first time and false on a duplicate key", () => {
    expect(idempotencyRepo.tryInsert(db, "RELIANCE:BUY:1716450900")).toBe(true);
    expect(idempotencyRepo.tryInsert(db, "RELIANCE:BUY:1716450900")).toBe(false);
    // A different key is still newly insertable.
    expect(idempotencyRepo.tryInsert(db, "RELIANCE:BUY:1716450960")).toBe(true);
  });
});

describe("auditRepo", () => {
  let db: Database;
  beforeEach(() => (db = openDb(":memory:")));
  afterEach(() => db.close());

  it("append writes a row and getAll reads it back", () => {
    auditRepo.append(db, "webhook", '{"a":1}', null, null);
    auditRepo.append(db, "decision", '{"a":1}', "SKIP", "duplicate");

    const rows = auditRepo.getAll(db);
    expect(rows.length).toBe(2);
    expect(rows[0]!.type).toBe("webhook");
    expect(rows[1]!.type).toBe("decision");
    expect(rows[1]!.decision).toBe("SKIP");
    expect(rows[1]!.reason).toBe("duplicate");
    expect(rows[0]!.ts).toBeTruthy();
  });

  it("append tolerates omitted optional fields", () => {
    auditRepo.append(db, "error");
    const rows = auditRepo.getAll(db);
    expect(rows.length).toBe(1);
    expect(rows[0]!.type).toBe("error");
    expect(rows[0]!.payload).toBeNull();
  });
});

describe("angelSessionRepo", () => {
  let db: Database;
  beforeEach(() => (db = openDb(":memory:")));
  afterEach(() => db.close());

  it("returns undefined before any session is set", () => {
    expect(angelSessionRepo.get(db)).toBeUndefined();
  });

  it("set then get round-trips jwt + feed + generatedAt", () => {
    const session = {
      jwtToken: "jwt-abc",
      feedToken: "feed-123",
      generatedAt: "2026-05-23T03:45:00.000Z",
    };
    angelSessionRepo.set(db, session);
    expect(angelSessionRepo.get(db)).toEqual(session);
  });

  it("set upserts the single row (id=1) with fresh tokens", () => {
    angelSessionRepo.set(db, { jwtToken: "old", feedToken: "oldf", generatedAt: "t1" });
    angelSessionRepo.set(db, { jwtToken: "new", feedToken: "newf", generatedAt: "t2" });
    expect(angelSessionRepo.get(db)).toEqual({ jwtToken: "new", feedToken: "newf", generatedAt: "t2" });
    const count = db.query<{ n: number }, []>("SELECT COUNT(*) AS n FROM angel_session").get();
    expect(count!.n).toBe(1);
  });

  it("clear removes the session", () => {
    angelSessionRepo.set(db, { jwtToken: "j", feedToken: "f", generatedAt: "t" });
    angelSessionRepo.clear(db);
    expect(angelSessionRepo.get(db)).toBeUndefined();
  });
});
