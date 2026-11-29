// Task 1.11 — Startup reconciler. Written BEFORE implementation (TDD: red → green).
//
// On boot (and exposable later for a periodic timer) the reconciler syncs the DB view of
// positions/orders against the broker's actual state. Read+repair only — it does NOT cancel
// or place orders, since the live broker is the source of truth.
//
// HERMETIC: MockBroker + in-memory sqlite. Tests stage DB rows that disagree with the mock's
// listOrders()/listOpenPositions() snapshot, run reconcile(deps), and assert the corrections:
//   • open-gone-from-broker  → closed (eod after market close, else manual); capital freed; audit.
//   • pending-gone-from-broker → closed `unfilled` (cancelled/rejected) or `manual` (vanished); audit.
//   • protect_failed (null pnl) settlement: derive realized P&L from the broker's flatten SELL
//     fill, persist pnl on the row, add to realizedPnl, re-check halt.
//
// NO orders are cancelled/placed by the reconciler — assertion: broker.getOrders() does not gain
// any new MARKET_BUY/SELL/SL/TARGET rows across the reconcile call.

import { describe, it, expect, beforeEach, afterEach } from "bun:test";
import type { Database } from "bun:sqlite";
import { openDb } from "../../src/store/db.ts";
import { MockBroker } from "../../src/broker/mock.ts";
import {
  positionsRepo,
  dayStateRepo,
  settingsRepo,
} from "../../src/store/repositories.ts";
import { reconcile } from "../../src/execution/reconciler.ts";

/**
 * R1 review 2 (C1): the supervisor closes a row the broker is flat on only on a SECOND
 * consecutive flat pass. These v1 scenarios inspect the converged state, so run two passes (the
 * second a second later) with no freshness grace (their rows were written "now").
 */
async function reconcileSettled(d: { broker: Parameters<typeof reconcile>[0]["broker"]; db: Parameters<typeof reconcile>[0]["db"]; now: () => Date }): Promise<void> {
  await reconcile({ ...d, supervisor: { inFlightGraceMs: 0 } });
  const t = d.now().getTime() + 1000;
  await reconcile({ ...d, now: () => new Date(t), supervisor: { inFlightGraceMs: 0 } });
}


const TODAY = "2026-05-23";
// 10:00 IST (UTC 04:30) — inside trading hours; "manual" is the expected reason for open-gone.
const NOW_INTRADAY = new Date("2026-05-23T04:30:00.000Z");
// 15:30 IST (UTC 10:00) — past Angel's 3:20 PM RMS square-off; "eod" is the expected reason.
const NOW_AFTER_CLOSE = new Date("2026-05-23T10:00:00.000Z");

function seedSettings(db: Database, maxDailyLoss = 0): void {
  db.query(
    `INSERT INTO settings (id, kill_switch, max_open_positions, max_daily_loss, total_capital, trading_start, trading_end, webhook_secret)
     VALUES (1, 1, 5, ?, 1000000, '09:15', '15:15', 'shared-secret')`,
  ).run(maxDailyLoss);
}

function countErrors(db: Database, reasonLike: string): number {
  return db
    .query<{ n: number }, [string]>(
      "SELECT COUNT(*) AS n FROM audit_log WHERE type='error' AND reason LIKE ?",
    )
    .get(`${reasonLike}%`)!.n;
}

function countOrderAudits(db: Database, decision: string): number {
  return db
    .query<{ n: number }, [string]>(
      "SELECT COUNT(*) AS n FROM audit_log WHERE type='order' AND decision = ?",
    )
    .get(decision)!.n;
}

