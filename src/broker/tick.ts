// roundToTick — round a price to the nearest exchange tick (default ₹0.05 NSE/BSE equity).
//
// Angel One rejects (or silently rounds) off-tick order prices, so every order price /
// triggerprice MUST be snapped to a multiple of the symbol's tick before submission
// (design-spec §16). Raw float math from the SL/target % computation cannot go straight
// to the broker.

import { BrokerError } from "./smartApiRest.ts";

const DEFAULT_TICK = 0.05;

/**
 * Round `price` to the nearest multiple of `tick` (half-up).
 *
 * Money-safety guard: this feeds broker-facing payloads, so a non-finite or non-positive
 * `price` (NaN/Infinity from upstream float math, a zero/negative level) MUST throw rather
 * than silently produce `triggerprice:"NaN"` / a bogus order. A throw here surfaces as a
 * placement failure (caller's BrokerError path) instead of a malformed live order.
 *
 * Floating-point note: we scale by 1/tick using a rounded integer factor, then round the
 * scaled value, to avoid binary-float drift (e.g. 0.1 + 0.2 ≠ 0.3). The result is itself
 * re-rounded to the tick's decimal places so callers get a clean value to String()-ify.
 */
export function roundToTick(price: number, tick: number = DEFAULT_TICK): number {
  if (!Number.isFinite(price) || price <= 0) {
    throw new BrokerError(
      "INVALID_PRICE",
      `roundToTick: price must be a finite positive number, got ${price}`,
    );
  }
  if (!(tick > 0)) {
    throw new Error(`roundToTick: tick must be positive, got ${tick}`);
  }
  // Number of ticks, rounded half-up. Add a tiny epsilon to defend against a value that
  // is mathematically at .5 but stored just below it (e.g. 0.025 → 0.5 ticks).
  const ticks = Math.round(price / tick + Number.EPSILON * Math.sign(price));
  const result = ticks * tick;
  // Snap to the tick's decimal precision so 49.500000000001 → 49.5.
  const decimals = decimalPlaces(tick);
  return Number(result.toFixed(decimals));
}

/** Count the decimal places in a tick like 0.05 → 2, 0.1 → 1, 1 → 0. */
function decimalPlaces(tick: number): number {
  const s = tick.toString();
  const dot = s.indexOf(".");
  return dot === -1 ? 0 : s.length - dot - 1;
}
