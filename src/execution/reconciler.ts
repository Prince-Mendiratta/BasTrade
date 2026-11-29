// Startup reconciler (design-spec §13 hardening, NFR "reconcile against Angel One on startup").
//
// Read+repair only — the broker is the source of truth. The reconciler NEVER places or
// cancels orders here; it brings the DB view in line with what the broker actually reports.
// (A periodic timer is a follow-up; v1 runs this once on boot.)
//
// Three behaviours, all atomic per row + audited:
//
//   1. OPEN-gone-from-broker. For each `open` DB position whose entry/sl/target order ids the
//      broker no longer has live (e.g. Angel's ~3:20 PM RMS squared us off, or the user
//      cancelled externally, or this is a restart-orphan), close the row and free its capital.
//      `exit_reason = 'eod'` if the wall clock is in/after settings.tradingEnd, otherwise
//      `'manual'`. P&L is unknown without a fill — left NULL and audited.
//
//   2. PENDING-gone-from-broker. For each `pending` DB position whose entry order is in a
//      terminal non-fill state (cancelled / rejected) at the broker, close `unfilled`. If the
//      broker has no record of the entry order at all (vanished), close `manual` (we cannot
//      prove it ever filled — handleOrderUpdate would have handled a `complete` already).
//
//   3. `protect_failed` settlement. For each closed `protect_failed` row with `pnl IS NULL`,
//      settle from the row's OWN flatten order (positions.flatten_order_id): once the broker
//      reports it complete with an avgPrice, persist the side-signed P&L. Legacy rows without
//      an id fall back to scanning for an exit-side order on the same symbol + qty (a SELL for
//      a LONG, a BUY for a SHORT) that NO positions row references (entry/sl/target/flatten) —
//      so another position's look-alike order can never settle this one. Persist `pnl` on the
//      row, add it to today's realizedPnl, re-check the daily-loss halt. If no match, leave
//      the row alone and write a loud audit error.
//
// All money mutations go through one tx per row (mirrors orderManager.ts policy C2) so a
// partial repair cannot leak capital or skew P&L.

import type { Database } from "bun:sqlite";
import type { Broker, BrokerOrder } from "../broker/types.ts";
import { exitOrderSide, realizedPnl } from "../engine/side.ts";
import type { PositionSide } from "../engine/types.ts";
import {
  positionsRepo,
  dayStateRepo,
  settingsRepo,
  auditRepo,
  ordersRepo,
  type ExitReason,
} from "../store/repositories.ts";
import { getTracer, type TraceRecorder, type TraceAttrs } from "../observability/trace.ts";
import { runWithTrace } from "../observability/traceContext.ts";

export interface ReconcileDeps {
  broker: Broker;
  db: Database;
  /** Injected clock so the EOD-vs-manual reason is deterministic in tests. */
  now: () => Date;
  /** v2 Batch A — repairs are marked on the repaired position's trace. Defaults to the global. */
  tracer?: TraceRecorder;
}

/**
 * v2 Batch A — mark `reconcile.repair` on the row's trace (if it has one) and run `audit`
 * inside that trace so the repair's audit row carries the trace id too.
 */
function traced(tracer: TraceRecorder, traceId: string | null, attrs: TraceAttrs, audit: () => void): void {
  if (!traceId) {
    audit();
    return;
  }
  const t = tracer.resume(traceId);
  t.mark("reconcile.repair", attrs);
  runWithTrace(t, audit);
}

/** Internal row shape for the open/pending sweep — only the fields the reconciler needs. */
interface OpenRow {
  id: number;
  symbol: string;
  qty: number;
  entry_price: number | null;
  entry_order_id: string | null;
  sl_order_id: string | null;
  target_order_id: string | null;
  opened_at: string | null;
  status: "open" | "pending";
  trace_id: string | null;
}

