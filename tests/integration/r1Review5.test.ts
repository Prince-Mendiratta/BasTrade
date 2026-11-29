// R1 re-verification addendum (reviewer 1 at d4fd322) — from /tmp/r1rev2/tests/scratch/r1review3.test.ts.
// Written BEFORE the fix.
//
//   C   role X (an excess flatten) must never re-sell quantity an earlier X already sells / sold:
//       extra = filled − pos.qty − ΣX(working / unknown / filled); the legs grow to filled − ΣX;
//       X has its OWN capacity guard (X ≤ cumulative entry fill − pos.qty − ΣX), no skipGuard.
//       I7 (checkMockExitQty) covers X.
//   H   the no-echo naked hold: watchListMatch must not treat a null broker id as "owned"; a
//       shape match must be unique both ways; an unresolved naked hold RE-PAGES every
//       NAKED_MAX_MS (also outside the trading window, where it only pages).
//   B   boot gate: POST /api/session success runs ensureLiveEntriesReady eagerly; a stale / missing
//       session refusing live alerts raises a P1 (once a day).
//   D   NSE_HOLIDAYS: a configured holiday is outside the trading window (the supervisor is
//       read-only on it).

import { describe, it, expect, beforeEach, afterEach, beforeAll, afterAll } from "bun:test";
import type { Database } from "bun:sqlite";
import { openDb } from "../../src/store/db.ts";
import { MockBroker } from "../../src/broker/mock.ts";
import { OrderManager } from "../../src/execution/orderManager.ts";
import { PositionSupervisor, makeTradingWindow } from "../../src/execution/supervisor.ts";
import { createApp } from "../../src/server/webhook.ts";
import { handleSession } from "../../src/server/session.ts";
import { SmartApiRest } from "../../src/broker/smartApiRest.ts";
import { parseHolidays } from "../../src/config.ts";
import { auditRepo, dayStateRepo, ordersRepo, positionsRepo, settingsRepo, symbolsRepo } from "../../src/store/repositories.ts";
import type { OrderIntent } from "../../src/engine/types.ts";
import { checkMockExitQty } from "../helpers/invariants.ts";
import { settledFetch } from "../helpers/settle.ts";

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

const sup = (echo: boolean, window: (d: Date) => boolean = () => true) =>
  new PositionSupervisor({ db, broker, orderManager: mgr, now: () => new Date(clock), alert: (a) => void alerts.push(a.code), ordertagEchoVerified: echo, inTradingWindow: window });
const passes = async (n: number, echo: boolean, window?: (d: Date) => boolean) => {
  for (let i = 0; i < n; i++) {
    clock += 15_000;
    await sup(echo, window).runOnce();
  }
};
const orders = (p: string) => broker.getOrders().filter((o) => o.purpose === p);
const wk = (p: string) => orders(p).filter((o) => o.status === "OPEN").map((o) => o.qty);
const sold = () => orders("flatten").reduce((n, o) => n + o.qty, 0);
const stripTags = () => {
  const lo = broker.listOrders.bind(broker);
  const lt = broker.listTrades.bind(broker);
  broker.listOrders = async (...a) => (await lo(...a)).map(({ ordertag: _t, ...o }) => o);
  broker.listTrades = async (...a) => (await lt(...a)).map(({ ordertag: _t, ...t }) => t);
};

/** Place the entry and return a helper that reports a (partial) cumulative fill of it. */
async function entry() {
  const { entryOrderId, positionId } = await mgr.placeEntry(INTENT);
  const tag = broker.getOrders().find((o) => o.id === entryOrderId)!.ordertag!;
  const fill = async (n: number, status: "OPEN" | "FILLED" = "OPEN") => {
    broker.fillSilently(entryOrderId, 2500, n); // keep the mock's executed qty in step
    await broker.emitOrderUpdate({ orderId: entryOrderId, status, filledQty: n, avgPrice: 2500, ordertag: tag });
  };
  return { entryOrderId, positionId, fill };
}

