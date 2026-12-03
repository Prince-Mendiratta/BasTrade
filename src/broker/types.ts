/**
 * Broker port — broker-neutral interface for placing and managing orders.
 *
 * Both MockBroker (tests) and AngelBroker (live, lean fetch + ws path) implement
 * this interface. No Angel-specific concepts (symboltoken, jwt, etc.) appear here —
 * only trading intent.
 */

import type { InstrumentKey, PositionSide, Product, QtyUnit } from "../engine/types.ts";

/**
 * R1a review M6 — options for a broker READ. `timeoutMs` overrides the REST read timeout (the
 * unknown-order resolver uses ~2 s so a lookup cannot stretch the naked window).
 */
/**
 * The instrument an order trades: its key, plus (follow-up orders) the position's stored
 * tradingsymbol + tick so a scrip-master miss cannot block protecting a position we hold.
 */
export interface InstrumentRef extends InstrumentKey {
  tradingsymbol?: string;
  /** Rupees. */
  tickSize?: number;
  /**
   * Wave 2 F3 — FUT only (absent on equity, so equity specs stay byte-identical): the contract kind
   * and its units per lot, from the position's snapshot. The adapters validate qty against it.
   */
  kind?: "FUT";
  lotSize?: number;
  /**
   * MCX M6 — MCX only (absent on every NSE / NFO spec, so their specs stay byte-identical): what the
   * order quantity counts, from the position's snapshot. assertMcxOrder refuses an MCX order without it.
   */
  qtyUnit?: QtyUnit | null;
}

export interface ReadOpts {
  timeoutMs?: number;
  /**
   * R1 final (G1) — listOpenPositions only: a `data:null` position book is UNREADABLE (throw)
   * rather than flat. The supervisor sets it while the lane has open rows: Angel returns null
   * both for an empty account and on a glitch, and only the former may be read as flat.
   */
  nullIsUnreadable?: boolean;
}

/** Opaque string alias for a broker-assigned order id. */
export type OrderId = string;

// ── Order construction seam (Batch B) ─────────────────────────────────────────────────
// Every order the system places is described by ONE broker-neutral OrderSpec, produced by the
// order-type policy (src/execution/orderPolicy.ts) and executed by Broker.placeOrder. Brokers
// translate a spec verbatim — they never decide WHICH order type to use. That is the seam that
// lets an order-type change (e.g. MARKET → LIMIT, SL-M → SL-Limit) be a policy-only edit.

/** Transaction side of a single order (not the position's side). */
export type OrderSide = "BUY" | "SELL";

/**
 * Why the order exists in a position's lifecycle. Wave 2 F3 — `roll_exit` / `roll_entry` are the two
 * legs of a futures rollover (close the old contract, then open the next one). F3 defines their
 * specs only; the rollover itself is F8.
 */
export type OrderPurpose = "entry" | "stop" | "target" | "flatten" | "roll_exit" | "roll_entry";

/** Exchange order type. Mirrors SmartAPI's `ordertype` enum. */
export type OrderKind = "MARKET" | "LIMIT" | "STOPLOSS_MARKET" | "STOPLOSS_LIMIT";

/**
 * How a live broker must snap a price to the symbol's tick. "nearest" is v1's half-up
 * rounding; "up"/"down" are directed (see roundToTickDirected).
 */
export type TickRounding = "nearest" | "up" | "down";

