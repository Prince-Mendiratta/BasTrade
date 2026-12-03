// R1 review part 1 (placement + resolver) and the follow-up review (a5f80de..0f48673) — every
// finding reproduced first (from /tmp/r1rev/tests/scratch/r1review.test.ts and
// /tmp/r1rev3/tests/scratch/followup*.test.ts), then fixed.
//
//   GUARD  one central exit-capacity guard: no exit-side placement / growing modify may exceed
//          held − (working exit qty of its OCO slot + every flatten); refused → P1
//   P1-H1  one missed read is never proof: a placed stop with a known id is only replaced when THAT
//          id is terminal or after the full read schedule; the supervisor re-arms a stop missing
//          from the book only on the 2nd consecutive pass; any unresolved re-arm HOLDS
//   P1-H2  ordertags never repeat after a same-day DB restore (sequence bumped past today's tags);
//          adoption requires the broker's order time ≥ the intent's
//   P1-H3  no order placement outside the trading window; never close after a failed flatten
//          while the broker holds
//   P1-M1  watch-listed (unknown) legs are found by shape when the book does not echo tags
//   P1-M4  futures: net checks filter by token · nits: duplicate broker ids audited (positions
//          indexes non-unique), protective POST timeout 8 s, bare symbols in the order book
//   F1–F6  re-place only after a proven cancel; a superseded leg's fills are recorded; a partly
//          filled entry is cancelled before it is flattened (late fills flattened too); an
//          unpriced partial looks the price up first; modify qty = filled + remaining; the stray
//          sweep uses the full schedule

import { describe, it, expect, beforeEach, afterEach } from "bun:test";
import type { Database } from "bun:sqlite";
import { openDb } from "../../src/store/db.ts";
import { MockBroker } from "../../src/broker/mock.ts";
import { BrokerError } from "../../src/broker/smartApiRest.ts";
import { OrderManager } from "../../src/execution/orderManager.ts";
import { PositionSupervisor, bumpTagSequence, type SupervisorAlert } from "../../src/execution/supervisor.ts";
import { auditRepo, dayStateRepo, ordersRepo, positionsRepo, settingsRepo } from "../../src/store/repositories.ts";
import type { OrderIntent } from "../../src/engine/types.ts";
import { checkMockExitQty } from "../helpers/invariants.ts";

const T0 = Date.parse("2026-11-30T05:30:00.000Z"); // Mon 11:00 IST
const TODAY = "2026-11-30";
const INTENT: OrderIntent = { symbol: "RELIANCE", side: "BUY", qty: 10, product: "MIS", slPct: 1, targetPct: 2, mode: "live" };

let db: Database;
let broker: MockBroker;
let mgr: OrderManager;
let alerts: SupervisorAlert[];
let clock: number;

function build(echo = true): void {
  db = openDb(":memory:");
  settingsRepo.ensureDefault(db);
  dayStateRepo.ensureToday(db, TODAY);
  broker = new MockBroker();
  broker.setLtp("RELIANCE", 2500);
  alerts = [];
  clock = T0;
  mgr = new OrderManager(broker, db, () => new Date(clock), undefined, undefined, {
    unknownLookup: { sleep: async () => {}, ordertagEchoVerified: echo },
  });
  broker.onOrderUpdate((u) => mgr.handleOrderUpdate(u));
}
beforeEach(() => build());
afterEach(() => expect(checkMockExitQty(db, broker)).toEqual([])); // I7 after every test

const sup = (extra: Partial<ConstructorParameters<typeof PositionSupervisor>[0]> = {}) => {
  clock += 60_000;
  return new PositionSupervisor({ db, broker, orderManager: mgr, now: () => new Date(clock), alert: (a) => void alerts.push(a), ordertagEchoVerified: true, ...extra });
};
const working = (p: string) => broker.getOrders().filter((o) => o.purpose === p && o.status === "OPEN");
const pos = (id = 1) => positionsRepo.getById(db, id)!;
const audits = (r: string) => auditRepo.getAll(db).filter((a) => (a.reason ?? "").startsWith(r));
const holdLong = (qty = 10) => broker.setNetPositions([{ symbol: "RELIANCE", qty, product: "MIS" }]);

