// R1 final re-verification (reviewer 2 at 7116c3a) — G1 + nits, from /tmp/r1rev5/tests/scratch/
// (attack5.test.ts A2 / A3, attack6.test.ts A2b). Written BEFORE the fix.
//
//   G1  flat position book CONTRADICTED by a readable trade book (today's net in the symbol still
//       accounts for the row's held qty): never cancel the legs nor close the row; P1
//       position_book_contradicted, re-paged every NAKED_MAX_MS. The blind ~5-min cancel stays only
//       for an unreadable / ambiguous trade book.
//   G1b safety net: a row the supervisor closed 'manual' within the last 30 min whose quantity the
//       broker shows held again (same symbol / side / product, qty matching, no untracked trade in
//       the symbol) is RE-OPENED and re-armed through the guard (P1 row_reopened_held).
//   nit deadlineFlatten never marks an unknown stop failed on ONE snapshot's 0 shape matches: the
//       full read schedule must agree, else it stays unknown (the guard keeps counting it).
//   nit orphanOrders (no echo): our own tracked untagged legs are never "manual_order".

import { describe, it, expect, beforeEach, afterEach } from "bun:test";
import type { Database } from "bun:sqlite";
import { openDb } from "../../src/store/db.ts";
import { MockBroker } from "../../src/broker/mock.ts";
import { OrderManager } from "../../src/execution/orderManager.ts";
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
const pass = async (echo = true) => {
  clock += 15_000;
  await sup(echo).runOnce();
};
const wk = (p: string) => broker.getOrders().filter((o) => o.purpose === p && o.status === "OPEN").map((o) => o.qty);
const exitReason = (id: number) => db.query<{ r: string | null }, [number]>("SELECT exit_reason AS r FROM positions WHERE id = ?").get(id)!.r;
const HELD = [{ symbol: "RELIANCE", qty: 10, product: "MIS" as const }];

async function openPosition(): Promise<number> {
  const { entryOrderId, positionId } = await mgr.placeEntry(INTENT);
  await broker.markFilled(entryOrderId, 2500);
  expect(positionsRepo.getById(db, positionId)!.status).toBe("open");
  return positionId;
}

describe("G1 — a flat position book contradicted by the trade book", () => {
  it("A2: flat (empty) for 6 min while really held, the trade book shows only our BUY → legs kept, row open, P1 re-paged", async () => {
    const id = await openPosition();
    broker.setNetPositions([]);
    for (let i = 0; i < 24; i++) {
      await pass();
      expect(wk("stop")).toEqual([10]); // never naked, not for one pass
    }
    expect(positionsRepo.getById(db, id)!.status).toBe("open");
    expect(alerts).not.toContain("flat_uncorroborated_cancel");
    expect(alerts.filter((a) => a === "position_book_contradicted").length).toBeGreaterThanOrEqual(2); // 6 min / 2 min
    broker.setNetPositions(HELD);
    for (let i = 0; i < 8; i++) await pass();
    expect(positionsRepo.getById(db, id)!.status).toBe("open");
    expect(wk("stop")).toEqual([10]);
    expect(broker.getOrders().filter((o) => o.purpose === "flatten")).toHaveLength(0);
  });

  it("A2b: the glitch ends right after the point the old ~5-min cancel would fire → never naked at any pass", async () => {
    const id = await openPosition();
    broker.setNetPositions([]);
    let recovered = false;
    for (let t = 15; t <= 900; t += 15) {
      await pass();
      if (!recovered && t >= 330) {
        broker.setNetPositions(HELD);
        recovered = true;
      }
      expect(wk("stop")).toEqual([10]);
    }
    expect(positionsRepo.getById(db, id)!.status).toBe("open");
  });

  it("a real manual square-off (the trade book nets to 0) still closes the row", async () => {
    const id = await openPosition();
    broker.addExternalTrade({ orderId: "MAN-S", symbol: "RELIANCE", side: "SELL", qty: 10, price: 2510, product: "MIS" });
    broker.setNetPositions([]);
    for (let i = 0; i < 4; i++) await pass();
    expect(positionsRepo.getById(db, id)!.status).toBe("closed");
    expect(alerts).not.toContain("position_book_contradicted");
  });

  it("an unreadable trade book keeps the blind ~5-min cancel (self-correcting via the re-open safety net)", async () => {
    const id = await openPosition();
    broker.listTrades = async () => {
      throw new Error("tradebook down");
    };
    broker.setNetPositions([]);
    for (let i = 0; i < 24; i++) await pass();
    expect(alerts).toContain("flat_uncorroborated_cancel");
    expect(positionsRepo.getById(db, id)!.status).toBe("closed");
  });
});

