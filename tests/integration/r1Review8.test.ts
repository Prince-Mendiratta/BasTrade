// R1 last pass (reviewer 1 at fdc9235) — from /tmp/r1rev4/tests/scratch/r1review5.test.ts and
// r1review6.test.ts. Written BEFORE the fix.
//
//   HIGH  getPosition data:null is unreadable ONLY while an open row is EXPECTED in today's day
//         position book (MIS / NRML, or CNC opened or traded today); otherwise it is an empty day
//         book (CNC via holdings). It is also accepted as empty when today's readable trade book
//         has no trade in those rows' symbols. positions_unreadable is paged once per bucket.
//   MED   lateLeg counts only S/T legs VISIBLE as working in the snapshot (plus F/Q) against the
//         slot; a visible late leg with no visible working pointer is ADOPTED, never cancelled.
//   LOW   a pending row whose entry is missing from the snapshot: no surplus cancel.
//   LOW   G1b re-open reverses only what the close actually subtracted from deployed capital.

import { describe, it, expect, beforeEach, afterEach } from "bun:test";
import type { Database } from "bun:sqlite";
import { openDb } from "../../src/store/db.ts";
import { MockBroker } from "../../src/broker/mock.ts";
import { BrokerError } from "../../src/broker/smartApiRest.ts";
import { OrderManager } from "../../src/execution/orderManager.ts";
import { PositionSupervisor } from "../../src/execution/supervisor.ts";
import { dayStateRepo, ordersRepo, positionsRepo, settingsRepo } from "../../src/store/repositories.ts";
import type { OrderIntent } from "../../src/engine/types.ts";
import { checkMockExitQty } from "../helpers/invariants.ts";

const INTENT: OrderIntent = { symbol: "RELIANCE", side: "BUY", qty: 10, product: "MIS", slPct: 1, targetPct: 2, mode: "live" };
let clock: number;
let db: Database;
let broker: MockBroker;
let mgr: OrderManager;
let alerts: string[];

