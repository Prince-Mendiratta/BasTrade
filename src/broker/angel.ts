// AngelBroker — the live Angel One (SmartAPI) implementation of the Broker port.
//
// Maps broker-neutral intent to the exact SmartAPI payloads/enums from research §2/§10.
// Batch B: every order goes through placeOrder(spec) — the order-type policy decides the
// kind/side, this adapter only translates (see placeOrder). The v1 conveniences are fixed
// LONG specs and produce the same payloads as before:
//   placeMarketBuy → variety NORMAL, ordertype MARKET, BUY, product MIS→INTRADAY/CNC→DELIVERY
//   placeStopLoss  → variety STOPLOSS, ordertype STOPLOSS_MARKET, SELL, rounded triggerprice
//   placeTarget    → variety NORMAL, ordertype LIMIT, SELL, rounded price
//   cancelOrder    → variety MUST match the live order (STOPLOSS to cancel an SL order)
// A SHORT is the mirror: SELL MARKET entry (INTRADAY), BUY STOPLOSS_MARKET stop, BUY LIMIT
// target, BUY MARKET flatten.
//
// Tick rounding (design-spec §16): trigger and limit prices are snapped to the symbol's tick
// (from the resolver) before submission — Angel One rejects off-tick prices. The direction
// comes from spec.triggerRounding / spec.limitRounding (absent = "nearest", v1 half-up; the
// policy rounds a short's stop down and its target up).
//
// getLtp delegates to an injected LtpSource (the WebSocket warm cache in production, a
// stub in tests); the REST path here never fetches LTP on the hot path.

import type { Database } from "bun:sqlite";
import type {
  Broker,
  OrderId,
  OrderSpec,
  PlacedOrder,
  BrokerPosition,
  BrokerOrder,
  BrokerOrderStatus,
  BrokerTrade,
  LtpSource,
  ReadOpts,
  ProtectiveOrderResult,
  OrderUpdate,
  OrderUpdateHandler,
} from "./types.ts";
import type { InstrumentKey, Product, QtyUnit } from "../engine/types.ts";
import { BrokerError, type SmartApiRest } from "./smartApiRest.ts";
import type { Instrument, InstrumentResolver } from "./instruments.ts";
import { roundToTickDirected } from "./tick.ts";
import { assertMcxOrder, assertNfoOrder, assertWellFormedSpec, needsLimit, needsTrigger, noteExitAboveFreeze, v1LongSpec } from "./orderSpec.ts";
import { auditRepo, ordersRepo, positionsRepo } from "../store/repositories.ts";
import { isDerivativeExchange, isInstrumentExchange } from "../market/segment.ts";
import { getLogger } from "../observability/logger.ts";

// SmartAPI REST endpoints (research §2/§10).
const PLACE_ORDER = "/rest/secure/angelbroking/order/v1/placeOrder";
const CANCEL_ORDER = "/rest/secure/angelbroking/order/v1/cancelOrder";
const GET_POSITION = "/rest/secure/angelbroking/order/v1/getPosition";
const GET_ORDER_BOOK = "/rest/secure/angelbroking/order/v1/getOrderBook";
const GET_TRADE_BOOK = "/rest/secure/angelbroking/order/v1/getTradeBook";
const MODIFY_ORDER = "/rest/secure/angelbroking/order/v1/modifyOrder";
const GET_HOLDING = "/rest/secure/angelbroking/portfolio/v1/getHolding";

/** SmartAPI producttype for each of our products. */
export type SmartApiProductType = "INTRADAY" | "DELIVERY" | "CARRYFORWARD";

/**
 * Product → SmartAPI producttype. Total: MIS → INTRADAY, CNC → DELIVERY, NRML → CARRYFORWARD.
 * An unknown value THROWS (it used to fall through to DELIVERY).
 */
export function productType(product: Product): SmartApiProductType {
  switch (product) {
    case "MIS":
      return "INTRADAY";
    case "CNC":
      return "DELIVERY";
    case "NRML":
      return "CARRYFORWARD";
    default:
      throw new BrokerError("UNKNOWN_PRODUCT", `productType: unknown product "${String(product)}"`);
  }
}

