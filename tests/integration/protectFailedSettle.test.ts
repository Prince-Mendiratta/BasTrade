// Review fix (Batch B) — protect_failed settlement must use the position's OWN flatten order.
// Written BEFORE the fix (TDD). Based on the reviewer's repro (/tmp/review-shorts/t/settle.test.ts).
//
// The bug: the reconciler matched "any complete order on the exit side, same symbol + qty,
// except this row's entry". With longs AND shorts on one symbol in a day, a morning SHORT's
// entry SELL looks exactly like an afternoon LONG's flatten SELL → the long was booked +₹1000
// instead of its real loss, inflating realised P&L and masking the daily-loss halt.
//
// The fix: OrderManager persists positions.flatten_order_id when it places the flatten; the
// reconciler settles by that id. Legacy rows (no id) fall back to the old match but EXCLUDE every
// order id referenced by ANY positions row (entry, sl, target, flatten).

import { describe, it, expect, beforeEach, afterEach } from "bun:test";
import type { Database } from "bun:sqlite";
import { openDb } from "../../src/store/db.ts";
import { MockBroker } from "../../src/broker/mock.ts";
import { OrderManager } from "../../src/execution/orderManager.ts";
import { reconcile } from "../../src/execution/reconciler.ts";
import { dayStateRepo } from "../../src/store/repositories.ts";

const NOW = new Date("2026-05-23T04:30:00.000Z");
const TODAY = "2026-05-23";

interface Row {
  id: number;
  side: string;
  exit_reason: string | null;
  entry_price: number | null;
  pnl: number | null;
  flatten_order_id: string | null;
}

