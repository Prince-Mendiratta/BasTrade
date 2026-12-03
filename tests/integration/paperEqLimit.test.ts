// Equity order-type swap — the PAPER broker fills equity LIMIT entries realistically and simulates
// the SL-L, so the paper lane rehearses what live will do. Written BEFORE the change (TDD).
//
//   • a marketable LIMIT (crossed when placed — an entry, a flatten, a square-off) fills on the next
//     tick that reaches it at the market ± slippage, CAPPED at its limit; a tick beyond the limit
//     leaves it working (it rests until the price comes back, or the entry TTL cancels it).
//   • a resting LIMIT (a target, or anything placed on a cold feed) fills AT its limit (unchanged).
//   • STOPLOSS_LIMIT: trigger first, then a LIMIT — a gap through the limit stays triggered, unfilled.
//   • end to end on the paper lane: the entry TTL closes an unfilled entry 'unfilled', and a gapped
//     SL-L is repriced by the exit watchdog and booked a stop-loss.

import { describe, it, expect, beforeEach } from "bun:test";
import type { Database } from "bun:sqlite";
import { openDb } from "../../src/store/db.ts";
import { PaperBroker } from "../../src/broker/paper.ts";
import { OrderManager } from "../../src/execution/orderManager.ts";
import { ExitWatchdog } from "../../src/execution/exitWatchdog.ts";
import { buildOrderPolicy } from "../../src/execution/orderPolicy.ts";
import { dayStateRepo, lockoutRepo, paperOrdersRepo, positionsRepo, settingsRepo } from "../../src/store/repositories.ts";
import type { OrderSpec, OrderUpdate } from "../../src/broker/types.ts";
import { Ticks } from "../helpers/futCore.ts";

const T0 = Date.parse("2026-12-01T10:00:00.000+05:30");
const S = "RELIANCE";
const SLIP = 0.05; // 1 tick × ₹0.05

let db: Database;
let ticks: Ticks;
let paper: PaperBroker;
let updates: OrderUpdate[];
let clock: { t: number };
beforeEach(() => {
  db = openDb(":memory:");
  settingsRepo.ensureDefault(db);
  dayStateRepo.ensureToday(db, "2026-12-01");
  ticks = new Ticks();
  clock = { t: T0 };
  paper = new PaperBroker({ db, ltpSource: ticks, slippageTicksFor: () => 1, tickSizeFor: () => 0.05, now: () => new Date(clock.t) });
  updates = [];
  paper.onOrderUpdate((u) => {
    updates.push(u);
  });
});

const spec = (over: Partial<OrderSpec>): OrderSpec => ({ purpose: "entry", positionSide: "LONG", symbol: S, qty: 10, product: "MIS", side: "BUY", kind: "LIMIT", limitPrice: 2505, mode: "paper", ...over });
const fillOf = (id: string) => updates.find((u) => u.orderId === id && u.status === "FILLED")?.avgPrice;

describe("paper equity LIMIT — marketable vs resting", () => {
  it("a marketable BUY LIMIT entry fills on the next tick at LTP + slippage, capped at its limit", async () => {
    ticks.px.set(S, 2500);
    const { orderId } = await paper.placeOrder(spec({}));
    expect(paperOrdersRepo.getById(db, orderId)!.marketable).toBe(true);
    await ticks.emit(S, 2501);
    expect(fillOf(orderId)).toBeCloseTo(2501 + SLIP, 9);
  });

  it("capped: a tick a hair under the limit fills AT the limit, never above it", async () => {
    ticks.px.set(S, 2500);
    const { orderId } = await paper.placeOrder(spec({}));
    await ticks.emit(S, 2504.99);
    expect(fillOf(orderId)).toBe(2505);
  });

  it("a tick beyond the limit leaves it WORKING (ran away); it fills when the price comes back", async () => {
    ticks.px.set(S, 2500);
    const { orderId } = await paper.placeOrder(spec({}));
    await ticks.emit(S, 2510);
    expect(fillOf(orderId)).toBeUndefined();
    expect(paperOrdersRepo.getById(db, orderId)!.status).toBe("open");
    await ticks.emit(S, 2503);
    expect(fillOf(orderId)).toBeCloseTo(2503 + SLIP, 9);
  });

  it("SELL mirror: a marketable SELL LIMIT fills at LTP − slippage, never below its limit", async () => {
    ticks.px.set(S, 2500);
    const { orderId } = await paper.placeOrder(spec({ positionSide: "SHORT", side: "SELL", limitPrice: 2495 }));
    await ticks.emit(S, 2499);
    expect(fillOf(orderId)).toBeCloseTo(2499 - SLIP, 9);
    const b = await paper.placeOrder(spec({ positionSide: "SHORT", side: "SELL", limitPrice: 2495 }));
    await ticks.emit(S, 2495.02);
    expect(fillOf(b.orderId)).toBe(2495);
  });

  it("a resting LIMIT (a target above the market) still fills AT its limit — unchanged", async () => {
    ticks.px.set(S, 2500);
    const { orderId } = await paper.placeOrder(spec({ purpose: "target", side: "SELL", limitPrice: 2550 }));
    expect(paperOrdersRepo.getById(db, orderId)!.marketable).toBe(false);
    await ticks.emit(S, 2560);
    expect(fillOf(orderId)).toBe(2550);
  });

  it("review — a TARGET is never marketable: placed after the price already passed it, it still fills AT its limit (never better)", async () => {
    ticks.px.set(S, 2500);
    const { orderId } = await paper.placeOrder(spec({ purpose: "target", side: "SELL", limitPrice: 2450 }));
    expect(paperOrdersRepo.getById(db, orderId)!.marketable).toBe(false);
    await ticks.emit(S, 2499);
    expect(fillOf(orderId)).toBe(2450);
  });

  it("placed on a cold feed → treated as resting (fills AT its limit: the pessimistic case)", async () => {
    const { orderId } = await paper.placeOrder(spec({}));
    expect(paperOrdersRepo.getById(db, orderId)!.marketable).toBe(false);
    await ticks.emit(S, 2501);
    expect(fillOf(orderId)).toBe(2505);
  });
});

