// Wave 2 F5 — which futures contract a backtest signal trades on each date (pure; no I/O).
//
// Rule (07 §3.6, 06 §10.4): trade the NEAR month until `rollDays` trading days before its expiry
// (the expiry day counting as 1), then the NEXT month. `rollDays` 0 never rolls early (an MIS
// entry on expiry day still resolves to the expiring contract; the engine's expiry cut-off and its
// no-NRML-on-expiry-day rule then apply). The FRONT month is the nearest unexpired contract, which
// is what TradingView's NIFTY1! shows (it switches at expiry; 06 §5.1 flags that this is
// UNVERIFIED for NIFTY1!, so the front month is used only to decide which price the chart showed).
//
// Contracts come from the live scrip master (06 §8). Expired months are no longer listed, so for
// a historical window the caller adds rule-derived SYNTHETIC contracts (last-Tuesday expiry, the
// caller's lot size and tick). A synthetic contract has a "synthetic:" token: Angel has no history
// for expired contracts (06 §6), so its candles can only come from recordings or spot + basis.

import { pickIndexFutures } from "../broker/futuresContracts.ts";
import type { ScripMasterRow } from "../broker/instruments.ts";
import { NSE_TRADING_HOLIDAYS, monthlyExpiry, tradingDaysToExpiry, type Holidays } from "./futuresCalendar.ts";

export interface BacktestContract {
  exchange: "NFO";
  token: string;
  tradingsymbol: string;
  underlying: string;
  /** "YYYY-MM-DD" (IST). */
  expiry: string;
  lotSize: number;
  /** ₹. */
  tickSize: number;
  /** True for a rule-derived contract the live master does not list (expired). */
  synthetic: boolean;
}

/** The underlying's FUTIDX contracts from scrip-master rows, sorted by expiry (every expiry kept). */
export function contractsFromMaster(rows: readonly ScripMasterRow[], underlying: string): BacktestContract[] {
  return pickIndexFutures(rows, { underlying, today: "0000-01-01", count: Number.MAX_SAFE_INTEGER }).map((c) => ({
    exchange: "NFO",
    token: c.token,
    tradingsymbol: c.tradingsymbol,
    underlying: c.underlying,
    expiry: c.expiry,
    lotSize: c.lotSize,
    tickSize: c.tickSize,
    synthetic: false,
  }));
}

const MON = ["JAN", "FEB", "MAR", "APR", "MAY", "JUN", "JUL", "AUG", "SEP", "OCT", "NOV", "DEC"];

/** "NIFTY" + "2026-11-24" → "NIFTY24NOV26FUT" (the scrip master's naming). */
export function futTradingsymbol(underlying: string, expiry: string): string {
  const [y, m, d] = expiry.split("-");
  return `${underlying}${d}${MON[Number(m) - 1]}${y!.slice(2)}FUT`;
}

export interface SyntheticContractsOptions {
  underlying: string;
  /** The backtest window; every monthly contract a date in it could trade is generated. */
  from: string;
  to: string;
  lotSize: number;
  tickSize: number;
  holidays?: Holidays;
  /** Contracts already known (e.g. the live master); their MONTHS are not duplicated. */
  existing?: readonly BacktestContract[];
}

/**
 * Rule-derived monthly contracts covering [from, to] plus two months beyond (so a roll near `to`
 * finds its next month), minus any MONTH `existing` already lists (matched by year-month, so a
 * holiday missing from the caller's list cannot create a second contract for a listed month).
 */
export function syntheticContracts(o: SyntheticContractsOptions): BacktestContract[] {
  const known = new Set((o.existing ?? []).map((c) => c.expiry.slice(0, 7)));
  const out: BacktestContract[] = [];
  let y = Number(o.from.slice(0, 4));
  let m = Number(o.from.slice(5, 7));
  const endKey = Number(o.to.slice(0, 4)) * 12 + Number(o.to.slice(5, 7)) + 2;
  while (y * 12 + m <= endKey) {
    const expiry = monthlyExpiry(y, m, o.holidays ?? NSE_TRADING_HOLIDAYS);
    if (expiry >= o.from && !known.has(expiry.slice(0, 7))) {
      const tradingsymbol = futTradingsymbol(o.underlying, expiry);
      out.push({
        exchange: "NFO",
        token: `synthetic:${tradingsymbol}`,
        tradingsymbol,
        underlying: o.underlying,
        expiry,
        lotSize: o.lotSize,
        tickSize: o.tickSize,
        synthetic: true,
      });
    }
    m += 1;
    if (m > 12) {
      m = 1;
      y += 1;
    }
  }
  return out;
}

export interface ResolveContractOptions {
  /** The signal's IST date. */
  date: string;
  /** Roll when the near month has this many trading days left (expiry day = 1). 0 = never early. */
  rollDays: number;
  holidays?: Holidays;
}

export interface ResolvedContract {
  /** The contract new entries trade on `date`. */
  traded: BacktestContract;
  /** The nearest unexpired contract (what NIFTY1! shows). */
  front: BacktestContract;
  /** True when `traded` is already the next month (inside the roll window). */
  rolled: boolean;
}

/** The traded and front contracts for `date`, or null when either is missing (never guessed). */
export function resolveContract(
  contracts: readonly BacktestContract[],
  o: ResolveContractOptions,
): ResolvedContract | null {
  const live = contracts
    .filter((c) => c.expiry >= o.date)
    .slice()
    .sort((a, b) => (a.expiry < b.expiry ? -1 : a.expiry > b.expiry ? 1 : 0));
  const front = live[0];
  if (!front) return null;
  const rolled = o.rollDays > 0 && tradingDaysToExpiry(o.date, front.expiry, o.holidays ?? NSE_TRADING_HOLIDAYS) <= o.rollDays;
  const traded = rolled ? live[1] : front;
  if (!traded) return null;
  return { traded, front, rolled };
}
