// R1 last pass (reviewer 2 at fdc9235, APPROVED_WITH_NITS) — /tmp/r1rev6/tests/scratch/final.test.ts,
// folded into reviewer 1's last-pass round. Written BEFORE the fix.
//
//   1  re-open vs the surplus cancel: orphanPositions (re-open) runs BEFORE orphanOrders, and
//      reopenHeld treats a leg as working only if its intent was not finished after the snapshot.
//   2  pointer terminal + a late leg open → the late leg is ADOPTED (not cancelled, nothing new placed).
//   3  snapshot-aware guard: a late failed / absent leg working in the snapshot is counted from the
//      START of the pass (resurrected), so no deadline flatten / re-arm runs next to it;
//      flattenOpenPosition also cancels such legs (not only `unknown` ones).

import { describe, it, expect, beforeEach, afterEach } from "bun:test";
import type { Database } from "bun:sqlite";
import { openDb } from "../../src/store/db.ts";
import { MockBroker } from "../../src/broker/mock.ts";
import { OrderManager } from "../../src/execution/orderManager.ts";
import { PositionSupervisor } from "../../src/execution/supervisor.ts";
import { dayStateRepo, ordersRepo, positionsRepo, settingsRepo } from "../../src/store/repositories.ts";
import type { OrderIntent } from "../../src/engine/types.ts";
import { checkMockExitQty } from "../helpers/invariants.ts";

const INTENT: OrderIntent = { symbol: "RELIANCE", side: "BUY", qty: 10, product: "MIS", slPct: 1, targetPct: 2, mode: "live" };
let clock: number;
let db: Database;
let broker: MockBroker;
let mgr: OrderManager;
let alerts: string[];

beforeEach(() => {
  clock = Date.parse("2026-11-30T05:30:00.000Z");
  db = openDb(":memory:");
  settingsRepo.ensureDefault(db);
  dayStateRepo.ensureToday(db, "2026-11-30");
  broker = new MockBroker();
  broker.setLtp("RELIANCE", 2500);
  alerts = [];
  mgr = new OrderManager(broker, db, () => new Date(clock), undefined, undefined, { unknownLookup: { sleep: async () => {}, ordertagEchoVerified: true } });
  broker.onOrderUpdate((u) => mgr.handleOrderUpdate(u));
});
afterEach(() => expect(checkMockExitQty(db, broker)).toEqual([]));

const sup = () =>
  new PositionSupervisor({ db, broker, orderManager: mgr, now: () => new Date(clock), alert: (a) => void alerts.push(a.code), ordertagEchoVerified: true, inTradingWindow: () => true });
const pass = async (stepMs = 15_000) => {
  clock += stepMs;
  await sup().runOnce();
};
const stops = () => broker.getOrders().filter((o) => o.purpose === "stop");
const wk = () => stops().filter((o) => o.status === "OPEN");
const HELD = [{ symbol: "RELIANCE", qty: 10, product: "MIS" as const }];

async function openPosition(): Promise<number> {
  const { entryOrderId, positionId } = await mgr.placeEntry(INTENT);
  await broker.markFilled(entryOrderId, 2500);
  return positionId;
}

/** A same-day stop attempt the books marked failed (absent), working at the broker with its tag. */
function lateStop(positionId: number, id = "late"): void {
  const tag = `B261130S${positionId.toString(36).padStart(6, "0")}9`;
  const iid = ordersRepo.insertIntent(db, {
    positionId, role: "S", attempt: 9, ordertag: tag, mode: "live", symbol: "RELIANCE", instrument: null, side: "SELL",
    positionSide: "LONG", qty: 10, kind: "STOPLOSS_MARKET", product: "MIS", triggerPrice: 2475, limitPrice: null, traceId: null, at: new Date(clock - 120_000),
  });
  ordersRepo.markFailed(db, iid, "proven_absent", new Date(clock - 120_000), "absent");
  broker.addExternalOrder({ id, symbol: "RELIANCE", side: "SELL", qty: 10, kind: "STOPLOSS_MARKET", triggerPrice: 2475, ordertag: tag });
}

