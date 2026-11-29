// Wave 2 R1b — PositionSupervisor (replaces the reconciler), written BEFORE implementation.
// Each audit finding is reproduced first, then the convergence rule that fixes it.
//
//   R01  a fill during downtime / a feed gap was never processed (pending forever, NAKED)
//   R05  rows the broker still holds were closed; a CNC position carried overnight always
//        ghost-closed (its DAY stop is not in today's book) — and a CNC holding sale read as SHORT
//   R06  a protective exit missed while down left the sibling working and the books open
//   + re-arm missing protection (adopt a tagged order first), never close while the broker
//     holds the position, resolve leftover intents, protect_failed settlement from the trade
//     book, stop re-logging a stale protect_failed, orphan orders / positions.

import { describe, it, expect, afterEach, beforeEach } from "bun:test";
import type { Database } from "bun:sqlite";
import { openDb } from "../../src/store/db.ts";
import { MockBroker } from "../../src/broker/mock.ts";
import { OrderManager } from "../../src/execution/orderManager.ts";
import { PositionSupervisor, type SupervisorAlert } from "../../src/execution/supervisor.ts";
import {
  auditRepo,
  dayStateRepo,
  lockoutRepo,
  ordersRepo,
  positionsRepo,
  settingsRepo,
  symbolsRepo,
} from "../../src/store/repositories.ts";
import type { OrderIntent } from "../../src/engine/types.ts";
import { checkMockExitQty } from "../helpers/invariants.ts";

// R1 follow-up review: I7 (no working exit can close more than is held) after EVERY test.
afterEach(() => expect(checkMockExitQty(db, broker)).toEqual([]));

const NOW = new Date("2026-11-30T05:30:00.000Z"); // Mon 11:00 IST
const TODAY = "2026-11-30";
const INTENT: OrderIntent = { symbol: "RELIANCE", side: "BUY", qty: 10, product: "MIS", slPct: 1, targetPct: 2, mode: "live" };

let db: Database;
let broker: MockBroker;
let mgr: OrderManager;
let alerts: SupervisorAlert[];
let clock: Date;

function supervisor(extra: Partial<ConstructorParameters<typeof PositionSupervisor>[0]> = {}): PositionSupervisor {
  // Each pass runs a little later: the supervisor (R1 review 2, C1) leaves rows touched within its
  // grace to the next pass, and closes a flat row only on a second consecutive flat pass.
  clock = new Date(clock.getTime() + 60_000);
  return new PositionSupervisor({
    db,
    broker,
    orderManager: mgr,
    now: () => clock,
    alert: (a) => void alerts.push(a),
    ...extra,
  });
}

beforeEach(() => {
  db = openDb(":memory:");
  settingsRepo.ensureDefault(db);
  dayStateRepo.ensureToday(db, TODAY);
  broker = new MockBroker();
  broker.setLtp("RELIANCE", 2500);
  clock = NOW;
  alerts = [];
  mgr = new OrderManager(broker, db, () => clock, undefined, undefined, { unknownLookup: { sleep: async () => {} } });
  // NOTE: no onOrderUpdate wiring by default — these are "the push feed missed it" scenarios.
});

const pos = (id = 1) => positionsRepo.getById(db, id)!;
const orders = (purpose: string) => broker.getOrders().filter((o) => o.purpose === purpose);
const working = (purpose: string) => orders(purpose).filter((o) => o.status === "OPEN");
const audits = (prefix: string) => auditRepo.getAll(db).filter((a) => (a.reason ?? "").startsWith(prefix));
const holdLong = (qty = 10, product: "MIS" | "CNC" = "MIS") => broker.setNetPositions([{ symbol: "RELIANCE", qty, product }]);

/** An entry placed and filled at the broker, protected (the normal path), push feed wired. */
async function openPosition(): Promise<number> {
  const unsub = broker.onOrderUpdate((u) => mgr.handleOrderUpdate(u));
  const { entryOrderId, positionId } = await mgr.placeEntry(INTENT);
  await broker.markFilled(entryOrderId, 2500);
  unsub();
  return positionId;
}