describe("C — role X never re-sells the same extra", () => {
  it("5 filled, then three OPEN updates at 7 each with a failed stop modify → X sells 2 once (no reverse)", async () => {
    const { positionId, fill } = await entry();
    await fill(5);
    for (let i = 0; i < 3; i++) {
      broker.failNextModify();
      await fill(7);
    }
    expect(sold()).toBe(2); // HEAD: 6 → short 4 once the stop fills
    expect(positionsRepo.getById(db, positionId)!.qty).toBe(5);
    expect(wk("stop")).toEqual([5]);
    expect(mgr.excessCapacity(positionsRepo.getById(db, positionId)!, 7)).toBe(0);
  });

  it("5 → 7 (modify fails, X sells 2) → 10 (modify ok): the legs grow to 8 = what the broker holds", async () => {
    const { positionId, fill } = await entry();
    await fill(5);
    broker.failNextModify();
    await fill(7);
    await fill(10, "FILLED");
    expect(sold()).toBe(2);
    expect(positionsRepo.getById(db, positionId)!.qty).toBe(8); // HEAD: 10 while the broker holds 8
    expect(wk("stop")).toEqual([8]);
    expect(wk("target")).toEqual([8]);
  });

  it("an X that FAILED (definite rejection) sold nothing → the next update may flatten that extra", async () => {
    const { positionId, fill } = await entry();
    await fill(5);
    broker.failNextModify();
    broker.failNextFlatten(new Error("rejected"));
    await fill(7);
    expect(sold()).toBe(0);
    broker.failNextModify();
    await fill(7);
    expect(sold()).toBe(2);
    expect(positionsRepo.getById(db, positionId)!.qty).toBe(5);
  });

  it("after a growth X, a late fill on the CLOSED row flattens only the remainder", async () => {
    const { positionId, fill } = await entry();
    await fill(5);
    broker.failNextModify();
    await fill(7); // X 2, pos 5
    const stop = orders("stop").find((o) => o.status === "OPEN")!;
    await broker.markFilled(stop.id, 2475); // the stop closes the 5
    expect(positionsRepo.getById(db, positionId)!.status).toBe("closed");
    await fill(9); // 2 more
    await fill(9); // a duplicate delivery
    expect(sold()).toBe(4);
  });

  it("X has its own capacity guard: an X above entry fill − pos.qty − ΣX is refused (P1), never sent", async () => {
    const { positionId, entryOrderId, fill } = await entry();
    await fill(5);
    broker.fillSilently(entryOrderId, 2500, 7); // 2 more executed; the update is not delivered yet
    const pos = positionsRepo.getById(db, positionId)!;
    const spec = { symbol: "RELIANCE", side: "SELL", qty: 3, kind: "MARKET", product: "MIS", purpose: "flatten", positionSide: "LONG", mode: "live" };
    const send = (mgr as unknown as { sendFollowUp: (...a: unknown[]) => Promise<{ kind: string }> }).sendFollowUp.bind(mgr);
    expect((await send(pos.id, spec, "flatten.sent", {}, { role: "X", entryFilled: 7 })).kind).toBe("refused"); // 3 > 2
    expect((await send(pos.id, spec, "flatten.sent", {}, { role: "X" })).kind).toBe("refused"); // no entry fill given: fail closed
    expect(sold()).toBe(0);
    expect(auditRepo.getAll(db).some((a) => a.reason === "alert:P1:exit_capacity_refused")).toBe(true);
    expect((await send(pos.id, { ...spec, qty: 2 }, "flatten.sent", {}, { role: "X", entryFilled: 7 })).kind).not.toBe("refused");
    expect(mgr.excessCapacity(positionsRepo.getById(db, positionId)!, 7)).toBe(0);
  });

  it("excessCapacity: working / unknown X count in full, done X by what filled, failed X not at all", () => {
    const id = positionsRepo.insertPending(db, { symbol: "RELIANCE", qty: 10, product: "MIS", entryOrderId: "e1", slPct: 1, targetPct: 2, mode: "live" });
    db.query("UPDATE positions SET status = 'open', qty = 4, entry_price = 2500 WHERE id = ?").run(id);
    const x = (attempt: number, qty: number) =>
      ordersRepo.insertIntent(db, {
        positionId: id, role: "X", attempt, ordertag: `B261130X${id.toString(36).padStart(6, "0")}${attempt}`, mode: "live", symbol: "RELIANCE", instrument: null,
        side: "SELL", positionSide: "LONG", qty, kind: "MARKET", product: "MIS", triggerPrice: null, limitPrice: null, traceId: null, at: new Date(clock),
      });
    const at = new Date(clock);
    x(0, 1); // intent → 1
    const u = x(1, 1);
    ordersRepo.markUnknown(db, u, "t", at); // unknown → 1
    const d = x(2, 3);
    ordersRepo.markPlaced(db, d, "o-d", at);
    ordersRepo.recordLegFill(db, d, 2, 2500, at);
    ordersRepo.markDone(db, d, at, "cancelled"); // done, 2 of 3 filled → 2
    const f = x(3, 5);
    ordersRepo.markFailed(db, f, "rejected", at); // failed → 0
    const pos = positionsRepo.getById(db, id)!;
    expect(mgr.excessCapacity(pos, 10)).toBe(10 - 4 - (1 + 1 + 2));
  });

  it("checkMockExitQty flags an X that oversells the excess (I7 covers X)", async () => {
    const { positionId, entryOrderId, fill } = await entry();
    await fill(5);
    void entryOrderId;
    broker.addExternalOrder({ id: "x-bad", symbol: "RELIANCE", side: "SELL", qty: 3, kind: "MARKET", ordertag: `B261130X${positionId.toString(36).padStart(6, "0")}0` });
    expect(checkMockExitQty(db, broker).some((v) => v.includes("excess"))).toBe(true);
    broker.setOrderStatus("x-bad", "CANCELLED");
  });
});

