// Task 1.7 — Exit lifecycle, OCO, stop-loss lockout, P&L (event-driven fills).
// Written BEFORE implementation (TDD: red → green).
//
// Drives the full position lifecycle through the OrderManager against MockBroker +
// in-memory sqlite, entirely event-driven (broker.markFilled pushes order updates):
//
//   • SL-fill path:    position closed (exit_reason=stop_loss), target order CANCELLED
//                      (OCO), symbol added to today's lockout, realized P&L applied,
//                      deployedCapital decremented.
//   • Target-fill path: closed (exit_reason=target), SL order CANCELLED, NO lockout,
//                      same deployedCapital/realizedPnl updates.
//   • OCO integrity:   exactly the OTHER side is cancelled, exactly once; a fill for an
//                      already-closed position is a safe no-op.
//   • Daily-loss halt: realized P&L breaching maxDailyLoss flips day_state.halted.
//   • Persisted protective prices == the broker-submitted (tick-rounded) prices.

import { describe, it, expect, beforeEach, afterEach } from "bun:test";
import type { Database } from "bun:sqlite";
import { openDb } from "../../src/store/db.ts";
import { MockBroker } from "../../src/broker/mock.ts";
import { OrderManager } from "../../src/execution/orderManager.ts";
import { dayStateRepo, lockoutRepo, settingsRepo } from "../../src/store/repositories.ts";
import type { OrderIntent } from "../../src/engine/types.ts";

const NOW = new Date("2026-05-23T04:30:00.000Z");
const TODAY = "2026-05-23";

const INTENT: OrderIntent = {
  symbol: "RELIANCE",
  side: "BUY",
  qty: 10,
  product: "MIS",
  slPct: 1, // SL = entry × 0.99
  targetPct: 2, // target = entry × 1.02
};

interface OrderIds {
  entryOrderId: string;
  slOrderId: string;
  targetOrderId: string;
}

