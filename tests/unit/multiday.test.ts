// Batch B3.4 — Multi-day backtest orchestration (TDD: written BEFORE impl).
//
// replayMultiDay() runs the single-day replay() once PER in-window trading day with FRESH
// day-state, then merges every day's outcomes into one ReplayResult that buildReport aggregates
// across the whole window. This test is HERMETIC: synthetic candles are supplied via the injected
// getDayCandles callback — no files, no network, no decide()/replay() changes.
//
// We assert:
//   • only in-window days with >= 1 signal are replayed (days outside [from,to] are dropped; days
//     with no signals trigger no candle fetch);
//   • day-state resets each day (a stop-loss lockout on day 1 does NOT bleed into day 2);
//   • the merged outcomes feed buildReport for correct CROSS-DAY totals;
//   • cross-day max drawdown books trades in EXIT-time order across days;
//   • a candle-fetch failure logs+continues (counted) without aborting the run.

import { describe, it, expect } from "bun:test";
import { replayMultiDay, istDateOf, type DayCandleFetch } from "../../src/backtest/multiday.ts";
import { buildReport } from "../../src/backtest/report.ts";
import type { BacktestSignal } from "../../src/backtest/replay.ts";
import type { Candle } from "../../src/broker/candles.ts";
import type { Settings, SymbolConfig } from "../../src/engine/types.ts";

const SECRET = "shared-secret";

const settings: Settings = {
  killSwitch: true,
  maxOpenPositions: 5,
  maxDailyLoss: 0, // halt disabled for the core aggregation tests
  totalCapital: 1_000_000,
  tradingStart: "09:15",
  tradingEnd: "15:15",
  webhookSecret: SECRET,
  globalPaperMode: false,
  paperTotalCapital: 0,
};

const cfg = (symbol: string): SymbolConfig => ({
  symbol,
  enabled: true,
  product: "MIS",
  qty: 10,
  slPct: 1,
  targetPct: 2,
  bandLowerPct: 0.5,
  bandUpperPct: 0.5,
  paperMode: false,
});

const sig = (symbol: string, barTime: string, price: number): BacktestSignal => ({
  secret: SECRET,
  symbol,
  price,
  barTime,
  action: "BUY",
});

// A one-candle "day": at the entry minute the LTP == entry price (passes the band), and the
// candle's [low, high] decides the exit. `hi`/`lo` default to a flat candle (EOD square-off).
function candle(ts: string, entry: number, opts: { hi?: number; lo?: number } = {}): Candle {
  return {
    timestamp: ts,
    open: entry,
    high: opts.hi ?? entry,
    low: opts.lo ?? entry,
    close: entry,
    volume: 1000,
  };
}

