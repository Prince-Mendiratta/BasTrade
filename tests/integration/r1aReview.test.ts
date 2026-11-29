// R1a review (FIX_REQUIRED) — every finding reproduced as a failing test first, then fixed.
// Built on the reviewer's scratch repros (/tmp/r1a-726/tests/scratch: naked / nulldata / stops).
//
//   C1  a filled entry adopted after an ambiguous outcome must be PROTECTED (fill pushed during
//       the lookup; found complete in the book; found in the trade book); a STOP found complete
//       is an executed stop (book the exit), never "a working stop" with a stray target
//   H1  never conclude "absent" unless the SAME order-book read proves Angel echoes ordertag
//       (ORDERTAG_ECHO_VERIFIED, default false): no entry failed / stop re-placed on "absent"
//   H2  a place response with data:null / no orderid is an ambiguous EMPTY_RESPONSE, never a
//       TypeError, and "" is never stored as a broker order id
//   H3  never leave a stray protective order: a sibling / stop whose intent is `unknown` is
//       re-resolved and cancelled on flatten and on every exit; else P1 + watch
//   H4  the stop "evidence" hold re-reads the positions after a short delay, and is P1-audited
//   M1  a flatten proven absent while the broker still holds → re-sent ONCE (attempt bumped)
//   M2  AB1004 / AB2000 / AB2001 are ambiguous
//   M3  an adopted order must match the intent (symbol / side / qty) — else unresolved + P1
//   M5  an in-flight intent older than ~30 s is audited by the supervisor
//   M6  the resolver's reads use a ~2 s timeout
//   LOW attempt numbers are per IST date; a corrupt FUT snapshot fails loudly; follow-ups carry
//       the full snapshot (a byKey miss falls back to the stored tradingsymbol + tick)
//   LOW tracing in the supervisor and the webhook cannot change an outcome

import { describe, it, expect, beforeAll, afterAll, beforeEach } from "bun:test";
import { afterEach } from "bun:test";
import type { Database } from "bun:sqlite";
import { openDb } from "../../src/store/db.ts";
import { MockBroker } from "../../src/broker/mock.ts";
import { AngelBroker } from "../../src/broker/angel.ts";
import { BrokerError, SmartApiRest, isAmbiguousBrokerError } from "../../src/broker/smartApiRest.ts";
import { OrderManager } from "../../src/execution/orderManager.ts";
import { UnknownOrderResolver } from "../../src/execution/orderResolver.ts";
import { PositionSupervisor, type SupervisorAlert } from "../../src/execution/supervisor.ts";
import { TraceRecorder } from "../../src/observability/trace.ts";
import { runWithTrace } from "../../src/observability/traceContext.ts";
import { createApp } from "../../src/server/webhook.ts";
import { auditRepo, dayStateRepo, ordersRepo, positionsRepo, settingsRepo, symbolsRepo } from "../../src/store/repositories.ts";
import type { OrderIntent } from "../../src/engine/types.ts";
import { checkMockExitQty } from "../helpers/invariants.ts";
import { settledFetch } from "../helpers/settle.ts";

// R1 follow-up review: I7 (no working exit can close more than is held) after EVERY test.
afterEach(() => expect(checkMockExitQty(db, broker)).toEqual([]));

const NOW = new Date("2026-11-30T04:30:00.000Z");
const INTENT: OrderIntent = { symbol: "RELIANCE", side: "BUY", qty: 10, product: "MIS", slPct: 1, targetPct: 2, mode: "live" };

let db: Database;
let broker: MockBroker;
let mgr: OrderManager;
let slept: number[];

function build(opts: { echo?: boolean; sleep?: (ms: number) => Promise<void> } = {}): void {
  db = openDb(":memory:");
  settingsRepo.ensureDefault(db);
  dayStateRepo.ensureToday(db, "2026-11-30");
  broker = new MockBroker();
  broker.setLtp("RELIANCE", 2500);
  slept = [];
  mgr = new OrderManager(broker, db, () => NOW, undefined, undefined, {
    unknownLookup: {
      sleep: opts.sleep ?? (async (ms) => void slept.push(ms)),
      ...(opts.echo !== undefined ? { ordertagEchoVerified: opts.echo } : {}),
    },
  });
  broker.onOrderUpdate((u) => mgr.handleOrderUpdate(u));
}
beforeEach(() => build());

