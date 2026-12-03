// Wave 2 R1a — write-ahead order intents + ordertag (written BEFORE implementation).
//
//   • Before EVERY broker call an `orders` row is committed: position id, role (E/S/T/F),
//     attempt, instrument, side, qty, kind, prices, mode, ordertag, state 'intent', trace id.
//   • ack → 'placed' + the broker order id; definite failure → 'failed' (+ error).
//   • The entry's position row is written ahead too ('pending', no entry order id yet), so the
//     tag can carry its id and a crash mid-POST leaves a reconcilable record. A definite entry
//     failure marks the position 'failed' (it never existed at the broker).
//   • Every order carries its ordertag; Angel sends it (as the LAST payload key, so a tagless
//     spec stays byte-identical); paper and mock echo it on the order book and on updates.
//   • Protective / flatten intents route by the POSITION's mode (unchanged).

import { describe, it, expect, beforeAll, afterAll, beforeEach } from "bun:test";
import type { Database } from "bun:sqlite";
import { openDb } from "../../src/store/db.ts";
import { MockBroker } from "../../src/broker/mock.ts";
import { PaperBroker } from "../../src/broker/paper.ts";
import { AngelBroker } from "../../src/broker/angel.ts";
import { RoutingBroker } from "../../src/broker/routing.ts";
import { SmartApiRest } from "../../src/broker/smartApiRest.ts";
import { assertWellFormedSpec } from "../../src/broker/orderSpec.ts";
import { OrderManager } from "../../src/execution/orderManager.ts";
import { MARKET_SLM_LIMIT_POLICY } from "../../src/execution/orderPolicy.ts";
import { reconcile } from "../../src/execution/reconciler.ts";
import {
  auditRepo,
  dayStateRepo,
  ordersRepo,
  paperOrdersRepo,
  positionsRepo,
  settingsRepo,
  symbolsRepo,
  type OrderIntentRecord,
} from "../../src/store/repositories.ts";
import type { OrderSpec, OrderUpdate } from "../../src/broker/types.ts";
import type { OrderIntent } from "../../src/engine/types.ts";
import { buildResolver } from "../../src/broker/instruments.ts";

const NOW = new Date("2026-11-30T04:30:00.000Z"); // Mon 10:00 IST
const TODAY = "2026-11-30";
const TAG = /^B261130[ESTFQ][0-9A-Z]{6}[0-9A-Z]$/;

const INTENT: OrderIntent = { symbol: "RELIANCE", side: "BUY", qty: 10, product: "MIS", slPct: 1, targetPct: 2, mode: "live" };

function seed(db: Database): void {
  settingsRepo.ensureDefault(db);
  dayStateRepo.ensureToday(db, TODAY);
}

function setup(): { db: Database; broker: MockBroker; mgr: OrderManager } {
  const db = openDb(":memory:");
  seed(db);
  const broker = new MockBroker();
  broker.setLtp("RELIANCE", 2500); // equity order-type swap: a warm LTP, as production always has (the limit_sll entry and flatten read it)
  const mgr = new OrderManager(broker, db, () => NOW);
  broker.onOrderUpdate((u) => mgr.handleOrderUpdate(u));
  return { db, broker, mgr };
}

const intents = (db: Database, positionId: number): OrderIntentRecord[] => ordersRepo.listForPosition(db, positionId);

