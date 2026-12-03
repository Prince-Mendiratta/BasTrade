// Wave 2 F2 — pure helpers for the futures branch of the decision engine. No I/O, no clock:
// `decide()` passes everything in. Every check here FAILS CLOSED: an input that is missing,
// non-finite or out of range makes the check fail (so decide() skips), never default to a guess.
//
// See docs/research/2026-11-28-algo/07-futures-code-impact.md §3.2 / §3.4.

import type {
  BandRef,
  ContractSnapshot,
  EngineSettings,
  ExitSpec,
  InstrumentContext,
  InstrumentExchange,
  MarketContext,
  OpenPosition,
  SymbolConfig,
} from "./types.ts";
import { isQtyUnit, pointValueOf, qtyPerLot, segmentOf, type Segment } from "../market/segment.ts";
import { isMcxUnderlying, mcxSpec } from "../market/mcx/specs.ts";

/**
 * F4 review low 3 — the day-lockout key of a futures UNDERLYING: namespaced ("FUT:NIFTY"), so it can
 * never collide with an equity or stock-future symbol of the same name in the symbol-keyed table.
 * MCX M4 — an MCX underlying is "FUT:MCX:<underlying>" (03 §3.7 item 6): never "FUT:CRUDEOIL", which an
 * NSE commodity future of the same name could share. Every other exchange (NFO) keeps "FUT:<underlying>".
 */
export function lockoutKeyFor(underlying: string, exchange?: InstrumentExchange | null): string {
  return exchange === "MCX" ? `FUT:MCX:${underlying}` : `FUT:${underlying}`;
}

/**
 * MCX M4 — the segment of a SYMBOL (its config, not the snapshot): `exchange: "MCX"` → MCX_FUT; kind FUT
 * (or exchange NFO) → NSE_FUT; else NSE_EQ. A config with no exchange is exactly today's split.
 */
export function symbolSegment(cfg: Pick<SymbolConfig, "kind" | "exchange">): Segment {
  return segmentOf({ kind: cfg.kind ?? null, exchange: cfg.exchange ?? null });
}

/**
 * MCX M4 — does the symbol's exchange fit its kind? Absent = yes (today's rows). EQ: NSE / BSE; FUT: NFO /
 * MCX. Anything else (an unknown exchange, an equity on MCX, a future on NSE cash) → futures_not_configured.
 */
export function knownSymbolExchange(cfg: Pick<SymbolConfig, "kind" | "exchange">): boolean {
  const ex: unknown = cfg.exchange;
  if (ex === undefined || ex === null) return true; // null (a NULL column mapped as-is) = absent
  return cfg.kind === "FUT" ? ex === "NFO" || ex === "MCX" : ex === "NSE" || ex === "BSE";
}

/** Default max age of InstrumentContext.marginPerLot (seconds). Operational, not a trading rule. */
export const DEFAULT_MARGIN_MAX_AGE_S = 600;
/** A marginAsOf up to this far in the FUTURE is tolerated (caller clock ordering), no further. */
export const MARGIN_FUTURE_SKEW_MS = 5_000;
/** Default max traded-vs-reference basis, % of the reference (NSE's ±2% LPP band). */
export const DEFAULT_MAX_BASIS_PCT = 2;
/**
 * MCX M4 — the MCX default (mcxMaxBasisPct absent). The same 2%: no MCX month-spread data was measured
 * (03 §6 item 9), and a tighter bound only skips (natural gas in a roll window may need the trader to
 * widen it). THE TRADER CONFIRMS.
 */
export const DEFAULT_MCX_MAX_BASIS_PCT = 2;
/**
 * Plausible margin per lot, as a fraction of ONE lot's notional (lotSize × LTP). NIFTY is ≈ 11%.
 * Outside [1/20, 1] the figure is almost certainly wrong (e.g. per-UNIT mistaken for per-lot).
 */
export const MIN_MARGIN_DIVISOR = 20; // margin ≥ lot notional / 20 (= 5%)

/** Is `kind` a value the engine knows? Absent = EQ. Anything else is refused, never EQ. */
export function knownKind(kind: unknown): boolean {
  return kind === undefined || kind === "EQ" || kind === "FUT";
}

/** Round ₹ to paise (2 dp). NaN stays NaN (the gates fail it closed). */
export function toPaise(v: number): number {
  return Math.round(v * 100) / 100;
}