const of = (purpose: string) => broker.getOrders().filter((o) => o.purpose === purpose);
const working = (purpose: string) => of(purpose).filter((o) => o.status === "OPEN");
const audits = (prefix: string) => auditRepo.getAll(db).filter((a) => (a.reason ?? "").startsWith(prefix));
const pos = (id = 1) => positionsRepo.getById(db, id)!;
const states = (id = 1) => ordersRepo.listForPosition(db, id).map((i) => [i.role, i.attempt, i.state]);
const holdLong = (qty = 10) => broker.setNetPositions([{ symbol: "RELIANCE", qty, product: "MIS" }]);

describe("C1 — an adopted, filled entry is protected", () => {
  it("A: the fill is pushed DURING the lookup (scratch A)", async () => {
    let fired = false;
    build({
      sleep: async () => {
        if (fired) return;
        fired = true;
        const e = broker.getOrders().find((o) => o.purpose === "entry")!;
        await broker.markFilled(e.id, 2500);
      },
    });
    broker.timeoutNextPlace("entry", { accepted: true });
    const { positionId } = await mgr.placeEntry(INTENT);
    expect(pos(positionId).status).toBe("open");
    expect(working("stop")).toHaveLength(1);
  });

  it("B: found already complete in the order book (with its average price)", async () => {
    broker.timeoutNextPlace("entry", { accepted: true, status: "FILLED", fillPrice: 2500 });
    const { positionId } = await mgr.placeEntry(INTENT);
    expect(pos(positionId)).toMatchObject({ status: "open", entryPrice: 2500 });
    expect(working("stop")).toHaveLength(1);
  });

  it("B': found complete with NO price in the book → priced from the trade book", async () => {
    broker.timeoutNextPlace("entry", { accepted: true, status: "FILLED" });
    const e = () => broker.getOrders().find((o) => o.purpose === "entry")!;
    broker.addExternalTrade({ orderId: "will-be-replaced", symbol: "X", side: "BUY", qty: 1, price: 1, product: "MIS" });
    const orig = broker.listTrades.bind(broker);
    broker.listTrades = async () => [...(await orig()), { orderId: e().id, symbol: "RELIANCE", side: "BUY", qty: 10, price: 2501 }];
    const { positionId } = await mgr.placeEntry(INTENT);
    expect(pos(positionId)).toMatchObject({ status: "open", entryPrice: 2501 });
  });

  it("found only in the TRADE book → protected at the trade price", async () => {
    broker.timeoutNextPlace("entry", { accepted: true, status: "FILLED", fillPrice: 2502 });
    broker.hideNextOrderBookReads(3);
    const { positionId } = await mgr.placeEntry(INTENT);
    expect(pos(positionId)).toMatchObject({ status: "open", entryPrice: 2502 });
    expect(working("stop")).toHaveLength(1);
  });

  it("a STOP found complete is an EXECUTED stop: booked stop_loss, no stray target", async () => {
    const { entryOrderId } = await mgr.placeEntry(INTENT);
    broker.timeoutNextPlace("stop", { accepted: true, status: "FILLED", fillPrice: 2474 });
    await broker.markFilled(entryOrderId, 2500);
    const row = db.query<{ status: string; exit_reason: string; pnl: number }, []>("SELECT status, exit_reason, pnl FROM positions").get()!;
    expect(row).toEqual({ status: "closed", exit_reason: "stop_loss", pnl: -260 });
    expect(working("target")).toHaveLength(0);
  });
});

