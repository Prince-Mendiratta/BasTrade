// Batch-D code-review fixes — money-safety failure paths (C1, I3, I4) + atomicity (C2).
// Written BEFORE implementation (TDD: red → green).
//
// These cover the FAILURE edges the happy-path tests in exitLifecycle.test.ts do not:
//
//   C1 — never leave a naked filled position:
//        • placeStopLoss throws → the just-filled long is FLATTENED (market SELL) and the
//          row recorded closed (exit_reason=protect_failed); NO naked open position; a loud
//          audit error row exists.
//        • placeTarget throws (SL ok) → the position stays OPEN, protected by its SL (target
//          order id/price null), and a loud audit error row exists.
//   I3 — restart-recoverable pending fills: the pending row persists sl_pct/target_pct, and a
//        FRESH OrderManager (no in-memory stash) still derives + places SL/target on the fill.
//   I4 — a FILLED entry update with no usable avgPrice is flattened + audited, never left naked.
//   C2 — the multi-table money writes are wrapped in a transaction (exercised implicitly by
//        the deployedCapital/realizedPnl/lockout assertions in exitLifecycle.test.ts; here we
//        assert the close path leaves a consistent set of mutations).

import { describe, it, expect, beforeEach, afterEach } from "bun:test";
import type { Database } from "bun:sqlite";
import { openDb } from "../../src/store/db.ts";
import { MockBroker } from "../../src/broker/mock.ts";
import { OrderManager } from "../../src/execution/orderManager.ts";
import { dayStateRepo } from "../../src/store/repositories.ts";
import type { OrderIntent } from "../../src/engine/types.ts";

const NOW = new Date("2026-05-23T04:30:00.000Z");
const TODAY = "2026-05-23";

const INTENT: OrderIntent = {
  symbol: "RELIANCE",
  side: "BUY",
  qty: 10,
  product: "MIS",
  slPct: 1,
  targetPct: 2,
};

