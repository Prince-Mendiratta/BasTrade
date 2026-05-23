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

import type { Broker, OrderId, BrokerPosition } from "./types.ts";
import type { Product } from "../engine/types.ts";

export type OrderType = "MARKET_BUY" | "STOP_LOSS" | "TARGET";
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

  // ── Broker interface implementation ───────────────────────────────────────

  async placeMarketBuy(symbol: string, qty: number, product: Product): Promise<OrderId> {
    const id = this.allocateId();
    this.orders.push({ id, type: "MARKET_BUY", symbol, qty, product, status: "OPEN" });
    return id;
  }

  async placeStopLoss(
    symbol: string,
    qty: number,
    triggerPrice: number,
    product: Product,
  ): Promise<OrderId> {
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
    return id;
  }

  async placeTarget(
    symbol: string,
    qty: number,
    limitPrice: number,
    product: Product,
  ): Promise<OrderId> {
    const id = this.allocateId();
    this.orders.push({ id, type: "TARGET", symbol, qty, product, status: "OPEN", limitPrice });
    return id;
  }

  async cancelOrder(orderId: OrderId): Promise<void> {
    const order = this.findOrder(orderId);
    if (order.status !== "OPEN") {
      throw new Error(
        `MockBroker: cannot cancel order "${orderId}" with status "${order.status}" (only OPEN orders are cancellable)`,
      );
    }
    order.status = "CANCELLED";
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

  // ── Test-only hooks ───────────────────────────────────────────────────────

  /**
   * Seed or update the LTP for a symbol.
   * Simulates data arriving from the SmartAPI WebSocket feed.
   */
  setLtp(symbol: string, price: number): void {
    this.ltpMap.set(symbol, price);
  }

  /**
   * Simulate the broker confirming a fill at `fillPrice`.
   * Transitions the order's status to FILLED and records the execution price.
   *
   * A later task's OrderManager will call this to trigger protective-order placement.
   * Throws if `orderId` is not found.
   */
  markFilled(orderId: OrderId, fillPrice: number): void {
    const order = this.findOrder(orderId);
    order.status = "FILLED";
    order.fillPrice = fillPrice;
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
