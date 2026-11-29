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
// cost. Multiplied by the symbol's tick size at fill time. Paper is NEVER kinder than the
// market. Every order type is side-aware (a SHORT enters with a SELL and exits with BUYs):
//   MARKET BUY             avgPrice = ltp + slip                     (fills on the next tick)
//   MARKET SELL            avgPrice = ltp − slip                     (fills on the next tick)
//   STOPLOSS_MARKET SELL   ltp ≤ trigger → min(trigger, ltp) − slip  (a long's stop)
//   STOPLOSS_MARKET BUY    ltp ≥ trigger → max(trigger, ltp) + slip  (a short's stop)
//   LIMIT SELL             ltp ≥ limit   → limit                     (a long's target)
//   LIMIT BUY              ltp ≤ limit   → limit                     (a short's target)
//   STOPLOSS_LIMIT SELL    ltp ≤ trigger AND ltp ≥ limit → max(min(trigger, ltp) − slip, limit)
//   STOPLOSS_LIMIT BUY     ltp ≥ trigger AND ltp ≤ limit → min(max(trigger, ltp) + slip, limit)
//
// Stops are GAP-AWARE: the SL-M fills at the worse of trigger and LTP, then slips further. A tick
// exactly at the trigger fills at trigger ∓ slip; a tick that gapped through it fills at ltp ∓ slip
// (a stop-market order becomes a market order once triggered, so it gets the prevailing price).
// LIMIT orders fill AT their limit — never better, with no slippage either way. That is
// deliberately conservative: a real limit can fill better on a gap, but paper does not assume it.
// (v1 filled a long target at limit + slip — in the trader's favour. Fixed in Batch B.)
// STOPLOSS_LIMIT is not used by the current order-type policy; it is simulated so a future policy
// swap needs no broker change. Simplification: a tick that gaps THROUGH the limit leaves the order
// working, re-evaluated on every later tick. Prices are simulated at the raw level as in v1 —
// tick rounding is a live-exchange constraint applied by AngelBroker.
//
// ── EOD square-off ──────────────────────────────────────────────────────────────────────
// Wave 2 R3b — NO LONGER WIRED. Paper MIS is squared off by the same watchdog as live
// (src/execution/squareOff.ts) at settings.squareOffTime: its protective orders are CANCELLED and a
// tagged MARKET exit fills on the next tick, booked 'eod' (R25: the old force-fill below could
// book a paper stop-loss, with a lockout). runEodSquareOff is kept only for its legacy unit tests.
//
// (Legacy) runEodSquareOff(now) was called by the reconciler loop (Task I.4 wiring); when the wall
// clock is at or past settings.trading_end, every still-open paper MIS order is force-filled
// at the current LTP (no slippage applied — EOD is at LTP for parity with Angel's MIS auto-
// square-off). The fill emits OrderUpdate FILLED tagged exitReason='eod', so OrderManager
// closes the position with exit_reason='eod' (no lockout) — for a SHORT this force-fills its
// protective BUYs, i.e. the end-of-day buy-back.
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
  BrokerTrade,
  ReadOpts,
  OrderId,
  OrderSpec,
  PlacedOrder,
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
import { assertWellFormedSpec, v1LongSpec } from "./orderSpec.ts";
import { BrokerError } from "./smartApiRest.ts";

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

  /**
   * Batch B — the single placement path: persist the spec as a working paper order. Fills come
   * later from the tick engine (see crossingFillPrice). Returns the raw prices (no tick rounding
   * in the simulator, as in v1).
   */
  async placeOrder(spec: OrderSpec): Promise<PlacedOrder> {
    assertWellFormedSpec(spec);
    const id = this.allocateId();
    paperOrdersRepo.insert(this.db, {
      id,
      symbol: spec.symbol,
      side: spec.side,
      qty: spec.qty,
      type: spec.kind,
      product: spec.product,
      triggerPrice: spec.triggerPrice ?? null,
      limitPrice: spec.limitPrice ?? null,
      placedAt: this.now(),
      // Wave 2 F1 — paper keeps the instrument key too (NULL for a legacy symbol-only spec).
      exchange: spec.instrument?.exchange ?? null,
      symboltoken: spec.instrument?.token ?? null,
      ordertag: spec.ordertag ?? null,
    });
    const out: PlacedOrder = { orderId: id };
    if (spec.triggerPrice !== undefined) out.triggerPrice = spec.triggerPrice;
    if (spec.limitPrice !== undefined) out.limitPrice = spec.limitPrice;
    return out;
  }

  // ── v1 LONG conveniences (fixed specs through placeOrder) ─────────────────

  async placeMarketBuy(symbol: string, qty: number, product: Product): Promise<OrderId> {
    return (await this.placeOrder(v1LongSpec.marketBuy(symbol, qty, product))).orderId;
  }

  async placeMarketSell(symbol: string, qty: number, product: Product): Promise<OrderId> {
    return (await this.placeOrder(v1LongSpec.marketSell(symbol, qty, product))).orderId;
  }

  async placeStopLoss(
    symbol: string,
    qty: number,
    triggerPrice: number,
    product: Product,
  ): Promise<ProtectiveOrderResult> {
    const r = await this.placeOrder(v1LongSpec.stopLoss(symbol, qty, triggerPrice, product));
    return { orderId: r.orderId, price: triggerPrice };
  }

  async placeTarget(
    symbol: string,
    qty: number,
    limitPrice: number,
    product: Product,
  ): Promise<ProtectiveOrderResult> {
    const r = await this.placeOrder(v1LongSpec.target(symbol, qty, limitPrice, product));
    return { orderId: r.orderId, price: limitPrice };
  }

  /** Wave 2 R1b — modify a working paper order in place (qty / prices). */
  async modifyOrder(orderId: OrderId, spec: OrderSpec): Promise<PlacedOrder> {
    assertWellFormedSpec(spec);
    if (!paperOrdersRepo.modifyOpen(this.db, orderId, spec.qty, spec.triggerPrice ?? null, spec.limitPrice ?? null)) {
      throw new BrokerError("PAPER_NOT_WORKING", `PaperBroker: cannot modify ${orderId} (not open)`);
    }
    const out: PlacedOrder = { orderId };
    if (spec.triggerPrice !== undefined) out.triggerPrice = spec.triggerPrice;
    if (spec.limitPrice !== undefined) out.limitPrice = spec.limitPrice;
    return out;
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
  async listOpenPositions(_mode?: "paper" | "live", _opts?: ReadOpts): Promise<BrokerPosition[]> {
    interface Row {
      symbol: string;
      qty: number;
      product: string;
      side: string;
    }
    const rows = this.db
      .query<Row, []>(
        "SELECT symbol, qty, product, side FROM positions WHERE status = 'open' AND mode = 'paper' ORDER BY id",
      )
      .all();
    return rows.map((r) => {
      const p: BrokerPosition = { symbol: r.symbol, qty: r.qty, product: r.product as Product };
      if (r.side === "SHORT") p.side = "SHORT"; // Batch B — absent side means LONG
      return p;
    });
  }

  /** Map paper_orders to the normalised BrokerOrder shape, status mapped identically to AngelBroker. */
  async listOrders(_mode?: "paper" | "live", _opts?: ReadOpts): Promise<BrokerOrder[]> {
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
      if (o.exchange && o.symboltoken && (o.exchange === "NSE" || o.exchange === "BSE" || o.exchange === "NFO")) {
        out.instrument = { exchange: o.exchange, token: o.symboltoken };
      }
      if (o.ordertag !== null) out.ordertag = o.ordertag;
      if (o.triggerPrice !== null) out.triggerPrice = o.triggerPrice;
      if (o.limitPrice !== null) out.limitPrice = o.limitPrice;
      out.filledQty = o.status === "complete" ? o.qty : 0;
      return out;
    });
  }

  /** Wave 2 R1a — the paper trade book: every completed paper order as one execution. */
  async listTrades(_mode?: "paper" | "live", _opts?: ReadOpts): Promise<BrokerTrade[]> {
    return paperOrdersRepo
      .listAll(this.db)
      .filter((o) => o.status === "complete")
      .map((o) => {
        const t: BrokerTrade = { orderId: o.id, symbol: o.symbol, side: o.side, qty: o.qty, product: o.product as Product };
        if (o.fillPrice !== null) t.price = o.fillPrice;
        if (o.ordertag !== null) t.ordertag = o.ordertag;
        return t;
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
   * it does not. Side-aware for every order type — see the slippage table in the header.
   */
  private crossingFillPrice(order: PaperOrderRecord, price: number): number | null {
    const tickSize = this.tickSizeFor(order.symbol);
    const slippage = this.slippageTicksFor(order.symbol) * tickSize;
    const isBuy = order.side === "BUY";
    if (order.type === "MARKET") {
      return isBuy ? price + slippage : price - slippage;
    }
    if (order.type === "STOPLOSS_MARKET") {
      if (order.triggerPrice === null) return null; // corrupt row — skip
      // Gap-aware + adverse: the worse of trigger and LTP, then slip further against the trader.
      if (isBuy) {
        return price >= order.triggerPrice ? Math.max(order.triggerPrice, price) + slippage : null;
      }
      return price <= order.triggerPrice ? Math.min(order.triggerPrice, price) - slippage : null;
    }
    if (order.type === "LIMIT") {
      if (order.limitPrice === null) return null;
      // AT the limit, never better (and no slippage: a limit cannot fill worse than its limit).
      if (isBuy) return price <= order.limitPrice ? order.limitPrice : null;
      return price >= order.limitPrice ? order.limitPrice : null;
    }
    if (order.type === "STOPLOSS_LIMIT") {
      if (order.triggerPrice === null || order.limitPrice === null) return null;
      if (isBuy) {
        if (price < order.triggerPrice || price > order.limitPrice) return null;
        return Math.min(Math.max(order.triggerPrice, price) + slippage, order.limitPrice);
      }
      if (price > order.triggerPrice || price < order.limitPrice) return null;
      return Math.max(Math.min(order.triggerPrice, price) - slippage, order.limitPrice);
    }
    return null;
  }

  /** Mark the order filled in DB + emit OrderUpdate FILLED to subscribers. */
  private async executeFill(
    order: PaperOrderRecord,
    fillPrice: number,
    exitReason?: "eod",
  ): Promise<void> {
    // Emit ONLY on a real open → complete transition. The tick and EOD loops work from a snapshot
    // taken before any fill; handling one fill can cancel its OCO sibling (still in the snapshot),
    // which must then NOT be reported as filled too.
    if (!paperOrdersRepo.markFilled(this.db, order.id, fillPrice, this.now())) return;
    const update: OrderUpdate = { orderId: order.id, status: "FILLED", avgPrice: fillPrice };
    if (exitReason !== undefined) update.exitReason = exitReason;
    if (order.ordertag !== null) update.ordertag = order.ordertag; // R1a — echo the client tag
    await this.emitOrderUpdate(update);
  }

  // ── EOD square-off ────────────────────────────────────────────────────────

  /**
   * Force-fill every still-open paper MIS order at the current LTP if `now` is at or past
   * the configured trading_end. Mirrors what Angel does for live MIS at ~15:20 IST. Called
   * by the reconciler loop on its tick (Task I.4 wiring); idempotent: if no order is open
   * the call is a no-op.
   *
   * EOD fills are AT the current LTP — no slippage applied (parity with live MIS auto-
   * square-off, which uses the prevailing LTP), for both sides. The emitted OrderUpdate
   * FILLED matches an SL/target order id and carries exitReason='eod', so OrderManager closes
   * the position via the protective-fill handler as an EOD exit (no lockout). For a SHORT the
   * force-filled orders are its protective BUYs: the end-of-day buy-back.
   */
  /** @deprecated R3b — unwired; the SquareOffWatchdog squares paper MIS off (see the header). */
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
      // Same emit seam, tagged EOD. The first protective fill closes the position and cancels its
      // sibling; executeFill then skips the sibling (markFilled finds it no longer open).
      await this.executeFill(order, ltp, "eod");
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