interface ProtectFailedRow {
  id: number;
  symbol: string;
  qty: number;
  entry_price: number | null;
  entry_order_id: string | null;
  side: string;
  flatten_order_id: string | null;
  trace_id: string | null;
}

/**
 * Sync the DB's position/order view with the broker's actual state. Safe to call multiple
 * times: idempotent — already-closed rows are skipped, already-settled protect_failed rows
 * are skipped, no orders are ever placed or cancelled.
 */
export async function reconcile(deps: ReconcileDeps): Promise<void> {
  const { broker, db, now } = deps;
  const tracer = deps.tracer ?? getTracer();

  // Pull the broker snapshot once. listOrders is rate-limited (1/s) — we use it 0-1 times here.
  // listOpenPositions is informational for now (the order-book is enough to decide whether a
  // tracked order id is still live); kept for future use / observability.
  const brokerOrders = await broker.listOrders();
  const byOrderId = new Map<string, BrokerOrder>();
  for (const o of brokerOrders) byOrderId.set(o.orderId, o);

  const today = now().toISOString().slice(0, 10);
  const settings = settingsRepo.get(db);
  const wallClockIst = istHHMM(now());
  // EOD test: in/after the configured trading_end → "eod" reason; else "manual".
  const isAfterClose = wallClockIst >= settings.tradingEnd;

  // ── 1+2: open/pending sweep ────────────────────────────────────────────────

  // Batch K.1 — filter to mode='live' at the SQL level. The reconciler IS the live broker's
  // reconciler (its byOrderId snapshot is the live order book only), so paper rows would
  // otherwise always look "gone from broker" and get force-closed with exit_reason='manual'
  // — violating the J.2 paper/live isolation invariant and writing released capital + P&L
  // against the live day_state lane. Do NOT remove this predicate.
  const liveRows = db
    .query<OpenRow, []>(
      "SELECT id, symbol, qty, entry_price, entry_order_id, sl_order_id, target_order_id, opened_at, status, trace_id FROM positions WHERE status IN ('open','pending') AND mode='live'",
    )
    .all();

  for (const row of liveRows) {
    if (row.status === "open") {
      reconcileOpen(db, byOrderId, row, today, isAfterClose, tracer);
    } else {
      reconcilePending(db, byOrderId, row, today, tracer);
    }
  }

  // ── 3: protect_failed settlement ───────────────────────────────────────────

  // Batch K.1 — same per-mode isolation rule as the open/pending sweep above. The flatten
  // SELL fill we scan for lives in the LIVE broker's order book; a paper protect_failed row
  // must NEVER be settled against a coincidental live SELL fill on the same symbol+qty.
  // Do NOT remove this predicate.
  const unsettled = db
    .query<ProtectFailedRow, []>(
      "SELECT id, symbol, qty, entry_price, entry_order_id, side, flatten_order_id, trace_id FROM positions WHERE status='closed' AND exit_reason='protect_failed' AND pnl IS NULL AND mode='live'",
    )
    .all();

  if (unsettled.length > 0) {
    // Every order id ANY positions row owns — the legacy fallback must never pick one of these.
    const tracked = trackedOrderIds(db);
    for (const row of unsettled) {
      settleProtectFailed(db, brokerOrders, byOrderId, tracked, row, today, settings.maxDailyLoss, tracer);
    }
  }
}

/**
 * An open DB row is reconciled by checking whether any of its tracked protective orders are
 * still live at the broker. If ALL are gone/terminal AND the broker no longer holds a position
 * for the symbol, we close the row. We are conservative: if the broker still reports a live
 * working order for any of the ids, we leave the row alone (the broker is the source of truth).
 */
