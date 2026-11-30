// Wave 2 T1 — the angel-sim MATCHING ENGINE: an explicit, seeded fill model (pure; no I/O, no clock).
//
// angel-sim calls `validate()` when an order arrives (a reject becomes Angel's async "rejected"), then
// `step(order, ltp, tick, now, arrival)` on arrival and on EVERY replayed price point. A step returns
// the actions to apply, in order: "rest" (arrived, not marketable), "trigger" (a stop's trigger was
// crossed), "fill" (qty @ price; several steps may each fill a part) or "expire" (a LIMIT timed out).
//
// The model (every knob is printed in the run report — see the trader-results-include-config rule):
//   MARKET              fills on arrival (or the first price point) at LTP ± (slippage + seeded jitter)
//                       ticks, ADVERSE: a BUY rounds up, a SELL down.
//   LIMIT               marketable on arrival → the better of the limit and LTP ± slippage; otherwise it
//                       RESTS and fills AT the limit when touched ("touch") or traded through by a tick
//                       ("through"), each opportunity passing a seeded `limitFillProb` draw. With
//                       `limitTimeoutMs` an unfilled LIMIT expires (Angel's MPP / IOC-style cancel).
//   STOPLOSS_MARKET     SELL triggers at LTP ≤ trigger (BUY: ≥) and fills at the CURRENT LTP ∓ stop
//                       slippage — a gap through the trigger fills at the gapped price, not the trigger.
//   STOPLOSS_LIMIT      triggers the same way, then is a LIMIT at `price`: if the LTP has gapped beyond the
//                       limit it stays OPEN, triggered and unfilled (the position is UNPROTECTED) until the
//                       price comes back to the limit.
//   partial fills       `maxFillQtyPerTick` caps each step's fill.
//   placement           a stop whose trigger is already breached is rejected (NSE/Angel refuse a SELL stop
//                       with trigger ≥ LTP); a LIMIT price / trigger outside ±priceBandPct of the LTP too.

import { mulberry32 } from "./rng.ts";

export type SimOrderType = "MARKET" | "LIMIT" | "STOPLOSS_MARKET" | "STOPLOSS_LIMIT";

/** The fields the engine reads (angel-sim keeps the order; it applies the returned actions). */
export interface MatchOrder {
  side: "BUY" | "SELL";
  type: SimOrderType;
  qty: number;
  filled: number;
  /** Limit price (LIMIT / STOPLOSS_LIMIT). */
  price: number;
  /** Trigger (STOPLOSS_*). */
  trigger: number;
  triggered: boolean;
  /** Arrived non-marketable (a resting LIMIT fills at its limit, never with arrival improvement). */
  resting: boolean;
  /** Sim epoch ms of placement. */
  placedAt: number;
}

export type MatchAction =
  | { kind: "fill"; qty: number; price: number }
  | { kind: "trigger" }
  | { kind: "rest" }
  | { kind: "expire" };

export interface FillModel {
  seed: number;
  /** MARKET (and marketable LIMIT on arrival) adverse slippage, ticks. */
  marketSlippageTicks: number;
  /** Extra seeded uniform 0..n ticks on every slipped fill. */
  slippageJitterTicks: number;
  /** STOPLOSS_* adverse slippage at trigger, ticks. */
  stopSlippageTicks: number;
  /** A resting LIMIT fills when the price touches it, or only when it trades through by a tick. */
  limitFill: "touch" | "through";
  /** Probability a touching price point fills a resting LIMIT (seeded). */
  limitFillProb: number;
  /** An unfilled LIMIT (not a stop) expires this many sim ms after placement; null = never. */
  limitTimeoutMs: number | null;
  /** Max quantity filled per step (partial fills); null = all at once. */
  maxFillQtyPerTick: number | null;
  /** Reject a LIMIT price / stop trigger further than this % from the LTP; null = no band. */
  priceBandPct: number | null;
  /** Reject a stop whose trigger is already breached at placement. */
  rejectBreachedStops: boolean;
}

export const DEFAULT_FILL_MODEL: FillModel = {
  seed: 1,
  marketSlippageTicks: 1,
  slippageJitterTicks: 0,
  stopSlippageTicks: 1,
  limitFill: "touch",
  limitFillProb: 1,
  limitTimeoutMs: null,
  maxFillQtyPerTick: null,
  priceBandPct: 20,
  rejectBreachedStops: true,
};

/** Round `p` to the tick: up / down / nearest, without float noise. */
export function roundToTick(p: number, tick: number, dir: "up" | "down" | "nearest"): number {
  const n = p / tick;
  const eps = 1e-9;
  const k = dir === "up" ? Math.ceil(n - eps) : dir === "down" ? Math.floor(n + eps) : Math.round(n);
  return Number((k * tick).toFixed(6));
}

export class MatchingEngine {
  readonly model: FillModel;
  private readonly rng: () => number;

  constructor(model: Partial<FillModel> = {}) {
    this.model = { ...DEFAULT_FILL_MODEL, ...model };
    this.rng = mulberry32(this.model.seed);
  }

