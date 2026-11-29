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
): CostBreakdown;
/**
 * Wave 2 F5 — the kind-aware form. "EQ" is exactly the equity form above (dates ignored); "FUT" is
 * the dated Angel NFO futures schedule ({@link futuresRoundTripCost}), returning a
 * {@link FuturesCostBreakdown}. `dates` are the legs' IST dates ("YYYY-MM-DD"); absent = latest rates.
 */
export function tradeCost(
  kind: CostKind,
  side: PositionSide,
  entryPrice: number,
  exitPrice: number,
  qty: number,
  dates?: { entry?: string; exit?: string },
): CostBreakdown;
export function tradeCost(...args: unknown[]): CostBreakdown {
  if (args[0] === "EQ" || args[0] === "FUT") {
    const [kind, side, entry, exit, qty, dates] = args as [
      CostKind,
      PositionSide,
      number,
      number,
      number,
      { entry?: string; exit?: string } | undefined,
    ];
    return kind === "FUT"
      ? futuresRoundTripCost(side, entry, exit, qty, dates)
      : equityTradeCost(side, entry, exit, qty);
  }
  const [side, entry, exit, qty] = args as [PositionSide, number, number, number];
  return equityTradeCost(side, entry, exit, qty);
}

/** Instrument kind for {@link tradeCost}'s kind-aware form. */
export type CostKind = "EQ" | "FUT";

function equityTradeCost(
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

// ── Wave 2 F5 — Angel One NFO FUTURES schedule (dated constants; ADDITIVE) ───────────────────
//
// Source: docs/research/2026-11-28-algo/06-futures.md §3 (Angel's price list [F7], NSE circular
// on transaction charges [F19], ICICI Direct on STT [F21]). Futures differ from equity intraday:
//   • Brokerage — a FLAT ₹20 per executed order (not "lower of ₹20 or 0.1%").
//   • STT — 0.05% of the SELL value since 1 Apr 2026 (Budget 2026); 0.02% before.
//   • NSE transaction charge — ₹182.99 per crore of turnover, plus IPFT ₹0.01 per crore, from
//     1 Mar 2026 (the ₹183/cr total is unchanged from before).
//   • SEBI fee — ₹10 per crore of turnover.
//   • Stamp duty — 0.002% of the BUY value.
//   • GST — 18% of (brokerage + exchange charges incl. IPFT + SEBI fee). STT and stamp excluded.
//   • NOT included: Angel's ₹20 (+GST) auto square-off fee — BasTrade squares MIS off itself at
//     tradingEnd (15:15), before Angel's 15:20; and no settlement charge (positions never reach
//     expiry settlement: the backtest closes them at the cut-off).
// Rates for dates before the earliest schedule were NOT researched: such a leg uses the earliest
// schedule and the breakdown says `covered: false`, which the futures report surfaces.

/** One dated futures cost schedule. Rates are fractions (0.0005 = 0.05%). */
export interface FuturesCostSchedule {
  /** First IST date ("YYYY-MM-DD") the schedule applies to. */
  effectiveFrom: string;
  brokeragePerOrder: number;
  sttSellRate: number;
  nseTxnRate: number;
  ipftRate: number;
  sebiRate: number;
  stampBuyRate: number;
  gstRate: number;
  source: string;
}

const PER_CRORE = 1 / 10_000_000;

/** Sorted by effectiveFrom. A rate change is a new row here, never an edit of an old one. */
export const FUTURES_COST_SCHEDULES: readonly FuturesCostSchedule[] = [
  {
    effectiveFrom: "2026-03-01",
    brokeragePerOrder: 20,
    sttSellRate: 0.0002, // 0.02% (before Budget 2026's increase)
    nseTxnRate: 182.99 * PER_CRORE,
    ipftRate: 0.01 * PER_CRORE,
    sebiRate: 10 * PER_CRORE,
    stampBuyRate: 0.00002, // 0.002%
    gstRate: 0.18,
    source: "06-futures.md §3: NSE ₹182.99/cr + IPFT ₹0.01/cr from 1 Mar 2026 [F19]; STT 0.02% before 1 Apr 2026 [F7][F21]",
  },
  {
    effectiveFrom: "2026-04-01",
    brokeragePerOrder: 20,
    sttSellRate: 0.0005, // 0.05% (Budget 2026, effective 1 Apr 2026)
    nseTxnRate: 182.99 * PER_CRORE,
    ipftRate: 0.01 * PER_CRORE,
    sebiRate: 10 * PER_CRORE,
    stampBuyRate: 0.00002,
    gstRate: 0.18,
    source: "06-futures.md §3: STT 0.05% sell side from 1 Apr 2026 (Budget 2026) [F7][F21]; Angel ₹20/order [F7]",
  },
];

/** The schedule in force on `date` (absent = the latest). `covered` is false before the earliest. */
export function futuresScheduleFor(date?: string): { schedule: FuturesCostSchedule; covered: boolean } {
  const list = FUTURES_COST_SCHEDULES;
  if (date === undefined) return { schedule: list[list.length - 1]!, covered: true };
  let found: FuturesCostSchedule | undefined;
  for (const s of list) if (s.effectiveFrom <= date) found = s;
  return found ? { schedule: found, covered: true } : { schedule: list[0]!, covered: false };
}

/** A futures round trip's breakdown: the equity fields plus IPFT and the schedule used. */
export interface FuturesCostBreakdown extends CostBreakdown {
  ipft: number;
  /** effectiveFrom of the schedule applied to the SELL leg (the one carrying STT). */
  scheduleFrom: string;
  /** False when either leg's date precedes every researched schedule. */
  covered: boolean;
}

/** One executed futures order (a leg). */
function futuresLeg(order: "BUY" | "SELL", value: number, date: string | undefined) {
  const { schedule: s, covered } = futuresScheduleFor(date);
  const brokerage = s.brokeragePerOrder;
  const stt = order === "SELL" ? s.sttSellRate * value : 0;
  const nseTxn = s.nseTxnRate * value;
  const ipft = s.ipftRate * value;
  const sebi = s.sebiRate * value;
  const stamp = order === "BUY" ? s.stampBuyRate * value : 0;
  const gst = s.gstRate * (brokerage + nseTxn + ipft + sebi);
  return { brokerage, stt, nseTxn, ipft, sebi, stamp, gst, covered, from: s.effectiveFrom };
}

/** Pure: the itemised futures round-trip cost. LONG buys at entry; SHORT sells at entry. */
export function futuresRoundTripCost(
  side: PositionSide,
  entryPrice: number,
  exitPrice: number,
  qty: number,
  dates: { entry?: string; exit?: string } = {},
): FuturesCostBreakdown {
  const entryOrder = side === "SHORT" ? "SELL" : "BUY";
  const exitOrder = side === "SHORT" ? "BUY" : "SELL";
  const a = futuresLeg(entryOrder, entryPrice * qty, dates.entry);
  const b = futuresLeg(exitOrder, exitPrice * qty, dates.exit);
  const brokerage = a.brokerage + b.brokerage;
  const stt = a.stt + b.stt;
  const nseTxn = a.nseTxn + b.nseTxn;
  const ipft = a.ipft + b.ipft;
  const sebi = a.sebi + b.sebi;
  const stamp = a.stamp + b.stamp;
  const gst = a.gst + b.gst;
  return {
    brokerage,
    stt,
    nseTxn,
    ipft,
    sebi,
    stamp,
    gst,
    total: brokerage + stt + nseTxn + ipft + sebi + stamp + gst,
    scheduleFrom: entryOrder === "SELL" ? a.from : b.from,
    covered: a.covered && b.covered,
  };
}