describe("entry write-ahead", () => {
  it("commits the position + the entry intent BEFORE the broker call", async () => {
    const { db, broker, mgr } = setup();
    let seenAtCall: { intent: OrderIntentRecord | undefined; status: string | undefined; entryId: unknown } | null = null;
    const orig = broker.placeOrder.bind(broker);
    broker.placeOrder = async (spec: OrderSpec) => {
      const intent = spec.ordertag ? ordersRepo.getByOrdertag(db, spec.ordertag) : undefined;
      const pos = intent ? positionsRepo.getById(db, intent.positionId!) : undefined;
      const raw = db.query<{ entry_order_id: string | null }, []>("SELECT entry_order_id FROM positions").get();
      seenAtCall = { intent, status: pos?.status, entryId: raw?.entry_order_id };
      return orig(spec);
    };
    await mgr.placeEntry(INTENT);
    expect(seenAtCall).not.toBeNull();
    expect(seenAtCall!.intent).toMatchObject({ role: "E", attempt: 0, state: "intent", brokerOrderId: null });
    expect(seenAtCall!.status).toBe("pending");
    expect(seenAtCall!.entryId).toBeNull();
  });

  it("on ack: intent 'placed' with the broker id; the position gets the entry id; the order carries the tag", async () => {
    const { db, broker, mgr } = setup();
    const { entryOrderId, positionId } = await mgr.placeEntry(INTENT);
    const [e] = intents(db, positionId);
    expect(e).toMatchObject({
      positionId,
      role: "E",
      attempt: 0,
      state: "placed",
      brokerOrderId: entryOrderId,
      mode: "live",
      symbol: "RELIANCE",
      side: "BUY",
      positionSide: "LONG",
      qty: 10,
      // Equity order-type swap: the default entry is a marketable LIMIT at LTP 2,500 × 1.002 (was MARKET).
      kind: "LIMIT",
      product: "MIS",
      triggerPrice: null,
      limitPrice: 2505,
    });
    expect(e!.ordertag).toMatch(TAG);
    expect(e!.ordertag).toBe(`B261130E${positionId.toString(36).toUpperCase().padStart(6, "0")}0`);
    expect(positionsRepo.getById(db, positionId)!.status).toBe("pending");
    expect(positionsRepo.getByEntryOrderId(db, entryOrderId)!.id).toBe(positionId);
    expect(broker.getOrders()[0]!.ordertag).toBe(e!.ordertag);
  });

  it("records the instrument on the intent when the position has a snapshot", async () => {
    const db = openDb(":memory:");
    seed(db);
    const broker = new MockBroker();
    broker.setLtp("RELIANCE", 2500); // equity order-type swap: a warm LTP, as production always has (the limit_sll entry and flatten read it)
    const instruments = buildResolver([
      { token: "2885", symbol: "RELIANCE-EQ", name: "RELIANCE", exch_seg: "NSE", tick_size: "10.000000" },
    ]);
    const mgr = new OrderManager(broker, db, () => NOW, undefined, undefined, { instruments });
    const { positionId } = await mgr.placeEntry(INTENT);
    expect(intents(db, positionId)[0]).toMatchObject({ instExchange: "NSE", instToken: "2885" });
  });

  it("a definite failure: intent 'failed', position 'failed' (not active), the error propagates", async () => {
    const { db, broker, mgr } = setup();
    broker.placeOrder = async () => {
      throw new Error("broker boom");
    };
    await expect(mgr.placeEntry(INTENT)).rejects.toThrow("broker boom");
    const row = db.query<{ id: number; status: string; exit_reason: string | null }, []>("SELECT id, status, exit_reason FROM positions").get()!;
    expect(row.status).toBe("failed");
    expect(row.exit_reason).toBe("entry_failed");
    expect(intents(db, row.id)[0]).toMatchObject({ state: "failed", brokerOrderId: null });
    expect(intents(db, row.id)[0]!.error).toContain("broker boom");
    expect(positionsRepo.hasActiveBySymbol(db, "RELIANCE")).toBe(false);
    expect(positionsRepo.getActive(db)).toHaveLength(0);
  });
});

