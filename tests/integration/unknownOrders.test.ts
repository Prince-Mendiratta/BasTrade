// Wave 2 R1a — resolving `unknown` orders by ordertag (written BEFORE implementation).
//
// An ambiguous placement (timeout, reset, unreadable response, gateway 5xx) leaves the intent
// `unknown`. The resolver then:
//   1. reads the order book 3 times over ~5 s (0 s, 2.5 s, 5 s) looking for the ordertag;
//   2. if still not found, cross-checks the trade book (by tag) and the net position (does the
//      broker hold quantity our books cannot explain?);
//   3. returns found (adopt the broker id) · absent (proven) · unresolved (lookups failed, or the
//      broker shows evidence the order executed).
// Then, per role:
//   ENTRY   found → adopt, continue as a normal pending entry. absent → position 'failed', audited
//           loudly, NEVER re-sent. unresolved → left pending (blocks the symbol), audited, not re-sent.
//   STOP    found → adopt. absent → re-placed ONCE (attempt char bumped). A failed re-place, or
//           lookups that cannot prove anything → flatten (the existing protect_failed path).
//           Evidence that the position is already gone → no flatten, no re-place, held + audited.
//   TARGET  found → adopt. absent → re-placed once. Otherwise → open with SL only (as today).
//   FLATTEN found → adopt as flatten_order_id. Otherwise → the existing failed-flatten path.

import { describe, it, expect, beforeEach } from "bun:test";
import type { Database } from "bun:sqlite";
import { openDb } from "../../src/store/db.ts";
import { MockBroker } from "../../src/broker/mock.ts";
import { RoutingBroker } from "../../src/broker/routing.ts";
import { BrokerError } from "../../src/broker/smartApiRest.ts";
import { OrderManager } from "../../src/execution/orderManager.ts";
import { UnknownOrderResolver } from "../../src/execution/orderResolver.ts";
import { TraceRecorder } from "../../src/observability/trace.ts";
import { runWithTrace } from "../../src/observability/traceContext.ts";
import {
  auditRepo,
  dayStateRepo,
  ordersRepo,
  positionsRepo,
  settingsRepo,
  type OrderIntentRecord,
} from "../../src/store/repositories.ts";
import type { OrderIntent } from "../../src/engine/types.ts";

const NOW = new Date("2026-11-30T04:30:00.000Z");
const TODAY = "2026-11-30";
const INTENT: OrderIntent = { symbol: "RELIANCE", side: "BUY", qty: 10, product: "MIS", slPct: 1, targetPct: 2, mode: "live" };

let db: Database;
let broker: MockBroker;
let mgr: OrderManager;
let slept: number[];

function build(b: MockBroker = new MockBroker()): void {
  db = openDb(":memory:");
  settingsRepo.ensureDefault(db);
  dayStateRepo.ensureToday(db, TODAY);
  broker = b;
  broker.setLtp("RELIANCE", 2500); // equity order-type swap: a warm LTP, as production always has (the limit_sll entry and flatten read it)
  slept = [];
  mgr = new OrderManager(broker, db, () => NOW, undefined, undefined, {
    // R1a review H1: these scenarios are about absent/found semantics once the order book is
    // known to echo ordertag (the post-canary world); the unverified default is in r1aReview.
    unknownLookup: { sleep: async (ms) => void slept.push(ms), ordertagEchoVerified: true },
  });
  broker.onOrderUpdate((u) => mgr.handleOrderUpdate(u));
}

beforeEach(() => build());

const intentsOf = (positionId: number): OrderIntentRecord[] => ordersRepo.listForPosition(db, positionId);
const states = (positionId: number): [string, number, string][] =>
  intentsOf(positionId).map((i) => [i.role, i.attempt, i.state]);
const errors = (like: string): number => auditRepo.getAll(db).filter((a) => a.type === "error" && (a.reason ?? "").startsWith(like)).length;
const ordersOf = (purpose: string) => broker.getOrders().filter((o) => o.purpose === purpose);
/** The broker still holds our full long (what an un-executed stop looks like on the net book). */
const holdLong = (): void => broker.setNetPositions([{ symbol: "RELIANCE", qty: 10, product: "MIS" }]);

// ── The resolver itself ───────────────────────────────────────────────────────