function reconcileOpen(
  db: Database,
  byOrderId: Map<string, BrokerOrder>,
  row: OpenRow,
  today: string,
  isAfterClose: boolean,
  tracer: TraceRecorder,
): void {
  const stillLive = [row.entry_order_id, row.sl_order_id, row.target_order_id].some((id) => {
    if (!id) return false;
    const o = byOrderId.get(id);
    return o ? o.status === "open" : false;
  });
  if (stillLive) return; // some protective leg still active — broker is the source of truth.

  const exitReason: ExitReason = isAfterClose ? "eod" : "manual";
  const cost = (row.entry_price ?? 0) * row.qty;
  const closedAt = new Date().toISOString();

  db.transaction(() => {
    // Use the typed close API; pnl is unknown without a fill record → null.
    db.query(
      "UPDATE positions SET status='closed', exit_reason=?, pnl=NULL, closed_at=? WHERE id=? AND status='open'",
    ).run(exitReason, closedAt, row.id);
    const day = dayStateRepo.ensureToday(db, today);
    if (cost > 0) {
      dayStateRepo.update(db, today, {
        deployedCapital: Math.max(0, day.deployedCapital - cost),
      });
    }
  })();

  traced(tracer, row.trace_id, { positionId: row.id, kind: "open_gone_from_broker", exitReason }, () =>
    auditRepo.append(
      db,
      "order",
      JSON.stringify({ positionId: row.id, symbol: row.symbol, qty: row.qty, exitReason }),
      "RECONCILE",
      `open_gone_from_broker:${exitReason}`,
    ),
  );
}

/**
 * A pending DB row's entry order has not yet filled (otherwise handleOrderUpdate would have
 * promoted it). If the broker reports the entry as cancelled/rejected, close `unfilled`. If
 * the broker has no record at all, close `manual`. A still-"open" entry order means the fill
 * may still arrive → leave the row alone.
 */
function reconcilePending(
  db: Database,
  byOrderId: Map<string, BrokerOrder>,
  row: OpenRow,
  today: string,
  tracer: TraceRecorder,
): void {
  if (!row.entry_order_id) {
    // Wave 2 R1a — a write-ahead row whose entry intent is still in flight ('intent') or
    // unresolved ('unknown') legitimately has no order id yet. It is the order manager's (and the
    // R1b supervisor's) to resolve by ordertag — leave it alone, quietly.
    if (ordersRepo.entryInFlight(db, row.id)) return;
    // A pending row with no entry order id is a corrupt write — shout and skip.
    auditRepo.append(
      db,
      "error",
      JSON.stringify({ positionId: row.id, symbol: row.symbol }),
      null,
      "pending_missing_entry_order_id",
    );
    return;
  }
  const o = byOrderId.get(row.entry_order_id);
  if (o && o.status === "open") return; // entry still live → fill may yet arrive
  if (o && o.status === "complete") return; // race: the fill update has been/is being handled

  const exitReason: ExitReason = !o ? "manual" : "unfilled";
  const closedAt = new Date().toISOString();

  db.transaction(() => {
    db.query(
      "UPDATE positions SET status='closed', exit_reason=?, pnl=NULL, closed_at=? WHERE id=? AND status='pending'",
    ).run(exitReason, closedAt, row.id);
    // pending rows have no entry_price → no capital was deployed → nothing to free.
    dayStateRepo.ensureToday(db, today);
  })();

  traced(tracer, row.trace_id, { positionId: row.id, kind: "pending_gone_from_broker", exitReason }, () =>
    auditRepo.append(
      db,
      "order",
      JSON.stringify({ positionId: row.id, symbol: row.symbol, qty: row.qty, exitReason }),
      "RECONCILE",
      `pending_gone_from_broker:${exitReason}`,
    ),
  );
}

/** Every order id referenced by any positions row (entry, stop, target, flatten), any status. */
function trackedOrderIds(db: Database): Set<string> {
  const rows = db
    .query<
      { e: string | null; s: string | null; t: string | null; f: string | null },
      []
    >("SELECT entry_order_id AS e, sl_order_id AS s, target_order_id AS t, flatten_order_id AS f FROM positions")
    .all();
  const ids = new Set<string>();
  for (const r of rows) for (const id of [r.e, r.s, r.t, r.f]) if (id) ids.add(id);
  return ids;
}