describe("H1 — 'absent' needs proof that the book echoes ordertag", () => {
  it("default (unverified): a not-found stop is never re-placed on a missed TAG — only once its absence is proven by SHAPE (R1 re-verify N1b)", async () => {
    // Nothing we placed today shows a tag in the read → no echo proof. A blind re-place is
    // forbidden; with the broker holding the qty, no order of the stop's shape working and no
    // matching execution, the stop is proven absent by shape and re-placed (exactly one).
    const { entryOrderId } = await mgr.placeEntry(INTENT);
    const orig = broker.listOrders.bind(broker);
    broker.listOrders = async () => (await orig()).map(({ ordertag: _t, ...o }) => o);
    holdLong();
    broker.timeoutNextPlace("stop", { accepted: false });
    await broker.markFilled(entryOrderId, 2500);
    expect(working("stop")).toHaveLength(1);
    expect(ordersRepo.listForPosition(db, 1).filter((i) => i.role === "S").map((i) => i.state)).toEqual(["failed", "placed"]);
  });

  it("…and with an order of the stop's shape working (untagged), that order IS the stop — no second one", async () => {
    const { entryOrderId } = await mgr.placeEntry(INTENT);
    const orig = broker.listOrders.bind(broker);
    broker.listOrders = async () => (await orig()).map(({ ordertag: _t, ...o }) => o);
    holdLong();
    broker.timeoutNextPlace("stop", { accepted: true });
    await broker.markFilled(entryOrderId, 2500);
    expect(of("stop")).toHaveLength(1);
    expect(pos().status).toBe("open");
  });

  it("default (unverified): an entry not found is NOT marked failed", async () => {
    broker.timeoutNextPlace("entry", { accepted: false });
    await expect(mgr.placeEntry(INTENT)).rejects.toThrow(/unknown/);
    expect(pos().status).toBe("pending");
  });

  it("proof in the same read (one of today's tagged orders shows its tag) allows 'absent'", async () => {
    const { entryOrderId } = await mgr.placeEntry(INTENT); // its tag is echoed by the mock book
    holdLong();
    broker.timeoutNextPlace("stop", { accepted: false });
    await broker.markFilled(entryOrderId, 2500);
    expect(states()).toContainEqual(["S", 1, "placed"]);
  });

  it("ORDERTAG_ECHO_VERIFIED=true: absence counts without per-read proof", async () => {
    build({ echo: true });
    broker.timeoutNextPlace("entry", { accepted: false });
    await expect(mgr.placeEntry(INTENT)).rejects.toThrow();
    expect(pos().status).toBe("failed");
  });
});

describe("H2 — malformed place responses", () => {
  let server: ReturnType<typeof Bun.serve>;
  let resp: unknown;
  beforeAll(() => {
    server = Bun.serve({
      port: 0,
      async fetch(req) {
        const p = new URL(req.url).pathname;
        if (p.endsWith("placeOrder")) return Response.json(resp);
        return Response.json({ status: true, message: "", errorcode: "", data: [] });
      },
    });
  });
  afterAll(() => server.stop(true));
  function angel(): AngelBroker {
    return new AngelBroker({
      rest: new SmartApiRest({ baseUrl: `http://127.0.0.1:${server.port}`, apiKey: "k", getJwt: () => "j" }),
      resolver: { resolve: () => ({ tradingsymbol: "RELIANCE-EQ", symboltoken: "2885", tickSize: 0.05, exchange: "NSE" }) },
      ltpSource: { getLtp: () => 2500 },
      db: openDb(":memory:"),
    });
  }
  const spec = { purpose: "entry" as const, positionSide: "LONG" as const, symbol: "RELIANCE", qty: 1, product: "MIS" as const, side: "BUY" as const, kind: "MARKET" as const };
  for (const [name, r] of [
    ["data:null", { status: true, message: "SUCCESS", errorcode: "", data: null }],
    ["orderid ''", { status: true, message: "SUCCESS", errorcode: "", data: { orderid: "" } }],
    ["no orderid", { status: true, message: "SUCCESS", errorcode: "", data: { script: "RELIANCE-EQ" } }],
  ] as const) {
    it(`${name} → BrokerError EMPTY_RESPONSE (ambiguous), never a TypeError`, async () => {
      resp = r;
      const e = await angel().placeOrder(spec).catch((x: unknown) => x);
      expect(e).toBeInstanceOf(BrokerError);
      expect((e as BrokerError).errorcode).toBe("EMPTY_RESPONSE");
      expect(isAmbiguousBrokerError(e)).toBe(true);
    });
  }
});

