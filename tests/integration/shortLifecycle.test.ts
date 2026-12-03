// Batch B (v2) — SHORT position lifecycle through the OrderManager (event-driven fills).
// Written BEFORE implementation (TDD: red → green).
//
//   entry SELL → fill F → protective BUY stop at F×(1+sl%) + BUY LIMIT target at F×(1−tgt%)
//   target fill → closed 'target', stop cancelled (OCO), P&L = (F − exit)×qty > 0, NO lockout
//   stop fill   → closed 'stop_loss', target cancelled, P&L < 0, symbol LOCKED OUT (both sides)
//   capital     → qty×F deployed on the fill, released on the exit
//   halt        → a short loss counts toward the daily-loss halt
//   protection  → a failed stop placement FLATTENS the short with a BUY (never naked)
//   paper EOD   → PaperBroker buys back at LTP; the position closes 'eod' with the short P&L sign
//   reconciler  → a short protect_failed row is settled from the flatten BUY fill

import { describe, it, expect, beforeEach, afterEach } from "bun:test";
import type { Database } from "bun:sqlite";
import { openDb } from "../../src/store/db.ts";
import { MockBroker } from "../../src/broker/mock.ts";
import { PaperBroker } from "../../src/broker/paper.ts";
import { OrderManager } from "../../src/execution/orderManager.ts";
import { reconcile } from "../../src/execution/reconciler.ts";
import { dayStateRepo, lockoutRepo, settingsRepo, positionsRepo } from "../../src/store/repositories.ts";
import type { OrderIntent } from "../../src/engine/types.ts";
import type { LtpSource } from "../../src/broker/types.ts";

const NOW = new Date("2026-05-23T04:30:00.000Z");
const TODAY = "2026-05-23";

const SHORT: OrderIntent = {
  symbol: "RELIANCE",
  side: "SELL",
  qty: 10,
  product: "MIS",
  slPct: 1,
  targetPct: 2,
};

interface Row {
  status: string;
  side: string;
  exit_reason: string | null;
  pnl: number | null;
  entry_price: number | null;
  sl_price: number | null;
  target_price: number | null;
}
function lastRow(db: Database): Row {
  return db
    .query<Row, []>(
      "SELECT status, side, exit_reason, pnl, entry_price, sl_price, target_price FROM positions ORDER BY id DESC LIMIT 1",
    )
    .get()!;
}

function seedSettings(db: Database, maxDailyLoss = 0): void {
  db.query(
    `INSERT INTO settings (id, kill_switch, max_open_positions, max_daily_loss, total_capital, trading_start, trading_end, webhook_secret)
     VALUES (1, 1, 5, ?, 1000000, '09:15', '15:15', 'shared-secret')`,
  ).run(maxDailyLoss);
}

