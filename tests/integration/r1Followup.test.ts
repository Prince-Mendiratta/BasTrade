// R1 follow-up decisions (written BEFORE the change):
//   1. The protective-leg (stop / target / flatten) order-book reads run at 0 / 1.5 / 1.5 s
//      (entries keep 0 / 2.5 / 2.5 s) — a shorter naked window for a stop.
//   2. A filled entry with NO price anywhere (book, trade book, update) is still flattened (I4),
//      and that raises a P1 naming the reason: alert:P1:entry_unpriced_flattened.
//   3. Partial exits: when the TARGET cannot be shrunk (a partial stop fill), it is cancelled and
//      RE-PLACED at the remaining quantity (attempt bumped), like the stop.

import { describe, it, expect, afterEach } from "bun:test";
import { checkMockExitQty } from "../helpers/invariants.ts";
import { openDb } from "../../src/store/db.ts";
import { MockBroker } from "../../src/broker/mock.ts";
import { OrderManager } from "../../src/execution/orderManager.ts";
import { auditRepo, dayStateRepo, ordersRepo, positionsRepo, settingsRepo } from "../../src/store/repositories.ts";
import type { OrderIntent } from "../../src/engine/types.ts";

const NOW = new Date("2026-11-30T05:30:00.000Z");
const INTENT: OrderIntent = { symbol: "RELIANCE", side: "BUY", qty: 10, product: "MIS", slPct: 1, targetPct: 2, mode: "live" };

const built: { db: ReturnType<typeof openDb>; broker: MockBroker }[] = [];
// R1 follow-up review: I7 after every test.
afterEach(() => {
  for (const b of built.splice(0)) expect(checkMockExitQty(b.db, b.broker)).toEqual([]);
});

function build() {
  const db = openDb(":memory:");
  settingsRepo.ensureDefault(db);
  dayStateRepo.ensureToday(db, "2026-11-30");
  const broker = new MockBroker();
  broker.setLtp("RELIANCE", 2500); // equity order-type swap: a warm LTP, as production always has (the limit_sll entry and flatten read it)
  const slept: number[] = [];
  const mgr = new OrderManager(broker, db, () => NOW, undefined, undefined, {
    unknownLookup: { sleep: async (ms) => void slept.push(ms), ordertagEchoVerified: true },
  });
  broker.onOrderUpdate((u) => mgr.handleOrderUpdate(u));
  built.push({ db, broker });
  return { db, broker, mgr, slept };
}

describe("protective-leg read schedule", () => {
  it("a stop with an unknown outcome is looked up at 0 / 1.5 / 1.5 s", async () => {
    const { broker, mgr, slept } = build();
    const { entryOrderId } = await mgr.placeEntry(INTENT);
    broker.setNetPositions([{ symbol: "RELIANCE", qty: 10, product: "MIS" }]);
    broker.timeoutNextPlace("stop", { accepted: false });
    slept.length = 0;
    await broker.markFilled(entryOrderId, 2500);
    expect(slept.slice(0, 3)).toEqual([0, 1500, 1500]);
  });

  it("an entry keeps 0 / 2.5 / 2.5 s", async () => {
    const { broker, mgr, slept } = build();
    broker.timeoutNextPlace("entry", { accepted: false });
    await mgr.placeEntry(INTENT).catch(() => {});
    expect(slept.slice(0, 3)).toEqual([0, 2500, 2500]);
  });
});

describe("a filled entry with no price anywhere", () => {
  it("is flattened (I4) and raises a P1 naming the reason", async () => {
    const { db, broker, mgr } = build();
    broker.timeoutNextPlace("entry", { accepted: true, status: "FILLED" }); // no price in any book
    await mgr.placeEntry(INTENT).catch(() => {});
    expect(positionsRepo.getById(db, 1)!.status).toBe("closed");
    expect(broker.getOrders().filter((o) => o.purpose === "flatten")).toHaveLength(1);
    const p1 = auditRepo.getAll(db).filter((a) => a.reason === "alert:P1:entry_unpriced_flattened");
    expect(p1).toHaveLength(1);
  });
});

describe("partial exit: a target that cannot be shrunk is re-placed at the remaining quantity", () => {
  it("stop 3/10 + modify failure → old target cancelled, new target for 7 (attempt 1), P1", async () => {
    const { db, broker, mgr } = build();
    const { entryOrderId, positionId } = await mgr.placeEntry(INTENT);
    await broker.markFilled(entryOrderId, 2500);
    const p = positionsRepo.getById(db, positionId)!;
    broker.failNextModify();
    await broker.emitOrderUpdate({ orderId: p.slOrderId!, status: "OPEN", filledQty: 3, avgPrice: 2475 });
    const old = broker.getOrders().find((o) => o.id === p.targetOrderId)!;
    expect(old.status).toBe("CANCELLED");
    const now = positionsRepo.getById(db, positionId)!;
    const fresh = broker.getOrders().find((o) => o.id === now.targetOrderId)!;
    expect(fresh).toMatchObject({ status: "OPEN", qty: 7, side: "SELL", limitPrice: 2550 });
    expect(ordersRepo.listForPosition(db, positionId).filter((i) => i.role === "T").map((i) => i.attempt)).toEqual([0, 1]);
    expect(auditRepo.getAll(db).some((a) => a.reason === "alert:P1:partial_exit_target_replaced")).toBe(true);
  });
});