const hasUsablePrice = (o: BrokerOrder): boolean =>
  o.status === "complete" && o.avgPrice !== undefined && Number.isFinite(o.avgPrice) && o.avgPrice > 0;

/**
 * Settle a protect_failed row from its flatten fill.
 *   • Row has flatten_order_id → use exactly that order; until the broker reports it complete
 *     with an avgPrice the row stays unsettled (audited). Never borrows another order.
 *   • Legacy row (no id) → the exit-side order (SELL for a LONG, BUY for a SHORT) on the same
 *     symbol + qty, complete with an avgPrice, that NO positions row references.
 * If found, persist the side-signed pnl and update realizedPnl + halt-recheck; else audit and
 * leave the row's pnl null (the operator/trade book has the truth).
 */
function settleProtectFailed(
  db: Database,
  orders: readonly BrokerOrder[],
  byOrderId: ReadonlyMap<string, BrokerOrder>,
  tracked: ReadonlySet<string>,
  row: ProtectFailedRow,
  today: string,
  maxDailyLoss: number,
  tracer: TraceRecorder,
): void {
  if (row.entry_price === null) {
    auditRepo.append(
      db,
      "error",
      JSON.stringify({ positionId: row.id, symbol: row.symbol }),
      null,
      "protect_failed_unsettled:no_entry_price",
    );
    return;
  }

  const side: PositionSide = row.side === "SHORT" ? "SHORT" : "LONG";
  const flattenSide = exitOrderSide(side);
  let sellFill: BrokerOrder | undefined;
  if (row.flatten_order_id) {
    const own = byOrderId.get(row.flatten_order_id);
    sellFill = own && hasUsablePrice(own) ? own : undefined;
  } else {
    sellFill = orders.find(
      (o) =>
        o.side === flattenSide &&
        !tracked.has(o.orderId) &&
        o.symbol === row.symbol &&
        o.qty === row.qty &&
        hasUsablePrice(o),
    );
  }

  if (!sellFill || sellFill.avgPrice === undefined) {
    auditRepo.append(
      db,
      "error",
      JSON.stringify({ positionId: row.id, symbol: row.symbol, qty: row.qty, flattenOrderId: row.flatten_order_id }),
      null,
      row.flatten_order_id
        ? "protect_failed_unsettled:flatten_not_filled"
        : "protect_failed_unsettled:no_matching_sell",
    );
    return;
  }

  const pnl = realizedPnl(side, row.entry_price, sellFill.avgPrice, row.qty);

  db.transaction(() => {
    db.query("UPDATE positions SET pnl = ? WHERE id = ? AND pnl IS NULL").run(pnl, row.id);
    const day = dayStateRepo.ensureToday(db, today);
    const newRealizedPnl = day.realizedPnl + pnl;
    const halted = day.halted || (maxDailyLoss > 0 && newRealizedPnl <= -maxDailyLoss);
    dayStateRepo.update(db, today, { realizedPnl: newRealizedPnl, halted });
  })();

  traced(tracer, row.trace_id, { positionId: row.id, kind: "protect_failed_settled", pnl }, () =>
    auditRepo.append(
      db,
      "order",
      JSON.stringify({ positionId: row.id, symbol: row.symbol, pnl, exitFill: sellFill.avgPrice }),
      "RECONCILE",
      "protect_failed_settled",
    ),
  );
}

/** Current wall-clock time in IST as "HH:MM" — IST is UTC+5:30, no DST. */
function istHHMM(now: Date): string {
  const ist = new Date(now.getTime() + 5.5 * 60 * 60 * 1000);
  const hh = String(ist.getUTCHours()).padStart(2, "0");
  const mm = String(ist.getUTCMinutes()).padStart(2, "0");
  return `${hh}:${mm}`;
}
