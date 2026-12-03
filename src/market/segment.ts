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

/** Anything that names an instrument: a snapshot, a broker row key, a spec's instrument, a raw row. */
export type SegmentInput = { kind?: ContractKind | string | null; exchange?: InstrumentExchange | string | null } | null | undefined;

/**
 * The segment of an instrument:
 *   • anything on MCX → MCX_FUT (MCX is futures-only in scope; an MCX row is never swept as NSE equity);
 *   • an NFO contract, or any kind FUT → NSE_FUT (today's `kind === "FUT"` branch);
 *   • everything else, and no instrument at all (a legacy row) → NSE_EQ.
 * For every NSE / BSE / NFO snapshot this is exactly today's FUT / EQ split.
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

export const QTY_UNITS: readonly QtyUnit[] = Object.freeze(["units", "lots"] as const);

export function isQtyUnit(v: unknown): v is QtyUnit {
  return v === "units" || v === "lots";
}

/** ₹ per 1.0 price move per unit of quantity. Absent = 1 (every EQ and NFO snapshot). */
export function pointValueOf(s: { pointValue?: number | undefined } | null | undefined): number {
  return s?.pointValue ?? 1;
}

/** What the quantity counts. Absent = "units" (every EQ and NFO snapshot). */
export function qtyUnitOf(s: { qtyUnit?: QtyUnit | undefined } | null | undefined): QtyUnit {
  return s?.qtyUnit ?? "units";
}

/** The broker quantity of ONE lot: lotSize when the quantity counts units, 1 when it counts lots. */
export function qtyPerLot(s: { lotSize: number; qtyUnit?: QtyUnit | undefined }): number {
  return qtyUnitOf(s) === "lots" ? 1 : s.lotSize;
}
