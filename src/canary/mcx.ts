// MCX M0 — the MCX parts of the live canary and of the margin probe. Pure: no I/O.
//
// Facts used (docs/research/2026-12-03-mcx/02 §1–§5, 11; ../2026-11-28-algo/09-mcx.md §4.3, §5.3):
//   • MCX futures rows: exch_seg "MCX", instrumenttype FUTCOM (commodity) / FUTIDX (MCX index),
//     symbol <NAME><DD><MMM><YY>FUT, expiry DDMMMYYYY, tick_size in PAISE, lotsize in the
//     exchange's trading unit, freeze_qty = the exact exchange maximum, in lotsize units.
//   • NCO (NSE commodity) rows share 18 names with MCX (CRUDEOILM, GOLDM, …) and are NOT tradeable
//     on exchange "MCX" ("invalid symboltoken"): filter on exch_seg first, never on name alone.
//   • lotsize is NOT the rupee multiplier. P&L per lot = Δprice × point value (GOLD lotsize 1 but
//     ₹100 per ₹1 move; ZINC lotsize 5 but ₹5,000). The master does not carry it: MCX_POINT_VALUE.
//   • The order quantity is PROBABLY lots × lotsize (units), as on NFO. UNVERIFIED for 2026: this
//     module's judgeQtyUnit() reads the answer from margin/v1/batch, at zero risk.
//   • Daily price band (DPR): 4% non-agri, 3% gold, from the previous close. A far LIMIT must stay
//     inside it; the FULL quote's lowerCircuit / upperCircuit carry it.
//   • Angel squares MCX intraday off 15 min before the close (23:15 / 23:40), 45 min before on
//     option-devolvement days (22:45 / 23:10; possibly 22:55, runbook §7.9). The canary window
//     ends at 22:30, clear of every reading.
//   • Fill risk (review M2): every far price is ≥ 2% from LTP and, by default, at the band's edge;
//     no order goes out in the US-data (08:30 New York) or Wednesday EIA (10:30 New York) windows.

import type { ScripMasterRow } from "../broker/instruments.ts";
import { parseMasterExpiry, type FuturesMasterRow } from "../broker/futuresContracts.ts";
import { roundToTickDirected } from "../broker/tick.ts";
import { addDays, istDate } from "../util/calendar.ts";
import { CanaryRefused } from "./errors.ts";

export type QtyUnit = "units" | "lots";
export type McxSession = "day" | "evening";

/** The canary/probe default: cash-settled (no tender trap), lotsize 10 ≠ 1 (units ≠ lots), liquid. */
export const MCX_DEFAULT_UNDERLYING = "CRUDEOILM";

/**
 * ₹ P&L per ₹1.0 price move per LOT (TradingView `pointvalue`, research 02 §1.4; to be cross-checked
 * against the MCX contract specifications). Used here only to size one lot's notional for the margin
 * sanity checks. NOT the master's lotsize.
 */
export const MCX_POINT_VALUE: Readonly<Record<string, number>> = {
  GOLD: 100,
  GOLDM: 10,
  GOLDTEN: 1,
  GOLDGUINEA: 1,
  GOLDPETAL: 1,
  SILVER: 30,
  SILVERM: 5,
  SILVERMIC: 1,
  SILVER100: 10,
  CRUDEOIL: 100,
  CRUDEOILM: 10,
  NATURALGAS: 1250,
  NATGASMINI: 250,
  COPPER: 2500,
  ZINC: 5000,
  LEAD: 5000,
  ALUMINIUM: 5000,
  ZINCMINI: 1000,
  LEADMINI: 1000,
  ALUMINI: 1000,
  NICKEL: 250,
  MENTHAOIL: 360,
  CARDAMOM: 100,
  COTTON: 25,
  KAPAS: 4,
  ELECDMBL: 50,
  STEELREBAR: 5,
  MCXBULLDEX: 15,
  MCXMETLDEX: 40,
};

/** A real one-lot futures margin is 4%–45% of one lot's notional (MCX floors ≈ 6–12%; generous). */
export const PLAUSIBLE_LOT_MARGIN = { min: 0.04, max: 0.45 } as const;

