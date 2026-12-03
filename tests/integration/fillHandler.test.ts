// Wave 2 R1b — adopt-first, idempotent fill handler (written BEFORE implementation).
//
//   R02  A fill pushed BEFORE the placeOrder response used to be dropped forever (no row matched
//        the order id yet). Now it is matched by ordertag, or buffered (bounded, with a TTL)
//        until the order id is known.
//   R04  A crash between placing the stop and committing it used to mean a SECOND stop on the
//        retry. Now the handler first adopts any tagged leg it already placed.
//   Idempotent: a duplicate / concurrent delivery of the same fill places one stop, one target.
//   Partial fills: protect only the filled quantity; a later fill grows the protection (modify);
//   a partial fill followed by a cancel stays protected for what filled.
//   An entry adopted from the order book that is ALREADY complete is protected at once.

import { describe, it, expect, beforeEach } from "bun:test";
import type { Database } from "bun:sqlite";
import { openDb } from "../../src/store/db.ts";
import { MockBroker } from "../../src/broker/mock.ts";
import { OrderManager, SimulatedCrash } from "../../src/execution/orderManager.ts";
import { auditRepo, dayStateRepo, ordersRepo, positionsRepo, settingsRepo } from "../../src/store/repositories.ts";
import type { OrderIntent } from "../../src/engine/types.ts";

const T0 = new Date("2026-11-30T04:30:00.000Z").getTime();
const TODAY = "2026-11-30";
const INTENT: OrderIntent = { symbol: "RELIANCE", side: "BUY", qty: 10, product: "MIS", slPct: 1, targetPct: 2, mode: "live" };

let db: Database;
let broker: MockBroker;
let mgr: OrderManager;
let clock: number;
let faultAt: string | null;

function manager(): OrderManager {
  const m = new OrderManager(broker, db, () => new Date(clock), undefined, undefined, {
    unknownLookup: { sleep: async () => {} },
    unmatched: { ttlMs: 30_000, max: 3 },
    fault: (point) => {
      if (point === faultAt) {
        faultAt = null;
        throw new SimulatedCrash(point);
      }
    },
  });
  return m;
}

beforeEach(() => {
  db = openDb(":memory:");
  settingsRepo.ensureDefault(db);
  dayStateRepo.ensureToday(db, TODAY);
  broker = new MockBroker();
  broker.setLtp("RELIANCE", 2500); // equity order-type swap: a warm LTP, as production always has (the limit_sll entry and flatten read it)
  clock = T0;
  faultAt = null;
  mgr = manager();
  broker.onOrderUpdate((u) => mgr.handleOrderUpdate(u));
});

const ofType = (t: string) => broker.getOrders().filter((o) => o.type === t);
const working = (t: string) => ofType(t).filter((o) => o.status === "OPEN");
const pos = (id = 1) => positionsRepo.getById(db, id)!;
const errors = (prefix: string) => auditRepo.getAll(db).filter((a) => a.type === "error" && (a.reason ?? "").startsWith(prefix)).length;
const deployed = () => dayStateRepo.get(db, TODAY)!.deployedCapital;

describe("R02 — a fill that arrives before the placeOrder response", () => {
  it("is matched by its ordertag and protected (exactly one stop, one target)", async () => {
    broker.fillBeforeAck("entry", 2500);
    const { positionId } = await mgr.placeEntry(INTENT);
    expect(pos(positionId).status).toBe("open");
    expect(ofType("STOP_LOSS")).toHaveLength(1);
    expect(ofType("TARGET")).toHaveLength(1);
  });

  it("without a tag on the update, it is buffered until the order id is known, then protected", async () => {
    broker.fillBeforeAck("entry", 2500, { echoTag: false });
    const { positionId } = await mgr.placeEntry(INTENT);
    expect(pos(positionId).status).toBe("open");
    expect(ofType("STOP_LOSS")).toHaveLength(1);
    expect(mgr.unmatchedCount()).toBe(0);
  });

  it("a buffered update nobody claims expires after the TTL, loudly", async () => {
    await mgr.handleOrderUpdate({ orderId: "ghost-1", status: "FILLED", avgPrice: 1 });
    expect(mgr.unmatchedCount()).toBe(1);
    clock += 31_000;
    await mgr.handleOrderUpdate({ orderId: "ghost-2", status: "FILLED", avgPrice: 1 });
    expect(mgr.unmatchedCount()).toBe(1); // ghost-1 expired, ghost-2 buffered
    expect(errors("order_update_unmatched_expired")).toBe(1);
  });

  it("the buffer is bounded: the oldest is dropped (audited) beyond the cap", async () => {
    for (const id of ["g1", "g2", "g3", "g4"]) await mgr.handleOrderUpdate({ orderId: id, status: "FILLED", avgPrice: 1 });
    expect(mgr.unmatchedCount()).toBe(3);
    expect(errors("order_update_unmatched_dropped")).toBe(1);
  });

  it("only fills are buffered (a bare OPEN / CANCELLED with nothing filled is not)", async () => {
    await mgr.handleOrderUpdate({ orderId: "x", status: "CANCELLED" });
    await mgr.handleOrderUpdate({ orderId: "y", status: "OPEN" });
    expect(mgr.unmatchedCount()).toBe(0);
  });
});

