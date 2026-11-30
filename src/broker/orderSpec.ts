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
import type { Database } from "bun:sqlite";
import { auditRepo } from "../store/repositories.ts";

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

// ── Wave 2 F3 — NFO (index futures) order checks, shared by AngelBroker and PaperBroker ─────────
// (docs/research/2026-11-28-algo/06-futures.md §1, §2.2–2.5). Run BEFORE anything is sent / stored.

/** NSE's cap on an SL-L's |limit − trigger| for index futures, % of the trigger (error 16448). */
export const NFO_SL_LIMIT_GAP_MAX_PCT = 2;

/** What the adapter knows about the contract an NFO spec trades. */
export interface NfoContractFacts {
  /** Units per lot (the snapshot / master). Required: no lot size, no NFO order. */
  lotSize?: number;
  /** Angel's freeze_qty (exchange limit + 1, UNVERIFIED semantics). Absent = unknown. */
  freezeQty?: number;
}

/**
 * Throw a BrokerError if an NFO spec must not be sent:
 *   NFO_ORDER_TYPE      MARKET / STOPLOSS_MARKET (NSE rejects algo MARKET in F&O; algo SL-M UNVERIFIED)
 *   NFO_LOT_UNKNOWN     no lot size to check the quantity against
 *   NFO_LOT_MULTIPLE    qty is not a whole number of lots (the quantity is in UNITS = lots × lot size)
 *   NFO_FREEZE_UNKNOWN  an ENTRY (or roll entry) with no freeze quantity known (fail closed); an exit
 *                       of a position we hold is let through — its qty passed this check at entry
 *   NFO_FREEZE_QTY      qty above freezeQty − 1 (refused, not sliced: v1 trades a few lots)
 *   NFO_SL_LIMIT_GAP    an SL-L whose ROUNDED limit is more than 2% of the trigger away
 *   NFO_SL_LIMIT_SIDE   an SL-L whose limit is on the wrong side of its trigger
 * `prices` are the tick-rounded trigger / limit the broker would hold.
 */
export function assertNfoOrder(spec: OrderSpec, facts: NfoContractFacts, prices: { trigger?: number; limit?: number }): { exitAboveFreeze: boolean } {
  let exitAboveFreeze = false;
  if (spec.kind === "MARKET" || spec.kind === "STOPLOSS_MARKET") {
    throw new BrokerError("NFO_ORDER_TYPE", `NFO: ${spec.kind} is not sent for futures (algo MARKET is rejected in F&O); the policy must use LIMIT / STOPLOSS_LIMIT`);
  }
  const lot = facts.lotSize;
  if (lot === undefined || !Number.isInteger(lot) || lot <= 0) {
    throw new BrokerError("NFO_LOT_UNKNOWN", `NFO: no lot size for ${spec.symbol} ${spec.purpose}; refusing to send`);
  }
  if (spec.qty % lot !== 0) {
    throw new BrokerError("NFO_LOT_MULTIPLE", `NFO: qty ${spec.qty} is not a multiple of the lot size ${lot} (${spec.symbol} ${spec.purpose})`);
  }
  const isEntry = spec.purpose === "entry" || spec.purpose === "roll_entry";
  const freeze = facts.freezeQty;
  if (freeze === undefined || !Number.isInteger(freeze) || freeze <= 1) {
    if (isEntry) throw new BrokerError("NFO_FREEZE_UNKNOWN", `NFO: the freeze quantity of ${spec.symbol}'s contract is unknown; refusing the ${spec.purpose}`);
  } else if (spec.qty > freeze - 1 && !isEntry) {
    // F3 review LOW-7 — an EXIT (stop / target / flatten / roll exit) is never blocked locally: the
    // position is already held; refusing its protection or exit is worse than an exchange reject.
    // The caller sends it as-is and pages P1 exit_above_freeze (slicing is not built).
    exitAboveFreeze = true;
  } else if (spec.qty > freeze - 1) {
    throw new BrokerError(
      "NFO_FREEZE_QTY",
      `NFO: qty ${spec.qty} is above the freeze limit ${freeze - 1} (freeze_qty ${freeze}); one order cannot carry it and slicing is not built (${spec.symbol} ${spec.purpose})`,
    );
  }
  if (spec.kind === "STOPLOSS_LIMIT" && prices.trigger !== undefined && prices.limit !== undefined) {
    const t = prices.trigger;
    const l = prices.limit;
    if ((spec.side === "SELL" && l > t) || (spec.side === "BUY" && l < t)) {
      throw new BrokerError("NFO_SL_LIMIT_SIDE", `NFO: SL-L ${spec.side} limit ${l} is on the wrong side of its trigger ${t}`);
    }
    if (Math.abs(l - t) > (t * NFO_SL_LIMIT_GAP_MAX_PCT) / 100 + 1e-9) {
      throw new BrokerError("NFO_SL_LIMIT_GAP", `NFO: SL-L limit ${l} is more than ${NFO_SL_LIMIT_GAP_MAX_PCT}% from its trigger ${t} (exchange error 16448)`);
    }
  }
  return { exitAboveFreeze };
}

/** F3 review LOW-7 — the P1 for an exit sent above the freeze quantity (live and paper). */
export function noteExitAboveFreeze(db: Database, spec: OrderSpec, freezeQty: number): void {
  auditRepo.append(
    db,
    "error",
    JSON.stringify({ symbol: spec.symbol, purpose: spec.purpose, qty: spec.qty, freezeLimit: freezeQty - 1, token: spec.instrument?.token ?? null, ordertag: spec.ordertag ?? null }),
    "P1",
    "alert:P1:exit_above_freeze",
  );
}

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