/**
 * A tighter per-underlying floor for one lot's margin (fraction of notional), where the exchange's
 * floor is known: CRUDEOIL(M) ≥ 11% (initial margin floor + 1% ELM, research 09 §5.4) → 8%.
 */
export const MCX_MIN_LOT_MARGIN: Readonly<Record<string, number>> = { CRUDEOILM: 0.08, CRUDEOIL: 0.08 };

/** Every far price is at least this far from LTP (review M2: 2%, not 1%). */
export const MCX_MIN_OFFSET_PCT = 2.0;
/** An explicit --mcx-offset-pct / --mcx-sl-offset-pct above this is refused (MCX bands relax to 9% at most). */
export const MCX_MAX_OFFSET_PCT = 10.0;
/** No MCX future has a bigger lot than COPPER's 2,500 (NATURALGAS 1,250); NFO's 1,000 cap is too small. */
export const MCX_MAX_LOT_UNITS = 5000;

/** The live canary's MCX window (IST, Mon–Fri): after the open settles, before any Angel square-off. */
export const MCX_CANARY_WINDOW = { open: "09:15:00", close: "22:30:00" } as const;
/** MCX's "evening session" (non-agri trade continuously; the split matters for holidays and liquidity). */
export const MCX_EVENING_FROM = "17:00:00";

const IST_OFFSET_MS = 5.5 * 60 * 60 * 1000;

/** A scrip-master row with the extra field MCX rows carry. */
export interface McxFuturesRow extends FuturesMasterRow {
  freeze_qty?: string;
}

export interface McxContract {
  exchange: "MCX";
  /** WebSocket 2.0 exchangeType (mcx_fo). */
  exchangeType: 5;
  token: string;
  tradingsymbol: string;
  underlying: string;
  /** ISO date "YYYY-MM-DD". */
  expiry: string;
  /** The master's lotsize (exchange trading units per lot). */
  lotSize: number;
  /** Tick in RUPEES (the master stores paise). */
  tickSize: number;
  /** The exchange's maximum order size in lotsize units, when the master carries it. */
  freezeQty: number | null;
  instrumentType: "FUTCOM" | "FUTIDX";
}

const MCX_FUT_TYPES = new Set(["FUTCOM", "FUTIDX"]);

function isMcxFutureRow(r: McxFuturesRow): boolean {
  return r.exch_seg === "MCX" && MCX_FUT_TYPES.has(r.instrumenttype ?? "") && r.symbol.startsWith(r.name) && r.symbol.endsWith("FUT");
}

/** Keep only the MCX futures rows for `underlyings` (exch_seg MCX; never NCO, never options). */
export function extractMcxFuturesRows(rows: readonly ScripMasterRow[], underlyings: readonly string[]): McxFuturesRow[] {
  const want = new Set(underlyings.map((u) => u.toUpperCase()));
  const out: McxFuturesRow[] = [];
  for (const r of rows as readonly McxFuturesRow[]) {
    if (!want.has(r.name) || !isMcxFutureRow(r)) continue;
    out.push({ ...r });
  }
  return out;
}

export interface PickMcxOptions {
  underlying: string;
  /** Today's IST date "YYYY-MM-DD". */
  today: string;
  /** Skip contracts expiring within this many days (0 = a contract still trades on its expiry day). */
  minDaysToExpiry?: number;
  /** How many contracts, nearest first. Default 1. */
  count?: number;
}

