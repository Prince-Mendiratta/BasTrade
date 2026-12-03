// MCX M9a — shared fixtures for the MCX backtest tests.
//
// Contract facts: 09-mcx.md §4.1 and 02-angel-tradingview-mcx.md §1.3–§1.4 (live master rows of
// 3 Dec 2026). CRUDEOIL: lotsize 100 (barrels), ₹1 tick, ₹100 per 1.0 move per lot. GOLDM: lotsize
// 100 (GRAMS), quoted per 10 g, ₹1 tick, ₹10 per 1.0 move per lot — the case where lotsize is not
// the multiplier.
//
// STUB pending M3a's merge: `stubMcxSpec` stands in for `mcxSpec(underlying)` from
// src/market/mcx/specs.ts. Test-only; the product code takes the spec through McxSpecLike, whose
// fields are a subset of M3a's McxSpec.

import type { Candle } from "../../src/broker/candles.ts";
import type { BacktestSignal } from "../../src/backtest/replay.ts";
import type { McxBacktestContract } from "../../src/backtest/mcxContracts.ts";
import type { McxSpecLike } from "../../src/backtest/mcxSpec.ts";
import type { McxContractDayFetch, McxDayTimes, McxReplayInput, McxSource } from "../../src/backtest/mcxReplay.ts";
import type { SymbolConfig } from "../../src/engine/types.ts";
import { futSettings, SECRET } from "./futures.ts";

export { futSettings, SECRET };

/**
 * STUB of M3a's mcxSpec() with M3a's field semantics (src/market/mcx/specs.ts on feat/v2-mcx-m3a):
 * `pointValue` = ₹ per 1.0 move per LOT (TradingView's pointvalue); `pointValuePerQtyUnit` = ₹ per 1.0
 * move per unit of Angel's order quantity (= pointValue ÷ lotsize); qtyUnit "units".
 */
const STUB_SPECS: Record<string, McxSpecLike> = {
  CRUDEOIL: { underlying: "CRUDEOIL", pointValue: 100, pointValuePerQtyUnit: 1, qtyUnit: "units", lotsizeExpected: 100, tick: 1, settlement: "cash" },
  CRUDEOILM: { underlying: "CRUDEOILM", pointValue: 10, pointValuePerQtyUnit: 1, qtyUnit: "units", lotsizeExpected: 10, tick: 1, settlement: "cash" },
  GOLDM: { underlying: "GOLDM", pointValue: 10, pointValuePerQtyUnit: 0.1, qtyUnit: "units", lotsizeExpected: 100, tick: 1, settlement: "delivery" },
  NATURALGAS: { underlying: "NATURALGAS", pointValue: 1250, pointValuePerQtyUnit: 1, qtyUnit: "units", lotsizeExpected: 1250, tick: 0.1, settlement: "cash" },
};
export function stubMcxSpec(underlying: string): McxSpecLike | undefined {
  return STUB_SPECS[underlying];
}

export const CRUDE_DEC: McxBacktestContract = {
  exchange: "MCX",
  token: "576264",
  tradingsymbol: "CRUDEOIL17DEC26FUT",
  underlying: "CRUDEOIL",
  expiry: "2026-12-17",
  lotSize: 100,
  tickSize: 1,
  synthetic: false,
};
export const CRUDE_JAN: McxBacktestContract = {
  exchange: "MCX",
  token: "580377",
  tradingsymbol: "CRUDEOIL19JAN27FUT",
  underlying: "CRUDEOIL",
  expiry: "2027-01-19",
  lotSize: 100,
  tickSize: 1,
  synthetic: false,
};
export const GOLDM_JAN: McxBacktestContract = {
  exchange: "MCX",
  token: "580001",
  tradingsymbol: "GOLDM05JAN27FUT",
  underlying: "GOLDM",
  expiry: "2027-01-05",
  lotSize: 100,
  tickSize: 1,
  synthetic: false,
};

export const at = (date: string, hhmm: string) => `${date}T${hhmm}:00+05:30`;

export function bar(date: string, hhmm: string, o: number, h: number, l: number, c: number): Candle {
  return { timestamp: at(date, hhmm), open: o, high: h, low: l, close: c, volume: 100 };
}