/** Is `v` a real calendar date "YYYY-MM-DD" (round-trips through Date.UTC)? */
export function isCalendarDate(v: unknown): v is string {
  if (typeof v !== "string") return false;
  const m = /^(\d{4})-(\d{2})-(\d{2})$/.exec(v);
  if (!m) return false;
  const [y, mo, d] = [Number(m[1]), Number(m[2]), Number(m[3])];
  const t = new Date(Date.UTC(y, mo - 1, d));
  return t.getUTCFullYear() === y && t.getUTCMonth() === mo - 1 && t.getUTCDate() === d;
}

const BAND_REFS: readonly BandRef[] = ["traded", "chart_contract", "spot"];

const isPos = (v: unknown): v is number => typeof v === "number" && Number.isFinite(v) && v > 0;
const isNonNeg = (v: unknown): v is number => typeof v === "number" && Number.isFinite(v) && v >= 0;
const isPosInt = (v: unknown): v is number => isPos(v) && Number.isInteger(v);

/** Strict "HH:MM" (00:00–23:59) → minutes since midnight, or null if malformed. */
export function strictHhmm(v: unknown): number | null {
  if (typeof v !== "string") return null;
  const m = /^([01]\d|2[0-3]):([0-5]\d)$/.exec(v);
  return m ? Number(m[1]) * 60 + Number(m[2]) : null;
}

/**
 * Time-of-day in the Asia/Kolkata (IST) timezone, as minutes since midnight.
 * We must NOT assume the server runs in IST, so we project the injected Date into IST
 * explicitly via Intl. This stays deterministic: given the same Date, same result.
 */
export function istMinutesOfDay(now: Date): number {
  const parts = new Intl.DateTimeFormat("en-US", {
    timeZone: "Asia/Kolkata",
    hour12: false,
    hour: "2-digit",
    minute: "2-digit",
  }).formatToParts(now);
  const hour = Number(parts.find((p) => p.type === "hour")?.value ?? "0");
  const minute = Number(parts.find((p) => p.type === "minute")?.value ?? "0");
  // Intl can emit "24" for midnight in hour12:false; normalize to 0.
  return (hour % 24) * 60 + minute;
}

/** The IST calendar date (YYYY-MM-DD) of an instant. Deterministic for a given Date. */
export function istDate(now: Date): string {
  const parts = new Intl.DateTimeFormat("en-CA", {
    timeZone: "Asia/Kolkata",
    year: "numeric",
    month: "2-digit",
    day: "2-digit",
  }).formatToParts(now);
  const get = (t: string) => parts.find((p) => p.type === t)?.value ?? "";
  return `${get("year")}-${get("month")}-${get("day")}`;
}

/** The key the lockout and one-position rules match on: the underlying, or the symbol itself. */
export function underlyingOf(cfg: Pick<SymbolConfig, "symbol" | "underlying">): string {
  return cfg.underlying ?? cfg.symbol;
}

/**
 * Are the futures risk settings and this symbol's futures fields complete and sane?
 * False → SKIP `futures_not_configured` (futures are off by default).
 */
export function futuresConfigured(cfg: SymbolConfig, s: EngineSettings): boolean {
  if (!sharedFuturesDials(s) || !isPos(s.futMarginBudget)) return false;
  if (strictHhmm(s.futLastEntry) === null || strictHhmm(s.futExpiryCutoff) === null) return false;
  if (s.futMaxBasisPct !== undefined && !isPos(s.futMaxBasisPct)) return false;

  if (cfg.product !== "MIS" && cfg.product !== "NRML") return false;
  if (cfg.product === "NRML" && (!isNonNeg(s.futCarryMarginBufferPct) || !isNonNeg(s.futOvernightGapPct))) {
    return false;
  }
  return futuresSymbolFields(cfg);
}

/**
 * MCX M4 — the MCX twin of futuresConfigured: the SHARED futures dials, a positive mcxMarginBudget (absent
 * / 0 = refused until the trader sets it), well-formed MCX times / basis when set, and the symbol's
 * futures fields. NFO's futMarginBudget / futLastEntry / futExpiryCutoff are not needed. NRML passes here
 * and is refused next (fut_carry_disabled: MCX has no carry-forward, whatever futCarryEnabled says).
 */