/** The nearest MCX futures contracts for `underlying`. Rows with an unusable expiry, lot or tick are skipped. */
export function pickMcxFutures(rows: readonly ScripMasterRow[], o: PickMcxOptions): McxContract[] {
  const cutoff = addDays(o.today, Math.max(0, o.minDaysToExpiry ?? 0));
  const want = o.underlying.toUpperCase();
  const out: McxContract[] = [];
  for (const r of rows as readonly McxFuturesRow[]) {
    if (r.name !== want || !isMcxFutureRow(r)) continue;
    const expiry = parseMasterExpiry(r.expiry);
    if (!expiry || expiry < cutoff) continue;
    const lotSize = Number(r.lotsize);
    const tickSize = Number(r.tick_size) / 100;
    if (!Number.isInteger(lotSize) || lotSize <= 0) continue;
    if (!Number.isFinite(tickSize) || tickSize <= 0) continue;
    const fq = Number(r.freeze_qty);
    out.push({
      exchange: "MCX",
      exchangeType: 5,
      token: r.token,
      tradingsymbol: r.symbol,
      underlying: r.name,
      expiry,
      lotSize,
      tickSize,
      freezeQty: Number.isFinite(fq) && fq > 0 ? fq : null,
      instrumentType: r.instrumenttype === "FUTIDX" ? "FUTIDX" : "FUTCOM",
    });
  }
  out.sort((a, b) => (a.expiry < b.expiry ? -1 : a.expiry > b.expiry ? 1 : 0));
  return out.slice(0, o.count ?? 1);
}

/** Bullion is physically settled: Angel blocks it before the tender period and liquidates longs on tender day 1. */
export function isBullion(underlying: string): boolean {
  return /^(GOLD|SILVER)/.test(underlying.toUpperCase());
}

/** "HH:MM:SS" in IST. */
export function istTimeOf(now: Date): string {
  return new Date(now.getTime() + IST_OFFSET_MS).toISOString().slice(11, 19);
}

/** Mon–Fri and 09:15:00 ≤ IST time ≤ 22:30:00. MCX holidays are not modelled: Angel rejects, harmlessly. */
export function isMcxCanaryWindow(now: Date): boolean {
  const dow = new Date(`${istDate(now)}T00:00:00Z`).getUTCDay();
  if (dow === 0 || dow === 6) return false;
  const t = istTimeOf(now);
  return t >= MCX_CANARY_WINDOW.open && t <= MCX_CANARY_WINDOW.close;
}

export function mcxSession(now: Date): McxSession {
  return istTimeOf(now) < MCX_EVENING_FROM ? "day" : "evening";
}

/** US daylight-saving time (2nd Sunday of March to the 1st Sunday of November) on this IST date. */
function usDst(isoDate: string): boolean {
  const y = Number(isoDate.slice(0, 4));
  const nthSunday = (month: number, n: number): string => {
    const dow = new Date(Date.UTC(y, month - 1, 1)).getUTCDay();
    const day = 1 + ((7 - dow) % 7) + 7 * (n - 1);
    return `${y}-${String(month).padStart(2, "0")}-${String(day).padStart(2, "0")}`;
  };
  return isoDate >= nthSunday(3, 2) && isoDate < nthSunday(11, 1);
}

/** "HH:MM" + minutes. */
function addMin(hhmm: string, min: number): string {
  const t = Number(hhmm.slice(0, 2)) * 60 + Number(hhmm.slice(3, 5)) + min;
  return `${String(Math.floor(t / 60)).padStart(2, "0")}:${String(t % 60).padStart(2, "0")}:00`;
}

/**
 * The news blackout this instant is in, or null. From 15 min before to 30 min after (IST):
 *   US data, 08:30 New York, every weekday → 18:45–19:30 (US summer 17:45–18:30);
 *   EIA crude inventories, Wednesday 10:30 New York → 20:45–21:30 (summer 19:45–20:30).
 * Research 09 §9.3. Crude can move several percent in a minute then.
 */
export function mcxBlackout(now: Date): string | null {
  const date = istDate(now);
  const t = istTimeOf(now);
  const summer = usDst(date);
  const dow = new Date(`${date}T00:00:00Z`).getUTCDay();
  const windows: { what: string; at: string; days: number[] }[] = [
    { what: "US data (08:30 New York)", at: summer ? "18:00" : "19:00", days: [1, 2, 3, 4, 5] },
    { what: "EIA crude inventories (Wednesday 10:30 New York)", at: summer ? "20:00" : "21:00", days: [3] },
  ];
  for (const w of windows) {
    if (!w.days.includes(dow)) continue;
    const from = addMin(w.at, -15);
    const to = addMin(w.at, 30);
    if (t >= from && t < to) return `${w.what}: no MCX canary order ${from.slice(0, 5)}–${to.slice(0, 5)} IST`;
  }
  return null;
}