describe("R01 — an entry fill the push feed never delivered", () => {
  it("is promoted and protected by the supervisor (pending + entry complete in the book)", async () => {
    const { entryOrderId, positionId } = await mgr.placeEntry(INTENT);
    broker.fillSilently(entryOrderId, 2500); // filled at the exchange; no update reaches us
    holdLong();
    expect(pos(positionId).status).toBe("pending");
    const report = await supervisor().runOnce();
    expect(pos(positionId)).toMatchObject({ status: "open", entryPrice: 2500 });
    expect(working("stop")).toHaveLength(1);
    expect(working("target")).toHaveLength(1);
    expect(report.promoted).toBe(1);
  });

  it("a partially filled entry is protected for what filled", async () => {
    const { entryOrderId, positionId } = await mgr.placeEntry(INTENT);
    broker.fillSilently(entryOrderId, 2500, 4); // 4 of 10, still working
    holdLong(4);
    await supervisor().runOnce();
    expect(pos(positionId)).toMatchObject({ status: "open", qty: 4 });
    expect(working("stop")[0]!.qty).toBe(4);
  });
});

describe("R05 — never close a row while the broker still holds the position", () => {
  it("legs gone but the broker holds it → NOT closed; the stop and target are re-armed", async () => {
    const id = await openPosition();
    for (const o of working("stop").concat(working("target"))) broker.setOrderStatus(o.id, "CANCELLED");
    holdLong();
    const report = await supervisor().runOnce();
    expect(pos(id).status).toBe("open");
    expect(working("stop")).toHaveLength(1);
    expect(working("target")).toHaveLength(1);
    expect(pos(id).slOrderId).toBe(working("stop")[0]!.id);
    expect(report.rearmed).toBe(2);
    expect(ordersRepo.listForPosition(db, id).filter((i) => i.role === "S").map((i) => i.attempt)).toEqual([0, 1]);
  });

  it("re-arm ADOPTS a tagged stop that is already working (no second stop)", async () => {
    const id = await openPosition();
    const stop = working("stop")[0]!;
    // The DB lost the leg pointer (e.g. a crash mid-repair) but the tagged order is working.
    db.query("UPDATE positions SET sl_order_id = NULL WHERE id = ?").run(id);
    holdLong();
    await supervisor().runOnce();
    expect(working("stop")).toHaveLength(1);
    expect(pos(id).slOrderId).toBe(stop.id);
  });

  it("a CNC position carried overnight (its DAY stop is not in today's book) is re-armed, not ghost-closed", async () => {
    const id = positionsRepo.insertOpen(db, {
      symbol: "RELIANCE", qty: 10, entryPrice: 2500, slPrice: 2475, targetPrice: 2550, product: "CNC",
      openedAt: new Date("2026-11-27T05:00:00.000Z"), entryOrderId: "y-entry", slOrderId: "y-sl", targetOrderId: "y-tg", mode: "live",
    });
    broker.setNetPositions([]); // nothing traded today
    broker.setHoldings([{ symbol: "RELIANCE", qty: 10, product: "CNC" }]);
    await supervisor().runOnce();
    expect(pos(id).status).toBe("open");
    expect(working("stop")[0]).toMatchObject({ side: "SELL", triggerPrice: 2475, qty: 10, product: "CNC" });
  });

  it("re-arm failure → flatten and a P1 alert (never left naked)", async () => {
    const id = await openPosition();
    broker.setOrderStatus(working("stop")[0]!.id, "CANCELLED");
    holdLong();
    broker.failNextStopLoss(new Error("rms reject"));
    await supervisor().runOnce();
    expect(pos(id)).toMatchObject({ status: "closed" });
    expect(orders("flatten")).toHaveLength(1);
    expect(working("target")).toHaveLength(0); // the sibling is cancelled with the flatten
    expect(alerts.some((a) => a.level === "P1" && a.code === "rearm_failed")).toBe(true);
  });

  it("broker flat + legs cancelled → closed (manual) with P&L from the trade book", async () => {
    const id = await openPosition();
    for (const o of working("stop").concat(working("target"))) broker.setOrderStatus(o.id, "CANCELLED");
    broker.setNetPositions([]);
    broker.addExternalTrade({ orderId: "manual-1", symbol: "RELIANCE", side: "SELL", qty: 10, price: 2510, product: "MIS" });
    await supervisor().runOnce(); // first flat sighting
    await supervisor().runOnce(); // second consecutive → closed
    expect(pos(id)).toMatchObject({ status: "closed" });
    const row = db.query<{ exit_reason: string; pnl: number | null }, []>("SELECT exit_reason, pnl FROM positions").get()!;
    expect(row).toEqual({ exit_reason: "manual", pnl: 100 });
    expect(dayStateRepo.get(db, TODAY)!.deployedCapital).toBe(0);
  });

  it("broker flat but the stop is still working → (corroborated by a manual exit trade) the stop is cancelled, the row closes", async () => {
    const id = await openPosition();
    broker.setNetPositions([]);
    broker.addExternalTrade({ orderId: "manual-2", symbol: "RELIANCE", side: "SELL", qty: 10, price: 2500, product: "MIS" });
    await supervisor().runOnce();
    await supervisor().runOnce();
    expect(pos(id).status).toBe("closed");
    expect(working("stop")).toHaveLength(0);
    expect(working("target")).toHaveLength(0);
  });

  it("an unreadable net-position book closes nothing (and alerts)", async () => {
    const id = await openPosition();
    for (const o of working("stop")) broker.setOrderStatus(o.id, "CANCELLED");
    broker.failNextPositionReads(1);
    await supervisor().runOnce();
    expect(pos(id).status).toBe("open");
    expect(working("stop")).toHaveLength(0); // not re-armed blind either (it might be flat)
    expect(alerts.some((a) => a.code === "positions_unreadable")).toBe(true);
  });
});

