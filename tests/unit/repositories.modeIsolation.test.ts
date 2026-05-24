// Task I.1 — Mode isolation + paper_orders + strategy_id round-trips.
//
// Verifies the additive schema changes that enable the paper-trading lane:
//   • positions.mode (paper|live, default 'live') + positions.strategy_id (nullable)
//   • symbols.paper_mode + symbols.paper_slippage_ticks
//   • settings.global_paper_mode (DEFAULT 1 — fail-safe) + settings.paper_total_capital
//   • day_state.paper_realized_pnl / paper_deployed_capital / paper_trades_count / paper_halted
//   • new table paper_orders with insert / listOpen / markFilled / markCancelled / getById
//
// All tests hermetic against an in-memory DB. The migration test exercises the same shape
// as docs/db migration tests do for the older columns: take an OLD on-disk DB missing the
// new columns, re-open via openDb, assert the columns now exist and inserts work.

import { describe, it, expect, beforeEach, afterEach } from "bun:test";
import { Database } from "bun:sqlite";
import { mkdtempSync, rmSync } from "fs";
import { tmpdir } from "os";
import { join } from "path";
import { openDb } from "../../src/store/db.ts";
import {
  symbolsRepo,
  settingsRepo,
  positionsRepo,
  dayStateRepo,
  paperOrdersRepo,
} from "../../src/store/repositories.ts";

describe("positions.mode + strategy_id (I.1)", () => {
  let db: Database;
  beforeEach(() => (db = openDb(":memory:")));
  afterEach(() => db.close());

  it("insertOpen defaults mode to 'live' and stores strategyId when provided", () => {
    const liveId = positionsRepo.insertOpen(db, {
      symbol: "RELIANCE",
      qty: 10,
      product: "MIS",
      entryPrice: 2500,
      slPrice: 2475,
      targetPrice: 2550,
      openedAt: new Date("2026-05-23T04:00:00.000Z"),
      entryOrderId: "live-1",
      slOrderId: "live-2",
      targetOrderId: "live-3",
    });
    const liveRow = db
      .query<{ mode: string; strategy_id: string | null }, [number]>(
        "SELECT mode, strategy_id FROM positions WHERE id = ?",
      )
      .get(liveId);
    expect(liveRow!.mode).toBe("live");
    expect(liveRow!.strategy_id).toBeNull();

    const paperId = positionsRepo.insertOpen(db, {
      symbol: "TCS",
      qty: 5,
      product: "MIS",
      entryPrice: 4000,
      slPrice: 3960,
      targetPrice: 4080,
      openedAt: new Date("2026-05-23T04:01:00.000Z"),
      entryOrderId: "paper-1",
      slOrderId: "paper-2",
      targetOrderId: "paper-3",
      mode: "paper",
      strategyId: "mean-rev-v2",
    });
    const paperRow = db
      .query<{ mode: string; strategy_id: string | null }, [number]>(
        "SELECT mode, strategy_id FROM positions WHERE id = ?",
      )
      .get(paperId);
    expect(paperRow!.mode).toBe("paper");
    expect(paperRow!.strategy_id).toBe("mean-rev-v2");
  });

  it("insertPending defaults mode to 'live' and accepts paper + strategyId", () => {
    const id = positionsRepo.insertPending(db, {
      symbol: "INFY",
      qty: 7,
      product: "CNC",
      entryOrderId: "paper-7",
      slPct: 1,
      targetPct: 2,
      mode: "paper",
      strategyId: "breakout-1",
    });
    const row = db
      .query<{ mode: string; strategy_id: string | null }, [number]>(
        "SELECT mode, strategy_id FROM positions WHERE id = ?",
      )
      .get(id);
    expect(row!.mode).toBe("paper");
    expect(row!.strategy_id).toBe("breakout-1");
  });

  it("mode column is NOT NULL — direct INSERT without it errors", () => {
    // SQLite would otherwise tolerate a missing column thanks to the DEFAULT. This test
    // pins the NOT NULL: a forced NULL is rejected (a corrupt row never sneaks through).
    expect(() =>
      db
        .query("INSERT INTO positions (symbol, qty, product, status, mode) VALUES (?, ?, ?, ?, ?)")
        .run("X", 1, "MIS", "open", null),
    ).toThrow();
  });
});