/** Lot-specific wording only: "multiple(s) of (the) lot(s)" or "lot size" / "lotsize". */
const LOT_MULTIPLE_RE = /multiples? of (the )?lots?\b|lot\s*size/i;
/** A tick-size rejection ("price should be multiple of tick size") is never the lot-size one. */
const TICK_RE = /tick/i;

/**
 * Review H1 — is this rejection POSITIVELY the "quantity is not a multiple of the lot size" one? Only
 * that rejection proves the quantity is in units; any other (a rate limit, an RMS rule, a blip, a
 * tick error, "multiple sessions", "max lots") proves nothing. "multiple" or "lots" alone does not
 * count. Angel's error code for it is not documented (research 02 §2 and 09 §1 cite only the text,
 * "Quantity is not a multiple of the Lot size"), so the text decides; add the code once a real
 * capture shows it.
 */
export function isLotMultipleRejection(r: { message?: string | undefined; text?: string | undefined }): boolean {
  const t = `${r.message ?? ""} ${r.text ?? ""}`;
  return LOT_MULTIPLE_RE.test(t) && !TICK_RE.test(t);
}

/** One lot in the unit the probe settled: units → lotsize, lots → 1. */
export function mcxQtyFor(unit: QtyUnit, lotSize: number): number {
  return unit === "units" ? lotSize : 1;
}

/** ₹ notional of one lot = LTP × point value. */
export function oneLotNotional(ltp: number, pointValue: number): number {
  return Number((ltp * pointValue).toFixed(2));
}

function assertPositive(v: number, code: string, what: string): void {
  if (!Number.isFinite(v) || v <= 0) throw new CanaryRefused(code, `refused: ${what} is not a positive number (${v})`);
}

function decimals(tick: number): number {
  const s = tick.toString();
  const dot = s.indexOf(".");
  return dot === -1 ? 0 : s.length - dot - 1;
}

function checkOffset(off: number): void {
  if (!(off >= MCX_MIN_OFFSET_PCT)) {
    throw new CanaryRefused("fill_risk", `refused: MCX offset ${off}% is closer than ${MCX_MIN_OFFSET_PCT}% to LTP (fill risk)`);
  }
  if (!(off <= MCX_MAX_OFFSET_PCT)) {
    throw new CanaryRefused("offset_too_far", `refused: MCX offset ${off}% is beyond ${MCX_MAX_OFFSET_PCT}% (MCX bands relax to 9% at most)`);
  }
}

function distancePct(ltp: number, price: number): number {
  return (Math.abs(ltp - price) / ltp) * 100;
}

/**
 * The far BUY LIMIT. By default two ticks above the lower circuit — as far as the band allows, one
 * tick left for the modify; a rejection at the band is harmless. With `offsetPct`, that far below
 * LTP (rounded DOWN), but never under the same floor. Either way at least 2% below LTP, else refused.
 */
export function mcxLimitPrice(a: { ltp: number; tick: number; lowerCircuit: number | null | undefined; offsetPct?: number | undefined }): number {
  assertPositive(a.ltp, "bad_ltp", "LTP");
  assertPositive(a.tick, "bad_tick", "tick size");
  if (a.offsetPct !== undefined) checkOffset(a.offsetPct);
  const lc = a.lowerCircuit;
  if (lc === null || lc === undefined || !Number.isFinite(lc) || lc <= 0) {
    throw new CanaryRefused("band_unknown", "refused: the contract's price band (lower circuit) is unknown, so the limit cannot be proven inside it");
  }
  const floor = roundToTickDirected(lc + 2 * a.tick, a.tick, "up");
  const price = a.offsetPct === undefined ? floor : Math.max(floor, roundToTickDirected(a.ltp * (1 - a.offsetPct / 100), a.tick, "down"));
  if (!(price < a.ltp) || distancePct(a.ltp, price) < MCX_MIN_OFFSET_PCT) {
    throw new CanaryRefused(
      "fill_risk",
      `refused: the lower band ${lc} leaves only ${(((a.ltp - price) / a.ltp) * 100).toFixed(2)}% below LTP ${a.ltp} for ${price} (need ≥ ${MCX_MIN_OFFSET_PCT}%): the market is near its lower circuit`,
    );
  }
  return price;
}

