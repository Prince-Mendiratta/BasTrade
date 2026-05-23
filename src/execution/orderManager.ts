// OrderManager — the position lifecycle / OCO heart of the system.
//
// (see docs/specs/design-spec.md §4 component 4 + §7 step 14: MARKET BUY → on fill F →
// SL-M at F·(1−sl%) and LIMIT target at F·(1+target%) as an OCO pair; on a stop-loss exit
// lock the symbol out for the day, a target exit does not; track day P&L + deployed capital.)
//
// ── Event-driven fills (Task 1.7) ────────────────────────────────────────────────────
// The old design faked the fill synchronously at the warm LTP. That is gone. Now:
//
//   placeEntry(intent)          → places the MARKET BUY and persists a `pending` position
//                                 row (crash-safe: carries the entry order id so a restart
//                                 can reconcile — Task 1.11). Returns the entry order id.
//   handleOrderUpdate(update)   → the SINGLE event sink. The broker pushes order updates
//                                 (MockBroker.markFilled in tests; the WSOrderUpdates feed
//                                 in production — Task 1.12) via Broker.onOrderUpdate, which
//                                 the webhook wires to this handler. On a FILLED update we
//                                 dispatch by which order it was:
//                                   • a pending ENTRY  → open the position (real avgPrice as
//                                     entry_price), place protective SL + target, bump
//                                     deployedCapital + tradesCount.
//                                   • an open SL/target → close the position, cancel the OCO
//                                     sibling, realise P&L, (SL only) add the day-lockout,
//                                     decrement deployedCapital, add P&L, maybe halt the day.
//
// Money-critical paths (P&L, lockout, halt, deployedCapital) all live here and are
// well-tested in tests/integration/exitLifecycle.test.ts.
//
// Persistence + snake_case mapping go through the repositories (the one place row-mapping
// lives). The pure decision engine (decide) is untouched.

import type { Database } from "bun:sqlite";
import type { Broker, OrderId, OrderUpdate } from "../broker/types.ts";
import type { OrderIntent } from "../engine/types.ts";
import {
  positionsRepo,
  dayStateRepo,
  lockoutRepo,
  settingsRepo,
} from "../store/repositories.ts";

export interface PlaceEntryResult {
  entryOrderId: OrderId;
  /** The id of the persisted `pending` positions row. */
  positionId: number;
}

export class OrderManager {
  constructor(
    private readonly broker: Broker,
    private readonly db: Database,
    /** Injected clock so opened_at/closed_at and the dated day_state/lockout are deterministic. */
    private readonly now: () => Date = () => new Date(),
  ) {}

  /**
   * Place the MARKET BUY entry and persist a `pending` position row. The actual fill (and
   * the protective-order placement that depends on the fill price) arrives later via
   * handleOrderUpdate. Returns the entry order id + the pending row id.
   */
  async placeEntry(intent: OrderIntent): Promise<PlaceEntryResult> {
    const entryOrderId = await this.broker.placeMarketBuy(
      intent.symbol,
      intent.qty,
      intent.product,
    );

    // Persist the pending position FIRST so a crash between here and the fill leaves a
    // reconcilable record (entry order id + status=pending). The row only needs identity
    // now; SL/target are computed from the REAL fill price in onEntryFilled, using the
    // protective percentages stashed in-memory below (keyed by entry order id).
    const positionId = positionsRepo.insertPending(this.db, {
      symbol: intent.symbol,
      qty: intent.qty,
      product: intent.product,
      entryOrderId,
    });

    // Stash the protective percentages for this entry so the fill handler (which only sees
    // an order id) can derive SL/target from the actual fill price. Kept in-memory keyed by
    // order id; on a restart the reconciler re-derives from symbol config (Task 1.11).
    this.pendingPctByEntryOrderId.set(entryOrderId, {
      slPct: intent.slPct,
      targetPct: intent.targetPct,
    });

    return { entryOrderId, positionId };
  }

  /** slPct/targetPct carried from placeEntry → the entry-fill handler (in-memory only). */
  private readonly pendingPctByEntryOrderId = new Map<
    OrderId,
    { slPct: number; targetPct: number }
  >();

  /**
   * The single order-update sink (wire to Broker.onOrderUpdate). Only FILLED updates do
   * work; OPEN/CANCELLED/REJECTED are ignored. Dispatches a fill to the entry handler or
   * the exit handler based on which order the id belongs to. A fill for an order we no
   * longer track (already-handled, unknown) is a safe no-op — this keeps OCO idempotent.
   */
  async handleOrderUpdate(update: OrderUpdate): Promise<void> {
    if (update.status !== "FILLED") return;
    const fillPrice = update.avgPrice;
    if (fillPrice === undefined || !Number.isFinite(fillPrice)) {
      // A FILLED with no usable price is unactionable; reconciliation handles it (1.11).
      return;
    }

    // Is this the fill of a pending ENTRY order?
    const byEntry = positionsRepo.getByEntryOrderId(this.db, update.orderId);
    if (byEntry && byEntry.status === "pending") {
      await this.onEntryFilled(byEntry.id, update.orderId, fillPrice);
      return;
    }

    // Otherwise it may be a protective (SL/target) fill on an OPEN position.
    const byProtective = positionsRepo.getOpenByProtectiveOrderId(this.db, update.orderId);
    if (byProtective) {
      await this.onProtectiveFilled(byProtective, update.orderId, fillPrice);
      return;
    }

    // No match → already closed / unknown order → no-op (OCO + idempotency safe).
  }

