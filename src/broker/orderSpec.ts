// Shared OrderSpec helpers for the broker implementations (Batch B).
//
//   • assertWellFormedSpec — every broker's placeOrder calls this first, so a spec that lacks
//     a price its kind requires (or carries a non-finite one) is rejected BEFORE any order
//     leaves the process. Never send `triggerprice: "undefined"` to an exchange.
//   • v1LongSpec — the fixed v1 LONG specs behind the legacy placeMarketBuy / placeMarketSell /
//     placeStopLoss / placeTarget conveniences. These are NOT the order-type policy: they are
//     exactly what their names say, regardless of what the policy currently chooses.

import type { OrderSpec } from "./types.ts";
import type { Product, QtyUnit } from "../engine/types.ts";
import { BrokerError } from "./smartApiRest.ts";
import { qtyPerLot } from "../market/segment.ts";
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

// ── MCX M6 — MCX commodity-futures order checks, shared by AngelBroker and PaperBroker ──────────
// Facts: docs/research/2026-12-03-mcx/02-angel-tradingview-mcx.md §1.4, §1.6, §2; 2026-11-28-algo/
// 09-mcx.md §6. Run BEFORE anything is sent / stored, after the prices are rounded to the contract tick.
//   • MCX refuses algo MARKET and IOC orders (CTCL master §11.4.6); SL-M is a market order at its
//     trigger. Only LIMIT and STOPLOSS_LIMIT go out (SL-L acceptance: canary C5).
//   • INTRADAY only: carry-forward (NRML) stays hard-disabled for MCX (03 §7), like NFO until F7.
//   • quantity = lots × the master's lotsize, in the master's units (02 §1.4) — UNVERIFIED until the
//     canary (C2/C3). It is read in ONE place, mcxQtyPerLot, from the snapshot's qtyUnit (M3a's spec
//     table: src/market/mcx/specs.ts). If the canary says "lots", only that table changes.
//   • freeze_qty = MCX's maximum order size, in master units, with no "+1" (02 §1.6, UNVERIFIED). One
//     order stays strictly BELOW it (as M1's cap: freezeQty − 1; CRUDEOIL 99 lots), conservative.
//   • MCX's SL-L trigger–limit gap cap is UNVERIFIED (09 U14, canary C5): NSE's 2% is used as the bound.

/** MCX's SL-L |limit − trigger| cap, % of the trigger. UNVERIFIED (09 U14; canary C5): NSE's 2% as a conservative bound. */
export const MCX_SL_LIMIT_GAP_MAX_PCT = 2;

/** What the adapter knows about the MCX contract a spec trades (the master's, else the snapshot's). */
export interface McxContractFacts {
  /** The resolved contract's exchange (must be MCX). */
  exchange?: string;
  /** The master's lotsize (its own unit: bbl, g, kg, t, mmBtu). */
  lotSize?: number;
  /** What the order quantity counts (the snapshot / spec table). Absent or null = UNKNOWN: refused. */
  qtyUnit?: QtyUnit | null;
  /** MCX's maximum order size in master (lotsize) units: min(Angel's freeze_qty, the spec's). Absent = unknown. */
  freezeQty?: number;
  /** ₹. */
  tickSize?: number;
}

/**
 * THE ONE PLACE the MCX order-quantity unit is read: the broker quantity of ONE lot — the master's
 * lotsize when the quantity counts units (today's reading, UNVERIFIED), 1 when it counts lots; null when
 * the unit is unknown (never assumed).
 */
export function mcxQtyPerLot(facts: { lotSize: number; qtyUnit?: QtyUnit | null | undefined }): number | null {
  return qtyPerLot({ exchange: "MCX", lotSize: facts.lotSize, qtyUnit: facts.qtyUnit });
}

/** True when `p` is a positive multiple of `tick` (up to float noise: 0.1 × 3003 is on the tick). */
function onTick(p: number, tick: number): boolean {
  if (!(Number.isFinite(p) && p > 0)) return false;
  const n = p / tick;
  return Math.abs(n - Math.round(n)) < 1e-6;
}

/**
 * Throw a BrokerError if an MCX spec must not be sent (see the codes in
 * tests/unit/mcx.m6.orderSpec.test.ts). `prices` are the tick-rounded trigger / limit the broker would
 * hold. An EXIT at or above the freeze is never blocked locally (as NFO, review LOW-7): the caller sends
 * it and pages P1 exit_above_freeze.
 */
