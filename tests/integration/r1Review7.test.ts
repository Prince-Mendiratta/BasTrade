// R1 final re-verification (reviewer 1 at 7116c3a) — from /tmp/r1rev3-scratch/r1review4.test.ts,
// joined with reviewer 2's G1 round. Written BEFORE the fix.
//
//   H    a stop judged absent (book lag) that turns up LATE is resurrected (failed/done → placed, P1)
//        and, being SURPLUS (the slot incl. it > held), cancelled — even though it would reduce a
//        held position. Never Σ working exit qty per slot > held. Echo and no-echo variants.
//   G1+  getPosition data:null while we have open rows is UNREADABLE, not flat: no cancels.
//   L1   shape absence needs NO match in ANY read of the schedule (not only the last read).
//   L2   a legacy row without a tick snapshot: the shape tolerance uses the instrument's real tick.
//   L3   a DEFINITE flatten failure on a pending row the broker holds → hold + P1, never closed.
//   L4   an X stuck `unknown` is resolved on the supervisor pass (by tag), so it stops counting.

import { describe, it, expect, beforeEach, afterEach, beforeAll, afterAll } from "bun:test";
import type { Database } from "bun:sqlite";
import { openDb } from "../../src/store/db.ts";
import { MockBroker } from "../../src/broker/mock.ts";
import { AngelBroker } from "../../src/broker/angel.ts";
import { SmartApiRest, BrokerError } from "../../src/broker/smartApiRest.ts";
import { OrderManager } from "../../src/execution/orderManager.ts";
import { UnknownOrderResolver } from "../../src/execution/orderResolver.ts";
import { PositionSupervisor } from "../../src/execution/supervisor.ts";
import { auditRepo, dayStateRepo, ordersRepo, positionsRepo, settingsRepo } from "../../src/store/repositories.ts";
import type { OrderIntent } from "../../src/engine/types.ts";
import { checkMockExitQty } from "../helpers/invariants.ts";

const INTENT: OrderIntent = { symbol: "RELIANCE", side: "BUY", qty: 10, product: "MIS", slPct: 1, targetPct: 2, mode: "live" };
let clock: number;
let db: Database;
let broker: MockBroker;
let mgr: OrderManager;
let alerts: string[];

function setup(echo: boolean): void {
  clock = Date.parse("2026-11-30T05:30:00.000Z");
  db = openDb(":memory:");
  settingsRepo.ensureDefault(db);
  dayStateRepo.ensureToday(db, "2026-11-30");
  broker = new MockBroker();
  broker.setLtp("RELIANCE", 2500);
  alerts = [];
  mgr = new OrderManager(broker, db, () => new Date(clock), undefined, undefined, { unknownLookup: { sleep: async () => {}, ordertagEchoVerified: echo } });
  broker.onOrderUpdate((u) => mgr.handleOrderUpdate(u));
}
beforeEach(() => setup(true));
afterEach(() => expect(checkMockExitQty(db, broker)).toEqual([]));

const sup = (echo: boolean) =>
  new PositionSupervisor({ db, broker, orderManager: mgr, now: () => new Date(clock), alert: (a) => void alerts.push(a.code), ordertagEchoVerified: echo, inTradingWindow: () => true });
const pass = async (echo = true, stepMs = 60_000) => {
  clock += stepMs;
  await sup(echo).runOnce();
};
const wk = (p: string) => broker.getOrders().filter((o) => o.purpose === p && o.status === "OPEN");
const HELD = [{ symbol: "RELIANCE", qty: 10, product: "MIS" as const }];
const stripTags = () => {
  const lo = broker.listOrders.bind(broker);
  const lt = broker.listTrades.bind(broker);
  broker.listOrders = async (...a) => (await lo(...a)).map(({ ordertag: _t, ...o }) => o);
  broker.listTrades = async (...a) => (await lt(...a)).map(({ ordertag: _t, ...t }) => t);
};

