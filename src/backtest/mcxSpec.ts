// MCX M9a — the per-commodity multiplier the backtest needs, read through M3a's spec interface.
//
// On MCX the scrip master's `lotsize` is the BROKER QUANTITY per lot in the exchange's trading
// unit, and it is NOT the ₹ multiplier (02-angel-tradingview-mcx.md §1.4; 09-mcx.md §4.1):
//   CRUDEOIL lotsize 100 (bbl), ₹100 per 1.0 move per lot → multiplier per unit 1
//   GOLDM    lotsize 100 (g),   ₹10  per 1.0 move per lot → multiplier per unit 0.1
//   GOLD     lotsize 1   (kg),  ₹100 per 1.0 move per lot → multiplier per unit 100
// So P&L = Δprice × brokerQty × pointValue, with pointValue = ₹ per 1.0 move per 1 unit of broker
// quantity (03-mcx-code-impact.md §3.2 / §3.9; EQ and NFO are pointValue 1).
//
// M3a (`src/market/mcx/specs.ts`, not merged yet) owns the reviewed per-commodity table and exports
// `mcxSpec(underlying)`. This module codes against the fields of that interface the backtest reads
// (`McxSpecLike`) and keeps the one seam, `lookupMcxSpec`, to switch to it at merge:
//   export { mcxSpec as lookupMcxSpec } from "../market/mcx/specs.ts";
// Until then `lookupMcxSpec` knows nothing, so the CLI requires --point-value-per-lot (TradingView's
// `pointvalue`), stated in the report. The tests use a stub table (tests/helpers/mcxBacktest.ts).

/** The fields of M3a's McxSpec the backtest reads. */
export interface McxSpecLike {
  underlying: string;
  /** ₹ of P&L per 1.0 price move per 1 unit of broker quantity (GOLDM 0.1, CRUDEOIL 1). */
  pointValue: number;
  /** What Angel's order `quantity` counts on MCX: units (lots × lotsize; 02 §2) or lots. */
  qtyUnit: "units" | "lots";
  /** ₹ (informational here: the replay snaps to the contract's master tick). */
  tickSize?: number;
  settlement?: "cash" | "delivery";
  /** Where the numbers came from (shown in the report). */
  source?: string;
}

/** Broker quantity per lot: lotsize when quantity counts units, 1 when it counts lots. */
export function brokerQtyPerLot(spec: McxSpecLike, lotSize: number): number {
  return spec.qtyUnit === "lots" ? 1 : lotSize;
}

/**
 * ₹ per 1.0 price move per LOT (TradingView's `pointvalue`), or null when unusable. It must be a
 * positive whole number of rupees: every MCX futures multiplier is (02 §1.4), and the engine sizes
 * in whole "units" — a fractional value means a wrong spec, so it fails closed.
 */
export function rupeesPerPointPerLot(spec: McxSpecLike, lotSize: number): number | null {
  if (!(typeof spec.pointValue === "number" && Number.isFinite(spec.pointValue) && spec.pointValue > 0)) return null;
  if (!(Number.isInteger(lotSize) && lotSize > 0)) return null;
  if (spec.qtyUnit !== "units" && spec.qtyUnit !== "lots") return null;
  const raw = spec.pointValue * brokerQtyPerLot(spec, lotSize);
  const rounded = Math.round(raw);
  return rounded > 0 && Math.abs(raw - rounded) < 1e-9 ? rounded : null;
}

/** A spec from ₹ per point per lot (the CLI's --point-value-per-lot) and the master lotsize. */
export function specFromPointValuePerLot(underlying: string, perLot: number, lotSize: number, source: string): McxSpecLike {
  return { underlying, pointValue: perLot / lotSize, qtyUnit: "units", source };
}

/**
 * The spec source. M3a merge: replace the body with M3a's `mcxSpec` (see the header). Until then
 * no commodity has a reviewed spec, so the CLI requires --point-value-per-lot.
 */
export function lookupMcxSpec(_underlying: string): McxSpecLike | undefined {
  return undefined;
}