export function mcxConfigured(cfg: SymbolConfig, s: EngineSettings): boolean {
  if (!sharedFuturesDials(s) || !isPos(s.mcxMarginBudget)) return false;
  if (s.mcxEntryStart !== undefined && strictHhmm(s.mcxEntryStart) === null) return false;
  if (s.mcxLastEntry !== undefined && strictHhmm(s.mcxLastEntry) === null) return false;
  if (s.mcxMaxBasisPct !== undefined && !isPos(s.mcxMaxBasisPct)) return false;
  if (cfg.product !== "MIS" && cfg.product !== "NRML") return false;
  return futuresSymbolFields(cfg);
}

/** The dials every futures segment shares: leverage cap, ₹ risk per trade, the risk budget, margin age. */
function sharedFuturesDials(s: EngineSettings): boolean {
  if (!isPos(s.futLeverageCap) || !isPos(s.maxRiskPerTrade)) return false;
  if (s.futMarginMaxAgeS !== undefined && !isPos(s.futMarginMaxAgeS)) return false;
  const budgetMode = s.riskBudgetMode ?? "daily";
  if (budgetMode !== "daily" && budgetMode !== "off") return false;
  if (budgetMode === "daily" && !isPos(s.maxDailyLoss)) return false;
  return true;
}

/** A futures symbol's own fields: whole lots and a known band reference. */
function futuresSymbolFields(cfg: SymbolConfig): boolean {
  if (!isPosInt(cfg.lots)) return false;
  if (cfg.bandRef === undefined || !BAND_REFS.includes(cfg.bandRef)) return false;
  return true;
}

/**
 * The exit spec of a symbol, or null when it is unusable (→ `invalid_exit_config`).
 * EQ: only "pct" (absent = pct) is accepted and NOT validated, exactly as before F2; "points" on
 * an EQ symbol is refused until the order manager reads the intent's exit spec.
 * FUT: pct needs slPct / targetPct > 0; points needs slPoints / targetPoints > 0.
 */
export function exitSpecOf(cfg: SymbolConfig, isFut: boolean): ExitSpec | null {
  const mode = cfg.exitMode ?? "pct";
  if (mode === "pct") {
    if (isFut && (!isPos(cfg.slPct) || !isPos(cfg.targetPct))) return null;
    return { mode: "pct", sl: cfg.slPct, target: cfg.targetPct };
  }
  if (mode === "points" && isFut) {
    if (!isPos(cfg.slPoints) || !isPos(cfg.targetPoints)) return null;
    return { mode: "points", sl: cfg.slPoints, target: cfg.targetPoints };
  }
  return null;
}

/**
 * Is the caller's contract snapshot usable for this FUT symbol today?
 * False → SKIP `contract_unresolved`.
 *
 * The exchange is the SYMBOL's segment's: NFO for an NFO symbol (no exchange on its config = NFO, as
 * before M4), MCX for an MCX symbol. MCX M4 — an MCX contract is accepted ONLY when (03 §4 M4 item 3):
 *   • MCX is enabled (`s.mcxEnabled === true`; the pre-M4 3-argument call never resolves MCX);
 *   • the snapshot carries an explicit, usable qtyUnit / pointValue pair (never the NFO default of 1);
 *   • DEFENCE IN DEPTH (review): the underlying is in the reviewed spec table (MCX_UNDERLYINGS), and the
 *     snapshot agrees with its spec — qtyUnit, pointValue === pointValuePerQtyUnit, lotSize ===
 *     lotsizeExpected. A point value 10× too low would otherwise understate every ₹ gate 10×;
 *   • `noEntryFrom` is a real date, not after the expiry, and today is BEFORE it — so never inside the
 *     contract's roll window or Angel's pre-tender block, and never on its expiry day.
 */
export function contractResolved(
  inst: InstrumentContext | undefined,
  cfg: SymbolConfig,
  today: string,
  s?: Pick<EngineSettings, "mcxEnabled">,
): inst is InstrumentContext {
  if (inst === undefined) return false;
  const mcx = symbolSegment(cfg) === "MCX_FUT";
  if (inst.kind !== "FUT" || inst.exchange !== (mcx ? "MCX" : "NFO")) return false;
  if (typeof inst.token !== "string" || inst.token.length === 0) return false;
  if (inst.underlying !== underlyingOf(cfg)) return false;
  if (!isPosInt(inst.lotSize) || !isPos(inst.tickSize)) return false;
  if (!isCalendarDate(inst.expiry)) return false; // e.g. "2026-13-45" or "2027-02-29"
  if (inst.expiry < today) return false; // an expired contract can never be traded
  if (mcx) {
    if (s?.mcxEnabled !== true) return false;
    if (!isQtyUnit(inst.qtyUnit) || pointValueOf(inst) === null) return false;
    if (!isMcxUnderlying(inst.underlying)) return false;
    const spec = mcxSpec(inst.underlying);
    if (inst.qtyUnit !== spec.qtyUnit || inst.pointValue !== spec.pointValuePerQtyUnit || inst.lotSize !== spec.lotsizeExpected) return false;
    if (!isCalendarDate(inst.noEntryFrom) || inst.noEntryFrom > inst.expiry || today >= inst.noEntryFrom) return false;
  }
  return true;
}

