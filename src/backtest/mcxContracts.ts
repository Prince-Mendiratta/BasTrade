// MCX M9a — MCX contracts for the backtest, on M3a's real API (src/market/mcx, pure; no I/O).
//
// Everything about a contract comes from M3a:
//   • parseMcxMaster(rows).contracts(u) — the live master's MCX FUTCOM rows, validated against the
//     reviewed spec table (lotsize, tick, freeze); a bad row poisons the commodity (fail closed).
//   • McxFutureContract carries the multiplier under M3a's names:
//       pointValue           ₹ per 1.0 price move per LOT            (CRUDEOIL 100, GOLDM 10, GOLD 100, ZINC 5000)
//       pointValuePerQtyUnit ₹ per 1.0 price move per ORDER UNIT     (CRUDEOIL 1,   GOLDM 0.1, GOLD 100, ZINC 1000)
//       lotSize              order units per lot (Angel's lotsize; quantity = lots × lotSize, qtyUnit "units")
//     The backtest uses ONE form everywhere: ₹ per point of a position = lots × pointValue. It is
//     cross-checked against order qty × pointValuePerQtyUnit; a contract whose two forms disagree is
//     refused (never a mix: that is the 100× GOLDM error).
//   • resolveMcxFuture — which contract a new entry trades on a date: Angel's pre-tender/tender block
//     for delivery commodities (bullion, base metals), the roll window, on the MCX trading-day rule.
//
// Backtest additions: `synthetic` marks a contract the live master no longer lists (expired; Angel has
// no history for it, 02 §6), built from mcxSpec by expiredMcxContract for runs on RECORDED candles;
// and `front`, the nearest unexpired contract (what TradingView's <ROOT>1! shows), for the fill and the
// chart_contract band.

import {
  MCX_DEFAULT_BLOCK_DAYS_BEFORE_TENDER,
  MCX_HELD_INSTRUMENT_TYPE,
  McxError,
  isMcxUnderlying,
  mcxKey,
  mcxSpec,
  resolveMcxFuture,
  type McxFutureContract,
  type McxMaster,
  type McxUnderlying,
} from "../market/mcx/index.ts";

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

