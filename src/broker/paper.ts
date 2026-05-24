// PaperBroker — simulates orders against a real LTP feed.
//
// Implements the Broker port. Reads the SAME LtpSource the live system uses (we share the
// live WebSocket feed; paper doesn't subscribe its own). Every paper order is persisted to
// paper_orders so a restart can resume tracking in-flight ones. On every LTP tick the broker
// iterates open paper orders for that symbol and fills any whose trigger/limit has been
// crossed; fills emit OrderUpdate FILLED via the same onOrderUpdate seam AngelBroker uses
// (so OrderManager.handleOrderUpdate runs unchanged for paper).
//
// ── Slippage model ──────────────────────────────────────────────────────────────────────
// Configurable per-symbol "adverse tick offset" (default ₹0.05 = one tick). Adverse meaning
// "worse than the bare price for the trader", to discourage strategies that ignore execution
// cost. Multiplied by the symbol's tick size at fill time.
//   MARKET BUY            avgPrice = ltp + tickSize * slippageTicks
//   MARKET SELL           avgPrice = ltp − tickSize * slippageTicks
//   STOPLOSS_MARKET SELL  avgPrice = trigger − tickSize * slippageTicks
//   LIMIT SELL (target)   avgPrice = limit + tickSize * slippageTicks
//
// ── EOD square-off ──────────────────────────────────────────────────────────────────────
// runEodSquareOff(now) is called by the reconciler loop (Task I.4 wiring); when the wall
// clock is at or past settings.trading_end, every still-open paper MIS order is force-filled
// at the current LTP (no slippage applied — EOD is at LTP for parity with Angel's MIS auto-
// square-off). The fill emits OrderUpdate FILLED so OrderManager closes the position with
// exit_reason='eod' (the protective-fill handler maps an SL/target order to its position).
//
// ── Restart durability ──────────────────────────────────────────────────────────────────
// All in-flight orders live in paper_orders. A fresh PaperBroker against the same DB
// continues to fill them on the next tick.

import { randomUUID } from "crypto";
import type { Database } from "bun:sqlite";
import type {
  Broker,
  BrokerOrder,
  BrokerOrderStatus,
  BrokerPosition,
  OrderId,
  OrderUpdate,
  OrderUpdateHandler,
  ProtectiveOrderResult,
  TickSource,
} from "./types.ts";
import type { Product } from "../engine/types.ts";
import {
  paperOrdersRepo,
  settingsRepo,
  type PaperOrderRecord,
} from "../store/repositories.ts";

export interface PaperBrokerDeps {
  db: Database;
  /** The same warm tick feed live trading uses — PaperBroker subscribes to it. */
  ltpSource: TickSource;
  /**
   * Per-symbol adverse tick offset (in TICKS — multiplied by tickSizeFor(symbol) at
   * fill time). Default 1 tick.
   */
  slippageTicksFor: (symbol: string) => number;
  /** Per-symbol tick size in rupees. */
  tickSizeFor: (symbol: string) => number;
  /** Injected clock — defaults to () => new Date(). */
  now?: () => Date;
}

export class PaperBroker implements Broker {
  private readonly db: Database;
  private ltpSource: TickSource;
  private readonly slippageTicksFor: (symbol: string) => number;
  private readonly tickSizeFor: (symbol: string) => number;
  private readonly now: () => Date;
  private readonly orderUpdateHandlers: OrderUpdateHandler[] = [];
  private unsubscribeTick: () => void;

  constructor(deps: PaperBrokerDeps) {
    this.db = deps.db;
    this.ltpSource = deps.ltpSource;
    this.slippageTicksFor = deps.slippageTicksFor;
    this.tickSizeFor = deps.tickSizeFor;
    this.now = deps.now ?? (() => new Date());

    // Subscribe to ticks. The handler is async (it awaits each order-update fan-out so
    // tests can await a single tick → fill chain deterministically), but onTick callers
    // are not expected to await; the handler's returned promise resolves out-of-band.
    this.unsubscribeTick = this.ltpSource.onTick((symbol, price) => this.onTick(symbol, price));
  }

  /**
   * Swap the TickSource. Production wires this AFTER POST /api/session has minted the
   * daily WS feed (the same upgrade AngelBroker does via setLtpSource): the PaperBroker
   * boots with a null source that throws on getLtp and never emits ticks, and is later
   * upgraded to a real LtpFeed. Safe to call multiple times (e.g. session refresh).
   */
  setLtpSource(src: TickSource): void {
    this.unsubscribeTick();
    this.ltpSource = src;
    this.unsubscribeTick = this.ltpSource.onTick((symbol, price) => this.onTick(symbol, price));
  }