describe("H — a late-appearing stop after 'absent' is never left as a second stop", () => {
  it("echo verified: the original turns up tagged → resurrected (P1) and cancelled as surplus; one stop of 10 remains", async () => {
    const { entryOrderId, positionId } = await mgr.placeEntry(INTENT);
    broker.setNetPositions(HELD);
    broker.timeoutNextPlace("stop", { accepted: true });
    broker.hideNextOrderBookReads(3);
    await broker.markFilled(entryOrderId, 2500);
    expect(ordersRepo.listForPosition(db, positionId).filter((i) => i.role === "S").map((i) => i.state)).toEqual(["failed", "placed"]);
    expect(wk("stop")).toHaveLength(2); // the late original + the re-placed one (the repro)
    const current = positionsRepo.getById(db, positionId)!.slOrderId!;
    for (let i = 0; i < 5; i++) await pass();
    expect(wk("stop").map((o) => [o.id, o.qty])).toEqual([[current, 10]]); // the current pointer is kept
    expect(auditRepo.getAll(db).some((a) => a.reason === "alert:P1:order_resurrected")).toBe(true);
    const s0 = ordersRepo.listForPosition(db, positionId).find((i) => i.role === "S" && i.attempt === 0)!;
    expect(s0.state).toBe("done");
  });

  it("no echo: the original turns up UNTAGGED (shape-matched to the absent intent) → cancelled as surplus", async () => {
    setup(false);
    stripTags();
    const { entryOrderId, positionId } = await mgr.placeEntry(INTENT);
    broker.setNetPositions(HELD);
    broker.timeoutNextPlace("stop", { accepted: true });
    broker.hideNextOrderBookReads(3);
    await broker.markFilled(entryOrderId, 2500);
    for (let i = 0; i < 5; i++) await pass(false);
    expect(wk("stop").map((o) => o.qty)).toEqual([10]);
    void positionId;
  });

  it("a surplus stop is cancelled even though it would REDUCE a held position (the old orphan_order_reducing hold)", async () => {
    const { entryOrderId, positionId } = await mgr.placeEntry(INTENT);
    broker.setNetPositions(HELD);
    await broker.markFilled(entryOrderId, 2500);
    const s = ordersRepo.latestForRole(db, positionId, "S")!;
    // A same-day earlier attempt the books marked failed, working at the broker with its tag.
    const tag = s.ordertag.slice(0, -1) + "9";
    const iid = ordersRepo.insertIntent(db, {
      positionId, role: "S", attempt: 9, ordertag: tag, mode: "live", symbol: "RELIANCE", instrument: null, side: "SELL",
      positionSide: "LONG", qty: 10, kind: "STOPLOSS_MARKET", product: "MIS", triggerPrice: s.triggerPrice, limitPrice: null, traceId: null, at: new Date(clock - 120_000),
    });
    ordersRepo.markFailed(db, iid, "proven_absent", new Date(clock - 120_000), "absent");
    broker.addExternalOrder({ id: "late", symbol: "RELIANCE", side: "SELL", qty: 10, kind: "STOPLOSS_MARKET", triggerPrice: s.triggerPrice!, ordertag: tag });
    await pass();
    expect(broker.getOrders().find((o) => o.id === "late")!.status).toBe("CANCELLED");
    expect(wk("stop")).toHaveLength(1);
    expect(alerts).not.toContain("orphan_order_reducing");
  });
});

describe("G1+ — getPosition data:null while we hold open rows is unreadable, not flat", () => {
  it("the supervisor never cancels the legs on data:null (and never closes the row)", async () => {
    const { entryOrderId, positionId } = await mgr.placeEntry(INTENT);
    await broker.markFilled(entryOrderId, 2500);
    broker.listTrades = async () => {
      throw new Error("tradebook down"); // nothing to contradict a flat book with
    };
    broker.nullNextPositionReads(999);
    for (let i = 0; i < 30; i++) await pass(true, 15_000);
    expect(positionsRepo.getById(db, positionId)!.status).toBe("open");
    expect(wk("stop")).toHaveLength(1);
    expect(alerts).not.toContain("flat_uncorroborated_cancel");
    expect(alerts).toContain("positions_unreadable");
    broker.nullNextPositionReads(0);
  });

  describe("AngelBroker", () => {
    let server: ReturnType<typeof Bun.serve>;
    beforeAll(() => {
      server = Bun.serve({ port: 0, fetch: () => Response.json({ status: true, message: "SUCCESS", errorcode: "", data: null }) });
    });
    afterAll(() => server.stop(true));
    const angel = () =>
      new AngelBroker({
        rest: new SmartApiRest({ baseUrl: `http://127.0.0.1:${server.port}`, apiKey: "k", getJwt: () => "jwt" }),
        resolver: { resolve: () => ({ tradingsymbol: "X-EQ", symboltoken: "1", tickSize: 0.05, exchange: "NSE" }) },
        ltpSource: { getLtp: () => 1 },
        db: openDb(":memory:"),
      });
    it("data:null → [] by default (a flat account), but throws when asked to treat null as unreadable", async () => {
      expect(await angel().listOpenPositions("live")).toEqual([]);
      await expect(angel().listOpenPositions("live", { nullIsUnreadable: true })).rejects.toBeInstanceOf(BrokerError);
    });
  });
});