/**
 * SmartAPI producttype → Product (getPosition / order-book rows). Total over the three we trade
 * (our own names are accepted as aliases). Anything else — MARGIN, BO, "" — THROWS: it used to
 * read back as MIS, so a CARRYFORWARD position looked intraday.
 */
export function toProduct(producttype: string): Product {
  switch (producttype) {
    case "INTRADAY":
    case "MIS":
      return "MIS";
    case "DELIVERY":
    case "CNC":
      return "CNC";
    case "CARRYFORWARD":
    case "NRML":
      return "NRML";
    default:
      throw new BrokerError("UNKNOWN_PRODUCT", `toProduct: unknown SmartAPI producttype "${producttype}"`);
  }
}

interface PlaceOrderResponse {
  orderid: string;
  uniqueorderid?: string;
  script?: string;
}

interface PositionRow {
  tradingsymbol: string;
  symbolname?: string;
  symboltoken?: string;
  exchange?: string;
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
  symboltoken?: string;
  exchange?: string;
  quantity: string | number;
  averageprice?: string | number;
  filledshares?: string | number;
  /** Wave 2 R1a — the client tag. Whether getOrderBook echoes it is unverified (caveat (a)). */
  ordertag?: string;
  triggerprice?: string | number;
  price?: string | number;
  /** F3 review HIGH-2 — STOPLOSS_LIMIT / STOPLOSS_MARKET / LIMIT / MARKET. */
  ordertype?: string;
  variety?: string;
}

/** SmartAPI getHolding row (portfolio) — the fields the supervisor consumes. Unverified live. */
interface HoldingRow {
  tradingsymbol: string;
  symbolname?: string;
  symboltoken?: string;
  exchange?: string;
  quantity?: number | string;
  t1quantity?: number | string;
}

/** SmartAPI getTradeBook row — only the fields the unknown-order cross-check consumes. */
interface TradeBookRow {
  orderid: string;
  tradingsymbol: string;
  symbolname?: string;
  symboltoken?: string;
  exchange?: string;
  transactiontype: string;
  fillsize?: string | number;
  fillprice?: string | number;
  /** Unverified: the trade book may not echo the client tag. */
  ordertag?: string;
  /** R3b — INTRADAY / DELIVERY / CARRYFORWARD (anything else → unknown). */
  producttype?: string;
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
  /** R1 review — POST timeout for protective / exit orders (default 8000 ms). */
  protectiveTimeoutMs?: number;
}

export class AngelBroker implements Broker {
  private readonly rest: SmartApiRest;
  private readonly resolver: InstrumentResolver;
  private readonly db: Database;
  private readonly protectiveTimeoutMs: number;
  private ltpSource: LtpSource;
  /** Order-update subscribers. The live WSOrderUpdates feed (Task 1.12) drives emitOrderUpdate. */
  private orderUpdateHandlers: OrderUpdateHandler[] = [];

