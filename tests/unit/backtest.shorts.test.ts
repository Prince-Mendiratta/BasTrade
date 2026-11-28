// Batch B (v2) — the backtest runs SHORT entries through the same decide().
// Written BEFORE implementation (TDD: red → green).
//
//   ingest  — the TradingView "List of Trades" export's "Entry short" legs become SELL signals
//             (sides: "both" is the default; "long" / "short" filter and count what they drop).
//   replay  — a SELL goes through decide() (side gates, MIS rule, position_exists, lockout) and
//             its exit is mirrored: stop = fill×(1+sl%) hit when a candle's HIGH reaches it,
//             target = fill×(1−tgt%) hit when a candle's LOW reaches it, a candle touching both
//             resolves as the STOP (conservative), EOD buys back at the last in-session close.
//   costs   — a short round-trip's SELL leg is the ENTRY (STT) and its BUY leg is the EXIT
//             (stamp duty).
//   report  — trade rows carry side; long vs short vs total (trades, win rate, gross, costs,
//             net) for BasTrade, and the strategy baseline split by direction.

import { describe, it, expect } from "bun:test";
import { parseTradeList } from "../../src/backtest/ingest.ts";
import { replay, type BacktestSignal, type ReplayInput, type TradeOutcome } from "../../src/backtest/replay.ts";
import { roundTripCost, tradeCost } from "../../src/backtest/costs.ts";
import { buildReport, renderReportConsole, renderReportMarkdown } from "../../src/backtest/report.ts";
import type { Candle } from "../../src/broker/candles.ts";
import type { Settings, SymbolConfig } from "../../src/engine/types.ts";

const SECRET = "shared-secret";
const DATE = "2026-05-22";

// ── ingest ────────────────────────────────────────────────────────────────────

const CSV = [
  `Trade #,Type,Date/Time,Signal,Price INR,Quantity,Net P&L INR`,
  `3,Exit Short,2026-05-22 14:00:00,Exit,495,10,50`,
  `3,Entry Short,2026-05-22 13:30:00,SELL,500,10,`,
  `2,Exit Long,2026-05-22 12:15:00,TP,612,5,60`,
  `2,Entry Long,2026-05-22 11:00:00,BUY,600,5,`,
  `1,Exit Long,2026-05-22 10:30:00,SL,99,10,-10`,
  `1,Entry Long,2026-05-22 10:00:00,BUY,100,10,`,
].join("\n");

describe("parseTradeList — shorts are no longer dropped", () => {
  it("default (sides: both) emits LONG entries as BUY and SHORT entries as SELL, chronologically", () => {
    const r = parseTradeList(CSV, { secret: SECRET, symbol: "AAA" });
    expect(r.signals.map((s) => [s.action, s.price])).toEqual([
      ["BUY", 100],
      ["BUY", 600],
      ["SELL", 500],
    ]);
    expect(r.signals[2]!.barTime).toBe("2026-05-22T13:30:00+05:30");
    expect(r.longCount).toBe(2);
    expect(r.shortCount).toBe(1);
    expect(r.shortsDropped).toBe(0);
    expect(r.longsDropped).toBe(0);
    const short = r.strategyTrades.find((t) => t.direction === "short")!;
    expect(short).toMatchObject({ entryPrice: 500, exitPrice: 495, qty: 10, pnl: 50 });
    expect(r.strategyTrades).toHaveLength(3);
  });

  it("sides: 'long' keeps the v1 long-only filter (shorts dropped + counted)", () => {
    const r = parseTradeList(CSV, { secret: SECRET, symbol: "AAA", sides: "long" });
    expect(r.signals.every((s) => s.action === "BUY")).toBe(true);
    expect(r.signals).toHaveLength(2);
    expect(r.shortsDropped).toBe(1);
    expect(r.droppedShorts[0]!.entryTime).toBe("2026-05-22T13:30:00+05:30");
    expect(r.strategyTrades.every((t) => t.direction === "long")).toBe(true);
  });

  it("sides: 'short' keeps only the SELL entries (longs dropped + counted)", () => {
    const r = parseTradeList(CSV, { secret: SECRET, symbol: "AAA", sides: "short" });
    expect(r.signals.map((s) => s.action)).toEqual(["SELL"]);
    expect(r.longsDropped).toBe(2);
    expect(r.strategyTrades.map((t) => t.direction)).toEqual(["short"]);
  });
});

// ── replay ────────────────────────────────────────────────────────────────────