describe("L1 — shape absence needs no match in ANY read", () => {
  it("the stop shows on the first read of the schedule only → found by shape, never re-placed", async () => {
    setup(false);
    const { entryOrderId, positionId } = await mgr.placeEntry(INTENT);
    broker.setNetPositions(HELD);
    broker.timeoutNextPlace("stop", { accepted: true });
    const lo = broker.listOrders.bind(broker);
    let reads = 0;
    let armed = false;
    broker.listOrders = async (...a) => {
      const b = (await lo(...a)).map(({ ordertag: _t, ...o }) => o);
      if (!armed) return b;
      reads += 1;
      return reads === 1 ? b : b.filter((o) => !(o.triggerPrice !== undefined && o.side === "SELL")); // flickers out
    };
    armed = true;
    await broker.markFilled(entryOrderId, 2500);
    expect(wk("stop")).toHaveLength(1);
    expect(ordersRepo.latestForRole(db, positionId, "S")!.state).toBe("placed");
  });
});

describe("L2 — legacy rows without a tick snapshot", () => {
  it("the shape tolerance uses the instrument's real tick (5) instead of 0.05", () => {
    const id = positionsRepo.insertPending(db, { symbol: "RELIANCE", qty: 10, product: "MIS", entryOrderId: "e1", slPct: 1, targetPct: 2, mode: "live" });
    db.query("UPDATE positions SET inst_tick_size = NULL WHERE id = ?").run(id);
    const iid = ordersRepo.insertIntent(db, {
      positionId: id, role: "S", attempt: 0, ordertag: `B261130S${id.toString(36).padStart(6, "0")}0`, mode: "live", symbol: "RELIANCE", instrument: null,
      side: "SELL", positionSide: "LONG", qty: 10, kind: "STOPLOSS_MARKET", product: "MIS", triggerPrice: 2476.3, limitPrice: null, traceId: null, at: new Date(clock),
    });
    const intent = ordersRepo.getById(db, iid)!;
    const book = [{ orderId: "b1", symbol: "RELIANCE-EQ", side: "SELL" as const, qty: 10, status: "open" as const, triggerPrice: 2475 }];
    expect(new UnknownOrderResolver({ broker, db }).shapeMatches(intent, book)).toHaveLength(0); // 0.05 default: missed
    expect(new UnknownOrderResolver({ broker, db, tickSizeFor: () => 5 }).shapeMatches(intent, book)).toHaveLength(1);
  });
});

describe("L3 — a definite flatten failure on a pending row the broker holds", () => {
  it("holds the row (pending) with a P1, never closes it protect_failed", async () => {
    const { entryOrderId, positionId } = await mgr.placeEntry(INTENT);
    broker.setNetPositions(HELD);
    broker.failNextStopLoss(new Error("rms reject"));
    broker.failNextFlatten(new Error("rms reject"));
    await broker.markFilled(entryOrderId, 2500);
    expect(positionsRepo.getById(db, positionId)!.status).toBe("pending");
    expect(auditRepo.getAll(db).some((a) => a.reason === "alert:P1:flatten_failed_hold")).toBe(true);
  });

  it("closes protect_failed as before when the broker shows it NOT held", async () => {
    const { entryOrderId, positionId } = await mgr.placeEntry(INTENT);
    broker.setNetPositions([]);
    broker.failNextStopLoss(new Error("rms reject"));
    broker.failNextFlatten(new Error("rms reject"));
    await broker.markFilled(entryOrderId, 2500);
    expect(positionsRepo.getById(db, positionId)!.status).toBe("closed");
  });
});

describe("L4 — an X stuck unknown is resolved on the supervisor pass", () => {
  it("found by tag → placed; proven absent → failed (stops counting in full)", async () => {
    const { entryOrderId, positionId } = await mgr.placeEntry(INTENT);
    const tag = broker.getOrders().find((o) => o.id === entryOrderId)!.ordertag!;
    broker.setNetPositions([{ symbol: "RELIANCE", qty: 5, product: "MIS" }]);
    broker.fillSilently(entryOrderId, 2500, 5);
    await broker.emitOrderUpdate({ orderId: entryOrderId, status: "OPEN", filledQty: 5, avgPrice: 2500, ordertag: tag });
    broker.fillSilently(entryOrderId, 2500, 7);
    broker.failNextModify();
    broker.timeoutNextPlace("flatten", { accepted: false });
    broker.failNextOrderBookReads(3); // the inline lookup proves nothing
    await broker.emitOrderUpdate({ orderId: entryOrderId, status: "OPEN", filledQty: 7, avgPrice: 2500, ordertag: tag });
    const x = () => ordersRepo.listForPosition(db, positionId).find((i) => i.role === "X")!;
    expect(x().state).toBe("unknown");
    expect(mgr.excessCapacity(positionsRepo.getById(db, positionId)!, 7)).toBe(0);
    broker.setNetPositions([{ symbol: "RELIANCE", qty: 7, product: "MIS" }]); // the X never reached Angel
    await pass();
    expect(x().state).toBe("failed");
    expect(mgr.excessCapacity(positionsRepo.getById(db, positionId)!, 7)).toBe(2);
  });
});

void BrokerError;