describe("symbolsRepo paperMode + paperSlippageTicks (I.1)", () => {
  let db: Database;
  beforeEach(() => (db = openDb(":memory:")));
  afterEach(() => db.close());

  it("upsert + get round-trips the new paperMode + paperSlippageTicks fields", () => {
    symbolsRepo.upsert(db, {
      symbol: "RELIANCE",
      enabled: true,
      product: "MIS",
      qty: 10,
      slPct: 1,
      targetPct: 2,
      bandLowerPct: 0,
      bandUpperPct: 50,
      paperMode: true,
      paperSlippageTicks: 2,
    });
    const back = symbolsRepo.get(db, "RELIANCE")!;
    expect(back.paperMode).toBe(true);
    expect(back.paperSlippageTicks).toBe(2);
  });

  it("get defaults paperMode=false and paperSlippageTicks=1 on a fresh row", () => {
    symbolsRepo.upsert(db, {
      symbol: "TCS",
      enabled: true,
      product: "MIS",
      qty: 5,
      slPct: 1,
      targetPct: 2,
      bandLowerPct: 0,
      bandUpperPct: 50,
    });
    const back = symbolsRepo.get(db, "TCS")!;
    expect(back.paperMode).toBe(false);
    expect(back.paperSlippageTicks).toBe(1);
  });
});

describe("settingsRepo globalPaperMode + paperTotalCapital (I.1)", () => {
  let db: Database;
  beforeEach(() => (db = openDb(":memory:")));
  afterEach(() => db.close());

  it("ensureDefault sets globalPaperMode to TRUE (fail-safe) and paperTotalCapital to 0", () => {
    settingsRepo.ensureDefault(db);
    const s = settingsRepo.get(db);
    // Fail-safe default: a fresh deploy paper-trades until the operator opts in to live.
    expect(s.globalPaperMode).toBe(true);
    expect(s.paperTotalCapital).toBe(0);
  });

  it("update toggles globalPaperMode and writes paperTotalCapital", () => {
    settingsRepo.ensureDefault(db);
    settingsRepo.update(db, { globalPaperMode: false, paperTotalCapital: 50000 });
    const s = settingsRepo.get(db);
    expect(s.globalPaperMode).toBe(false);
    expect(s.paperTotalCapital).toBe(50000);
  });
});

describe("dayStateRepo per-mode counters are isolated (I.1)", () => {
  let db: Database;
  beforeEach(() => (db = openDb(":memory:")));
  afterEach(() => db.close());

  it("ensureToday returns 0s for all paper_* and live counters on a fresh row", () => {
    const s = dayStateRepo.ensureToday(db, "2026-05-23");
    expect(s.realizedPnl).toBe(0);
    expect(s.deployedCapital).toBe(0);
    expect(s.tradesCount).toBe(0);
    expect(s.halted).toBe(false);
    expect(s.paperRealizedPnl).toBe(0);
    expect(s.paperDeployedCapital).toBe(0);
    expect(s.paperTradesCount).toBe(0);
    expect(s.paperHalted).toBe(false);
  });

  it("updating a paper_* counter does NOT touch the live counterpart, and vice versa", () => {
    dayStateRepo.ensureToday(db, "2026-05-23");
    dayStateRepo.update(db, "2026-05-23", {
      paperRealizedPnl: -2000,
      paperDeployedCapital: 50000,
      paperTradesCount: 4,
      paperHalted: true,
    });
    const after = dayStateRepo.get(db, "2026-05-23")!;
    expect(after.paperRealizedPnl).toBe(-2000);
    expect(after.paperHalted).toBe(true);
    expect(after.realizedPnl).toBe(0); // untouched
    expect(after.halted).toBe(false); // untouched
    expect(after.deployedCapital).toBe(0); // untouched
    expect(after.tradesCount).toBe(0); // untouched

    // Now mutate the live side; paper_* must remain.
    dayStateRepo.update(db, "2026-05-23", {
      realizedPnl: 3000,
      deployedCapital: 100000,
      tradesCount: 2,
      halted: true,
    });
    const final = dayStateRepo.get(db, "2026-05-23")!;
    expect(final.realizedPnl).toBe(3000);
    expect(final.halted).toBe(true);
    // paper_* preserved.
    expect(final.paperRealizedPnl).toBe(-2000);
    expect(final.paperHalted).toBe(true);
    expect(final.paperDeployedCapital).toBe(50000);
    expect(final.paperTradesCount).toBe(4);
  });
});