describe("G1b — re-open a just-closed row the broker still holds", () => {
  async function closedByGlitch(): Promise<number> {
    const id = await openPosition();
    broker.listTrades = async () => {
      throw new Error("tradebook down");
    };
    broker.setNetPositions([]);
    for (let i = 0; i < 24; i++) await pass();
    const p = positionsRepo.getById(db, id)!;
    expect(p.status).toBe("closed");
    expect(exitReason(id)).toBe("manual");
    return id;
  }

  it("the book recovers within 30 min showing our 10 → re-opened, re-armed (P1 row_reopened_held), day state restored", async () => {
    const before = dayStateRepo.get(db, "2026-11-30");
    void before;
    const id = await closedByGlitch();
    broker.setNetPositions(HELD);
    for (let i = 0; i < 4; i++) await pass();
    const p = positionsRepo.getById(db, id)!;
    expect(p.status).toBe("open");
    expect(exitReason(id)).toBeNull();
    expect(wk("stop")).toEqual([10]);
    expect(wk("target")).toEqual([10]);
    expect(auditRepo.getAll(db).some((a) => a.reason === "alert:P1:row_reopened_held")).toBe(true);
    const day = dayStateRepo.get(db, "2026-11-30")!;
    expect(day.deployedCapital).toBeCloseTo(10 * 2500, 6);
    expect(day.realizedPnl).toBeCloseTo(0, 6);
    expect(alerts).not.toContain("orphan_position");
  });

  it("not re-opened after 30 min (the orphan policy applies)", async () => {
    const id = await closedByGlitch();
    clock += 31 * 60_000;
    broker.setNetPositions(HELD);
    for (let i = 0; i < 2; i++) await pass();
    expect(positionsRepo.getById(db, id)!.status).toBe("closed");
    expect(alerts).toContain("orphan_position");
  });

  it("not re-opened when the quantity does not match", async () => {
    const id = await closedByGlitch();
    broker.setNetPositions([{ symbol: "RELIANCE", qty: 7, product: "MIS" }]);
    for (let i = 0; i < 2; i++) await pass();
    expect(positionsRepo.getById(db, id)!.status).toBe("closed");
  });

  it("not re-opened when the trade book shows the trader's own trades in the symbol (a manual re-buy)", async () => {
    const id = await openPosition();
    broker.addExternalTrade({ orderId: "MAN-S", symbol: "RELIANCE", side: "SELL", qty: 10, price: 2510, product: "MIS" });
    broker.setNetPositions([]);
    for (let i = 0; i < 4; i++) await pass();
    expect(positionsRepo.getById(db, id)!.status).toBe("closed");
    broker.addExternalTrade({ orderId: "MAN-B", symbol: "RELIANCE", side: "BUY", qty: 10, price: 2512, product: "MIS" });
    broker.setNetPositions(HELD);
    for (let i = 0; i < 2; i++) await pass();
    expect(positionsRepo.getById(db, id)!.status).toBe("closed");
  });
});

describe("nits", () => {
  /** A pending, held row whose stop is unknown (POST timed out before Angel; no trade book). */
  async function pendingUnknownStop(): Promise<number> {
    setup(false);
    const { entryOrderId, positionId } = await mgr.placeEntry(INTENT);
    broker.setNetPositions(HELD);
    broker.listTrades = async () => {
      throw new Error("tradebook down");
    };
    const lo = broker.listOrders.bind(broker);
    broker.listOrders = async (...a) => (await lo(...a)).map(({ ordertag: _t, ...o }) => o);
    broker.timeoutNextPlace("stop", { accepted: false });
    await broker.markFilled(entryOrderId, 2500);
    expect(positionsRepo.getById(db, positionId)!.status).toBe("pending");
    expect(ordersRepo.latestForRole(db, positionId, "S")!.state).toBe("unknown");
    return positionId;
  }

  it("deadlineFlatten: 0 shape matches in the pass snapshot but the stop shows on a later read → stays unknown, no flatten", async () => {
    const id = await pendingUnknownStop();
    const s = ordersRepo.latestForRole(db, id, "S")!;
    broker.addExternalOrder({ id: "late-stop", symbol: "RELIANCE", side: "SELL", qty: 10, kind: "STOPLOSS_MARKET", triggerPrice: s.triggerPrice! });
    await mgr.deadlineFlatten(id, 10, []); // a stale snapshot without it
    expect(ordersRepo.getById(db, s.id)!.state).toBe("unknown"); // HEAD: failed → a flatten next to a live stop
    expect(broker.getOrders().filter((o) => o.purpose === "flatten")).toHaveLength(0);
    broker.setOrderStatus("late-stop", "CANCELLED");
  });

  it("deadlineFlatten: absent on every read of the schedule → failed, then flattened", async () => {
    const id = await pendingUnknownStop();
    const s = ordersRepo.latestForRole(db, id, "S")!;
    await mgr.deadlineFlatten(id, 10, []);
    expect(ordersRepo.getById(db, s.id)!.state).toBe("failed");
    expect(positionsRepo.getById(db, id)!.status).toBe("closed");
  });

  it("orphanOrders without echo: our own tracked (untagged-in-the-book) legs are not 'manual_order'", async () => {
    setup(false);
    const lo = broker.listOrders.bind(broker);
    broker.listOrders = async (...a) => (await lo(...a)).map(({ ordertag: _t, ...o }) => o);
    await openPosition();
    broker.setNetPositions(HELD);
    for (let i = 0; i < 3; i++) await pass(false);
    expect(alerts).not.toContain("manual_order");
  });
});