function candle(hhmm: string, o: number, h: number, l: number, c: number): Candle {
  return { timestamp: `${DATE}T${hhmm}:00+05:30`, open: o, high: h, low: l, close: c, volume: 1000 };
}
const at = (hhmm: string): string => `${DATE}T${hhmm}:00+05:30`;
function sig(action: "BUY" | "SELL", hhmm: string, price = 100, symbol = "AAA"): BacktestSignal {
  return { secret: SECRET, symbol, price, barTime: at(hhmm), action };
}
const cfg = (over: Partial<SymbolConfig> = {}): SymbolConfig => ({
  symbol: "AAA",
  enabled: true,
  product: "MIS",
  qty: 10,
  slPct: 1,
  targetPct: 2,
  bandLowerPct: 5,
  bandUpperPct: 5,
  allowLong: true,
  allowShort: true,
  ...over,
});
const settings: Settings = {
  killSwitch: true,
  maxOpenPositions: 5,
  maxDailyLoss: 0,
  totalCapital: 1_000_000,
  tradingStart: "09:15",
  tradingEnd: "15:15",
  webhookSecret: SECRET,
  globalPaperMode: false,
  paperTotalCapital: 0,
};
function input(over: Partial<ReplayInput>): ReplayInput {
  return {
    date: DATE,
    signals: [],
    candlesBySymbol: {},
    configsBySymbol: { AAA: cfg() },
    settings,
    capitalConfirmed: true,
    ...over,
  };
}
const trades = (r: ReturnType<typeof replay>): TradeOutcome[] =>
  r.outcomes.filter((o): o is TradeOutcome => o.kind === "trade");

describe("replay — SHORT entries", () => {
  it("TARGET: fill 100 → target 98 hit by a candle LOW; P&L = (100 − 98) × 10 = +20", () => {
    const r = replay(
      input({
        signals: [sig("SELL", "10:00")],
        candlesBySymbol: {
          AAA: [candle("10:00", 100, 100.4, 99.6, 99.8), candle("10:01", 99.8, 99.9, 97.9, 98.2)],
        },
      }),
    );
    const t = trades(r)[0]!;
    expect(t.side).toBe("SHORT");
    expect(t.slPrice).toBeCloseTo(101, 9);
    expect(t.targetPrice).toBeCloseTo(98, 9);
    expect(t.exitReason).toBe("target");
    expect(t.exitTime).toBe(at("10:01"));
    expect(t.pnl).toBeCloseTo(20, 9);
    expect(r.finalDay.realizedPnl).toBeCloseTo(20, 9);
    expect(r.finalDay.deployedCapital).toBeCloseTo(0, 9);
  });

  it("STOP: a candle HIGH reaching 101 stops the short out; P&L = −10; the symbol is locked for BOTH sides", () => {
    const r = replay(
      input({
        signals: [sig("SELL", "10:00"), sig("BUY", "10:05"), sig("SELL", "10:06")],
        candlesBySymbol: {
          AAA: [
            candle("10:00", 100, 100.2, 99.9, 100),
            candle("10:01", 100, 101.1, 99.9, 101),
            candle("10:05", 101, 101.2, 100.8, 101),
            candle("10:06", 101, 101.2, 100.8, 101),
          ],
        },
      }),
    );
    const t = trades(r)[0]!;
    expect(t.exitReason).toBe("stop_loss");
    expect(t.pnl).toBeCloseTo(-10, 9);
    expect(r.finalDay.stoppedOutToday).toEqual(["AAA"]);
    const skips = r.outcomes.filter((o) => o.kind === "skip");
    expect(skips.map((o) => (o.decision.type === "SKIP" ? o.decision.reason : ""))).toEqual([
      "stopped_out_today",
      "stopped_out_today",
    ]);
  });

  it("a candle spanning BOTH the short's stop and target resolves as the STOP (conservative)", () => {
    const r = replay(
      input({
        signals: [sig("SELL", "10:00")],
        candlesBySymbol: { AAA: [candle("10:00", 100, 101.5, 97.5, 100)] },
      }),
    );
    expect(trades(r)[0]!.exitReason).toBe("stop_loss");
    expect(trades(r)[0]!.exitPrice).toBeCloseTo(101, 9);
  });

  it("the LONG tie-break is unchanged (low ≤ stop and high ≥ target → stop)", () => {
    const r = replay(
      input({
        signals: [sig("BUY", "10:00")],
        candlesBySymbol: { AAA: [candle("10:00", 100, 102.5, 98.5, 100)] },
      }),
    );
    expect(trades(r)[0]!).toMatchObject({ side: "LONG", exitReason: "stop_loss" });
  });

  it("EOD: no level hit → buys back at the last in-session close; P&L = (entry − close) × qty", () => {
    const r = replay(
      input({
        signals: [sig("SELL", "15:00")],
        candlesBySymbol: {
          AAA: [candle("15:00", 100, 100.5, 99.5, 100), candle("15:15", 100, 100.5, 99.4, 99.5), candle("15:16", 99.5, 99.5, 90, 90)],
        },
      }),
    );
    const t = trades(r)[0]!;
    expect(t.exitReason).toBe("eod");
    expect(t.exitPrice).toBe(99.5);
    expect(t.pnl).toBeCloseTo(5, 9);
  });

  it("an opposite signal while a position is open is ignored (position_exists)", () => {
    const r = replay(
      input({
        signals: [sig("BUY", "10:00"), sig("SELL", "10:01")],
        // The 15:15 candle keeps the long open past 10:01 (the replay books EOD at the LAST
        // in-session candle, so without it the long would "square off" at 10:01).
        candlesBySymbol: {
          AAA: [candle("10:00", 100, 100.5, 99.5, 100), candle("10:01", 100, 100.5, 99.5, 100), candle("15:15", 100, 100.5, 99.5, 100)],
        },
      }),
    );
    const skip = r.outcomes[1]!;
    expect(skip.kind).toBe("skip");
    if (skip.kind === "skip" && skip.decision.type === "SKIP") expect(skip.decision.reason).toBe("position_exists");
  });

  it("shorts honour the side switch and the MIS rule", () => {
    const candles = { AAA: [candle("10:00", 100, 100.5, 99.5, 100)] };
    const off = replay(input({ signals: [sig("SELL", "10:00")], candlesBySymbol: candles, configsBySymbol: { AAA: cfg({ allowShort: false }) } }));
    expect(off.outcomes[0]!.decision).toEqual({ type: "SKIP", reason: "side_not_allowed" });
    const cnc = replay(input({ signals: [sig("SELL", "10:00")], candlesBySymbol: candles, configsBySymbol: { AAA: cfg({ product: "CNC" }) } }));
    expect(cnc.outcomes[0]!.decision).toEqual({ type: "SKIP", reason: "short_requires_mis" });
  });
});