export interface OrderSpec {
  purpose: OrderPurpose;
  /** The side of the POSITION this order opens or protects/closes. */
  positionSide: PositionSide;
  symbol: string;
  /** Positive integer share count. */
  qty: number;
  product: Product;
  /** Transaction side of THIS order. */
  side: OrderSide;
  kind: OrderKind;
  /** Raw trigger level (pre-tick-rounding). Required for STOPLOSS_*; absent otherwise. */
  triggerPrice?: number;
  /** Raw limit price (pre-tick-rounding). Required for LIMIT / STOPLOSS_LIMIT; absent otherwise. */
  limitPrice?: number;
  /**
   * Tick-rounding direction a live broker applies to `triggerPrice`. Absent = "nearest" (v1).
   * Separate from `limitRounding` so an SL-Limit can round its trigger and limit independently.
   */
  triggerRounding?: TickRounding;
  /** Tick-rounding direction a live broker applies to `limitPrice`. Absent = "nearest" (v1). */
  limitRounding?: TickRounding;
  /**
   * The routing lane this order belongs to. RoutingBroker honours it; concrete brokers ignore it.
   *   • entry — K.3: the lane the gauntlet evaluated against.
   *   • stop / target / flatten — the POSITION's persisted mode, so a global_paper_mode flip
   *     between entry and fill can never send a live position's protection to paper (or a
   *     paper position's to live).
   * Absent → RoutingBroker resolves the symbol's current lane (legacy callers only).
   */
  mode?: "paper" | "live";
  /**
   * Wave 2 F1 — the exact contract to trade. Entry: the intent's instrument. Stop / target /
   * flatten: the POSITION's snapshot — never a re-resolved symbol (after a futures roll the
   * symbol maps to a different contract). Live brokers place by this key; absent = a legacy
   * equity spec, resolved from `symbol` as in v1.
   */
  instrument?: InstrumentRef;
  /**
   * Wave 2 R1a — the client order tag (src/execution/ordertag.ts), ≤ 20 alphanumerics. The order
   * manager stamps one on every order after committing the order's intent row, so an order whose
   * REST outcome is ambiguous can be found in the order book. Angel sends it as `ordertag`; paper
   * and mock echo it. Absent on legacy/tool specs.
   */
  ordertag?: string;
}

/**
 * What the broker accepted. Prices are the ones the broker actually HOLDS (tick-rounded by
 * the live adapter), so the DB persists reality rather than the raw float level.
 */
export interface PlacedOrder {
  orderId: OrderId;
  triggerPrice?: number;
  limitPrice?: number;
}

/**
 * Result of placing a protective order. We return the price the broker actually HOLDS,
 * not the raw level we asked for: the live adapter rounds to the symbol's tick before
 * submission (Angel One rejects off-tick prices), so the persisted DB price must reflect
 * what the broker accepted — otherwise our records drift from reality by up to half a tick.
 */
export interface ProtectiveOrderResult {
  orderId: OrderId;
  /** The price the broker holds after any tick-rounding (trigger for SL, limit for target). */
  price: number;
}

/**
 * Lifecycle status of a broker order, normalised across brokers. The order-update stream
 * carries these. We only act on terminal-ish transitions we care about (FILLED), but the
 * full set lets a handler ignore intermediate/cancel events without crashing.
 */
export type OrderUpdateStatus = "FILLED" | "CANCELLED" | "REJECTED" | "OPEN";
// Wave 2 R1b — "OPEN" with filledQty > 0 is a PARTIAL fill of a still-working order.

/**
 * A single order-state change pushed by the broker. In production the Angel One
 * WSOrderUpdates feed (or a REST poller) translates raw events into these; in tests
 * MockBroker.markFilled emits one. The order manager's handleOrderUpdate consumes them.
 */
export interface OrderUpdate {
  orderId: OrderId;
  status: OrderUpdateStatus;
  /** Average traded price on a FILLED update; absent/0 otherwise. */
  avgPrice?: number;
  /**
   * Batch B — set by PaperBroker's end-of-day square-off so the order manager books the
   * resulting close as exit_reason 'eod' (no lockout) rather than by which protective order
   * happened to be force-filled. Absent on ordinary fills.
   */
  exitReason?: "eod";
  /**
   * v2 Batch A — exchange timestamp (epoch ms) when the broker payload carries one
   * (SmartAPI `exchorderupdatetime` / `exchtime`; SECOND resolution). Observability only.
   */
  exchangeTimeMs?: number;
  /** v2 Batch A — epoch µs when the update came off the socket. Observability only. */
  receivedAtUs?: number;
  /**
   * Wave 2 R1a — the order's client tag when the broker echoes it (paper and mock always do; the
   * Angel push payload is unverified, caveat (b)). Lets a fill be matched to its intent row.
   */
  ordertag?: string;
  /**
   * Wave 2 R1b — CUMULATIVE executed quantity of the order, when the broker reports it
   * (filledshares). On "OPEN" it marks a partial fill; on CANCELLED it is what filled before the
   * cancel. Absent on FILLED → the whole order quantity.
   */
  filledQty?: number;
  /** Wave 2 R1b — the order's total quantity, when reported. */
  qty?: number;
}

