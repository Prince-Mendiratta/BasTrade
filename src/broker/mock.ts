/**
 * MockBroker — in-memory Broker implementation for unit/integration tests.
 *
 * Design choices:
 *
 * - Order ids: incrementing numeric strings prefixed with "mock-" (e.g. "mock-1").
 *   Unique, deterministic, easy to read in test output.
 *
 * - Fills: represented as `fillPrice` on the stored order record plus a `status`
 *   transition OPEN → FILLED. A later task's OrderManager will call `markFilled`
 *   to simulate the broker confirming execution, then place protective SL/target orders.
 *
 * - getLtp throws for unknown symbols (consistent with the port contract): callers
 *   must catch and treat a missing LTP as a signal to skip the trade.
 *
 * - listOpenPositions synthesises positions from OPEN entry orders so that
 *   tests can exercise position-list logic without a separate addPosition hook.
 *   Only entry orders whose status is OPEN contribute to the position list (a SHORT entry
 *   is reported with side 'SHORT'); FILLED/CANCELLED orders do not appear.
 *
 * - Batch B: every order goes through placeOrder(spec). Each record keeps the spec's
 *   purpose / side / kind; `type` stays a ROLE name for readable tests:
 *     entry → "MARKET_BUY" (BUY) | "MARKET_SELL" (SELL)   — a working order (OPEN)
 *     flatten → "MARKET_SELL" (SELL) | "MARKET_BUY" (BUY)  — fills immediately (FILLED)
 *     stop → "STOP_LOSS", target → "TARGET"                — working orders (OPEN)
 *   The v1 placeMarketBuy/placeMarketSell/placeStopLoss/placeTarget are fixed LONG specs.
 *
 * - Test-only helpers (setLtp, markFilled, getOrders) are NOT on the Broker interface.
 *   They are public methods on MockBroker so tests can call them directly after
 *   narrowing the type (const broker = new MockBroker()).
 */

import type {
  Broker,
  OrderId,
  OrderKind,
  OrderPurpose,
  OrderSide,
  OrderSpec,
  PlacedOrder,
  BrokerPosition,
  BrokerOrder,
  BrokerOrderStatus,
  ProtectiveOrderResult,
  OrderUpdate,
  OrderUpdateHandler,
} from "./types.ts";
import type { InstrumentKey, Product } from "../engine/types.ts";
import { assertWellFormedSpec, v1LongSpec } from "./orderSpec.ts";
import { nowUs } from "../observability/trace.ts";

export type OrderType = "MARKET_BUY" | "MARKET_SELL" | "STOP_LOSS" | "TARGET";
export type OrderStatus = "OPEN" | "FILLED" | "CANCELLED";

/** Full internal order record, including mock-specific fields. */
export interface MockOrder {
  id: OrderId;
  type: OrderType;
  symbol: string;
  qty: number;
  product: Product;
  status: OrderStatus;
  /** Batch B — the spec this order was placed from. */
  purpose: OrderPurpose;
  side: OrderSide;
  kind: OrderKind;
  /** Populated for stop-type orders (STOPLOSS_MARKET / STOPLOSS_LIMIT). */
  triggerPrice?: number;
  /** Populated for limit-type orders (LIMIT / STOPLOSS_LIMIT). */
  limitPrice?: number;
  /** Populated when markFilled() is called. */
  fillPrice?: number;
  /** Wave 2 F1 — the spec's instrument key, when it carried one. */
  instrument?: InstrumentKey;
  /** Wave 2 R1a — the spec's client tag, echoed on the order book and on updates. */
  ordertag?: string;
}

export class MockBroker implements Broker {
  private nextId = 1;
  private orders: MockOrder[] = [];
  private ltpMap: Map<string, number> = new Map();
  /** v2 Batch A — epoch µs each LTP was set (tick age). */
  private ltpSetAtUs: Map<string, number> = new Map();
  private orderUpdateHandlers: OrderUpdateHandler[] = [];
  // Failure-injection flags (test-only): when set, the NEXT call to the matching method
  // rejects (one-shot). Lets tests exercise the no-naked-position protection paths (C1).
  private failNextStopLossError: Error | null = null;
  private failNextTargetError: Error | null = null;
  private failNextFlattenError: Error | null = null;