describe("UnknownOrderResolver", () => {
  function unknownEntryIntent(): OrderIntentRecord {
    const positionId = positionsRepo.insertPending(db, {
      symbol: "RELIANCE", qty: 10, product: "MIS", entryOrderId: null, slPct: 1, targetPct: 2, mode: "live",
    });
    const id = ordersRepo.insertIntent(db, {
      positionId, role: "E", attempt: 0, ordertag: `B261130E${positionId.toString(36).toUpperCase().padStart(6, "0")}0`,
      mode: "live", symbol: "RELIANCE", instrument: null, side: "BUY", positionSide: "LONG", qty: 10,
      kind: "MARKET", product: "MIS", triggerPrice: null, limitPrice: null, traceId: null, at: NOW,
    });
    ordersRepo.markUnknown(db, id, "timeout", NOW);
    return ordersRepo.getById(db, id)!;
  }
  const resolver = (): UnknownOrderResolver =>
    new UnknownOrderResolver({ broker, db, sleep: async (ms) => void slept.push(ms), ordertagEchoVerified: true });

  it("reads the order book 3 times over ~5 s (0, 2.5 s, 2.5 s) before looking elsewhere", async () => {
    const intent = unknownEntryIntent();
    const reads = broker.countOrderBookReads();
    expect(await resolver().resolve(intent)).toEqual({ kind: "absent" });
    expect(slept).toEqual([0, 2500, 2500]);
    expect(broker.countOrderBookReads() - reads).toBe(3);
  });

  it("finds an order the book only shows on a later read (eventual consistency)", async () => {
    const intent = unknownEntryIntent();
    await broker.placeOrder({
      purpose: "entry", positionSide: "LONG", symbol: "RELIANCE", qty: 10, product: "MIS", side: "BUY",
      kind: "MARKET", ordertag: intent.ordertag,
    });
    broker.hideNextOrderBookReads(1);
    const r = await resolver().resolve(intent);
    expect(r).toMatchObject({ kind: "found", via: "orderbook", orderId: "mock-1" });
    expect(slept).toEqual([0, 2500]); // stops reading once found
  });

  it("falls back to the trade book by tag", async () => {
    const intent = unknownEntryIntent();
    const { orderId } = await broker.placeOrder({
      purpose: "entry", positionSide: "LONG", symbol: "RELIANCE", qty: 10, product: "MIS", side: "BUY",
      kind: "MARKET", ordertag: intent.ordertag,
    });
    await broker.markFilled(orderId, 2500);
    broker.hideNextOrderBookReads(3);
    expect(await resolver().resolve(intent)).toMatchObject({ kind: "found", via: "tradebook", orderId });
  });

  it("is unresolved when the order book cannot be read", async () => {
    const intent = unknownEntryIntent();
    broker.failNextOrderBookReads(3);
    expect(await resolver().resolve(intent)).toMatchObject({ kind: "unresolved", reason: "lookup_failed" });
  });

  it("is unresolved when the net position shows quantity our books cannot explain", async () => {
    const intent = unknownEntryIntent();
    holdLong(); // the broker holds 10 RELIANCE, we hold none open → the entry probably executed
    expect(await resolver().resolve(intent)).toMatchObject({ kind: "unresolved", reason: "evidence" });
  });

  it("queries only the intent's lane", async () => {
    const paper = new MockBroker();
    paper.setLtp("RELIANCE", 2500); // equity order-type swap: a warm LTP, as production always has (the limit_sll entry and flatten read it)
    const live = new MockBroker();
    live.setLtp("RELIANCE", 2500); // equity order-type swap: a warm LTP, as production always has (the limit_sll entry and flatten read it)
    paper.failNextOrderBookReads(99); // a broken paper book must not block a live lookup
    const intent = unknownEntryIntent();
    const routing = new RoutingBroker({ db, paper, live });
    const r = await new UnknownOrderResolver({ broker: routing, db, sleep: async () => {}, ordertagEchoVerified: true }).resolve(intent);
    expect(r).toEqual({ kind: "absent" });
    expect(live.countOrderBookReads()).toBe(3);
    expect(paper.countOrderBookReads()).toBe(0);
  });
});

// ── Entry ─────────────────────────────────────────────────────────────────────