/** A subscriber invoked for every order update. */
export type OrderUpdateHandler = (update: OrderUpdate) => void | Promise<void>;

/**
 * Minimal open position shape returned by listOpenPositions().
 * The real broker adapter maps the SmartAPI response to this shape.
 *
 * Phase 4: RoutingBroker merges paper + live positions and tags each entry with the
 * routing mode so the dashboard's positions panel can render the paper/live pill.
 * Individual broker implementations may leave `mode` undefined; RoutingBroker sets it
 * when merging.
 */
export interface BrokerPosition {
  symbol: string;
  /** Always positive — the absolute share count. */
  qty: number;
  product: Product;
  mode?: "paper" | "live";
  /** Batch B — present ('SHORT') for a net-short position; absent means LONG. */
  side?: PositionSide;
  /** Wave 2 F1 — the contract, when the broker reports exchange + token. */
  instrument?: InstrumentKey;
  /**
   * Wave 2 R1b — a DELIVERY row with a negative net: today's sale of HOLDINGS (a CNC long being
   * exited), NOT a short. `qty` is the quantity sold; `side` is absent.
   */
  holdingSale?: true;
}

/**
 * Normalised order-book entry — what the reconciler (Task 1.11) reads to check whether a DB
 * order id is still live at the broker, what status it ended in, and (for completed orders)
 * the average traded price. SmartAPI's `orderstatus` strings (research §3) map to this enum
 * 1:1; "trigger pending" maps to "open" — both are working states for the reconciler.
 */
export type BrokerOrderStatus = "open" | "complete" | "cancelled" | "rejected";

/** One row from the broker's order book, normalised. */
export interface BrokerOrder {
  orderId: OrderId;
  symbol: string;
  qty: number;
  /** BUY or SELL — used to identify the flatten SELL when settling a protect_failed row. */
  side: "BUY" | "SELL";
  status: BrokerOrderStatus;
  /** Average traded price on a completed order; absent/0 otherwise. */
  avgPrice?: number;
  /** Phase 4: set by RoutingBroker when merging paper + live order books. */
  mode?: "paper" | "live";
  /** Wave 2 F1 — the contract, when the broker reports exchange + token. */
  instrument?: InstrumentKey;
  /** Wave 2 R1a — the client tag, when the broker reports it (Angel: unverified, caveat (a)). */
  ordertag?: string;
  /** Wave 2 R1a — the trigger / limit the broker holds (lets an adopted order record its price). */
  triggerPrice?: number;
  limitPrice?: number;
  /** Wave 2 R1b — cumulative executed quantity (filledshares), when reported. */
  filledQty?: number;
  /** R1 review — when the broker accepted the order (epoch ms), when reported. */
  placedAtMs?: number;
  /**
   * F3 review HIGH-2 — the broker's own status string (Angel: "trigger pending", "open", "complete",
   * "cancelled", …). `status` normalises "trigger pending" and "open" both to "open".
   */
  rawStatus?: string;
  /**
   * F3 review HIGH-2 — a WORKING stop order only: false while it waits for its trigger ("trigger
   * pending"), true once the trigger was hit and its limit is on the book unfilled ("open") — an
   * SL-L the market gapped through. Absent for other orders / states.
   */
  triggered?: boolean;
}

/**
 * Wave 2 R1a — one execution from the broker's trade book, normalised. Used to cross-check an
 * order whose outcome is unknown and that the order book does not show.
 */