describe("protective + flatten write-ahead", () => {
  it("SL and target each get a placed intent (S / T, attempt 0) matching the position's leg ids", async () => {
    const { db, broker, mgr } = setup();
    const { entryOrderId, positionId } = await mgr.placeEntry(INTENT);
    await broker.markFilled(entryOrderId, 2500);
    const pos = db.query<{ sl_order_id: string; target_order_id: string }, []>("SELECT sl_order_id, target_order_id FROM positions").get()!;
    const all = intents(db, positionId);
    expect(all.map((i) => i.role)).toEqual(["E", "S", "T"]);
    // Equity order-type swap: the default stop is an SL-L, its limit 0.5% beyond the trigger (was STOPLOSS_MARKET).
    expect(all[1]).toMatchObject({ state: "placed", brokerOrderId: pos.sl_order_id, kind: "STOPLOSS_LIMIT", side: "SELL", triggerPrice: 2475, attempt: 0 });
    expect(all[1]!.limitPrice!).toBeCloseTo(2475 * 0.995, 9);
    expect(all[2]).toMatchObject({ state: "placed", brokerOrderId: pos.target_order_id, kind: "LIMIT", side: "SELL", limitPrice: 2550, attempt: 0 });
    for (const i of all) expect(i.ordertag).toMatch(TAG);
    expect(new Set(all.map((i) => i.ordertag)).size).toBe(3);
  });

  it("a rejected SL: S 'failed', then the flatten's F intent is placed and is the row's flatten_order_id", async () => {
    const { db, broker, mgr } = setup();
    const { entryOrderId, positionId } = await mgr.placeEntry(INTENT);
    broker.failNextStopLoss(new Error("rms reject"));
    await broker.markFilled(entryOrderId, 2500);
    const all = intents(db, positionId);
    expect(all.map((i) => [i.role, i.state])).toEqual([
      ["E", "placed"],
      ["S", "failed"],
      ["F", "placed"],
    ]);
    const row = db.query<{ flatten_order_id: string; exit_reason: string }, []>("SELECT flatten_order_id, exit_reason FROM positions").get()!;
    expect(row.exit_reason).toBe("protect_failed");
    expect(all[2]!.brokerOrderId).toBe(row.flatten_order_id);
    // Equity order-type swap: the flatten is a marketable LIMIT off the LTP (2,500 × 0.998; was MARKET).
    expect(all[2]).toMatchObject({ side: "SELL", kind: "LIMIT", limitPrice: 2495 });
  });

  it("a failed flatten: F 'failed' and flatten_order_id stays NULL", async () => {
    const { db, broker, mgr } = setup();
    const { entryOrderId, positionId } = await mgr.placeEntry(INTENT);
    broker.failNextStopLoss();
    broker.failNextFlatten();
    await broker.markFilled(entryOrderId, 2500);
    expect(intents(db, positionId).map((i) => [i.role, i.state])).toEqual([
      ["E", "placed"],
      ["S", "failed"],
      ["F", "failed"],
    ]);
    expect(db.query<{ f: string | null }, []>("SELECT flatten_order_id AS f FROM positions").get()!.f).toBeNull();
  });

  it("protective intents carry the POSITION's mode, even after a global paper flip", async () => {
    const db = openDb(":memory:");
    seed(db);
    settingsRepo.update(db, { globalPaperMode: false });
    symbolsRepo.upsert(db, {
      symbol: "RELIANCE", enabled: true, product: "MIS", qty: 10, slPct: 1, targetPct: 2,
      bandLowerPct: 0, bandUpperPct: 50, paperMode: false,
    });
    const paper = new MockBroker();
    paper.setLtp("RELIANCE", 2500); // equity order-type swap: a warm LTP, as production always has (the limit_sll entry and flatten read it)
    const live = new MockBroker();
    live.setLtp("RELIANCE", 2500); // equity order-type swap: a warm LTP, as production always has (the limit_sll entry and flatten read it)
    const routing = new RoutingBroker({ db, paper, live });
    const mgr = new OrderManager(routing, db, () => NOW);
    routing.onOrderUpdate((u) => mgr.handleOrderUpdate(u));
    const { entryOrderId, positionId } = await mgr.placeEntry(INTENT);
    settingsRepo.update(db, { globalPaperMode: true }); // operator flips paper mode mid-trade
    await live.markFilled(entryOrderId, 2500);
    expect(intents(db, positionId).map((i) => i.mode)).toEqual(["live", "live", "live"]);
    expect(live.getOrders()).toHaveLength(3);
    expect(paper.getOrders()).toHaveLength(0);
  });
});