  constructor(deps: AngelBrokerDeps) {
    this.rest = deps.rest;
    this.resolver = deps.resolver;
    this.ltpSource = deps.ltpSource;
    this.db = deps.db;
    this.protectiveTimeoutMs = deps.protectiveTimeoutMs ?? 8000;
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

  /**
   * Batch B — the single order-construction path. Translates a broker-neutral OrderSpec (built
   * by the order-type policy) into the exact SmartAPI placeOrder payload:
   *   variety      STOPLOSS for STOPLOSS_MARKET / STOPLOSS_LIMIT, else NORMAL
   *   ordertype    spec.kind (SmartAPI uses the same enum)
   *   transaction  spec.side (BUY | SELL — a SHORT entry is a SELL, its protective orders BUYs)
   *   producttype  MIS → INTRADAY, CNC → DELIVERY, NRML → CARRYFORWARD (unknown throws)
   *   instrument   spec.instrument (by key — the position's contract), else resolve(spec.symbol)
   *   triggerprice spec.triggerPrice tick-rounded per spec.triggerRounding, else "0"
   *   price        spec.limitPrice tick-rounded per spec.limitRounding, else "0"
   *   (an absent rounding means "nearest" — v1 half-up)
   * Returns the broker-held (rounded) prices so the DB persists what Angel accepted.
   */
  async placeOrder(spec: OrderSpec): Promise<PlacedOrder> {
    const { payload, out } = this.buildPayload(spec);
    // Wave 2 R1a — the client tag goes LAST, so a tagless (legacy/tool) spec stays byte-identical
    // to the pinned v1 payloads.
    if (spec.ordertag !== undefined) payload.ordertag = spec.ordertag;
    out.orderId = await this.place(payload, this.placeTimeoutMs(spec.purpose));
    return out;
  }

  /**
   * R1 review decision — the POST timeout per order purpose: an ENTRY keeps the short 3 s (an
   * ambiguous entry is never re-sent, so waiting longer buys nothing); a protective / exit order
   * waits up to 8 s, so a slow-but-successful placement is not turned into an "unknown".
   */
  placeTimeoutMs(purpose: OrderSpec["purpose"]): number {
    // F3 — a roll ENTRY is an entry (never re-sent); a roll exit closes a position we hold.
    return purpose === "entry" || purpose === "roll_entry" ? this.rest.timeoutMsFor(PLACE_ORDER) : this.protectiveTimeoutMs;
  }

  /**
   * Wave 2 R1b — modifyOrder: the same payload as placeOrder (minus the tag) plus the order id.
   * The variety must match the live order (STOPLOSS for a stop), which the spec's kind gives.
   */
  async modifyOrder(orderId: OrderId, spec: OrderSpec): Promise<PlacedOrder> {
    const { payload, out } = this.buildPayload(spec);
    await this.rest.post<PlaceOrderResponse>(MODIFY_ORDER, { ...payload, orderid: orderId });
    out.orderId = orderId;
    return out;
  }

  /** The SmartAPI order payload for a spec (see placeOrder) and the broker-held prices. */
  private buildPayload(spec: OrderSpec): { payload: Record<string, string>; out: PlacedOrder } {
    assertWellFormedSpec(spec);
    const inst = this.instrumentFor(spec);
    const trigger = needsTrigger(spec)
      ? roundToTickDirected(spec.triggerPrice!, inst.tickSize, spec.triggerRounding ?? "nearest")
      : undefined;
    const limit = needsLimit(spec)
      ? roundToTickDirected(spec.limitPrice!, inst.tickSize, spec.limitRounding ?? "nearest")
      : undefined;
    // Wave 2 F3 — NFO: lot multiple, freeze quantity, no MARKET / SL-M, SL-L gap — BEFORE sending.
    // The payload shape is the equity one with the contract's identifiers; fields marked
    // "pending F0 canary" are unverified on a real NFO order:
    //   exchange "NFO", tradingsymbol "NIFTY29DEC26FUT", symboltoken    verified (scrip master)
    //   producttype INTRADAY / CARRYFORWARD, ordertype LIMIT / STOPLOSS_LIMIT  verified (SmartAPI enums)
    //   price / triggerprice on the contract tick (₹0.10 NIFTY)           verified (master tick_size)
    //   quantity in UNITS (lots × lotsize)                                 pending F0 canary
    //   variety STOPLOSS for an NFO SL-L; duration DAY; squareoff/stoploss "0"  pending F0 canary
    //   ordertag accepted (and echoed) on NFO                              pending F0 canary
    //   getPosition netqty for NFO in UNITS (not lots)                    pending F0 canary
    //   modifyOrder of a TRIGGERED SL-L (the exit watchdog's reprice)      pending F0 canary
    //   cancelOrder accepted inside 15:15–15:20 (the entry-TTL cancel)     pending F0 canary
    //   (docs/runbooks/live-canary.md §4 item 6)
    if (inst.exchange === "NFO") {
      const facts: { lotSize?: number; freezeQty?: number } = {};
      if (inst.lotSize !== undefined) facts.lotSize = inst.lotSize;
      if (inst.freezeQty !== undefined) facts.freezeQty = inst.freezeQty;
      const prices: { trigger?: number; limit?: number } = {};
      if (trigger !== undefined) prices.trigger = trigger;
      if (limit !== undefined) prices.limit = limit;
      // Review LOW-7 — an exit above the freeze goes out as-is (never blocked locally), paged.
      if (assertNfoOrder(spec, facts, prices).exitAboveFreeze) noteExitAboveFreeze(this.db, spec, facts.freezeQty!);
    }
    // MCX M6 — MCX (the spec's key OR the resolved contract): LIMIT / SL-L only, INTRADAY only, the
    // quantity in the snapshot's unit (a whole number of lots, below MCX's maximum order size), every
    // price on the contract tick — BEFORE sending. The payload is NFO's shape with exchange "MCX"
    // (02 §2: verified fields; quantity in units and SL-L acceptance pending the MCX canary).
    if (inst.exchange === "MCX" || spec.instrument?.exchange === "MCX") {
      const facts = { exchange: inst.exchange, ...mcxFactsOf(inst, spec) };
      const prices: { trigger?: number; limit?: number } = {};
      if (trigger !== undefined) prices.trigger = trigger;
      if (limit !== undefined) prices.limit = limit;
      if (assertMcxOrder(spec, facts, prices).exitAboveFreeze) noteExitAboveFreeze(this.db, spec, facts.freezeQty!);
    }
    const payload: Record<string, string> = {
      variety: needsTrigger(spec) ? "STOPLOSS" : "NORMAL",
      ordertype: spec.kind,
      transactiontype: spec.side,
      producttype: productType(spec.product),
      duration: "DAY",
      price: limit === undefined ? "0" : String(limit),
      triggerprice: trigger === undefined ? "0" : String(trigger),
      squareoff: "0",
      stoploss: "0",
      quantity: String(spec.qty),
      tradingsymbol: inst.tradingsymbol,
      symboltoken: inst.symboltoken,
      exchange: inst.exchange,
    };
    const out: PlacedOrder = { orderId: "" };
    if (trigger !== undefined) out.triggerPrice = trigger;
    if (limit !== undefined) out.limitPrice = limit;
    return { payload, out };
  }

  /**
   * Wave 2 F1 — the contract a spec trades. A keyed spec resolves BY KEY (the position's own
   * contract, whatever the symbol maps to today). Only a legacy spec with no key re-resolves its
   * symbol (v1 equity behaviour). Every failure throws before anything is sent.
   */
  private instrumentFor(spec: OrderSpec): TradedInstrument {
    const key = spec.instrument;
    if (key === undefined) return this.resolver.resolve(spec.symbol);
    // R1a review LOW — the position's stored contract, when the master cannot supply it.
    // F3 — with its stored lot size (an NFO order is still lot-checked; its freeze is unknown).
    const stored = (): TradedInstrument | null => {
      if (!(key.tradingsymbol && key.tickSize && key.tickSize > 0)) return null;
      const s: TradedInstrument = { tradingsymbol: key.tradingsymbol, symboltoken: key.token, tickSize: key.tickSize, exchange: key.exchange };
      if (key.lotSize !== undefined) s.lotSize = key.lotSize;
      // MCX M6 — the stored quantity unit (an MCX order without one is refused by assertMcxOrder).
      if (key.qtyUnit !== undefined) s.qtyUnit = key.qtyUnit;
      return s;
    };
    if (this.resolver.byKey) {
      let c;
      try {
        c = this.resolver.byKey(key);
      } catch (e) {
        const s = stored();
        if (s) return s;
        throw new BrokerError("INSTRUMENT_UNKNOWN", e instanceof Error ? e.message : String(e));
      }
      // An equity key must belong to the spec's symbol — a mismatch means a wiring bug, and an
      // order on the wrong stock is worse than no order.
      if (c.kind === "EQ" && c.underlying !== spec.symbol) {
        throw new BrokerError(
          "INSTRUMENT_MISMATCH",
          `AngelBroker: key ${key.exchange}:${key.token} is ${c.underlying}, not ${spec.symbol}`,
        );
      }
      // F3 — the snapshot's lot size must be the master's for the same token (a token's lot size
      // never changes; a disagreement is a wiring bug, and the quantity would be wrong).
      if (c.kind === "FUT" && key.lotSize !== undefined && key.lotSize !== c.lotSize) {
        throw new BrokerError(
          "INSTRUMENT_MISMATCH",
          `AngelBroker: ${key.exchange}:${key.token} has lot size ${c.lotSize} in the master, the spec says ${key.lotSize}`,
        );
      }
      // MCX M6 — the same for the quantity unit: a snapshot whose unit disagrees with the spec table's
      // would send the wrong quantity (×lotsize, or ÷lotsize).
      if (c.exchange === "MCX" && key.qtyUnit !== undefined && key.qtyUnit !== c.qtyUnit) {
        throw new BrokerError(
          "INSTRUMENT_MISMATCH",
          `AngelBroker: ${key.exchange}:${key.token} counts quantity in ${c.qtyUnit ?? "an unknown unit"} per the master, the spec says ${key.qtyUnit}`,
        );
      }
      return c;
    }
    // A resolver without byKey (small fixtures): accept the key only if the symbol agrees.
    let inst: Instrument;
    try {
      inst = this.resolver.resolve(spec.symbol);
    } catch (e) {
      const s = stored();
      if (s) return s;
      throw e;
    }
    if (inst.exchange !== key.exchange || inst.symboltoken !== key.token) {
      throw new BrokerError(
        "INSTRUMENT_MISMATCH",
        `AngelBroker: ${spec.symbol} resolves to ${inst.exchange}:${inst.symboltoken}, spec key is ${key.exchange}:${key.token}`,
      );
    }
    return inst;
  }

  // ── v1 LONG conveniences (fixed specs through placeOrder; payloads unchanged) ─────────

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
    // Return the tick-rounded trigger the broker actually holds (not the raw level).
    return { orderId: r.orderId, price: r.triggerPrice! };
  }