  /** Why the exchange refuses this order at `ltp`, or null. */
  validate(o: MatchOrder, ltp: number | null): string | null {
    if (ltp === null || !Number.isFinite(ltp) || ltp <= 0) return null;
    const isStop = o.type === "STOPLOSS_MARKET" || o.type === "STOPLOSS_LIMIT";
    if (isStop && this.model.rejectBreachedStops) {
      if (o.side === "SELL" && o.trigger >= ltp) return `trigger price ${o.trigger} must be below the last traded price ${ltp} for a SELL stop`;
      if (o.side === "BUY" && o.trigger <= ltp) return `trigger price ${o.trigger} must be above the last traded price ${ltp} for a BUY stop`;
    }
    const band = this.model.priceBandPct;
    if (band !== null) {
      const lo = ltp * (1 - band / 100);
      const hi = ltp * (1 + band / 100);
      const prices = [
        ...(o.type === "LIMIT" || o.type === "STOPLOSS_LIMIT" ? [o.price] : []),
        ...(isStop ? [o.trigger] : []),
      ];
      for (const p of prices) if (p < lo || p > hi) return `price ${p} is outside the ${band}% price band of ${ltp}`;
    }
    return null;
  }

  /** One matching step at `ltp`. `arrival` = the order is being placed now. */
  step(o: MatchOrder, ltp: number, tick: number, now: number, arrival: boolean): MatchAction[] {
    const left = o.qty - o.filled;
    if (left <= 0 || !Number.isFinite(ltp) || ltp <= 0) return [];
    const out: MatchAction[] = [];
    const take = (): number => Math.min(left, this.model.maxFillQtyPerTick ?? left);
    const slip = (base: number): number => base + (this.model.slippageJitterTicks > 0 ? Math.floor(this.rng() * (this.model.slippageJitterTicks + 1)) : 0);
    const adverse = (px: number, ticks: number, side: "BUY" | "SELL"): number =>
      side === "BUY" ? roundToTick(px + ticks * tick, tick, "up") : roundToTick(px - ticks * tick, tick, "down");
    const fillsLimit = (side: "BUY" | "SELL", limit: number): boolean => {
      const through = this.model.limitFill === "through" ? tick - 1e-9 : -1e-9;
      return side === "BUY" ? ltp <= limit - through : ltp >= limit + through;
    };
    const limitDraw = (): boolean => this.model.limitFillProb >= 1 || this.rng() < this.model.limitFillProb;

    switch (o.type) {
      case "MARKET":
        out.push({ kind: "fill", qty: take(), price: adverse(ltp, slip(this.model.marketSlippageTicks), o.side) });
        return out;
      case "LIMIT": {
        if (arrival || (!o.resting && o.filled > 0)) {
          // Marketable on arrival: the better of the limit and the slipped LTP.
          const marketable = o.side === "BUY" ? ltp <= o.price : ltp >= o.price;
          if (marketable) {
            const px = adverse(ltp, slip(this.model.marketSlippageTicks), o.side);
            out.push({ kind: "fill", qty: take(), price: o.side === "BUY" ? Math.min(o.price, px) : Math.max(o.price, px) });
            return out;
          }
          if (arrival) {
            out.push({ kind: "rest" });
            return out;
          }
        }
        if (this.model.limitTimeoutMs !== null && o.filled === 0 && now - o.placedAt >= this.model.limitTimeoutMs) {
          out.push({ kind: "expire" });
          return out;
        }
        if (fillsLimit(o.side, o.price) && limitDraw()) out.push({ kind: "fill", qty: take(), price: o.price });
        return out;
      }
      case "STOPLOSS_MARKET":
      case "STOPLOSS_LIMIT": {
        if (!o.triggered) {
          const crossed = o.side === "SELL" ? ltp <= o.trigger : ltp >= o.trigger;
          if (!crossed) {
            if (arrival) out.push({ kind: "rest" });
            return out;
          }
          out.push({ kind: "trigger" });
          const slipped = adverse(ltp, slip(this.model.stopSlippageTicks), o.side);
          if (o.type === "STOPLOSS_MARKET") {
            out.push({ kind: "fill", qty: take(), price: slipped });
          } else {
            const within = o.side === "SELL" ? ltp >= o.price : ltp <= o.price;
            if (within) out.push({ kind: "fill", qty: take(), price: o.side === "SELL" ? Math.max(o.price, slipped) : Math.min(o.price, slipped) });
            // else: gap-through — triggered, limit out of reach, stays open.
          }
          return out;
        }
        // Already triggered.
        if (o.type === "STOPLOSS_MARKET") {
          out.push({ kind: "fill", qty: take(), price: adverse(ltp, slip(this.model.stopSlippageTicks), o.side) });
        } else if (fillsLimit(o.side, o.price) && limitDraw()) {
          out.push({ kind: "fill", qty: take(), price: o.price });
        }
        return out;
      }
    }
  }
}