/** A quiet MCX session: 09:00 → 23:54 every 15 minutes (plus 23:54) at `px` (±2), touching no level. */
export function mcxFlatDay(date: string, px: number, close = "23:55"): Candle[] {
  const [ch, cm] = close.split(":").map(Number);
  const end = ch! * 60 + cm! - 1;
  const out: Candle[] = [];
  const push = (m: number) => {
    const hh = String(Math.floor(m / 60)).padStart(2, "0");
    const mm = String(m % 60).padStart(2, "0");
    out.push(bar(date, `${hh}:${mm}`, px, px + 2, px - 2, px));
  };
  for (let m = 9 * 60; m <= end; m += 15) push(m);
  if ((end - 9 * 60) % 15 !== 0) push(end);
  return out;
}

/** Replace/insert candles by timestamp (keeps ascending order). */
export function withBars(day: Candle[], ...bars: Candle[]): Candle[] {
  const m = new Map(day.map((c) => [c.timestamp, c]));
  for (const b of bars) m.set(b.timestamp, b);
  return [...m.values()].sort((a, b) => new Date(a.timestamp).getTime() - new Date(b.timestamp).getTime());
}

export const sig = (symbol: string, barTime: string, price: number, action: "BUY" | "SELL" = "BUY"): BacktestSignal => ({
  secret: SECRET,
  symbol,
  price,
  barTime,
  action,
});

export const mcxCfg = (symbol: string, underlying: string, over: Partial<SymbolConfig> = {}): SymbolConfig => ({
  symbol,
  enabled: true,
  product: "MIS",
  qty: 0,
  slPct: 1,
  targetPct: 2,
  bandLowerPct: 1,
  bandUpperPct: 1,
  paperMode: false,
  allowLong: true,
  allowShort: true,
  kind: "FUT",
  underlying,
  lots: 1,
  exitMode: "pct",
  bandRef: "chart_contract",
  ...over,
});

/**
 * Winter MCX day (09-mcx.md §2, §5.5): 09:00–23:55, Angel's intraday cut-off 23:40; with the
 * M2 default offsets (entry 15 min after the open, last entry 70 and square-off 40 min before the
 * cut-off): entries 09:15–22:30, square-off 23:00.
 */
export const WINTER_TIMES: McxDayTimes = {
  open: "09:00",
  close: "23:55",
  brokerCutoff: "23:40",
  entryStart: "09:15",
  lastEntry: "22:30",
  squareOffAt: "23:00",
};
/** Summer day: close 23:30, cut-off 23:15 → last entry 22:05, square-off 22:35. */
export const SUMMER_TIMES: McxDayTimes = {
  open: "09:00",
  close: "23:30",
  brokerCutoff: "23:15",
  entryStart: "09:15",
  lastEntry: "22:05",
  squareOffAt: "22:35",
};

/** A candle store keyed "<tradingsymbol>|<date>", recording every fetch. */
export function mcxStore(data: Record<string, Candle[]>, source: McxSource = "live_contract") {
  const fetches: string[] = [];
  const get = (c: McxBacktestContract, date: string): McxContractDayFetch => {
    const key = `${c.tradingsymbol}|${date}`;
    fetches.push(key);
    const candles = data[key];
    return candles ? { ok: true, candles, source } : { ok: false, error: `no candles for ${key}` };
  };
  return { get, fetches };
}

export function mcxInput(over: Partial<McxReplayInput>): McxReplayInput {
  return {
    from: "2026-12-01",
    to: "2026-12-01",
    signals: [],
    symbols: { "CRUDEOIL1!": { config: mcxCfg("CRUDEOIL1!", "CRUDEOIL"), spec: stubMcxSpec("CRUDEOIL")! } },
    settings: futSettings,
    dayTimes: () => WINTER_TIMES,
    contracts: [CRUDE_DEC, CRUDE_JAN, GOLDM_JAN],
    rollDays: 1,
    holidays: ["2026-12-25"],
    marginPct: 11,
    getContractCandles: () => ({ ok: false, error: "none" }),
    ...over,
  };
}