  async placeTarget(
    symbol: string,
    qty: number,
    limitPrice: number,
    product: Product,
  ): Promise<ProtectiveOrderResult> {
    const r = await this.placeOrder(v1LongSpec.target(symbol, qty, limitPrice, product));
    // Return the tick-rounded limit price the broker actually holds.
    return { orderId: r.orderId, price: r.limitPrice! };
  }

  async cancelOrder(orderId: OrderId, opts: { variety?: "NORMAL" | "STOPLOSS" } = {}): Promise<void> {
    // variety MUST match the live order (research §2). Source of truth = the persisted
    // positions row (Task H.1): the in-memory map this used to consult was lost on restart.
    // findVarietyForOrderId returns STOPLOSS iff the id appears as `sl_order_id` on any row;
    // everything else (entry, target, unknown) defaults to NORMAL — the variety those orders
    // were placed with. An unknown id is logged: that means the cancel target was placed by
    // a different process and our DB has nothing to say about it, which is a soft anomaly.
    // R1b — an explicit variety (the supervisor knows it from the order book) wins; else the
    // positions row, then the order's own intent (a stale re-placed stop is in orders only).
    let variety = opts.variety ?? positionsRepo.findVarietyForOrderId(this.db, orderId);
    if (variety === "NORMAL" && opts.variety === undefined) {
      const intent = ordersRepo.getByBrokerOrderId(this.db, orderId);
      if (intent && intent.kind.startsWith("STOPLOSS")) variety = "STOPLOSS";
    }
    if (variety === "NORMAL" && opts.variety === undefined && !ordersRepo.getByBrokerOrderId(this.db, orderId)) {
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

  /** F3 review MEDIUM-4 — the last cached price regardless of age, when the source exposes it. */
  getLastLtp(symbol: string): { price: number; ageMs: number } | undefined {
    const src = this.ltpSource as LtpSource & { getLastLtp?: (s: string) => { price: number; ageMs: number } | undefined };
    try {
      return src.getLastLtp?.(symbol);
    } catch {
      return undefined;
    }
  }

  /** v2 Batch A — tick age from the warm feed, when the source exposes it. */
  getLtpAgeUs(symbol: string): number | undefined {
    const src = this.ltpSource as LtpSource & { getTickAgeUs?: (s: string) => number | undefined };
    return src.getTickAgeUs?.(symbol);
  }

  async listOpenPositions(_mode?: "paper" | "live", opts: ReadOpts = {}): Promise<BrokerPosition[]> {
    const rows = await this.rest.post<PositionRow[] | null>(GET_POSITION, {}, timeoutOf(opts));
    if (!rows) {
      if (opts.nullIsUnreadable) throw new BrokerError("EMPTY_RESPONSE", "getPosition returned data:null (unreadable while positions are open)");
      return [];
    }
    const out: BrokerPosition[] = [];
    for (const r of rows) {
      const net = Number(r.netqty);
      // A flat (0) or unparseable row is not a position.
      if (!Number.isFinite(net) || net === 0) continue;
      let product: Product;
      try {
        product = toProduct(r.producttype);
      } catch {
        // R1b — a product we do not trade (MARGIN, BO, …): skip it and alert once, rather than
        // let the (total) mapping throw and abort the supervisor's whole pass.
        this.noteUnmappedProduct(r);
        continue;
      }
      const pos: BrokerPosition = {
        symbol: this.viewSymbol(r, r.symbolname ?? r.tradingsymbol),
        qty: Math.abs(net),
        product,
      };
      // Batch B — a negative netqty is a net SHORT (intraday). Longs keep the v1 shape.
      // R1b — except on DELIVERY: that is a sale of holdings (a CNC exit), never a short.
      if (net < 0) {
        if (product === "CNC") pos.holdingSale = true;
        else pos.side = "SHORT";
      }
      const instrument = rowKey(r);
      if (instrument) pos.instrument = instrument;
      out.push(pos);
    }
    return out;
  }

  /** R1b — delivery holdings (settled + T1) as CNC LONG positions (getHolding). */
  async listHoldings(_mode?: "paper" | "live", opts: ReadOpts = {}): Promise<BrokerPosition[]> {
    const rows = await this.rest.post<HoldingRow[] | null>(GET_HOLDING, {}, timeoutOf(opts));
    if (!rows) return [];
    const out: BrokerPosition[] = [];
    for (const r of rows) {
      const qty = Number(r.quantity ?? 0) + Number(r.t1quantity ?? 0);
      if (!Number.isFinite(qty) || qty <= 0) continue;
      const h: BrokerPosition = { symbol: r.symbolname ?? r.tradingsymbol.replace(/-EQ$/, ""), qty, product: "CNC" };
      const instrument = rowKey(r);
      if (instrument) h.instrument = instrument;
      out.push(h);
    }
    return out;
  }

  /**
   * Wave 2 F3 — the symbol a broker-book row is reported under. Equity: `equitySymbol` (unchanged).
   * A derivative exchange (NFO; MCX since MCX M1): Angel's `symbolname` is the UNDERLYING ("NIFTY",
   * "GOLDM"), shared by every expiry, and our rows are keyed by the alert symbol ("NIFTY1!",
   * "MCX:GOLDM1!"). So such a row reports the symbol of the LIVE position that holds that exact
   * contract — EXCHANGE + token (MCX shares 117 tokens with NSE / NFO); open / pending first, then the
   * newest — else the contract's full tradingsymbol, never the bare underlying. The supervisor's
   * symbol matching then sees our futures position as ours (an MCX one used to read as flat: its
   * stop and target were cancelled), and an unknown one as an orphan of a specific contract.
   */
  private viewSymbol(r: { exchange?: string; symboltoken?: string; tradingsymbol: string }, equitySymbol: string): string {
    if (!isDerivativeExchange(r.exchange) || !r.symboltoken) return equitySymbol;
    const row = this.db
      .query<{ symbol: string }, [string, string]>(
        `SELECT symbol FROM positions WHERE mode = 'live' AND inst_exchange = ? AND inst_token = ?
          ORDER BY CASE WHEN status IN ('open', 'pending') THEN 0 ELSE 1 END, id DESC LIMIT 1`,
      )
      .get(r.exchange!, r.symboltoken);
    return row?.symbol ?? r.tradingsymbol;
  }

  /** Rows already alerted as unmappable (one audit row per row per process). */
  private readonly unmappedSeen = new Set<string>();

  private noteUnmappedProduct(r: PositionRow): void {
    const key = `${r.exchange ?? ""}:${r.symboltoken ?? r.tradingsymbol}:${r.producttype}`;
    if (this.unmappedSeen.has(key)) return;
    this.unmappedSeen.add(key);
    getLogger().warn("broker_position_unmapped_product", { tradingsymbol: r.tradingsymbol, producttype: r.producttype });
    auditRepo.append(
      this.db,
      "error",
      JSON.stringify({ tradingsymbol: r.tradingsymbol, producttype: r.producttype, netqty: r.netqty }),
      null,
      `broker_position_unmapped_product:${r.producttype}`,
    );
  }

  /**
   * Broker interface: normalised view of getOrderBook (research §3). SmartAPI's `orderstatus`
   * is free-form ("complete", "open", "cancelled", "rejected", "trigger pending", …); we map
   * working states (open / trigger pending) to "open" and the obvious terminals through. The
   * reconciler uses this to decide whether a DB-tracked order id is still live at the broker.
   * Rate-limited 1/s — call sparingly (once at boot for v1).
   */
  async listOrders(_mode?: "paper" | "live", opts: ReadOpts = {}): Promise<BrokerOrder[]> {
    const rows = await this.rest.post<OrderBookRow[] | null>(GET_ORDER_BOOK, {}, timeoutOf(opts));
    if (!rows) return [];
    return rows.map((r) => {
      const status = normaliseOrderStatus(r.orderstatus);
      const side: "BUY" | "SELL" = r.transactiontype === "SELL" ? "SELL" : "BUY";
      // R1 review nit — the bare symbol, like the trade book (the book may omit symbolname).
      const symbol = this.viewSymbol(r, r.symbolname ?? r.tradingsymbol.replace(/-EQ$/, ""));
      const out: BrokerOrder = {
        orderId: r.orderid,
        symbol,
        qty: Number(r.quantity),
        side,
        status,
      };
      const avg = r.averageprice === undefined ? NaN : Number(r.averageprice);
      if (Number.isFinite(avg) && avg > 0) out.avgPrice = avg;
      const instrument = rowKey(r);
      if (instrument) out.instrument = instrument;
      if (typeof r.ordertag === "string" && r.ordertag !== "") out.ordertag = r.ordertag;
      const trig = r.triggerprice === undefined ? NaN : Number(r.triggerprice);
      if (Number.isFinite(trig) && trig > 0) out.triggerPrice = trig;
      const px = r.price === undefined ? NaN : Number(r.price);
      if (Number.isFinite(px) && px > 0) out.limitPrice = px;
      const filled = r.filledshares === undefined ? NaN : Number(r.filledshares);
      if (Number.isFinite(filled) && filled >= 0) out.filledQty = filled;
      // F3 review HIGH-2 — keep the raw status; a working stop says whether its trigger was hit.
      if (typeof r.orderstatus === "string") out.rawStatus = r.orderstatus;
      const isStop = (r.ordertype ?? "").startsWith("STOPLOSS") || r.variety === "STOPLOSS";
      if (isStop && status === "open") out.triggered = (r.orderstatus ?? "").toLowerCase() !== "trigger pending";
      return out;
    });
  }

  /**
   * Wave 2 R1a — normalised getTradeBook (today's executions). The unknown-order resolver reads
   * it after the order book has not shown a tagged order. Whether rows carry `ordertag` is
   * unverified; without it this read cannot match anything and the resolver relies on the net
   * position cross-check.
   */
  async listTrades(_mode?: "paper" | "live", opts: ReadOpts = {}): Promise<BrokerTrade[]> {
    const rows = await this.rest.post<TradeBookRow[] | null>(GET_TRADE_BOOK, {}, timeoutOf(opts));
    if (!rows) return [];
    return rows.map((r) => {
      const t: BrokerTrade = {
        orderId: r.orderid,
        // The trade book may carry only the tradingsymbol ("RELIANCE-EQ"): use the bare name.
        symbol: this.viewSymbol(r, r.symbolname ?? r.tradingsymbol.replace(/-EQ$/, "")),
        side: r.transactiontype === "SELL" ? "SELL" : "BUY",
        qty: Number(r.fillsize ?? 0),
      };
      const px = r.fillprice === undefined ? NaN : Number(r.fillprice);
      if (Number.isFinite(px) && px > 0) t.price = px;
      const instrument = rowKey(r);
      if (instrument) t.instrument = instrument;
      if (typeof r.ordertag === "string" && r.ordertag !== "") t.ordertag = r.ordertag;
      // R3b — the product, so the supervisor never mistakes the trader's CNC trades for our MIS
      // ones. An unmapped producttype (MARGIN, BO …) stays UNKNOWN — never guessed as MIS.
      if (typeof r.producttype === "string") {
        try {
          t.product = toProduct(r.producttype);
        } catch {
          /* unknown product: left absent */
        }
      }
      return t;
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
  private async place(payload: Record<string, string>, timeoutMs?: number): Promise<OrderId> {
    const data = await this.rest.post<PlaceOrderResponse | null>(PLACE_ORDER, payload, timeoutMs !== undefined ? { timeoutMs } : {});
    // R1a review H2 — `status:true` with no data / no order id: the order may well be in the
    // book, we just cannot tell which one. Ambiguous (resolved by ordertag), never a TypeError,
    // and an empty string is never handed back as an order id.
    const id = data && typeof data === "object" ? (data as { orderid?: unknown }).orderid : undefined;
    if (typeof id !== "string" || id.trim() === "") {
      throw new BrokerError("EMPTY_RESPONSE", "SmartAPI placeOrder returned success without an order id");
    }
    return id;
  }
}

/** F3 — the contract an order trades, with the NFO / MCX facts the adapter validates against. */
type TradedInstrument = Instrument & { lotSize?: number; freezeQty?: number; qtyUnit?: QtyUnit | null };

/**
 * MCX M6 — the lot size, quantity unit and maximum order size of an MCX order: the master's (byKey),
 * else the spec's stored snapshot (lot size, unit); the freeze quantity comes from the master only.
 */
function mcxFactsOf(inst: TradedInstrument, spec: OrderSpec): { lotSize?: number; qtyUnit?: QtyUnit | null; freezeQty?: number; tickSize?: number } {
  const out: { lotSize?: number; qtyUnit?: QtyUnit | null; freezeQty?: number; tickSize?: number } = { tickSize: inst.tickSize };
  const lot = inst.lotSize ?? spec.instrument?.lotSize;
  if (lot !== undefined) out.lotSize = lot;
  const unit = inst.qtyUnit !== undefined ? inst.qtyUnit : spec.instrument?.qtyUnit;
  if (unit !== undefined) out.qtyUnit = unit;
  if (inst.freezeQty !== undefined) out.freezeQty = inst.freezeQty;
  return out;
}

/** A read's explicit timeout as SmartApiRest.post options (absent → the client's default). */
function timeoutOf(opts: ReadOpts): { timeoutMs?: number } {
  return opts.timeoutMs !== undefined ? { timeoutMs: opts.timeoutMs } : {};
}

/**
 * The instrument key of a getPosition / getOrderBook / getTradeBook row, when it carries exchange +
 * token on an exchange we model (NSE, BSE, NFO, MCX — MCX M1: an MCX row used to carry no key, so an
 * orphan could only be matched by its bare underlying name).
 */
function rowKey(r: { exchange?: string; symboltoken?: string }): InstrumentKey | undefined {
  if (!r.symboltoken || !isInstrumentExchange(r.exchange)) return undefined;
  return { exchange: r.exchange, token: r.symboltoken };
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