describe("exit lifecycle / OCO / lockout / P&L", () => {
  let db: Database;
  let broker: MockBroker;
  let mgr: OrderManager;

  function seedSettings(maxDailyLoss = 0): void {
    db.query(
      `INSERT INTO settings (id, kill_switch, max_open_positions, max_daily_loss, total_capital, trading_start, trading_end, webhook_secret)
       VALUES (1, 1, 5, ?, 1000000, '09:15', '15:15', 'shared-secret')`,
    ).run(maxDailyLoss);
  }

  beforeEach(() => {
    db = openDb(":memory:");
    broker = new MockBroker();
    broker.setLtp("RELIANCE", 2500); broker.setLtp("TCS", 2500); // equity order-type swap: a warm LTP, as production always has (the limit_sll entry and flatten read it)
    mgr = new OrderManager(broker, db, () => NOW);
    broker.onOrderUpdate((u) => mgr.handleOrderUpdate(u));
    dayStateRepo.ensureToday(db, TODAY);
  });

  afterEach(() => db.close());

  /** Place an entry, fill it at `entry`, and return the three order ids. */
  async function openPosition(entry: number): Promise<OrderIds> {
    const { entryOrderId } = await mgr.placeEntry(INTENT);
    await broker.markFilled(entryOrderId, entry);
    const orders = broker.getOrders();
    const sl = orders.find((o) => o.type === "STOP_LOSS")!;
    const target = orders.find((o) => o.type === "TARGET")!;
    return { entryOrderId, slOrderId: sl.id, targetOrderId: target.id };
  }

  function positionRow(): {
    status: string;
    exit_reason: string | null;
    pnl: number | null;
    sl_price: number | null;
    target_price: number | null;
  } {
    return db
      .query<
        { status: string; exit_reason: string | null; pnl: number | null; sl_price: number | null; target_price: number | null },
        []
      >("SELECT status, exit_reason, pnl, sl_price, target_price FROM positions ORDER BY id DESC LIMIT 1")
      .get()!;
  }

  function orderStatus(id: string): string {
    return broker.getOrders().find((o) => o.id === id)!.status;
  }

  // ── Persisted protective prices == broker-submitted ──────────────────────────

  it("persists the broker-submitted (tick-rounded) SL/target prices, not raw float levels", async () => {
    seedSettings();
    // Use an entry where the raw SL/target are NOT exact (mock echoes, but values are exact
    // multiples here so this also reads cleanly): entry 2500 → SL 2475, target 2550.
    await openPosition(2500);
    const row = positionRow();
    // MockBroker echoes the price it was given (no tick); these match what was submitted.
    expect(row.sl_price).toBe(2475);
    expect(row.target_price).toBe(2550);
  });

  // ── Stop-loss fill path ──────────────────────────────────────────────────────

  it("stop-loss fill closes the position, cancels the target (OCO), adds the lockout, applies P&L + frees capital", async () => {
    seedSettings();
    const entry = 2500;
    const ids = await openPosition(entry);
    expect(dayStateRepo.get(db, TODAY)!.deployedCapital).toBe(25000); // 10 × 2500

    // SL triggers and fills at 2475.
    await broker.markFilled(ids.slOrderId, 2475);

    const row = positionRow();
    expect(row.status).toBe("closed");
    expect(row.exit_reason).toBe("stop_loss");
    // P&L = (2475 − 2500) × 10 = −250
    expect(row.pnl).toBe(-250);

    // OCO: the target order was cancelled (exactly once); the SL is FILLED.
    expect(orderStatus(ids.targetOrderId)).toBe("CANCELLED");
    expect(orderStatus(ids.slOrderId)).toBe("FILLED");

    // Stop-loss → symbol locked out for the day.
    expect(lockoutRepo.listSymbols(db, TODAY)).toContain("RELIANCE");

    // Day state: capital freed (25000 − 25000 = 0), realized P&L = −250.
    const day = dayStateRepo.get(db, TODAY)!;
    expect(day.deployedCapital).toBe(0);
    expect(day.realizedPnl).toBe(-250);
    expect(day.halted).toBe(false); // maxDailyLoss = 0 → never halts
  });

  // ── Target fill path ──────────────────────────────────────────────────────────

  it("target fill closes the position, cancels the SL, applies P&L + frees capital, and adds NO lockout", async () => {
    seedSettings();
    const entry = 2500;
    const ids = await openPosition(entry);

    // Target fills at 2550.
    await broker.markFilled(ids.targetOrderId, 2550);

    const row = positionRow();
    expect(row.status).toBe("closed");
    expect(row.exit_reason).toBe("target");
    // P&L = (2550 − 2500) × 10 = +500
    expect(row.pnl).toBe(500);

    // OCO: the SL order was cancelled; the target is FILLED.
    expect(orderStatus(ids.slOrderId)).toBe("CANCELLED");
    expect(orderStatus(ids.targetOrderId)).toBe("FILLED");

    // Target exit → NO lockout (re-entry allowed).
    expect(lockoutRepo.listSymbols(db, TODAY)).not.toContain("RELIANCE");

    const day = dayStateRepo.get(db, TODAY)!;
    expect(day.deployedCapital).toBe(0);
    expect(day.realizedPnl).toBe(500);
  });

  // ── OCO integrity: a fill on the already-closed sibling is a no-op ─────────────

  it("OCO: a late fill on the already-cancelled sibling does not corrupt state or double-count P&L", async () => {
    seedSettings();
    const ids = await openPosition(2500);
    await broker.markFilled(ids.targetOrderId, 2550); // target fills → SL cancelled

    const before = dayStateRepo.get(db, TODAY)!;
    // Now a stray late update arrives for the SL (which is CANCELLED): handler finds no OPEN
    // position for it → no-op. P&L must NOT change.
    await mgr.handleOrderUpdate({ orderId: ids.slOrderId, status: "FILLED", avgPrice: 2475 });

    const after = dayStateRepo.get(db, TODAY)!;
    expect(after.realizedPnl).toBe(before.realizedPnl);
    expect(after.deployedCapital).toBe(before.deployedCapital);
    // The position stays closed with the target exit reason.
    expect(positionRow().exit_reason).toBe("target");
  });

  // ── Daily-loss halt ─────────────────────────────────────────────────────────

  it("trips day_state.halted once cumulative realized loss breaches maxDailyLoss", async () => {
    seedSettings(200); // halt once realized P&L ≤ −200

    const ids = await openPosition(2500);
    // SL fill: P&L = −250, which breaches −200.
    await broker.markFilled(ids.slOrderId, 2475);

    const day = dayStateRepo.get(db, TODAY)!;
    expect(day.realizedPnl).toBe(-250);
    expect(day.halted).toBe(true);
  });

  it("does NOT halt when realized loss is within maxDailyLoss", async () => {
    seedSettings(1000); // halt only at ≤ −1000

    const ids = await openPosition(2500);
    await broker.markFilled(ids.slOrderId, 2475); // −250, well within −1000

    const day = dayStateRepo.get(db, TODAY)!;
    expect(day.realizedPnl).toBe(-250);
    expect(day.halted).toBe(false);
  });

  it("halt accumulates across positions: two small losses cross the threshold together", async () => {
    seedSettings(400); // halt at ≤ −400

    // First position: −250 loss.
    const ids1 = await openPosition(2500);
    await broker.markFilled(ids1.slOrderId, 2475);
    expect(dayStateRepo.get(db, TODAY)!.halted).toBe(false); // −250 > −400

    // Second position on a different symbol (RELIANCE is now locked out, but the OrderManager
    // exit path does not re-check the gauntlet — we drive a second open directly).
    const intent2: OrderIntent = { ...INTENT, symbol: "TCS" };
    const { entryOrderId } = await mgr.placeEntry(intent2);
    await broker.markFilled(entryOrderId, 2500);
    const tcsOrders = broker.getOrders().filter((o) => o.symbol === "TCS");
    const tcsSl = tcsOrders.find((o) => o.type === "STOP_LOSS")!;
    await broker.markFilled(tcsSl.id, 2475); // another −250 → cumulative −500 ≤ −400

    const day = dayStateRepo.get(db, TODAY)!;
    expect(day.realizedPnl).toBe(-500);
    expect(day.halted).toBe(true);
  });

  // ── deployedCapital math across the lifecycle ──────────────────────────────────

  it("deployedCapital is incremented by qty×entry on fill and decremented by the same on exit", async () => {
    seedSettings();
    expect(dayStateRepo.get(db, TODAY)!.deployedCapital).toBe(0);

    const ids = await openPosition(2480.5); // odd price → 10 × 2480.5 = 24805
    expect(dayStateRepo.get(db, TODAY)!.deployedCapital).toBe(24805);

    await broker.markFilled(ids.targetOrderId, 2530.11);
    // Freed by cost = entry×qty = 24805, back to 0.
    expect(dayStateRepo.get(db, TODAY)!.deployedCapital).toBe(0);
  });
});