/**
 * The modify: one tick lower than the working price, never under one tick above the lower circuit,
 * and still ≥ 2% below the FRESH LTP; else null (the modify is skipped and the order cancelled).
 */
export function mcxModifyPrice(a: { ltp: number; tick: number; lowerCircuit: number | null | undefined; placed: number }): number | null {
  if (!(a.ltp > 0) || !(a.tick > 0) || !(a.placed > a.tick)) return null;
  const m = roundToTickDirected(a.placed - a.tick, a.tick, "nearest");
  const lc = a.lowerCircuit;
  if (lc !== null && lc !== undefined && Number.isFinite(lc) && m < roundToTickDirected(lc + a.tick, a.tick, "up")) return null;
  if (!(m < a.ltp) || distancePct(a.ltp, m) < MCX_MIN_OFFSET_PCT) return null;
  return m;
}

/**
 * A BUY STOPLOSS_LIMIT that cannot trigger. By default just under the upper circuit: limit = upper
 * circuit − 1 tick, trigger = limit − gap (gap = max(1 tick, 0.1% of LTP)). With `offsetPct`, the
 * trigger that far above LTP (rounded UP), limit a gap above, clamped under the band. The trigger
 * must stay ≥ 2% above LTP, else refused.
 */
export function mcxStopLossPrices(a: { ltp: number; tick: number; upperCircuit: number | null | undefined; offsetPct?: number | undefined }): { trigger: number; limit: number } {
  assertPositive(a.ltp, "bad_ltp", "LTP");
  assertPositive(a.tick, "bad_tick", "tick size");
  if (a.offsetPct !== undefined) checkOffset(a.offsetPct);
  const uc = a.upperCircuit;
  if (uc === null || uc === undefined || !Number.isFinite(uc) || uc <= 0) {
    throw new CanaryRefused("band_unknown", "refused: the contract's upper circuit is unknown, so the SL-L cannot be proven inside the band");
  }
  const gap = Math.max(a.tick, roundToTickDirected(a.ltp * 0.001, a.tick, "up"));
  const cap = roundToTickDirected(uc - a.tick, a.tick, "down");
  let limit: number;
  let trigger: number;
  if (a.offsetPct === undefined) {
    limit = cap;
    trigger = roundToTickDirected(limit - gap, a.tick, "nearest");
  } else {
    trigger = roundToTickDirected(a.ltp * (1 + a.offsetPct / 100), a.tick, "up");
    limit = roundToTickDirected(trigger + gap, a.tick, "nearest");
    if (limit > cap) {
      limit = cap;
      trigger = roundToTickDirected(limit - gap, a.tick, "nearest");
    }
  }
  if (!(trigger > a.ltp) || distancePct(a.ltp, trigger) < MCX_MIN_OFFSET_PCT) {
    throw new CanaryRefused(
      "fill_risk",
      `refused: the upper band ${uc} leaves only ${(((trigger - a.ltp) / a.ltp) * 100).toFixed(2)}% above LTP ${a.ltp} for the SL-L trigger (need ≥ ${MCX_MIN_OFFSET_PCT}%)`,
    );
  }
  return { trigger, limit };
}

/** Exactly half a tick off the grid (the tick-validation probe). */
export function offTickPrice(price: number, tick: number): number {
  return Number((price + tick / 2).toFixed(decimals(tick) + 1));
}

/** A BUY price BELOW the lower circuit (≈ 1% under it): out of band, and never marketable. */
export function belowBandPrice(a: { lowerCircuit: number | null | undefined; tick: number }): number {
  const lc = a.lowerCircuit;
  if (lc === null || lc === undefined || !Number.isFinite(lc) || lc <= 0) throw new CanaryRefused("band_unknown", "refused: the lower circuit is unknown");
  assertPositive(a.tick, "bad_tick", "tick size");
  let p = roundToTickDirected(lc * 0.99, a.tick, "down");
  if (p >= lc) p = Number((lc - a.tick).toFixed(decimals(a.tick)));
  if (!(p > 0)) throw new CanaryRefused("band_unknown", `refused: no positive price below the lower circuit ${lc}`);
  return p;
}