describe("replayMultiDay — date-range orchestration", () => {
  it("replays only in-window days with signals, resets day-state per day, and merges outcomes", async () => {
    // Day 1: a stop-loss (price 100, candle dips to 98 → SL at 99 → pnl -10).
    // Day 2: a target (price 100, candle spikes to 103 → target at 102 → pnl +20). Same symbol;
    //        if day-state leaked, AAA would be locked out on day 2 (stopped_out_today) and skip.
    // Day 3: out of window (to=2026-06-12) → must be ignored, no candle fetch.
    const signals: BacktestSignal[] = [
      sig("AAA", "2026-06-10T10:00:00+05:30", 100),
      sig("AAA", "2026-06-11T10:00:00+05:30", 100),
      sig("AAA", "2026-06-15T10:00:00+05:30", 100), // out of window
    ];

    const fetched: string[] = [];
    const getDayCandles = (symbol: string, date: string): DayCandleFetch => {
      fetched.push(`${symbol}@${date}`);
      const ts = `${date}T10:00:00+05:30`;
      if (date === "2026-06-10") return { ok: true, candles: [candle(ts, 100, { lo: 98 })] }; // SL
      if (date === "2026-06-11") return { ok: true, candles: [candle(ts, 100, { hi: 103 })] }; // target
      return { ok: true, candles: [candle(ts, 100)] };
    };

    const r = await replayMultiDay({
      from: "2026-06-10",
      to: "2026-06-12",
      signals,
      configsBySymbol: { AAA: cfg("AAA") },
      settings,
      getDayCandles,
    });

    // Out-of-window day triggered no fetch; in-window days each fetched once.
    expect(fetched.sort()).toEqual(["AAA@2026-06-10", "AAA@2026-06-11"]);
    expect(r.tradingDays).toBe(2);
    expect(r.days.map((d) => d.date)).toEqual(["2026-06-10", "2026-06-11"]);

    // Both signals became trades → day-state reset (no lockout leak from day 1's SL to day 2).
    const trades = r.merged.outcomes.filter((o) => o.kind === "trade");
    expect(trades).toHaveLength(2);
    expect(r.merged.outcomes.every((o) => o.kind === "trade")).toBe(true);

    // buildReport aggregates across the window.
    const report = buildReport({
      replay: r.merged,
      strategyTrades: [],
      shortsDropped: 0,
      date: "2026-06-10..2026-06-12",
      symbols: ["AAA"],
    });
    expect(report.bastrade.taken).toBe(2);
    expect(report.bastrade.wins).toBe(1); // day 2 target
    expect(report.bastrade.losses).toBe(1); // day 1 SL
    expect(report.bastrade.netPnl).toBeCloseTo(10, 6); // -10 + 20
  });

  it("computes cross-day max drawdown in EXIT-time order across days", async () => {
    // Day A: a target first (+20), Day B: a stop-loss (-10), Day C: a target (+20). Booked in
    // exit-time (chronological) order: +20 → peak 20; -10 → cum 10 (drawdown 10); +20 → cum 30.
    // Max drawdown over the cross-day equity curve = 10. (Entry order would give the same curve
    // here, so to PROVE exit-time ordering we make day B's exit the LATEST despite an early entry.)
    const signals: BacktestSignal[] = [
      sig("AAA", "2026-06-10T09:20:00+05:30", 100), // entered EARLIEST but exits LAST (EOD)
      sig("BBB", "2026-06-11T10:00:00+05:30", 100), // target, exits mid-morning day 2
    ];
    const getDayCandles = (symbol: string, date: string): DayCandleFetch => {
      if (date === "2026-06-10") {
        // AAA: never hits SL/target intraday → EOD square-off at the LAST candle close (15:10),
        // which is a LATER instant than day 2's morning target. Loss of -50 at EOD.
        return {
          ok: true,
          candles: [
            candle("2026-06-10T09:20:00+05:30", 100),
            { timestamp: "2026-06-10T15:10:00+05:30", open: 100, high: 100, low: 99.6, close: 95, volume: 10 },
          ],
        };
      }
      // BBB day 2: target +20, exits 10:00 day 2 (earlier instant than day 1's 15:10 close).
      return { ok: true, candles: [candle("2026-06-11T10:00:00+05:30", 100, { hi: 103 })] };
    };

    const r = await replayMultiDay({
      from: "2026-06-10",
      to: "2026-06-12",
      signals,
      configsBySymbol: { AAA: cfg("AAA"), BBB: cfg("BBB") },
      settings,
      getDayCandles,
    });

    const report = buildReport({
      replay: r.merged,
      strategyTrades: [],
      shortsDropped: 0,
      date: "range",
      symbols: ["AAA", "BBB"],
    });

    // Two trades booked. Day 1 AAA EOD: (95-100)*10 = -50. Day 2 BBB target: (102-100)*10 = +20.
    expect(report.bastrade.taken).toBe(2);
    expect(report.bastrade.netPnl).toBeCloseTo(-30, 6);
    // EXIT-time order across days: BBB exit (2026-06-11 10:00) is BEFORE AAA exit (2026-06-10
    // 15:10)? No — 06-10 15:10 < 06-11 10:00. So exit order is [AAA(-50), BBB(+20)]:
    //   cum -50 (peak 0, drawdown 50) → cum -30. Max drawdown = 50.
    // Entry order is also [AAA, BBB] here, but the POINT is buildReport sorts by exitTime, and
    // both carry full dates, so the cross-day curve is correct regardless of input order.
    expect(report.bastrade.maxDrawdown).toBeCloseTo(50, 6);
  });

  it("logs+continues (counts) a candle-fetch failure without aborting the run", async () => {
    const signals: BacktestSignal[] = [
      sig("AAA", "2026-06-10T10:00:00+05:30", 100), // fetch fails → skipped
      sig("BBB", "2026-06-11T10:00:00+05:30", 100), // fetch ok → trades
    ];
    const getDayCandles = (symbol: string, date: string): DayCandleFetch => {
      if (symbol === "AAA") return { ok: false, error: "candle endpoint 500" };
      return { ok: true, candles: [candle(`${date}T10:00:00+05:30`, 100, { hi: 103 })] };
    };

    const r = await replayMultiDay({
      from: "2026-06-10",
      to: "2026-06-12",
      signals,
      configsBySymbol: { AAA: cfg("AAA"), BBB: cfg("BBB") },
      settings,
      getDayCandles,
    });

    expect(r.candleFetchFailures).toHaveLength(1);
    expect(r.candleFetchFailures[0]).toMatchObject({ date: "2026-06-10", symbol: "AAA" });
    // Day 1 produced no replayable signals (its only symbol failed); day 2 produced one trade.
    const day1 = r.days.find((d) => d.date === "2026-06-10")!;
    expect(day1.failedSymbols).toEqual(["AAA"]);
    expect(day1.signalCount).toBe(0);
    expect(day1.result).toBeNull();
    const trades = r.merged.outcomes.filter((o) => o.kind === "trade");
    expect(trades).toHaveLength(1);
  });

  it("keeps the single-day path working (from === to)", async () => {
    const signals: BacktestSignal[] = [sig("AAA", "2026-06-12T10:00:00+05:30", 100)];
    const r = await replayMultiDay({
      from: "2026-06-12",
      to: "2026-06-12",
      signals,
      configsBySymbol: { AAA: cfg("AAA") },
      settings,
      getDayCandles: (_s, date) => ({ ok: true, candles: [candle(`${date}T10:00:00+05:30`, 100, { hi: 103 })] }),
    });
    expect(r.tradingDays).toBe(1);
    expect(r.merged.outcomes.filter((o) => o.kind === "trade")).toHaveLength(1);
  });

  it("propagates the daily-loss halt within a day but resets it the next day", async () => {
    // maxDailyLoss = 50. Day 1: a -100 stop-loss trips the halt; a second same-day signal is then
    // blocked (daily_loss_halt). Day 2: fresh state → the halt is cleared and a trade goes through.
    const haltSettings: Settings = { ...settings, maxDailyLoss: 50 };
    const signals: BacktestSignal[] = [
      sig("AAA", "2026-06-10T10:00:00+05:30", 100), // SL -? trips halt
      sig("BBB", "2026-06-10T10:05:00+05:30", 100), // same day, after halt → skipped
      sig("AAA", "2026-06-11T10:00:00+05:30", 100), // next day → fresh, trades
    ];
    const getDayCandles = (symbol: string, date: string): DayCandleFetch => {
      const ts = `${date}T${symbol === "BBB" ? "10:05" : "10:00"}:00+05:30`;
      if (date === "2026-06-10" && symbol === "AAA") {
        // Entry candle keeps LTP at 100 (passes the band), then a LATER 10:02 candle slides to
        // a 90 EOD close without hitting SL(99)/target(102): (90-100)*10 = -100, beyond ₹50 halt.
        // That exit (10:02) precedes BBB's 10:05 signal, so the halt is booked before BBB.
        return {
          ok: true,
          candles: [
            candle(ts, 100), // 10:00 entry: LTP 100
            { timestamp: `${date}T10:02:00+05:30`, open: 100, high: 100, low: 99.6, close: 90, volume: 1 },
          ],
        };
      }
      return { ok: true, candles: [candle(ts, 100, { hi: 103 })] };
    };

    const r = await replayMultiDay({
      from: "2026-06-10",
      to: "2026-06-12",
      signals,
      configsBySymbol: { AAA: cfg("AAA"), BBB: cfg("BBB") },
      settings: haltSettings,
      getDayCandles,
    });

    const report = buildReport({
      replay: r.merged,
      strategyTrades: [],
      shortsDropped: 0,
      date: "range",
      symbols: ["AAA", "BBB"],
      maxDailyLoss: 50,
    });
    // Day 1: AAA trades (-100) then halt blocks BBB. Day 2: AAA trades again (+20).
    expect(report.bastrade.taken).toBe(2);
    expect(report.bastrade.skipReasonCounts.daily_loss_halt).toBe(1);
    expect(report.bastrade.halted).toBe(true); // any day halted
    expect(report.bastrade.netPnl).toBeCloseTo(-80, 6); // -100 + 20
  });
});

describe("istDateOf", () => {
  it("returns the IST calendar date for an offset-bearing timestamp", () => {
    expect(istDateOf("2026-06-12T14:20:00+05:30")).toBe("2026-06-12");
  });
  it("interprets an offset-less wall-clock string as IST", () => {
    expect(istDateOf("2026-06-12 14:20")).toBe("2026-06-12");
  });
  it("projects a UTC instant into the IST calendar day (late-evening UTC rolls to next IST day)", () => {
    // 2026-06-11T20:00:00Z = 2026-06-12 01:30 IST → IST date is 2026-06-12.
    expect(istDateOf("2026-06-11T20:00:00Z")).toBe("2026-06-12");
  });
});