describe("SHORT lifecycle — OrderManager + MockBroker", () => {
  let db: Database;
  let broker: MockBroker;
  let mgr: OrderManager;

  beforeEach(() => {
    db = openDb(":memory:");
    broker = new MockBroker();
    broker.setLtp("RELIANCE", 2500); // equity order-type swap: a warm LTP, as production always has (the limit_sll entry and flatten read it)
    mgr = new OrderManager(broker, db, () => NOW);
    broker.onOrderUpdate((u) => mgr.handleOrderUpdate(u));
    dayStateRepo.ensureToday(db, TODAY);
  });
  afterEach(() => db.close());

  async function openShort(fill: number): Promise<{ entry: string; stop: string; target: string }> {
    const { entryOrderId } = await mgr.placeEntry(SHORT);
    await broker.markFilled(entryOrderId, fill);
    const stop = broker.getOrders().find((o) => o.purpose === "stop")!;
    const target = broker.getOrders().find((o) => o.purpose === "target")!;
    return { entry: entryOrderId, stop: stop.id, target: target.id };
  }

  it("places a SELL entry and persists a pending SHORT row", async () => {
    seedSettings(db);
    const { entryOrderId } = await mgr.placeEntry(SHORT);
    const entry = broker.getOrders().find((o) => o.id === entryOrderId)!;
    // Equity order-type swap: the default SHORT entry is a marketable SELL LIMIT (LTP 2,500 × 0.998; was MARKET).
    expect(entry).toMatchObject({ side: "SELL", kind: "LIMIT", limitPrice: 2495, purpose: "entry", status: "OPEN" });
    const row = lastRow(db);
    expect(row.status).toBe("pending");
    expect(row.side).toBe("SHORT");
  });

  it("on fill: protective BUY stop ABOVE and BUY LIMIT target BELOW the fill; capital deployed", async () => {
    seedSettings(db);
    const ids = await openShort(2500);
    const stop = broker.getOrders().find((o) => o.id === ids.stop)!;
    const target = broker.getOrders().find((o) => o.id === ids.target)!;
    expect(stop).toMatchObject({ side: "BUY", kind: "STOPLOSS_LIMIT" }); // equity order-type swap: SL-L (was SL-M)
    expect(stop.triggerPrice).toBeCloseTo(2525, 9);
    expect(target).toMatchObject({ side: "BUY", kind: "LIMIT" });
    expect(target.limitPrice).toBeCloseTo(2450, 9);
    const row = lastRow(db);
    expect(row.status).toBe("open");
    expect(row.entry_price).toBe(2500);
    expect(row.sl_price).toBeCloseTo(2525, 9);
    expect(row.target_price).toBeCloseTo(2450, 9);
    const day = dayStateRepo.get(db, TODAY)!;
    expect(day.deployedCapital).toBe(25000);
    expect(day.tradesCount).toBe(1);
  });

  it("target exit: closed 'target', P&L = (entry − exit) × qty (positive), stop cancelled, NO lockout", async () => {
    seedSettings(db);
    const ids = await openShort(2500);
    await broker.markFilled(ids.target, 2450);
    const row = lastRow(db);
    expect(row.status).toBe("closed");
    expect(row.exit_reason).toBe("target");
    expect(row.pnl).toBe(500);
    expect(broker.getOrders().find((o) => o.id === ids.stop)!.status).toBe("CANCELLED");
    expect(lockoutRepo.listSymbols(db, TODAY)).toEqual([]);
    const day = dayStateRepo.get(db, TODAY)!;
    expect(day.realizedPnl).toBe(500);
    expect(day.deployedCapital).toBe(0);
  });

  it("stop exit: closed 'stop_loss', P&L negative, target cancelled, symbol LOCKED OUT", async () => {
    seedSettings(db);
    const ids = await openShort(2500);
    await broker.markFilled(ids.stop, 2525);
    const row = lastRow(db);
    expect(row.exit_reason).toBe("stop_loss");
    expect(row.pnl).toBe(-250);
    expect(broker.getOrders().find((o) => o.id === ids.target)!.status).toBe("CANCELLED");
    expect(lockoutRepo.listSymbols(db, TODAY)).toEqual(["RELIANCE"]);
    const day = dayStateRepo.get(db, TODAY)!;
    expect(day.realizedPnl).toBe(-250);
    expect(day.deployedCapital).toBe(0);
  });

  it("a short loss trips the daily-loss halt", async () => {
    seedSettings(db, 200);
    const ids = await openShort(2500);
    await broker.markFilled(ids.stop, 2525); // −250 ≤ −200
    expect(dayStateRepo.get(db, TODAY)!.halted).toBe(true);
  });

  it("a failed stop placement FLATTENS the short with a marketable BUY LIMIT (never naked)", async () => {
    seedSettings(db);
    broker.failNextStopLoss();
    const { entryOrderId } = await mgr.placeEntry(SHORT);
    await broker.markFilled(entryOrderId, 2500);
    const flat = broker.getOrders().find((o) => o.purpose === "flatten")!;
    // Equity order-type swap: the flatten is a marketable BUY LIMIT off the LTP (2,500 × 1.002; was MARKET).
    expect(flat).toMatchObject({ side: "BUY", kind: "LIMIT", limitPrice: 2505, qty: 10 });
    const row = lastRow(db);
    expect(row.status).toBe("closed");
    expect(row.exit_reason).toBe("protect_failed");
  });

  it("a duplicate fill after the close is a no-op (OCO idempotent for shorts)", async () => {
    seedSettings(db);
    const ids = await openShort(2500);
    await broker.markFilled(ids.target, 2450);
    await broker.emitOrderUpdate({ orderId: ids.target, status: "FILLED", avgPrice: 2400 });
    expect(lastRow(db).pnl).toBe(500);
    expect(dayStateRepo.get(db, TODAY)!.realizedPnl).toBe(500);
  });
});

// ── Paper EOD buy-back ────────────────────────────────────────────────────────

interface StubLtp extends LtpSource {
  setLtp(symbol: string, price: number): void;
  onTick(h: (s: string, p: number) => void | Promise<void>): () => void;
}
function makeStubLtp(): StubLtp {
  const map = new Map<string, number>();
  const handlers: ((s: string, p: number) => void | Promise<void>)[] = [];
  return {
    getLtp(s) {
      const p = map.get(s);
      if (p === undefined) throw new Error(`no ltp ${s}`);
      return p;
    },
    setLtp(s, p) {
      map.set(s, p);
      for (const h of [...handlers]) void h(s, p);
    },
    onTick(h) {
      handlers.push(h);
      return () => handlers.splice(handlers.indexOf(h), 1);
    },
  };
}
const flush = (): Promise<void> => new Promise((r) => setTimeout(r, 0));

