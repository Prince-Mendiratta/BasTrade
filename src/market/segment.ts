// MCX M1 — the SEGMENT dimension (pure; no I/O, no runtime imports).
// docs/research/2026-12-03-mcx/03-mcx-code-impact.md §3.1–§3.2, §3.9.
//
// A segment is one (exchange, instrument class) combination with its own session, calendar, broker
// cut-offs and order rules. MCX stays `kind: "FUT"` (the futures MECHANICS — lots, the contract
// snapshot, margin gates, points exits — are shared with NFO); what differs per exchange lives in the
// segment, and every place that asks a TIME or EXCHANGE-RULE question asks the segment's profile
// (src/market/segmentProfile.ts) instead of `kind === "FUT"`.
//
// THIS MODULE OWNS THE CANONICAL `Segment` TYPE. MCX M2's time model (src/util/segmentTimes.ts) re-exports
// it. Nothing here makes MCX tradeable: the three gates — TRADED_EXCHANGES below, contractResolved's NFO
// check (src/engine/futures.ts) and the dashboard's underlying list (web/app/lib/futures.ts) — stay shut
// until MCX M7.

import type { ContractKind, InstrumentExchange, QtyUnit } from "../engine/types.ts";

export type Segment = "NSE_EQ" | "NSE_FUT" | "MCX_FUT";

export const SEGMENTS: readonly Segment[] = Object.freeze(["NSE_EQ", "NSE_FUT", "MCX_FUT"] as const);

/** Every exchange a stored snapshot / a broker row key may carry. */
export const INST_EXCHANGES: readonly InstrumentExchange[] = Object.freeze(["NSE", "BSE", "NFO", "MCX"] as const);

export function isInstrumentExchange(v: unknown): v is InstrumentExchange {
  return v === "NSE" || v === "BSE" || v === "NFO" || v === "MCX";
}

/**
 * The derivative exchanges: a contract there is identified by exchange + token only (Angel's
 * `symbolname` is the UNDERLYING, shared across expiries), and its feed label is its key ("MCX:578779").
 */
export const DERIVATIVE_EXCHANGES: readonly InstrumentExchange[] = Object.freeze(["NFO", "MCX"] as const);

export function isDerivativeExchange(v: unknown): boolean {
  return v === "NFO" || v === "MCX";
}

/**
 * GATE 1 (03 §1 item 1) — the exchanges the instrument resolver loads (src/index.ts): NSE equity + the
 * NFO index futures. MCX is NOT here, so no MCX contract can ever be resolved. Opened by MCX M7 only,
 * after every downstream consumer is segment-aware.
 */
export const TRADED_EXCHANGES = ["NSE", "NFO"] as const satisfies readonly InstrumentExchange[];

/** MCX M7 — gate 1 opened by the trader's stored switch (`mcxEnabled`): + MCX when on; exactly TRADED_EXCHANGES when off. */
const TRADED_WITH_MCX = Object.freeze([...TRADED_EXCHANGES, "MCX"] as const);
export function tradedExchanges(mcxEnabled: boolean): readonly InstrumentExchange[] {
  return mcxEnabled ? TRADED_WITH_MCX : TRADED_EXCHANGES;
}

/** Anything that names an instrument: a snapshot, a broker row key, a spec's instrument, a raw row. */
export type SegmentInput = { kind?: ContractKind | string | null; exchange?: InstrumentExchange | string | null } | null | undefined;

/**
 * The segment of an instrument:
 *   • anything on MCX → MCX_FUT (MCX is futures-only in scope; an MCX row is never swept as NSE equity);
 *   • an NFO contract, or any kind FUT → NSE_FUT (today's `kind === "FUT"` branch);
 *   • everything else, and no instrument at all (a legacy row) → NSE_EQ.
 * For every NSE / BSE / NFO snapshot this is exactly today's FUT / EQ split. The one deliberate
 * difference: the two IMPOSSIBLE stored shapes "exchange NFO with kind NULL or 'EQ'" (no writer
 * produces them — kind and exchange come from one snapshot) are NSE_FUT, where the old
 * `inst_kind IS NOT 'FUT'` SQL put them in the equity lane: an NFO token is a derivative whatever the
 * kind column says (tests/unit/mcx.segment.test.ts "documented: the two IMPOSSIBLE shapes").
 */