describe("H3 — no stray protective order", () => {
  it("scratch C: stop accepted but unresolvable → HOLD (P1, no flatten — R1 review 2 H3): the live stop protects it", async () => {
    const { entryOrderId } = await mgr.placeEntry(INTENT);
    broker.timeoutNextPlace("stop", { accepted: true });
    broker.failNextOrderBookReads(3);
    await broker.markFilled(entryOrderId, 2500);
    expect(pos().status).toBe("pending");
    expect(of("flatten")).toHaveLength(0);
    expect(working("stop")).toHaveLength(1); // never a flatten next to a live stop
    expect(audits("alert:P1:stop_unresolved_hold")).toHaveLength(1);
  });

  it("scratch E: target accepted but unresolved, then the SL fills → the stray target is cancelled", async () => {
    const { entryOrderId } = await mgr.placeEntry(INTENT);
    broker.timeoutNextPlace("target", { accepted: true });
    broker.failNextOrderBookReads(3);
    await broker.markFilled(entryOrderId, 2500);
    await broker.markFilled(pos().slOrderId!, 2475);
    expect(pos().status).toBe("closed");
    expect(working("target")).toHaveLength(0);
  });

  it("a sibling that cannot be found is P1-audited and left on the supervisor's watch list", async () => {
    const { entryOrderId } = await mgr.placeEntry(INTENT);
    broker.timeoutNextPlace("target", { accepted: true });
    broker.failNextOrderBookReads(3);
    await broker.markFilled(entryOrderId, 2500);
    broker.failNextOrderBookReads(99);
    await broker.markFilled(pos().slOrderId!, 2475);
    expect(audits("alert:P1:stray_order_watch")).toHaveLength(1);
    expect(ordersRepo.listForPosition(db, 1).find((i) => i.role === "T")!.state).toBe("unknown");
    broker.failNextOrderBookReads(0);
  });

  it("concurrent resolutions share one order-book rate limit (≥ 1 s between reads)", async () => {
    const r = new UnknownOrderResolver({ broker, db, sleep: async (ms) => void slept.push(ms), minReadIntervalMs: 1000 });
    expect(r.readSpacingMs()).toBe(1000);
  });
});

describe("H4 — the stop 'evidence' hold re-checks first", () => {
  it("a net book that lagged once is re-read: the stop is then re-placed (scratch D)", async () => {
    const { entryOrderId } = await mgr.placeEntry(INTENT);
    broker.timeoutNextPlace("stop", { accepted: false });
    let reads = 0;
    broker.listOpenPositions = async () => (reads++ === 0 ? [] : [{ symbol: "RELIANCE", qty: 10, product: "MIS" }]);
    await broker.markFilled(entryOrderId, 2500);
    expect(pos().status).toBe("open");
    expect(working("stop")).toHaveLength(1);
  });

  it("evidence that persists holds the row pending with a P1 audit", async () => {
    const { entryOrderId } = await mgr.placeEntry(INTENT);
    broker.timeoutNextPlace("stop", { accepted: false });
    broker.setNetPositions([]);
    await broker.markFilled(entryOrderId, 2500);
    expect(pos().status).toBe("pending");
    expect(audits("alert:P1:stop_evidence_hold")).toHaveLength(1);
  });
});

describe("M1 — a flatten proven absent while the broker holds is re-sent once", () => {
  it("scratch F: re-sent with the attempt bumped (net re-checked first), P1-audited", async () => {
    const { entryOrderId } = await mgr.placeEntry(INTENT);
    broker.failNextStopLoss(new Error("rejected"));
    broker.timeoutNextPlace("flatten", { accepted: false });
    holdLong();
    await broker.markFilled(entryOrderId, 2500);
    expect(of("flatten")).toHaveLength(1);
    expect(states().filter((s) => s[0] === "F")).toEqual([["F", 0, "failed"], ["F", 1, "placed"]]);
    expect(audits("alert:P1:flatten_resent")).toHaveLength(1);
  });

  it("not re-sent when the quantity is already gone", async () => {
    const { entryOrderId } = await mgr.placeEntry(INTENT);
    broker.failNextStopLoss(new Error("rejected"));
    broker.timeoutNextPlace("flatten", { accepted: false });
    let reads = 0;
    broker.listOpenPositions = async () => (reads++ === 0 ? [{ symbol: "RELIANCE", qty: 10, product: "MIS" }] : []);
    await broker.markFilled(entryOrderId, 2500);
    expect(of("flatten")).toHaveLength(0);
  });
});