describe("SHORT lifecycle — paper EOD buy-back (OrderManager + PaperBroker)", () => {
  it("entry SELL fills at ltp − slip; EOD buys back at LTP; closed 'eod' with (entry − exit) × qty; no lockout", async () => {
    const db = openDb(":memory:");
    seedSettings(db);
    dayStateRepo.ensureToday(db, TODAY);
    const ltp = makeStubLtp();
    let clock = NOW;
    const paper = new PaperBroker({
      db,
      ltpSource: ltp,
      slippageTicksFor: () => 1,
      tickSizeFor: () => 0.05,
      now: () => clock,
    });
    const mgr = new OrderManager(paper, db, () => clock);
    paper.onOrderUpdate((u) => mgr.handleOrderUpdate(u));

    // Equity order-type swap: a warm feed when the (now LIMIT) entry is placed → marketable → it fills on
    // the next tick at LTP − slip, as the MARKET entry did.
    ltp.setLtp("RELIANCE", 2500);
    await flush();
    await mgr.placeEntry({ ...SHORT, mode: "paper" });
    ltp.setLtp("RELIANCE", 2500);
    await flush();
    const opened = lastRow(db);
    expect(opened.status).toBe("open");
    expect(opened.entry_price).toBeCloseTo(2499.95, 9); // SELL: adverse = ltp − 1 tick

    ltp.setLtp("RELIANCE", 2480); // between target (≈2449.95) and stop (≈2524.95) → no fill
    await flush();
    expect(lastRow(db).status).toBe("open");

    clock = new Date("2026-05-23T09:51:00.000Z"); // 15:21 IST
    await paper.runEodSquareOff(clock);
    await flush();

    const row = lastRow(db);
    expect(row.status).toBe("closed");
    expect(row.exit_reason).toBe("eod");
    expect(row.pnl).toBeCloseTo((2499.95 - 2480) * 10, 6);
    expect(lockoutRepo.listSymbols(db, TODAY)).toEqual([]);
    const day = dayStateRepo.get(db, TODAY)!;
    expect(day.paperDeployedCapital).toBeCloseTo(0, 6);
    expect(day.paperRealizedPnl).toBeCloseTo((2499.95 - 2480) * 10, 6);
    // The buy-back was a BUY.
    const buys = db
      .query<{ n: number }, []>("SELECT COUNT(*) AS n FROM paper_orders WHERE side='BUY' AND status='complete'")
      .get()!;
    expect(buys.n).toBeGreaterThanOrEqual(1);
    paper.close();
    db.close();
  });
});

// ── Reconciler: protect_failed settlement for a short ─────────────────────────

describe("reconciler — SHORT protect_failed settlement", () => {
  it("settles from the flatten BUY fill (not the short's own SELL entry): pnl = (entry − exit) × qty", async () => {
    const db = openDb(":memory:");
    seedSettings(db);
    dayStateRepo.ensureToday(db, TODAY);
    const broker = new MockBroker();
    const entry = await broker.placeOrder({
      purpose: "entry",
      positionSide: "SHORT",
      symbol: "RELIANCE",
      qty: 10,
      product: "MIS",
      side: "SELL",
      kind: "MARKET",
    });
    await broker.markFilled(entry.orderId, 2500);
    const flat = await broker.placeOrder({
      purpose: "flatten",
      positionSide: "SHORT",
      symbol: "RELIANCE",
      qty: 10,
      product: "MIS",
      side: "BUY",
      kind: "MARKET",
    });
    await broker.markFilled(flat.orderId, 2510); // bought back 10 higher → −100
    db.query(
      `INSERT INTO positions (symbol, qty, product, entry_price, entry_order_id, status, exit_reason, side, opened_at, closed_at)
       VALUES ('RELIANCE', 10, 'MIS', 2500, ?, 'closed', 'protect_failed', 'SHORT', ?, ?)`,
    ).run(entry.orderId, NOW.toISOString(), NOW.toISOString());

    await reconcile({ broker, db, now: () => NOW });

    const row = lastRow(db);
    expect(row.pnl).toBe(-100);
    expect(dayStateRepo.get(db, TODAY)!.realizedPnl).toBe(-100);
    expect(positionsRepo.getRecentClosed(db, 1)[0]!.side).toBe("SHORT");
    db.close();
  });
});