export function segmentOf(inst: SegmentInput): Segment {
  if (!inst) return "NSE_EQ";
  if (inst.exchange === "MCX") return "MCX_FUT";
  if (inst.exchange === "NFO" || inst.kind === "FUT") return "NSE_FUT";
  return "NSE_EQ";
}

/**
 * The SQL twin of segmentOf over a `positions` row (its inst_kind / inst_exchange columns), for
 * queries that select one segment's rows. `alias` qualifies the columns ("p" → p.inst_kind).
 * Kept here, next to segmentOf, and tested against it for every kind × exchange combination.
 */
export function segmentSql(seg: Segment, alias?: string): string {
  const c = (col: string) => (alias ? `${alias}.${col}` : col);
  const kind = c("inst_kind");
  const ex = c("inst_exchange");
  switch (seg) {
    case "MCX_FUT":
      return `(${ex} = 'MCX')`;
    case "NSE_FUT":
      return `(${ex} IS NOT 'MCX' AND (${ex} = 'NFO' OR ${kind} = 'FUT'))`;
    case "NSE_EQ":
      return `(${ex} IS NOT 'MCX' AND ${ex} IS NOT 'NFO' AND ${kind} IS NOT 'FUT')`;
  }
}

// ── Quantity semantics (03 §3.9) ─────────────────────────────────────────────────────
//
// pointValue = ₹ per 1.0 price move PER UNIT OF ORDER QUANTITY (not per lot); qtyUnit = what the order
// quantity counts. FAIL-SAFE: the default "units" / 1 exists ONLY for NSE / NFO (every legacy row).
// An MCX instrument without a usable PAIR (a positive point value AND a known quantity unit) is
// UNKNOWN — null — and every ₹ computation over it refuses: 1 happens to be right for CRUDEOIL but is
// 10× too big for GOLDM (0.1) and 1000× too small for ZINC (1000). A value explicitly marked unusable
// (null: an unusable stored value) is unknown on any exchange.

export const QTY_UNITS: readonly QtyUnit[] = Object.freeze(["units", "lots"] as const);

export function isQtyUnit(v: unknown): v is QtyUnit {
  return v === "units" || v === "lots";
}

/** The ₹ figures of an instrument / position: its exchange (when known) and its stored pair. */
export interface ValueInput {
  exchange?: string | null | undefined;
  pointValue?: number | null | undefined;
  qtyUnit?: QtyUnit | null | undefined;
}

/**
 * ₹ per 1.0 price move per unit of order quantity, or null = UNKNOWN (refuse the ₹ computation):
 *   • absent on NSE / NFO (or no instrument at all) → 1, as before;
 *   • absent on MCX, or MCX without a known qtyUnit → null;
 *   • null (marked unusable), NaN, ≤ 0, or an explicitly unusable qtyUnit (null) → null.
 */
export function pointValueOf(s: ValueInput | null | undefined): number | null {
  if (!s) return 1;
  if (s.qtyUnit === null || s.pointValue === null) return null;
  if (s.pointValue === undefined) return s.exchange === "MCX" ? null : 1;
  if (!(Number.isFinite(s.pointValue) && s.pointValue > 0)) return null;
  if (s.exchange === "MCX" && !isQtyUnit(s.qtyUnit)) return null;
  return s.pointValue;
}

/** What the quantity counts, or null = unknown: absent on NSE / NFO → "units"; absent on MCX → null. */
export function qtyUnitOf(s: ValueInput | null | undefined): QtyUnit | null {
  if (!s) return "units";
  if (s.qtyUnit === null) return null;
  if (s.qtyUnit === undefined) return s.exchange === "MCX" ? null : "units";
  return isQtyUnit(s.qtyUnit) ? s.qtyUnit : null;
}

/** The broker quantity of ONE lot (lotSize in units, 1 in lots), or null when the unit is unknown. */
export function qtyPerLot(s: ValueInput & { lotSize: number }): number | null {
  const u = qtyUnitOf(s);
  return u === null ? null : u === "lots" ? 1 : s.lotSize;
}

