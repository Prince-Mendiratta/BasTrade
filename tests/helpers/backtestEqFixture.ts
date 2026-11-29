// F5 — a fixed EQUITY backtest run, used to pin the equity backtest's output byte for byte.
//
// The futures backtest (F5) adds modules next to the equity ones. This fixture runs the equity
// pipeline exactly as scripts/backtest-run.ts does (ingest → replayMultiDay → buildReport →
// console + markdown renderers, plus the per-trade cost overlay) over synthetic candles, so a
// test can compare every rendered byte against files captured BEFORE F5 touched anything.
//
// Hermetic: no files read at runtime except by the test, no network.

import { parseTradeList } from "../../src/backtest/ingest.ts";
import { replayMultiDay, type DayCandleFetch } from "../../src/backtest/multiday.ts";
import { buildReport, renderReportConsole, renderReportMarkdown } from "../../src/backtest/report.ts";
import { tradeCost } from "../../src/backtest/costs.ts";
import type { Candle } from "../../src/broker/candles.ts";
import type { Settings, SymbolConfig } from "../../src/engine/types.ts";

const SECRET = "eq-golden-secret";

/** A TradingView "List of Trades" export (real header shape, exit leg listed first). */
export const EQ_GOLDEN_CSV = [
  "﻿Trade number,Type,Date and time,Signal,Price INR,Size (qty),Net PnL INR,Net PnL %",
  "1,Exit long,2026-06-10 11:30,Close,1010.00,10,100.00,1.00",
  "1,Entry long,2026-06-10 10:00,Long,1000.00,10,,",
  "2,Exit short,2026-06-10 13:00,Close,495.00,20,100.00,1.01",
  "2,Entry short,2026-06-10 12:00,Short,500.00,20,,",
  "3,Exit long,2026-06-11 14:00,Close,990.00,10,-100.00,-1.00",
  "3,Entry long,2026-06-11 10:30,Long,1000.00,10,,",
  "4,Exit long,2026-06-11 15:00,Close,1005.00,10,50.00,0.50",
  "4,Entry long,2026-06-11 11:00,Long,1000.00,10,,",
  "5,Exit short,2026-06-12 14:00,Close,1010.00,10,-100.00,-1.00",
  "5,Entry short,2026-06-12 10:00,Short,1000.00,10,,",
].join("\n");

/** "HH:MM" on `date` → an IST ISO timestamp (the broker's candle shape). */
const at = (date: string, hhmm: string) => `${date}T${hhmm}:00+05:30`;

function bar(date: string, hhmm: string, o: number, h: number, l: number, c: number): Candle {
  return { timestamp: at(date, hhmm), open: o, high: h, low: l, close: c, volume: 1000 };
}

/** Synthetic candles per day. Each day exercises a different exit path. */
export const EQ_GOLDEN_CANDLES: Record<string, Candle[]> = {
  // Day 1: the long hits its 2% target; the short (from 500) hits its 2% target at 490.
  "2026-06-10": [
    bar("2026-06-10", "09:15", 1000, 1001, 999, 1000),
    bar("2026-06-10", "10:00", 1000, 1002, 998, 1001),
    bar("2026-06-10", "11:00", 1001, 1021, 1000, 1019),
    bar("2026-06-10", "12:00", 500, 501, 499, 500),
    bar("2026-06-10", "12:30", 500, 500.5, 489, 490),
    bar("2026-06-10", "15:15", 495, 496, 494, 495),
  ],
  // Day 2: the first long stops out; the second is locked out (stopped_out_today).
  "2026-06-11": [
    bar("2026-06-11", "09:15", 1000, 1001, 999, 1000),
    bar("2026-06-11", "10:30", 1000, 1001, 999, 1000),
    bar("2026-06-11", "10:45", 1000, 1000, 989, 990),
    bar("2026-06-11", "11:00", 1000, 1001, 999, 1000),
    bar("2026-06-11", "15:15", 1003, 1004, 1002, 1003),
  ],
  // Day 3: the short never touches a level → EOD square-off at the 15:15 close.
  "2026-06-12": [
    bar("2026-06-12", "09:15", 1000, 1001, 999, 1000),
    bar("2026-06-12", "10:00", 1000, 1003, 998, 1001),
    bar("2026-06-12", "15:15", 1004, 1005, 1003, 1004.5),
  ],
};

export interface EqGoldenOutput {
  console: string;
  markdown: string;
  json: string;
  perDay: string;
}

/** Run the fixed equity pipeline and return every rendered artifact. */
export async function runEqGolden(): Promise<EqGoldenOutput> {
  const symbol = "GOLDEQ";
  const parsed = parseTradeList(EQ_GOLDEN_CSV, { secret: SECRET, symbol, sides: "both" });
  const configsBySymbol: Record<string, SymbolConfig> = {
    [symbol]: {
      symbol,
      enabled: true,
      product: "MIS",
      qty: 10,
      slPct: 1,
      targetPct: 2,
      bandLowerPct: 0.5,
      bandUpperPct: 0.5,
      paperMode: false,
      allowLong: true,
      allowShort: true,
    },
  };
  const settings: Settings = {
    killSwitch: true,
    maxOpenPositions: 5,
    maxDailyLoss: 10_000,
    totalCapital: 1_000_000,
    tradingStart: "09:15",
    tradingEnd: "15:15",
    // R3b — the replay now squares off at squareOffTime; this pinned run keeps the pre-R3b 15:15
    // explicitly, so its bytes do not change (the CLI default is the live 15:00).
    squareOffTime: "15:15",
    webhookSecret: SECRET,
    globalPaperMode: false,
    paperTotalCapital: 0,
  };
  const getDayCandles = (_s: string, date: string): DayCandleFetch => {
    const c = EQ_GOLDEN_CANDLES[date];
    return c ? { ok: true, candles: c } : { ok: false, error: "no candles" };
  };
  const multi = await replayMultiDay({
    from: "2026-06-10",
    to: "2026-06-12",
    signals: parsed.signals,
    configsBySymbol,
    settings,
    capitalConfirmed: true,
    getDayCandles,
  });
  const report = buildReport({
    replay: multi.merged,
    strategyTrades: parsed.strategyTrades,
    shortsDropped: parsed.droppedShorts.length,
    date: "2026-06-10..2026-06-12",
    symbols: [symbol],
    maxDailyLoss: settings.maxDailyLoss,
    sides: "both",
  });
  // The runner's per-day gross/net lines (scripts/backtest-run.ts dayPnls), reproduced.
  const perDay = multi.days
    .map((d) => {
      let trades = 0;
      let gross = 0;
      let net = 0;
      for (const o of d.result?.outcomes ?? []) {
        if (o.kind !== "trade") continue;
        trades += 1;
        gross += o.pnl;
        net += o.pnl - tradeCost(o.side ?? "LONG", o.entryPrice, o.exitPrice, o.qty).total;
      }
      return `${d.date}: signals=${d.signalCount} trades=${trades} gross=${gross.toFixed(6)} net=${net.toFixed(6)}`;
    })
    .join("\n");
  return {
    console: renderReportConsole(report),
    markdown: renderReportMarkdown(report),
    json: JSON.stringify(report, null, 2),
    perDay,
  };
}