describe("R06 — a protective exit missed while down", () => {
  it("the stop filled: booked stop_loss, the target cancelled, the lockout written, P&L and capital", async () => {
    const id = await openPosition();
    broker.fillSilently(working("stop")[0]!.id, 2475);
    broker.setNetPositions([]);
    await supervisor().runOnce();
    const row = db.query<{ status: string; exit_reason: string; pnl: number }, []>("SELECT status, exit_reason, pnl FROM positions").get()!;
    expect(row).toEqual({ status: "closed", exit_reason: "stop_loss", pnl: -250 });
    expect(working("target")).toHaveLength(0);
    expect(lockoutRepo.listSymbols(db, TODAY)).toEqual(["RELIANCE"]);
    expect(dayStateRepo.get(db, TODAY)!.realizedPnl).toBe(-250);
    expect(pos(id).status).toBe("closed");
  });

  it("the target filled: booked target, the stop cancelled, no lockout", async () => {
    await openPosition();
    broker.fillSilently(working("target")[0]!.id, 2550);
    broker.setNetPositions([]);
    await supervisor().runOnce();
    expect(db.query<{ exit_reason: string }, []>("SELECT exit_reason FROM positions").get()!.exit_reason).toBe("target");
    expect(working("stop")).toHaveLength(0);
    expect(lockoutRepo.listSymbols(db, TODAY)).toEqual([]);
  });
});

