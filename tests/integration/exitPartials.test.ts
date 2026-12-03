// R1 — partial EXIT fills (written BEFORE implementation).
//
// A partially filled target used to leave the stop at the FULL quantity: if the stop then
// triggered it would sell more than is held and open a reverse position. Now a partial fill of
// one protective leg SHRINKS the other leg to what is still held (modifyOrder); if the stop
// cannot be modified it is cancelled and re-placed at the right size (never oversized, P1). The
// final exit books the P&L of every leg's executed part.

import { describe, it, expect, afterEach, beforeEach } from "bun:test";
import type { Database } from "bun:sqlite";
import { openDb } from "../../src/store/db.ts";
import { MockBroker } from "../../src/broker/mock.ts";
import { OrderManager } from "../../src/execution/orderManager.ts";
import { auditRepo, dayStateRepo, lockoutRepo, ordersRepo, positionsRepo, settingsRepo } from "../../src/store/repositories.ts";
import type { OrderIntent } from "../../src/engine/types.ts";
import { checkMockExitQty } from "../helpers/invariants.ts";

// R1 follow-up review: I7 (no working exit can close more than is held) after EVERY test.
afterEach(() => expect(checkMockExitQty(db, broker)).toEqual([]));

const NOW = new Date("2026-11-30T05:30:00.000Z");
const TODAY = "2026-11-30";
const LONG: OrderIntent = { symbol: "RELIANCE", side: "BUY", qty: 10, product: "MIS", slPct: 1, targetPct: 2, mode: "live" };

let db: Database;
let broker: MockBroker;
let mgr: OrderManager;

beforeEach(() => {
  db = openDb(":memory:");
  settingsRepo.ensureDefault(db);
  dayStateRepo.ensureToday(db, TODAY);
  broker = new MockBroker();
  broker.setLtp("RELIANCE", 2500); // equity order-type swap: a warm LTP, as production always has (the limit_sll entry and flatten read it)
  mgr = new OrderManager(broker, db, () => NOW, undefined, undefined, { unknownLookup: { sleep: async () => {}, ordertagEchoVerified: true } });
  broker.onOrderUpdate((u) => mgr.handleOrderUpdate(u));
});

async function open(intent = LONG): Promise<{ id: number; sl: string; tg: string }> {
  const { entryOrderId, positionId } = await mgr.placeEntry(intent);
  await broker.markFilled(entryOrderId, 2500);
  const p = positionsRepo.getById(db, positionId)!;
  return { id: positionId, sl: p.slOrderId!, tg: p.targetOrderId! };
}
const order = (id: string) => broker.getOrders().find((o) => o.id === id)!;
const row = () => db.query<{ status: string; exit_reason: string | null; pnl: number | null }, []>("SELECT status, exit_reason, pnl FROM positions").get()!;

describe("a partially filled target shrinks the stop", () => {
  it("target 4/10 → stop modified to 6; the stop then fills the rest → stop_loss, P&L of both legs, target cancelled", async () => {
    const { sl, tg } = await open();
    await broker.emitOrderUpdate({ orderId: tg, status: "OPEN", filledQty: 4, avgPrice: 2550 });
    expect(order(sl).qty).toBe(6);
    expect(row().status).toBe("open");
    await broker.markFilled(sl, 2475); // fills its (shrunk) 6
    expect(row()).toEqual({ status: "closed", exit_reason: "stop_loss", pnl: 4 * 50 + 6 * -25 });
    expect(order(tg).status).toBe("CANCELLED");
    expect(lockoutRepo.listSymbols(db, TODAY)).toEqual(["RELIANCE"]);
    expect(dayStateRepo.get(db, TODAY)!.realizedPnl).toBe(50);
  });

  it("target 4/10, then the target completes → target exit for all 10, the stop cancelled", async () => {
    const { sl, tg } = await open();
    await broker.emitOrderUpdate({ orderId: tg, status: "OPEN", filledQty: 4, avgPrice: 2550 });
    await broker.emitOrderUpdate({ orderId: tg, status: "FILLED", filledQty: 10, avgPrice: 2550 });
    expect(row()).toEqual({ status: "closed", exit_reason: "target", pnl: 500 });
    expect(order(sl).status).toBe("CANCELLED");
  });

  it("successive partials keep shrinking; a duplicate partial is a no-op", async () => {
    const { sl, tg } = await open();
    await broker.emitOrderUpdate({ orderId: tg, status: "OPEN", filledQty: 4, avgPrice: 2550 });
    await broker.emitOrderUpdate({ orderId: tg, status: "OPEN", filledQty: 4, avgPrice: 2550 });
    expect(order(sl).qty).toBe(6);
    await broker.emitOrderUpdate({ orderId: tg, status: "OPEN", filledQty: 7, avgPrice: 2550 });
    expect(order(sl).qty).toBe(3);
  });

  it("a stop that cannot be modified is cancelled and re-placed at the held size (P1), never left oversized", async () => {
    const { id, sl, tg } = await open();
    broker.failNextModify();
    await broker.emitOrderUpdate({ orderId: tg, status: "OPEN", filledQty: 4, avgPrice: 2550 });
    expect(order(sl).status).toBe("CANCELLED");
    const p = positionsRepo.getById(db, id)!;
    expect(order(p.slOrderId!)).toMatchObject({ status: "OPEN", qty: 6, side: "SELL", triggerPrice: 2475 });
    expect(ordersRepo.listForPosition(db, id).filter((i) => i.role === "S").map((i) => i.attempt)).toEqual([0, 1]);
    expect(auditRepo.getAll(db).some((a) => a.reason === "alert:P1:partial_exit_stop_replaced")).toBe(true);
  });
});

describe("a partially filled stop shrinks the target", () => {
  it("stop 3/10 → target modified to 7", async () => {
    const { sl, tg } = await open();
    await broker.emitOrderUpdate({ orderId: sl, status: "OPEN", filledQty: 3, avgPrice: 2475 });
    expect(order(tg).qty).toBe(7);
  });
});

describe("shorts are side-correct", () => {
  it("a short's target (BUY) 4/10 → its stop (BUY) shrinks to 6; P&L signs are a short's", async () => {
    const { sl, tg } = await open({ ...LONG, side: "SELL" });
    await broker.emitOrderUpdate({ orderId: tg, status: "OPEN", filledQty: 4, avgPrice: 2450 });
    expect(order(sl)).toMatchObject({ qty: 6, side: "BUY" });
    await broker.markFilled(sl, 2525);
    expect(row()).toEqual({ status: "closed", exit_reason: "stop_loss", pnl: 4 * 50 + 6 * -25 });
  });
});

describe("the supervisor shrinks the stop for a target that partly filled while down", () => {
  it("target 4/10 executed silently → the stop is modified to 6; the row stays open", async () => {
    const { PositionSupervisor } = await import("../../src/execution/supervisor.ts");
    const { sl, tg } = await open();
    broker.fillSilently(tg, 2550, 4);
    broker.setNetPositions([{ symbol: "RELIANCE", qty: 6, product: "MIS" }]);
    // A minute later (the supervisor judges rows untouched for its grace period).
    await new PositionSupervisor({ db, broker, orderManager: mgr, now: () => new Date(NOW.getTime() + 60_000), alert: () => {} }).runOnce();
    expect(order(sl).qty).toBe(6);
    expect(row().status).toBe("open");
  });
});
