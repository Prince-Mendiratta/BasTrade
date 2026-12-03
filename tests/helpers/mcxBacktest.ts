// MCX M9a — shared fixtures for the MCX backtest tests.
//
// Contracts are built the real way: scrip-master rows (02 §1.3 shapes) through M3a's
// parseMcxMaster (src/market/mcx/master.ts), which validates them against M3a's spec table and
// stamps the multiplier fields. So a contract carries, under M3a's names:
//   pointValue           ₹ per 1.0 move per LOT          (CRUDEOIL 100, GOLDM 10, GOLD 100, ZINC 5000)
//   pointValuePerQtyUnit ₹ per 1.0 move per order unit  (CRUDEOIL 1,   GOLDM 0.1, GOLD 100, ZINC 1000)
//   lotSize              Angel's lotsize = order units per lot (CRUDEOIL 100, GOLDM 100 g, GOLD 1, ZINC 5)

import type { Candle } from "../../src/broker/candles.ts";
import type { BacktestSignal } from "../../src/backtest/replay.ts";
import type { McxBacktestContract } from "../../src/backtest/mcxContracts.ts";
import type { McxContractDayFetch, McxDayTimes, McxReplayInput, McxSource } from "../../src/backtest/mcxReplay.ts";
import type { SymbolConfig } from "../../src/engine/types.ts";
import { mcxSpec, parseMcxMaster, type McxMasterRow } from "../../src/market/mcx/index.ts";
import { futSettings, SECRET } from "./futures.ts";

export { futSettings, SECRET };

const MON = ["JAN", "FEB", "MAR", "APR", "MAY", "JUN", "JUL", "AUG", "SEP", "OCT", "NOV", "DEC"];

/** A valid MCX FUTCOM master row for `underlying` expiring `expiry` (YYYY-MM-DD), per M3a's spec. */
export function mcxMasterRow(underlying: string, expiry: string, token: string): McxMasterRow {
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

/** The live contract M3a's parseMcxMaster builds from that row. */
export function liveContract(underlying: string, expiry: string, token: string): McxBacktestContract {
  const c = parseMcxMaster([mcxMasterRow(underlying, expiry, token)]).contracts(underlying)[0]!;
  return { ...c, synthetic: false };
}

export const CRUDE_DEC = liveContract("CRUDEOIL", "2026-12-18", "576264");
export const CRUDE_JAN = liveContract("CRUDEOIL", "2027-01-19", "580377");
export const GOLDM_JAN = liveContract("GOLDM", "2027-01-05", "578779");
export const GOLD_FEB = liveContract("GOLD", "2027-02-05", "559933");
export const ZINC_DEC = liveContract("ZINC", "2026-12-31", "587001");

export const at = (date: string, hhmm: string) => `${date}T${hhmm}:00+05:30`;

export function bar(date: string, hhmm: string, o: number, h: number, l: number, c: number): Candle {
  return { timestamp: at(date, hhmm), open: o, high: h, low: l, close: c, volume: 100 };
}

/** A quiet MCX session: 09:00 → the close every 15 minutes (plus the last minute) at `px` ± `spread`. */
export function mcxFlatDay(date: string, px: number, close = "23:55", spread = 2): Candle[] {
  const [ch, cm] = close.split(":").map(Number);
  const end = ch! * 60 + cm! - 1;
  const out: Candle[] = [];
  const push = (m: number) => {
    const hh = String(Math.floor(m / 60)).padStart(2, "0");
    const mm = String(m % 60).padStart(2, "0");
    out.push(bar(date, `${hh}:${mm}`, px, px + spread, px - spread, px));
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

/** Weekdays except 25 Dec 2026 trade (for M3a's resolver, which needs a trading-day rule). */
export function weekdayTimes(date: string): McxDayTimes | null {
  const dow = new Date(`${date}T00:00:00Z`).getUTCDay();
  return dow === 0 || dow === 6 || date === "2026-12-25" ? null : WINTER_TIMES;
}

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
    symbols: { "CRUDEOIL1!": { config: mcxCfg("CRUDEOIL1!", "CRUDEOIL") } },
    settings: futSettings,
    dayTimes: weekdayTimes,
    contracts: [CRUDE_DEC, CRUDE_JAN, GOLDM_JAN, GOLD_FEB, ZINC_DEC],
    rollDays: 1,
    marginPct: 11,
    getContractCandles: () => ({ ok: false, error: "none" }),
    ...over,
  };
}
