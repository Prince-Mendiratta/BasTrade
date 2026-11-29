// R1 review part 2 (fills + supervisor at a5f80de) — every finding reproduced first, then fixed.
// Built from the reviewer's scratch repros (/tmp/r1rev2/tests/scratch: review / drill / dbg).
//
//   C1  the supervisor must not close live rows from a stale snapshot (fresh rows skipped; a row
//       is closed as an external exit only when seen flat on TWO passes AND corroborated) and
//       cancels only the row's CURRENT DB legs, under the position lock
//   C2  partial exits reduce the HELD quantity; every later stop / target / flatten is sized from
//       it (never a reverse position); intents follow modifies; a cancelled leg's pointer is nulled
//   H1  a stop is re-placed only after the old one is proven gone (cancel acked / book shows it);
//       an ambiguous modify keeps the old stop (P1) — never two working stops
//   H2  the orphan pass never cancels our own working FLATTEN, nor a position-reducing order
//   H3  re-arm reuses the pass snapshot; a non-evidence unresolved stop HOLDS (P1), never flattens
//   M1  alertOnce for the repeating supervisor alerts · M2 a mixed account holds the re-arm
//   M3  money math after partials (settlement books only the remainder; a replaced stop's fills
//       count) · M4 the poller forwards partial fills · L1 a failed drained update is kept ·
//   L2  kick() during a pass reruns it · I7 working exit-side qty ≤ held qty everywhere

import { describe, it, expect, beforeEach } from "bun:test";
import type { Database } from "bun:sqlite";
import { openDb } from "../../src/store/db.ts";
import { MockBroker } from "../../src/broker/mock.ts";
import { OrderManager } from "../../src/execution/orderManager.ts";
import { PositionSupervisor, type SupervisorAlert } from "../../src/execution/supervisor.ts";
import { OrderPoller } from "../../src/broker/orderPoller.ts";
import { ReconcilerLoop } from "../../src/execution/reconcilerLoop.ts";
import { auditRepo, dayStateRepo, ordersRepo, positionsRepo, settingsRepo } from "../../src/store/repositories.ts";
import type { OrderIntent } from "../../src/engine/types.ts";
import type { OrderUpdate } from "../../src/broker/types.ts";
import { checkMockExitQty } from "../helpers/invariants.ts";

const T0 = Date.parse("2026-11-30T05:30:00.000Z");
const TODAY = "2026-11-30";
const INTENT: OrderIntent = { symbol: "RELIANCE", side: "BUY", qty: 10, product: "MIS", slPct: 1, targetPct: 2, mode: "live" };
let db: Database;
let broker: MockBroker;
let mgr: OrderManager;
let alerts: SupervisorAlert[];
let clock: number;
const sup = () =>
  new PositionSupervisor({ db, broker, orderManager: mgr, now: () => new Date(clock), alert: (a) => void alerts.push(a), ordertagEchoVerified: true });
const working = (p: string) => broker.getOrders().filter((o) => o.purpose === p && o.status === "OPEN");
const pos = (id = 1) => positionsRepo.getById(db, id)!;
const later = (ms = 60_000) => (clock += ms);
const i7 = () => expect(checkMockExitQty(db, broker)).toEqual([]);

beforeEach(() => {
  db = openDb(":memory:");
  settingsRepo.ensureDefault(db);
  dayStateRepo.ensureToday(db, TODAY);
  broker = new MockBroker();
  broker.setLtp("RELIANCE", 2500);
  alerts = [];
  clock = T0;
  mgr = new OrderManager(broker, db, () => new Date(clock), undefined, undefined, { unknownLookup: { sleep: async () => {}, ordertagEchoVerified: true } });
  broker.onOrderUpdate((u) => mgr.handleOrderUpdate(u));
});

async function openPos(): Promise<{ id: number; sl: string; tg: string }> {
  const { entryOrderId, positionId } = await mgr.placeEntry(INTENT);
  await broker.markFilled(entryOrderId, 2500);
  const p = pos(positionId);
  return { id: positionId, sl: p.slOrderId!, tg: p.targetOrderId! };
}