describe("idempotent + concurrent deliveries", () => {
  it("the same fill delivered twice at once places ONE stop and ONE target", async () => {
    const { entryOrderId } = await mgr.placeEntry(INTENT);
    const u = { orderId: entryOrderId, status: "FILLED" as const, avgPrice: 2500 };
    await Promise.all([mgr.handleOrderUpdate(u), mgr.handleOrderUpdate(u)]);
    expect(ofType("STOP_LOSS")).toHaveLength(1);
    expect(ofType("TARGET")).toHaveLength(1);
    expect(dayStateRepo.get(db, TODAY)!.tradesCount).toBe(1);
  });
});

describe("R04 — a crash between placing a leg and committing it", () => {
  it("after the stop was acked: the restarted handler ADOPTS it (one stop) and places the target", async () => {
    const { entryOrderId, positionId } = await mgr.placeEntry(INTENT);
    faultAt = "fill.after_sl_ack";
    await expect(mgr.handleOrderUpdate({ orderId: entryOrderId, status: "FILLED", avgPrice: 2500 })).rejects.toThrow(SimulatedCrash);
    expect(pos(positionId).status).toBe("pending");
    // Restart: a fresh manager; the fill is delivered again (redelivery or the supervisor).
    mgr = manager();
    await mgr.handleOrderUpdate({ orderId: entryOrderId, status: "FILLED", avgPrice: 2500 });
    expect(ofType("STOP_LOSS")).toHaveLength(1);
    expect(ofType("TARGET")).toHaveLength(1);
    expect(pos(positionId)).toMatchObject({ status: "open", slOrderId: ofType("STOP_LOSS")[0]!.id });
    expect(ordersRepo.listForPosition(db, positionId).filter((i) => i.role === "S").map((i) => i.state)).toEqual(["placed"]);
  });

  it("after both legs were acked: both are adopted, nothing new is placed", async () => {
    const { entryOrderId, positionId } = await mgr.placeEntry(INTENT);
    faultAt = "fill.after_target_ack";
    await expect(mgr.handleOrderUpdate({ orderId: entryOrderId, status: "FILLED", avgPrice: 2500 })).rejects.toThrow(SimulatedCrash);
    mgr = manager();
    await mgr.processEntryFill(positionId, 2500);
    expect(broker.getOrders()).toHaveLength(3);
    expect(pos(positionId)).toMatchObject({ status: "open", targetOrderId: ofType("TARGET")[0]!.id });
  });

  it("the crashed stop never reached the broker: the restart places a fresh attempt", async () => {
    const { entryOrderId, positionId } = await mgr.placeEntry(INTENT);
    faultAt = "before_send.S";
    await expect(mgr.handleOrderUpdate({ orderId: entryOrderId, status: "FILLED", avgPrice: 2500 })).rejects.toThrow(SimulatedCrash);
    broker.setNetPositions([{ symbol: "RELIANCE", qty: 10, product: "MIS" }]);
    mgr = manager();
    await mgr.processEntryFill(positionId, 2500);
    const s = ordersRepo.listForPosition(db, positionId).filter((i) => i.role === "S");
    expect(s.map((i) => [i.attempt, i.state])).toEqual([[0, "failed"], [1, "placed"]]);
    expect(ofType("STOP_LOSS")).toHaveLength(1);
  });
});

