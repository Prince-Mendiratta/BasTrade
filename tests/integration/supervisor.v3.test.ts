// Trading rules v3 — the supervisor and a NO-TARGET position (written before the fix).
// A v3 row has a stop and deliberately no target: the supervisor must neither try to re-arm a target
// for it on every pass nor treat the missing target as missing protection.

import { describe, it, expect, beforeEach, afterEach } from "bun:test";
import type { Database } from "bun:sqlite";
import { openDb } from "../../src/store/db.ts";
import { MockBroker } from "../../src/broker/mock.ts";
import { OrderManager } from "../../src/execution/orderManager.ts";
import { PositionSupervisor } from "../../src/execution/supervisor.ts";
import { auditRepo, dayStateRepo, ordersRepo, positionsRepo, settingsRepo } from "../../src/store/repositories.ts";

const TODAY = "2026-11-30";

describe("supervisor — a no-target (v3) position", () => {
  let db: Database;
  let broker: MockBroker;
  let mgr: OrderManager;
  let clock: Date;

  beforeEach(() => {
    db = openDb(":memory:");
    settingsRepo.ensureDefault(db);
    dayStateRepo.ensureToday(db, TODAY);
    broker = new MockBroker();
    broker.setLtp("RELIANCE", 2500);
    clock = new Date("2026-11-30T05:30:00.000Z"); // 11:00 IST
    mgr = new OrderManager(broker, db, () => clock, undefined, undefined, { unknownLookup: { sleep: async () => {} } });
  });
  afterEach(() => db.close());

  it("holds it with its stop only: no target re-arm attempted, nothing placed, no re-arm alert", async () => {
    const stop = await broker.placeOrder({ symbol: "RELIANCE", qty: 10, product: "MIS", side: "SELL", positionSide: "LONG", purpose: "stop", kind: "STOPLOSS_MARKET", triggerPrice: 2470, mode: "live" });
    const id = positionsRepo.insertOpen(db, {
      symbol: "RELIANCE", qty: 10, entryPrice: 2500, slPrice: 2470, targetPrice: null as unknown as number, product: "MIS",
      openedAt: new Date(clock.getTime() - 600_000), entryOrderId: "e1", slOrderId: stop.orderId, targetOrderId: "none", mode: "live",
    });
    db.query("UPDATE positions SET target_mode = 'none', target_order_id = NULL WHERE id = ?").run(id);
    broker.setNetPositions([{ symbol: "RELIANCE", qty: 10, product: "MIS" }]);
    let rearms = 0;
    const real = mgr.rearm.bind(mgr);
    mgr.rearm = async (...a: Parameters<OrderManager["rearm"]>) => {
      rearms += 1;
      return real(...a);
    };
    for (let i = 0; i < 2; i++) {
      clock = new Date(clock.getTime() + 60_000);
      await new PositionSupervisor({ db, broker, orderManager: mgr, now: () => clock, alert: () => {} }).runOnce();
    }
    expect(rearms).toBe(0);
    expect(broker.getOrders().filter((o) => o.purpose === "target")).toHaveLength(0);
    expect(positionsRepo.getById(db, id)!.status).toBe("open");
    expect(auditRepo.getAll(db).some((r) => (r.reason ?? "").includes("rearm"))).toBe(false);
  });

  it("a re-arm asked from an OLDER snapshot does not stack a second stop on one placed since (v3: the order manager re-arms a failed signal close itself)", async () => {
    const snapshotAt = new Date(clock.getTime());
    clock = new Date(clock.getTime() + 1_000);
    // A no-target row whose stop was cancelled (a signal close) …
    const id = positionsRepo.insertOpen(db, {
      symbol: "RELIANCE", qty: 10, entryPrice: 2500, slPrice: 2470, targetPrice: 2550, product: "MIS",
      openedAt: new Date(clock.getTime() - 600_000), entryOrderId: "e2", slOrderId: "gone", targetOrderId: "t-none", mode: "live",
    });
    db.query("UPDATE positions SET sl_order_id = NULL, target_order_id = NULL, target_mode = 'none' WHERE id = ?").run(id);
    // … gets its stop re-armed AFTER the supervisor's snapshot (by the failed close's handler):
    broker.setNetPositions([{ symbol: "RELIANCE", qty: 10, product: "MIS" }]);
    const first = await mgr.rearm(id, { stop: true, target: false });
    expect(first.rearmed).toBe(1);
    const stops = () => broker.getOrders().filter((o) => o.purpose === "stop" && o.status === "OPEN");
    expect(stops()).toHaveLength(1);
    // The supervisor's pass read the book BEFORE that stop existed: its re-arm must not stack another.
    const second = await mgr.rearm(id, { stop: true, target: false }, { book: [], snapshotAt });
    expect(second).toMatchObject({ rearmed: 0, held: null, flattened: false });
    expect(stops()).toHaveLength(1);
    expect(auditRepo.getAll(db).some((r) => r.reason === "alert:P1:exit_capacity_refused")).toBe(false);
  });

  it("a re-arm decided while a close round was between its stop cancel and its exit order: once the exit is in flight, nothing is stacked and nothing pages", async () => {
    // The race the v3 day showed (10:35:02, V07): the supervisor judged the row naked in the gap between
    // the round's proven stop cancel and its exit (role Q) order, then re-armed after the round released
    // the lock — the guard refused the stop next to the working exit: P1 exit_capacity_refused + rearm_held.
    const id = positionsRepo.insertOpen(db, {
      symbol: "RELIANCE", qty: 10, entryPrice: 2500, slPrice: 2470, targetPrice: 2550, product: "MIS",
      openedAt: new Date(clock.getTime() - 600_000), entryOrderId: "e3", slOrderId: "s-cancelled", targetOrderId: "t-none", mode: "live",
    });
    db.query("UPDATE positions SET sl_order_id = NULL, target_order_id = NULL, target_mode = 'none', eod_state = 'squaring', exit_signal = 'signal_exit' WHERE id = ?").run(id);
    // The round's exit order is working at the broker.
    const q = await broker.placeOrder({ symbol: "RELIANCE", qty: 10, product: "MIS", side: "SELL", positionSide: "LONG", purpose: "flatten", kind: "LIMIT", limitPrice: 2495, mode: "live", ordertag: "B261130Q0000990" });
    ordersRepo.insertIntent(db, {
      positionId: id, role: "Q", attempt: 0, ordertag: "B261130Q0000990", mode: "live", symbol: "RELIANCE", instrument: null,
      side: "SELL", positionSide: "LONG", qty: 10, kind: "LIMIT", product: "MIS", triggerPrice: null, limitPrice: 2495, traceId: null, at: clock,
    });
    ordersRepo.markPlaced(db, ordersRepo.getByOrdertag(db, "B261130Q0000990")!.id, q.orderId, clock);
    const before = broker.getOrders().length;
    const r = await mgr.rearm(id, { stop: true, target: false }, { book: [], snapshotAt: new Date(clock.getTime() - 1_000) });
    expect(r).toMatchObject({ rearmed: 0, held: null, flattened: false });
    expect(broker.getOrders()).toHaveLength(before);
    expect(auditRepo.getAll(db).filter((a) => a.decision === "P1")).toEqual([]);
  });
});