describe("H — the no-echo naked hold", () => {
  it("reviewer repro: no echo, the stop POST timed out before Angel → protected or closed after 6 passes", async () => {
    setup(false);
    stripTags();
    const { entryOrderId, positionId } = await mgr.placeEntry(INTENT);
    broker.timeoutNextPlace("stop", { accepted: false });
    await broker.markFilled(entryOrderId, 2500);
    broker.setNetPositions([{ symbol: "RELIANCE", qty: 10, product: "MIS" }]);
    for (let i = 0; i < 6; i++) {
      clock += 60_000;
      await sup(false).runOnce();
    }
    const p = positionsRepo.getById(db, positionId)!;
    if (p.status !== "closed") {
      expect(p.status).toBe("open");
      expect(wk("stop")).toHaveLength(1);
    }
  });

  it("watchListMatch: an unknown stop with a NULL broker id is not 'owned' by a row whose other leg is null", async () => {
    setup(false);
    broker.failNextTarget();
    const { entryOrderId, positionId } = await mgr.placeEntry(INTENT);
    broker.setNetPositions([{ symbol: "RELIANCE", qty: 10, product: "MIS" }]);
    await broker.markFilled(entryOrderId, 2500);
    const pos = positionsRepo.getById(db, positionId)!;
    expect(pos.status).toBe("open");
    expect(pos.targetOrderId).toBeNull();
    // A superseded stop attempt whose POST timed out — it DID reach the broker (untagged in the book).
    const s = ordersRepo.latestForRole(db, positionId, "S")!;
    const iid = ordersRepo.insertIntent(db, {
      positionId, role: "S", attempt: 9, ordertag: s.ordertag.slice(0, -1) + "9", mode: "live", symbol: "RELIANCE", instrument: null,
      side: "SELL", positionSide: "LONG", qty: 10, kind: s.kind, product: "MIS", triggerPrice: s.triggerPrice, limitPrice: null, traceId: null, at: new Date(clock - 60_000),
    });
    ordersRepo.markUnknown(db, iid, "timeout", new Date(clock - 60_000));
    broker.addExternalOrder({ id: "dup-stop", symbol: "RELIANCE", side: "SELL", qty: 10, kind: s.kind as "STOPLOSS_MARKET", triggerPrice: s.triggerPrice! });
    stripTags();
    broker.failNextTarget(); // keep the target down: the row keeps a null leg pointer
    await passes(2, false);
    expect(broker.getOrders().find((o) => o.id === "dup-stop")!.status).toBe("CANCELLED"); // HEAD: never matched
    expect(alerts).toContain("stray_shape_cancelled");
  });

  it("a shape match must be unique both ways: two identical untagged stops → neither is cancelled by shape", async () => {
    setup(false);
    const id = positionsRepo.insertPending(db, { symbol: "RELIANCE", qty: 10, product: "MIS", entryOrderId: "e1", slPct: 1, targetPct: 2, mode: "live" });
    db.query("UPDATE positions SET status = 'closed', exit_reason = 'manual', closed_at = ? WHERE id = ?").run(new Date(clock).toISOString(), id);
    const iid = ordersRepo.insertIntent(db, {
      positionId: id, role: "S", attempt: 0, ordertag: `B261130S${id.toString(36).padStart(6, "0")}0`, mode: "live", symbol: "RELIANCE", instrument: null,
      side: "SELL", positionSide: "LONG", qty: 10, kind: "STOPLOSS_MARKET", product: "MIS", triggerPrice: 2475, limitPrice: null, traceId: null, at: new Date(clock - 60_000),
    });
    ordersRepo.markUnknown(db, iid, "timeout", new Date(clock - 60_000));
    broker.addExternalOrder({ id: "a", symbol: "RELIANCE", side: "SELL", qty: 10, kind: "STOPLOSS_MARKET", triggerPrice: 2475 });
    broker.addExternalOrder({ id: "b", symbol: "RELIANCE", side: "SELL", qty: 10, kind: "STOPLOSS_MARKET", triggerPrice: 2475 });
    broker.setNetPositions([]);
    await passes(1, false);
    expect(broker.getOrders().filter((o) => o.status === "CANCELLED")).toHaveLength(0);
    broker.setOrderStatus("a", "CANCELLED");
    broker.setOrderStatus("b", "CANCELLED");
  });

  it("an unresolved naked hold re-pages every NAKED_MAX_MS — outside the trading window it only pages", async () => {
    setup(false);
    const { entryOrderId, positionId } = await mgr.placeEntry(INTENT);
    broker.setNetPositions([{ symbol: "RELIANCE", qty: 10, product: "MIS" }]);
    stripTags();
    broker.listTrades = async () => {
      throw new Error("tradebook down");
    };
    const { BrokerError } = await import("../../src/broker/smartApiRest.ts");
    const realPlace = broker.placeOrder.bind(broker);
    broker.placeOrder = async (spec) => {
      if (spec.purpose === "stop") throw new BrokerError("TIMEOUT", "slow");
      return realPlace(spec);
    };
    await broker.markFilled(entryOrderId, 2500);
    expect(positionsRepo.getById(db, positionId)!.status).toBe("pending");
    await passes(40, false, () => false); // 10 minutes, market "closed"
    expect(orders("flatten")).toHaveLength(0); // read-only
    expect(alerts.filter((a) => a === "naked_hold_escalation").length).toBeGreaterThanOrEqual(3);
    expect(positionsRepo.getById(db, positionId)!.status).toBe("pending");
    // Back inside the window: the deadline flattens.
    await passes(2, false);
    expect(positionsRepo.getById(db, positionId)!.status).toBe("closed");
  });
});