async function openPos(): Promise<{ id: number; sl: string; tg: string; e: string }> {
  const { entryOrderId, positionId } = await mgr.placeEntry(INTENT);
  await broker.markFilled(entryOrderId, 2500);
  const p = pos(positionId);
  return { id: positionId, sl: p.slOrderId!, tg: p.targetOrderId!, e: entryOrderId };
}

describe("GUARD — the central exit-capacity guard", () => {
  it("refuses a stop that would exceed held − the working stop slot (P1), e.g. a second full stop", async () => {
    const { id } = await openPos();
    const m = mgr as unknown as { legSpec: (...a: unknown[]) => unknown; sendFollowUp: (...a: unknown[]) => Promise<{ kind: string }> };
    const spec = m.legSpec(pos(id), "stop", 10, 2475);
    const out = await m.sendFollowUp(id, spec, "protect.sl.sent").catch((e: Error) => ({ kind: "threw", e }));
    expect(out.kind).not.toBe("placed");
    expect(working("stop")).toHaveLength(1);
    expect(audits("alert:P1:exit_capacity_refused")).toHaveLength(1);
  });

  it("a stop and a target may coexist (one OCO pair), a flatten next to a working stop may not", async () => {
    const { id } = await openPos();
    const m = mgr as unknown as { legSpec: (...a: unknown[]) => unknown; exitCapacity: (p: unknown, r: string) => number };
    expect(m.exitCapacity(pos(id), "S")).toBe(0);
    expect(m.exitCapacity(pos(id), "T")).toBe(0);
    expect(m.exitCapacity(pos(id), "F")).toBe(0);
  });
});

describe("P1-H1 — a single read is never proof", () => {
  it("the snapshot misses the live stop once → no re-arm this pass; the next pass sees it → still one stop", async () => {
    await openPos();
    holdLong();
    broker.hideNextOrderBookReads(1);
    await sup().runOnce();
    expect(working("stop")).toHaveLength(1);
    await sup().runOnce();
    expect(working("stop")).toHaveLength(1);
  });

  it("echo verified + the stop hidden from the snapshot AND one resolver read → never a second stop", async () => {
    await openPos();
    holdLong();
    broker.hideNextOrderBookReads(2);
    await sup().runOnce();
    broker.hideNextOrderBookReads(1);
    await sup().runOnce();
    expect(broker.getOrders().filter((o) => o.purpose === "stop" && o.status === "OPEN")).toHaveLength(1);
  });

  it("a re-arm whose lookup fails HOLDS (P1) — never flattens next to a possibly-live stop", async () => {
    const { sl } = await openPos();
    broker.setOrderStatus(sl, "CANCELLED");
    holdLong();
    const orig = broker.listOrders.bind(broker);
    let n = 0;
    broker.listOrders = async (m, o) => {
      n += 1;
      if (n > 1) throw new BrokerError("HTTP_403", "exceeding access rate");
      return orig(m, o);
    };
    await sup().runOnce();
    await sup().runOnce().catch(() => {}); // the next pass cannot even read the book
    expect(broker.getOrders().filter((o) => o.purpose === "flatten")).toHaveLength(0);
    expect(pos().status).toBe("open");
  });

  it("a stop seen CANCELLED in the book is re-armed at once (terminal status)", async () => {
    const { sl } = await openPos();
    broker.setOrderStatus(sl, "CANCELLED");
    holdLong();
    await sup().runOnce();
    expect(working("stop")).toHaveLength(1);
  });
});