  // ── Broker port: place ────────────────────────────────────────────────────

  async placeMarketBuy(symbol: string, qty: number, product: Product): Promise<OrderId> {
    const id = this.allocateId();
    paperOrdersRepo.insert(this.db, {
      id,
      symbol,
      side: "BUY",
      qty,
      type: "MARKET",
      product,
      triggerPrice: null,
      limitPrice: null,
      placedAt: this.now(),
    });
    return id;
  }

  async placeMarketSell(symbol: string, qty: number, product: Product): Promise<OrderId> {
    const id = this.allocateId();
    paperOrdersRepo.insert(this.db, {
      id,
      symbol,
      side: "SELL",
      qty,
      type: "MARKET",
      product,
      triggerPrice: null,
      limitPrice: null,
      placedAt: this.now(),
    });
    return id;
  }

  async placeStopLoss(
    symbol: string,
    qty: number,
    triggerPrice: number,
    product: Product,
  ): Promise<ProtectiveOrderResult> {
    const id = this.allocateId();
    paperOrdersRepo.insert(this.db, {
      id,
      symbol,
      side: "SELL",
      qty,
      type: "STOPLOSS_MARKET",
      product,
      triggerPrice,
      limitPrice: null,
      placedAt: this.now(),
    });
    return { orderId: id, price: triggerPrice };
  }

  async placeTarget(
    symbol: string,
    qty: number,
    limitPrice: number,
    product: Product,
  ): Promise<ProtectiveOrderResult> {
    const id = this.allocateId();
    paperOrdersRepo.insert(this.db, {
      id,
      symbol,
      side: "SELL",
      qty,
      type: "LIMIT",
      product,
      triggerPrice: null,
      limitPrice,
      placedAt: this.now(),
    });
    return { orderId: id, price: limitPrice };
  }

  async cancelOrder(orderId: OrderId): Promise<void> {
    // Idempotent: markCancelled is a no-op on a row already cancelled / complete / unknown.
    paperOrdersRepo.markCancelled(this.db, orderId);
  }

  // ── Broker port: read ─────────────────────────────────────────────────────

  getLtp(symbol: string): number {
    return this.ltpSource.getLtp(symbol);
  }

  /**
   * The paper-broker's view of open BUY positions. We derive this from the `positions`
   * table (rows with mode='paper' AND status='open') so the per-mode RoutingBroker merge
   * shows paper and live positions side by side. Pending paper rows are NOT positions yet.
   */
  async listOpenPositions(): Promise<BrokerPosition[]> {
    interface Row {
      symbol: string;
      qty: number;
      product: string;
    }
    const rows = this.db
      .query<Row, []>(
        "SELECT symbol, qty, product FROM positions WHERE status = 'open' AND mode = 'paper' ORDER BY id",
      )
      .all();
    return rows.map((r) => ({ symbol: r.symbol, qty: r.qty, product: r.product as Product }));
  }

  /** Map paper_orders to the normalised BrokerOrder shape, status mapped identically to AngelBroker. */
  async listOrders(): Promise<BrokerOrder[]> {
    const rows = paperOrdersRepo.listAll(this.db);
    return rows.map((o) => {
      const status: BrokerOrderStatus =
        o.status === "complete" ? "complete" : o.status === "cancelled" ? "cancelled" : "open";
      const out: BrokerOrder = {
        orderId: o.id,
        symbol: o.symbol,
        qty: o.qty,
        side: o.side,
        status,
      };
      if (o.fillPrice !== null) out.avgPrice = o.fillPrice;
      return out;
    });
  }

  onOrderUpdate(handler: OrderUpdateHandler): () => void {
    this.orderUpdateHandlers.push(handler);
    return () => {
      const i = this.orderUpdateHandlers.indexOf(handler);
      if (i >= 0) this.orderUpdateHandlers.splice(i, 1);
    };
  }

  /**
   * Mirror of AngelBroker.emitOrderUpdate — the single fan-out point so live and paper
   * paths share the same handler contract. Awaits subscribers (for tests that drive a
   * tick → fill → handle chain synchronously).
   */
  async emitOrderUpdate(update: OrderUpdate): Promise<void> {
    for (const handler of [...this.orderUpdateHandlers]) {
      await handler(update);
    }
  }

  // ── Fill engine: tick → fill ──────────────────────────────────────────────