describe("B — boot gate", () => {
  let server: ReturnType<typeof Bun.serve>;
  beforeAll(() => {
    server = Bun.serve({
      port: 0,
      fetch: () => Response.json({ status: true, message: "SUCCESS", errorcode: "", data: { jwtToken: "j", refreshToken: "r", feedToken: "f" } }),
    });
  });
  afterAll(() => server.stop(true));

  it("POST /api/session success runs the live-entry readiness check eagerly (not on the first alert)", async () => {
    const rest = new SmartApiRest({ baseUrl: `http://127.0.0.1:${server.port}`, apiKey: "k", getJwt: () => "" });
    let calls = 0;
    const res = await handleSession({ db, rest, totpProvider: () => "123456", credentials: { clientCode: "C", mpin: "1" }, onSessionReady: async () => void (calls += 1) });
    expect(res.status).toBe(200);
    expect(calls).toBe(1);
  });

  it("a readiness hook that throws never fails the login", async () => {
    const rest = new SmartApiRest({ baseUrl: `http://127.0.0.1:${server.port}`, apiKey: "k", getJwt: () => "" });
    const res = await handleSession({ db, rest, totpProvider: () => "123456", credentials: { clientCode: "C", mpin: "1" }, onSessionReady: async () => { throw new Error("book down"); } });
    expect(res.status).toBe(200);
    expect(auditRepo.getAll(db).some((a) => (a.reason ?? "").startsWith("live_entries_not_ready"))).toBe(true);
  });

  it("bootstrap readiness: no session / yesterday's session are refused with a reason (never throws)", async () => {
    const { wireApp } = await import("../../src/bootstrap.ts");
    const { buildResolver } = await import("../../src/broker/instruments.ts");
    const wired = wireApp({
      dbPath: ":memory:",
      auth: { password: "p", sessionSecret: "s".repeat(32) },
      angel: { apiKey: "k", clientCode: "C", mpin: "1", totpSecret: "JBSWY3DPEHPK3PXP", restBaseUrl: `http://127.0.0.1:${server.port}`, wsUrl: "ws://127.0.0.1:1" },
      resolver: buildResolver([{ token: "2885", symbol: "RELIANCE-EQ", name: "RELIANCE", exch_seg: "NSE", tick_size: "5.000000" }]),
      now: () => new Date(clock),
    });
    expect(await wired.ensureLiveEntriesReady()).toEqual({ ready: false, reason: "no_session" });
    wired.db.query("INSERT OR REPLACE INTO angel_session (id, jwt_token, feed_token, generated_at) VALUES (1, 'j', 'f', ?)").run(new Date(clock - 86_400_000).toISOString());
    expect(await wired.ensureLiveEntriesReady()).toEqual({ ready: false, reason: "session_stale" });
    wired.db.close();
  });

  it("live alerts refused for a stale session raise a P1 (once a day) and say why", async () => {
    settingsRepo.update(db, { killSwitch: true, totalCapital: 1_000_000, paperTotalCapital: 1_000_000, webhookSecret: "sek", globalPaperMode: false, tradingStart: "00:00", tradingEnd: "23:59" });
    symbolsRepo.upsert(db, { symbol: "RELIANCE", enabled: true, product: "MIS", qty: 10, slPct: 1, targetPct: 2, bandLowerPct: 0, bandUpperPct: 50, paperMode: false });
    dayStateRepo.update(db, "2026-11-30", { capitalConfirmed: true });
    // Yesterday's session row: the webhook's row-exists gate passes, the readiness gate refuses.
    db.query("INSERT OR REPLACE INTO angel_session (id, jwt_token, feed_token, generated_at) VALUES (1, 'j', 'f', ?)").run(new Date(clock - 86_400_000).toISOString());
    const app = createApp({
      broker, db, now: () => new Date(clock), auth: { password: "p", sessionSecret: "s".repeat(32) }, ordertagEcho: { required: true, verified: true },
      ensureLiveEntriesReady: async () => ({ ready: false, reason: "session_stale" }),
    });
    const post = () => settledFetch(app, db)(new Request("http://localhost/webhook", { method: "POST", body: JSON.stringify({ secret: "sek", symbol: "RELIANCE", price: 2500, barTime: `b${Math.random()}`, action: "BUY" }) }));
    // Wave 2 R2 — no longer a 503 (TradingView would resend into the same refusal, then lose it):
    // the alert is ACCEPTED into the inbox and HELD until live entries are ready (or it goes stale).
    const r1 = await post();
    expect(r1.status).toBe(200);
    expect((await r1.json()) as Record<string, unknown>).toMatchObject({ accepted: true, inbox: "received", held: "session_stale" });
    await post();
    expect(auditRepo.getAll(db).filter((a) => a.reason === "alert:P1:live_refused_session_stale")).toHaveLength(1);
    expect(broker.getOrders()).toHaveLength(0);
  });
});