describe("P1-H2 — ordertags after a same-day DB restore", () => {
  it("bumpTagSequence moves the position id past today's tags: an ambiguous entry never adopts the old closed order", async () => {
    // Day so far: a position (id 1) traded and closed.
    const a = await openPos();
    await broker.markFilled(a.tg, 2550);
    broker.setNetPositions([]);
    // RESTORE a DB from before that trade (fresh), same broker book.
    db = openDb(":memory:");
    settingsRepo.ensureDefault(db);
    dayStateRepo.ensureToday(db, TODAY);
    mgr = new OrderManager(broker, db, () => new Date(clock), undefined, undefined, { unknownLookup: { sleep: async () => {}, ordertagEchoVerified: true } });
    const bumped = await bumpTagSequence(db, broker, () => new Date(clock));
    expect(bumped).toBeGreaterThanOrEqual(1);
    broker.timeoutNextPlace("entry", { accepted: false });
    await mgr.placeEntry(INTENT).catch(() => {});
    const p = db.query<{ id: number; status: string; entry_order_id: string | null }, []>("SELECT id, status, entry_order_id FROM positions").get()!;
    expect(p.id).toBeGreaterThan(1);
    expect(p.entry_order_id).not.toBe(a.e);
  });

  it("an order whose broker time predates the intent is not adopted (P1 mismatch)", async () => {
    broker.setClock(() => new Date(T0 - 3_600_000)); // the book's order is an hour older
    broker.addExternalOrder({ id: "old-1", symbol: "RELIANCE", side: "BUY", qty: 10, kind: "MARKET", ordertag: "B261130E0000010" });
    broker.timeoutNextPlace("entry", { accepted: false });
    await mgr.placeEntry(INTENT).catch(() => {});
    expect(db.query<{ e: string | null }, []>("SELECT entry_order_id AS e FROM positions").get()!.e).toBeNull();
    expect(audits("alert:P1:ordertag_mismatch").length).toBeGreaterThan(0);
  });
});

describe("P1-H3 — the trading window", () => {
  it("pre-open (08:30 IST): an overnight CNC is NOT re-armed or flattened, and never closed", async () => {
    clock = Date.parse("2026-11-30T03:00:00.000Z") - 60_000;
    const id = positionsRepo.insertOpen(db, {
      symbol: "RELIANCE", qty: 10, entryPrice: 2500, slPrice: 2475, targetPrice: 2550, product: "CNC",
      openedAt: new Date("2026-11-27T05:00:00.000Z"), entryOrderId: "y-e", slOrderId: "y-s", targetOrderId: "y-t", mode: "live",
    });
    broker.setNetPositions([]);
    broker.setHoldings([{ symbol: "RELIANCE", qty: 10, product: "CNC" }]);
    await sup().runOnce();
    expect(broker.getOrders()).toHaveLength(0);
    expect(pos(id).status).toBe("open");
  });

  it("a definitely-failed flatten while the broker holds keeps the row OPEN (P1)", async () => {
    const { sl } = await openPos();
    broker.setOrderStatus(sl, "CANCELLED");
    holdLong();
    broker.failNextStopLoss(new BrokerError("AB4008", "rejected"));
    broker.failNextFlatten(new BrokerError("AB4008", "rejected"));
    await sup().runOnce();
    expect(pos().status).toBe("open");
    expect(audits("alert:P1:flatten_failed_held")).toHaveLength(1);
  });
});