describe("an ENTRY with an unknown outcome", () => {
  it("accepted but the response was lost → found by tag and adopted; exactly one entry order", async () => {
    broker.timeoutNextPlace("entry", { accepted: true });
    const { entryOrderId, positionId } = await mgr.placeEntry(INTENT);
    expect(ordersOf("entry")).toHaveLength(1);
    expect(entryOrderId).toBe(ordersOf("entry")[0]!.id);
    expect(intentsOf(positionId)[0]).toMatchObject({ state: "placed", resolvedVia: "orderbook", brokerOrderId: entryOrderId });
    expect(positionsRepo.getById(db, positionId)).toMatchObject({ status: "pending" });
    // The normal flow continues: the fill protects the position.
    await broker.markFilled(entryOrderId, 2500);
    expect(positionsRepo.getById(db, positionId)!.status).toBe("open");
    expect(ordersOf("stop")).toHaveLength(1);
  });

  it("never reached the broker → proven absent: position 'failed', loud audit, NOT re-sent", async () => {
    broker.timeoutNextPlace("entry", { accepted: false });
    await expect(mgr.placeEntry(INTENT)).rejects.toThrow();
    expect(broker.getOrders()).toHaveLength(0); // no second POST
    const row = db.query<{ id: number; status: string }, []>("SELECT id, status FROM positions").get()!;
    expect(row.status).toBe("failed");
    expect(intentsOf(row.id)[0]).toMatchObject({ state: "failed", resolvedVia: "absent" });
    expect(errors("entry_unknown_absent")).toBe(1);
    expect(positionsRepo.hasActiveBySymbol(db, "RELIANCE")).toBe(false);
  });

  it("cannot be proven either way → stays pending (symbol blocked), audited, NOT re-sent", async () => {
    broker.timeoutNextPlace("entry", { accepted: false });
    broker.failNextOrderBookReads(3);
    await expect(mgr.placeEntry(INTENT)).rejects.toThrow(/unknown/);
    expect(broker.getOrders()).toHaveLength(0);
    const row = db.query<{ id: number; status: string; entry_order_id: string | null }, []>("SELECT id, status, entry_order_id FROM positions").get()!;
    expect(row).toMatchObject({ status: "pending", entry_order_id: null });
    expect(intentsOf(row.id)[0]!.state).toBe("unknown");
    expect(errors("entry_unknown_unresolved")).toBe(1);
    expect(positionsRepo.hasActiveBySymbol(db, "RELIANCE")).toBe(true);
  });

  it("found but REJECTED at the broker → failed, not re-sent", async () => {
    broker.timeoutNextPlace("entry", { accepted: true, status: "REJECTED" });
    await expect(mgr.placeEntry(INTENT)).rejects.toThrow();
    expect(ordersOf("entry")).toHaveLength(1);
    const row = db.query<{ id: number; status: string }, []>("SELECT id, status FROM positions").get()!;
    expect(row.status).toBe("failed");
    expect(intentsOf(row.id)[0]).toMatchObject({ state: "failed", resolvedVia: "orderbook" });
  });
});

// ── Stop ──────────────────────────────────────────────────────────────────────

async function filledEntry(): Promise<{ entryOrderId: string; positionId: number }> {
  const r = await mgr.placeEntry(INTENT);
  return r;
}