describe("D — NSE_HOLIDAYS", () => {
  it("parseHolidays keeps valid ISO dates only", () => {
    expect(parseHolidays(" 2026-12-25, 2027-01-26 ,bad,,2026-13-01")).toEqual(["2026-12-25", "2027-01-26"]);
    expect(parseHolidays(undefined)).toEqual([]);
  });

  it("makeTradingWindow: a holiday (IST date) is outside the window; a normal weekday is inside", () => {
    const w = makeTradingWindow(["2026-11-30"]);
    expect(w(new Date("2026-11-30T05:30:00.000Z"))).toBe(false);
    expect(w(new Date("2026-12-01T05:30:00.000Z"))).toBe(true);
    expect(w(new Date("2026-12-05T05:30:00.000Z"))).toBe(false); // Saturday
  });

  it("the supervisor is read-only on a holiday: an RMS-cancelled stop is not re-armed", async () => {
    const { entryOrderId, positionId } = await mgr.placeEntry(INTENT);
    broker.setNetPositions([{ symbol: "RELIANCE", qty: 10, product: "MIS" }]);
    await broker.markFilled(entryOrderId, 2500);
    const stop = orders("stop").find((o) => o.status === "OPEN")!;
    broker.setOrderStatus(stop.id, "CANCELLED");
    const placed = broker.getOrders().length;
    await passes(4, true, makeTradingWindow(["2026-11-30"]));
    expect(broker.getOrders().length).toBe(placed);
    await passes(2, true);
    expect(wk("stop")).toHaveLength(1);
    void positionId;
  });
});