  /**
   * Driven by every incoming LTP tick. Iterates open paper orders for that symbol and
   * fills any whose trigger/limit the new LTP has crossed. The transition open→complete
   * runs under a one-shot guard (UPDATE ... WHERE status='open'), so a tick that arrives
   * after we already filled an order does NOT re-emit.
   */
  private async onTick(symbol: string, price: number): Promise<void> {
    const open = paperOrdersRepo.listOpen(this.db, symbol);
    for (const order of open) {
      const fillPrice = this.crossingFillPrice(order, price);
      if (fillPrice === null) continue;
      await this.executeFill(order, fillPrice);
    }
  }

  /**
   * Returns the fill price (with slippage applied) if `price` crosses `order`, or null if
   * it does not. The cross conditions are:
   *   MARKET (BUY or SELL): any tick crosses (it fills immediately on the next tick).
   *   STOPLOSS_MARKET SELL: ltp ≤ trigger (stop on a long).
   *   LIMIT SELL (target):   ltp ≥ limit  (target on a long).
   */
  private crossingFillPrice(order: PaperOrderRecord, price: number): number | null {
    const tickSize = this.tickSizeFor(order.symbol);
    const slippage = this.slippageTicksFor(order.symbol) * tickSize;
    if (order.type === "MARKET") {
      return order.side === "BUY" ? price + slippage : price - slippage;
    }
    if (order.type === "STOPLOSS_MARKET") {
      if (order.triggerPrice === null) return null; // corrupt row — skip
      if (price <= order.triggerPrice) return order.triggerPrice - slippage;
      return null;
    }
    if (order.type === "LIMIT") {
      if (order.limitPrice === null) return null;
      // Long-only v1: target is a SELL LIMIT. Fills when LTP ≥ limit.
      if (price >= order.limitPrice) return order.limitPrice + slippage;
      return null;
    }
    return null;
  }

  /** Mark the order filled in DB + emit OrderUpdate FILLED to subscribers. */
  private async executeFill(order: PaperOrderRecord, fillPrice: number): Promise<void> {
    paperOrdersRepo.markFilled(this.db, order.id, fillPrice, this.now());
    await this.emitOrderUpdate({ orderId: order.id, status: "FILLED", avgPrice: fillPrice });
  }

  // ── EOD square-off ────────────────────────────────────────────────────────

  /**
   * Force-fill every still-open paper MIS order at the current LTP if `now` is at or past
   * the configured trading_end. Mirrors what Angel does for live MIS at ~15:20 IST. Called
   * by the reconciler loop on its tick (Task I.4 wiring); idempotent: if no order is open
   * the call is a no-op.
   *
   * EOD fills are AT the current LTP — no slippage applied (parity with live MIS auto-
   * square-off, which uses the prevailing LTP). The emitted OrderUpdate FILLED matches an
   * SL/target order id, so OrderManager closes the position via the existing protective-
   * fill handler. For a market BUY that has not yet filled, the EOD fill still emits but
   * the position will move directly to closed by the same entry-fill code path.
   */
  async runEodSquareOff(now: Date): Promise<void> {
    if (!this.isAtOrPastEod(now)) return;
    const open = paperOrdersRepo.listOpen(this.db);
    for (const order of open) {
      if (order.product !== "MIS") continue; // EOD square-off applies to INTRADAY only.
      // Use the current LTP (best-effort). If the feed lacks a price for this symbol the
      // fill must NOT happen — leaving the row open is safer than booking a phantom price.
      let ltp: number;
      try {
        ltp = this.ltpSource.getLtp(order.symbol);
      } catch {
        continue;
      }
      await this.executeFill(order, ltp); // unchanged emit seam; markFilled is one-shot.
    }
  }

  private isAtOrPastEod(now: Date): boolean {
    const tradingEnd = settingsRepo.get(this.db).tradingEnd; // "HH:MM"
    const hhmm = formatHHMMUtcAsIst(now);
    return hhmm >= tradingEnd;
  }

  // ── Internals ─────────────────────────────────────────────────────────────

  private allocateId(): OrderId {
    return `paper-${randomUUID()}`;
  }

  /** Stop subscribing to tick fan-out (test helper / graceful shutdown). */
  close(): void {
    this.unsubscribeTick();
  }
}

/** Format `d` (UTC) as an IST HH:MM string, matching the format of settings.trading_end. */
function formatHHMMUtcAsIst(d: Date): string {
  // IST is UTC+5:30 with no DST. Shift the timestamp and read the UTC HH:MM of the result.
  const ist = new Date(d.getTime() + 5.5 * 60 * 60 * 1000);
  const hh = String(ist.getUTCHours()).padStart(2, "0");
  const mm = String(ist.getUTCMinutes()).padStart(2, "0");
  return `${hh}:${mm}`;
}

