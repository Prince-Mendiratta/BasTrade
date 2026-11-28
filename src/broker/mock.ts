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
 * - listOpenPositions synthesises positions from OPEN MARKET_BUY orders so that
 *   tests can exercise position-list logic without a separate addPosition hook.
 *   Only MARKET_BUY orders whose status is OPEN contribute to the position list;
 *   FILLED/CANCELLED orders do not appear.
 *
 * - Test-only helpers (setLtp, markFilled, getOrders) are NOT on the Broker interface.
 *   They are public methods on MockBroker so tests can call them directly after
 *   narrowing the type (const broker = new MockBroker()).
 */

import type {
  Broker,
  OrderId,
  BrokerPosition,
  BrokerOrder,
  BrokerOrderStatus,
  ProtectiveOrderResult,
  OrderUpdate,
  OrderUpdateHandler,
} from "./types.ts";
import type { Product } from "../engine/types.ts";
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
  /** Populated for STOP_LOSS orders. */
  triggerPrice?: number;
  /** Populated for TARGET orders. */
  limitPrice?: number;
  /** Populated when markFilled() is called. */
  fillPrice?: number;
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
  private failNextMarketSellError: Error | null = null;

  // ── Broker interface implementation ───────────────────────────────────────

  async placeMarketBuy(symbol: string, qty: number, product: Product): Promise<OrderId> {
    const id = this.allocateId();
    this.orders.push({ id, type: "MARKET_BUY", symbol, qty, product, status: "OPEN" });
    return id;
  }

  async placeMarketSell(symbol: string, qty: number, product: Product): Promise<OrderId> {
    if (this.failNextMarketSellError) {
      const err = this.failNextMarketSellError;
      this.failNextMarketSellError = null;
      throw err;
    }
    const id = this.allocateId();
    // A flatten/square-off sell fills immediately in the mock (status FILLED). It is a
    // realised exit, not a working order, so it never contributes to listOpenPositions.
    this.orders.push({ id, type: "MARKET_SELL", symbol, qty, product, status: "FILLED" });
    return id;
  }

  async placeStopLoss(
    symbol: string,
    qty: number,
    triggerPrice: number,
    product: Product,
  ): Promise<ProtectiveOrderResult> {
    if (this.failNextStopLossError) {
      const err = this.failNextStopLossError;
      this.failNextStopLossError = null;
      throw err;
    }
    const id = this.allocateId();
    this.orders.push({
      id,
      type: "STOP_LOSS",
      symbol,
      qty,
      product,
      status: "OPEN",
      triggerPrice,
    });
    // The mock has no tick, so it echoes the requested price verbatim. (AngelBroker returns
    // the tick-rounded price; the order manager persists whatever comes back here.)
    return { orderId: id, price: triggerPrice };
  }

  async placeTarget(
    symbol: string,
    qty: number,
    limitPrice: number,
    product: Product,
  ): Promise<ProtectiveOrderResult> {
    if (this.failNextTargetError) {
      const err = this.failNextTargetError;
      this.failNextTargetError = null;
      throw err;
    }
    const id = this.allocateId();
    this.orders.push({ id, type: "TARGET", symbol, qty, product, status: "OPEN", limitPrice });
    return { orderId: id, price: limitPrice };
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
      .filter((o) => o.type === "MARKET_BUY" && o.status === "OPEN")
      .map((o) => ({ symbol: o.symbol, qty: o.qty, product: o.product }));
  }

  /**
   * Broker interface: normalised order-book snapshot from the in-memory orders. Used by the
   * reconciler. Status mapping mirrors SmartAPI's orderstatus (research §3):
   *   OPEN      → "open"      (working order, including SL "trigger pending")
   *   FILLED    → "complete"  (terminal: executed; avgPrice = fillPrice if set)
   *   CANCELLED → "cancelled" (terminal: not executed)
   * MARKET_SELL is "SELL"; everything else is "BUY"/"SELL" by order type (SL/TARGET = SELL).
   */
  async listOrders(): Promise<BrokerOrder[]> {
    return this.orders.map((o) => {
      const side: "BUY" | "SELL" = o.type === "MARKET_BUY" ? "BUY" : "SELL";
      const status: BrokerOrderStatus =
        o.status === "FILLED" ? "complete" : o.status === "CANCELLED" ? "cancelled" : "open";
      const out: BrokerOrder = { orderId: o.id, symbol: o.symbol, qty: o.qty, side, status };
      if (o.fillPrice !== undefined) out.avgPrice = o.fillPrice;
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

  /** Make the NEXT placeMarketSell reject (one-shot) — to test a failed flatten. */
  failNextMarketSell(error: Error = new Error("MockBroker: placeMarketSell failed")): void {
    this.failNextMarketSellError = error;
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
    return this.emitOrderUpdate({ orderId, status: "FILLED", avgPrice: fillPrice });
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