describe("paperOrdersRepo (I.1)", () => {
  let db: Database;
  beforeEach(() => (db = openDb(":memory:")));
  afterEach(() => db.close());

  it("insert + getById round-trips a MARKET paper order", () => {
    paperOrdersRepo.insert(db, {
      id: "paper-abc",
      symbol: "RELIANCE",
      side: "BUY",
      qty: 10,
      type: "MARKET",
      product: "MIS",
      triggerPrice: null,
      limitPrice: null,
      placedAt: new Date("2026-05-23T04:30:00.000Z"),
    });
    const row = paperOrdersRepo.getById(db, "paper-abc")!;
    expect(row.id).toBe("paper-abc");
    expect(row.symbol).toBe("RELIANCE");
    expect(row.side).toBe("BUY");
    expect(row.qty).toBe(10);
    expect(row.type).toBe("MARKET");
    expect(row.product).toBe("MIS");
    expect(row.status).toBe("open");
    expect(row.triggerPrice).toBeNull();
    expect(row.limitPrice).toBeNull();
    expect(row.fillPrice).toBeNull();
    expect(row.modeAtPlace).toBe("paper");
  });

  it("listOpen filters by status='open' and (optionally) symbol", () => {
    paperOrdersRepo.insert(db, {
      id: "paper-1",
      symbol: "RELIANCE",
      side: "BUY",
      qty: 10,
      type: "MARKET",
      product: "MIS",
      triggerPrice: null,
      limitPrice: null,
      placedAt: new Date("2026-05-23T04:30:00.000Z"),
    });
    paperOrdersRepo.insert(db, {
      id: "paper-2",
      symbol: "RELIANCE",
      side: "SELL",
      qty: 10,
      type: "STOPLOSS_MARKET",
      product: "MIS",
      triggerPrice: 2475,
      limitPrice: null,
      placedAt: new Date("2026-05-23T04:31:00.000Z"),
    });
    paperOrdersRepo.insert(db, {
      id: "paper-3",
      symbol: "TCS",
      side: "SELL",
      qty: 5,
      type: "LIMIT",
      product: "MIS",
      triggerPrice: null,
      limitPrice: 4080,
      placedAt: new Date("2026-05-23T04:32:00.000Z"),
    });
    paperOrdersRepo.markFilled(db, "paper-1", 2500, new Date("2026-05-23T04:33:00.000Z"));

    const all = paperOrdersRepo.listOpen(db);
    expect(all.length).toBe(2);
    expect(all.map((o) => o.id).sort()).toEqual(["paper-2", "paper-3"]);

    const onlyReliance = paperOrdersRepo.listOpen(db, "RELIANCE");
    expect(onlyReliance.length).toBe(1);
    expect(onlyReliance[0]!.id).toBe("paper-2");
  });

  it("markFilled sets fill_price/filled_at and flips status to 'complete'", () => {
    paperOrdersRepo.insert(db, {
      id: "paper-x",
      symbol: "INFY",
      side: "BUY",
      qty: 1,
      type: "MARKET",
      product: "MIS",
      triggerPrice: null,
      limitPrice: null,
      placedAt: new Date("2026-05-23T04:30:00.000Z"),
    });
    paperOrdersRepo.markFilled(db, "paper-x", 1234.5, new Date("2026-05-23T04:31:00.000Z"));
    const row = paperOrdersRepo.getById(db, "paper-x")!;
    expect(row.status).toBe("complete");
    expect(row.fillPrice).toBe(1234.5);
    expect(row.filledAt).toBe("2026-05-23T04:31:00.000Z");
  });

  it("markCancelled flips status to 'cancelled' (idempotent on filled rows: no-op)", () => {
    paperOrdersRepo.insert(db, {
      id: "paper-y",
      symbol: "INFY",
      side: "SELL",
      qty: 1,
      type: "LIMIT",
      product: "MIS",
      triggerPrice: null,
      limitPrice: 1500,
      placedAt: new Date("2026-05-23T04:30:00.000Z"),
    });
    paperOrdersRepo.markCancelled(db, "paper-y");
    expect(paperOrdersRepo.getById(db, "paper-y")!.status).toBe("cancelled");

    // Calling cancel again is idempotent (no throw).
    expect(() => paperOrdersRepo.markCancelled(db, "paper-y")).not.toThrow();

    // A non-existent id is also a no-op (does not throw).
    expect(() => paperOrdersRepo.markCancelled(db, "does-not-exist")).not.toThrow();
  });
});