  // ── Broker interface implementation ───────────────────────────────────────

  /**
   * Batch B — the single placement path. Records the spec and echoes its raw prices (the mock
   * has no tick; AngelBroker returns tick-rounded prices). A flatten fills immediately — it is
   * a realised exit, not a working order, so it never contributes to listOpenPositions.
   */
  async placeOrder(spec: OrderSpec): Promise<PlacedOrder> {
    if (spec.purpose === "stop" && this.failNextStopLossError) {
      const err = this.failNextStopLossError;
      this.failNextStopLossError = null;
      throw err;
    }
    if (spec.purpose === "target" && this.failNextTargetError) {
      const err = this.failNextTargetError;
      this.failNextTargetError = null;
      throw err;
    }
    if (spec.purpose === "flatten" && this.failNextFlattenError) {
      const err = this.failNextFlattenError;
      this.failNextFlattenError = null;
      throw err;
    }
    assertWellFormedSpec(spec);
    const id = this.allocateId();
    const order: MockOrder = {
      id,
      type: roleType(spec),
      symbol: spec.symbol,
      qty: spec.qty,
      product: spec.product,
      status: spec.purpose === "flatten" ? "FILLED" : "OPEN",
      purpose: spec.purpose,
      side: spec.side,
      kind: spec.kind,
    };
    if (spec.triggerPrice !== undefined) order.triggerPrice = spec.triggerPrice;
    if (spec.limitPrice !== undefined) order.limitPrice = spec.limitPrice;
    if (spec.instrument !== undefined) order.instrument = { ...spec.instrument };
    if (spec.ordertag !== undefined) order.ordertag = spec.ordertag;
    this.orders.push(order);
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

  async cancelOrder(orderId: OrderId): Promise<void> {
    const order = this.findOrder(orderId);
    if (order.status !== "OPEN") {
      throw new Error(
        `MockBroker: cannot cancel order "${orderId}" with status "${order.status}" (only OPEN orders are cancellable)`,
      );
    }
    order.status = "CANCELLED";
    // No update is emitted for our OWN cancels: the OCO cancel is a direct consequence of a
    // fill we already handled. Re-emitting would risk re-entrant handling. (A real broker
    // does push a cancel event, but our handler ignores non-FILLED statuses anyway.)
  }

  onOrderUpdate(handler: OrderUpdateHandler): () => void {
    this.orderUpdateHandlers.push(handler);
    return () => {
      this.orderUpdateHandlers = this.orderUpdateHandlers.filter((h) => h !== handler);
    };
  }

  /**
   * Returns the LTP for `symbol` from the in-memory map.
   * Throws if the symbol is unknown (never set via setLtp).
   */
  getLtp(symbol: string): number {
    const price = this.ltpMap.get(symbol);
    if (price === undefined) {
      throw new Error(`MockBroker: no LTP set for symbol "${symbol}"`);
    }
    return price;
  }

  async listOpenPositions(): Promise<BrokerPosition[]> {
    return this.orders
      .filter((o) => o.purpose === "entry" && o.status === "OPEN")
      .map((o) => {
        const p: BrokerPosition = { symbol: o.symbol, qty: o.qty, product: o.product };
        if (o.side === "SELL") p.side = "SHORT";
        return p;
      });
  }

  /**
   * Broker interface: normalised order-book snapshot from the in-memory orders. Used by the
   * reconciler. Status mapping mirrors SmartAPI's orderstatus (research §3):
   *   OPEN      → "open"      (working order, including SL "trigger pending")
   *   FILLED    → "complete"  (terminal: executed; avgPrice = fillPrice if set)
   *   CANCELLED → "cancelled" (terminal: not executed)
   * The side is the order's own transaction side from its spec (a short's stop is a BUY).
   */
  async listOrders(): Promise<BrokerOrder[]> {
    return this.orders.map((o) => {
      const side = o.side;
      const status: BrokerOrderStatus =
        o.status === "FILLED" ? "complete" : o.status === "CANCELLED" ? "cancelled" : "open";
      const out: BrokerOrder = { orderId: o.id, symbol: o.symbol, qty: o.qty, side, status };
      if (o.fillPrice !== undefined) out.avgPrice = o.fillPrice;
      if (o.instrument !== undefined) out.instrument = { ...o.instrument };
      if (o.ordertag !== undefined) out.ordertag = o.ordertag;
      return out;
    });
  }

  // ── Test-only hooks ───────────────────────────────────────────────────────

  /**
   * Seed or update the LTP for a symbol.
   * Simulates data arriving from the SmartAPI WebSocket feed.
   */
  setLtp(symbol: string, price: number): void {
    this.ltpMap.set(symbol, price);
    this.ltpSetAtUs.set(symbol, nowUs());
  }

  /** v2 Batch A — age of the last setLtp for `symbol` (µs), or undefined. */
  getLtpAgeUs(symbol: string): number | undefined {
    const at = this.ltpSetAtUs.get(symbol);
    return at === undefined ? undefined : nowUs() - at;
  }

  /** Make the NEXT placeStopLoss reject (one-shot) — to test the no-naked-position path. */
  failNextStopLoss(error: Error = new Error("MockBroker: placeStopLoss failed")): void {
    this.failNextStopLossError = error;
  }

  /** Make the NEXT placeTarget reject (one-shot). */
  failNextTarget(error: Error = new Error("MockBroker: placeTarget failed")): void {
    this.failNextTargetError = error;
  }

  /** Make the NEXT flatten reject (one-shot) — to test a failed flatten (v1 name: a long's SELL). */
  failNextMarketSell(error: Error = new Error("MockBroker: placeMarketSell failed")): void {
    this.failNextFlattenError = error;
  }

  /** Batch B — make the NEXT flatten (either side) reject, one-shot. */
  failNextFlatten(error: Error = new Error("MockBroker: flatten failed")): void {
    this.failNextFlattenError = error;
  }

  /**
   * Simulate the broker confirming a fill at `fillPrice`: transition the order to FILLED,
   * record the execution price, and PUSH an order update to subscribers (the event-driven
   * fill seam). In production the WSOrderUpdates feed plays this role.
   *
   * Returns the promise that resolves once every subscriber has finished handling the
   * update, so tests can `await broker.markFilled(...)` and then assert on the resulting
   * state (position closed, OCO cancel done, etc.).
   *
   * Throws if `orderId` is not found.
   */
  markFilled(orderId: OrderId, fillPrice: number): Promise<void> {
    const order = this.findOrder(orderId);
    order.status = "FILLED";
    order.fillPrice = fillPrice;
    const update: OrderUpdate = { orderId, status: "FILLED", avgPrice: fillPrice };
    if (order.ordertag !== undefined) update.ordertag = order.ordertag;
    return this.emitOrderUpdate(update);
  }

  /**
   * Fan an order update out to all subscribers, awaiting any async handlers. Mirrors
   * AngelBroker.emitOrderUpdate — the same single fan-out seam that the order-update
   * feed (production: WSOrderUpdates / OrderPoller; tests: this method) drives. Tests
   * call this directly to simulate an arbitrary update without going through markFilled.
   */
  async emitOrderUpdate(update: OrderUpdate): Promise<void> {
    for (const handler of [...this.orderUpdateHandlers]) {
      await handler(update);
    }
  }

  /**
   * Return a snapshot of all orders (open, filled, and cancelled).
   * The array is a shallow copy so mutating it does not affect internal state.
   */
  getOrders(): MockOrder[] {
    return [...this.orders];
  }

  // ── Private helpers ───────────────────────────────────────────────────────

  private allocateId(): OrderId {
    return `mock-${this.nextId++}`;
  }

  private findOrder(orderId: OrderId): MockOrder {
    const order = this.orders.find((o) => o.id === orderId);
    if (!order) {
      throw new Error(`MockBroker: order "${orderId}" not found`);
    }
    return order;
  }
}

/** The readable role name tests filter on (see the module header). */
function roleType(spec: OrderSpec): OrderType {
  switch (spec.purpose) {
    case "stop":
      return "STOP_LOSS";
    case "target":
      return "TARGET";
    case "entry":
    case "flatten":
      return spec.side === "BUY" ? "MARKET_BUY" : "MARKET_SELL";
  }
}