describe("C1 — no closing from a stale snapshot", () => {
  it("(a) an entry placed DURING the snapshot is not closed; its fill is protected", async () => {
    let entryId = "";
    const realHold = broker.listHoldings.bind(broker);
    broker.listHoldings = async (...a) => {
      entryId = (await mgr.placeEntry(INTENT)).entryOrderId;
      return realHold(...a);
    };
    await sup().runOnce();
    broker.listHoldings = realHold;
    expect(pos().status).toBe("pending");
    await broker.markFilled(entryId, 2500);
    expect(pos().status).toBe("open");
    expect(working("stop")).toHaveLength(1);
  });

  it("(b) a fill handled DURING the snapshot: the fresh open row is not closed and its legs survive the next pass", async () => {
    const { entryOrderId } = await mgr.placeEntry(INTENT);
    const realHold = broker.listHoldings.bind(broker);
    broker.listHoldings = async (...a) => {
      await broker.markFilled(entryOrderId, 2500);
      return realHold(...a);
    };
    broker.setNetPositions([]); // the net read happened before the fill
    await sup().runOnce();
    broker.listHoldings = realHold;
    expect(pos().status).toBe("open");
    broker.setNetPositions([{ symbol: "RELIANCE", qty: 10, product: "MIS" }]);
    later();
    await sup().runOnce();
    expect(working("stop")).toHaveLength(1);
    expect(working("target")).toHaveLength(1);
  });

  it("a flat broker closes a row only on the SECOND consecutive flat pass", async () => {
    await openPos();
    for (const o of working("stop").concat(working("target"))) broker.setOrderStatus(o.id, "CANCELLED");
    // The trader squared it off by hand (R1 final G1: a trade book still showing only our BUY
    // would contradict the flat book).
    broker.addExternalTrade({ orderId: "MAN-S", symbol: "RELIANCE", side: "SELL", qty: 10, price: 2505, product: "MIS" });
    broker.setNetPositions([]);
    later();
    await sup().runOnce();
    expect(pos().status).toBe("open"); // first sighting only
    later(15_000);
    await sup().runOnce();
    expect(pos().status).toBe("closed");
  });

  it("seen holding again between the passes → the flat sighting is cleared", async () => {
    await openPos();
    broker.setNetPositions([]);
    later();
    await sup().runOnce();
    broker.setNetPositions([{ symbol: "RELIANCE", qty: 10, product: "MIS" }]);
    later(15_000);
    await sup().runOnce();
    broker.setNetPositions([]);
    later(15_000);
    await sup().runOnce();
    expect(pos().status).toBe("open"); // a single flat sighting again, not two in a row
  });

  it("flat + working legs and no untracked exit trade → not corroborated: NOT closed, P1", async () => {
    await openPos(); // stop + target still working at the broker
    // (R1 final G1) the trade book unreadable: no corroboration either way.
    broker.listTrades = async () => {
      throw new Error("tradebook down");
    };
    broker.setNetPositions([]);
    for (let i = 0; i < 3; i++) {
      later(15_000);
      await sup().runOnce();
    }
    expect(pos().status).toBe("open");
    expect(working("stop")).toHaveLength(1);
    expect(alerts.some((a) => a.code === "flat_uncorroborated")).toBe(true);
  });

  it("flat + an untracked exit trade corroborates even with legs working: cancel the DB legs, close", async () => {
    await openPos();
    broker.setNetPositions([]);
    broker.addExternalTrade({ orderId: "manual-1", symbol: "RELIANCE", side: "SELL", qty: 10, price: 2510, product: "MIS" });
    later();
    await sup().runOnce();
    later(15_000);
    await sup().runOnce();
    expect(pos().status).toBe("closed");
    expect(working("stop")).toHaveLength(0);
    expect(working("target")).toHaveLength(0);
  });
});

