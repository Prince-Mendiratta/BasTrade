// Batch K.1 — Reconciler per-mode isolation (TDD).
//
// The startup reconciler is the LIVE broker's reconciler (its `listOrders()` snapshot only
// covers Angel-side orders). Paper rows have order ids the live broker has never seen, so a
// reconciler that doesn't filter by `mode='live'` will force-close every paper position with
// `exit_reason='manual'` AND write the released capital + protect_failed P&L against the live
// `day_state` lane. That is a money-safety regression of the J.2 invariant
// ("paper P&L must never move live counters").
//
// This test seeds BOTH a live and a paper position and asserts that reconcile() touches ONLY
// the live row + live counters. The same shape is asserted for the `protect_failed` settlement
// path: a paper protect_failed row must NOT be settled by a SELL fill the live broker reports.

import { describe, it, expect, beforeEach, afterEach } from "bun:test";
import type { Database } from "bun:sqlite";
import { openDb } from "../../src/store/db.ts";
import { MockBroker } from "../../src/broker/mock.ts";
import {
  positionsRepo,
  dayStateRepo,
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

function seedSettings(db: Database, maxDailyLoss = 0): void {
  db.query(
    `INSERT INTO settings (id, kill_switch, max_open_positions, max_daily_loss, total_capital,
       trading_start, trading_end, webhook_secret, global_paper_mode, paper_total_capital)
     VALUES (1, 1, 5, ?, 1000000, '09:15', '15:15', 'shared-secret', 0, 500000)`,
  ).run(maxDailyLoss);
}

describe("reconciler per-mode isolation (K.1)", () => {
  let db: Database;
  let broker: MockBroker;

  beforeEach(() => {
    db = openDb(":memory:");
    broker = new MockBroker();
    seedSettings(db);
    dayStateRepo.ensureToday(db, TODAY);
  });

  afterEach(() => db.close());

  // ── reconcileOpen: paper rows are NEVER touched, NEVER move counters ────────────

  it("leaves paper open positions untouched while closing live open positions; only the live lane moves", async () => {
    // Live position — broker has no record (will be reconciled-closed manual).
    const liveId = positionsRepo.insertOpen(db, {
      symbol: "RELIANCE",
      qty: 10,
      entryPrice: 2500,
      slPrice: 2475,
      targetPrice: 2550,
      product: "MIS",
      openedAt: NOW_INTRADAY,
      entryOrderId: "ghost-live-entry",
      slOrderId: "ghost-live-sl",
      targetOrderId: "ghost-live-target",
      mode: "live",
    });
    // Paper position — its order ids are NOT in the live broker's order book; without the
    // K.1 mode filter the reconciler would (wrongly) close it as well.
    const paperId = positionsRepo.insertOpen(db, {
      symbol: "TCS",
      qty: 10,
      entryPrice: 3500,
      slPrice: 3465,
      targetPrice: 3570,
      product: "MIS",
      openedAt: NOW_INTRADAY,
      entryOrderId: "paper-tcs-entry",
      slOrderId: "paper-tcs-sl",
      targetOrderId: "paper-tcs-target",
      mode: "paper",
    });
    // Seed both lanes at the same starting capital so any leak is visible.
    dayStateRepo.update(db, TODAY, {
      deployedCapital: 25000,
      paperDeployedCapital: 35000,
    });

    await reconcileSettled({ broker, db, now: () => NOW_INTRADAY });

    // Live row closed manual; live capital released.
    const liveRow = db
      .query<{ status: string; exit_reason: string | null; closed_at: string | null }, [number]>(
        "SELECT status, exit_reason, closed_at FROM positions WHERE id = ?",
      )
      .get(liveId)!;
    expect(liveRow.status).toBe("closed");
    expect(liveRow.exit_reason).toBe("manual");

    // Paper row UNTOUCHED (still open, no exit_reason, no closed_at).
    const paperRow = db
      .query<{ status: string; exit_reason: string | null; closed_at: string | null }, [number]>(
        "SELECT status, exit_reason, closed_at FROM positions WHERE id = ?",
      )
      .get(paperId)!;
    expect(paperRow.status).toBe("open");
    expect(paperRow.exit_reason).toBeNull();
    expect(paperRow.closed_at).toBeNull();

    // Live deployedCapital freed (25000 → 0). Paper counters UNTOUCHED across the board.
    const day = dayStateRepo.get(db, TODAY)!;
    expect(day.deployedCapital).toBe(0);
    expect(day.paperDeployedCapital).toBe(35000);
    expect(day.paperRealizedPnl).toBe(0);
    expect(day.paperTradesCount).toBe(0);
    expect(day.paperHalted).toBe(false);
  });

  // ── settleProtectFailed: paper protect_failed rows are NEVER settled by live SELL fills ──

  it("settleProtectFailed only settles LIVE protect_failed rows; paper rows are untouched and paper P&L stays at zero", async () => {
    // A live SELL fill the broker reports (would settle a LIVE protect_failed row).
    const liveEntryId = await broker.placeMarketBuy("RELIANCE", 10, "MIS");
    await broker.markFilled(liveEntryId, 2500);
    const liveSellId = await broker.placeMarketSell("RELIANCE", 10, "MIS");
    await broker.markFilled(liveSellId, 2495);

    // A SELL fill on the SAME symbol + qty as the paper position. Without the mode filter
    // the reconciler would (wrongly) settle the paper row from this live fill.
    const stolenSellId = await broker.placeMarketSell("TCS", 10, "MIS");
    await broker.markFilled(stolenSellId, 3460);

    // Live protect_failed row — should be settled, pnl = (2495 - 2500) * 10 = -50.
    db.query(
      `INSERT INTO positions (symbol, qty, product, entry_price, entry_order_id, status, exit_reason, mode, opened_at, closed_at)
       VALUES ('RELIANCE', 10, 'MIS', 2500, ?, 'closed', 'protect_failed', 'live', ?, ?)`,
    ).run(liveEntryId, NOW_INTRADAY.toISOString(), NOW_INTRADAY.toISOString());
    const liveProtectFailedId = db
      .query<{ id: number }, []>("SELECT last_insert_rowid() AS id")
      .get()!.id;

    // Paper protect_failed row — must remain untouched (pnl stays NULL).
    db.query(
      `INSERT INTO positions (symbol, qty, product, entry_price, entry_order_id, status, exit_reason, mode, opened_at, closed_at)
       VALUES ('TCS', 10, 'MIS', 3500, 'paper-tcs-orphan', 'closed', 'protect_failed', 'paper', ?, ?)`,
    ).run(NOW_INTRADAY.toISOString(), NOW_INTRADAY.toISOString());
    const paperProtectFailedId = db
      .query<{ id: number }, []>("SELECT last_insert_rowid() AS id")
      .get()!.id;

    await reconcileSettled({ broker, db, now: () => NOW_INTRADAY });

    // Live row settled.
    const liveRow = db
      .query<{ pnl: number | null }, [number]>("SELECT pnl FROM positions WHERE id = ?")
      .get(liveProtectFailedId)!;
    expect(liveRow.pnl).toBe(-50);

    // Paper row UNTOUCHED (pnl still NULL).
    const paperRow = db
      .query<{ pnl: number | null }, [number]>("SELECT pnl FROM positions WHERE id = ?")
      .get(paperProtectFailedId)!;
    expect(paperRow.pnl).toBeNull();

    // Live realizedPnl moved; paperRealizedPnl unchanged. paperHalted untouched.
    const day = dayStateRepo.get(db, TODAY)!;
    expect(day.realizedPnl).toBe(-50);
    expect(day.paperRealizedPnl).toBe(0);
    expect(day.paperHalted).toBe(false);
  });

  it("paper PENDING positions are not closed by the reconciler even when their entry order is unknown to the live broker", async () => {
    const paperPendingId = positionsRepo.insertPending(db, {
      symbol: "TCS",
      qty: 10,
      product: "MIS",
      entryOrderId: "paper-pending-no-fill",
      slPct: 1,
      targetPct: 2,
      mode: "paper",
    });

    await reconcileSettled({ broker, db, now: () => NOW_INTRADAY });

    const row = db
      .query<{ status: string }, [number]>("SELECT status FROM positions WHERE id = ?")
      .get(paperPendingId)!;
    expect(row.status).toBe("pending");
  });
});
