// Wave 2 R1a hardening — tracing can never change what happens to an order (written BEFORE the fix).
//
//   1. handleOrderUpdate's tracing prelude (trace-link lookup, resume, markAt, measure) ran
//      unguarded BEFORE the fill was handled: a throw there dropped the fill → no SL/target →
//      a naked position. It must always fall through to the fill handling.
//   2. specAttrs(spec) was evaluated as an ARGUMENT to mark(), outside mark()'s own try. Inside
//      the stop / flatten paths a throw there would take the wrong branch (flatten instead of a
//      stop; no flatten order at all). The attrs are now built lazily inside mark().

import { describe, it, expect, afterEach } from "bun:test";
import type { Database } from "bun:sqlite";
import { openDb } from "../../src/store/db.ts";
import { MockBroker } from "../../src/broker/mock.ts";
import { OrderManager } from "../../src/execution/orderManager.ts";
import { CURRENT_ORDER_POLICY, type OrderTypePolicy } from "../../src/execution/orderPolicy.ts";
import { TraceRecorder } from "../../src/observability/trace.ts";
import { mark, runWithTrace } from "../../src/observability/traceContext.ts";
import { dayStateRepo, positionsRepo, settingsRepo } from "../../src/store/repositories.ts";
import type { OrderSpec } from "../../src/broker/types.ts";
import type { OrderIntent } from "../../src/engine/types.ts";

const NOW = new Date("2026-11-30T04:30:00.000Z");
const INTENT: OrderIntent = { symbol: "RELIANCE", side: "BUY", qty: 10, product: "MIS", slPct: 1, targetPct: 2, mode: "live" };

function setup(opts: { tracer?: TraceRecorder; policy?: OrderTypePolicy } = {}): { db: Database; broker: MockBroker; mgr: OrderManager; tracer: TraceRecorder } {
  const db = openDb(":memory:");
  settingsRepo.ensureDefault(db);
  dayStateRepo.ensureToday(db, "2026-11-30");
  const broker = new MockBroker();
  broker.setLtp("RELIANCE", 2500); // equity order-type swap: a warm LTP, as production always has (the limit_sll entry and flatten read it)
  const tracer = opts.tracer ?? new TraceRecorder({ db, flushIntervalMs: 0 });
  const mgr = new OrderManager(broker, db, () => NOW, opts.policy, tracer);
  broker.onOrderUpdate((u) => mgr.handleOrderUpdate(u));
  return { db, broker, mgr, tracer };
}

/** Place the entry inside a trace, so the position carries a trace id and its fill resumes it. */
async function tracedEntry(mgr: OrderManager, tracer: TraceRecorder): Promise<{ entryOrderId: string; positionId: number }> {
  return runWithTrace(tracer.newTrace(), () => mgr.placeEntry(INTENT));
}

const restore: (() => void)[] = [];
afterEach(() => {
  while (restore.length) restore.pop()!();
});

describe("handleOrderUpdate — the tracing prelude cannot drop a fill", () => {
  it("a throwing trace-link lookup still protects the fill", async () => {
    const { broker, mgr, tracer, db } = setup();
    const { entryOrderId, positionId } = await tracedEntry(mgr, tracer);
    const orig = positionsRepo.traceLinkForOrderId;
    positionsRepo.traceLinkForOrderId = () => {
      throw new Error("SQLITE_BUSY");
    };
    restore.push(() => (positionsRepo.traceLinkForOrderId = orig));
    await broker.markFilled(entryOrderId, 2500);
    expect(positionsRepo.getById(db, positionId)!.status).toBe("open");
    expect(broker.getOrders().map((o) => o.type)).toEqual(["MARKET_BUY", "STOP_LOSS", "TARGET"]);
  });

  it("a throwing tracer.resume still protects the fill", async () => {
    const { broker, mgr, tracer, db } = setup();
    const { entryOrderId, positionId } = await tracedEntry(mgr, tracer);
    tracer.resume = () => {
      throw new Error("tracer broken");
    };
    await broker.markFilled(entryOrderId, 2500);
    expect(positionsRepo.getById(db, positionId)!.status).toBe("open");
    expect(broker.getOrders().filter((o) => o.type === "STOP_LOSS")).toHaveLength(1);
  });

  it("a throwing markAt / measure still protects the fill", async () => {
    const { broker, mgr, tracer, db } = setup();
    const { entryOrderId, positionId } = await tracedEntry(mgr, tracer);
    const realResume = tracer.resume.bind(tracer);
    tracer.resume = (id: string) => {
      const t = realResume(id);
      t.markAt = () => {
        throw new Error("markAt broken");
      };
      t.measure = () => {
        throw new Error("measure broken");
      };
      return t;
    };
    await broker.emitOrderUpdate({ orderId: entryOrderId, status: "FILLED", avgPrice: 2500, exchangeTimeMs: Date.now() });
    expect(positionsRepo.getById(db, positionId)!.status).toBe("open");
    expect(broker.getOrders().filter((o) => o.type === "TARGET")).toHaveLength(1);
  });
});