// ── margins ─────────────────────────────────────────────────────────────────────────────────

const pct = (f: number): string => `${(f * 100).toFixed(1)}%`;
const rupees = (v: number): string => `₹${Math.round(v).toLocaleString("en-IN")}`;
const near = (x: number, target: number): boolean => Math.abs(x / target - 1) <= 0.25;

/**
 * The canary's pre-trade check: the margin Angel quotes for the EXACT order must look like ONE lot.
 * Above 45% of one lot's notional it is more than a lot can cost, i.e. Angel read the quantity as
 * lots: refuse.
 */
export function judgePreflightMargin(a: { margin: number; notionalPerLot: number }): { ok: boolean; fraction: number; reason: string } {
  if (!Number.isFinite(a.margin) || a.margin <= 0) return { ok: false, fraction: Number.NaN, reason: `no usable margin (${a.margin})` };
  if (!Number.isFinite(a.notionalPerLot) || a.notionalPerLot <= 0) {
    return { ok: false, fraction: Number.NaN, reason: `one lot's notional is unknown (${a.notionalPerLot})` };
  }
  const fraction = a.margin / a.notionalPerLot;
  if (fraction > PLAUSIBLE_LOT_MARGIN.max) {
    return {
      ok: false,
      fraction,
      reason: `the order's margin ${rupees(a.margin)} is ${pct(fraction)} of one lot's notional ${rupees(a.notionalPerLot)} — more than one lot can cost: Angel is probably reading the quantity as LOTS`,
    };
  }
  return { ok: true, fraction, reason: `the order's margin ${rupees(a.margin)} is ${pct(fraction)} of one lot's notional ${rupees(a.notionalPerLot)} — one lot` };
}

export interface MarginPoint {
  product: string;
  qty: number;
  /** ₹ totalMarginRequired, or null when Angel rejected the quantity / returned nothing usable. */
  margin: number | null;
  error?: string;
}

export interface QtyUnitVerdict {
  qtyUnit: QtyUnit | "inconclusive";
  reasons: string[];
}

/**
 * Units or lots, from margin/v1/batch at qty = lotsize (L), 1 and 2L for ONE product.
 *
 *   Units: qty L is ONE lot → its margin is a normal one-lot margin (4–45% of one lot's notional);
 *          qty 1 is rejected (not a whole lot), priced pro-rata (1/L of a lot) or rounded up to a lot.
 *   Lots:  qty 1 is ONE lot (a normal margin) and qty L is L lots → L × that, more than a lot's
 *          whole notional for any sane L.
 * Anything else (both readings plausible, nothing priced, non-proportional) is inconclusive.
 */