describe("C2 — partial exits reduce the held quantity", () => {
  it("target 4/10, then the (shrunk) stop is cancelled externally → the re-armed stop is for 6", async () => {
    const { id, sl, tg } = await openPos();
    await broker.emitOrderUpdate({ orderId: tg, status: "OPEN", filledQty: 4, avgPrice: 2550 });
    broker.fillSilently(tg, 2550, 4);
    broker.setOrderStatus(sl, "CANCELLED");
    broker.setNetPositions([{ symbol: "RELIANCE", qty: 6, product: "MIS" }]);
    later();
    await sup().runOnce();
    expect(working("stop").map((s) => s.qty)).toEqual([6]);
    expect(pos(id).status).toBe("open");
    i7();
  });

  it("stop 4/10, target modify fails → target re-placed for 6 (pointer moved); a later re-arm stays ≤ 6", async () => {
    const { id, sl } = await openPos();
    broker.failNextModify();
    broker.fillSilently(sl, 2475, 4);
    await broker.emitOrderUpdate({ orderId: sl, status: "OPEN", filledQty: 4, avgPrice: 2475 });
    broker.setNetPositions([{ symbol: "RELIANCE", qty: 6, product: "MIS" }]);
    later();
    await sup().runOnce();
    expect(working("target").map((t) => t.qty)).toEqual([6]);
    expect(pos(id).targetOrderId).toBe(working("target")[0]!.id);
    i7();
  });

  it("a cancelled leg that could not be re-placed has its pointer nulled", async () => {
    const { id, sl, tg } = await openPos();
    broker.failNextModify();
    broker.failNextTarget(new Error("rms reject"));
    await broker.emitOrderUpdate({ orderId: sl, status: "OPEN", filledQty: 4, avgPrice: 2475 });
    expect(broker.getOrders().find((o) => o.id === tg)!.status).toBe("CANCELLED");
    expect(pos(id).targetOrderId).toBeNull();
  });

  it("the leg intents follow a modify (their qty is what the broker holds)", async () => {
    const { id, tg } = await openPos();
    await broker.emitOrderUpdate({ orderId: tg, status: "OPEN", filledQty: 4, avgPrice: 2550 });
    const s = ordersRepo.listForPosition(db, id).find((i) => i.role === "S")!;
    expect(s.qty).toBe(6);
  });

  it("a flatten after a partial exit sells only what is held", async () => {
    const { id, sl, tg } = await openPos();
    await broker.emitOrderUpdate({ orderId: tg, status: "OPEN", filledQty: 4, avgPrice: 2550 });
    broker.setOrderStatus(sl, "CANCELLED");
    broker.setNetPositions([{ symbol: "RELIANCE", qty: 6, product: "MIS" }]);
    broker.failNextStopLoss(new Error("rms reject")); // the re-arm is definitely rejected → flatten
    later();
    await sup().runOnce();
    const flat = broker.getOrders().filter((o) => o.purpose === "flatten");
    expect(flat.map((f) => f.qty)).toEqual([6]);
    expect(pos(id).status).toBe("closed");
  });

  it("M3: a protect_failed row after a partial exit books the remainder + the executed part", async () => {
    const { id, sl, tg } = await openPos();
    await broker.emitOrderUpdate({ orderId: tg, status: "OPEN", filledQty: 4, avgPrice: 2550 });
    broker.setOrderStatus(sl, "CANCELLED");
    broker.setNetPositions([{ symbol: "RELIANCE", qty: 6, product: "MIS" }]);
    broker.failNextStopLoss(new Error("rms reject"));
    later();
    await sup().runOnce();
    const flatId = pos(id).flattenOrderId!;
    broker.setOrderStatus(flatId, "FILLED");
    broker.fillSilently(flatId, 2490);
    broker.setNetPositions([]);
    later(15_000);
    await sup().runOnce();
    expect(db.query<{ pnl: number }, []>("SELECT pnl FROM positions").get()!.pnl).toBe(4 * 50 + 6 * -10);
    expect(dayStateRepo.get(db, TODAY)!.deployedCapital).toBe(0);
  });
});