describe("openDb migration — adds the new mode/paper columns + paper_orders to an OLD DB (I.1)", () => {
  let dir: string;
  let dbPath: string;
  let db: Database | undefined;

  beforeEach(() => {
    dir = mkdtempSync(join(tmpdir(), "bastrade-mode-"));
    dbPath = join(dir, "bastrade.sqlite");
  });

  afterEach(() => {
    db?.close();
    db = undefined;
    rmSync(dir, { recursive: true, force: true });
  });

  it("ALTER TABLEs add mode/strategy_id/paper_mode/paper_slippage_ticks/global_paper_mode/paper_total_capital/paper_* and paper_orders", () => {
    // 1. Simulate a pre-migration DB: only the original columns of every table.
    const old = new Database(dbPath);
    old.exec(
      `CREATE TABLE positions (
         id              INTEGER PRIMARY KEY AUTOINCREMENT,
         symbol          TEXT NOT NULL,
         qty             INTEGER NOT NULL,
         product         TEXT NOT NULL DEFAULT 'MIS',
         entry_price     REAL,
         sl_price        REAL,
         target_price    REAL,
         sl_pct          REAL,
         target_pct      REAL,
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
    old.exec(
      `CREATE TABLE symbols (
         symbol         TEXT PRIMARY KEY,
         enabled        INTEGER NOT NULL DEFAULT 1,
         product        TEXT    NOT NULL DEFAULT 'MIS',
         qty            INTEGER NOT NULL,
         sl_pct         REAL    NOT NULL DEFAULT 1.0,
         target_pct     REAL    NOT NULL DEFAULT 2.0,
         band_lower_pct REAL    NOT NULL DEFAULT 0.0,
         band_upper_pct REAL    NOT NULL DEFAULT 50.0
       )`,
    );
    old.exec(
      `CREATE TABLE settings (
         id                 INTEGER PRIMARY KEY CHECK (id = 1),
         kill_switch        INTEGER NOT NULL DEFAULT 0,
         max_open_positions INTEGER NOT NULL DEFAULT 5,
         max_daily_loss     REAL    NOT NULL DEFAULT 0,
         total_capital      REAL    NOT NULL DEFAULT 0,
         trading_start      TEXT    NOT NULL DEFAULT '09:15',
         trading_end        TEXT    NOT NULL DEFAULT '15:15',
         webhook_secret     TEXT    NOT NULL DEFAULT ''
       )`,
    );
    old.exec(
      `CREATE TABLE day_state (
         date              TEXT PRIMARY KEY,
         realized_pnl      REAL    NOT NULL DEFAULT 0,
         deployed_capital  REAL    NOT NULL DEFAULT 0,
         trades_count      INTEGER NOT NULL DEFAULT 0,
         halted            INTEGER NOT NULL DEFAULT 0,
         capital_confirmed INTEGER NOT NULL DEFAULT 0
       )`,
    );
    // Pre-migration: paper_orders does NOT exist.
    const beforeTables = old
      .query<{ name: string }, []>("SELECT name FROM sqlite_master WHERE type='table'")
      .all()
      .map((r) => r.name);
    expect(beforeTables).not.toContain("paper_orders");
    old.close();

    // 2. Re-open through openDb → migration must ADD the missing columns + table.
    db = openDb(dbPath);
    const positionsCols = db
      .query<{ name: string }, []>("PRAGMA table_info(positions)")
      .all()
      .map((r) => r.name);
    expect(positionsCols).toContain("mode");
    expect(positionsCols).toContain("strategy_id");

    const symbolsCols = db
      .query<{ name: string }, []>("PRAGMA table_info(symbols)")
      .all()
      .map((r) => r.name);
    expect(symbolsCols).toContain("paper_mode");
    expect(symbolsCols).toContain("paper_slippage_ticks");

    const settingsCols = db
      .query<{ name: string }, []>("PRAGMA table_info(settings)")
      .all()
      .map((r) => r.name);
    expect(settingsCols).toContain("global_paper_mode");
    expect(settingsCols).toContain("paper_total_capital");

    const dayCols = db
      .query<{ name: string }, []>("PRAGMA table_info(day_state)")
      .all()
      .map((r) => r.name);
    expect(dayCols).toContain("paper_realized_pnl");
    expect(dayCols).toContain("paper_deployed_capital");
    expect(dayCols).toContain("paper_trades_count");
    expect(dayCols).toContain("paper_halted");

    const afterTables = db
      .query<{ name: string }, []>("SELECT name FROM sqlite_master WHERE type='table'")
      .all()
      .map((r) => r.name);
    expect(afterTables).toContain("paper_orders");

    // 3. The real regression: paperOrdersRepo + positionsRepo writes must now succeed.
    const id = positionsRepo.insertOpen(db, {
      symbol: "RELIANCE",
      qty: 10,
      product: "MIS",
      entryPrice: 2500,
      slPrice: 2475,
      targetPrice: 2550,
      openedAt: new Date("2026-05-23T04:30:00.000Z"),
      entryOrderId: "x-1",
      slOrderId: "x-2",
      targetOrderId: "x-3",
      mode: "paper",
      strategyId: "breakout",
    });
    expect(id).toBeGreaterThan(0);

    paperOrdersRepo.insert(db, {
      id: "paper-mig-1",
      symbol: "RELIANCE",
      side: "BUY",
      qty: 10,
      type: "MARKET",
      product: "MIS",
      triggerPrice: null,
      limitPrice: null,
      placedAt: new Date("2026-05-23T04:30:00.000Z"),
    });
    expect(paperOrdersRepo.getById(db, "paper-mig-1")).toBeDefined();
  });
});