describe("M2 / M3 / M6", () => {
  it("M2: AB1004, AB2000, AB2001 are ambiguous", () => {
    for (const c of ["AB1004", "AB2000", "AB2001"]) expect(isAmbiguousBrokerError(new BrokerError(c, "x"))).toBe(true);
  });

  it("M3: an order found by tag that does not match the intent (side/qty/symbol) is NOT adopted", async () => {
    broker.timeoutNextPlace("entry", { accepted: false });
    // A different order carrying the same tag (e.g. a tag reused after a DB restore).
    broker.addExternalOrder({ id: "imposter", symbol: "RELIANCE", side: "SELL", qty: 3, kind: "MARKET", ordertag: "B261130E0000010" });
    await expect(mgr.placeEntry(INTENT)).rejects.toThrow(/unknown/);
    expect(pos().status).toBe("pending");
    expect(audits("alert:P1:ordertag_mismatch")).toHaveLength(1);
  });

  it("M6: resolver reads ask for a ~2 s timeout", async () => {
    const seen: (number | undefined)[] = [];
    const orig = broker.listOrders.bind(broker);
    broker.listOrders = async (mode, opts) => {
      seen.push(opts?.timeoutMs);
      return orig(mode, opts);
    };
    broker.timeoutNextPlace("entry", { accepted: true });
    await mgr.placeEntry(INTENT);
    expect(seen[0]).toBe(2000);
  });
});

describe("M5 — the supervisor audits stale in-flight intents", () => {
  it("an intent left in flight > 30 s is audited once", async () => {
    const id = positionsRepo.insertPending(db, { symbol: "RELIANCE", qty: 10, product: "MIS", entryOrderId: "e", slPct: 1, targetPct: 2, mode: "live" });
    ordersRepo.insertIntent(db, {
      positionId: id, role: "T", attempt: 0, ordertag: "B261130T0000010", mode: "live", symbol: "RELIANCE", instrument: null, side: "SELL",
      positionSide: "LONG", qty: 10, kind: "LIMIT", product: "MIS", triggerPrice: null, limitPrice: 2550, traceId: null, at: new Date(NOW.getTime() - 60_000),
    });
    const alerts: SupervisorAlert[] = [];
    const sup = () => new PositionSupervisor({ db, broker, orderManager: mgr, now: () => NOW, alert: (a) => void alerts.push(a) });
    await sup().runOnce();
    await sup().runOnce();
    expect(alerts.filter((a) => a.code === "intent_stale_in_flight")).toHaveLength(1);
  });
});