/** The stored columns of a positions row that decide its point value. */
export interface StoredValueColumns {
  kind?: string | null;
  exchange?: string | null;
  pointValue?: number | null;
  qtyUnit?: string | null;
}

/** Does a stored row carry a futures snapshot (its pair is read), or is it NSE equity (always 1)? */
function futuresRow(c: StoredValueColumns): boolean {
  return c.kind === "FUT" || c.exchange === "NFO" || c.exchange === "MCX";
}

/**
 * The (qtyUnit, pointValue) a stored row's snapshot carries — exactly what positionsRepo's toSnapshot
 * attaches: nothing for NSE equity or an NSE / NFO row with none stored (= units / 1); the stored value
 * when usable; null when unusable, or when an MCX row has none.
 */
export function storedValuePair(c: StoredValueColumns): { qtyUnit?: QtyUnit | null; pointValue?: number | null } {
  if (!futuresRow(c)) return {};
  const mcx = c.exchange === "MCX";
  const out: { qtyUnit?: QtyUnit | null; pointValue?: number | null } = {};
  const u = c.qtyUnit ?? null;
  if (u !== null) out.qtyUnit = isQtyUnit(u) ? u : null;
  else if (mcx) out.qtyUnit = null;
  const v = c.pointValue ?? null;
  if (v !== null) out.pointValue = Number.isFinite(v) && v > 0 ? v : null;
  else if (mcx) out.pointValue = null;
  return out;
}

/** The point value of a stored row (pointValueOf of its snapshot); null = unknown. */
export function storedPointValue(c: StoredValueColumns): number | null {
  return pointValueOf({ exchange: c.exchange ?? null, ...storedValuePair(c) });
}

/**
 * The SQL twin of storedPointValue over a positions row (NULL = unknown). For the SQL ₹ fallbacks
 * (deployed capital, the fill charge): an unknown value makes the term NULL, never 1. Tested against
 * pointValueOf(toSnapshot(row)) for every stored combination.
 */
export function pointValueSql(alias?: string): string {
  const c = (col: string) => (alias ? `${alias}.${col}` : col);
  const kind = c("inst_kind");
  const ex = c("inst_exchange");
  const pv = c("inst_point_value");
  const qu = c("inst_qty_unit");
  return `(CASE WHEN (${kind} = 'FUT' OR ${ex} IN ('NFO', 'MCX')) THEN (CASE
      WHEN ${qu} IS NOT NULL AND ${qu} NOT IN ('units', 'lots') THEN NULL
      WHEN ${pv} IS NULL THEN (CASE WHEN ${ex} = 'MCX' THEN NULL ELSE 1 END)
      WHEN NOT (${pv} > 0) THEN NULL
      WHEN ${ex} = 'MCX' AND ${qu} IS NULL THEN NULL
      ELSE ${pv} END)
    ELSE 1 END)`;
}

/** The once-per-position P1 for a contract whose ₹ per point is unknown. */
export const POINT_VALUE_MISSING = "mcx_point_value_missing";
export function pointValueMissingKey(positionId: number): string {
  return `${POINT_VALUE_MISSING}:${positionId}`;
}

/**
 * The P1's text: what is not computed, and what the lane refuses meanwhile. With no stored capital
 * charge the lane's deployed capital is unknown (Infinity) → EVERY new entry in it fails
 * insufficient_capital; with one, the futures gates refuse (its notional and risk are unknown).
 */
export function pointValueMissingMessage(lane: string, capitalChargeStored: boolean): string {
  const refused = capitalChargeStored
    ? `new futures entries in the ${lane} lane are refused (notional_cap) until fixed`
    : `new entries in the ${lane} lane are refused (insufficient_capital) until fixed`;
  return `the contract's ₹ per point is unknown: its P&L / risk / notional are NOT computed and ${refused} — book its P&L by hand and fix the row`;
}

/** MCX M1 — the scoped fail-safe halt of a lane's MCX segment after a close of unknown P&L. */
export const MCX_PNL_UNKNOWN_HALT = "mcx_pnl_unknown_halt";