describe("P1-M1 — watch-listed legs found by shape when tags are not echoed", () => {
  it("an unknown stop of a closed position, untagged in the book, is matched by shape and cancelled (P1)", async () => {
    const { e } = await openPos();
    void e;
    const id = 1;
    // A stop placed again whose outcome stayed unknown, then the position closed (target filled).
    const s2 = ordersRepo.insertIntent(db, {
      positionId: id, role: "S", attempt: 1, ordertag: "B261130S0000011", mode: "live", symbol: "RELIANCE", instrument: null,
      side: "SELL", positionSide: "LONG", qty: 10, kind: "STOPLOSS_MARKET", product: "MIS", triggerPrice: 2475, limitPrice: null, traceId: null, at: new Date(clock),
    });
    ordersRepo.markUnknown(db, s2, "timeout", new Date(clock));
    broker.addExternalOrder({ id: "stray-1", symbol: "RELIANCE", side: "SELL", qty: 10, kind: "STOPLOSS_MARKET", triggerPrice: 2475 }); // no tag
    await broker.markFilled(pos(id).targetOrderId!, 2550);
    broker.setNetPositions([]);
    await sup().runOnce();
    expect(broker.getOrders().find((o) => o.id === "stray-1")!.status).toBe("CANCELLED");
    expect(alerts.some((a) => a.code === "stray_shape_cancelled")).toBe(true);
  });
});