describe("H1 — never two working stops", () => {
  it("modify fails AND the cancel keeps failing → the old stop is kept (P1), no second stop", async () => {
    const { tg } = await openPos();
    broker.failNextModify(new Error("AB4009 rejected"));
    const realCancel = broker.cancelOrder.bind(broker);
    let n = 0;
    broker.cancelOrder = async (id, o) => {
      if (n++ < 2) throw new Error("NETWORK"); // the cancel and its one retry
      return realCancel(id, o);
    };
    await broker.emitOrderUpdate({ orderId: tg, status: "OPEN", filledQty: 4, avgPrice: 2550 });
    expect(working("stop")).toHaveLength(1);
    expect(auditRepo.getAll(db).some((a) => a.reason === "alert:P1:partial_exit_stop_oversized")).toBe(true);
  });

  it("an ambiguous modify (timeout) keeps the old stop and does not re-place", async () => {
    const { BrokerError } = await import("../../src/broker/smartApiRest.ts");
    const { sl, tg } = await openPos();
    broker.failNextModify(new BrokerError("TIMEOUT", "slow"));
    await broker.emitOrderUpdate({ orderId: tg, status: "OPEN", filledQty: 4, avgPrice: 2550 });
    expect(working("stop").map((s) => s.id)).toEqual([sl]);
  });

  it("the supervisor shrinks an oversized working stop to the held quantity", async () => {
    const { tg } = await openPos();
    broker.failNextModify(new Error("AB4009 rejected"));
    const realCancel = broker.cancelOrder.bind(broker);
    let n = 0;
    broker.cancelOrder = async (id, o) => {
      if (n++ < 2) throw new Error("NETWORK"); // the cancel and its one retry
      return realCancel(id, o);
    };
    await broker.emitOrderUpdate({ orderId: tg, status: "OPEN", filledQty: 4, avgPrice: 2550 });
    broker.fillSilently(tg, 2550, 4);
    broker.setNetPositions([{ symbol: "RELIANCE", qty: 6, product: "MIS" }]);
    later();
    await sup().runOnce();
    expect(working("stop").map((s) => s.qty)).toEqual([6]);
    i7();
  });
});

describe("H2 — our own working flatten is never cancelled", () => {
  it("a protect_failed row's flatten still working is NOT cancelled by the orphan pass (alert instead)", async () => {
    broker.failNextStopLoss();
    const { entryOrderId, positionId } = await mgr.placeEntry(INTENT);
    await broker.markFilled(entryOrderId, 2500);
    const p = pos(positionId);
    broker.setOrderStatus(p.flattenOrderId!, "OPEN"); // stuck (circuit / freeze)
    broker.setNetPositions([{ symbol: "RELIANCE", qty: 10, product: "MIS" }]);
    later();
    await sup().runOnce();
    expect(broker.getOrders().find((o) => o.id === p.flattenOrderId)!.status).toBe("OPEN");
    expect(alerts.some((a) => a.code === "flatten_working")).toBe(true);
  });

  it("a stale tagged leg that would REDUCE a held position is alerted, not cancelled", async () => {
    await openPos();
    broker.addExternalOrder({ id: "stale-S", symbol: "RELIANCE", side: "SELL", qty: 10, kind: "STOPLOSS_MARKET", ordertag: "B261127S0000090" });
    broker.setNetPositions([{ symbol: "RELIANCE", qty: 10, product: "MIS" }]);
    later();
    await sup().runOnce();
    expect(broker.getOrders().find((o) => o.id === "stale-S")!.status).toBe("OPEN");
    expect(alerts.some((a) => a.code === "orphan_order_reducing")).toBe(true);
  });
});