describe("leftover intents (a crash mid-placement)", () => {
  it("an entry intent never sent (old, absent everywhere; tag echo verified) → the position fails, nothing is sent", async () => {
    const positionId = positionsRepo.insertPending(db, {
      symbol: "RELIANCE", qty: 10, product: "MIS", entryOrderId: null, slPct: 1, targetPct: 2, mode: "live",
    });
    ordersRepo.insertIntent(db, {
      positionId, role: "E", attempt: 0, ordertag: "B261130E0000010", mode: "live", symbol: "RELIANCE", instrument: null,
      side: "BUY", positionSide: "LONG", qty: 10, kind: "MARKET", product: "MIS", triggerPrice: null, limitPrice: null,
      traceId: null, at: new Date(NOW.getTime() - 120_000),
    });
    broker.setNetPositions([]);
    await supervisor({ ordertagEchoVerified: true }).runOnce();
    expect(pos(positionId).status).toBe("failed");
    expect(broker.getOrders()).toHaveLength(0);
  });

  it("…while ordertag echo is UNVERIFIED (default) it is NOT failed: P1 alert, left for the operator", async () => {
    const positionId = positionsRepo.insertPending(db, {
      symbol: "RELIANCE", qty: 10, product: "MIS", entryOrderId: null, slPct: 1, targetPct: 2, mode: "live",
    });
    ordersRepo.insertIntent(db, {
      positionId, role: "E", attempt: 0, ordertag: "B261130E0000010", mode: "live", symbol: "RELIANCE", instrument: null,
      side: "BUY", positionSide: "LONG", qty: 10, kind: "MARKET", product: "MIS", triggerPrice: null, limitPrice: null,
      traceId: null, at: new Date(NOW.getTime() - 120_000),
    });
    broker.setNetPositions([]);
    await supervisor().runOnce();
    expect(pos(positionId).status).toBe("pending");
    expect(alerts.some((a) => a.code === "entry_unresolved_no_echo")).toBe(true);
  });

  it("an entry intent whose order IS at the broker (response lost in the crash) is adopted and protected", async () => {
    const positionId = positionsRepo.insertPending(db, {
      symbol: "RELIANCE", qty: 10, product: "MIS", entryOrderId: null, slPct: 1, targetPct: 2, mode: "live",
    });
    ordersRepo.insertIntent(db, {
      positionId, role: "E", attempt: 0, ordertag: "B261130E0000010", mode: "live", symbol: "RELIANCE", instrument: null,
      side: "BUY", positionSide: "LONG", qty: 10, kind: "MARKET", product: "MIS", triggerPrice: null, limitPrice: null,
      traceId: null, at: new Date(NOW.getTime() - 120_000),
    });
    const { orderId } = await broker.placeOrder({
      purpose: "entry", positionSide: "LONG", symbol: "RELIANCE", qty: 10, product: "MIS", side: "BUY", kind: "MARKET", ordertag: "B261130E0000010",
    });
    broker.fillSilently(orderId, 2500);
    holdLong();
    await supervisor().runOnce();
    expect(pos(positionId)).toMatchObject({ status: "open" });
    expect(working("stop")).toHaveLength(1);
    expect(broker.getOrders().filter((o) => o.purpose === "entry")).toHaveLength(1);
  });

  it("a fresh in-flight entry intent is left alone (its placeEntry is still running)", async () => {
    const positionId = positionsRepo.insertPending(db, {
      symbol: "RELIANCE", qty: 10, product: "MIS", entryOrderId: null, slPct: 1, targetPct: 2, mode: "live",
    });
    ordersRepo.insertIntent(db, {
      positionId, role: "E", attempt: 0, ordertag: "B261130E0000010", mode: "live", symbol: "RELIANCE", instrument: null,
      side: "BUY", positionSide: "LONG", qty: 10, kind: "MARKET", product: "MIS", triggerPrice: null, limitPrice: null,
      traceId: null, at: new Date(NOW.getTime() - 1_000),
    });
    await supervisor().runOnce();
    expect(pos(positionId).status).toBe("pending");
  });
});

describe("protect_failed settlement", () => {
  it("no flatten id (the flatten failed to place): settled from an untracked exit trade in the trade book", async () => {
    const unsub = broker.onOrderUpdate((u) => mgr.handleOrderUpdate(u));
    const { entryOrderId } = await mgr.placeEntry(INTENT);
    broker.failNextStopLoss();
    broker.failNextFlatten();
    await broker.markFilled(entryOrderId, 2500);
    unsub();
    broker.addExternalTrade({ orderId: "manual-sq", symbol: "RELIANCE", side: "SELL", qty: 10, price: 2490, product: "MIS" });
    broker.setNetPositions([]);
    await supervisor().runOnce();
    expect(db.query<{ pnl: number }, []>("SELECT pnl FROM positions").get()!.pnl).toBe(-100);
  });

  it("a flatten from a PREVIOUS day (not in today's book) is audited once, then no longer re-logged", async () => {
    positionsRepo.insertPending(db, { symbol: "RELIANCE", qty: 10, product: "MIS", entryOrderId: "old-e", slPct: 1, targetPct: 2, mode: "live" });
    positionsRepo.closeUnprotected(db, 1, 2500, new Date("2026-11-27T05:00:00.000Z"), "old-flat");
    broker.setNetPositions([]);
    await supervisor().runOnce();
    await supervisor().runOnce();
    await supervisor().runOnce();
    expect(audits("protect_failed_unsettled:stale")).toHaveLength(1);
    expect(audits("protect_failed_unsettled:flatten_not_filled")).toHaveLength(0);
  });
});