describe("paper equity SL-L — trigger, then a LIMIT", () => {
  const stop = spec({ purpose: "stop", side: "SELL", kind: "STOPLOSS_LIMIT", triggerPrice: 2476, limitPrice: 2463.6 });
  it("a gap through the limit leaves it triggered and unfilled (the book says so); it fills when the price is back inside", async () => {
    ticks.px.set(S, 2500);
    const { orderId } = await paper.placeOrder(stop);
    expect((await paper.listOrders()).find((o) => o.orderId === orderId)).toMatchObject({ rawStatus: "trigger pending", triggered: false });
    await ticks.emit(S, 2450);
    expect(fillOf(orderId)).toBeUndefined();
    expect((await paper.listOrders()).find((o) => o.orderId === orderId)).toMatchObject({ status: "open", triggered: true });
    await ticks.emit(S, 2470);
    expect(fillOf(orderId)).toBeCloseTo(2470 - SLIP, 9);
  });
  it("a tick between the limit and the trigger fills at once (the market − slippage, never below the limit)", async () => {
    ticks.px.set(S, 2500);
    const { orderId } = await paper.placeOrder(stop);
    await ticks.emit(S, 2463.62);
    expect(fillOf(orderId)).toBe(2463.6);
  });
});

describe("paper lane end to end — the equity order types under the order manager + exit watchdog", () => {
  let mgr: OrderManager;
  let wd: ExitWatchdog;
  beforeEach(() => {
    mgr = new OrderManager(paper, db, () => new Date(clock.t), buildOrderPolicy(), undefined, { cancelConfirm: { sleep: async () => {}, delaysMs: [0, 0] } });
    paper.onOrderUpdate((u) => mgr.handleOrderUpdate(u));
    wd = new ExitWatchdog({ db, orderManager: mgr, now: () => new Date(clock.t), lanes: ["paper"], alert: () => {} });
  });
  const intent = { symbol: S, side: "BUY" as const, qty: 10, product: "MIS" as const, slPct: 1, targetPct: 2, mode: "paper" as const };

  it("an entry the market ran away from is cancelled after eqEntryTtlS → closed 'unfilled'", async () => {
    ticks.px.set(S, 2500);
    const { positionId, entryOrderId } = await mgr.placeEntry(intent);
    await ticks.emit(S, 2520);
    clock.t = T0 + 31_000;
    await wd.tick();
    expect(paperOrdersRepo.getById(db, entryOrderId)!.status).toBe("cancelled");
    expect(positionsRepo.getById(db, positionId)).toMatchObject({ status: "closed" });
    expect(db.query<{ exit_reason: string }, [number]>("SELECT exit_reason FROM positions WHERE id = ?").get(positionId)!.exit_reason).toBe("unfilled");
  });

  it("entry fills → SL-L stop; the price gaps through its limit → the watchdog reprices it → it fills → stop-loss + lockout", async () => {
    ticks.px.set(S, 2500);
    const { positionId } = await mgr.placeEntry(intent);
    await ticks.emit(S, 2500);
    const p = positionsRepo.getById(db, positionId)!;
    expect(p.status).toBe("open");
    expect(p.entryPrice).toBeCloseTo(2500.05, 9);
    const sl = paperOrdersRepo.getById(db, p.slOrderId!)!;
    expect(sl).toMatchObject({ type: "STOPLOSS_LIMIT", side: "SELL" });
    expect(sl.triggerPrice).toBeCloseTo(2500.05 * 0.99, 6);
    await ticks.emit(S, 2440); // through the trigger AND the limit: triggered, unfilled
    expect(positionsRepo.getById(db, positionId)!.status).toBe("open");
    clock.t = T0 + 10_000;
    await wd.tick();
    clock.t = T0 + 16_000;
    await wd.tick();
    expect(paperOrdersRepo.getById(db, p.slOrderId!)!.limitPrice).toBeCloseTo(2440 * 0.998, 6);
    await ticks.emit(S, 2438); // ≥ the repriced limit 2,435.12
    const c = positionsRepo.getById(db, positionId)!;
    expect(c.status).toBe("closed");
    expect(db.query<{ exit_reason: string }, [number]>("SELECT exit_reason FROM positions WHERE id = ?").get(positionId)!.exit_reason).toBe("stop_loss");
    expect(lockoutRepo.listSymbols(db, "2026-12-01")).toContain(S);
  });
});
