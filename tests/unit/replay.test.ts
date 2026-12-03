// Batch B2 — Replay harness around the pure decide() engine (TDD: written BEFORE impl).
//
// These tests pin the contract of the backtest replay adapter (src/backtest/replay.ts):
//   - it steps through time-ordered BUY signals,
//   - calls the REAL decide() with faithfully reconstructed arguments,
//   - simulates a PLACE's exit by walking 1-minute candles (target / stop_loss / eod),
//   - mirrors orderManager.ts day-state + lockout bookkeeping,
//   - records SKIPs with the engine's exact reason.
//
// Hermetic: synthetic in-memory candles + signals, no network, no DB.

import { describe, it, expect } from "bun:test";
import { replay } from "../../src/backtest/replay.ts";
import type { ReplayInput, BacktestSignal } from "../../src/backtest/replay.ts";
import type { Candle } from "../../src/broker/candles.ts";
import type { SymbolConfig, Settings } from "../../src/engine/types.ts";

const SECRET = "shared-secret";
const DATE = "2026-05-22"; // a Friday

// 1-minute candle at a given IST minute on DATE. ISO string with the +05:30 offset so it
// reads as the broker's IST timestamps do.
function candle(
  hhmm: string,
  o: number,
  h: number,
  l: number,
  c: number,
  v = 1000,
): Candle {
  return { timestamp: `${DATE}T${hhmm}:00+05:30`, open: o, high: h, low: l, close: c, volume: v };
}

// barTime for a signal at a given IST minute — the harness reads candle/clock from this.
function barTimeAt(hhmm: string): string {
  return `${DATE}T${hhmm}:00+05:30`;
}

function buy(over: Partial<BacktestSignal> & { symbol: string; barTime: string }): BacktestSignal {
  return {
    secret: SECRET,
    price: over.price ?? 100,
    action: "BUY",
    ...over,
  };
}

const baseConfig = (over: Partial<SymbolConfig> = {}): SymbolConfig => ({
  symbol: "AAA",
  enabled: true,
  product: "MIS",
  qty: 10,
  slPct: 1,
  targetPct: 2,
  bandLowerPct: 5,
  bandUpperPct: 5,
  ...over,
});

const baseSettings = (over: Partial<Settings> = {}): Settings => ({
  killSwitch: true,
  maxOpenPositions: 5,
  maxDailyLoss: 0,
  totalCapital: 1_000_000,
  tradingStart: "09:15",
  tradingEnd: "15:15",
  webhookSecret: SECRET,
  globalPaperMode: false,
  paperTotalCapital: 0,
  ...over,
});

function makeInput(over: Partial<ReplayInput>): ReplayInput {
  return {
    date: DATE,
    signals: [],
    candlesBySymbol: {},
    configsBySymbol: { AAA: baseConfig() },
    settings: baseSettings(),
    capitalConfirmed: true,
    ...over,
  };
}