describe("follow-up F1–F6", () => {
  it("F1 (A): target modify fails AND its cancel fails → still ONE working target", async () => {
    const { sl } = await openPos();
    broker.failNextModify(new Error("rejected"));
    const real = broker.cancelOrder.bind(broker);
    let n = 0;
    broker.cancelOrder = async (id, o) => {
      if (n++ === 0) throw new Error("NETWORK");
      return real(id, o);
    };
    await broker.emitOrderUpdate({ orderId: sl, status: "OPEN", filledQty: 3, avgPrice: 2475 });
    expect(working("target")).toHaveLength(1);
  });

  it("F1: after a modify TIMEOUT, a re-read showing the leg already shrunk counts as done", async () => {
    const { sl, tg } = await openPos();
    const realModify = broker.modifyOrder.bind(broker);
    broker.modifyOrder = async (id, spec) => {
      await realModify(id, spec); // it landed…
      throw new BrokerError("TIMEOUT", "…but the response was lost");
    };
    await broker.emitOrderUpdate({ orderId: tg, status: "OPEN", filledQty: 4, avgPrice: 2550 });
    expect(broker.getOrders().find((o) => o.id === sl)!.qty).toBe(6);
    expect(ordersRepo.getByBrokerOrderId(db, sl)!.qty).toBe(6);
  });

  it("F2 (B): the old target part-fills during its cancel → recorded, the new target sized from held", async () => {
    const { sl, tg } = await openPos();
    broker.failNextModify();
    const real = broker.cancelOrder.bind(broker);
    let first = true;
    broker.cancelOrder = async (id, o) => {
      if (first && id === tg) {
        first = false;
        broker.fillSilently(id, 2550, 2);
      }
      return real(id, o);
    };
    await broker.emitOrderUpdate({ orderId: sl, status: "OPEN", filledQty: 3, avgPrice: 2475 });
    await broker.emitOrderUpdate({ orderId: tg, status: "CANCELLED", filledQty: 2, avgPrice: 2550 });
    expect(ordersRepo.getByBrokerOrderId(db, tg)!.filledQty).toBe(2);
    const t2 = broker.getOrders().find((o) => o.id === pos().targetOrderId)!;
    expect(t2.qty).toBeLessThanOrEqual(5);
  });

  it("F5 (C): cross partials — a modify sets the TOTAL qty (filled + remaining)", async () => {
    const { sl, tg } = await openPos();
    await broker.emitOrderUpdate({ orderId: sl, status: "OPEN", filledQty: 3, avgPrice: 2475 });
    await broker.emitOrderUpdate({ orderId: tg, status: "OPEN", filledQty: 2, avgPrice: 2550 });
    expect(broker.getOrders().find((o) => o.id === sl)!.qty).toBe(8); // 3 filled + 5 held
    expect(broker.getOrders().find((o) => o.id === tg)!.qty).toBe(7); // 2 filled + 5 held
  });

  it("F3 (E): a partly filled entry whose stop fails → the entry is CANCELLED first, then the final filled qty flattened", async () => {
    const { entryOrderId, positionId } = await mgr.placeEntry(INTENT);
    broker.failNextStopLoss();
    broker.fillSilently(entryOrderId, 2500, 4);
    await broker.emitOrderUpdate({ orderId: entryOrderId, status: "OPEN", filledQty: 4, avgPrice: 2500 });
    expect(broker.getOrders().find((o) => o.id === entryOrderId)!.status).toBe("CANCELLED");
    expect(broker.getOrders().filter((o) => o.purpose === "flatten").map((o) => o.qty)).toEqual([4]);
    expect(pos(positionId).status).toBe("closed");
  });

  it("F3: an entry fill that still arrives after the flatten is flattened too (never ignored)", async () => {
    const { entryOrderId } = await mgr.placeEntry(INTENT);
    broker.failNextStopLoss();
    const realCancel = broker.cancelOrder.bind(broker);
    broker.cancelOrder = async (id, o) => {
      if (id === entryOrderId) throw new BrokerError("AB4009", "too late");
      return realCancel(id, o);
    };
    broker.fillSilently(entryOrderId, 2500, 4);
    await broker.emitOrderUpdate({ orderId: entryOrderId, status: "OPEN", filledQty: 4, avgPrice: 2500 });
    await broker.markFilled(entryOrderId, 2500); // the rest (6) fills afterwards
    expect(broker.getOrders().filter((o) => o.purpose === "flatten").map((o) => o.qty).sort()).toEqual([4, 6]);
    expect(audits("alert:P1:late_entry_fill_flattened")).toHaveLength(1);
  });

  it("F4 (D): a partial entry update without a price looks the price up first (protected, not flattened)", async () => {
    const { entryOrderId, positionId } = await mgr.placeEntry(INTENT);
    broker.fillSilently(entryOrderId, 2500, 4);
    await broker.emitOrderUpdate({ orderId: entryOrderId, status: "OPEN", filledQty: 4 });
    expect(pos(positionId)).toMatchObject({ status: "open", qty: 4, entryPrice: 2500 });
    expect(broker.getOrders().filter((o) => o.purpose === "flatten")).toHaveLength(0);
  });

  it("F4: when no source has a price the P1 names every source checked", async () => {
    const { entryOrderId } = await mgr.placeEntry(INTENT);
    broker.setOrderStatus(entryOrderId, "FILLED"); // no price anywhere
    await broker.emitOrderUpdate({ orderId: entryOrderId, status: "FILLED" });
    const p1 = audits("alert:P1:entry_unpriced_flattened")[0]!;
    expect(p1.payload).toContain("order book");
    expect(p1.payload).toContain("trade book");
  });

  it("F6: the stray sweep uses the full read schedule before giving up", async () => {
    const slept: number[] = [];
    db = openDb(":memory:");
    settingsRepo.ensureDefault(db);
    dayStateRepo.ensureToday(db, TODAY);
    broker = new MockBroker();
    broker.setLtp("RELIANCE", 2500); // equity order-type swap: a warm LTP, as production always has (the limit_sll entry and flatten read it)
    mgr = new OrderManager(broker, db, () => new Date(clock), undefined, undefined, { unknownLookup: { sleep: async (ms) => void slept.push(ms), ordertagEchoVerified: true } });
    broker.onOrderUpdate((u) => mgr.handleOrderUpdate(u));
    const { entryOrderId } = await mgr.placeEntry(INTENT);
    broker.timeoutNextPlace("target", { accepted: true });
    broker.failNextOrderBookReads(3);
    await broker.markFilled(entryOrderId, 2500);
    slept.length = 0;
    broker.hideNextOrderBookReads(1); // the sweep's first read misses it
    await broker.markFilled(pos().slOrderId!, 2475);
    expect(working("target")).toHaveLength(0); // found on a later read of the schedule, cancelled
  });
});