function setup(echo: boolean, at = "2026-11-30T05:30:00.000Z"): void {
  clock = Date.parse(at);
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

const sup = (echo = true) =>
  new PositionSupervisor({ db, broker, orderManager: mgr, now: () => new Date(clock), alert: (a) => void alerts.push(a.code), ordertagEchoVerified: echo, inTradingWindow: () => true });
const pass = async (stepMs = 15_000, echo = true) => {
  clock += stepMs;
  await sup(echo).runOnce();
};
const wk = (p: string) => broker.getOrders().filter((o) => o.purpose === p && o.status === "OPEN");
const count = (code: string) => alerts.filter((a) => a === code).length;

describe("HIGH — data:null and the overnight CNC", () => {
  it("reviewer repro: 09:20 IST, an overnight CNC of 10, holdings 10, data:null on every read → re-armed, no unreadable spam", async () => {
    setup(false, "2026-11-30T03:50:00.000Z");
    const id = positionsRepo.insertOpen(db, {
      symbol: "RELIANCE", qty: 10, entryPrice: 2500, slPrice: 2475, targetPrice: 2550, product: "CNC",
      openedAt: new Date("2026-11-27T05:00:00.000Z"), entryOrderId: "y-entry", slOrderId: "y-sl", targetOrderId: "y-tg", mode: "live",
    });
    broker.setNetPositions([]);
    broker.setHoldings([{ symbol: "RELIANCE", qty: 10, product: "CNC" }]);
    broker.nullNextPositionReads(1000);
    for (let i = 0; i < 20; i++) await pass(15_000, false);
    expect(positionsRepo.getById(db, id)!.status).toBe("open");
    expect(wk("stop")).toHaveLength(1); // HEAD: 0 — every pass skipped as "unreadable"
    expect(count("positions_unreadable")).toBe(0);
    broker.nullNextPositionReads(0);
  });

  it("an MIS row opened today: data:null stays UNREADABLE (its entry trade is in today's trade book) — no cancel, no close", async () => {
    const { entryOrderId, positionId } = await mgr.placeEntry(INTENT);
    await broker.markFilled(entryOrderId, 2500);
    broker.nullNextPositionReads(1000);
    for (let i = 0; i < 30; i++) await pass();
    expect(positionsRepo.getById(db, positionId)!.status).toBe("open");
    expect(wk("stop")).toHaveLength(1);
    expect(alerts).not.toContain("flat_uncorroborated_cancel");
    expect(count("positions_unreadable")).toBeGreaterThan(0);
    expect(count("positions_unreadable")).toBeLessThanOrEqual(5); // once per NAKED_MAX_MS bucket (7.5 min / 2 min), not 30
    broker.nullNextPositionReads(0);
  });

  it("an MIS row with NO trade in today's (readable) trade book: data:null is accepted as an empty day book", async () => {
    positionsRepo.insertOpen(db, {
      symbol: "RELIANCE", qty: 10, entryPrice: 2500, slPrice: 2475, targetPrice: 2550, product: "MIS",
      openedAt: new Date(clock - 3_600_000), entryOrderId: "x-entry", slOrderId: "x-sl", targetOrderId: "x-tg", mode: "live",
    });
    broker.nullNextPositionReads(1000);
    await pass();
    expect(alerts).not.toContain("positions_unreadable");
    broker.nullNextPositionReads(0);
  });

  it("a position book that keeps failing pages positions_unreadable once per bucket", async () => {
    const { entryOrderId } = await mgr.placeEntry(INTENT);
    await broker.markFilled(entryOrderId, 2500);
    broker.failNextPositionReads(999);
    for (let i = 0; i < 10; i++) await pass(); // 2.5 min
    expect(count("positions_unreadable")).toBeLessThanOrEqual(2);
    expect(count("positions_unreadable")).toBeGreaterThanOrEqual(1);
    broker.failNextPositionReads(0);
  });
});

describe("MED — lateLeg never cancels the only real stop for an unknown one", () => {
  it("reviewer repro: S0 misjudged absent, S1 never reached Angel (unknown) → S0 kept (adopted); never zero stops", async () => {
    const { entryOrderId, positionId } = await mgr.placeEntry(INTENT);
    broker.setNetPositions([{ symbol: "RELIANCE", qty: 10, product: "MIS" }]);
    const orig = broker.listOrders.bind(broker);
    let n = 0;
    let mode: "script" | "normal" | "pass" = "script";
    broker.listOrders = async (m, o) => {
      if (mode === "normal") return orig(m, o);
      if (mode === "pass") {
        n++;
        if (n === 1) return orig(m, o);
        throw new BrokerError("NETWORK", "book down");
      }
      n++;
      if (n <= 3) return [];
      throw new BrokerError("NETWORK", "book down");
    };
    broker.timeoutNextPlace("stop", { accepted: true });
    const origPlace = broker.placeOrder.bind(broker);
    let stops = 0;
    broker.placeOrder = async (spec) => {
      if (spec.purpose === "stop") {
        stops++;
        if (stops === 2) throw new BrokerError("TIMEOUT", "S1 lost before Angel");
      }
      return origPlace(spec);
    };
    await broker.markFilled(entryOrderId, 2500);
    expect(wk("stop")).toHaveLength(1); // S0 (live at Angel), S1 unknown
    for (let i = 0; i < 6; i++) {
      if (i === 0) {
        mode = "pass";
        n = 0;
      } else mode = "normal";
      await pass(60_000);
      expect(wk("stop")).toHaveLength(1); // HEAD: 0 after pass 1 — the real stop was cancelled
    }
    const p = positionsRepo.getById(db, positionId)!;
    expect(p.status).toBe("open");
    expect(p.slOrderId).toBe(wk("stop")[0]!.id);
  });
});

describe("LOW — a pending row whose entry is missing from the snapshot", () => {
  it("a late stop of a filled pending row is not cancelled when the entry order is absent from the book", async () => {
    const { entryOrderId, positionId } = await mgr.placeEntry(INTENT);
    broker.setNetPositions([{ symbol: "RELIANCE", qty: 10, product: "MIS" }]);
    broker.failNextStopLoss(new Error("rms"));
    broker.failNextFlatten(new Error("rms"));
    await broker.markFilled(entryOrderId, 2500);
    expect(positionsRepo.getById(db, positionId)!.status).toBe("pending"); // L3 hold
    // A same-day stop attempt the books marked failed, working at the broker with its tag.
    const tag = `B261130S${positionId.toString(36).padStart(6, "0")}9`;
    const iid = ordersRepo.insertIntent(db, {
      positionId, role: "S", attempt: 9, ordertag: tag, mode: "live", symbol: "RELIANCE", instrument: null, side: "SELL",
      positionSide: "LONG", qty: 10, kind: "STOPLOSS_MARKET", product: "MIS", triggerPrice: 2475, limitPrice: null, traceId: null, at: new Date(clock - 120_000),
    });
    ordersRepo.markFailed(db, iid, "proven_absent", new Date(clock - 120_000), "absent");
    broker.addExternalOrder({ id: "late", symbol: "RELIANCE", side: "SELL", qty: 10, kind: "STOPLOSS_MARKET", triggerPrice: 2475, ordertag: tag });
    const lo = broker.listOrders.bind(broker);
    broker.listOrders = async (...a) => (await lo(...a)).filter((o) => o.orderId !== entryOrderId); // the entry omitted
    broker.failNextStopLoss(new Error("rms")); // keep the row pending through the pass
    broker.failNextFlatten(new Error("rms"));
    await pass(60_000);
    expect(broker.getOrders().find((o) => o.id === "late")!.status).toBe("OPEN");
  });
});

describe("LOW — G1b re-open reverses only what the close subtracted", () => {
  it("deployed capital clamped at 0 by the close → the re-open adds back that much, not the full cost", async () => {
    const { entryOrderId, positionId } = await mgr.placeEntry(INTENT);
    await broker.markFilled(entryOrderId, 2500);
    dayStateRepo.update(db, "2026-11-30", { deployedCapital: 10_000 }); // less than the 25 000 cost
    broker.listTrades = async () => {
      throw new Error("tradebook down");
    };
    broker.setNetPositions([]);
    for (let i = 0; i < 24; i++) await pass();
    expect(positionsRepo.getById(db, positionId)!.status).toBe("closed");
    expect(dayStateRepo.get(db, "2026-11-30")!.deployedCapital).toBe(0); // clamped
    broker.setNetPositions([{ symbol: "RELIANCE", qty: 10, product: "MIS" }]);
    for (let i = 0; i < 3; i++) await pass();
    expect(positionsRepo.getById(db, positionId)!.status).toBe("open");
    expect(dayStateRepo.get(db, "2026-11-30")!.deployedCapital).toBeCloseTo(10_000, 6); // HEAD: 25 000
  });
});