describe("reconciler", () => {
  let db: Database;
  let broker: MockBroker;

  beforeEach(() => {
    db = openDb(":memory:");
    broker = new MockBroker();
    seedSettings(db);
    dayStateRepo.ensureToday(db, TODAY);
  });

  afterEach(() => db.close());

  // ── open-gone-from-broker ──────────────────────────────────────────────────

  it("reconciles an OPEN DB position whose protective orders no longer exist at the broker (intraday → manual)", async () => {
    // Seed: an open position with entry/sl/target order ids the broker has NEVER seen (e.g.
    // squared-off externally by Angel's RMS, or restart-orphan).
    const positionId = positionsRepo.insertOpen(db, {
      symbol: "RELIANCE",
      qty: 10,
      entryPrice: 2500,
      slPrice: 2475,
      targetPrice: 2550,
      product: "MIS",
      openedAt: NOW_INTRADAY,
      entryOrderId: "ghost-entry",
      slOrderId: "ghost-sl",
      targetOrderId: "ghost-target",
    });
    dayStateRepo.update(db, TODAY, { deployedCapital: 25000, tradesCount: 1 });

    const beforeOrders = broker.getOrders().length;
    await reconcileSettled({ broker, db, now: () => NOW_INTRADAY });

    // Position closed, exit_reason=manual (inside trading hours), capital freed.
    const row = db
      .query<{ status: string; exit_reason: string | null; pnl: number | null }, [number]>(
        "SELECT status, exit_reason, pnl FROM positions WHERE id = ?",
      )
      .get(positionId)!;
    expect(row.status).toBe("closed");
    expect(row.exit_reason).toBe("manual");
    // P&L is unknown (no broker fill record) → null, audited.
    expect(row.pnl).toBeNull();

    const day = dayStateRepo.get(db, TODAY)!;
    expect(day.deployedCapital).toBe(0);

    // Audit row recorded.
    expect(countOrderAudits(db, "RECONCILE")).toBeGreaterThanOrEqual(1);

    // NO new orders were placed/cancelled by the reconciler.
    expect(broker.getOrders().length).toBe(beforeOrders);
  });

  it("reconciles an OPEN DB position with EOD reason when the clock is past market close", async () => {
    const positionId = positionsRepo.insertOpen(db, {
      symbol: "RELIANCE",
      qty: 10,
      entryPrice: 2500,
      slPrice: 2475,
      targetPrice: 2550,
      product: "MIS",
      openedAt: NOW_AFTER_CLOSE,
      entryOrderId: "ghost-entry-2",
      slOrderId: "ghost-sl-2",
      targetOrderId: "ghost-target-2",
    });
    dayStateRepo.update(db, TODAY, { deployedCapital: 25000 });

    await reconcileSettled({ broker, db, now: () => NOW_AFTER_CLOSE });

    const row = db
      .query<{ status: string; exit_reason: string | null }, [number]>(
        "SELECT status, exit_reason FROM positions WHERE id = ?",
      )
      .get(positionId)!;
    expect(row.status).toBe("closed");
    expect(row.exit_reason).toBe("eod");
    expect(dayStateRepo.get(db, TODAY)!.deployedCapital).toBe(0);
  });

  it("does NOT close an OPEN position whose protective orders are still live at the broker", async () => {
    // Place a live SL at the broker so its order id exists in broker.getOrders() as OPEN.
    const sl = await broker.placeStopLoss("RELIANCE", 10, 2475, "MIS");
    const target = await broker.placeTarget("RELIANCE", 10, 2550, "MIS");
    const entryId = await broker.placeMarketBuy("RELIANCE", 10, "MIS");
    await broker.markFilled(entryId, 2500); // entry FILLED; sl/target stay OPEN

    const positionId = positionsRepo.insertOpen(db, {
      symbol: "RELIANCE",
      qty: 10,
      entryPrice: 2500,
      slPrice: 2475,
      targetPrice: 2550,
      product: "MIS",
      openedAt: NOW_INTRADAY,
      entryOrderId: entryId,
      slOrderId: sl.orderId,
      targetOrderId: target.orderId,
    });
    dayStateRepo.update(db, TODAY, { deployedCapital: 25000 });
    // R1b — the supervisor also checks the broker still HOLDS the position (it closes rows the
    // broker is flat on, cancelling their legs). The mock's synthesised net book only counts
    // working entries, so state the premise — the broker holds the filled 10 — explicitly.
    broker.setNetPositions([{ symbol: "RELIANCE", qty: 10, product: "MIS" }]);

    await reconcileSettled({ broker, db, now: () => NOW_INTRADAY });

    const row = db
      .query<{ status: string }, [number]>("SELECT status FROM positions WHERE id = ?")
      .get(positionId)!;
    expect(row.status).toBe("open"); // untouched; both protective orders still live
    expect(dayStateRepo.get(db, TODAY)!.deployedCapital).toBe(25000);
  });

  // ── pending-gone-from-broker ───────────────────────────────────────────────

  it("reconciles a PENDING DB position whose entry order was cancelled before fill", async () => {
    // Place + cancel an entry order: the broker reports it CANCELLED (terminal, not complete).
    const entryId = await broker.placeMarketBuy("RELIANCE", 10, "MIS");
    await broker.cancelOrder(entryId);

    const positionId = positionsRepo.insertPending(db, {
      symbol: "RELIANCE",
      qty: 10,
      product: "MIS",
      entryOrderId: entryId,
      slPct: 1,
      targetPct: 2,
    });

    await reconcileSettled({ broker, db, now: () => NOW_INTRADAY });

    const row = db
      .query<{ status: string; exit_reason: string | null }, [number]>(
        "SELECT status, exit_reason FROM positions WHERE id = ?",
      )
      .get(positionId)!;
    expect(row.status).toBe("closed");
    expect(row.exit_reason).toBe("unfilled");
    // No naked open / pending rows.
    expect(
      db.query<{ n: number }, []>("SELECT COUNT(*) AS n FROM positions WHERE status IN ('open','pending')").get()!.n,
    ).toBe(0);
    expect(countOrderAudits(db, "RECONCILE")).toBeGreaterThanOrEqual(1);
  });

  it("reconciles a PENDING DB position whose entry order vanished entirely from the broker (restart-orphan)", async () => {
    const positionId = positionsRepo.insertPending(db, {
      symbol: "RELIANCE",
      qty: 10,
      product: "MIS",
      entryOrderId: "ghost-entry-restart-orphan",
      slPct: 1,
      targetPct: 2,
    });

    await reconcileSettled({ broker, db, now: () => NOW_INTRADAY });

    const row = db
      .query<{ status: string; exit_reason: string | null }, [number]>(
        "SELECT status, exit_reason FROM positions WHERE id = ?",
      )
      .get(positionId)!;
    expect(row.status).toBe("closed");
    // Vanished entry (broker has no record) → exit_reason=manual (we cannot prove it ever filled).
    expect(row.exit_reason).toBe("manual");
  });

  it("does NOT close a PENDING position whose entry order is still OPEN at the broker", async () => {
    const entryId = await broker.placeMarketBuy("RELIANCE", 10, "MIS"); // status=OPEN, no fill yet
    const positionId = positionsRepo.insertPending(db, {
      symbol: "RELIANCE",
      qty: 10,
      product: "MIS",
      entryOrderId: entryId,
      slPct: 1,
      targetPct: 2,
    });

    await reconcileSettled({ broker, db, now: () => NOW_INTRADAY });

    const row = db
      .query<{ status: string }, [number]>("SELECT status FROM positions WHERE id = ?")
      .get(positionId)!;
    expect(row.status).toBe("pending"); // untouched
  });

  // ── protect_failed settlement ──────────────────────────────────────────────

  it("settles a protect_failed row (null pnl) using the broker's flatten SELL fill price", async () => {
    // Stage history: entry filled at 2500, SL placement failed → flatten SELL placed at the
    // broker (mock fills it immediately) at some price (we'll use markFilled to set it).
    const entryId = await broker.placeMarketBuy("RELIANCE", 10, "MIS");
    await broker.markFilled(entryId, 2500);
    const sellId = await broker.placeMarketSell("RELIANCE", 10, "MIS");
    // MockBroker.placeMarketSell auto-fills at status=FILLED but with no fillPrice. Set it.
    await broker.markFilled(sellId, 2495);

    // The DB row mirrors what flatten() would write: closed, protect_failed, entry_price=2500, pnl=null.
    db.query(
      `INSERT INTO positions (symbol, qty, product, entry_price, entry_order_id, status, exit_reason, opened_at, closed_at)
       VALUES ('RELIANCE', 10, 'MIS', 2500, ?, 'closed', 'protect_failed', ?, ?)`,
    ).run(entryId, NOW_INTRADAY.toISOString(), NOW_INTRADAY.toISOString());
    const positionId = db
      .query<{ id: number }, []>("SELECT last_insert_rowid() AS id")
      .get()!.id;

    await reconcileSettled({ broker, db, now: () => NOW_INTRADAY });

    const row = db
      .query<{ pnl: number | null }, [number]>("SELECT pnl FROM positions WHERE id = ?")
      .get(positionId)!;
    // P&L = (2495 − 2500) × 10 = −50, persisted on the row.
    expect(row.pnl).toBe(-50);

    // realizedPnl applied.
    expect(dayStateRepo.get(db, TODAY)!.realizedPnl).toBe(-50);
  });

  it("settles a protect_failed row and trips the daily-loss halt when the slippage breaches the threshold", async () => {
    db.close();
    db = openDb(":memory:");
    seedSettings(db, 30); // halt at ≤ −30
    dayStateRepo.ensureToday(db, TODAY);

    const entryId = await broker.placeMarketBuy("RELIANCE", 10, "MIS");
    await broker.markFilled(entryId, 2500);
    const sellId = await broker.placeMarketSell("RELIANCE", 10, "MIS");
    await broker.markFilled(sellId, 2495); // −50 slippage

    db.query(
      `INSERT INTO positions (symbol, qty, product, entry_price, entry_order_id, status, exit_reason, opened_at, closed_at)
       VALUES ('RELIANCE', 10, 'MIS', 2500, ?, 'closed', 'protect_failed', ?, ?)`,
    ).run(entryId, NOW_INTRADAY.toISOString(), NOW_INTRADAY.toISOString());

    await reconcileSettled({ broker, db, now: () => NOW_INTRADAY });

    const day = dayStateRepo.get(db, TODAY)!;
    expect(day.realizedPnl).toBe(-50);
    expect(day.halted).toBe(true);
  });

  it("leaves a protect_failed row's pnl null + audits when no matching SELL fill is found at the broker", async () => {
    db.query(
      `INSERT INTO positions (symbol, qty, product, entry_price, entry_order_id, status, exit_reason, opened_at, closed_at)
       VALUES ('SBIN', 5, 'MIS', 700, 'lost-entry', 'closed', 'protect_failed', ?, ?)`,
    ).run(NOW_INTRADAY.toISOString(), NOW_INTRADAY.toISOString());
    const positionId = db
      .query<{ id: number }, []>("SELECT last_insert_rowid() AS id")
      .get()!.id;

    await reconcile({ broker, db, now: () => NOW_INTRADAY }); // one pass (settlement has no 2-pass rule)

    const row = db
      .query<{ pnl: number | null }, [number]>("SELECT pnl FROM positions WHERE id = ?")
      .get(positionId)!;
    expect(row.pnl).toBeNull(); // no fill found → unchanged
    // A loud audit error explains why this row remains unsettled.
    expect(countErrors(db, "protect_failed_unsettled")).toBe(1);
    // realizedPnl untouched.
    expect(dayStateRepo.get(db, TODAY)!.realizedPnl).toBe(0);
  });

  it("does not double-settle an already-settled protect_failed row on a re-run", async () => {
    const entryId = await broker.placeMarketBuy("RELIANCE", 10, "MIS");
    await broker.markFilled(entryId, 2500);
    const sellId = await broker.placeMarketSell("RELIANCE", 10, "MIS");
    await broker.markFilled(sellId, 2495);

    db.query(
      `INSERT INTO positions (symbol, qty, product, entry_price, entry_order_id, status, exit_reason, opened_at, closed_at)
       VALUES ('RELIANCE', 10, 'MIS', 2500, ?, 'closed', 'protect_failed', ?, ?)`,
    ).run(entryId, NOW_INTRADAY.toISOString(), NOW_INTRADAY.toISOString());

    await reconcileSettled({ broker, db, now: () => NOW_INTRADAY });
    const after1 = dayStateRepo.get(db, TODAY)!.realizedPnl;
    expect(after1).toBe(-50);

    // Second run: the row's pnl is already set → no further adjustment to realizedPnl.
    await reconcileSettled({ broker, db, now: () => NOW_INTRADAY });
    expect(dayStateRepo.get(db, TODAY)!.realizedPnl).toBe(after1);
  });

  // ── general invariants ────────────────────────────────────────────────────

  it("is a no-op on a fresh DB (no positions, no errors, no orders placed)", async () => {
    const beforeOrders = broker.getOrders().length;
    await reconcileSettled({ broker, db, now: () => NOW_INTRADAY });
    expect(broker.getOrders().length).toBe(beforeOrders);
    // No error audit rows generated.
    expect(countErrors(db, "")).toBe(0);
  });

  it("never places or cancels orders during reconciliation", async () => {
    // Stage a mess: open-orphan + pending-orphan + protect_failed.
    positionsRepo.insertOpen(db, {
      symbol: "RELIANCE",
      qty: 10,
      entryPrice: 2500,
      slPrice: 2475,
      targetPrice: 2550,
      product: "MIS",
      openedAt: NOW_INTRADAY,
      entryOrderId: "ghost-e",
      slOrderId: "ghost-s",
      targetOrderId: "ghost-t",
    });
    positionsRepo.insertPending(db, {
      symbol: "INFY",
      qty: 5,
      product: "MIS",
      entryOrderId: "ghost-pending",
      slPct: 1,
      targetPct: 2,
    });

    const beforeIds = new Set(broker.getOrders().map((o) => o.id));
    await reconcileSettled({ broker, db, now: () => NOW_INTRADAY });
    const afterIds = new Set(broker.getOrders().map((o) => o.id));
    // The set of broker order ids is unchanged (no placements, no cancellations of new ids).
    expect([...afterIds]).toEqual([...beforeIds]);
  });

  it("uses settings.tradingEnd to pick the EOD vs MANUAL reason boundary", async () => {
    // Configure a non-default end time and an "after-close" wall clock just past it.
    db.query("UPDATE settings SET trading_end = '14:00' WHERE id = 1").run();
    settingsRepo.get(db); // sanity: settings parse fine

    // 14:05 IST = 08:35 UTC → past the configured 14:00 close.
    const past = new Date("2026-05-23T08:35:00.000Z");

    positionsRepo.insertOpen(db, {
      symbol: "RELIANCE",
      qty: 10,
      entryPrice: 2500,
      slPrice: 2475,
      targetPrice: 2550,
      product: "MIS",
      openedAt: past,
      entryOrderId: "ghost-e2",
      slOrderId: "ghost-s2",
      targetOrderId: "ghost-t2",
    });

    await reconcileSettled({ broker, db, now: () => past });
    const row = db
      .query<{ exit_reason: string | null }, []>(
        "SELECT exit_reason FROM positions ORDER BY id DESC LIMIT 1",
      )
      .get()!;
    expect(row.exit_reason).toBe("eod");
  });

});
