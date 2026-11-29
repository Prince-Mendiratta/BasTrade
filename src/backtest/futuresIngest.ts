// Wave 2 F5 — ingest of a TradingView futures "List of Trades" export (pure; ADDITIVE).
//
// The equity parser (ingest.ts) does the CSV work unchanged; this wrapper adds what futures need:
//   • qty unit — for a NIFTY1! export the "Size (qty)" column may be LOTS (contracts) or UNITS.
//     That is UNVERIFIED (07 §2.7), so the caller MUST say which (`--qty-unit lots|units`), and
//     must verify it once on a real export: a 1-lot strategy shows 1 if the column is lots and 65
//     if it is units (NIFTY lot 65). `unitHint` reports which reading the numbers look like; it
//     never overrides the caller.
//   • lots / units / lot size per strategy trade — the lot size comes from the contract the trade
//     date resolves to (`lotSizeFor`); an unknown lot size throws (never guessed).
//   • points per trade (the chart's price move in the trade's direction).
// The strategy's own P&L stays the baseline exactly as TradingView reports it.

import { parseTradeList, type ParseTradeListOptions, type ParseTradeListResult, type StrategyTrade } from "./ingest.ts";

export type QtyUnit = "lots" | "units";

export interface FuturesStrategyTrade extends StrategyTrade {
  lots: number;
  units: number;
  lotSize: number;
  /** False when the qty is not a whole number of lots under the given unit. */
  qtyConsistent: boolean;
  /** (exit − entry) for a long, (entry − exit) for a short, in chart points. */
  points: number;
}

export interface ParseFuturesTradeListOptions extends ParseTradeListOptions {
  qtyUnit: QtyUnit;
  /** Lot size of the contract traded at `entryTime` (IST ISO); undefined = unknown → throw. */
  lotSizeFor: (entryTime: string) => number | undefined;
}

export interface ParseFuturesTradeListResult extends ParseTradeListResult {
  qtyUnit: QtyUnit;
  futuresTrades: FuturesStrategyTrade[];
  /** Trades whose qty is not a whole number of lots under `qtyUnit`. */
  inconsistentQty: number;
  /**
   * Which reading the qty column looks like: "units" when every qty is a positive multiple of its
   * lot size, "lots" when every qty is below its lot size, else "ambiguous". Advisory only.
   */
  unitHint: QtyUnit | "ambiguous";
}

export function parseFuturesTradeList(csv: string, opts: ParseFuturesTradeListOptions): ParseFuturesTradeListResult {
  if (opts.qtyUnit !== "lots" && opts.qtyUnit !== "units") {
    throw new Error(
      `parseFuturesTradeList: the qty unit must be "lots" or "units" (got ${String(opts.qtyUnit)}). ` +
        "Check one real export: a 1-lot NIFTY strategy shows 1 if the column is lots, 65 if units.",
    );
  }
  const base = parseTradeList(csv, opts);
  let inconsistentQty = 0;
  let allMultiples = base.strategyTrades.length > 0;
  let allBelowLot = base.strategyTrades.length > 0;
  const futuresTrades: FuturesStrategyTrade[] = base.strategyTrades.map((t) => {
    const lotSize = opts.lotSizeFor(t.entryTime);
    if (lotSize === undefined || !Number.isInteger(lotSize) || lotSize <= 0) {
      throw new Error(`parseFuturesTradeList: no lot size known for trade ${t.tradeNo} at ${t.entryTime}`);
    }
    const lots = opts.qtyUnit === "lots" ? t.qty : t.qty / lotSize;
    const units = opts.qtyUnit === "lots" ? t.qty * lotSize : t.qty;
    const qtyConsistent = Number.isInteger(lots) && lots > 0;
    if (!qtyConsistent) inconsistentQty += 1;
    if (!(t.qty > 0 && t.qty % lotSize === 0)) allMultiples = false;
    if (!(t.qty > 0 && t.qty < lotSize)) allBelowLot = false;
    const points = t.direction === "short" ? t.entryPrice - t.exitPrice : t.exitPrice - t.entryPrice;
    return { ...t, lots, units, lotSize, qtyConsistent, points };
  });
  return {
    ...base,
    qtyUnit: opts.qtyUnit,
    futuresTrades,
    inconsistentQty,
    unitHint: allMultiples ? "units" : allBelowLot ? "lots" : "ambiguous",
  };
}