export function assertMcxOrder(spec: OrderSpec, facts: McxContractFacts, prices: { trigger?: number; limit?: number }): { exitAboveFreeze: boolean } {
  const what = `${spec.symbol} ${spec.purpose}`;
  if (facts.exchange !== "MCX" || spec.instrument?.exchange !== "MCX") {
    throw new BrokerError("MCX_EXCHANGE", `MCX: ${what} is not keyed to an MCX contract (spec ${spec.instrument?.exchange ?? "none"}, contract ${facts.exchange ?? "none"}); refusing to send`);
  }
  if (spec.kind !== "LIMIT" && spec.kind !== "STOPLOSS_LIMIT") {
    throw new BrokerError("MCX_ORDER_TYPE", `MCX: ${spec.kind} is not sent (MCX refuses algo MARKET; SL-M is a market order at trigger); the policy must use LIMIT / STOPLOSS_LIMIT (${what})`);
  }
  if (spec.product !== "MIS") {
    throw new BrokerError("MCX_PRODUCT", `MCX: product ${spec.product} is refused — MCX is intraday (INTRADAY / MIS) only; carry-forward stays disabled (${what})`);
  }
  const lot = facts.lotSize;
  if (lot === undefined || !Number.isInteger(lot) || lot <= 0) {
    throw new BrokerError("MCX_LOT_UNKNOWN", `MCX: no lot size for ${what}; refusing to send`);
  }
  const perLot = mcxQtyPerLot({ lotSize: lot, qtyUnit: facts.qtyUnit });
  if (perLot === null) {
    throw new BrokerError("MCX_QTY_UNIT_UNKNOWN", `MCX: the quantity unit of ${spec.symbol}'s contract is unknown (no qtyUnit); the quantity cannot be checked — refusing the ${spec.purpose}`);
  }
  if (!Number.isInteger(spec.qty) || spec.qty <= 0 || spec.qty % perLot !== 0) {
    throw new BrokerError("MCX_LOT_MULTIPLE", `MCX: qty ${spec.qty} is not a positive multiple of one lot (${perLot} in ${facts.qtyUnit}) (${what})`);
  }
  let exitAboveFreeze = false;
  const isEntry = spec.purpose === "entry" || spec.purpose === "roll_entry";
  const freeze = facts.freezeQty;
  if (freeze === undefined || !Number.isInteger(freeze) || freeze <= 0) {
    if (isEntry) throw new BrokerError("MCX_FREEZE_UNKNOWN", `MCX: the maximum order size of ${spec.symbol}'s contract is unknown; refusing the ${spec.purpose}`);
  } else {
    // In broker quantity: master units as they are; in lots, whole lots of it.
    const max = facts.qtyUnit === "lots" ? Math.floor(freeze / lot) : freeze;
    if (spec.qty >= max) {
      if (!isEntry) exitAboveFreeze = true;
      else {
        throw new BrokerError(
          "MCX_FREEZE_QTY",
          `MCX: qty ${spec.qty} is not below the maximum order size ${max} (freeze_qty ${freeze}); one order cannot carry it and slicing is not built (${what})`,
        );
      }
    }
  }
  const tick = facts.tickSize;
  if (tick === undefined || !(Number.isFinite(tick) && tick > 0)) {
    throw new BrokerError("MCX_TICK_UNKNOWN", `MCX: no tick for ${spec.symbol}'s contract; refusing the ${spec.purpose}`);
  }
  for (const [name, p] of [["trigger", prices.trigger], ["limit", prices.limit]] as const) {
    if (p !== undefined && !onTick(p, tick)) throw new BrokerError("MCX_TICK", `MCX: ${name} ${p} is not on the contract tick ₹${tick} (${what})`);
  }
  if (spec.kind === "LIMIT" && prices.limit === undefined) throw new BrokerError("MCX_TICK", `MCX: a LIMIT ${what} carries no price`);
  if (spec.kind === "STOPLOSS_LIMIT" && prices.trigger !== undefined && prices.limit !== undefined) {
    const t = prices.trigger;
    const l = prices.limit;
    if ((spec.side === "SELL" && l > t) || (spec.side === "BUY" && l < t)) {
      throw new BrokerError("MCX_SL_LIMIT_SIDE", `MCX: SL-L ${spec.side} limit ${l} is on the wrong side of its trigger ${t}`);
    }
    if (Math.abs(l - t) > (t * MCX_SL_LIMIT_GAP_MAX_PCT) / 100 + 1e-9) {
      throw new BrokerError("MCX_SL_LIMIT_GAP", `MCX: SL-L limit ${l} is more than ${MCX_SL_LIMIT_GAP_MAX_PCT}% from its trigger ${t} (the cap is UNVERIFIED for MCX; NSE's is used)`);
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