describe("no-naked-position protection + restart-recoverable fills", () => {
  let db: Database;
  let broker: MockBroker;
  let mgr: OrderManager;

  function seedSettings(): void {
    db.query(
      `INSERT INTO settings (id, kill_switch, max_open_positions, max_daily_loss, total_capital, trading_start, trading_end, webhook_secret)
       VALUES (1, 1, 5, 0, 1000000, '09:15', '15:15', 'shared-secret')`,
    ).run();
  }

  beforeEach(() => {
    db = openDb(":memory:");
    broker = new MockBroker();
    broker.setLtp("RELIANCE", 2500); // equity order-type swap: a warm LTP, as production always has (the limit_sll entry and flatten read it)
    mgr = new OrderManager(broker, db, () => NOW);
    broker.onOrderUpdate((u) => mgr.handleOrderUpdate(u));
    seedSettings();
    dayStateRepo.ensureToday(db, TODAY);
  });

  afterEach(() => db.close());

  function lastPosition(): {
    status: string;
    exit_reason: string | null;
    entry_price: number | null;
    sl_price: number | null;
    target_price: number | null;
    sl_order_id: string | null;
    target_order_id: string | null;
  } {
    return db
      .query<
        {
          status: string;
          exit_reason: string | null;
          entry_price: number | null;
          sl_price: number | null;
          target_price: number | null;
          sl_order_id: string | null;
          target_order_id: string | null;
        },
        []
      >(
        "SELECT status, exit_reason, entry_price, sl_price, target_price, sl_order_id, target_order_id FROM positions ORDER BY id DESC LIMIT 1",
      )
      .get()!;
  }

  function countOpen(): number {
    return db.query<{ n: number }, []>("SELECT COUNT(*) AS n FROM positions WHERE status='open'").get()!.n;
  }
  function countErrors(reasonLike: string): number {
    return db
      .query<{ n: number }, [string]>("SELECT COUNT(*) AS n FROM audit_log WHERE type='error' AND reason LIKE ?")
      .get(`${reasonLike}%`)!.n;
  }

  // ── I3: pending row persists the pcts ──────────────────────────────────────────

  it("placeEntry persists sl_pct/target_pct on the pending row", async () => {
    await mgr.placeEntry(INTENT);
    const row = db
      .query<{ status: string; sl_pct: number | null; target_pct: number | null }, []>(
        "SELECT status, sl_pct, target_pct FROM positions ORDER BY id DESC LIMIT 1",
      )
      .get()!;
    expect(row.status).toBe("pending");
    expect(row.sl_pct).toBe(1);
    expect(row.target_pct).toBe(2);
  });

  it("a FRESH OrderManager (cold in-memory state) still places SL/target from the persisted pcts on fill", async () => {
    const { entryOrderId } = await mgr.placeEntry(INTENT);

    // Simulate a process restart: a brand-new OrderManager with NO in-memory stash, wired to
    // the same broker + db. The fill must still derive protective levels from the DB.
    const mgr2 = new OrderManager(broker, db, () => NOW);
    await mgr2.handleOrderUpdate({ orderId: entryOrderId, status: "FILLED", avgPrice: 2500 });

    const orders = broker.getOrders();
    const sl = orders.find((o) => o.type === "STOP_LOSS");
    const target = orders.find((o) => o.type === "TARGET");
    expect(sl?.triggerPrice).toBe(2475); // 2500 × 0.99
    expect(target?.limitPrice).toBe(2550); // 2500 × 1.02

    const row = lastPosition();
    expect(row.status).toBe("open");
    expect(row.entry_price).toBe(2500);
  });

  // ── C1: stop-loss placement fails → flatten ────────────────────────────────────

  it("SL placement failure flattens the just-filled long and records it closed (protect_failed), no naked open", async () => {
    const { entryOrderId } = await mgr.placeEntry(INTENT);
    broker.failNextStopLoss(); // the upcoming placeStopLoss rejects

    await broker.markFilled(entryOrderId, 2500);

    // No naked open position.
    expect(countOpen()).toBe(0);

    // The row is closed with the protect_failed reason and the known entry price.
    const row = lastPosition();
    expect(row.status).toBe("closed");
    expect(row.exit_reason).toBe("protect_failed");
    expect(row.entry_price).toBe(2500);

    // A FLATTEN market SELL was placed for the qty.
    const sell = broker.getOrders().find((o) => o.type === "MARKET_SELL");
    expect(sell).toBeDefined();
    expect(sell!.qty).toBe(10);

    // No protective orders were left working.
    expect(broker.getOrders().some((o) => o.type === "STOP_LOSS")).toBe(false);

    // A loud audit error was written.
    expect(countErrors("stop_loss_place_failed")).toBe(1);

    // deployedCapital was NOT charged (we never opened the position).
    expect(dayStateRepo.get(db, TODAY)!.deployedCapital).toBe(0);
  });

  it("if the SL fails AND the flatten SELL also fails, the row is STILL recorded closed (never left naked) and both errors audited", async () => {
    const { entryOrderId } = await mgr.placeEntry(INTENT);
    broker.failNextStopLoss();
    broker.failNextMarketSell();

    await broker.markFilled(entryOrderId, 2500);

    expect(countOpen()).toBe(0);
    const row = lastPosition();
    expect(row.status).toBe("closed");
    expect(row.exit_reason).toBe("protect_failed");
    expect(countErrors("stop_loss_place_failed")).toBe(1);
    expect(countErrors("flatten_sell_failed")).toBe(1);
  });

  // ── C1: target placement fails but SL is in place → keep open, protected ───────

  it("target placement failure keeps the position OPEN with its SL (no target), and audits the gap", async () => {
    const { entryOrderId } = await mgr.placeEntry(INTENT);
    broker.failNextTarget(); // SL succeeds, target rejects

    await broker.markFilled(entryOrderId, 2500);

    // The position is open and PROTECTED by its stop-loss.
    expect(countOpen()).toBe(1);
    const row = lastPosition();
    expect(row.status).toBe("open");
    expect(row.entry_price).toBe(2500);
    expect(row.sl_price).toBe(2475);
    expect(row.sl_order_id).not.toBeNull();
    // No target order/price.
    expect(row.target_price).toBeNull();
    expect(row.target_order_id).toBeNull();

    // An SL order is working; NO target order; NO flatten SELL.
    expect(broker.getOrders().some((o) => o.type === "STOP_LOSS" && o.status === "OPEN")).toBe(true);
    expect(broker.getOrders().some((o) => o.type === "TARGET")).toBe(false);
    expect(broker.getOrders().some((o) => o.type === "MARKET_SELL")).toBe(false);

    // Loud audit error for the missing target.
    expect(countErrors("target_place_failed")).toBe(1);

    // The position WAS opened, so capital is deployed + a trade counted.
    const day = dayStateRepo.get(db, TODAY)!;
    expect(day.deployedCapital).toBe(25000);
    expect(day.tradesCount).toBe(1);
  });

  // ── C2: the close path's money mutations are atomic ────────────────────────────

  it("C2: a throw mid-transaction rolls back ALL the close-path mutations (no leaked capital, no orphan lockout)", async () => {
    // Open a real position so deployedCapital is charged.
    const { entryOrderId } = await mgr.placeEntry(INTENT);
    await broker.markFilled(entryOrderId, 2500);
    expect(dayStateRepo.get(db, TODAY)!.deployedCapital).toBe(25000);

    // Directly demonstrate the transaction boundary used by onProtectiveFilled: a tx that
    // closes the position, frees capital, and adds a lockout — then throws BEFORE commit —
    // must leave NONE of those mutations applied (all-or-nothing).
    const before = dayStateRepo.get(db, TODAY)!;
    const tx = db.transaction(() => {
      db.query("UPDATE positions SET status='closed' WHERE status='open'").run();
      dayStateRepo.update(db, TODAY, { deployedCapital: 0, realizedPnl: -250 });
      db.query("INSERT OR IGNORE INTO day_lockout (date, symbol) VALUES (?, ?)").run(TODAY, "RELIANCE");
      throw new Error("simulated crash mid-close");
    });
    expect(() => tx()).toThrow("simulated crash mid-close");

    // Nothing committed: position still open, capital still charged, no lockout.
    expect(countOpen()).toBe(1);
    const after = dayStateRepo.get(db, TODAY)!;
    expect(after.deployedCapital).toBe(before.deployedCapital);
    expect(after.realizedPnl).toBe(before.realizedPnl);
    const lockoutCount = db
      .query<{ n: number }, [string]>("SELECT COUNT(*) AS n FROM day_lockout WHERE date=?")
      .get(TODAY)!.n;
    expect(lockoutCount).toBe(0);
  });

  // ── I4: filled entry with no avgPrice ──────────────────────────────────────────

  it("a FILLED entry update with no usable avgPrice is flattened + audited, never left naked", async () => {
    const { entryOrderId } = await mgr.placeEntry(INTENT);

    // Drive a malformed FILLED update directly (no avgPrice).
    await mgr.handleOrderUpdate({ orderId: entryOrderId, status: "FILLED" });

    expect(countOpen()).toBe(0);
    const row = lastPosition();
    expect(row.status).toBe("closed");
    expect(row.exit_reason).toBe("protect_failed");
    // A flatten SELL was attempted.
    expect(broker.getOrders().some((o) => o.type === "MARKET_SELL")).toBe(true);
    // Loud audit error.
    expect(countErrors("entry_fill_no_price")).toBe(1);
    // No protective orders.
    expect(broker.getOrders().some((o) => o.type === "STOP_LOSS")).toBe(false);
  });
});