describe("a STOP with an unknown outcome", () => {
  it("accepted → adopted: open, exactly one stop, no flatten", async () => {
    const { entryOrderId, positionId } = await filledEntry();
    broker.timeoutNextPlace("stop", { accepted: true });
    await broker.markFilled(entryOrderId, 2500);
    const pos = positionsRepo.getById(db, positionId)!;
    expect(pos.status).toBe("open");
    expect(ordersOf("stop")).toHaveLength(1);
    expect(pos.slOrderId).toBe(ordersOf("stop")[0]!.id);
    expect(ordersOf("flatten")).toHaveLength(0);
    expect(states(positionId)).toEqual([["E", 0, "placed"], ["S", 0, "placed"], ["T", 0, "placed"]]);
    expect(db.query<{ p: number }, []>("SELECT sl_price AS p FROM positions").get()!.p).toBe(2475);
  });

  it("proven absent → re-placed ONCE with the attempt char bumped; open, no flatten", async () => {
    const { entryOrderId, positionId } = await filledEntry();
    holdLong();
    broker.timeoutNextPlace("stop", { accepted: false });
    await broker.markFilled(entryOrderId, 2500);
    const pos = positionsRepo.getById(db, positionId)!;
    expect(pos.status).toBe("open");
    expect(ordersOf("stop")).toHaveLength(1);
    expect(ordersOf("flatten")).toHaveLength(0);
    expect(states(positionId)).toEqual([["E", 0, "placed"], ["S", 0, "failed"], ["S", 1, "placed"], ["T", 0, "placed"]]);
    const [s0, s1] = intentsOf(positionId).filter((i) => i.role === "S");
    expect(s0!.resolvedVia).toBe("absent");
    expect(s1!.ordertag.slice(0, -1)).toBe(s0!.ordertag.slice(0, -1));
    expect(s0!.ordertag.endsWith("0") && s1!.ordertag.endsWith("1")).toBe(true);
    expect(ordersOf("stop")[0]!.ordertag).toBe(s1!.ordertag);
  });

  it("proven absent and the re-place is REJECTED → flatten (protect_failed)", async () => {
    const { entryOrderId, positionId } = await filledEntry();
    holdLong();
    broker.timeoutNextPlace("stop", { accepted: false });
    broker.failNextStopLoss(new Error("rms reject")); // the re-place
    await broker.markFilled(entryOrderId, 2500);
    const row = db.query<{ status: string; exit_reason: string; flatten_order_id: string }, []>("SELECT status, exit_reason, flatten_order_id FROM positions").get()!;
    expect(row).toMatchObject({ status: "closed", exit_reason: "protect_failed" });
    expect(row.flatten_order_id).toBe(ordersOf("flatten")[0]!.id);
    expect(states(positionId)).toEqual([["E", 0, "placed"], ["S", 0, "failed"], ["S", 1, "failed"], ["F", 0, "placed"]]);
  });

  it("the re-place is ALSO ambiguous and absent → no third attempt; flatten", async () => {
    const { entryOrderId, positionId } = await filledEntry();
    holdLong();
    broker.timeoutNextPlace("stop", { accepted: false, times: 2 });
    await broker.markFilled(entryOrderId, 2500);
    expect(states(positionId)).toEqual([["E", 0, "placed"], ["S", 0, "failed"], ["S", 1, "failed"], ["F", 0, "placed"]]);
    expect(ordersOf("stop")).toHaveLength(0);
    expect(positionsRepo.getById(db, positionId)!.status).toBe("closed");
  });

  it("lookups cannot prove anything → HOLD (P1), no flatten (R1 review 2 H3); the stop intent stays 'unknown'", async () => {
    const { entryOrderId, positionId } = await filledEntry();
    broker.timeoutNextPlace("stop", { accepted: false });
    broker.failNextOrderBookReads(3);
    await broker.markFilled(entryOrderId, 2500);
    expect(states(positionId)).toEqual([["E", 0, "placed"], ["S", 0, "unknown"]]);
    expect(positionsRepo.getById(db, positionId)!.status).toBe("pending");
    expect(errors("stop_unknown_unresolved")).toBe(1);
    expect(ordersOf("flatten")).toHaveLength(0);
  });

  it("evidence the position is already gone at the broker → no flatten (it would open a reverse position), held + audited", async () => {
    const { entryOrderId, positionId } = await filledEntry();
    broker.setNetPositions([]); // flat at the broker
    broker.timeoutNextPlace("stop", { accepted: false });
    await broker.markFilled(entryOrderId, 2500);
    expect(ordersOf("flatten")).toHaveLength(0);
    expect(ordersOf("stop")).toHaveLength(0);
    expect(positionsRepo.getById(db, positionId)!.status).toBe("pending");
    expect(states(positionId)).toEqual([["E", 0, "placed"], ["S", 0, "unknown"]]);
    expect(errors("stop_unknown_evidence")).toBe(1);
  });

  it("a SHORT's stop is resolved the same way (side-correct: BUY stop re-placed)", async () => {
    const { entryOrderId, positionId } = await mgr.placeEntry({ ...INTENT, side: "SELL" });
    broker.setNetPositions([{ symbol: "RELIANCE", qty: 10, product: "MIS", side: "SHORT" }]);
    broker.timeoutNextPlace("stop", { accepted: false });
    await broker.markFilled(entryOrderId, 2500);
    expect(positionsRepo.getById(db, positionId)!.status).toBe("open");
    expect(ordersOf("stop")[0]).toMatchObject({ side: "BUY", triggerPrice: 2525 });
  });
});

