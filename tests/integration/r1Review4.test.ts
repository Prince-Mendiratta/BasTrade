// R1 re-verification (reviewer 2 at d4fd322) — N1 / N2 / N3, from /tmp/r1rev4/tests/scratch/attack.test.ts
// (T1, T2, T2b, T2c, T3: the clock advances, many passes). Written BEFORE the fix.
//
//   N1(a) LIVE entries are refused while ORDERTAG_ECHO_VERIFIED is off (LIVE_REQUIRES_ORDERTAG_ECHO,
//         default on in production): skip `live_blocked_echo_unverified`, P1 once a day; paper unaffected
//   N1(b) with echo unproven an unknown stop is proven ABSENT by shape (broker holds, no matching
//         working/complete order, no matching execution) and re-placed; and a filled position with
//         NO working stop for > NAKED_MAX_MS (2 min) while held is FLATTENED (P1 naked_deadline_flatten)
//   N2    flat + our legs working + no corroboration: the trade book's NET corroborates; else after
//         ~5 min the legs are cancelled anyway (P1) and the next pass closes (self-correcting)
//   N3    the mixed-account hold applies only when untracked trades NET to non-zero
//   nits  stop_unresolved_hold once per intent per day; intent_stale uses created_at

import { describe, it, expect, beforeEach, afterEach } from "bun:test";
import type { Database } from "bun:sqlite";
import { openDb } from "../../src/store/db.ts";
import { MockBroker } from "../../src/broker/mock.ts";
import { OrderManager } from "../../src/execution/orderManager.ts";
import { PositionSupervisor } from "../../src/execution/supervisor.ts";
import { createApp } from "../../src/server/webhook.ts";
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
beforeEach(() => setup(false));
afterEach(() => expect(checkMockExitQty(db, broker)).toEqual([]));

const sup = (echo: boolean) =>
  new PositionSupervisor({ db, broker, orderManager: mgr, now: () => new Date(clock), alert: (a) => void alerts.push(a.code), ordertagEchoVerified: echo, inTradingWindow: () => true });
const passes = async (n: number, echo: boolean) => {
  for (let i = 0; i < n; i++) {
    clock += 15_000;
    await sup(echo).runOnce();
  }
};
const wk = (p: string) => broker.getOrders().filter((o) => o.purpose === p && o.status === "OPEN").map((o) => o.qty);
const stripTags = () => {
  const lo = broker.listOrders.bind(broker);
  const lt = broker.listTrades.bind(broker);
  broker.listOrders = async (...a) => (await lo(...a)).map(({ ordertag: _t, ...o }) => o);
  broker.listTrades = async (...a) => (await lt(...a)).map(({ ordertag: _t, ...t }) => t);
};
/** Protected (one working stop within the held qty) or closed. */
function protectedOrClosed(id: number): void {
  const p = positionsRepo.getById(db, id)!;
  if (p.status === "closed") return;
  expect(p.status).toBe("open");
  expect(wk("stop")).toHaveLength(1);
}

describe("N1(b) — never stranded without a stop", () => {
  for (const [name, echo, strip] of [
    ["echo flag off, book echoes", false, false],
    ["echo flag off, book does NOT echo", false, true],
    ["echo verified", true, false],
  ] as const) {
    it(`T1 — the stop POST timed out before reaching the broker (${name}) → re-placed (or flattened by the deadline)`, async () => {
      setup(echo);
      if (strip) stripTags();
      const { entryOrderId, positionId } = await mgr.placeEntry(INTENT);
      broker.setNetPositions([{ symbol: "RELIANCE", qty: 10, product: "MIS" }]);
      broker.timeoutNextPlace("stop", { accepted: false });
      await broker.markFilled(entryOrderId, 2500);
      await passes(40, echo);
      protectedOrClosed(positionId);
    });
  }

  it("absence by shape: an unknown stop with a MATCHING working order in the book is NOT re-placed", async () => {
    stripTags();
    const { entryOrderId, positionId } = await mgr.placeEntry(INTENT);
    broker.setNetPositions([{ symbol: "RELIANCE", qty: 10, product: "MIS" }]);
    broker.timeoutNextPlace("stop", { accepted: true }); // it IS live, just untagged in the book
    await broker.markFilled(entryOrderId, 2500);
    await passes(4, false);
    expect(wk("stop")).toEqual([10]); // the live one only
    void positionId;
  });

  it("the naked deadline: no working stop for > 2 min while held → flattened (P1 naked_deadline_flatten)", async () => {
    const { entryOrderId, positionId } = await mgr.placeEntry(INTENT);
    broker.setNetPositions([{ symbol: "RELIANCE", qty: 10, product: "MIS" }]);
    stripTags(); // no echo …
    broker.listTrades = async () => {
      throw new Error("tradebook down"); // … and no trade book: absence can never be fully proven
    };
    const { BrokerError } = await import("../../src/broker/smartApiRest.ts");
    const realPlace = broker.placeOrder.bind(broker);
    broker.placeOrder = async (spec) => {
      if (spec.purpose === "stop") throw new BrokerError("TIMEOUT", "slow"); // never reaches the broker
      return realPlace(spec);
    };
    await broker.markFilled(entryOrderId, 2500);
    expect(positionsRepo.getById(db, positionId)!.status).toBe("pending"); // held: unprovable
    await passes(12, false); // 3 minutes
    expect(broker.getOrders().filter((o) => o.purpose === "flatten").length).toBeGreaterThanOrEqual(1);
    expect(auditRepo.getAll(db).some((a) => a.reason === "alert:P1:naked_deadline_flatten")).toBe(true);
    expect(positionsRepo.getById(db, positionId)!.status).toBe("closed");
  });
});

