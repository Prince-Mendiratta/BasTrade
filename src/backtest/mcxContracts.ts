// MCX M9a — MCX contracts for the backtest, on M3a's real API (src/market/mcx, pure; no I/O).
//
// Everything about a contract comes from M3a:
//   • parseMcxMaster(rows).contracts(u) — the live master's MCX FUTCOM rows, validated against the
//     reviewed spec table; a bad row poisons the commodity (fail closed).
//   • mcxSpec(u) — the multiplier. M3a is renaming its per-LOT field (McxSpec.pointValue →
//     pointValuePerLot; McxFutureContract.pointValue becomes per order unit), so this module reads
//     the multiplier ONLY through names whose meaning survives that rename:
//       mcxSpec(u).pointValuePerQtyUnit  ₹ per 1.0 move per unit of order quantity
//                                        (CRUDEOIL 1, GOLDM 0.1, GOLD 100, ZINC 1000)
//       contract.lotSize                 order units per lot (Angel's lotsize; qtyUnit "units")
//     ₹ per point of a position = order qty × pointValuePerQtyUnit = lots × (lotSize × per unit).
//     One form, everywhere (the review's "never mixed").
//   • resolveMcxFuture — which contract a new entry trades on a date: the roll window, and Angel's
//     pre-tender/tender block for EVERY delivery commodity (bullion and base metals), counted on M2's
//     real McxCalendar object (so M3a's buffer day applies past its completeUntil). The resolver runs
//     over a master parsed from synthesized rows of the backtest's contracts (live + expired), so it
//     is M3a's own code end to end.
//
// Backtest additions: `synthetic` marks a contract the live master no longer lists (expired; Angel has
// no history for it, 02 §6), built by expiredMcxContract for runs on RECORDED candles; and `front`,
// the nearest unexpired contract, reported as `rolled` when the traded one differs.

import {
  MCX_DEFAULT_BLOCK_DAYS_BEFORE_TENDER,
  isMcxUnderlying,
  mcxSpec,
  parseMcxMaster,
  resolveMcxFuture,
  McxError,
  type McxFutureContract,
  type McxMaster,
  type McxMasterRow,
  type McxTradingCalendar,
} from "../market/mcx/index.ts";

const MON = ["JAN", "FEB", "MAR", "APR", "MAY", "JUN", "JUL", "AUG", "SEP", "OCT", "NOV", "DEC"];

/**
 * A scrip-master FUTCOM row for `underlying` expiring `expiry` (YYYY-MM-DD) that M3a's validation
 * accepts: lotsize, tick and freeze from mcxSpec, symbol = name + DDMMMYY + FUT. `token` must be numeric.
 */
export function synthMasterRow(underlying: string, expiry: string, token: string): McxMasterRow {
  const s = mcxSpec(underlying);
  const [y, m, d] = expiry.split("-");
  const mmm = MON[Number(m) - 1]!;
  return {
    token,
    symbol: `${underlying}${d}${mmm}${y!.slice(2)}FUT`,
    name: underlying,
    exch_seg: "MCX",
    tick_size: `${s.tickPaise}.000000`,
    expiry: `${d}${mmm}${y}`,
    lotsize: String(s.lotsizeExpected),
    instrumenttype: "FUTCOM",
    strike: "0.000000",
    freeze_qty: String(s.freezeQtyExpected),
  };
}

/** An MCX futures contract (M3a) plus whether the live master still lists it. */
export type McxBacktestContract = McxFutureContract & { readonly synthetic: boolean };

/** The live master's validated contracts of `underlying` (M3a), or [] when it lists none. THROWS other McxErrors. */
export function mcxContractsFromMaster(master: McxMaster, underlying: string): McxBacktestContract[] {
  try {
    return master.contracts(underlying).map((c) => ({ ...c, synthetic: false }));
  } catch (e) {
    if (e instanceof McxError && e.code === "no_contracts") return [];
    throw e;
  }
}

export interface ExpiredContractInput {
  underlying: string;
  /** Angel's tradingsymbol, e.g. "CRUDEOIL18NOV26FUT". */
  tradingsymbol: string;
  /** YYYY-MM-DD. */
  expiry: string;
  /** Angel's token, when known (only used as a label: no Angel history exists for it). */
  token?: string;
  /** When given, must equal M3a's lotsizeExpected. */
  lotSize?: number;
}

/**
 * A contract the live master no longer lists, built by M3a's parseMcxMaster from a synthesized row
 * (so it has exactly M3a's fields). THROWS for an unknown commodity or inconsistent input.
 */
export function expiredMcxContract(i: ExpiredContractInput): McxBacktestContract {
  if (!isMcxUnderlying(i.underlying)) throw new Error(`MCX contracts file: ${i.underlying} is not in M3a's MCX spec table (mcxSpec)`);
  if (!/^\d{4}-\d{2}-\d{2}$/.test(i.expiry)) throw new Error(`MCX contracts file: ${i.tradingsymbol}: expiry must be YYYY-MM-DD`);
  const s = mcxSpec(i.underlying);
  if (i.lotSize !== undefined && i.lotSize !== s.lotsizeExpected) {
    throw new Error(`MCX contracts file: ${i.tradingsymbol}: lotSize ${i.lotSize} ≠ M3a's ${s.lotsizeExpected} (${s.lotsizeUnit})`);
  }
  const row = synthMasterRow(i.underlying, i.expiry, "1");
  if (i.tradingsymbol !== row.symbol) throw new Error(`MCX contracts file: tradingsymbol "${i.tradingsymbol}" disagrees with underlying + expiry ("${row.symbol}")`);
  const c = parseMcxMaster([row]).contracts(i.underlying)[0]!;
  return Object.freeze({ ...c, symboltoken: i.token ?? `synthetic:${i.tradingsymbol}`, synthetic: true });
}