describe("ordertag on the wire and in the books", () => {
  it("assertWellFormedSpec rejects a malformed ordertag", () => {
    const spec = MARKET_SLM_LIMIT_POLICY.entry({ symbol: "RELIANCE", qty: 1, product: "MIS", positionSide: "LONG" }) /* any well-formed spec: the legacy MARKET needs no quote */;
    expect(() => assertWellFormedSpec({ ...spec, ordertag: "B261130E00000C0" })).not.toThrow();
    expect(() => assertWellFormedSpec({ ...spec, ordertag: "has space" })).toThrow();
    expect(() => assertWellFormedSpec({ ...spec, ordertag: "X".repeat(21) })).toThrow();
    expect(() => assertWellFormedSpec({ ...spec, ordertag: "" })).toThrow();
  });

  it("MockBroker echoes the tag on the order book and on the fill update", async () => {
    const { broker, mgr, db } = setup();
    const seen: OrderUpdate[] = [];
    broker.onOrderUpdate((u) => {
      seen.push(u);
    });
    const { entryOrderId, positionId } = await mgr.placeEntry(INTENT);
    const tag = intents(db, positionId)[0]!.ordertag;
    expect((await broker.listOrders()).find((o) => o.orderId === entryOrderId)!.ordertag).toBe(tag);
    await broker.markFilled(entryOrderId, 2500);
    expect(seen[0]!.ordertag).toBe(tag);
  });

  it("PaperBroker stores the tag and echoes it on the order book and on the fill update", async () => {
    const db = openDb(":memory:");
    seed(db);
    const handlers: ((s: string, p: number) => void | Promise<void>)[] = [];
    const paper = new PaperBroker({
      db,
      ltpSource: { getLtp: () => 2500, onTick: (h) => (handlers.push(h), () => {}) },
      slippageTicksFor: () => 0,
      tickSizeFor: () => 0.05,
      now: () => NOW,
    });
    const seen: OrderUpdate[] = [];
    paper.onOrderUpdate((u) => {
      seen.push(u);
    });
    const spec = { ...MARKET_SLM_LIMIT_POLICY.entry({ symbol: "RELIANCE", qty: 1, product: "MIS", positionSide: "LONG" }) /* any well-formed spec: the legacy MARKET needs no quote */, ordertag: "B261130E0000010" };
    const { orderId } = await paper.placeOrder(spec);
    expect(paperOrdersRepo.getById(db, orderId)!.ordertag).toBe("B261130E0000010");
    expect((await paper.listOrders())[0]!.ordertag).toBe("B261130E0000010");
    for (const h of handlers) await h("RELIANCE", 2500);
    expect(seen[0]).toMatchObject({ orderId, status: "FILLED", ordertag: "B261130E0000010" });
    paper.close();
  });
});

describe("AngelBroker sends the ordertag on every order", () => {
  let server: ReturnType<typeof Bun.serve>;
  let baseUrl: string;
  const bodies: { raw: string; body: Record<string, unknown> }[] = [];
  let n = 0;
  beforeAll(() => {
    server = Bun.serve({
      port: 0,
      async fetch(req) {
        const raw = await req.text();
        bodies.push({ raw, body: JSON.parse(raw) as Record<string, unknown> });
        return Response.json({ status: true, message: "SUCCESS", errorcode: "", data: { orderid: `A-${++n}` } });
      },
    });
    baseUrl = `http://127.0.0.1:${server.port}`;
  });
  afterAll(() => server.stop(true));
  beforeEach(() => {
    bodies.length = 0;
    n = 0;
  });

  it("entry, stop and target payloads end with the intent's ordertag", async () => {
    const db = openDb(":memory:");
    seed(db);
    const angel = new AngelBroker({
      rest: new SmartApiRest({ baseUrl, apiKey: "k", getJwt: () => "jwt" }),
      resolver: { resolve: () => ({ tradingsymbol: "RELIANCE-EQ", symboltoken: "2885", tickSize: 0.05, exchange: "NSE" }) },
      ltpSource: { getLtp: () => 2500 },
      db,
    });
    const mgr = new OrderManager(angel, db, () => NOW);
    angel.onOrderUpdate((u) => mgr.handleOrderUpdate(u));
    const { entryOrderId, positionId } = await mgr.placeEntry(INTENT);
    await angel.emitOrderUpdate({ orderId: entryOrderId, status: "FILLED", avgPrice: 2500 });
    const tags = intents(db, positionId).map((i) => i.ordertag);
    expect(bodies).toHaveLength(3);
    bodies.forEach((b, i) => {
      expect(b.body.ordertag).toBe(tags[i]!);
      expect(b.raw.endsWith(`,"ordertag":"${tags[i]}"}`)).toBe(true);
    });
  });
});

describe("reconciler and in-flight entries", () => {
  it("skips (without an error audit) a pending row whose entry intent is still in flight", async () => {
    const { db, broker } = setup();
    const positionId = positionsRepo.insertPending(db, {
      symbol: "RELIANCE", qty: 10, product: "MIS", entryOrderId: null, slPct: 1, targetPct: 2, mode: "live",
    });
    ordersRepo.insertIntent(db, {
      positionId, role: "E", attempt: 0, ordertag: "B261130E0000010", mode: "live", symbol: "RELIANCE",
      instrument: null, side: "BUY", positionSide: "LONG", qty: 10, kind: "MARKET", product: "MIS",
      triggerPrice: null, limitPrice: null, traceId: null, at: NOW,
    });
    await reconcile({ broker, db, now: () => NOW });
    expect(positionsRepo.getById(db, positionId)!.status).toBe("pending");
    expect(auditRepo.getAll(db).filter((a) => a.type === "error")).toHaveLength(0);
  });
});
