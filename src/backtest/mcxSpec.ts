// MCX M9a — the per-commodity multiplier the backtest needs, read through M3a's spec interface.
//
// On MCX the scrip master's `lotsize` is the BROKER QUANTITY per lot in the exchange's trading
// unit, and it is NOT the ₹ multiplier (02-angel-tradingview-mcx.md §1.4; 09-mcx.md §4.1):
//   CRUDEOIL lotsize 100 (bbl), ₹100 per 1.0 move per lot
//   GOLDM    lotsize 100 (g),   ₹10  per 1.0 move per lot
//   GOLD     lotsize 1   (kg),  ₹100 per 1.0 move per lot
//
// M3a (`src/market/mcx/specs.ts`, on feat/v2-mcx-m3a, not merged into this branch) owns the
// reviewed per-commodity table: `mcxSpec(underlying)` returns an McxSpec or THROWS for an unknown
// commodity. Its field meanings, which McxSpecLike copies (a structural subset, so an McxSpec is
// assignable to it):
//   • `pointValue`           ₹ per 1.0 price move per LOT (TradingView's `pointvalue`);
//   • `pointValuePerQtyUnit` ₹ per 1.0 move per unit of Angel's order quantity (= pointValue ÷
//                            lotsize; research 03 §3.2's snapshot "pointValue");
//   • `qtyUnit`              "units": Angel's order quantity = lots × lotsize;
//   • `lotsizeExpected`      the lotsize Angel's master must carry (a mismatch fails closed).
//
// MERGE SEAM (M3a): replace `lookupMcxSpec`'s body with
//   import { isMcxUnderlying, mcxSpec } from "../market/mcx/specs.ts";
//   return isMcxUnderlying(underlying) ? mcxSpec(underlying) : undefined;
// Until then it knows nothing, so the CLI requires --point-value-per-lot (stated in the report), and
// the tests use a stub with M3a's semantics (tests/helpers/mcxBacktest.ts).

/** The fields of M3a's McxSpec the backtest reads (same names, same meanings). */
export interface McxSpecLike {
  underlying: string;
  /** ₹ per 1.0 price move per LOT (CRUDEOIL 100, GOLDM 10). */
  pointValue: number;
  /** ₹ per 1.0 price move per unit of Angel's order quantity (CRUDEOIL 1, GOLDM 0.1). */
  pointValuePerQtyUnit: number;
  /** What Angel's order `quantity` counts on MCX: units (lots × lotsize; M3a's only value) or lots. */
  qtyUnit: "units" | "lots";
  /** The lotsize Angel's master should carry; a contract with another lotsize fails closed. */
  lotsizeExpected?: number;
  /** ₹ (informational here: the replay snaps to the contract's master tick). */
  tick?: number;
  settlement?: "cash" | "delivery";
}

/** Broker quantity per lot: lotsize when quantity counts units, 1 when it counts lots. */
export function brokerQtyPerLot(spec: Pick<McxSpecLike, "qtyUnit">, lotSize: number): number {
  return spec.qtyUnit === "lots" ? 1 : lotSize;
}

const isPos = (v: unknown): v is number => typeof v === "number" && Number.isFinite(v) && v > 0;

/**
 * ₹ per 1.0 price move per LOT for a contract with master `lotSize`, or null when unusable (fail
 * closed, never guessed):
 *   • pointValue and pointValuePerQtyUnit must be positive, and agree: per-unit × broker qty per lot
 *     = per lot (a spec that mixes the two meanings is refused);
 *   • the contract's lotsize must be the spec's lotsizeExpected (when the spec states one);
 *   • the result must be a whole number of rupees, as every MCX futures multiplier is (02 §1.4); the
 *     engine sizes in whole "units", so a fraction means a wrong spec.
 */
export function rupeesPerPointPerLot(spec: McxSpecLike, lotSize: number): number | null {
  if (!isPos(spec.pointValue) || !isPos(spec.pointValuePerQtyUnit)) return null;
  if (!(Number.isInteger(lotSize) && lotSize > 0)) return null;
  if (spec.qtyUnit !== "units" && spec.qtyUnit !== "lots") return null;
  if (spec.lotsizeExpected !== undefined && spec.lotsizeExpected !== lotSize) return null;
  const fromUnits = spec.pointValuePerQtyUnit * brokerQtyPerLot(spec, lotSize);
  if (Math.abs(fromUnits - spec.pointValue) > 1e-9 * spec.pointValue) return null;
  const rounded = Math.round(spec.pointValue);
  return Math.abs(spec.pointValue - rounded) < 1e-9 ? rounded : null;
}

/** A spec from ₹ per point per lot (the CLI's --point-value-per-lot) and the master lotsize. */
export function specFromPointValuePerLot(underlying: string, perLot: number, lotSize: number, _source: string): McxSpecLike {
  return { underlying, pointValue: perLot, pointValuePerQtyUnit: perLot / lotSize, qtyUnit: "units", lotsizeExpected: lotSize };
}

/**
 * The spec source. M3a merge: see the header (wrap mcxSpec, which throws for unknown commodities).
 * Until then no commodity has a reviewed spec, so the CLI requires --point-value-per-lot.
 */
export function lookupMcxSpec(_underlying: string): McxSpecLike | undefined {
  return undefined;
}
