// Shared OrderSpec helpers for the broker implementations (Batch B).
//
//   • assertWellFormedSpec — every broker's placeOrder calls this first, so a spec that lacks
//     a price its kind requires (or carries a non-finite one) is rejected BEFORE any order
//     leaves the process. Never send `triggerprice: "undefined"` to an exchange.
//   • v1LongSpec — the fixed v1 LONG specs behind the legacy placeMarketBuy / placeMarketSell /
//     placeStopLoss / placeTarget conveniences. These are NOT the order-type policy: they are
//     exactly what their names say, regardless of what the policy currently chooses.

import type { OrderSpec } from "./types.ts";
import type { Product } from "../engine/types.ts";
import { BrokerError } from "./smartApiRest.ts";

/** True when `kind` needs a trigger price. */
export function needsTrigger(spec: Pick<OrderSpec, "kind">): boolean {
  return spec.kind === "STOPLOSS_MARKET" || spec.kind === "STOPLOSS_LIMIT";
}

/** True when `kind` needs a limit price. */
export function needsLimit(spec: Pick<OrderSpec, "kind">): boolean {
  return spec.kind === "LIMIT" || spec.kind === "STOPLOSS_LIMIT";
}

/** Throw if `spec` is missing (or has a non-finite) price its kind requires, or a bad qty. */
export function assertWellFormedSpec(spec: OrderSpec): void {
  if (!Number.isInteger(spec.qty) || spec.qty <= 0) {
    throw new BrokerError("INVALID_ORDER_SPEC", `OrderSpec: qty must be a positive integer, got ${spec.qty}`);
  }
  if (needsTrigger(spec) && !(typeof spec.triggerPrice === "number" && Number.isFinite(spec.triggerPrice))) {
    throw new BrokerError("INVALID_ORDER_SPEC", `OrderSpec: ${spec.kind} ${spec.purpose} requires a finite triggerPrice`);
  }
  if (needsLimit(spec) && !(typeof spec.limitPrice === "number" && Number.isFinite(spec.limitPrice))) {
    throw new BrokerError("INVALID_ORDER_SPEC", `OrderSpec: ${spec.kind} ${spec.purpose} requires a finite limitPrice`);
  }
  // Wave 2 R1a — Angel caps ordertag at 20 chars; its charset is undocumented, so alphanumeric only.
  if (spec.ordertag !== undefined && !ORDERTAG_RE.test(spec.ordertag)) {
    throw new BrokerError("INVALID_ORDER_SPEC", `OrderSpec: ordertag must be 1-20 alphanumerics, got "${spec.ordertag}"`);
  }
}

const ORDERTAG_RE = /^[A-Za-z0-9]{1,20}$/;

/** The fixed v1 LONG specs behind the legacy Broker convenience methods. */
export const v1LongSpec = {
  marketBuy(symbol: string, qty: number, product: Product, mode?: "paper" | "live"): OrderSpec {
    const spec: OrderSpec = {
      purpose: "entry",
      positionSide: "LONG",
      symbol,
      qty,
      product,
      side: "BUY",
      kind: "MARKET",
    };
    if (mode !== undefined) spec.mode = mode;
    return spec;
  },
  marketSell(symbol: string, qty: number, product: Product): OrderSpec {
    return {
      purpose: "flatten",
      positionSide: "LONG",
      symbol,
      qty,
      product,
      side: "SELL",
      kind: "MARKET",
    };
  },
  stopLoss(symbol: string, qty: number, triggerPrice: number, product: Product): OrderSpec {
    return {
      purpose: "stop",
      positionSide: "LONG",
      symbol,
      qty,
      product,
      side: "SELL",
      kind: "STOPLOSS_MARKET",
      triggerPrice,
      triggerRounding: "nearest",
    };
  },
  target(symbol: string, qty: number, limitPrice: number, product: Product): OrderSpec {
    return {
      purpose: "target",
      positionSide: "LONG",
      symbol,
      qty,
      product,
      side: "SELL",
      kind: "LIMIT",
      limitPrice,
      limitRounding: "nearest",
    };
  },
};