export interface BrokerTrade {
  orderId: OrderId;
  symbol: string;
  side: "BUY" | "SELL";
  /** Executed quantity of this fill. */
  qty: number;
  price?: number;
  instrument?: InstrumentKey;
  /** The client tag, when the trade book reports it (Angel: unverified). */
  ordertag?: string;
  mode?: "paper" | "live";
  /**
   * R3b — the trade's product (Angel `producttype`: INTRADAY → MIS, DELIVERY → CNC, CARRYFORWARD →
   * NRML). Absent = unknown (an unmapped producttype): readers treat it as possibly any product.
   */
  product?: Product;
}

/**
 * Source of last-traded prices — the warm in-memory feed.
 *
 * The Broker's synchronous `getLtp` delegates to an LtpSource so the price feed
 * (WebSocket cache in production, a stub in tests) is injectable and swappable
 * independently of the order-placing REST path.
 *
 * Contract: `getLtp` throws `Error` if `symbol` has no fresh LTP (unknown symbol,
 * cold feed, or a stale tick). Callers treat a throw as "no price → skip the trade".
 */
export interface LtpSource {
  getLtp(symbol: string): number;
}

/**
 * A handler called for every incoming tick. PaperBroker subscribes via TickSource.onTick
 * so it can fill open simulated orders whose trigger/limit has been crossed. The handler
 * receives the bare symbol and rupee price (already converted from paise).
 */
export type TickHandler = (symbol: string, price: number) => void | Promise<void>;

/**
 * An LtpSource that ALSO emits a callback for every incoming tick. The PaperBroker
 * depends on this richer shape; the live LtpFeed implements it on top of the WebSocket
 * receive path, and a test stub fans synthesised ticks out the same way.
 */
export interface TickSource extends LtpSource {
  /** Subscribe to every incoming tick. Returns an unsubscribe function. */
  onTick(handler: TickHandler): () => void;
}

/**
 * Broker port — all network-bound methods are async.
 * getLtp is synchronous because it reads from a warm in-memory feed (no I/O on hot path).
 */
export interface Broker {
  /**
   * Batch B — THE order-construction seam. Place exactly the order `spec` describes (built by
   * the order-type policy). The order manager places every entry, stop, target and flatten
   * through this method only. Returns the broker order id plus the (tick-rounded) prices the
   * broker holds. Must reject a spec that lacks a price its `kind` requires.
   */
  placeOrder(spec: OrderSpec): Promise<PlacedOrder>;

  // ── v1 LONG-only conveniences ────────────────────────────────────────────────────────
  // Kept for tools/tests and existing callers. Each is a fixed v1 LONG spec routed through
  // placeOrder; the order manager no longer calls them (it goes through the policy).

  /**
   * Place a market buy order for `qty` shares of `symbol`.
   * `qty` must be a positive integer.
   * Returns the broker-assigned order id.
   *
   * Batch K.3 — `mode` is optional and only consumed by RoutingBroker, which uses it to
   * route by the lane the gauntlet evaluated against (closes the race where
   * global_paper_mode could flip between gauntlet evaluation and broker placement).
   * Other broker implementations (Angel, Paper, Mock) ignore it.
   */
  placeMarketBuy(symbol: string, qty: number, product: Product, mode?: "paper" | "live"): Promise<OrderId>;

  /**
   * Place a market SELL order for `qty` shares of `symbol` — the FLATTEN path. Used to
   * close out a just-filled long when its mandatory stop-loss could not be placed (so we
   * never sit naked-and-unprotected), and later for the EOD square-off. `qty` must be a
   * positive integer. Returns the broker-assigned order id.
   */
  placeMarketSell(symbol: string, qty: number, product: Product): Promise<OrderId>;

  /**
   * Place a stop-loss (STOPLOSS_MARKET) order.
   * Triggers when the price touches `triggerPrice`.
   * `qty` must be a positive integer.
   * Returns the order id PLUS the price the broker actually holds (tick-rounded in the
   * live adapter) so callers persist what the broker accepted, not the raw level.
   */
  placeStopLoss(
    symbol: string,
    qty: number,
    triggerPrice: number,
    product: Product,
  ): Promise<ProtectiveOrderResult>;