/** The ContractSnapshot part of an InstrumentContext (what the intent and the position keep). */
export function snapshotOf(inst: InstrumentContext): ContractSnapshot {
  return {
    exchange: inst.exchange,
    token: inst.token,
    kind: inst.kind,
    underlying: inst.underlying,
    tradingsymbol: inst.tradingsymbol,
    ...(inst.expiry !== undefined ? { expiry: inst.expiry } : {}),
    lotSize: inst.lotSize,
    tickSize: inst.tickSize,
    // MCX M1 — carried only when the contract has them (an NFO snapshot stays byte-identical).
    ...(inst.qtyUnit !== undefined ? { qtyUnit: inst.qtyUnit } : {}),
    ...(inst.pointValue !== undefined ? { pointValue: inst.pointValue } : {}),
  };
}

/**
 * The LTP the band guard compares the alert price against, or null when that reference is
 * missing (→ `band_ref_unavailable`). "traded" is the traded contract's LTP (as before F2).
 */
export function bandReferenceLtp(bandRef: BandRef | undefined, market: MarketContext): number | null {
  const ref = bandRef ?? "traded";
  if (ref === "traded") return market.ltp;
  const v = ref === "spot" ? market.instrument?.underlyingLtp : ref === "chart_contract" ? market.instrument?.chartContractLtp : undefined;
  return typeof v === "number" && Number.isFinite(v) ? v : null;
}

/**
 * bandRef spot / chart_contract: the band checks the REFERENCE, but the TRADED LTP sizes the trade
 * (units × LTP, the % stop distance). This is the sanity bound on the traded tick: it must sit
 * within futMaxBasisPct (default 2%) of the reference, else a bad tick or a wrong-token LTP
 * (e.g. 100, or BANKNIFTY's 57,000) would size the trade. Written as |ltp − ref| ≤ ref × pct / 100
 * so the bound is exact (no float drift from a ratio).
 */
export function basisWithinBound(ltp: number, refLtp: number, s: EngineSettings, seg: Segment = "NSE_FUT"): boolean {
  // MCX M4 — the bound is per segment: MCX reads mcxMaxBasisPct, NFO futMaxBasisPct (never each other's).
  const pct = seg === "MCX_FUT" ? (s.mcxMaxBasisPct ?? DEFAULT_MCX_MAX_BASIS_PCT) : (s.futMaxBasisPct ?? DEFAULT_MAX_BASIS_PCT);
  return refLtp > 0 && Math.abs(ltp - refLtp) <= (refLtp * pct) / 100;
}

/**
 * Sizing of one FUT entry: units, margin charge and ₹ risk at the stop. MCX M1 (03 §3.9): `units` is
 * the BROKER quantity (lots × lotSize, or lots when the contract's qtyUnit is "lots"), and every ₹
 * figure is × the snapshot's pointValue. Absent qtyUnit / pointValue (every NFO contract) → exactly
 * the pre-MCX numbers.
 */
export interface FuturesSizing {
  lots: number;
  lotSize: number;
  units: number;
  /** lots × marginPerLot × (1 + buffer%) — NaN when marginPerLot is unusable. */
  capitalCharge: number;
  /** units × LTP × pointValue (the traded contract). */
  notional: number;
  /** One lot's notional: qtyPerLot × LTP × pointValue (for the margin plausibility check). */
  lotNotional: number;
  /** units × risk per unit × pointValue; NRML: risk per unit = max(stop distance, overnight gap allowance). */
  riskAtStop: number;
}