/** `[{underlying, tradingsymbol, expiry, token?, lotSize?}]` (--contracts) → expired contracts. THROWS on a bad row. */
export function parseMcxContractsJson(json: unknown): McxBacktestContract[] {
  if (!Array.isArray(json)) throw new Error("MCX contracts file: expected a JSON array of contracts");
  return json.map((raw, i) => {
    const r = raw as Record<string, unknown>;
    const str = (k: string) => {
      const v = r[k];
      if (typeof v !== "string" || v === "") throw new Error(`MCX contracts file row ${i}: ${k} is required`);
      return v;
    };
    return expiredMcxContract({
      underlying: str("underlying"),
      tradingsymbol: str("tradingsymbol"),
      expiry: str("expiry"),
      ...(typeof r.token === "string" && r.token !== "" ? { token: r.token } : {}),
      ...(typeof r.lotSize === "number" ? { lotSize: r.lotSize } : {}),
    });
  });
}

// ── The multiplier (one form) ─────────────────────────────────────────────────────────────────

/** Order quantity for `lots` lots: lots × lotSize (M3a's qtyUnit "units"). */
export function brokerQtyOf(k: Pick<McxFutureContract, "lotSize">, lots: number): number {
  return lots * k.lotSize;
}

/**
 * ₹ per 1.0 price move per LOT = lotSize × mcxSpec(u).pointValuePerQtyUnit, or null when unusable
 * (the signal then SKIPs contract_unresolved, never guessed): the commodity must be in M3a's table, the
 * contract's lotsize must be the spec's (else Angel's quantity semantics changed), quantity must count
 * units, and the result must be whole rupees (every MCX futures multiplier is; the engine sizes in
 * whole "units").
 */
export function rupeesPerPointPerLot(k: Pick<McxFutureContract, "underlying" | "lotSize" | "qtyUnit">): number | null {
  if (!isMcxUnderlying(k.underlying)) return null;
  const s = mcxSpec(k.underlying);
  if (k.qtyUnit !== "units" || !(Number.isInteger(k.lotSize) && k.lotSize > 0) || k.lotSize !== s.lotsizeExpected) return null;
  const perUnit = s.pointValuePerQtyUnit;
  if (!(typeof perUnit === "number" && Number.isFinite(perUnit) && perUnit > 0)) return null;
  const raw = brokerQtyOf(k, 1) * perUnit;
  const whole = Math.round(raw);
  return whole > 0 && Math.abs(raw - whole) < 1e-9 ? whole : null;
}

// ── Which contract ────────────────────────────────────────────────────────────────────────────

export interface ResolvedMcxContract {
  /** The contract a new entry trades (M3a's resolveMcxFuture). */
  traded: McxBacktestContract;
  /** The nearest unexpired contract. */
  front: McxBacktestContract;
  /** True when `traded` is not the front contract (roll window, or the front is blocked). */
  rolled: boolean;
}

export interface McxPickerOptions {
  contracts: readonly McxBacktestContract[];
  /**
   * M2's McxCalendar (the run's, overrides included). Passed to M3a as is: its isTradingDay AND its
   * completeUntil, past which M3a widens the windows by a buffer day. Never a hand-built stand-in.
   */
  calendar: McxTradingCalendar;
  /** M3a's rollDays (default 1). */
  rollDays?: number;
  /** M3a's blockDaysBeforeTender (default 5; delivery commodities only). */
  blockDaysBeforeTender?: number;
}

/**
 * `(underlying, date) → the traded and front contracts`, or `{ error }` with M3a's reason. M3a's
 * resolver runs on a master parsed from synthesized rows of the backtest's contracts (one per expiry),
 * and its answer is mapped back to the backtest contract by expiry. Never guessed.
 */
export function makeMcxPicker(o: McxPickerOptions): (underlying: string, date: string) => ResolvedMcxContract | { error: string } {
  const masters = new Map<string, { master: McxMaster; own: McxBacktestContract[] } | { error: string }>();
  const masterFor = (u: string) => {
    const hit = masters.get(u);
    if (hit) return hit;
    const own = o.contracts.filter((c) => c.underlying === u).sort((a, b) => (a.expiry < b.expiry ? -1 : a.expiry > b.expiry ? 1 : 0));
    let entry: { master: McxMaster; own: McxBacktestContract[] } | { error: string };
    if (new Set(own.map((c) => c.expiry)).size !== own.length) entry = { error: `two ${u} contracts share an expiry in the backtest's list` };
    else {
      try {
        entry = { master: parseMcxMaster(own.map((c, i) => synthMasterRow(c.underlying, c.expiry, String(i + 1)))), own };
      } catch (e) {
        entry = { error: e instanceof Error ? e.message : String(e) };
      }
    }
    masters.set(u, entry);
    return entry;
  };
  return (underlying, date) => {
    const m = masterFor(underlying);
    if ("error" in m) return m;
    const front = m.own.find((c) => c.expiry >= date);
    if (!front) return { error: `no unexpired MCX ${underlying} contract on ${date} in the backtest's list` };
    let resolved: McxFutureContract;
    try {
      resolved = resolveMcxFuture(underlying, date, {
        master: m.master,
        calendar: o.calendar,
        rollDays: o.rollDays ?? 1,
        blockDaysBeforeTender: o.blockDaysBeforeTender ?? MCX_DEFAULT_BLOCK_DAYS_BEFORE_TENDER,
      });
    } catch (e) {
      return { error: e instanceof McxError || e instanceof Error ? e.message : String(e) };
    }
    const traded = m.own.find((c) => c.expiry === resolved.expiry)!;
    return { traded, front, rolled: traded.tradingsymbol !== front.tradingsymbol };
  };
}