describe("N2 — flat at the broker with our legs working", () => {
  it("T2 — no corroboration (an ambiguous trade book): the legs are cancelled after ~5 min (P1), then the row closes", async () => {
    // R1 final (G1): with the trade book showing only our BUY the flat book is CONTRADICTED and the
    // legs stay (r1Review6 A2). Ambiguous here: the trader sold 4 — the trade net (6) neither
    // accounts for our 10 nor agrees with the flat book.
    setup(true);
    const { entryOrderId, positionId } = await mgr.placeEntry(INTENT);
    await broker.markFilled(entryOrderId, 2500);
    broker.addExternalTrade({ orderId: "MAN-S4", symbol: "RELIANCE", side: "SELL", qty: 4, price: 2505, product: "MIS" });
    broker.setNetPositions([]);
    await passes(40, true);
    expect(positionsRepo.getById(db, positionId)!.status).toBe("closed");
    expect(wk("stop")).toHaveLength(0);
    expect(wk("target")).toHaveLength(0);
    expect(alerts).toContain("flat_uncorroborated_cancel");
  });

  it("T2b — the trade book unreadable: the same ~5-min rule", async () => {
    setup(true);
    const { entryOrderId, positionId } = await mgr.placeEntry(INTENT);
    await broker.markFilled(entryOrderId, 2500);
    broker.addExternalTrade({ orderId: "X1", symbol: "RELIANCE", side: "SELL", qty: 10, price: 2490, product: "MIS" });
    broker.setNetPositions([]);
    broker.listTrades = async () => {
      throw new Error("tradebook down");
    };
    await passes(40, true);
    expect(positionsRepo.getById(db, positionId)!.status).toBe("closed");
    expect(wk("stop")).toHaveLength(0);
  });

  it("T2c — a manual square-off in two lots (6 + 5, oversold by 1): the trade-book NET corroborates → closed", async () => {
    setup(true);
    const { entryOrderId, positionId } = await mgr.placeEntry(INTENT);
    await broker.markFilled(entryOrderId, 2500);
    broker.addExternalTrade({ orderId: "X1", symbol: "RELIANCE", side: "SELL", qty: 6, price: 2490, product: "MIS" });
    broker.addExternalTrade({ orderId: "X2", symbol: "RELIANCE", side: "SELL", qty: 5, price: 2490, product: "MIS" });
    broker.setNetPositions([{ symbol: "RELIANCE", qty: 1, product: "MIS", side: "SHORT" }]);
    await passes(3, true);
    expect(positionsRepo.getById(db, positionId)!.status).toBe("closed");
    expect(wk("stop")).toHaveLength(0);
  });
});

describe("N3 — mixed account", () => {
  it("T3 — the trader round-trips the symbol (net 0), then RMS cancels our stop → re-armed", async () => {
    setup(true);
    const { entryOrderId, positionId } = await mgr.placeEntry(INTENT);
    await broker.markFilled(entryOrderId, 2500);
    broker.addExternalTrade({ orderId: "M1", symbol: "RELIANCE", side: "BUY", qty: 1, price: 2500, product: "MIS" });
    broker.addExternalTrade({ orderId: "M2", symbol: "RELIANCE", side: "SELL", qty: 1, price: 2501, product: "MIS" });
    broker.setNetPositions([{ symbol: "RELIANCE", qty: 10, product: "MIS" }]);
    broker.setOrderStatus(positionsRepo.getById(db, positionId)!.slOrderId!, "CANCELLED");
    await passes(4, true);
    expect(wk("stop")).toEqual([10]);
  });

  it("a non-zero manual net still holds (P1 mixed_account_hold)", async () => {
    setup(true);
    const { entryOrderId, positionId } = await mgr.placeEntry(INTENT);
    await broker.markFilled(entryOrderId, 2500);
    broker.addExternalTrade({ orderId: "M1", symbol: "RELIANCE", side: "BUY", qty: 5, price: 2500, product: "MIS" });
    broker.setNetPositions([{ symbol: "RELIANCE", qty: 15, product: "MIS" }]);
    broker.setOrderStatus(positionsRepo.getById(db, positionId)!.slOrderId!, "CANCELLED");
    await passes(4, true);
    expect(wk("stop")).toHaveLength(0);
    expect(alerts).toContain("mixed_account_hold");
  });
});

