// F5 — shared fixtures for the futures backtest tests. NIFTY lot 65, tick ₹0.10 (06 §8).
// The settings are the F2 engine fixture's fully configured futures settings.

import type { Candle } from "../../src/broker/candles.ts";
import type { BacktestContract } from "../../src/backtest/contractResolver.ts";
import type { BacktestSignal } from "../../src/backtest/replay.ts";
import type { ContractDayFetch, FutDataSource, FuturesReplayInput } from "../../src/backtest/futuresReplay.ts";
import type { DayCandleFetch } from "../../src/backtest/multiday.ts";
import type { SymbolConfig } from "../../src/engine/types.ts";
import { futSettings, SECRET } from "./futures.ts";

export { futSettings, SECRET };

export const HOLIDAYS = ["2026-12-25"];

export const DEC: BacktestContract = {
  exchange: "NFO",
  token: "58875",
  tradingsymbol: "NIFTY29DEC26FUT",
  underlying: "NIFTY",
  expiry: "2026-12-29",
  lotSize: 65,
  tickSize: 0.1,
  synthetic: false,
};
export const JAN: BacktestContract = {
  exchange: "NFO",
  token: "54749",
  tradingsymbol: "NIFTY25JAN27FUT",
  underlying: "NIFTY",
  expiry: "2027-01-25",
  lotSize: 65,
  tickSize: 0.1,
  synthetic: false,
};

export const at = (date: string, hhmm: string) => `${date}T${hhmm}:00+05:30`;

export function bar(date: string, hhmm: string, o: number, h: number, l: number, c: number): Candle {
  return { timestamp: at(date, hhmm), open: o, high: h, low: l, close: c, volume: 100 };
}

/** A quiet session: 09:15 → 15:29 every 15 minutes at `px` (±5), so no level is touched. */
export function flatDay(date: string, px: number): Candle[] {
  const out: Candle[] = [];
  for (let m = 9 * 60 + 15; m <= 15 * 60 + 29; m += 15) {
    const hh = String(Math.floor(m / 60)).padStart(2, "0");
    const mm = String(m % 60).padStart(2, "0");
    out.push(bar(date, `${hh}:${mm}`, px, px + 5, px - 5, px));
  }
  return out;
}

/** Replace/insert candles in a day by timestamp (keeps ascending order). */
export function withBars(day: Candle[], ...bars: Candle[]): Candle[] {
  const m = new Map(day.map((c) => [c.timestamp, c]));
  for (const b of bars) m.set(b.timestamp, b);
  return [...m.values()].sort((a, b) => new Date(a.timestamp).getTime() - new Date(b.timestamp).getTime());
}

export const sig = (barTime: string, price: number, action: "BUY" | "SELL" = "BUY"): BacktestSignal => ({
  secret: SECRET,
  symbol: "NIFTY1!",
  price,
  barTime,
  action,
});

export const futCfg = (over: Partial<SymbolConfig> = {}): SymbolConfig => ({
  symbol: "NIFTY1!",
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
  underlying: "NIFTY",
  lots: 1,
  exitMode: "pct",
  bandRef: "chart_contract",
  ...over,
});

/** A candle store keyed "<tradingsymbol>|<date>", recording every fetch. */
export function candleStore(data: Record<string, Candle[]>, source: FutDataSource = "live_contract") {
  const fetches: string[] = [];
  const get = (c: BacktestContract, date: string): ContractDayFetch => {
    const key = `${c.tradingsymbol}|${date}`;
    fetches.push(key);
    const candles = data[key];
    return candles ? { ok: true, candles, source } : { ok: false, error: `no candles for ${key}` };
  };
  return { get, fetches };
}

export function spotStore(data: Record<string, Candle[]>) {
  return (underlying: string, date: string): DayCandleFetch => {
    const c = data[`${underlying}|${date}`];
    return c ? { ok: true, candles: c } : { ok: false, error: "no spot" };
  };
}

export function baseInput(over: Partial<FuturesReplayInput>): FuturesReplayInput {
  return {
    from: "2026-12-01",
    to: "2026-12-01",
    holidays: HOLIDAYS,
    signals: [],
    symbols: { "NIFTY1!": { config: futCfg(), signalChart: "contract" } },
    settings: futSettings,
    contracts: [DEC, JAN],
    rollDays: 3,
    rollPolicy: "close-at-cutoff",
    marginPct: 11.4,
    getContractCandles: () => ({ ok: false, error: "none" }),
    ...over,
  };
}