describe("nits", () => {
  it("a broker id another row already holds is P1-audited (no throw)", async () => {
    await openPos();
    const t = ordersRepo.insertIntent(db, {
      positionId: 1, role: "T", attempt: 5, ordertag: "B261130T0000015", mode: "live", symbol: "RELIANCE", instrument: null,
      side: "SELL", positionSide: "LONG", qty: 10, kind: "LIMIT", product: "MIS", triggerPrice: null, limitPrice: 2550, traceId: null, at: new Date(clock),
    });
    expect(() => ordersRepo.markPlaced(db, t, pos().slOrderId!, new Date(clock))).not.toThrow();
    expect(audits("alert:P1:duplicate_broker_order_id")).toHaveLength(1);
  });

  it("positions' order-id indexes cannot make an ack throw (duplicate ids are audited, not fatal)", () => {
    positionsRepo.insertPending(db, { symbol: "A", qty: 1, product: "MIS", entryOrderId: "dup", slPct: 1, targetPct: 2, mode: "live" });
    expect(() =>
      positionsRepo.insertPending(db, { symbol: "B", qty: 1, product: "MIS", entryOrderId: "dup", slPct: 1, targetPct: 2, mode: "live" }),
    ).not.toThrow();
  });
});

describe("nits (broker adapter) and P1-M4", () => {
  it("protective legs get an 8 s POST timeout, entries keep 3 s", async () => {
    const { AngelBroker } = await import("../../src/broker/angel.ts");
    const { SmartApiRest } = await import("../../src/broker/smartApiRest.ts");
    const a = new AngelBroker({
      rest: new SmartApiRest({ baseUrl: "http://127.0.0.1:9", apiKey: "k", getJwt: () => "j" }),
      resolver: { resolve: () => ({ tradingsymbol: "X-EQ", symboltoken: "1", tickSize: 0.05, exchange: "NSE" }) },
      ltpSource: { getLtp: () => 1 },
      db: openDb(":memory:"),
    });
    expect(a.placeTimeoutMs("entry")).toBe(3000);
    for (const p of ["stop", "target", "flatten"] as const) expect(a.placeTimeoutMs(p)).toBe(8000);
  });

  it("M4: the resolver's net check counts only positions on the SAME contract (token)", async () => {
    const { UnknownOrderResolver } = await import("../../src/execution/orderResolver.ts");
    const other = positionsRepo.insertOpen(db, {
      symbol: "NIFTY", qty: 65, entryPrice: 25000, slPrice: 24750, targetPrice: 25500, product: "MIS",
      openedAt: new Date(clock), entryOrderId: "e-dec", slOrderId: "s-dec", targetOrderId: "t-dec", mode: "live",
    });
    db.query("UPDATE positions SET inst_kind='FUT', inst_underlying='NIFTY', inst_exchange='NFO', inst_token='DEC', inst_tradingsymbol='NIFTY29DEC26FUT', inst_lot_size=65, inst_tick_size=0.1 WHERE id = ?").run(other);
    const mine = positionsRepo.insertPending(db, { symbol: "NIFTY", qty: 65, product: "MIS", entryOrderId: null, slPct: 1, targetPct: 2, mode: "live" });
    const iid = ordersRepo.insertIntent(db, {
      positionId: mine, role: "E", attempt: 0, ordertag: `B261130E${mine.toString(36).toUpperCase().padStart(6, "0")}0`, mode: "live", symbol: "NIFTY",
      instrument: { exchange: "NFO", token: "JAN" }, side: "BUY", positionSide: "LONG", qty: 65, kind: "MARKET", product: "MIS",
      triggerPrice: null, limitPrice: null, traceId: null, at: new Date(clock),
    });
    // The broker holds only the December contract (65): nothing on January — absent, not "evidence".
    broker.setNetPositions([{ symbol: "NIFTY", qty: 65, product: "MIS", instrument: { exchange: "NFO", token: "DEC" } }]);
    const r = await new UnknownOrderResolver({ broker, db, sleep: async () => {}, ordertagEchoVerified: true }).resolve(ordersRepo.getById(db, iid)!);
    expect(r).toEqual({ kind: "absent" });
  });
});