describe("N1(a) — LIVE entries need a verified ordertag echo", () => {
  async function webhook(requireEcho: boolean, verified: boolean, paper = false) {
    setup(false);
    settingsRepo.update(db, { killSwitch: true, totalCapital: 1_000_000, paperTotalCapital: 1_000_000, webhookSecret: "sek", globalPaperMode: paper, tradingStart: "00:00", tradingEnd: "23:59" });
    symbolsRepo.upsert(db, { symbol: "RELIANCE", enabled: true, product: "MIS", qty: 10, slPct: 1, targetPct: 2, bandLowerPct: 0, bandUpperPct: 50, paperMode: paper });
    dayStateRepo.update(db, "2026-11-30", { capitalConfirmed: true });
    db.query("INSERT OR REPLACE INTO angel_session (id, jwt_token, feed_token, generated_at) VALUES (1, 'j', 'f', ?)").run(new Date(clock).toISOString());
    const app = createApp({ broker, db, now: () => new Date(clock), auth: { password: "p", sessionSecret: "s".repeat(32) }, ordertagEcho: { required: requireEcho, verified: verified } });
    const res = await settledFetch(app, db)(new Request("http://localhost/webhook", { method: "POST", body: JSON.stringify({ secret: "sek", symbol: "RELIANCE", price: 2500, barTime: `b${Math.random()}`, action: "BUY" }) }));
    return (await res.json()) as { decision: string; reason?: string };
  }
  it("refused while echo is unverified (skip reason + P1 once a day)", async () => {
    const r = await webhook(true, false);
    expect(r).toMatchObject({ decision: "SKIP", reason: "live_blocked_echo_unverified" });
    expect(broker.getOrders()).toHaveLength(0);
    expect(auditRepo.getAll(db).filter((a) => a.reason === "alert:P1:live_blocked_echo_unverified")).toHaveLength(1);
  });
  it("placed once echo is verified, or when the gate is off", async () => {
    expect((await webhook(true, true)).decision).toBe("PLACE");
    expect((await webhook(false, false)).decision).toBe("PLACE");
  });
  it("the paper lane is never blocked", async () => {
    expect((await webhook(true, false, true)).decision).toBe("PLACE");
  });
});

describe("nits", () => {
  it("intent_stale_in_flight uses created_at (a refreshed updated_at cannot hide it)", async () => {
    setup(true);
    const id = positionsRepo.insertPending(db, { symbol: "RELIANCE", qty: 10, product: "MIS", entryOrderId: "e", slPct: 1, targetPct: 2, mode: "live" });
    const iid = ordersRepo.insertIntent(db, {
      positionId: id, role: "S", attempt: 0, ordertag: "B261130S0000010", mode: "live", symbol: "RELIANCE", instrument: null, side: "SELL",
      positionSide: "LONG", qty: 10, kind: "STOPLOSS_MARKET", product: "MIS", triggerPrice: 2475, limitPrice: null, traceId: null, at: new Date(clock - 120_000),
    });
    ordersRepo.markUnknown(db, iid, "timeout", new Date(clock));
    ordersRepo.noteUnresolved(db, iid, "still unknown", new Date(clock)); // refreshes updated_at
    await passes(1, true);
    expect(alerts).toContain("intent_stale_in_flight");
  });

  it("stop_unresolved_hold is P1-audited once per intent per day", async () => {
    const { entryOrderId } = await mgr.placeEntry(INTENT);
    broker.timeoutNextPlace("stop", { accepted: true });
    broker.failNextOrderBookReads(99);
    await broker.markFilled(entryOrderId, 2500);
    await mgr.processEntryFill(1, 2500, 10);
    await mgr.processEntryFill(1, 2500, 10);
    broker.failNextOrderBookReads(0);
    expect(auditRepo.getAll(db).filter((a) => a.reason === "alert:P1:stop_unresolved_hold")).toHaveLength(1);
  });
});