export function judgeQtyUnit(a: { lotSize: number; notionalPerLot: number; points: readonly MarginPoint[]; minFraction?: number }): QtyUnitVerdict {
  const L = a.lotSize;
  const N = a.notionalPerLot;
  const min = a.minFraction ?? PLAUSIBLE_LOT_MARGIN.min;
  const inBand = (f: number | null): boolean => f !== null && f >= min && f <= PLAUSIBLE_LOT_MARGIN.max;
  const reasons: string[] = [];
  const done = (v: QtyUnitVerdict["qtyUnit"], why: string): QtyUnitVerdict => ({ qtyUnit: v, reasons: [...reasons, why] });
  if (!Number.isInteger(L) || L <= 1) {
    return done("inconclusive", `lotsize ${L}: with lotsize 1 a quantity of 1 is one lot either way, so it cannot tell units from lots — probe a contract with lotsize > 1 (CRUDEOILM: 10)`);
  }
  if (!Number.isFinite(N) || N <= 0) return done("inconclusive", "one lot's notional (LTP × point value) is unknown, so no margin can be judged");

  const at = (q: number): MarginPoint | undefined => a.points.find((p) => p.qty === q);
  const usable = (p: MarginPoint | undefined): number | null => (p && p.margin !== null && Number.isFinite(p.margin) && p.margin > 0 ? p.margin : null);
  const pL = at(L);
  const p1 = at(1);
  const p2 = at(2 * L);
  const mL = usable(pL);
  const m1 = usable(p1);
  const m2 = usable(p2);
  const say = (q: number, p: MarginPoint | undefined, m: number | null, meaning: string): void => {
    if (!p) return;
    reasons.push(
      m !== null
        ? `qty ${q} (${meaning}): ${rupees(m)} = ${pct(m / N)} of one lot's notional ${rupees(N)}`
        : `qty ${q} (${meaning}): no margin — ${p.error ?? "nothing usable returned"}`,
    );
  };
  say(L, pL, mL, `1 lot if units, ${L} lots if lots`);
  say(1, p1, m1, `1 lot if lots, 1/${L} lot if units`);
  say(2 * L, p2, m2, `2 lots if units, ${2 * L} lots if lots`);
  // Review M1(a) — no verdict without proof the calculator prices the quantity at all: under either
  // reading qty 2L costs exactly twice qty L. A flat answer (the same ₹ for any qty) proves nothing.
  if (mL === null || m2 === null) {
    return done("inconclusive", `qty ${L} and qty ${2 * L} must both be priced (2× apart) before any verdict: the calculator's sensitivity to quantity is unproven`);
  }
  const r2 = m2 / mL;
  if (!near(r2, 2)) {
    return done("inconclusive", `margin is not linear in quantity — qty ${2 * L} costs ${r2.toFixed(2)}× qty ${L} (expected 2×), so it proves nothing`);
  }
  reasons.push(`qty ${2 * L} costs ${r2.toFixed(2)}× qty ${L}: linear in quantity, as expected`);

  const fU = mL !== null ? mL / N : null;
  const fL = m1 !== null ? m1 / N : null;
  if (m1 !== null) {
    const r = mL / m1;
    if (near(r, L)) {
      const u = inBand(fU);
      const l = inBand(fL);
      if (u && !l) return done("units", `qty ${L} is a normal one-lot margin (${pct(fU!)}) and qty 1 was priced pro-rata (1/${L} of a lot): quantity is in UNITS`);
      if (l && !u) return done("lots", `qty 1 is a normal one-lot margin (${pct(fL!)}) and qty ${L} costs ${L}× that (${pct(fU!)} of one lot's notional, more than a lot can cost): quantity is in LOTS`);
      return done("inconclusive", u ? "both readings give a plausible one-lot margin" : `neither reading gives a plausible one-lot margin (${(min * 100).toFixed(0)}%–45% of notional)`);
    }
    if (near(r, 1)) {
      if (inBand(fU)) return done("units", `qty 1 was charged a whole lot (rounded up) and qty ${L} the same one lot (${pct(fU!)}); under lots qty ${L} would cost ${L}× more: quantity is in UNITS`);
      return done("inconclusive", "qty 1 and qty lotsize cost the same, but not a plausible one-lot margin");
    }
    return done("inconclusive", `qty ${L} costs ${r.toFixed(2)}× qty 1 — neither 1× (rounding) nor ${L}× (proportional)`);
  }
  if (inBand(fU)) return done("units", `qty ${L} is a normal one-lot margin (${pct(fU!)}) and qty 1 got no margin (not a whole lot): quantity is in UNITS`);
  return done("inconclusive", `qty ${L} costs ${pct(fU!)} of one lot's notional (not a plausible one-lot margin) and qty 1 got no margin`);
}

/**
 * Review M1(b) — INTRADAY may carry broker leverage, and LOTS read through a 4× leveraged INTRADAY
 * margin looks exactly like UNITS. CARRYFORWARD carries none: it must be conclusive, and no other
 * conclusive product may disagree with it. Anything else is inconclusive.
 */
export function combineVerdicts(vs: Readonly<Partial<Record<string, QtyUnitVerdict["qtyUnit"]>>>): QtyUnitVerdict["qtyUnit"] {
  const cf = vs.CARRYFORWARD;
  if (cf === undefined || cf === "inconclusive") return "inconclusive";
  for (const v of Object.values(vs)) if (v !== undefined && v !== "inconclusive" && v !== cf) return "inconclusive";
  return cf;
}