describe("H3 — re-arm holds on a non-evidence unresolved stop", () => {
  it("an unresolvable stop on entry fill HOLDS (P1, no flatten); the supervisor later adopts it", async () => {
    const { entryOrderId, positionId } = await mgr.placeEntry(INTENT);
    broker.timeoutNextPlace("stop", { accepted: true });
    broker.failNextOrderBookReads(3);
    await broker.markFilled(entryOrderId, 2500);
    expect(broker.getOrders().filter((o) => o.purpose === "flatten")).toHaveLength(0);
    expect(pos(positionId).status).toBe("pending");
    expect(auditRepo.getAll(db).some((a) => a.reason === "alert:P1:stop_unresolved_hold")).toBe(true);
    broker.setNetPositions([{ symbol: "RELIANCE", qty: 10, product: "MIS" }]);
    later();
    await sup().runOnce();
    expect(pos(positionId).status).toBe("open");
    expect(working("stop")).toHaveLength(1);
  });
});

describe("M1 / M2", () => {
  it("M1: the repeating supervisor alerts fire once per row per day", async () => {
    await openPos();
    broker.setNetPositions([{ symbol: "RELIANCE", qty: 4, product: "MIS" }]); // partly gone, not ours
    for (let i = 0; i < 3; i++) {
      later(15_000);
      await sup().runOnce();
    }
    expect(alerts.filter((a) => a.code === "position_partially_exited_externally")).toHaveLength(1);
  });

  it("M2: untracked trades in the symbol today (a mixed account) → P1 and hold, no re-arm", async () => {
    const { sl } = await openPos();
    broker.setOrderStatus(sl, "CANCELLED");
    broker.addExternalTrade({ orderId: "trader-1", symbol: "RELIANCE", side: "BUY", qty: 5, price: 2490, product: "MIS" });
    broker.setNetPositions([{ symbol: "RELIANCE", qty: 15, product: "MIS" }]);
    later();
    await sup().runOnce();
    expect(working("stop")).toHaveLength(0);
    expect(alerts.some((a) => a.code === "mixed_account_hold")).toBe(true);
  });
});

describe("M4 / L1 / L2", () => {
  it("M4: the poller forwards a partial fill (open order with filledQty > 0)", async () => {
    const seen: OrderUpdate[] = [];
    const b = new MockBroker();
    const { orderId } = await b.placeOrder({ purpose: "entry", positionSide: "LONG", symbol: "X", qty: 10, product: "MIS", side: "BUY", kind: "MARKET" });
    b.fillSilently(orderId, 100, 4);
    const poller = new OrderPoller({
      broker: { listOrders: () => b.listOrders(), emitOrderUpdate: async (u: OrderUpdate) => void seen.push(u) },
    });
    await poller.pollOnce();
    await poller.pollOnce();
    expect(seen).toEqual([expect.objectContaining({ orderId, status: "OPEN", filledQty: 4, avgPrice: 100 })]);
  });

  it("L1: a buffered update whose handling throws stays buffered (audited)", async () => {
    await mgr.handleOrderUpdate({ orderId: "late-1", status: "FILLED", avgPrice: 2500, ordertag: "B261130E0000010" });
    expect(mgr.unmatchedCount()).toBe(1);
    const m = mgr as unknown as { applyTo: (...a: unknown[]) => Promise<void>; route: (...a: unknown[]) => unknown };
    m.route = (u: unknown) => ((u as OrderUpdate).orderId === "late-1" ? { kind: "entry", positionId: 1 } : null);
    m.applyTo = async () => {
      throw new Error("db busy");
    };
    await mgr.handleOrderUpdate({ orderId: "other", status: "OPEN" }); // triggers a drain
    expect(mgr.unmatchedCount()).toBe(1);
    expect(auditRepo.getAll(db).some((a) => (a.reason ?? "").startsWith("order_update_drain_failed"))).toBe(true);
  });

  it("L2: kick() during a running pass schedules a rerun", async () => {
    let runs = 0;
    let release!: () => void;
    const gate = new Promise<void>((r) => (release = r));
    const loop = new ReconcilerLoop({
      reconcileOnce: async () => {
        runs += 1;
        if (runs === 1) await gate;
      },
      intervalFor: () => 60_000,
    });
    loop.kick();
    loop.kick(); // during the pass → rerun, not dropped
    release();
    await Bun.sleep(10);
    expect(runs).toBe(2);
    loop.stop();
  });
});