describe("orphan detection", () => {
  it("a working order with OUR tag and no live intent is cancelled (audited); BTCANARY and manual orders are not", async () => {
    await openPosition();
    holdLong();
    // On a symbol the broker is flat on (a stale order that would REDUCE a held position is only
    // alerted — R1 review 2, H2).
    broker.addExternalOrder({ id: "stale-1", symbol: "INFY", side: "SELL", qty: 10, kind: "STOPLOSS_MARKET", ordertag: "B261127S0000090" });
    broker.addExternalOrder({ id: "canary-1", symbol: "SBIN", side: "BUY", qty: 1, kind: "LIMIT", ordertag: "BTCANARYE1130103000" });
    broker.addExternalOrder({ id: "manual-1", symbol: "TCS", side: "BUY", qty: 1, kind: "LIMIT" });
    await supervisor().runOnce();
    const st = (id: string) => broker.getOrders().find((o) => o.id === id)!.status;
    expect(st("stale-1")).toBe("CANCELLED");
    expect(st("canary-1")).toBe("OPEN");
    expect(st("manual-1")).toBe("OPEN");
    expect(audits("orphan_order_cancelled")).toHaveLength(1);
    expect(alerts.filter((a) => a.code === "manual_order").map((a) => a.payload.orderId)).toEqual(["manual-1"]);
    // Our own working legs are never orphans.
    expect(working("stop")).toHaveLength(1);
    // A second pass does not re-alert the same manual order.
    await supervisor().runOnce();
    expect(alerts.filter((a) => a.code === "manual_order")).toHaveLength(1);
  });

  it("a tagged leg of a CLOSED position left working (R06 sibling) is cancelled", async () => {
    const id = await openPosition();
    db.query("UPDATE positions SET status = 'closed', exit_reason = 'target' WHERE id = ?").run(id);
    broker.setNetPositions([]);
    await supervisor().runOnce();
    expect(working("stop")).toHaveLength(0);
  });

  it("an orphan POSITION is alert-only by default", async () => {
    broker.setNetPositions([{ symbol: "INFY", qty: 5, product: "MIS" }]);
    await supervisor().runOnce();
    expect(alerts.filter((a) => a.code === "orphan_position")).toHaveLength(1);
    expect(broker.getOrders()).toHaveLength(0);
  });

  it("orphan policy 'flatten' squares it off (tagged); 'protect' opens it with a stop at SL% from the LTP", async () => {
    broker.setNetPositions([{ symbol: "INFY", qty: 5, product: "MIS" }]);
    broker.setLtp("INFY", 1500);
    await supervisor({ orphanPolicy: () => "flatten" }).runOnce();
    expect(orders("flatten")[0]).toMatchObject({ symbol: "INFY", qty: 5, side: "SELL" });
    expect(orders("flatten")[0]!.ordertag).toMatch(/^B\d{6}F/);

    broker.setNetPositions([{ symbol: "TCS", qty: 2, product: "MIS", side: "SHORT" }]);
    broker.setLtp("TCS", 4000);
    symbolsRepo.upsert(db, { symbol: "TCS", enabled: true, product: "MIS", qty: 2, slPct: 1, targetPct: 2, bandLowerPct: 0, bandUpperPct: 50 });
    await supervisor({ orphanPolicy: () => "protect" }).runOnce();
    const tcs = broker.getOrders().filter((o) => o.symbol === "TCS");
    expect(tcs.find((o) => o.purpose === "stop")).toMatchObject({ side: "BUY", triggerPrice: 4040 });
    expect(positionsRepo.getActive(db).map((p) => [p.symbol, p.side])).toContainEqual(["TCS", "SHORT"]);
  });
});
