// Pure side math — the ONE place the LONG/SHORT mirror lives (Batch B).
//
// The order manager (live + paper), the reconciler and the backtest replay all derive
// protective levels and realised P&L from these helpers, so a long and a short can never
// disagree about which way is "up". No I/O.
//
//   LONG : entry BUY,  exits SELL; stop = fill × (1 − sl%), target = fill × (1 + tgt%);
//          P&L = (exit − entry) × qty.
//   SHORT: entry SELL, exits BUY;  stop = fill × (1 + sl%), target = fill × (1 − tgt%);
//          P&L = (entry − exit) × qty.
//
// The LONG expressions are written exactly as v1 wrote them inline so long behaviour stays
// byte-for-byte identical (same float operations, same order).

import type { Action, PositionSide } from "./types.ts";

export type OrderSide = "BUY" | "SELL";

/** BUY opens a LONG; SELL opens a SHORT. */
export function positionSideFor(action: Action): PositionSide {
  return action === "SELL" ? "SHORT" : "LONG";
}

/** The order side that OPENS a position of `side`. */
export function entryOrderSide(side: PositionSide): OrderSide {
  return side === "SHORT" ? "SELL" : "BUY";
}

/** The order side that CLOSES a position of `side` (stop, target, flatten, EOD square-off). */
export function exitOrderSide(side: PositionSide): OrderSide {
  return side === "SHORT" ? "BUY" : "SELL";
}

/** Raw (pre-tick-rounding) stop and target levels derived from the actual fill price. */
export function protectiveLevels(
  side: PositionSide,
  fill: number,
  slPct: number,
  targetPct: number,
): { slLevel: number; targetLevel: number } {
  if (side === "SHORT") {
    return { slLevel: fill * (1 + slPct / 100), targetLevel: fill * (1 - targetPct / 100) };
  }
  return { slLevel: fill * (1 - slPct / 100), targetLevel: fill * (1 + targetPct / 100) };
}

/** Realised P&L of a round-trip: (exit − entry) × qty for a LONG, (entry − exit) × qty for a SHORT. */
export function realizedPnl(side: PositionSide, entry: number, exit: number, qty: number): number {
  return side === "SHORT" ? (entry - exit) * qty : (exit - entry) * qty;
}