/**
 * A policy whose specs blow up when their `positionSide` is read a second time. The order
 * manager itself reads it once (writing the intent); the second read is the trace-attrs builder.
 */
function poisonedAttrsPolicy(purpose: OrderSpec["purpose"]): OrderTypePolicy {
  const poison = (spec: OrderSpec): OrderSpec => {
    if (spec.purpose !== purpose) return spec;
    const side = spec.positionSide;
    let reads = 0;
    Object.defineProperty(spec, "positionSide", {
      enumerable: true,
      configurable: true,
      get() {
        reads += 1;
        if (reads > 1) throw new Error("attrs exploded");
        return side;
      },
    });
    return spec;
  };
  const P = CURRENT_ORDER_POLICY;
  return {
    name: "poisoned",
    entry: (r) => poison(P.entry(r)),
    stop: (r) => poison(P.stop(r)),
    target: (r) => poison(P.target(r)),
    flatten: (r) => poison(P.flatten(r)),
  };
}

describe("trace attrs are built inside mark() — a throw there cannot change the branch taken", () => {
  it("mark() swallows a throwing lazy attrs builder", () => {
    const db = openDb(":memory:");
    const tracer = new TraceRecorder({ db, flushIntervalMs: 0 });
    expect(() =>
      runWithTrace(tracer.newTrace(), () =>
        mark("x", () => {
          throw new Error("boom");
        }),
      ),
    ).not.toThrow();
  });

  it("the stop is still placed (no spurious flatten) when its sent-attrs throw", async () => {
    const db0 = openDb(":memory:");
    const { broker, mgr, tracer, db } = setup({ tracer: new TraceRecorder({ db: db0, flushIntervalMs: 0 }), policy: poisonedAttrsPolicy("stop") });
    const { entryOrderId, positionId } = await tracedEntry(mgr, tracer);
    await broker.markFilled(entryOrderId, 2500);
    expect(positionsRepo.getById(db, positionId)!.status).toBe("open");
    expect(broker.getOrders().filter((o) => o.purpose === "flatten")).toHaveLength(0);
  });

  it("the flatten order is still sent when its sent-attrs throw", async () => {
    const db0 = openDb(":memory:");
    const { broker, mgr, tracer, db } = setup({ tracer: new TraceRecorder({ db: db0, flushIntervalMs: 0 }), policy: poisonedAttrsPolicy("flatten") });
    const { entryOrderId } = await tracedEntry(mgr, tracer);
    broker.failNextStopLoss(new Error("rms reject"));
    await broker.markFilled(entryOrderId, 2500);
    const flat = broker.getOrders().filter((o) => o.purpose === "flatten");
    expect(flat).toHaveLength(1);
    expect(db.query<{ f: string | null }, []>("SELECT flatten_order_id AS f FROM positions").get()!.f).toBe(flat[0]!.id);
  });

  it("the entry is still sent when its sent-attrs throw", async () => {
    const db0 = openDb(":memory:");
    const { broker, mgr, tracer } = setup({ tracer: new TraceRecorder({ db: db0, flushIntervalMs: 0 }), policy: poisonedAttrsPolicy("entry") });
    const { entryOrderId } = await tracedEntry(mgr, tracer);
    expect(broker.getOrders()[0]!.id).toBe(entryOrderId);
  });
});

describe("flatten_order_id lookup", () => {
  it("is index-backed (partial index), like the other order-id lookups", () => {
    const db = openDb(":memory:");
    const idx = db.query<{ name: string }, []>("PRAGMA index_list(positions)").all().map((r) => r.name);
    expect(idx).toContain("idx_positions_flatten_order_id");
  });
});