describe("replay harness — placement + exit walk", () => {
  it("records a TARGET-hit trade with the right P&L and frees capital", () => {
    // Entry at 100 → target 102, sl 99. A later candle tags 102 high → target.
    const candles: Candle[] = [
      candle("10:00", 100, 100.5, 99.8, 100.2),
      candle("10:01", 100.2, 101.0, 100.0, 100.8),
      candle("10:02", 100.8, 102.5, 100.5, 102.0), // high 102.5 >= target 102 → target
      candle("10:03", 102.0, 103.0, 101.0, 102.5),
    ];
    const result = replay(
      makeInput({
        signals: [buy({ symbol: "AAA", barTime: barTimeAt("10:00"), price: 100 })],
        candlesBySymbol: { AAA: candles },
      }),
    );

    expect(result.outcomes).toHaveLength(1);
    const o = result.outcomes[0]!;
    expect(o.decision.type).toBe("PLACE");
    expect(o.kind).toBe("trade");
    if (o.kind !== "trade") throw new Error("expected trade");
    expect(o.entryPrice).toBe(100);
    expect(o.exitReason).toBe("target");
    expect(o.exitPrice).toBe(102); // filled at the target level
    expect(o.pnl).toBeCloseTo((102 - 100) * 10, 6); // +20

    // Day state: realized P&L booked, capital freed back to 0.
    expect(result.finalDay.realizedPnl).toBeCloseTo(20, 6);
    expect(result.finalDay.deployedCapital).toBeCloseTo(0, 6);
    expect(result.finalDay.tradesCount).toBe(1);
    expect(result.finalDay.halted).toBe(false);
    // Target exit does NOT lock out.
    expect(result.finalDay.stoppedOutToday).not.toContain("AAA");
  });

  it("records a STOP-loss trade, books the loss, and locks the symbol out", () => {
    // Entry 100 → sl 99, target 102. A candle dips to 98.5 → stop.
    const candles: Candle[] = [
      candle("11:00", 100, 100.3, 99.9, 100.1),
      candle("11:01", 100.1, 100.2, 98.5, 99.0), // low 98.5 <= sl 99 → stop_loss
      candle("11:02", 99.0, 100.0, 98.0, 99.5),
    ];
    const result = replay(
      makeInput({
        signals: [buy({ symbol: "AAA", barTime: barTimeAt("11:00"), price: 100 })],
        candlesBySymbol: { AAA: candles },
      }),
    );

    const o = result.outcomes[0]!;
    expect(o.kind).toBe("trade");
    if (o.kind !== "trade") throw new Error("expected trade");
    expect(o.exitReason).toBe("stop_loss");
    expect(o.exitPrice).toBe(99); // filled at the sl level
    expect(o.pnl).toBeCloseTo((99 - 100) * 10, 6); // -10

    expect(result.finalDay.realizedPnl).toBeCloseTo(-10, 6);
    expect(result.finalDay.deployedCapital).toBeCloseTo(0, 6);
    // Stop-loss exit LOCKS the symbol out for the day.
    expect(result.finalDay.stoppedOutToday).toContain("AAA");
  });

  it("squares off at EOD (last in-session close) when neither level is hit", () => {
    // Entry 100, sl 99, target 102. Price meanders, never tags either; EOD close = 100.7.
    const candles: Candle[] = [
      candle("15:10", 100, 100.4, 99.6, 100.2),
      candle("15:11", 100.2, 100.5, 99.8, 100.3),
      candle("15:14", 100.3, 100.6, 99.9, 100.5), // 15:14 last <= 15:15
      candle("15:15", 100.5, 100.8, 100.0, 100.7), // session-end minute, used as EOD close
      candle("15:16", 100.7, 101.0, 100.5, 100.9), // out of session — ignored
    ];
    const result = replay(
      makeInput({
        signals: [buy({ symbol: "AAA", barTime: barTimeAt("15:10"), price: 100 })],
        candlesBySymbol: { AAA: candles },
      }),
    );

    const o = result.outcomes[0]!;
    expect(o.kind).toBe("trade");
    if (o.kind !== "trade") throw new Error("expected trade");
    expect(o.exitReason).toBe("eod");
    expect(o.exitPrice).toBeCloseTo(100.7, 6); // close of the last in-session candle
    expect(o.pnl).toBeCloseTo((100.7 - 100) * 10, 6);
  });

  it("resolves an intrabar SL+target straddle conservatively as STOP-loss first", () => {
    // The entry candle's range spans BOTH sl 99 and target 102 (low 98, high 103).
    const candles: Candle[] = [
      candle("12:00", 100, 103, 98, 101), // straddle → stop_loss (conservative)
      candle("12:01", 101, 104, 100, 103),
    ];
    const result = replay(
      makeInput({
        signals: [buy({ symbol: "AAA", barTime: barTimeAt("12:00"), price: 100 })],
        candlesBySymbol: { AAA: candles },
      }),
    );
    const o = result.outcomes[0]!;
    expect(o.kind).toBe("trade");
    if (o.kind !== "trade") throw new Error("expected trade");
    expect(o.exitReason).toBe("stop_loss");
    expect(o.exitPrice).toBe(99);
  });
});

