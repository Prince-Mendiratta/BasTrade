// Backtest cost model — Angel One equity INTRADAY (MIS) round-trip cost (ADDITIVE, pure).
//
// A REPORTING OVERLAY ONLY. This module annotates already-simulated backtest trades with a
// realistic transaction-cost estimate so the report can show gross AND net (after costs). It is
// pure — no I/O, no clock — and it NEVER feeds back into decide(), the gauntlet, the daily-loss
// halt, the lockout, or any decision. The live engine halts/locks-out on GROSS fills, so the
// backtest's decision path must too; costs are computed strictly after a trade is produced.
//
// ── Cost schedule (Angel One, equity INTRADAY / MIS) ─────────────────────────────────────────
// Source: Angel One official pricing page — angelone.in/exchange-transaction-charges, June 2026.
// All BasTrade backtest trades are intraday (MIS, squared off by 15:15 IST), so the equity
// intraday schedule applies. For a LONG round-trip, buyValue = entryPrice*qty (the entry leg)
// and sellValue = exitPrice*qty (the exit leg); turnover = buyValue + sellValue. For a SHORT
// (Batch B) the legs swap: the ENTRY is the sell (sellValue = entryPrice*qty → STT) and the
// EXIT is the buy-back (buyValue = exitPrice*qty → stamp duty). Every other charge is
// symmetric. Use {@link tradeCost} to get the legs right for either side.
//
//   • Brokerage — lower of ₹20 or 0.1% of the order value, with a ₹5 minimum, charged on EACH
//     executed order (both the entry buy and the exit sell). Source: pricing page, verbatim
//     "Then lower of ₹20 or 0.1%, minimum ₹5."
//   • STT — 0.025% of the SELL value only (the exit leg).
//   • NSE exchange transaction charge — 0.0030699% of turnover (both sides). Source: pricing
//     page, verbatim "0.0030699%".
//   • SEBI turnover fee — ₹10 per crore = 0.0001% of turnover (both sides).
//   • Stamp duty — 0.003% of the BUY value only (the entry leg); uniform pan-India intraday rate.
//   • GST — 18% applied to (brokerage + NSE transaction charge + SEBI fee). STT and stamp duty
//     are NOT in the GST base.
//   • DP charges — apply only to DELIVERY sells, never to intraday; excluded here.
//
// NOTE: the 0.25% / 0.03% brokerage figures seen on some third-party sites are OUTDATED for
// Angel One and are deliberately REJECTED — do not "re-fix" the rates below to match them. The
// numbers above are from Angel's own current pricing page.
//
// Shaped so a DELIVERY (CNC) schedule COULD be added later (a second cost function / a `product`
// discriminator), but delivery is intentionally NOT built now (out of scope per the plan).

import type { PositionSide } from "../engine/types.ts";

// ── Rate constants (single source of truth; a rate change is a one-line edit here) ───────────
/** Brokerage = lower of CAP or RATE×orderValue, floored at MIN, per executed order. */
const BROKERAGE_RATE = 0.001; // 0.1% of order value
const BROKERAGE_MIN = 5; // ₹5 minimum per order
const BROKERAGE_CAP = 20; // ₹20 maximum per order
/** Securities Transaction Tax — 0.025% of the SELL value (intraday sell side only). */
const STT_RATE_SELL = 0.00025; // 0.025%
/** NSE exchange transaction charge — 0.0030699% of turnover (both sides). */
const NSE_TXN_RATE = 0.000030699; // 0.0030699%
/** SEBI turnover fee — ₹10 per crore = 0.0001% of turnover (both sides). */
const SEBI_RATE = 0.000001; // 0.0001%
/** Stamp duty — 0.003% of the BUY value (intraday buy side only). */
const STAMP_RATE_BUY = 0.00003; // 0.003%
/** GST — 18%, applied to (brokerage + NSE txn + SEBI). STT and stamp are NOT in the base. */
const GST_RATE = 0.18; // 18%

/** A long round-trip's two leg values: buyValue = entryPrice*qty, sellValue = exitPrice*qty. */
export interface RoundTrip {
  /** Entry leg notional (entryPrice × qty). */
  buyValue: number;
  /** Exit leg notional (exitPrice × qty). */
  sellValue: number;
}

/** Itemised cost breakdown for one intraday round-trip, plus the total. All amounts in ₹. */
export interface CostBreakdown {
  /** Brokerage across BOTH legs (each clamped to [₹5, ₹20]). */
  brokerage: number;
  /** STT — 0.025% of the sell value only. */
  stt: number;
  /** NSE exchange transaction charge — 0.0030699% of turnover. */
  nseTxn: number;
  /** SEBI turnover fee — 0.0001% of turnover. */
  sebi: number;
  /** Stamp duty — 0.003% of the buy value only. */
  stamp: number;
  /** GST — 18% of (brokerage + nseTxn + sebi). */
  gst: number;
  /** Sum of every component above. */
  total: number;
}

/** Per-order brokerage: lower of the cap or RATE×value, but never below the floor. */
function brokeragePerOrder(orderValue: number): number {
  return Math.min(BROKERAGE_CAP, Math.max(BROKERAGE_MIN, BROKERAGE_RATE * orderValue));
}

/**
 * Pure: the itemised Angel One equity-INTRADAY (MIS) cost of one long round-trip. No rounding is
 * applied here — callers round only at display time, so the report's sums stay exact.
 */
export function roundTripCost(rt: RoundTrip): CostBreakdown {
  const { buyValue, sellValue } = rt;
  const turnover = buyValue + sellValue;

  const brokerage = brokeragePerOrder(buyValue) + brokeragePerOrder(sellValue);
  const stt = STT_RATE_SELL * sellValue;
  const nseTxn = NSE_TXN_RATE * turnover;
  const sebi = SEBI_RATE * turnover;
  const stamp = STAMP_RATE_BUY * buyValue;
  const gst = GST_RATE * (brokerage + nseTxn + sebi); // STT + stamp excluded from the GST base
  const total = brokerage + stt + nseTxn + sebi + stamp + gst;

  return { brokerage, stt, nseTxn, sebi, stamp, gst, total };
}

/**
 * Batch B — the itemised intraday cost of one round-trip of either side, with STT and stamp duty
 * on the correct legs: LONG buys at entry / sells at exit; SHORT sells at entry / buys at exit.
 */
export function tradeCost(
  side: PositionSide,
  entryPrice: number,
  exitPrice: number,
  qty: number,
): CostBreakdown {
  const entryValue = entryPrice * qty;
  const exitValue = exitPrice * qty;
  return side === "SHORT"
    ? roundTripCost({ buyValue: exitValue, sellValue: entryValue })
    : roundTripCost({ buyValue: entryValue, sellValue: exitValue });
}