export function sizeFutures(
  cfg: SymbolConfig,
  s: EngineSettings,
  inst: InstrumentContext,
  ltp: number,
  exit: ExitSpec,
): FuturesSizing {
  const lots = cfg.lots as number;
  const lotSize = inst.lotSize;
  // lotSize unless the quantity counts lots; 1 unless the contract says otherwise (MCX). FAIL-SAFE:
  // either UNKNOWN (an MCX contract without its pair) → NaN: nothing is sized, the first gate refuses.
  const perLot = qtyPerLot(inst) ?? NaN;
  const pv = pointValueOf(inst) ?? NaN;
  const units = lots * perLot;
  const isCarry = cfg.product === "NRML";
  const bufferPct = isCarry ? (s.futCarryMarginBufferPct as number) : 0;
  const marginPerLot = isPos(inst.marginPerLot) ? inst.marginPerLot : NaN;
  // L4 — ₹ figures are rounded to paise once, here, so the gates and the intent agree.
  const capitalCharge = Number.isNaN(pv) || Number.isNaN(perLot) ? NaN : toPaise(lots * marginPerLot * (1 + bufferPct / 100));
  const stopDistance = exit.mode === "points" ? exit.sl : (ltp * exit.sl) / 100;
  const perUnit = isCarry ? Math.max(stopDistance, (ltp * (s.futOvernightGapPct as number)) / 100) : stopDistance;
  return {
    lots,
    lotSize,
    units,
    capitalCharge,
    // × pv last: × 1 is exact, so an NFO sizing is bit-identical.
    notional: units * ltp * pv,
    lotNotional: perLot * ltp * pv,
    riskAtStop: toPaise(units * perUnit * pv),
  };
}

/**
 * Is marginPerLot usable: positive, fresh (−5 s ≤ age ≤ futMarginMaxAgeS) and plausible
 * (5%–100% of one lot's notional)?
 */
export function marginUsable(inst: InstrumentContext, s: EngineSettings, now: Date, lotNotional: number): boolean {
  if (!isPos(inst.marginPerLot)) return false;
  if (typeof inst.marginAsOf !== "number" || !Number.isFinite(inst.marginAsOf)) return false;
  const maxAgeMs = (s.futMarginMaxAgeS ?? DEFAULT_MARGIN_MAX_AGE_S) * 1000;
  const ageMs = now.getTime() - inst.marginAsOf;
  if (ageMs < -MARGIN_FUTURE_SKEW_MS || ageMs > maxAgeMs) return false;
  if (!isPos(lotNotional)) return false;
  return inst.marginPerLot >= lotNotional / MIN_MARGIN_DIVISOR && inst.marginPerLot <= lotNotional;
}

/**
 * ₹ at risk on an open position: its stored riskAtStop, else qty × |entry − stop| × pointValue (MCX M1;
 * absent = 1); null = unknown — including a position whose point value is unknown (pointValue null),
 * whose stored ₹ figure is not trusted either.
 */
export function openRiskOf(p: OpenPosition): number | null {
  const pv = openPointValue(p);
  if (pv === null) return null;
  if (p.riskAtStop !== undefined) return isNonNeg(p.riskAtStop) ? p.riskAtStop : null;
  if (!isPos(p.entryPrice) || !isPos(p.slPrice) || !isPos(p.qty)) return null; // e.g. a pending row
  return p.qty * Math.abs(p.entryPrice - p.slPrice) * pv;
}

export const isFutPosition = (p: OpenPosition): boolean => p.kind === "FUT";

/**
 * MCX M4 — the ₹ per point per unit of an OPEN position: the caller already resolved it from the stored
 * snapshot (positionsRepo: storedPointValue, which checks the qtyUnit), so an OpenPosition carries no
 * qtyUnit. Absent = 1, except on a row the caller says is MCX (absent there = UNKNOWN); null, NaN or ≤ 0
 * = unknown. For a row without `exchange` this is exactly pointValueOf(p) (M1).
 */
export function openPointValue(p: Pick<OpenPosition, "pointValue" | "exchange">): number | null {
  if (p.pointValue === null) return null;
  if (p.pointValue === undefined) return p.exchange === "MCX" ? null : 1;
  return Number.isFinite(p.pointValue) && p.pointValue > 0 ? p.pointValue : null;
}

/**
 * MCX M4 — does an open FUT row's margin count against the budget of `seg`? A known MCX row only against
 * MCX's, a known non-MCX row only against NFO's; a row of UNKNOWN exchange against both (the safe side).
 */
export function chargesSegment(p: Pick<OpenPosition, "exchange">, seg: Segment): boolean {
  if (p.exchange === undefined || p.exchange === null) return true;
  return seg === "MCX_FUT" ? p.exchange === "MCX" : p.exchange !== "MCX";
}
