// AngelBroker — the live Angel One (SmartAPI) implementation of the Broker port.
//
// Maps broker-neutral intent to the exact SmartAPI payloads/enums from research §2/§10:
//   placeMarketBuy → variety NORMAL, ordertype MARKET, BUY, product MIS→INTRADAY/CNC→DELIVERY
//   placeStopLoss  → variety STOPLOSS, ordertype STOPLOSS_MARKET, SELL, rounded triggerprice
//   placeTarget    → variety NORMAL, ordertype LIMIT, SELL, rounded price
//   cancelOrder    → variety MUST match the live order (STOPLOSS to cancel an SL order)
//
// Tick rounding (design-spec §16): SL triggerprice and target price are snapped to the
// symbol's tick (from the resolver) before submission — Angel One rejects off-tick prices.
//
// getLtp delegates to an injected LtpSource (the WebSocket warm cache in production, a
// stub in tests); the REST path here never fetches LTP on the hot path.

import type { Database } from "bun:sqlite";
import type {
  Broker,
  OrderId,
  BrokerPosition,
  BrokerOrder,
  BrokerOrderStatus,
  LtpSource,
  ProtectiveOrderResult,
  OrderUpdate,
  OrderUpdateHandler,
} from "./types.ts";
import type { Product } from "../engine/types.ts";
import type { SmartApiRest } from "./smartApiRest.ts";
import type { InstrumentResolver } from "./instruments.ts";
import { roundToTick } from "./tick.ts";
import { positionsRepo } from "../store/repositories.ts";
import { getLogger } from "../observability/logger.ts";

// SmartAPI REST endpoints (research §2/§10).
const PLACE_ORDER = "/rest/secure/angelbroking/order/v1/placeOrder";
const CANCEL_ORDER = "/rest/secure/angelbroking/order/v1/cancelOrder";
const GET_POSITION = "/rest/secure/angelbroking/order/v1/getPosition";
const GET_ORDER_BOOK = "/rest/secure/angelbroking/order/v1/getOrderBook";

/** SmartAPI producttype enum for our two supported products. */
function productType(product: Product): "INTRADAY" | "DELIVERY" {
  return product === "MIS" ? "INTRADAY" : "DELIVERY";
}

/** Inverse mapping: SmartAPI producttype → our Product (for getPosition rows). */
function toProduct(producttype: string): Product {
  return producttype === "DELIVERY" || producttype === "CNC" ? "CNC" : "MIS";
}

interface PlaceOrderResponse {
  orderid: string;
  uniqueorderid?: string;
  script?: string;
}

interface PositionRow {
  tradingsymbol: string;
  symbolname?: string;
  netqty: string;
  producttype: string;
}

/** SmartAPI getOrderBook row (research §3) — only the fields the reconciler/poller consumes. */
interface OrderBookRow {
  orderid: string;
  uniqueorderid?: string;
  orderstatus: string;
  transactiontype: string; // "BUY" | "SELL"
  tradingsymbol: string;
  symbolname?: string;
  quantity: string | number;
  averageprice?: string | number;
  filledshares?: string | number;
}

export interface AngelBrokerDeps {
  rest: SmartApiRest;
  resolver: InstrumentResolver;
  ltpSource: LtpSource;
  /**
   * Restart-durable cancel variety lookup (Task H.1): `cancelOrder` resolves the order's
   * variety from the persisted positions row (`sl_order_id` → STOPLOSS, else NORMAL),
   * so a process restart between place + cancel cannot mis-cancel a stop-loss with
   * variety=NORMAL. The Database is the single source of truth — no in-memory map.
   */
  db: Database;
}

export class AngelBroker implements Broker {
  private readonly rest: SmartApiRest;
  private readonly resolver: InstrumentResolver;
  private readonly db: Database;
  private ltpSource: LtpSource;
  /** Order-update subscribers. The live WSOrderUpdates feed (Task 1.12) drives emitOrderUpdate. */
  private orderUpdateHandlers: OrderUpdateHandler[] = [];

  constructor(deps: AngelBrokerDeps) {
    this.rest = deps.rest;
    this.resolver = deps.resolver;
    this.ltpSource = deps.ltpSource;
    this.db = deps.db;
  }

