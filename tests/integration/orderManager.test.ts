// Order manager integration tests (against MockBroker + in-memory sqlite).
//
// Event-driven flow (Task 1.7):
//   1. placeEntry(intent)              → MARKET BUY + a `pending` positions row.
//   2. broker.markFilled(entryId, F)   → pushes a FILLED order update → handleOrderUpdate
//                                         → onEntryFilled: SL-M at F·(1−sl%), LIMIT target at
//                                         F·(1+target%), pending row promoted to `open`.
//
// The exit/OCO/lockout/P&L paths live in exitLifecycle.test.ts. This file covers the
// entry-fill half: placement, the pending→open promotion, and persistence.

import { describe, it, expect, beforeEach, afterEach } from "bun:test";
import type { Database } from "bun:sqlite";
import { openDb } from "../../src/store/db.ts";
import { MockBroker } from "../../src/broker/mock.ts";
import { OrderManager } from "../../src/execution/orderManager.ts";
import { dayStateRepo } from "../../src/store/repositories.ts";
import type { OrderIntent } from "../../src/engine/types.ts";

const INTENT: OrderIntent = {
  symbol: "RELIANCE",
  side: "BUY",
  qty: 10,
  product: "MIS",
  slPct: 1,
  targetPct: 2,
};

const NOW = new Date("2026-05-23T04:30:00.000Z");
const TODAY = "2026-05-23";

describe("OrderManager", () => {
  let db: Database;
  let broker: MockBroker;
  let mgr: OrderManager;

  beforeEach(() => {
    db = openDb(":memory:");
    broker = new MockBroker();
    broker.setLtp("RELIANCE", 2500); // equity order-type swap: a warm LTP, as production always has (the limit_sll entry and flatten read it)
    mgr = new OrderManager(broker, db, () => NOW);
    // Wire the event-driven fill seam exactly as createApp does in production.
    broker.onOrderUpdate((u) => mgr.handleOrderUpdate(u));
    // settingsRepo.get is read on the exit path; seed a settings row so it never throws.
    db.query(
      `INSERT INTO settings (id, kill_switch, max_open_positions, max_daily_loss, total_capital, trading_start, trading_end, webhook_secret)
       VALUES (1, 1, 5, 0, 1000000, '09:15', '15:15', 'shared-secret')`,
    ).run();
  });

  afterEach(() => db.close());

  it("placeEntry places a MARKET BUY and persists a pending position", async () => {
    const { entryOrderId, positionId } = await mgr.placeEntry(INTENT);

    const orders = broker.getOrders();
    expect(orders.length).toBe(1);
    const entry = orders[0]!;
    expect(entry.id).toBe(entryOrderId);
    expect(entry.type).toBe("MARKET_BUY");
    expect(entry.symbol).toBe("RELIANCE");
    expect(entry.qty).toBe(10);
    expect(entry.product).toBe("MIS");

    // A pending row exists carrying the entry order id (crash-safe), with no entry price yet.
    const row = db
      .query<{ status: string; entry_order_id: string; entry_price: number | null }, [number]>(
        "SELECT status, entry_order_id, entry_price FROM positions WHERE id = ?",
      )
      .get(positionId);
    expect(row!.status).toBe("pending");
    expect(row!.entry_order_id).toBe(entryOrderId);
    expect(row!.entry_price).toBeNull();
    // A pending row is NOT an open position.
    expect(db.query<{ n: number }, []>("SELECT COUNT(*) AS n FROM positions WHERE status='open'").get()!.n).toBe(0);
  });

  it("entry fill places SL and target at fill-derived prices and opens the position", async () => {
    const { entryOrderId } = await mgr.placeEntry(INTENT);
    const fill = 2500;
    await broker.markFilled(entryOrderId, fill);

    const orders = broker.getOrders();
    const sl = orders.find((o) => o.type === "STOP_LOSS");
    const target = orders.find((o) => o.type === "TARGET");

    expect(sl).toBeDefined();
    expect(target).toBeDefined();
    // SL = F·(1 − 1/100) = 2475 ; Target = F·(1 + 2/100) = 2550
    expect(sl!.triggerPrice).toBe(2475);
    expect(target!.limitPrice).toBe(2550);
    expect(sl!.qty).toBe(10);
    expect(target!.qty).toBe(10);
    expect(sl!.product).toBe("MIS");
    expect(target!.product).toBe("MIS");
  });

  it("entry fill promotes the pending row to open with entry+order ids + broker-submitted prices", async () => {
    const { entryOrderId } = await mgr.placeEntry(INTENT);
    const fill = 2500;
    await broker.markFilled(entryOrderId, fill);

    const rows = db
      .query<
        {
          symbol: string;
          qty: number;
          entry_price: number;
          sl_price: number;
          target_price: number;
          entry_order_id: string;
          sl_order_id: string;
          target_order_id: string;
          status: string;
          opened_at: string | null;
        },
        []
      >("SELECT * FROM positions")
      .all();

    expect(rows.length).toBe(1);
    const row = rows[0]!;
    expect(row.symbol).toBe("RELIANCE");
    expect(row.qty).toBe(10);
    expect(row.entry_price).toBe(2500);
    // Persisted protective prices == what placeStopLoss/placeTarget returned (mock echoes).
    expect(row.sl_price).toBe(2475);
    expect(row.target_price).toBe(2550);
    expect(row.status).toBe("open");
    expect(row.entry_order_id).toBe(entryOrderId);

    const orders = broker.getOrders();
    const sl = orders.find((o) => o.type === "STOP_LOSS")!;
    const target = orders.find((o) => o.type === "TARGET")!;
    expect(row.sl_order_id).toBe(sl.id);
    expect(row.target_order_id).toBe(target.id);
    expect(row.opened_at).toBeTruthy();
  });

  it("entry fill bumps deployedCapital (qty × actual fill) and tradesCount", async () => {
    dayStateRepo.ensureToday(db, TODAY);
    const { entryOrderId } = await mgr.placeEntry(INTENT);
    await broker.markFilled(entryOrderId, 2500);

    const day = dayStateRepo.get(db, TODAY)!;
    expect(day.deployedCapital).toBe(25000); // 10 × 2500
    expect(day.tradesCount).toBe(1);
  });

  it("a duplicate entry-fill event does not double-open or double-count", async () => {
    dayStateRepo.ensureToday(db, TODAY);
    const { entryOrderId } = await mgr.placeEntry(INTENT);
    await broker.markFilled(entryOrderId, 2500);
    // Replay the same fill event (mock keeps status FILLED; handler re-checks status=pending).
    await mgr.handleOrderUpdate({ orderId: entryOrderId, status: "FILLED", avgPrice: 2500 });

    expect(db.query<{ n: number }, []>("SELECT COUNT(*) AS n FROM positions WHERE status='open'").get()!.n).toBe(1);
    const day = dayStateRepo.get(db, TODAY)!;
    expect(day.deployedCapital).toBe(25000);
    expect(day.tradesCount).toBe(1);
  });
});