describe("1 — re-open vs the surplus cancel", () => {
  it("F1 (reviewer): a 'manual' close whose stop cancel failed, then held again → the still-working stop is kept and is the pointer on every pass", async () => {
    const id = await openPosition();
    broker.addExternalTrade({ orderId: "M1", symbol: "RELIANCE", side: "SELL", qty: 10, price: 2490, product: "MIS" });
    broker.setNetPositions([]);
    const real = broker.cancelOrder.bind(broker);
    let fails = 2;
    broker.cancelOrder = async (oid, o) => {
      if (fails-- > 0) throw new Error("NETWORK");
      return real(oid, o);
    };
    for (let i = 0; i < 4 && positionsRepo.getById(db, id)!.status === "open"; i++) await pass(60_000);
    expect(positionsRepo.getById(db, id)!.status).toBe("closed");
    expect(wk()).toHaveLength(1); // its stop is still working at the broker
    broker.setNetPositions(HELD);
    (broker as unknown as { externalTrades: unknown[] }).externalTrades.length = 0;
    for (let i = 0; i < 6; i++) {
      await pass(i === 0 ? 60_000 : 15_000);
      const r = positionsRepo.getById(db, id)!;
      expect(r.status).toBe("open");
      expect(wk().map((o) => o.id)).toEqual([r.slOrderId!]); // HEAD: 0 working, pointer on a cancelled stop
    }
  });

  it("reopenHeld never revives a leg whose intent was finished AFTER the snapshot (re-arms instead)", async () => {
    const id = await openPosition();
    const sl = positionsRepo.getById(db, id)!.slOrderId!;
    // A manual square-off corroborates the flat; the close's leg cancels fail (the stop stays working).
    broker.addExternalTrade({ orderId: "M1", symbol: "RELIANCE", side: "SELL", qty: 10, price: 2490, product: "MIS" });
    const real = broker.cancelOrder.bind(broker);
    broker.cancelOrder = async () => {
      throw new Error("NETWORK");
    };
    broker.setNetPositions([]);
    for (let i = 0; i < 4 && positionsRepo.getById(db, id)!.status === "open"; i++) await pass(60_000);
    expect(positionsRepo.getById(db, id)!.status).toBe("closed");
    broker.cancelOrder = real;
    const snapshotAt = new Date(clock);
    const stale = await broker.listOrders("live");
    clock += 1_000;
    await broker.cancelOrder(sl, { variety: "STOPLOSS" }); // cancelled after the snapshot …
    const sIntent = ordersRepo.getByBrokerOrderId(db, sl)!;
    ordersRepo.resurrect(db, sIntent.id, sl, new Date(clock)); // what the pass did first (resurrect) …
    ordersRepo.markDone(db, sIntent.id, new Date(clock), "cancelled as surplus"); // … then lateLeg's cancel
    broker.setNetPositions(HELD);
    const r = await mgr.reopenHeld(id, stale, snapshotAt);
    expect(r.reopened).toBe(true);
    expect(r.rearmed).toBeGreaterThanOrEqual(1);
    const p = positionsRepo.getById(db, id)!;
    expect(wk().map((o) => o.id)).toEqual([p.slOrderId!]);
  });
});

describe("2 — the pointer is terminal and a late leg is open → adopt it", () => {
  it("RMS cancelled the current stop; a late (absent-judged) stop is working → adopted, nothing new placed", async () => {
    const id = await openPosition();
    broker.setNetPositions(HELD);
    const sl = positionsRepo.getById(db, id)!.slOrderId!;
    broker.setOrderStatus(sl, "CANCELLED");
    lateStop(id);
    const before = stops().length;
    await pass(60_000);
    await pass();
    expect(stops().length).toBe(before); // no fresh stop
    expect(positionsRepo.getById(db, id)!.slOrderId).toBe("late");
    expect(wk().map((o) => o.id)).toEqual(["late"]);
  });
});

describe("3 — snapshot-aware guard", () => {
  it("a pending row at its naked deadline with a late stop actually working → never flattened next to it", async () => {
    const { entryOrderId, positionId } = await mgr.placeEntry(INTENT);
    broker.setNetPositions(HELD);
    broker.failNextStopLoss(new Error("rms"));
    broker.failNextFlatten(new Error("rms"));
    await broker.markFilled(entryOrderId, 2500);
    expect(positionsRepo.getById(db, positionId)!.status).toBe("pending");
    positionsRepo.setNakedSince(db, positionId, new Date(clock - 10 * 60_000)); // long past the deadline
    lateStop(positionId);
    await pass(60_000);
    expect(broker.getOrders().filter((o) => o.purpose === "flatten")).toHaveLength(0);
    expect(wk().map((o) => o.id)).toEqual(["late"]);
  });

  it("flattenOpenPosition also cancels a working non-current leg of ours (not only unknown ones)", async () => {
    const id = await openPosition();
    broker.setNetPositions(HELD);
    lateStop(id);
    await pass(60_000); // the late stop is resurrected (and, being surplus, cancelled) — re-add one placed
    const tag = `B261130S${id.toString(36).padStart(6, "0")}8`;
    const iid = ordersRepo.insertIntent(db, {
      positionId: id, role: "S", attempt: 8, ordertag: tag, mode: "live", symbol: "RELIANCE", instrument: null, side: "SELL",
      positionSide: "LONG", qty: 10, kind: "STOPLOSS_MARKET", product: "MIS", triggerPrice: 2475, limitPrice: null, traceId: null, at: new Date(clock),
    });
    broker.addExternalOrder({ id: "extra", symbol: "RELIANCE", side: "SELL", qty: 10, kind: "STOPLOSS_MARKET", triggerPrice: 2475, ordertag: tag });
    ordersRepo.markPlaced(db, iid, "extra", new Date(clock));
    await mgr.deadlineFlatten(id, 10, await broker.listOrders("live"));
    expect(broker.getOrders().find((o) => o.id === "extra")!.status).toBe("CANCELLED");
    expect(wk()).toHaveLength(0);
    expect(positionsRepo.getById(db, id)!.status).toBe("closed");
  });
});
