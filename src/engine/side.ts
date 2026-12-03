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
//   Wave 2 F2 — points exits (futures): LONG stop = fill − sl, target = fill + target; SHORT
//          mirrors; both snapped to the contract tick toward the fill.
//
// The LONG expressions are written exactly as v1 wrote them inline so long behaviour stays
// byte-for-byte identical (same float operations, same order).

import type { Action, ExitSpec, PositionSide } from "./types.ts";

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

/**
 * Stop and target levels derived from the actual fill price.
 *
 * Legacy form `(side, fill, slPct, targetPct)`: raw (pre-tick-rounding) % levels — the v1
 * expressions, byte for byte. The broker layer rounds them (orderPolicy / tick.ts).
 *
 * Exit-spec form `(side, fill, exit, tickSize?)` (Wave 2 F2):
 *   - mode "pct"   : EXACTLY the legacy form (same float operations); `tickSize` is ignored.
 *   - mode "points": LONG stop = fill − sl, target = fill + target; SHORT is the mirror. Both
 *     levels are snapped to `tickSize` TOWARD the fill, so a stop never risks more than the
 *     configured points and a target never asks for more. Fails closed (throws) on a missing
 *     or non-positive tick, non-positive points, a non-finite fill or a level at or below zero:
 *     a protective order must never be guessed. The order manager treats a throw as a failed
 *     stop, i.e. its flatten path.
 */
export function protectiveLevels(
  side: PositionSide,
  fill: number,
  slPct: number,
  targetPct: number,
): { slLevel: number; targetLevel: number };
export function protectiveLevels(
  side: PositionSide,
  fill: number,
  exit: ExitSpec,
  tickSize?: number,
): { slLevel: number; targetLevel: number };
export function protectiveLevels(
  side: PositionSide,
  fill: number,
  slOrExit: number | ExitSpec,
  targetOrTick?: number,
): { slLevel: number; targetLevel: number } {
  if (typeof slOrExit === "number") return pctLevels(side, fill, slOrExit, targetOrTick as number);
  // v3 — no target: the stop as usual, and a NaN target level (never a price to place; never reached).
  if (slOrExit.noTarget === true) {
    const sl =
      slOrExit.mode === "points"
        ? pointsStop(side, fill, slOrExit.sl, targetOrTick)
        : slOrExit.mode === "pct"
          ? pctLevels(side, fill, slOrExit.sl, 0).slLevel
          : Number.NaN;
    if (Number.isNaN(sl)) throw new RangeError(`protectiveLevels: unknown exit mode ${String((slOrExit as ExitSpec).mode)}`);
    return { slLevel: sl, targetLevel: Number.NaN };
  }
  if (slOrExit.mode === "pct") return pctLevels(side, fill, slOrExit.sl, slOrExit.target);
  if (slOrExit.mode === "points") return pointsLevels(side, fill, slOrExit.sl, slOrExit.target, targetOrTick);
  throw new RangeError(`protectiveLevels: unknown exit mode ${String((slOrExit as ExitSpec).mode)}`);
}

function pctLevels(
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

function pointsLevels(
  side: PositionSide,
  fill: number,
  slPoints: number,
  targetPoints: number,
  tick: number | undefined,
): { slLevel: number; targetLevel: number } {
  if (tick === undefined || !Number.isFinite(tick) || tick <= 0) {
    throw new RangeError(`protectiveLevels: points mode needs a positive tick, got ${tick}`);
  }
  if (!Number.isFinite(fill) || fill <= 0) {
    throw new RangeError(`protectiveLevels: fill must be a finite positive number, got ${fill}`);
  }
  if (!Number.isFinite(slPoints) || slPoints <= 0 || !Number.isFinite(targetPoints) || targetPoints <= 0) {
    throw new RangeError(`protectiveLevels: points must be positive, got sl=${slPoints} target=${targetPoints}`);
  }
  // Toward the fill: LONG stop (below) rounds UP, LONG target (above) rounds DOWN; SHORT mirrors.
  const levels =
    side === "SHORT"
      ? { slLevel: snapToTick(fill + slPoints, tick, "down"), targetLevel: snapToTick(fill - targetPoints, tick, "up") }
      : { slLevel: snapToTick(fill - slPoints, tick, "up"), targetLevel: snapToTick(fill + targetPoints, tick, "down") };
  if (!(levels.slLevel > 0) || !(levels.targetLevel > 0)) {
    throw new RangeError(
      `protectiveLevels: a level is at or below zero (sl=${levels.slLevel}, target=${levels.targetLevel})`,
    );
  }
  return levels;
}

/** v3 — the points stop alone (no target): the same validation and snapping as pointsLevels. */
function pointsStop(side: PositionSide, fill: number, slPoints: number, tick: number | undefined): number {
  if (tick === undefined || !Number.isFinite(tick) || tick <= 0) {
    throw new RangeError(`protectiveLevels: points mode needs a positive tick, got ${tick}`);
  }
  if (!Number.isFinite(fill) || fill <= 0) {
    throw new RangeError(`protectiveLevels: fill must be a finite positive number, got ${fill}`);
  }
  if (!Number.isFinite(slPoints) || slPoints <= 0) {
    throw new RangeError(`protectiveLevels: points must be positive, got sl=${slPoints}`);
  }
  const sl = side === "SHORT" ? snapToTick(fill + slPoints, tick, "down") : snapToTick(fill - slPoints, tick, "up");
  if (!(sl > 0)) throw new RangeError(`protectiveLevels: the stop is at or below zero (sl=${sl})`);
  return sl;
}

/**
 * Directed tick snap (pure; mirrors src/broker/tick.ts:roundToTickDirected without importing the
 * broker layer). A value already on the tick up to float noise is NOT pushed a whole tick away.
 */
function snapToTick(price: number, tick: number, mode: "up" | "down"): number {
  const raw = price / tick;
  const nearest = Math.round(raw);
  const ticks = Math.abs(raw - nearest) < 1e-9 ? nearest : mode === "up" ? Math.ceil(raw) : Math.floor(raw);
  return Number((ticks * tick).toFixed(decimalPlaces(tick)));
}

/** Decimal places of a tick: 0.05 → 2, 0.1 → 1, 1 → 0. */
function decimalPlaces(tick: number): number {
  const s = tick.toString();
  const dot = s.indexOf(".");
  return dot === -1 ? 0 : s.length - dot - 1;
}

/**
 * Realised P&L of a round-trip: (exit − entry) × qty for a LONG, (entry − exit) × qty for a SHORT,
 * × `pointValue` (MCX M1, 03 §3.9: ₹ per 1.0 price move per unit of qty — the contract snapshot's;
 * GOLDM 0.1, ZINC 1000). pointValue 1 (absent; every EQ and NFO position) returns exactly the
 * pre-MCX value — no rounding. Any other multiplier is booked to the paise: it scales the float noise
 * of a price difference (ZINC × 1000), and the contract note is in paise.
 */
export function realizedPnl(side: PositionSide, entry: number, exit: number, qty: number, pointValue = 1): number {
  const raw = side === "SHORT" ? (entry - exit) * qty : (exit - entry) * qty;
  return pointValue === 1 ? raw : Math.round(raw * pointValue * 100) / 100;
}