  /**
   * Swap the LtpSource. Production wires this AFTER POST /api/session has minted the daily
   * jwt/feedToken (the WebSocket needs both), so the broker boots with an empty source and
   * is upgraded to a real LtpFeed once authenticated. Callers can call this multiple times
   * (e.g. on a session refresh).
   */
  setLtpSource(src: LtpSource): void {
    this.ltpSource = src;
  }

  async placeMarketBuy(symbol: string, qty: number, product: Product): Promise<OrderId> {
    const inst = this.resolver.resolve(symbol);
    const id = await this.place({
      variety: "NORMAL",
      ordertype: "MARKET",
      transactiontype: "BUY",
      producttype: productType(product),
      duration: "DAY",
      price: "0",
      triggerprice: "0",
      squareoff: "0",
      stoploss: "0",
      quantity: String(qty),
      tradingsymbol: inst.tradingsymbol,
      symboltoken: inst.symboltoken,
      exchange: inst.exchange,
    });
    return id;
  }

  async placeMarketSell(symbol: string, qty: number, product: Product): Promise<OrderId> {
    const inst = this.resolver.resolve(symbol);
    const id = await this.place({
      variety: "NORMAL",
      ordertype: "MARKET",
      transactiontype: "SELL",
      producttype: productType(product),
      duration: "DAY",
      price: "0",
      triggerprice: "0",
      squareoff: "0",
      stoploss: "0",
      quantity: String(qty),
      tradingsymbol: inst.tradingsymbol,
      symboltoken: inst.symboltoken,
      exchange: inst.exchange,
    });
    return id;
  }

  async placeStopLoss(
    symbol: string,
    qty: number,
    triggerPrice: number,
    product: Product,
  ): Promise<ProtectiveOrderResult> {
    const inst = this.resolver.resolve(symbol);
    const trigger = roundToTick(triggerPrice, inst.tickSize);
    const id = await this.place({
      variety: "STOPLOSS",
      ordertype: "STOPLOSS_MARKET",
      transactiontype: "SELL",
      producttype: productType(product),
      duration: "DAY",
      price: "0",
      triggerprice: String(trigger),
      squareoff: "0",
      stoploss: "0",
      quantity: String(qty),
      tradingsymbol: inst.tradingsymbol,
      symboltoken: inst.symboltoken,
      exchange: inst.exchange,
    });
    // Return the tick-rounded trigger the broker actually holds (not the raw level).
    return { orderId: id, price: trigger };
  }

  async placeTarget(
    symbol: string,
    qty: number,
    limitPrice: number,
    product: Product,
  ): Promise<ProtectiveOrderResult> {
    const inst = this.resolver.resolve(symbol);
    const price = roundToTick(limitPrice, inst.tickSize);
    const id = await this.place({
      variety: "NORMAL",
      ordertype: "LIMIT",
      transactiontype: "SELL",
      producttype: productType(product),
      duration: "DAY",
      price: String(price),
      triggerprice: "0",
      squareoff: "0",
      stoploss: "0",
      quantity: String(qty),
      tradingsymbol: inst.tradingsymbol,
      symboltoken: inst.symboltoken,
      exchange: inst.exchange,
    });
    // Return the tick-rounded limit price the broker actually holds.
    return { orderId: id, price };
  }

  async cancelOrder(orderId: OrderId): Promise<void> {
    // variety MUST match the live order (research §2). Source of truth = the persisted
    // positions row (Task H.1): the in-memory map this used to consult was lost on restart.
    // findVarietyForOrderId returns STOPLOSS iff the id appears as `sl_order_id` on any row;
    // everything else (entry, target, unknown) defaults to NORMAL — the variety those orders
    // were placed with. An unknown id is logged: that means the cancel target was placed by
    // a different process and our DB has nothing to say about it, which is a soft anomaly.
    const variety = positionsRepo.findVarietyForOrderId(this.db, orderId);
    if (variety === "NORMAL") {
      const known = this.db
        .query<{ id: number }, [string, string, string]>(
          "SELECT id FROM positions WHERE entry_order_id = ? OR sl_order_id = ? OR target_order_id = ? LIMIT 1",
        )
        .get(orderId, orderId, orderId);
      if (!known) {
        getLogger().warn("cancel_unknown_order_id", { orderId, defaultedVariety: "NORMAL" });
        // Also write console.warn so the existing test harness that monkey-patches
        // console.warn (tests/unit/angelBroker.varietyDurability.test.ts) still observes it.
        console.warn(
          `AngelBroker.cancelOrder: orderId=${orderId} not found in positions; defaulting variety to NORMAL`,
        );
      }
    }
    await this.rest.post<PlaceOrderResponse>(CANCEL_ORDER, { variety, orderid: orderId });
  }