describe("partial fills", () => {
  it("protects only the filled part, then grows the protection with each fill", async () => {
    const { entryOrderId, positionId } = await mgr.placeEntry(INTENT);
    await broker.emitOrderUpdate({ orderId: entryOrderId, status: "OPEN", filledQty: 4, avgPrice: 2500 });
    expect(pos(positionId)).toMatchObject({ status: "open", qty: 4 });
    expect(ofType("STOP_LOSS")[0]!.qty).toBe(4);
    expect(ofType("TARGET")[0]!.qty).toBe(4);
    expect(deployed()).toBe(4 * 2500);

    await broker.emitOrderUpdate({ orderId: entryOrderId, status: "OPEN", filledQty: 7, avgPrice: 2500 });
    expect(pos(positionId).qty).toBe(7);
    expect(ofType("STOP_LOSS")).toHaveLength(1); // modified, not a second stop
    expect(ofType("STOP_LOSS")[0]!.qty).toBe(7);

    await broker.emitOrderUpdate({ orderId: entryOrderId, status: "FILLED", filledQty: 10, avgPrice: 2501 });
    expect(pos(positionId)).toMatchObject({ qty: 10, entryPrice: 2501 });
    expect(ofType("STOP_LOSS")[0]!.qty).toBe(10);
    expect(ofType("TARGET")[0]!.qty).toBe(10);
    expect(deployed()).toBeCloseTo(10 * 2501, 6);
    expect(dayStateRepo.get(db, TODAY)!.tradesCount).toBe(1);
  });

  it("a partial fill followed by a cancel stays protected for the filled quantity", async () => {
    const { entryOrderId, positionId } = await mgr.placeEntry(INTENT);
    await broker.emitOrderUpdate({ orderId: entryOrderId, status: "OPEN", filledQty: 4, avgPrice: 2500 });
    await broker.emitOrderUpdate({ orderId: entryOrderId, status: "CANCELLED", filledQty: 4, avgPrice: 2500 });
    expect(pos(positionId)).toMatchObject({ status: "open", qty: 4 });
    expect(working("STOP_LOSS")).toHaveLength(1);
  });

  it("a cancel that reports a fill (no partial seen before) protects that fill", async () => {
    const { entryOrderId, positionId } = await mgr.placeEntry(INTENT);
    await broker.emitOrderUpdate({ orderId: entryOrderId, status: "CANCELLED", filledQty: 3, avgPrice: 2500 });
    expect(pos(positionId)).toMatchObject({ status: "open", qty: 3 });
    expect(ofType("STOP_LOSS")[0]!.qty).toBe(3);
  });

  it("if the stop cannot be grown, the unprotected extra is flattened (never naked)", async () => {
    const { entryOrderId, positionId } = await mgr.placeEntry(INTENT);
    await broker.emitOrderUpdate({ orderId: entryOrderId, status: "OPEN", filledQty: 4, avgPrice: 2500 });
    broker.failNextModify();
    await broker.emitOrderUpdate({ orderId: entryOrderId, status: "FILLED", filledQty: 10, avgPrice: 2500 });
    expect(pos(positionId).qty).toBe(4);
    const flat = broker.getOrders().filter((o) => o.purpose === "flatten");
    expect(flat).toHaveLength(1);
    expect(flat[0]).toMatchObject({ qty: 6, side: "SELL" });
    expect(errors("partial_fill_growth_unprotected")).toBe(1);
  });
});

describe("an adopted entry that is already complete in the order book", () => {
  it("is protected at once, and the late FILLED update does not double it", async () => {
    broker.timeoutNextPlace("entry", { accepted: true, status: "FILLED", fillPrice: 2500 });
    const { entryOrderId, positionId } = await mgr.placeEntry(INTENT);
    expect(pos(positionId).status).toBe("open");
    expect(ofType("STOP_LOSS")).toHaveLength(1);
    await mgr.handleOrderUpdate({ orderId: entryOrderId, status: "FILLED", avgPrice: 2500 });
    expect(ofType("STOP_LOSS")).toHaveLength(1);
    expect(ofType("TARGET")).toHaveLength(1);
  });
});