describe("LOW", () => {
  it("attempt numbers restart per IST date (a CNC re-armed daily never exhausts the attempt char)", () => {
    const id = positionsRepo.insertPending(db, { symbol: "RELIANCE", qty: 1, product: "CNC", entryOrderId: "e", slPct: 1, targetPct: 2, mode: "live" });
    for (let a = 0; a < 36; a++) {
      ordersRepo.insertIntent(db, {
        positionId: id, role: "S", attempt: a, ordertag: `B261127S${id.toString(36).toUpperCase().padStart(6, "0")}${a.toString(36).toUpperCase()}`, mode: "live", symbol: "RELIANCE",
        instrument: null, side: "SELL", positionSide: "LONG", qty: 1, kind: "STOPLOSS_MARKET", product: "CNC", triggerPrice: 1, limitPrice: null, traceId: null, at: NOW,
      });
    }
    expect(ordersRepo.nextAttempt(db, id, "S", "261130")).toBe(0);
    expect(ordersRepo.nextAttempt(db, id, "S", "261127")).toBe(36);
  });

  it("a partially written FUT snapshot fails loudly (never re-resolves the symbol)", () => {
    const id = positionsRepo.insertPending(db, { symbol: "NIFTY", qty: 65, product: "MIS", entryOrderId: "e", slPct: 1, targetPct: 2, mode: "live" });
    db.query("UPDATE positions SET inst_kind = 'FUT', inst_exchange = 'NFO' WHERE id = ?").run(id);
    expect(() => positionsRepo.getById(db, id)).toThrow(/FUT snapshot/);
  });

  it("follow-ups carry the stored tradingsymbol + tick, so a byKey miss still places the stop", async () => {
    let sent: Record<string, unknown> | null = null;
    const server = Bun.serve({
      port: 0,
      async fetch(req) {
        const b = (await req.json().catch(() => ({}))) as Record<string, unknown>;
        if (new URL(req.url).pathname.endsWith("placeOrder")) sent = b;
        return Response.json({ status: true, message: "", errorcode: "", data: { orderid: "Z1" } });
      },
    });
    try {
      const a = new AngelBroker({
        rest: new SmartApiRest({ baseUrl: `http://127.0.0.1:${server.port}`, apiKey: "k", getJwt: () => "j" }),
        resolver: { resolve: () => { throw new Error("gone"); }, byKey: () => { throw new Error("not in master"); } },
        ltpSource: { getLtp: () => 1 },
        db: openDb(":memory:"),
      });
      await a.placeOrder({
        purpose: "stop", positionSide: "LONG", symbol: "RELIANCE", qty: 1, product: "MIS", side: "SELL", kind: "STOPLOSS_MARKET",
        triggerPrice: 2475.03, instrument: { exchange: "NSE", token: "2885", tradingsymbol: "RELIANCE-EQ", tickSize: 0.05 },
      });
      expect(sent).toMatchObject({ symboltoken: "2885", tradingsymbol: "RELIANCE-EQ", triggerprice: "2475.05" });
    } finally {
      server.stop(true);
    }
  });

  it("a throwing tracer cannot change a supervisor repair", async () => {
    const tracer = new TraceRecorder({ db, flushIntervalMs: 0 });
    const t = tracer.newTrace();
    const { entryOrderId, positionId } = await runWithTrace(t, () => mgr.placeEntry(INTENT));
    broker.fillSilently(entryOrderId, 2500);
    holdLong();
    tracer.resume = () => {
      throw new Error("tracer broken");
    };
    await new PositionSupervisor({ db, broker, orderManager: mgr, now: () => new Date(NOW.getTime() + 60_000), tracer, alert: () => {} }).runOnce();
    expect(pos(positionId).status).toBe("open");
    expect(working("stop")).toHaveLength(1);
  });

  it("a throwing tracer cannot consume an alert in the webhook (the entry is still placed)", async () => {
    symbolsRepo.upsert(db, { symbol: "RELIANCE", enabled: true, product: "MIS", qty: 10, slPct: 1, targetPct: 2, bandLowerPct: 0, bandUpperPct: 50, paperMode: false });
    settingsRepo.update(db, { killSwitch: true, totalCapital: 1_000_000, webhookSecret: "sek", globalPaperMode: false, tradingStart: "00:00", tradingEnd: "23:59" });
    dayStateRepo.update(db, "2026-11-30", { capitalConfirmed: true });
    db.query("INSERT OR REPLACE INTO angel_session (id, jwt_token, feed_token, generated_at) VALUES (1, 'j', 'f', ?)").run(NOW.toISOString());
    const tracer = new TraceRecorder({ db, flushIntervalMs: 0 });
    const real = tracer.newTrace.bind(tracer);
    const realResume = tracer.resume.bind(tracer);
    const broken = <T extends { mark: unknown; measure: unknown }>(t: T): T => {
      t.mark = (stage: string) => {
        // R2: the intake commit and the worker's session gate (it resumes the alert's trace).
        if (stage === "inbox.committed" || stage === "session.gate" || stage === "inbox.picked") throw new Error("trace sink broken");
      };
      t.measure = () => {
        throw new Error("trace sink broken");
      };
      return t;
    };
    tracer.newTrace = () => broken(real());
    tracer.resume = (id: string) => broken(realResume(id));
    const app = createApp({ broker, db, now: () => NOW, tracer, auth: { password: "p", sessionSecret: "s".repeat(32) } });
    const res = await settledFetch(app, db)(new Request("http://localhost/webhook", { method: "POST", body: JSON.stringify({ secret: "sek", symbol: "RELIANCE", price: 2500, barTime: "b1", action: "BUY" }) }));
    expect(res.status).toBe(200);
    expect(of("entry")).toHaveLength(1);
  });
});