  getLtp(symbol: string): number {
    return this.ltpSource.getLtp(symbol);
  }

  /** v2 Batch A — tick age from the warm feed, when the source exposes it. */
  getLtpAgeUs(symbol: string): number | undefined {
    const src = this.ltpSource as LtpSource & { getTickAgeUs?: (s: string) => number | undefined };
    return src.getTickAgeUs?.(symbol);
  }

  async listOpenPositions(): Promise<BrokerPosition[]> {
    const rows = await this.rest.post<PositionRow[] | null>(GET_POSITION, {});
    if (!rows) return [];
    return rows
      .map((r) => ({
        symbol: r.symbolname ?? r.tradingsymbol,
        qty: Number(r.netqty),
        product: toProduct(r.producttype),
      }))
      // Only net-long exposure counts as an open position (entry-only, long-only v1).
      .filter((p) => p.qty > 0);
  }

  /**
   * Broker interface: normalised view of getOrderBook (research §3). SmartAPI's `orderstatus`
   * is free-form ("complete", "open", "cancelled", "rejected", "trigger pending", …); we map
   * working states (open / trigger pending) to "open" and the obvious terminals through. The
   * reconciler uses this to decide whether a DB-tracked order id is still live at the broker.
   * Rate-limited 1/s — call sparingly (once at boot for v1).
   */
  async listOrders(): Promise<BrokerOrder[]> {
    const rows = await this.rest.post<OrderBookRow[] | null>(GET_ORDER_BOOK, {});
    if (!rows) return [];
    return rows.map((r) => {
      const status = normaliseOrderStatus(r.orderstatus);
      const side: "BUY" | "SELL" = r.transactiontype === "SELL" ? "SELL" : "BUY";
      const symbol = r.symbolname ?? r.tradingsymbol;
      const out: BrokerOrder = {
        orderId: r.orderid,
        symbol,
        qty: Number(r.quantity),
        side,
        status,
      };
      const avg = r.averageprice === undefined ? NaN : Number(r.averageprice);
      if (Number.isFinite(avg) && avg > 0) out.avgPrice = avg;
      return out;
    });
  }

  onOrderUpdate(handler: OrderUpdateHandler): () => void {
    this.orderUpdateHandlers.push(handler);
    return () => {
      this.orderUpdateHandlers = this.orderUpdateHandlers.filter((h) => h !== handler);
    };
  }

  /**
   * Feed an order update to subscribers. Task 1.12 wires the SmartAPI WSOrderUpdates feed
   * (or a REST order-book poller) to call this with normalised updates; here it is the
   * single fan-out point so the live and mock paths share the same handler contract.
   */
  async emitOrderUpdate(update: OrderUpdate): Promise<void> {
    for (const handler of [...this.orderUpdateHandlers]) {
      await handler(update);
    }
  }

  /** POST placeOrder and return the broker order id (research §2). */
  private async place(payload: Record<string, string>): Promise<OrderId> {
    const data = await this.rest.post<PlaceOrderResponse>(PLACE_ORDER, payload);
    return data.orderid;
  }
}

/** Map SmartAPI's free-form orderstatus string to the normalised BrokerOrderStatus enum. */
function normaliseOrderStatus(raw: string): BrokerOrderStatus {
  const s = (raw ?? "").toLowerCase();
  if (s === "complete") return "complete";
  if (s === "cancelled") return "cancelled";
  if (s === "rejected") return "rejected";
  // "open", "trigger pending", "after market order req received", "validation pending", …
  return "open";
}