describe("protect_failed settlement — by the position's own flatten order", () => {
  let db: Database;
  let b: MockBroker;
  let om: OrderManager;

  beforeEach(() => {
    db = openDb(":memory:");
    db.query(
      `INSERT INTO settings (id, kill_switch, max_open_positions, max_daily_loss, total_capital, trading_start, trading_end, webhook_secret, global_paper_mode)
       VALUES (1, 1, 5, 0, 1000000, '09:15', '15:15', 's', 0)`,
    ).run();
    dayStateRepo.ensureToday(db, TODAY);
    b = new MockBroker();
    b.setLtp("RELIANCE", 2500); // equity order-type swap: a warm LTP, as production always has (the limit_sll entry and flatten read it)
    om = new OrderManager(b, db, () => NOW);
    b.onOrderUpdate((u) => om.handleOrderUpdate(u));
  });
  afterEach(() => db.close());

  const rows = (): Row[] =>
    db.query<Row, []>("SELECT id, side, exit_reason, entry_price, pnl, flatten_order_id FROM positions ORDER BY id").all();
  const errors = (like: string): number =>
    db.query<{ n: number }, [string]>("SELECT COUNT(*) AS n FROM audit_log WHERE type='error' AND reason LIKE ?").get(`${like}%`)!.n;

  async function closedShortAt(entry: number, exit: number): Promise<void> {
    const s = await om.placeEntry({ symbol: "RELIANCE", side: "SELL", qty: 10, product: "MIS", slPct: 1, targetPct: 2 });
    await b.markFilled(s.entryOrderId, entry);
    const tgt = b.getOrders().find((o) => o.purpose === "target" && o.status === "OPEN")!;
    await b.markFilled(tgt.id, exit);
  }
  async function closedLongAt(entry: number, exit: number): Promise<void> {
    const l = await om.placeEntry({ symbol: "RELIANCE", side: "BUY", qty: 10, product: "MIS", slPct: 1, targetPct: 2 });
    await b.markFilled(l.entryOrderId, entry);
    const tgt = b.getOrders().find((o) => o.purpose === "target" && o.status === "OPEN")!;
    await b.markFilled(tgt.id, exit);
  }

  it("OrderManager persists flatten_order_id on the protect_failed row", async () => {
    const l = await om.placeEntry({ symbol: "RELIANCE", side: "BUY", qty: 10, product: "MIS", slPct: 1, targetPct: 2 });
    b.failNextStopLoss();
    await b.markFilled(l.entryOrderId, 2400);
    const flat = b.getOrders().find((o) => o.purpose === "flatten")!;
    expect(rows()[0]).toMatchObject({ exit_reason: "protect_failed", flatten_order_id: flat.id });
  });

  it("a failed flatten leaves flatten_order_id NULL (nothing was placed)", async () => {
    const l = await om.placeEntry({ symbol: "RELIANCE", side: "BUY", qty: 10, product: "MIS", slPct: 1, targetPct: 2 });
    b.failNextStopLoss();
    b.failNextFlatten();
    await b.markFilled(l.entryOrderId, 2400);
    expect(rows()[0]).toMatchObject({ exit_reason: "protect_failed", flatten_order_id: null });
  });

  it("morning SHORT closed, afternoon LONG protect_failed: settled from the LONG's own flatten SELL (not the short's entry SELL)", async () => {
    await closedShortAt(2500, 2450); // +500, its entry is a complete SELL of 10 @2500
    const l = await om.placeEntry({ symbol: "RELIANCE", side: "BUY", qty: 10, product: "MIS", slPct: 1, targetPct: 2 });
    b.failNextStopLoss();
    await b.markFilled(l.entryOrderId, 2400);
    const flat = b.getOrders().find((o) => o.purpose === "flatten")!;
    await b.markFilled(flat.id, 2390); // the real flatten price → −100

    await reconcile({ broker: b, db, now: () => NOW });

    const long = rows()[1]!;
    expect(long).toMatchObject({ side: "LONG", exit_reason: "protect_failed" });
    expect(long.pnl).toBe(-100);
    expect(dayStateRepo.get(db, TODAY)!.realizedPnl).toBe(500 - 100);
  });

  it("…and if the LONG's flatten has no fill price yet, it stays UNSETTLED (never borrows the short's SELL)", async () => {
    await closedShortAt(2500, 2450);
    const l = await om.placeEntry({ symbol: "RELIANCE", side: "BUY", qty: 10, product: "MIS", slPct: 1, targetPct: 2 });
    b.failNextStopLoss();
    await b.markFilled(l.entryOrderId, 2400); // mock flatten is complete but carries no avgPrice

    await reconcile({ broker: b, db, now: () => NOW });

    expect(rows()[1]!.pnl).toBeNull();
    expect(dayStateRepo.get(db, TODAY)!.realizedPnl).toBe(500);
    expect(errors("protect_failed_unsettled")).toBe(1);
  });

  it("morning LONG closed, afternoon SHORT protect_failed: settled from the SHORT's own flatten BUY (not the long's entry BUY)", async () => {
    await closedLongAt(2500, 2550); // +500, its entry is a complete BUY of 10 @2500
    const s = await om.placeEntry({ symbol: "RELIANCE", side: "SELL", qty: 10, product: "MIS", slPct: 1, targetPct: 2 });
    b.failNextStopLoss();
    await b.markFilled(s.entryOrderId, 2600);
    const flat = b.getOrders().find((o) => o.purpose === "flatten")!;
    expect(flat.side).toBe("BUY");
    await b.markFilled(flat.id, 2610); // bought back 10 higher → −100

    await reconcile({ broker: b, db, now: () => NOW });

    expect(rows()[1]!).toMatchObject({ side: "SHORT", pnl: -100 });
    expect(dayStateRepo.get(db, TODAY)!.realizedPnl).toBe(400);
  });

  it("legacy row (no flatten_order_id): the fallback skips EVERY order id referenced by any positions row", async () => {
    await closedShortAt(2500, 2450); // a tracked, complete SELL of 10 @2500 (the short's entry)
    // A legacy protect_failed LONG (pre-fix: no flatten id) whose untracked flatten SELL filled @2390.
    const entry = await b.placeMarketBuy("RELIANCE", 10, "MIS");
    await b.markFilled(entry, 2400);
    const legacyFlatten = await b.placeMarketSell("RELIANCE", 10, "MIS");
    await b.markFilled(legacyFlatten, 2390);
    db.query(
      `INSERT INTO positions (symbol, qty, product, entry_price, entry_order_id, status, exit_reason, side, opened_at, closed_at)
       VALUES ('RELIANCE', 10, 'MIS', 2400, ?, 'closed', 'protect_failed', 'LONG', ?, ?)`,
    ).run(entry, NOW.toISOString(), NOW.toISOString());

    await reconcile({ broker: b, db, now: () => NOW });

    const legacy = rows().find((r) => r.entry_price === 2400)!;
    expect(legacy.pnl).toBe(-100); // from the untracked flatten, NOT the short's tracked entry (+1000)
  });

  it("legacy fallback with ONLY tracked candidates stays unsettled", async () => {
    await closedShortAt(2500, 2450);
    db.query(
      `INSERT INTO positions (symbol, qty, product, entry_price, entry_order_id, status, exit_reason, side, opened_at, closed_at)
       VALUES ('RELIANCE', 10, 'MIS', 2400, 'gone', 'closed', 'protect_failed', 'LONG', ?, ?)`,
    ).run(NOW.toISOString(), NOW.toISOString());
    await reconcile({ broker: b, db, now: () => NOW });
    expect(rows().find((r) => r.entry_price === 2400)!.pnl).toBeNull();
    expect(errors("protect_failed_unsettled")).toBe(1);
  });
});
