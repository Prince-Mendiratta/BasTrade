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
  BrokerTrade,
  ReadOpts,
  ProtectiveOrderResult,
  OrderUpdate,
  OrderUpdateHandler,
} from "./types.ts";
import type { InstrumentKey, Product } from "../engine/types.ts";
import { assertWellFormedSpec, v1LongSpec } from "./orderSpec.ts";
import { nowUs } from "../observability/trace.ts";
import { BrokerError } from "./smartApiRest.ts";

export type OrderType = "MARKET_BUY" | "MARKET_SELL" | "STOP_LOSS" | "TARGET";
export type OrderStatus = "OPEN" | "FILLED" | "CANCELLED" | "REJECTED";

/** Wave 2 R1a — an injected ambiguous placement outcome (see timeoutNextPlace). */
interface TimeoutInjection {
  accepted: boolean;
  status?: OrderStatus;
  fillPrice?: number;
  remaining: number;
}

/** Wave 2 R1b — fill an order and push its update BEFORE placeOrder returns (R02). */
interface FillBeforeAck {
  price: number;
  echoTag: boolean;
}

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
  /** R1 review — the broker's placement time, when a clock is set. */
  placedAtMs?: number;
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
  // Wave 2 R1a — ambiguity / order-book fault injection (test-only).
  private timeouts = new Map<OrderPurpose, TimeoutInjection>();
  private hiddenBookReads = 0;
  private failingBookReads = 0;
  private bookReads = 0;
  private netPositions: BrokerPosition[] | null = null;
  private fillsBeforeAck = new Map<OrderPurpose, FillBeforeAck>();
  private holdings: BrokerPosition[] | null = null;
  private externalTrades: BrokerTrade[] = [];
  private failingPositionReads = 0;
  /** R1b — the cumulative filled quantity of partially filled (still OPEN) orders. */
  private partialFills = new Map<OrderId, number>();
  private failNextModifyError: Error | null = null;
  private nullPositionReads = 0;
  private clock: (() => Date) | null = null;

  // ── Broker interface implementation ───────────────────────────────────────

  /**
   * Batch B — the single placement path. Records the spec and echoes its raw prices (the mock
   * has no tick; AngelBroker returns tick-rounded prices). A flatten fills immediately — it is
   * a realised exit, not a working order, so it never contributes to listOpenPositions.
   */
  async placeOrder(spec: OrderSpec): Promise<PlacedOrder> {
    // R1a — an injected ambiguous outcome wins over the definite-failure flags: the POST "times
    // out", having (accepted) or not having reached the book.
    const timeout = this.timeouts.get(spec.purpose);
    if (timeout) {
      timeout.remaining -= 1;
      if (timeout.remaining <= 0) this.timeouts.delete(spec.purpose);
      if (timeout.accepted) {
        const { orderId } = await this.record(spec);
        const o = this.findOrder(orderId);
        if (timeout.status !== undefined) o.status = timeout.status;
        if (timeout.fillPrice !== undefined) o.fillPrice = timeout.fillPrice;
      }
      throw new BrokerError("TIMEOUT", `MockBroker: ${spec.purpose} placement timed out`);
    }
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
    const placed = await this.record(spec);
    const early = this.fillsBeforeAck.get(spec.purpose);
    if (early) {
      // R1b — the exchange fills it and the push update arrives before the REST response.
      this.fillsBeforeAck.delete(spec.purpose);
      const o = this.findOrder(placed.orderId);
      o.status = "FILLED";
      o.fillPrice = early.price;
      const u: OrderUpdate = { orderId: o.id, status: "FILLED", avgPrice: early.price };
      if (early.echoTag && o.ordertag !== undefined) u.ordertag = o.ordertag;
      await this.emitOrderUpdate(u);
    }
    return placed;
  }

  /** R1b — modify a working order in place (qty / prices), as Angel's modifyOrder does. */
  async modifyOrder(orderId: OrderId, spec: OrderSpec): Promise<PlacedOrder> {
    if (this.failNextModifyError) {
      const err = this.failNextModifyError;
      this.failNextModifyError = null;
      throw err;
    }
    assertWellFormedSpec(spec);
    const o = this.findOrder(orderId);
    if (o.status !== "OPEN") throw new BrokerError("AB4009", `MockBroker: cannot modify ${orderId} (${o.status})`);
    o.qty = spec.qty;
    if (spec.triggerPrice !== undefined) o.triggerPrice = spec.triggerPrice;
    if (spec.limitPrice !== undefined) o.limitPrice = spec.limitPrice;
    const out: PlacedOrder = { orderId };
    if (o.triggerPrice !== undefined) out.triggerPrice = o.triggerPrice;
    if (o.limitPrice !== undefined) out.limitPrice = o.limitPrice;
    return out;
  }

  /** Validate + store a spec as an order and return what the broker accepted. */
  private async record(spec: OrderSpec): Promise<PlacedOrder> {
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
    if (spec.instrument !== undefined) order.instrument = { exchange: spec.instrument.exchange, token: spec.instrument.token };
    if (spec.ordertag !== undefined) order.ordertag = spec.ordertag;
    if (this.clock) order.placedAtMs = this.clock().getTime();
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

  async cancelOrder(orderId: OrderId, _opts?: { variety?: "NORMAL" | "STOPLOSS" }): Promise<void> {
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

  async listOpenPositions(_mode?: "paper" | "live", opts?: ReadOpts): Promise<BrokerPosition[]> {
    if (this.failingPositionReads > 0) {
      this.failingPositionReads -= 1;
      throw new BrokerError("NETWORK", "MockBroker: positions unavailable");
    }
    if (this.nullPositionReads > 0) {
      // R1 final (G1) — Angel's getPosition `data:null` (empty account OR a glitch).
      this.nullPositionReads -= 1;
      if (opts?.nullIsUnreadable) throw new BrokerError("EMPTY_RESPONSE", "MockBroker: getPosition data:null");
      return [];
    }
    if (this.netPositions !== null) return this.netPositions.map((p) => ({ ...p }));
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
  async listOrders(_mode?: "paper" | "live", _opts?: ReadOpts): Promise<BrokerOrder[]> {
    this.bookReads += 1;
    if (this.failingBookReads > 0) {
      this.failingBookReads -= 1;
      throw new BrokerError("NETWORK", "MockBroker: order book unavailable");
    }
    if (this.hiddenBookReads > 0) {
      this.hiddenBookReads -= 1;
      return [];
    }
    return this.orders.map((o) => {
      const side = o.side;
      const status: BrokerOrderStatus =
        o.status === "FILLED"
          ? "complete"
          : o.status === "CANCELLED"
            ? "cancelled"
            : o.status === "REJECTED"
              ? "rejected"
              : "open";
      const out: BrokerOrder = { orderId: o.id, symbol: o.symbol, qty: o.qty, side, status };
      if (o.fillPrice !== undefined) out.avgPrice = o.fillPrice;
      if (o.instrument !== undefined) out.instrument = { ...o.instrument };
      if (o.ordertag !== undefined) out.ordertag = o.ordertag;
      if (o.triggerPrice !== undefined) out.triggerPrice = o.triggerPrice;
      if (o.limitPrice !== undefined) out.limitPrice = o.limitPrice;
      out.filledQty = o.status === "FILLED" ? o.qty : (this.partialFills.get(o.id) ?? 0);
      if (o.placedAtMs !== undefined) out.placedAtMs = o.placedAtMs;
      if (o.status === "OPEN" && (this.partialFills.get(o.id) ?? 0) > 0 && o.fillPrice !== undefined) out.avgPrice = o.fillPrice;
      return out;
    });
  }

  /** R1a — the trade book: every FILLED order as one execution (tag echoed). */
  async listTrades(_mode?: "paper" | "live", _opts?: ReadOpts): Promise<BrokerTrade[]> {
    return [...this.orders
      .filter((o) => o.status === "FILLED")
      .map((o) => {
        const t: BrokerTrade = { orderId: o.id, symbol: o.symbol, side: o.side, qty: o.qty, product: o.product };
        if (o.fillPrice !== undefined) t.price = o.fillPrice;
        if (o.instrument !== undefined) t.instrument = { ...o.instrument };
        if (o.ordertag !== undefined) t.ordertag = o.ordertag;
        return t;
      }), ...this.externalTrades.map((t) => ({ ...t }))];
  }

  /** R1b — delivery holdings (null → no holdings API, like a broker that lacks one). */
  async listHoldings(_mode?: "paper" | "live", _opts?: ReadOpts): Promise<BrokerPosition[]> {
    return (this.holdings ?? []).map((h) => ({ ...h }));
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

  // ── Wave 2 R1a — ambiguity + order-book fault injection ──────────────────

  /**
   * Make the next `times` (default 1) placements of `purpose` end in a TIMEOUT BrokerError. With
   * `accepted`, the order IS recorded first (the response was lost; `status` overrides its state,
   * e.g. REJECTED); without, it never reached the book.
   */
  timeoutNextPlace(
    purpose: OrderPurpose,
    opts: { accepted: boolean; status?: OrderStatus; times?: number; fillPrice?: number },
  ): void {
    const inj: TimeoutInjection = { accepted: opts.accepted, remaining: opts.times ?? 1 };
    if (opts.status !== undefined) inj.status = opts.status;
    if (opts.fillPrice !== undefined) inj.fillPrice = opts.fillPrice;
    this.timeouts.set(purpose, inj);
  }

  /**
   * R1b — the next placement of `purpose` is filled at `price` and its FILLED update is pushed
   * (awaiting the handlers) BEFORE placeOrder returns. `echoTag: false` strips the ordertag from
   * the update (in case Angel's push feed does not carry it).
   */
  fillBeforeAck(purpose: OrderPurpose, price: number, opts: { echoTag?: boolean } = {}): void {
    this.fillsBeforeAck.set(purpose, { price, echoTag: opts.echoTag ?? true });
  }

  /** R1b — make the next modifyOrder reject (one-shot). */
  failNextModify(error: Error = new BrokerError("AB4009", "MockBroker: modify rejected")): void {
    this.failNextModifyError = error;
  }

  /**
   * R1b — the exchange fills an order but NO update is pushed (a feed gap / downtime). With `qty`
   * below the order quantity it is a partial fill and the order stays OPEN.
   */
  fillSilently(orderId: OrderId, price: number, qty?: number): void {
    const o = this.findOrder(orderId);
    o.fillPrice = price;
    if (qty !== undefined && qty < o.qty) this.partialFills.set(orderId, qty);
    else o.status = "FILLED";
  }

  /** R1 review 2 — the executed quantity of an order (partial fills of a working order included). */
  filledOf(orderId: OrderId): number {
    const o = this.findOrder(orderId);
    return o.status === "FILLED" ? o.qty : (this.partialFills.get(orderId) ?? 0);
  }

  /** R1b — force an order's status (an RMS / operator cancel at the broker GUI, …), silently. */
  setOrderStatus(orderId: OrderId, status: OrderStatus): void {
    this.findOrder(orderId).status = status;
  }

  /** R1b — an order placed by someone else (the operator, the canary): working, untouched by us. */
  addExternalOrder(o: {
    id: string;
    symbol: string;
    side: OrderSide;
    qty: number;
    kind: OrderKind;
    ordertag?: string;
    product?: Product;
    triggerPrice?: number;
    limitPrice?: number;
  }): void {
    const purpose: OrderPurpose = o.kind.startsWith("STOPLOSS") ? "stop" : o.kind === "LIMIT" ? "target" : "entry";
    const order: MockOrder = {
      id: o.id, type: o.kind.startsWith("STOPLOSS") ? "STOP_LOSS" : o.kind === "LIMIT" ? "TARGET" : o.side === "BUY" ? "MARKET_BUY" : "MARKET_SELL",
      symbol: o.symbol, qty: o.qty, product: o.product ?? "MIS", status: "OPEN", purpose, side: o.side, kind: o.kind,
    };
    if (o.ordertag !== undefined) order.ordertag = o.ordertag;
    if (o.triggerPrice !== undefined) order.triggerPrice = o.triggerPrice;
    if (o.limitPrice !== undefined) order.limitPrice = o.limitPrice;
    if (this.clock) order.placedAtMs = this.clock().getTime();
    this.orders.push(order);
  }

  /** R1 review — stamp orders with a broker placement time (as Angel's book reports one). */
  setClock(clock: (() => Date) | null): void {
    this.clock = clock;
  }

  /** R1b — an execution we did not place (a manual square-off, an RMS exit). */
  addExternalTrade(t: BrokerTrade): void {
    this.externalTrades.push({ ...t });
  }

  /** R1b — the delivery holdings book. */
  setHoldings(holdings: BrokerPosition[] | null): void {
    this.holdings = holdings === null ? null : holdings.map((h) => ({ ...h }));
  }

  /** R1b — the next `n` net-position reads throw. */
  /** R1 final (G1) — the next `n` position reads come back `data:null` (see ReadOpts.nullIsUnreadable). */
  nullNextPositionReads(n: number): void {
    this.nullPositionReads = n;
  }

  failNextPositionReads(n: number): void {
    this.failingPositionReads = n;
  }

  /** The next `n` order-book reads return an empty book (eventual consistency). */
  hideNextOrderBookReads(n: number): void {
    this.hiddenBookReads = n;
  }

  /** The next `n` order-book reads throw a NETWORK BrokerError. */
  failNextOrderBookReads(n: number): void {
    this.failingBookReads = n;
  }

  /** How many times listOrders has been called. */
  countOrderBookReads(): number {
    return this.bookReads;
  }

  /** Override listOpenPositions with a fixed net book (null restores the synthesised view). */
  setNetPositions(positions: BrokerPosition[] | null): void {
    this.netPositions = positions === null ? null : positions.map((p) => ({ ...p }));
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
    case "roll_entry":
    case "roll_exit":
      return spec.side === "BUY" ? "MARKET_BUY" : "MARKET_SELL";
  }
}
