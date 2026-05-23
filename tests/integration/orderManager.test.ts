// Task 0.5 — Order manager integration tests (against MockBroker + in-memory sqlite).
// Written BEFORE implementation (TDD: red → green).
//
// Flow under test:
//   1. placeEntry(intent)            → MARKET BUY, returns { entryOrderId, context }
//   2. (entry fills at F)            → MockBroker.markFilled(entryOrderId, F)
//   3. onEntryFilled(context, F)     → SL-M at F·(1−sl%), LIMIT target at F·(1+target%),
//                                       and one open `positions` row persisted.

import { describe, it, expect, beforeEach, afterEach } from "bun:test";
import type { Database } from "bun:sqlite";
import { openDb } from "../../src/store/db.ts";
import { MockBroker } from "../../src/broker/mock.ts";
import { OrderManager } from "../../src/execution/orderManager.ts";
import type { OrderIntent } from "../../src/engine/types.ts";

const INTENT: OrderIntent = {
  symbol: "RELIANCE",
  side: "BUY",
  qty: 10,
  product: "MIS",
  slPct: 1,
  targetPct: 2,
};

describe("OrderManager", () => {
  let db: Database;
  let broker: MockBroker;
  let mgr: OrderManager;

  beforeEach(() => {
    db = openDb(":memory:");
    broker = new MockBroker();
    mgr = new OrderManager(broker, db);
  });

  afterEach(() => db.close());

  it("placeEntry places a MARKET BUY for the configured symbol/qty/product", async () => {
    const { entryOrderId } = await mgr.placeEntry(INTENT);

    const orders = broker.getOrders();
    expect(orders.length).toBe(1);
    const entry = orders[0]!;
    expect(entry.id).toBe(entryOrderId);
    expect(entry.type).toBe("MARKET_BUY");
    expect(entry.symbol).toBe("RELIANCE");
    expect(entry.qty).toBe(10);
    expect(entry.product).toBe("MIS");
  });

  it("onEntryFilled places SL and target at fill-derived prices", async () => {
    const { entryOrderId, context } = await mgr.placeEntry(INTENT);
    const fill = 2500;
    broker.markFilled(entryOrderId, fill);

    await mgr.onEntryFilled(context, fill);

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

  it("onEntryFilled persists one open positions row with entry+order ids", async () => {
    const { entryOrderId, context } = await mgr.placeEntry(INTENT);
    const fill = 2500;
    broker.markFilled(entryOrderId, fill);

    await mgr.onEntryFilled(context, fill);

    const rows = db
      .query<
        {
          symbol: string;
          qty: number;
          entry_price: number;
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
    expect(row.status).toBe("open");
    expect(row.entry_order_id).toBe(entryOrderId);

    // The SL/target order ids stored on the row match the orders the broker received.
    const orders = broker.getOrders();
    const sl = orders.find((o) => o.type === "STOP_LOSS")!;
    const target = orders.find((o) => o.type === "TARGET")!;
    expect(row.sl_order_id).toBe(sl.id);
    expect(row.target_order_id).toBe(target.id);
    expect(row.opened_at).toBeTruthy();
  });
});