/** A contract the live master no longer lists, built from mcxSpec (THROWS for an unknown commodity). */
export function expiredMcxContract(i: ExpiredContractInput): McxBacktestContract {
  if (!isMcxUnderlying(i.underlying)) throw new Error(`MCX contracts file: ${i.underlying} is not in M3a's MCX spec table (mcxSpec)`);
  const s = mcxSpec(i.underlying);
  if (!/^\d{4}-\d{2}-\d{2}$/.test(i.expiry)) throw new Error(`MCX contracts file: ${i.tradingsymbol}: expiry must be YYYY-MM-DD`);
  const [y, m, d] = i.expiry.split("-");
  const mmm = ["JAN", "FEB", "MAR", "APR", "MAY", "JUN", "JUL", "AUG", "SEP", "OCT", "NOV", "DEC"][Number(m) - 1];
  const expected = `${i.underlying}${d}${mmm}${y!.slice(2)}FUT`;
  if (i.tradingsymbol !== expected) throw new Error(`MCX contracts file: tradingsymbol "${i.tradingsymbol}" disagrees with underlying + expiry ("${expected}")`);
  if (i.lotSize !== undefined && i.lotSize !== s.lotsizeExpected) {
    throw new Error(`MCX contracts file: ${i.tradingsymbol}: lotSize ${i.lotSize} ≠ M3a's ${s.lotsizeExpected} (${s.lotsizeUnit})`);
  }
  return Object.freeze({
    exchange: "MCX" as const,
    kind: "FUT" as const,
    instrumentType: MCX_HELD_INSTRUMENT_TYPE,
    key: mcxKey(s.underlying),
    underlying: s.underlying as McxUnderlying,
    tradingsymbol: i.tradingsymbol,
    symboltoken: i.token ?? `synthetic:${i.tradingsymbol}`,
    expiry: i.expiry,
    lotSize: s.lotsizeExpected,
    tickSize: s.tick,
    freezeQty: s.freezeQtyExpected,
    qtyUnit: s.qtyUnit,
    pointValue: s.pointValue,
    pointValuePerQtyUnit: s.pointValuePerQtyUnit,
    settlement: s.settlement,
    synthetic: true,
  });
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

// ── The multiplier (one form; cross-checked) ──────────────────────────────────────────────────

type Multiplier = Pick<McxFutureContract, "pointValue" | "pointValuePerQtyUnit" | "lotSize" | "qtyUnit">;

/** Order quantity for `lots` lots: lots × lotSize (M3a's qtyUnit "units"). */
export function brokerQtyOf(k: Pick<McxFutureContract, "lotSize">, lots: number): number {
  return lots * k.lotSize;
}

const isPos = (v: unknown): v is number => typeof v === "number" && Number.isFinite(v) && v > 0;

/**
 * ₹ per 1.0 price move per LOT (M3a's pointValue), or null when unusable (the signal then SKIPs
 * contract_unresolved): both forms must be positive and agree — lotSize × pointValuePerQtyUnit =
 * pointValue — and the value must be whole rupees (every MCX futures multiplier is; the engine sizes in
 * whole "units").
 */
export function rupeesPerPointPerLot(k: Multiplier): number | null {
  if (!isPos(k.pointValue) || !isPos(k.pointValuePerQtyUnit)) return null;
  if (!(Number.isInteger(k.lotSize) && k.lotSize > 0) || k.qtyUnit !== "units") return null;
  if (Math.abs(brokerQtyOf(k, 1) * k.pointValuePerQtyUnit - k.pointValue) > 1e-9 * k.pointValue) return null;
  const whole = Math.round(k.pointValue);
  return Math.abs(k.pointValue - whole) < 1e-9 ? whole : null;
}

// ── Which contract ────────────────────────────────────────────────────────────────────────────

/** A minimal McxMaster over a fixed list (live + expired), so M3a's resolver can pick among them. */
export function mcxMasterOf(contracts: readonly McxBacktestContract[]): McxMaster {
  const sorted = contracts.slice().sort((a, b) => (a.expiry < b.expiry ? -1 : a.expiry > b.expiry ? 1 : 0));
  return {
    contracts(underlying: string) {
      const u = underlying.startsWith("MCX:") ? underlying.slice(4) : underlying;
      const list = sorted.filter((c) => c.underlying === u);
      if (list.length === 0) throw new McxError("no_contracts", `MCX: no ${u} contracts in the backtest's list`, { underlying: u });
      return list;
    },
    byToken: (token: string) => sorted.find((c) => c.symboltoken === token),
    problems: [],
    heldUnderlyings: [...new Set(sorted.map((c) => c.underlying))],
    ignoredUnderlyings: [],
  };
}

export interface ResolvedMcxContract {
  /** The contract a new entry trades (M3a's resolveMcxFuture). */
  traded: McxBacktestContract;
  /** The nearest unexpired contract (what <ROOT>1! shows until it expires). */
  front: McxBacktestContract;
  /** True when `traded` is not the front contract (roll window, or the front is blocked). */
  rolled: boolean;
}

export interface PickMcxContractOptions {
  underlying: string;
  /** The signal's IST date. */
  date: string;
  /** Does MCX trade on a date (the MCX calendar; M3a requires it, with no default). */
  isTradingDay: (isoDate: string) => boolean;
  /** M3a's rollDays (default 1). */
  rollDays?: number;
  /** M3a's blockDaysBeforeTender (default 5; delivery commodities only). */
  blockDaysBeforeTender?: number;
}

/** The traded and front contracts, or `{ error }` (M3a's reason) when there is none. Never guessed. */
export function pickMcxContract(
  contracts: readonly McxBacktestContract[],
  o: PickMcxContractOptions,
): ResolvedMcxContract | { error: string } {
  const own = contracts.filter((c) => c.underlying === o.underlying);
  const front = own.filter((c) => c.expiry >= o.date).sort((a, b) => (a.expiry < b.expiry ? -1 : a.expiry > b.expiry ? 1 : 0))[0];
  if (!front) return { error: `no unexpired MCX ${o.underlying} contract on ${o.date} in the backtest's list` };
  let tradedRaw: McxFutureContract;
  try {
    tradedRaw = resolveMcxFuture(o.underlying, o.date, {
      master: mcxMasterOf(own),
      isTradingDay: o.isTradingDay,
      rollDays: o.rollDays ?? 1,
      blockDaysBeforeTender: o.blockDaysBeforeTender ?? MCX_DEFAULT_BLOCK_DAYS_BEFORE_TENDER,
    });
  } catch (e) {
    return { error: e instanceof Error ? e.message : String(e) };
  }
  const traded = own.find((c) => c.tradingsymbol === tradedRaw.tradingsymbol)!;
  return { traded, front, rolled: traded.tradingsymbol !== front.tradingsymbol };
}