  /**
   * Place a limit sell (target) order at `limitPrice`.
   * `qty` must be a positive integer.
   * Returns the order id PLUS the broker-held (tick-rounded) limit price.
   */
  placeTarget(
    symbol: string,
    qty: number,
    limitPrice: number,
    product: Product,
  ): Promise<ProtectiveOrderResult>;

  /**
   * Cancel an open order by its id.
   * Resolves when the cancellation request has been acknowledged.
   */
  cancelOrder(orderId: OrderId, opts?: { variety?: "NORMAL" | "STOPLOSS" }): Promise<void>;

  /**
   * Return the last traded price for `symbol` from the warm in-memory feed.
   *
   * Contract: throws `Error` if `symbol` has never had an LTP set (unknown symbol).
   * Callers (e.g. the price-band guard) must handle this by treating it as a missing
   * LTP and skipping the trade rather than crashing the process.
   */
  getLtp(symbol: string): number;

  /**
   * Return all currently open positions held via this broker session.
   * Implementations must reflect actual net long exposure (real positions held),
   * not merely pending/unfilled orders.
   */
  listOpenPositions(mode?: "paper" | "live", opts?: ReadOpts): Promise<BrokerPosition[]>;

  /**
   * Return the broker's order book — every order placed (or visible) for this session today,
   * with its current normalised status. The reconciler (Task 1.11) consumes this to check
   * whether DB-tracked order ids are still live (status "open") and to settle protect_failed
   * rows from a SELL fill's avgPrice. The AngelBroker calls getOrderBook (rate-limited 1/s);
   * the MockBroker maps its in-memory list.
   *
   * Wave 2 R1a — `mode` (RoutingBroker only) reads just that lane's book, so resolving a live
   * order never depends on the paper book (and vice versa). Concrete brokers ignore it; the
   * same holds for listOpenPositions(mode).
   */
  listOrders(mode?: "paper" | "live", opts?: ReadOpts): Promise<BrokerOrder[]>;

  /**
   * Wave 2 R1a (OPTIONAL) — today's trade book (executions). Used to cross-check an order whose
   * outcome is unknown and that the order book does not show. `mode` (RoutingBroker only) reads
   * just that lane; concrete brokers ignore it.
   */
  listTrades?(mode?: "paper" | "live", opts?: ReadOpts): Promise<BrokerTrade[]>;

  /**
   * Wave 2 R1b (OPTIONAL) — modify a WORKING order in place to `spec` (the full new order: same
   * kind/side, new qty and/or prices). Used to grow a stop/target as a partial entry fill grows,
   * so the position is never covered by two stops at once. Rejects if the order is not working.
   */
  modifyOrder?(orderId: OrderId, spec: OrderSpec): Promise<PlacedOrder>;

  /**
   * Wave 2 R1b (OPTIONAL) — delivery holdings (settled + T1), as CNC LONG positions. A CNC
   * position bought on an earlier day lives here, not in the day's net positions.
   */
  listHoldings?(mode?: "paper" | "live", opts?: ReadOpts): Promise<BrokerPosition[]>;

  /**
   * Subscribe to order-state changes (fills, cancels, rejects). Returns an unsubscribe fn.
   *
   * This is the event-driven seam that replaces the old "fill = LTP" synchronous hack:
   * the order manager registers handleOrderUpdate here, and the broker drives it when an
   * order's state changes. In production the Angel One WSOrderUpdates feed (or a REST
   * poller) emits these (Task 1.12); MockBroker.markFilled emits them in tests.
   */
  onOrderUpdate(handler: OrderUpdateHandler): () => void;

  /**
   * v2 Batch A (observability, OPTIONAL) — age in µs of the LTP `getLtp(symbol)` would return,
   * or undefined if unknown. Read once per webhook to record tick age at decision time.
   */
  getLtpAgeUs?(symbol: string): number | undefined;

  /**
   * F3 review MEDIUM-4 (OPTIONAL) — the LAST cached price for `symbol` (a feed label) and its age,
   * IGNORING the staleness rule getLtp applies; undefined if none was ever received. Only an exit's
   * price falls back to it (a flatten on a stale feed), never an entry or a gate.
   */
  getLastLtp?(symbol: string): { price: number; ageMs: number } | undefined;
}
