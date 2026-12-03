// MCX M9a — Angel One MCX commodity-FUTURES round-trip cost (dated schedule; pure; ADDITIVE).
//
// A REPORTING OVERLAY ONLY, exactly like costs.ts: it annotates already-simulated MCX backtest
// trades with a cost estimate so the report shows gross AND net. It never feeds decide(), the
// halt, the lockout or any decision. Separate from costs.ts so the equity and NFO schedules (and
// their pinned reports) stay byte-identical.
//
// ── Schedule (Angel One, commodity futures; docs/research/2026-11-28-algo/09-mcx.md §7 and
//    docs/research/2026-12-03-mcx/02-angel-tradingview-mcx.md §7) ─────────────────────────────
//   • Brokerage — a FLAT ₹20 per executed order (each leg) [M4]. Angel's "₹0 up to ₹500 for the
//     first 30 days" introductory offer is NOT modelled.
//   • CTT — 0.01% of the SELL leg, NON-AGRI commodities only (listed agri is exempt) [M19][M4].
//     No CTT change in Budget 2026 (secondary source [M33]; Angel's page still shows 0.01%).
//   • MCX transaction charge — ₹2.10 per lakh (0.0021%) of turnover, each side, since
//     1 Oct 2024 [M19][M4].
//   • SEBI fee — ₹10 per crore of turnover, each side [M4].
//   • Stamp duty — 0.002% of the BUY leg [M4].
//   • GST — 18% of (brokerage + MCX transaction charge + SEBI fee). CTT and stamp excluded.
//   • NOT included: Angel's ₹20 (+GST) auto square-off fee (the backtest squares off before
//     Angel's MCX cut-off) and delivery/tender charges (intraday only).
// The worked round trips this reproduces (tests/unit/backtest.mcx.costs.test.ts): CRUDEOIL 1 lot
// at ₹7,975 ≈ ₹184.31, CRUDEOILM ≈ ₹60.91, GOLDM at ₹1,26,950 ≈ ₹265.45.
//
// Turnover is in RUPEES of notional: price × rupeesPerPoint, where rupeesPerPoint = lots × the
// commodity's ₹ per 1.0 price move per lot (its point value; GOLDM 10, not its lotsize 100). The
// scrip master's lotsize is NOT the multiplier on MCX (02 §1.4), so callers must pass the point
// value, never `lots × lotsize`.
//
// Rates before the earliest schedule were not researched: such a leg uses the earliest schedule
// and the breakdown says `covered: false`, which the MCX report surfaces.

import type { PositionSide } from "../engine/types.ts";

/** One dated MCX cost schedule. Rates are fractions (0.0001 = 0.01%). */
export interface McxCostSchedule {
  /** First IST date ("YYYY-MM-DD") the schedule applies to. */
  effectiveFrom: string;
  brokeragePerOrder: number;
  /** CTT on the sell leg, non-agri only. */
  cttSellRate: number;
  /** MCX transaction charge on each side's turnover. */
  mcxTxnRate: number;
  sebiRate: number;
  stampBuyRate: number;
  gstRate: number;
  source: string;
}

const PER_CRORE = 1 / 10_000_000;

/** Sorted by effectiveFrom. A rate change is a NEW row here, never an edit of an old one. */
export const MCX_COST_SCHEDULES: readonly McxCostSchedule[] = [
  {
    effectiveFrom: "2024-10-01",
    brokeragePerOrder: 20,
    cttSellRate: 0.0001, // 0.01%, non-agri sell side
    mcxTxnRate: 0.000021, // ₹2.10 per lakh = 0.0021%
    sebiRate: 10 * PER_CRORE,
    stampBuyRate: 0.00002, // 0.002%
    gstRate: 0.18,
    source:
      "09-mcx.md §7 [M4][M19] and 02-angel-tradingview-mcx.md §7 [M25] (Angel's charges page, read 3 Dec 2026): " +
      "₹20/order; CTT 0.01% sell (non-agri); MCX ₹2.10/lakh each side since 1 Oct 2024; SEBI ₹10/cr; stamp 0.002% buy; GST 18%",
  },
];

/** The schedule in force on `date` (absent = the latest). `covered` is false before the earliest. */
export function mcxScheduleFor(date?: string): { schedule: McxCostSchedule; covered: boolean } {
  const list = MCX_COST_SCHEDULES;
  if (date === undefined) return { schedule: list[list.length - 1]!, covered: true };
  let found: McxCostSchedule | undefined;
  for (const s of list) if (s.effectiveFrom <= date) found = s;
  return found ? { schedule: found, covered: true } : { schedule: list[0]!, covered: false };
}

/** One MCX intraday round trip. */
export interface McxRoundTrip {
  side: PositionSide;
  entryPrice: number;
  exitPrice: number;
  /** ₹ per 1.0 price move for the whole position: lots × ₹ per point per lot (the point value). */
  rupeesPerPoint: number;
  /** The legs' IST dates ("YYYY-MM-DD"); absent = the latest schedule. */
  dates?: { entry?: string; exit?: string };
  /** CTT applies to non-agri commodities only. Default true (agri is out of v1 scope). */
  nonAgri?: boolean;
}

/** Itemised MCX round-trip cost. All amounts in ₹, unrounded (round at display time). */
export interface McxCostBreakdown {
  brokerage: number;
  ctt: number;
  mcxTxn: number;
  sebi: number;
  stamp: number;
  gst: number;
  total: number;
  /** effectiveFrom of the schedule applied to the SELL leg (the one carrying CTT). */
  scheduleFrom: string;
  /** False when either leg's date precedes every researched schedule. */
  covered: boolean;
}

function leg(order: "BUY" | "SELL", value: number, date: string | undefined, nonAgri: boolean) {
  const { schedule: s, covered } = mcxScheduleFor(date);
  const brokerage = s.brokeragePerOrder;
  const ctt = order === "SELL" && nonAgri ? s.cttSellRate * value : 0;
  const mcxTxn = s.mcxTxnRate * value;
  const sebi = s.sebiRate * value;
  const stamp = order === "BUY" ? s.stampBuyRate * value : 0;
  const gst = s.gstRate * (brokerage + mcxTxn + sebi);
  return { brokerage, ctt, mcxTxn, sebi, stamp, gst, covered, from: s.effectiveFrom };
}

/** Pure: the itemised MCX round-trip cost. LONG buys at entry and sells at exit; SHORT the reverse. */
export function costsMcx(rt: McxRoundTrip): McxCostBreakdown {
  const nonAgri = rt.nonAgri ?? true;
  const entryOrder = rt.side === "SHORT" ? "SELL" : "BUY";
  const exitOrder = rt.side === "SHORT" ? "BUY" : "SELL";
  const a = leg(entryOrder, rt.entryPrice * rt.rupeesPerPoint, rt.dates?.entry, nonAgri);
  const b = leg(exitOrder, rt.exitPrice * rt.rupeesPerPoint, rt.dates?.exit, nonAgri);
  const brokerage = a.brokerage + b.brokerage;
  const ctt = a.ctt + b.ctt;
  const mcxTxn = a.mcxTxn + b.mcxTxn;
  const sebi = a.sebi + b.sebi;
  const stamp = a.stamp + b.stamp;
  const gst = a.gst + b.gst;
  return {
    brokerage,
    ctt,
    mcxTxn,
    sebi,
    stamp,
    gst,
    total: brokerage + ctt + mcxTxn + sebi + stamp + gst,
    scheduleFrom: entryOrder === "SELL" ? a.from : b.from,
    covered: a.covered && b.covered,
  };
}