// ── costs ─────────────────────────────────────────────────────────────────────

describe("tradeCost — STT and stamp land on the right legs of a short", () => {
  it("SHORT: sell leg = entry (STT), buy leg = exit (stamp)", () => {
    const c = tradeCost("SHORT", 100, 98, 100); // sold 10,000, bought back 9,800
    expect(c.stt).toBeCloseTo(0.00025 * 10_000, 9);
    expect(c.stamp).toBeCloseTo(0.00003 * 9_800, 9);
    expect(c).toEqual(roundTripCost({ buyValue: 9_800, sellValue: 10_000 }));
  });

  it("LONG: identical to the v1 overlay (buy = entry, sell = exit)", () => {
    expect(tradeCost("LONG", 100, 98, 100)).toEqual(roundTripCost({ buyValue: 10_000, sellValue: 9_800 }));
  });
});

// ── report ────────────────────────────────────────────────────────────────────

describe("buildReport — long vs short split", () => {
  const r = replay(
    input({
      signals: [sig("BUY", "10:00"), sig("SELL", "10:00", 100, "BBB"), sig("SELL", "11:00", 100, "CCC")],
      configsBySymbol: { AAA: cfg(), BBB: cfg({ symbol: "BBB" }), CCC: cfg({ symbol: "CCC" }) },
      candlesBySymbol: {
        AAA: [candle("10:00", 100, 100.5, 99.5, 100), candle("10:01", 100, 102.1, 100, 102)], // long target +20
        BBB: [candle("10:00", 100, 100.5, 99.5, 100), candle("10:01", 100, 100, 97.9, 98)], // short target +20
        CCC: [candle("11:00", 100, 100.5, 99.5, 100), candle("11:01", 100, 101.2, 100, 101)], // short stop −10
      },
    }),
  );
  const report = buildReport({
    replay: r,
    strategyTrades: parseTradeList(CSV, { secret: SECRET, symbol: "AAA" }).strategyTrades,
    shortsDropped: 0,
    date: DATE,
    symbols: ["AAA", "BBB", "CCC"],
  });

  it("trade rows carry side and cost each side on its correct legs", () => {
    const short = report.bastrade.trades.find((t) => t.symbol === "BBB")!;
    expect(short.side).toBe("SHORT");
    expect(short.cost).toBeCloseTo(tradeCost("SHORT", 100, 98, 10).total, 9);
    const long = report.bastrade.trades.find((t) => t.symbol === "AAA")!;
    expect(long.side).toBe("LONG");
    expect(long.cost).toBeCloseTo(tradeCost("LONG", 100, 102, 10).total, 9);
  });

  it("bySide: long / short / total trades, win rate, gross, costs, net", () => {
    const { long, short, total } = report.bastrade.bySide;
    expect(long).toMatchObject({ trades: 1, wins: 1, losses: 0 });
    expect(long.grossPnl).toBeCloseTo(20, 9);
    expect(short).toMatchObject({ trades: 2, wins: 1, losses: 1 });
    expect(short.grossPnl).toBeCloseTo(10, 9);
    expect(short.winRate).toBeCloseTo(0.5, 9);
    expect(total.trades).toBe(3);
    expect(total.grossPnl).toBeCloseTo(30, 9);
    expect(total.costs).toBeCloseTo(long.costs + short.costs, 9);
    expect(short.netPnl).toBeCloseTo(short.grossPnl - short.costs, 9);
    expect(total.netPnl).toBeCloseTo(report.bastrade.netPnlAfterCosts, 9);
  });

  it("the strategy baseline is split by direction too", () => {
    expect(report.strategy.bySide.long).toMatchObject({ trades: 2, netPnl: 50 });
    expect(report.strategy.bySide.short).toMatchObject({ trades: 1, netPnl: 50 });
  });

  it("console + markdown render the long / short / total split", () => {
    for (const text of [renderReportConsole(report), renderReportMarkdown(report)]) {
      expect(text).toMatch(/by side/i);
      expect(text).toMatch(/Long/);
      expect(text).toMatch(/Short/);
      expect(text).toMatch(/Total/);
    }
  });
});
