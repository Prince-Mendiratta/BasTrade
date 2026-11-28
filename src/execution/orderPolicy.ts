// ORDER-TYPE POLICY — the single seam that decides WHICH broker order types BasTrade uses.
//
// Why this module exists: every order the system places (the entry, the protective stop, the
// target, and the flatten / square-off) is built HERE, keyed by (purpose, position side). The
// brokers only execute the resulting OrderSpec; the order manager only asks the policy for a
// spec. Nothing else in the codebase chooses an order type.
//
// NSE now bans MARKET orders for algorithmic orders. Prince will decide a swap to LIMIT entries
// and SL-Limit stops. When that decision lands it MUST be a policy change only — write a new
// OrderTypePolicy (or edit CURRENT_ORDER_POLICY) and point CURRENT_ORDER_POLICY at it. No edits
// to the engine (src/engine/*) or the order manager (src/execution/orderManager.ts) are needed:
// the brokers already execute every OrderKind (MARKET, LIMIT, STOPLOSS_MARKET, STOPLOSS_LIMIT)
// on both sides. A LIMIT entry can read a reference price from `EntryOrderRequest.quote` (the
// warm in-memory LTP); a flatten gets `refPrice` (the known fill). See tests/unit/orderPolicy.test.ts
// for a worked LIMIT + SL-Limit policy driving the unchanged order manager.
//
// The CURRENT policy reproduces v1 exactly for LONG positions and mirrors it for SHORTS:
//
//   purpose  │ LONG                                  │ SHORT
//   ─────────┼───────────────────────────────────────┼───────────────────────────────────────
//   entry    │ MARKET BUY                            │ MARKET SELL
//   stop     │ STOPLOSS_MARKET SELL, nearest tick    │ STOPLOSS_MARKET BUY, rounded DOWN
//   target   │ LIMIT SELL, nearest tick              │ LIMIT BUY, rounded UP
//   flatten  │ MARKET SELL                           │ MARKET BUY
//
// Every spec carries the request's routing lane (`mode`): the gauntlet's lane for an entry, the
// POSITION's persisted mode for its stop / target / flatten. Rounding is per price
// (triggerRounding / limitRounding) so an SL-Limit can round trigger and limit independently.
//
// Short rounding is directed toward the fill so a short never risks more than the configured
// SL% and never asks for more than the configured target% (the long side keeps v1's nearest-
// tick rounding byte-for-byte; moving it to the same convention would be a policy edit here).

import type { OrderSpec, TickRounding } from "../broker/types.ts";
import type { PositionSide, Product } from "../engine/types.ts";
import { entryOrderSide, exitOrderSide } from "../engine/side.ts";

interface OrderRequestBase {
  symbol: string;
  qty: number;
  product: Product;
  positionSide: PositionSide;
  /**
   * The routing lane, copied verbatim onto the spec for RoutingBroker. Entry: the gauntlet's lane
   * (K.3). Stop / target / flatten: the POSITION's persisted mode (never a fresh lookup).
   */
  mode?: "paper" | "live";
}

/** Copy the request's lane onto a spec (only when given — absent stays absent). */
function withMode(spec: OrderSpec, req: OrderRequestBase): OrderSpec {
  if (req.mode !== undefined) spec.mode = req.mode;
  return spec;
}

export interface EntryOrderRequest extends OrderRequestBase {
  /**
   * Lazily read a reference price (the warm in-memory LTP). Throws if the feed is cold. A MARKET
   * policy never calls it; a LIMIT-entry policy derives its limit from it.
   */
  quote?: () => number;
}

export interface ProtectiveOrderRequest extends OrderRequestBase {
  /** The raw (pre-tick-rounding) protective level derived from the actual fill. */
  level: number;
}

export interface FlattenOrderRequest extends OrderRequestBase {
  /** Best known reference price (the entry fill) — for a policy that flattens with a LIMIT. */
  refPrice?: number;
}

export interface OrderTypePolicy {
  readonly name: string;
  entry(req: EntryOrderRequest): OrderSpec;
  stop(req: ProtectiveOrderRequest): OrderSpec;
  target(req: ProtectiveOrderRequest): OrderSpec;
  flatten(req: FlattenOrderRequest): OrderSpec;
}

/** v1 order types: MARKET entry, SL-M stop, LIMIT target, MARKET flatten — side-mirrored. */
export const MARKET_SLM_LIMIT_POLICY: OrderTypePolicy = {
  name: "market-slm-limit",

  entry(req) {
    return withMode(
      {
        purpose: "entry",
        positionSide: req.positionSide,
        symbol: req.symbol,
        qty: req.qty,
        product: req.product,
        side: entryOrderSide(req.positionSide),
        kind: "MARKET",
      },
      req,
    );
  },

  stop(req) {
    const triggerRounding: TickRounding = req.positionSide === "SHORT" ? "down" : "nearest";
    return withMode({
      purpose: "stop",
      positionSide: req.positionSide,
      symbol: req.symbol,
      qty: req.qty,
      product: req.product,
      side: exitOrderSide(req.positionSide),
      kind: "STOPLOSS_MARKET",
      triggerPrice: req.level,
      triggerRounding,
    }, req);
  },

  target(req) {
    const limitRounding: TickRounding = req.positionSide === "SHORT" ? "up" : "nearest";
    return withMode({
      purpose: "target",
      positionSide: req.positionSide,
      symbol: req.symbol,
      qty: req.qty,
      product: req.product,
      side: exitOrderSide(req.positionSide),
      kind: "LIMIT",
      limitPrice: req.level,
      limitRounding,
    }, req);
  },

  flatten(req) {
    return withMode({
      purpose: "flatten",
      positionSide: req.positionSide,
      symbol: req.symbol,
      qty: req.qty,
      product: req.product,
      side: exitOrderSide(req.positionSide),
      kind: "MARKET",
    }, req);
  },
};

/** The policy the running system uses. Swapping order types = pointing this elsewhere. */
export const CURRENT_ORDER_POLICY: OrderTypePolicy = MARKET_SLM_LIMIT_POLICY;