// ── Target / flatten ──────────────────────────────────────────────────────────

describe("a TARGET or FLATTEN with an unknown outcome", () => {
  it("target proven absent → re-placed once; open with both legs", async () => {
    const { entryOrderId, positionId } = await filledEntry();
    holdLong();
    broker.timeoutNextPlace("target", { accepted: false });
    await broker.markFilled(entryOrderId, 2500);
    const pos = positionsRepo.getById(db, positionId)!;
    expect(pos.status).toBe("open");
    expect(pos.targetOrderId).toBe(ordersOf("target")[0]!.id);
    expect(states(positionId)).toEqual([["E", 0, "placed"], ["S", 0, "placed"], ["T", 0, "failed"], ["T", 1, "placed"]]);
  });

  it("target unresolved → open with its SL only (as a failed target today), audited", async () => {
    const { entryOrderId, positionId } = await filledEntry();
    broker.timeoutNextPlace("target", { accepted: false });
    broker.failNextOrderBookReads(3);
    await broker.markFilled(entryOrderId, 2500);
    const pos = positionsRepo.getById(db, positionId)!;
    expect(pos).toMatchObject({ status: "open", targetOrderId: null });
    expect(pos.slOrderId).not.toBeNull();
    expect(errors("target_place_failed")).toBe(1);
  });

  it("flatten accepted but the response lost → adopted as the row's flatten_order_id", async () => {
    const { entryOrderId, positionId } = await filledEntry();
    broker.failNextStopLoss(new Error("rms reject"));
    broker.timeoutNextPlace("flatten", { accepted: true });
    await broker.markFilled(entryOrderId, 2500);
    const row = db.query<{ flatten_order_id: string | null; exit_reason: string }, []>("SELECT flatten_order_id, exit_reason FROM positions").get()!;
    expect(row.exit_reason).toBe("protect_failed");
    expect(row.flatten_order_id).toBe(ordersOf("flatten")[0]!.id);
    expect(ordersOf("flatten")).toHaveLength(1);
    expect(states(positionId).at(-1)).toEqual(["F", 0, "placed"]);
  });
});

// ── Tracing ───────────────────────────────────────────────────────────────────

describe("trace marks for unknown orders", () => {
  it("order.intent → order.unknown → order.resolved, each carrying the ordertag", async () => {
    const tracer = new TraceRecorder({ db, flushIntervalMs: 0 });
    mgr = new OrderManager(broker, db, () => NOW, undefined, tracer, { unknownLookup: { sleep: async () => {}, ordertagEchoVerified: true } });
    broker.timeoutNextPlace("entry", { accepted: true });
    const trace = tracer.newTrace();
    const { positionId } = await runWithTrace(trace, () => mgr.placeEntry(INTENT));
    tracer.flush();
    const ev = db
      .query<{ stage: string; attrs: string | null }, [string]>("SELECT stage, attrs FROM trace_events WHERE trace_id = ? ORDER BY ts_us, seq")
      .all(trace.id);
    expect(ev.map((e) => e.stage)).toEqual(["order.intent", "broker.sent", "order.unknown", "order.resolved", "position.pending"]);
    const tag = intentsOf(positionId)[0]!.ordertag;
    const attrs = ev.map((e) => JSON.parse(e.attrs ?? "{}") as Record<string, unknown>);
    expect(attrs[0]).toMatchObject({ ordertag: tag, role: "E" });
    expect(attrs[2]).toMatchObject({ ordertag: tag, code: "TIMEOUT" });
    expect(attrs[3]).toMatchObject({ ordertag: tag, outcome: "found", via: "orderbook" });
  });

  it("a timeout is ambiguous; a plain broker error is not", async () => {
    broker.placeOrder = async () => {
      throw new BrokerError("TIMEOUT", "slow");
    };
    broker.failNextOrderBookReads(3);
    await expect(mgr.placeEntry(INTENT)).rejects.toThrow();
    expect(db.query<{ state: string }, []>("SELECT state FROM orders").get()!.state).toBe("unknown");
  });
});
