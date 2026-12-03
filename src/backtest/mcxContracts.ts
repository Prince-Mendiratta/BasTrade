// MCX M9a — which MCX futures contract a backtest signal trades (pure; no I/O).
//
// STAND-IN until M3a merges `src/market/mcx/master.ts` / `resolve.ts` (MCX rows from the scrip
// master, keyed by exchange:underlying, with the per-commodity roll rule incl. bullion's
// tender_start). This module only does what the backtest needs today:
//   • mcxContractsFromRows — the underlying's MCX FUTCOM rows from the master (02 §1.1–§1.3:
//     exch_seg "MCX", instrumenttype "FUTCOM", name = underlying, expiry "DDMMMYYYY", lotsize in
//     the exchange's trading unit (barrels, GRAMS, kg, …), tick_size in PAISE).
//   • parseMcxContractsJson — contracts the live master no longer lists (expired), for runs on
//     RECORDED candles (Angel serves no history for expired contracts: 02 §6).
//   • pickMcxContract — the nearest unexpired contract (what TradingView's CRUDEOIL1! shows), rolled
//     to the next one `rollDays` MCX trading days before EXPIRY (the expiry day counting as 1).
//     That is the energy rule (cash-settled). Bullion is compulsorily delivery-settled with a
//     tender period in the last 3 trading days, from whose first day Angel blocks fresh positions
//     (09-mcx.md §1 item 7): until M3a's tender_start rule lands, the caller must pick rollDays ≥ 4
//     for bullion (the CLI warns).
//
// The contract's `lotSize` is the master's lotsize = BROKER QUANTITY per lot. It is NOT the ₹
// multiplier (GOLDM lotsize 100 g, ₹10 per 1.0 move): see mcxSpec.ts.

import type { ScripMasterRow } from "../broker/instruments.ts";
import { parseMasterExpiry } from "../broker/futuresContracts.ts";
import { tradingDaysToExpiry } from "./futuresCalendar.ts";

export interface McxBacktestContract {
  exchange: "MCX";
  token: string;
  tradingsymbol: string;
  /** The MCX `name` in Angel's master, e.g. CRUDEOIL, GOLDM. */
  underlying: string;
  /** "YYYY-MM-DD" (IST). */
  expiry: string;
  /** Angel master `lotsize`: broker quantity per lot, in the exchange's trading unit. */
  lotSize: number;
  /** ₹ (the master stores paise). */
  tickSize: number;
  /** True for a contract the live master does not list (expired): Angel has no history for it. */
  synthetic: boolean;
}

interface McxMasterRow extends ScripMasterRow {
  expiry?: string;
  lotsize?: string;
  instrumenttype?: string;
}

/** The underlying's MCX FUTCOM contracts from scrip-master rows, sorted by expiry (every expiry kept). */
export function mcxContractsFromRows(rows: readonly ScripMasterRow[], underlying: string): McxBacktestContract[] {
  const out: McxBacktestContract[] = [];
  for (const r of rows as readonly McxMasterRow[]) {
    if (r.exch_seg !== "MCX" || r.instrumenttype !== "FUTCOM" || r.name !== underlying) continue;
    const expiry = parseMasterExpiry(r.expiry);
    const lotSize = Number(r.lotsize);
    const tickSize = Number(r.tick_size) / 100;
    if (!expiry || !Number.isInteger(lotSize) || lotSize <= 0 || !Number.isFinite(tickSize) || tickSize <= 0) continue;
    out.push({ exchange: "MCX", token: r.token, tradingsymbol: r.symbol, underlying: r.name, expiry, lotSize, tickSize, synthetic: false });
  }
  return out.sort((a, b) => (a.expiry < b.expiry ? -1 : a.expiry > b.expiry ? 1 : 0));
}

/**
 * Contracts from a JSON file: `[{tradingsymbol, underlying, expiry, lotSize, tickSize, token?}]`.
 * They are marked synthetic (not in the live master), so only recorded candles can serve them.
 * Every field is checked; a bad row throws (never guessed).
 */
export function parseMcxContractsJson(json: unknown): McxBacktestContract[] {
  if (!Array.isArray(json)) throw new Error("MCX contracts file: expected a JSON array of contracts");
  return json.map((raw, i) => {
    const r = raw as Record<string, unknown>;
    const tradingsymbol = r.tradingsymbol;
    const underlying = r.underlying;
    const expiry = r.expiry;
    const lotSize = r.lotSize;
    const tickSize = r.tickSize;
    if (typeof tradingsymbol !== "string" || tradingsymbol === "") throw new Error(`MCX contracts file row ${i}: tradingsymbol`);
    if (typeof underlying !== "string" || underlying === "") throw new Error(`MCX contracts file row ${i}: underlying`);
    if (typeof expiry !== "string" || !/^\d{4}-\d{2}-\d{2}$/.test(expiry)) throw new Error(`MCX contracts file row ${i}: expiry YYYY-MM-DD`);
    if (typeof lotSize !== "number" || !Number.isInteger(lotSize) || lotSize <= 0) throw new Error(`MCX contracts file row ${i}: lotSize`);
    if (typeof tickSize !== "number" || !(tickSize > 0)) throw new Error(`MCX contracts file row ${i}: tickSize (₹)`);
    const token = typeof r.token === "string" && r.token !== "" ? r.token : `synthetic:${tradingsymbol}`;
    return { exchange: "MCX" as const, token, tradingsymbol, underlying, expiry, lotSize, tickSize, synthetic: true };
  });
}

export interface ResolvedMcxContract {
  /** The contract new entries trade on the date. */
  traded: McxBacktestContract;
  /** The nearest unexpired contract (what CRUDEOIL1! shows). */
  front: McxBacktestContract;
  /** True when `traded` is already the next contract (inside the roll window). */
  rolled: boolean;
}

export interface PickMcxContractOptions {
  /** The signal's IST date. */
  date: string;
  /** Roll when the front contract has this many MCX trading days left (expiry day = 1). 0 = never early. */
  rollDays: number;
  /** MCX fully-closed weekdays (evening-only days are trading days). */
  holidays?: readonly string[];
}

/** The traded and front contracts for the date, or null when either is missing (never guessed). */
export function pickMcxContract(contracts: readonly McxBacktestContract[], o: PickMcxContractOptions): ResolvedMcxContract | null {
  const live = contracts
    .filter((c) => c.expiry >= o.date)
    .slice()
    .sort((a, b) => (a.expiry < b.expiry ? -1 : a.expiry > b.expiry ? 1 : 0));
  const front = live[0];
  if (!front) return null;
  const rolled = o.rollDays > 0 && tradingDaysToExpiry(o.date, front.expiry, o.holidays ?? []) <= o.rollDays;
  const traded = rolled ? live[1] : front;
  if (!traded) return null;
  return { traded, front, rolled };
}