  /**
   * Entry fill: place protective SL + target derived from the ACTUAL fill price, promote the
   * pending row to `open` with the broker-submitted (tick-rounded) protective prices, and
   * bump today's deployedCapital + tradesCount.
   */
  private async onEntryFilled(
    positionId: number,
    entryOrderId: OrderId,
    fillPrice: number,
  ): Promise<void> {
    const pos = positionsRepo.getByEntryOrderId(this.db, entryOrderId);
    if (!pos || pos.status !== "pending") return; // double-fire guard

    const pct = this.pendingPctByEntryOrderId.get(entryOrderId);
    if (!pct) {
      // Should not happen within a process lifetime; without the percentages we cannot
      // derive protective levels here. Reconciliation (1.11) recovers from symbol config.
      return;
    }

    const slLevel = fillPrice * (1 - pct.slPct / 100);
    const targetLevel = fillPrice * (1 + pct.targetPct / 100);

    // The broker rounds to the symbol's tick before submission and tells us the price it
    // actually holds. Persist THAT (not the raw level) so the DB matches the live order.
    const sl = await this.broker.placeStopLoss(pos.symbol, pos.qty, slLevel, pos.product);
    const target = await this.broker.placeTarget(
      pos.symbol,
      pos.qty,
      targetLevel,
      pos.product,
    );

    positionsRepo.promoteToOpen(this.db, positionId, {
      entryPrice: fillPrice,
      slPrice: sl.price,
      targetPrice: target.price,
      slOrderId: sl.orderId,
      targetOrderId: target.orderId,
      openedAt: this.now(),
    });

    // Capital deployed = qty × actual entry price; one more trade taken today.
    const today = this.today();
    const day = dayStateRepo.ensureToday(this.db, today);
    dayStateRepo.update(this.db, today, {
      deployedCapital: day.deployedCapital + pos.qty * fillPrice,
      tradesCount: day.tradesCount + 1,
    });

    this.pendingPctByEntryOrderId.delete(entryOrderId);
  }

  /**
   * Protective (SL or target) fill: close the position, cancel the OCO sibling exactly once,
   * realise P&L = (exitFill − entry)·qty, free the deployed capital, add the P&L to the day,
   * lock the symbol out for the day on a STOP-LOSS exit only, and halt the day if the
   * realised loss breaches maxDailyLoss.
   */
  private async onProtectiveFilled(
    pos: ReturnType<typeof positionsRepo.getOpenByProtectiveOrderId>,
    filledOrderId: OrderId,
    exitFill: number,
  ): Promise<void> {
    if (!pos) return;
    if (pos.entryPrice === null) return; // an open row must have an entry price; corrupt → bail

    const isStopLoss = filledOrderId === pos.slOrderId;
    const exitReason = isStopLoss ? "stop_loss" : "target";
    const siblingOrderId = isStopLoss ? pos.targetOrderId : pos.slOrderId;

    const pnl = (exitFill - pos.entryPrice) * pos.qty;
    const closedAt = this.now();

    // 1. Close the position row (status → closed, exit_reason, pnl, closed_at).
    positionsRepo.close(this.db, pos.id, exitReason, pnl, closedAt);

    // 2. OCO: cancel the sibling protective order. Guard against the rare race where the
    //    sibling is already gone (also-filled / already-cancelled) — MockBroker throws on a
    //    non-OPEN cancel, the live adapter may too, so swallow it. The position is already
    //    closed, so a failed cancel cannot corrupt our state.
    if (siblingOrderId) {
      try {
        await this.broker.cancelOrder(siblingOrderId);
      } catch {
        // sibling already terminal — nothing to do.
      }
    }

    // 3. Day-state: free the capital this position had deployed, add the realised P&L.
    const today = this.today();
    const day = dayStateRepo.ensureToday(this.db, today);
    const cost = pos.entryPrice * pos.qty;
    const newRealizedPnl = day.realizedPnl + pnl;
    // maxDailyLoss>0 and the cumulative loss reaching/breaching it halts new entries.
    const settings = settingsRepo.get(this.db);
    const halted =
      day.halted ||
      (settings.maxDailyLoss > 0 && newRealizedPnl <= -settings.maxDailyLoss);
    dayStateRepo.update(this.db, today, {
      deployedCapital: day.deployedCapital - cost,
      realizedPnl: newRealizedPnl,
      halted,
    });

    // 4. Re-entry lockout — stop-loss exits only (a target exit may re-enter, §6).
    if (isStopLoss) {
      lockoutRepo.add(this.db, today, pos.symbol);
    }
  }

  /** Today's date (YYYY-MM-DD) from the injected clock. */
  private today(): string {
    return this.now().toISOString().slice(0, 10);
  }
}