describe("replay harness — gauntlet skips mirrored through decide()", () => {
  it("locks out a same-day re-entry after a stop-loss (stopped_out_today)", () => {
    // First trade stops out → lockout. Second BUY on the same symbol is skipped.
    const candles: Candle[] = [
      candle("10:00", 100, 100.2, 98.5, 99.0), // stop on first
      candle("10:01", 99, 100, 98, 99.5),
      // (signal #2 at 11:00 will read the candle at 11:00)
      candle("11:00", 100, 102.5, 99.9, 102.0), // would target if allowed
    ];
    const result = replay(
      makeInput({
        signals: [
          buy({ symbol: "AAA", barTime: barTimeAt("10:00"), price: 100 }),
          buy({ symbol: "AAA", barTime: barTimeAt("11:00"), price: 100 }),
        ],
        candlesBySymbol: { AAA: candles },
      }),
    );

    expect(result.outcomes).toHaveLength(2);
    expect(result.outcomes[0]!.exitReason).toBe("stop_loss");
    const second = result.outcomes[1]!;
    expect(second.decision.type).toBe("SKIP");
    if (second.decision.type !== "SKIP") throw new Error("expected skip");
    expect(second.decision.reason).toBe("stopped_out_today");
    expect(second.kind).toBe("skip");
  });

  it("a TARGET exit does NOT lock out — a same-day re-entry is allowed", () => {
    const candles: Candle[] = [
      candle("10:00", 100, 102.5, 99.9, 102.0), // target on first
      candle("10:01", 102, 103, 101, 102.5),
      candle("11:00", 100, 102.5, 99.9, 102.0), // second re-enters and targets
      candle("11:01", 102, 103, 101, 102.5),
    ];
    const result = replay(
      makeInput({
        signals: [
          buy({ symbol: "AAA", barTime: barTimeAt("10:00"), price: 100 }),
          buy({ symbol: "AAA", barTime: barTimeAt("11:00"), price: 100 }),
        ],
        candlesBySymbol: { AAA: candles },
        // Equity order-type swap: these candles run away from the 100 signal (the next minute's low
        // 101 is above a 100.2 LIMIT), so the limit_sll default would book the entries 'unfilled'.
        // This pins the lockout rule, so it models the legacy MARKET entry explicitly.
        orderPolicy: "market_slm",
      }),
    );
    expect(result.outcomes[0]!.exitReason).toBe("target");
    const second = result.outcomes[1]!;
    expect(second.decision.type).toBe("PLACE");
    expect(second.kind).toBe("trade");
    if (second.kind !== "trade") throw new Error("expected trade");
    expect(second.exitReason).toBe("target");
    expect(result.finalDay.realizedPnl).toBeCloseTo(40, 6); // two +20 wins
  });

  it("blocks an entry when the max-open-positions cap is reached", () => {
    // Two distinct symbols, both entered at 10:00 and never exiting before the 2nd-symbol
    // signal; cap = 1 → the second symbol's entry is skipped (max_positions).
    const aaa: Candle[] = [
      candle("10:00", 100, 100.4, 99.6, 100.2),
      candle("10:01", 100.2, 100.5, 99.7, 100.3), // never hits sl/target before EOD
    ];
    const bbb: Candle[] = [candle("10:00", 200, 200.4, 199.6, 200.2)];
    const result = replay(
      makeInput({
        configsBySymbol: { AAA: baseConfig({ symbol: "AAA" }), BBB: baseConfig({ symbol: "BBB" }) },
        settings: baseSettings({ maxOpenPositions: 1 }),
        signals: [
          buy({ symbol: "AAA", barTime: barTimeAt("10:00"), price: 100 }),
          buy({ symbol: "BBB", barTime: barTimeAt("10:00"), price: 200 }),
        ],
        candlesBySymbol: { AAA: aaa, BBB: bbb },
      }),
    );
    // AAA places; BBB is blocked because AAA still occupies the only open slot.
    expect(result.outcomes[0]!.decision.type).toBe("PLACE");
    const second = result.outcomes[1]!;
    expect(second.decision.type).toBe("SKIP");
    if (second.decision.type !== "SKIP") throw new Error("expected skip");
    expect(second.decision.reason).toBe("max_positions");
  });

  it("blocks subsequent entries after a daily-loss halt is tripped", () => {
    // maxDailyLoss 5. First trade stops out for -10 → halt tripped. Second BUY on a fresh
    // symbol (no lockout) is skipped with daily_loss_halt.
    const aaa: Candle[] = [
      candle("10:00", 100, 100.2, 98.5, 99.0), // stop → -10, trips halt (>= 5 loss)
      candle("10:01", 99, 100, 98, 99.5),
    ];
    const bbb: Candle[] = [candle("11:00", 200, 205, 199, 204)];
    const result = replay(
      makeInput({
        configsBySymbol: { AAA: baseConfig({ symbol: "AAA" }), BBB: baseConfig({ symbol: "BBB" }) },
        settings: baseSettings({ maxDailyLoss: 5 }),
        signals: [
          buy({ symbol: "AAA", barTime: barTimeAt("10:00"), price: 100 }),
          buy({ symbol: "BBB", barTime: barTimeAt("11:00"), price: 200 }),
        ],
        candlesBySymbol: { AAA: aaa, BBB: bbb },
      }),
    );
    expect(result.outcomes[0]!.exitReason).toBe("stop_loss");
    expect(result.finalDay.halted).toBe(true);
    const second = result.outcomes[1]!;
    expect(second.decision.type).toBe("SKIP");
    if (second.decision.type !== "SKIP") throw new Error("expected skip");
    expect(second.decision.reason).toBe("daily_loss_halt");
  });

  it("dedupes a duplicate signal (same symbol+action+barTime)", () => {
    const candles: Candle[] = [
      candle("10:00", 100, 102.5, 99.9, 102.0),
      candle("10:01", 102, 103, 101, 102.5),
    ];
    const dup = buy({ symbol: "AAA", barTime: barTimeAt("10:00"), price: 100 });
    const result = replay(
      makeInput({
        signals: [dup, { ...dup }],
        candlesBySymbol: { AAA: candles },
        orderPolicy: "market_slm", // equity order-type swap: the next minute runs away from a 100.2 LIMIT (see above)
      }),
    );
    expect(result.outcomes[0]!.decision.type).toBe("PLACE");
    const second = result.outcomes[1]!;
    expect(second.decision.type).toBe("SKIP");
    if (second.decision.type !== "SKIP") throw new Error("expected skip");
    expect(second.decision.reason).toBe("duplicate");
    // only ONE trade taken
    expect(result.outcomes.filter((x) => x.kind === "trade")).toHaveLength(1);
  });

  it("skips outside the price band using the candle LTP, not the signal price", () => {
    // Tight band (0.5%) and an LTP candle that's 1% above the signal ref → outside band.
    const candles: Candle[] = [candle("10:00", 101, 101.2, 100.9, 101.1)];
    const result = replay(
      makeInput({
        configsBySymbol: { AAA: baseConfig({ bandLowerPct: 0.5, bandUpperPct: 0.5 }) },
        signals: [buy({ symbol: "AAA", barTime: barTimeAt("10:00"), price: 100 })],
        candlesBySymbol: { AAA: candles },
      }),
    );
    const o = result.outcomes[0]!;
    expect(o.decision.type).toBe("SKIP");
    if (o.decision.type !== "SKIP") throw new Error("expected skip");
    expect(o.decision.reason).toBe("outside_price_band");
  });
});
