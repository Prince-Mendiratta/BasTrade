// Trading rules v3 — the supervisor and a NO-TARGET position (written before the fix).
// A v3 row has a stop and deliberately no target: the supervisor must neither try to re-arm a target
// for it on every pass nor treat the missing target as missing protection.

import { describe, it, expect, beforeEach, afterEach } from "bun:test";
import type { Database } from "bun:sqlite";
import { openDb } from "../../src/store/db.ts";
import { MockBroker } from "../../src/broker/mock.ts";
import { OrderManager } from "../../src/execution/orderManager.ts";
import { PositionSupervisor } from "../../src/execution/supervisor.ts";
import { auditRepo, dayStateRepo, positionsRepo, settingsRepo } from "../../src/store/repositories.ts";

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
});

