// Batch B3.2 — System-vs-strategy reporter (TDD: written BEFORE impl).
//
// buildReport() aggregates a B2 ReplayResult (what BasTrade WOULD have done) alongside the
// strategy's own long trades (the baseline from B3.1) into:
//   • BasTrade trades taken vs skipped (with per-reason counts),
//   • per-trade rows (symbol, entry, exit, reason, P&L),
//   • aggregates (net P&L, win-rate, max drawdown),
//   • the strategy's long-trade aggregates, side by side,
//   • an explicit line on how many SHORT trades were dropped (long-only).
// renderReportConsole() renders the structured object to a console-friendly string.
//
// HERMETIC: synthetic ReplayResult + StrategyTrade[] — no files, no network.

import { describe, it, expect } from "bun:test";
import { buildReport, renderReportConsole, renderReportMarkdown } from "../../src/backtest/report.ts";
import type { ReplayResult, ReplayOutcome } from "../../src/backtest/replay.ts";
import type { StrategyTrade } from "../../src/backtest/ingest.ts";
import type { DayState, Decision, SkipReason } from "../../src/engine/types.ts";

const PLACE: Decision = {
  type: "PLACE",
  order: { symbol: "AAA", side: "BUY", qty: 10, product: "MIS", slPct: 1, targetPct: 2 },
};

function tradeOutcome(over: {
  symbol: string;
  entryPrice: number;
  exitPrice: number;
  exitReason: "target" | "stop_loss" | "eod";
  pnl: number;
  qty?: number;
  entryTime?: string;
  exitTime?: string;
}): ReplayOutcome {
  return {
    kind: "trade",
    decision: PLACE,
    symbol: over.symbol,
    qty: over.qty ?? 10,
    entryTime: over.entryTime ?? "2026-05-22T10:00:00+05:30",
    entryPrice: over.entryPrice,
    slPrice: over.entryPrice * 0.99,
    targetPrice: over.entryPrice * 1.02,
    exitTime: over.exitTime ?? "2026-05-22T10:30:00+05:30",
    exitPrice: over.exitPrice,
    exitReason: over.exitReason,
    pnl: over.pnl,
  };
}

function skipOutcome(symbol: string, reason: SkipReason): ReplayOutcome {
  return { kind: "skip", symbol, decision: { type: "SKIP", reason } };
}

const finalDay = (over: Partial<DayState> = {}): DayState => ({
  date: "2026-05-22",
  realizedPnl: 0,
  deployedCapital: 0,
  tradesCount: 0,
  halted: false,
  capitalConfirmed: true,
  stoppedOutToday: [],
  paperRealizedPnl: 0,
  paperDeployedCapital: 0,
  paperTradesCount: 0,
  paperHalted: false,
  ...over,
});

function replayResult(outcomes: ReplayOutcome[], day: Partial<DayState> = {}): ReplayResult {
  return { outcomes, finalDay: finalDay({ tradesCount: outcomes.filter((o) => o.kind === "trade").length, ...day }) };
}

const strategyTrades: StrategyTrade[] = [
  {
    tradeNo: "1",
    direction: "long",
    entryTime: "2026-05-22T10:00:00+05:30",
    entryPrice: 100,
    exitTime: "2026-05-22T11:00:00+05:30",
    exitPrice: 105,
    qty: 10,
    pnl: 50,
  },
  {
    tradeNo: "2",
    direction: "long",
    entryTime: "2026-05-22T12:00:00+05:30",
    entryPrice: 200,
    exitTime: "2026-05-22T12:30:00+05:30",
    exitPrice: 198,
    qty: 10,
    pnl: -20,
  },
];

describe("buildReport — BasTrade aggregates", () => {
  it("counts trades taken vs skipped, with per-reason skip counts", () => {
    const replay = replayResult([
      tradeOutcome({ symbol: "AAA", entryPrice: 100, exitPrice: 102, exitReason: "target", pnl: 20 }),
      tradeOutcome({ symbol: "BBB", entryPrice: 200, exitPrice: 198, exitReason: "stop_loss", pnl: -20 }),
      skipOutcome("CCC", "max_positions"),
      skipOutcome("DDD", "stopped_out_today"),
      skipOutcome("EEE", "max_positions"),
    ]);
    const r = buildReport({ replay, strategyTrades, shortsDropped: 3, date: "2026-05-22", symbols: ["AAA"] });

    expect(r.bastrade.taken).toBe(2);
    expect(r.bastrade.skipped).toBe(3);
    expect(r.bastrade.skipReasonCounts.max_positions).toBe(2);
    expect(r.bastrade.skipReasonCounts.stopped_out_today).toBe(1);
    expect(r.bastrade.trades).toHaveLength(2);
  });

  it("counts breakeven (pnl == 0) trades explicitly so wins + losses + breakeven = taken", () => {
    const replay = replayResult([
      tradeOutcome({ symbol: "AAA", entryPrice: 100, exitPrice: 102, exitReason: "target", pnl: 20 }),
      tradeOutcome({ symbol: "BBB", entryPrice: 100, exitPrice: 100, exitReason: "eod", pnl: 0 }), // flat EOD
      tradeOutcome({ symbol: "CCC", entryPrice: 100, exitPrice: 99, exitReason: "stop_loss", pnl: -10 }),
    ]);
    const r = buildReport({ replay, strategyTrades: [], shortsDropped: 0, date: "2026-05-22", symbols: ["AAA"] });
    expect(r.bastrade.wins).toBe(1);
    expect(r.bastrade.losses).toBe(1);
    expect(r.bastrade.breakeven).toBe(1);
    expect(r.bastrade.wins + r.bastrade.losses + r.bastrade.breakeven).toBe(r.bastrade.taken);
  });

  it("computes net P&L and win-rate over taken trades", () => {
    const replay = replayResult([
      tradeOutcome({ symbol: "AAA", entryPrice: 100, exitPrice: 102, exitReason: "target", pnl: 20 }),
      tradeOutcome({ symbol: "BBB", entryPrice: 100, exitPrice: 102, exitReason: "target", pnl: 20 }),
      tradeOutcome({ symbol: "CCC", entryPrice: 100, exitPrice: 99, exitReason: "stop_loss", pnl: -10 }),
    ]);
    const r = buildReport({ replay, strategyTrades: [], shortsDropped: 0, date: "2026-05-22", symbols: ["AAA"] });
    expect(r.bastrade.netPnl).toBeCloseTo(30, 6);
    expect(r.bastrade.wins).toBe(2);
    expect(r.bastrade.losses).toBe(1);
    expect(r.bastrade.winRate).toBeCloseTo(2 / 3, 6);
  });

  it("computes max drawdown from the equity curve of realized P&L (entry-time order)", () => {
    // Equity curve: +20, then -50 (peak 20 → trough -30 → DD 50), then +10.
    const replay = replayResult([
      tradeOutcome({ symbol: "AAA", entryPrice: 100, exitPrice: 102, exitReason: "target", pnl: 20 }),
      tradeOutcome({ symbol: "BBB", entryPrice: 100, exitPrice: 95, exitReason: "stop_loss", pnl: -50 }),
      tradeOutcome({ symbol: "CCC", entryPrice: 100, exitPrice: 101, exitReason: "target", pnl: 10 }),
    ]);
    const r = buildReport({ replay, strategyTrades: [], shortsDropped: 0, date: "2026-05-22", symbols: ["AAA"] });
    expect(r.bastrade.maxDrawdown).toBeCloseTo(50, 6);
  });

  it("builds the drawdown equity curve in EXIT-time order, not entry-time order", () => {
    // Realized P&L books at EXIT time. With overlapping trades whose entry order ≠ exit order:
    //   A: entry 10:00, exit 13:00, pnl -50
    //   B: entry 11:00, exit 11:30, pnl +80   (entered after A but exits FIRST)
    //   C: entry 12:00, exit 14:00, pnl -50   (exits LAST)
    // Exit order (B, A, C): cum +80 (peak 80) → +30 → -20 ⇒ max DD = 80 - (-20) = 100.
    // Entry order (A, B, C) would give cum -50 → +30 → -20 ⇒ DD 50 (WRONG). Assert 100.
    const replay = replayResult([
      tradeOutcome({
        symbol: "AAA",
        entryPrice: 100,
        exitPrice: 95,
        exitReason: "stop_loss",
        pnl: -50,
        entryTime: "2026-05-22T10:00:00+05:30",
        exitTime: "2026-05-22T13:00:00+05:30",
      }),
      tradeOutcome({
        symbol: "BBB",
        entryPrice: 100,
        exitPrice: 108,
        exitReason: "target",
        pnl: 80,
        entryTime: "2026-05-22T11:00:00+05:30",
        exitTime: "2026-05-22T11:30:00+05:30",
      }),
      tradeOutcome({
        symbol: "CCC",
        entryPrice: 100,
        exitPrice: 95,
        exitReason: "stop_loss",
        pnl: -50,
        entryTime: "2026-05-22T12:00:00+05:30",
        exitTime: "2026-05-22T14:00:00+05:30",
      }),
    ]);
    const r = buildReport({ replay, strategyTrades: [], shortsDropped: 0, date: "2026-05-22", symbols: ["AAA"] });
    expect(r.bastrade.maxDrawdown).toBeCloseTo(100, 6);
  });

  it("surfaces the daily-loss limit and whether the halt fired (fix #4)", () => {
    const replay = replayResult(
      [tradeOutcome({ symbol: "AAA", entryPrice: 100, exitPrice: 95, exitReason: "stop_loss", pnl: -50 })],
      { halted: true },
    );
    const r = buildReport({
      replay,
      strategyTrades: [],
      shortsDropped: 0,
      date: "2026-05-22",
      symbols: ["AAA"],
      maxDailyLoss: 10000,
    });
    expect(r.maxDailyLoss).toBe(10000);
    expect(r.bastrade.halted).toBe(true);
    const md = renderReportMarkdown(r);
    expect(md).toMatch(/Daily-loss halt/i);
    expect(md).toMatch(/FIRED/);
  });
});

describe("buildReport — strategy baseline + shorts dropped", () => {
  it("aggregates the strategy's long trades alongside BasTrade", () => {
    const replay = replayResult([
      tradeOutcome({ symbol: "AAA", entryPrice: 100, exitPrice: 102, exitReason: "target", pnl: 20 }),
    ]);
    const r = buildReport({ replay, strategyTrades, shortsDropped: 1, date: "2026-05-22", symbols: ["AAA"] });
    expect(r.strategy.tradeCount).toBe(2);
    expect(r.strategy.netPnl).toBeCloseTo(30, 6); // 50 - 20
    expect(r.strategy.wins).toBe(1);
    expect(r.strategy.losses).toBe(1);
    expect(r.strategy.winRate).toBeCloseTo(0.5, 6);
  });

  it("records how many short trades were dropped (long-only)", () => {
    const replay = replayResult([]);
    const r = buildReport({ replay, strategyTrades, shortsDropped: 4, date: "2026-05-22", symbols: ["AAA"] });
    expect(r.shortsDropped).toBe(4);
  });
});

describe("renderReportConsole — readable output", () => {
  it("renders headline aggregates, per-trade rows, skip reasons, and the shorts-dropped line", () => {
    const replay = replayResult([
      tradeOutcome({ symbol: "AAA", entryPrice: 100, exitPrice: 102, exitReason: "target", pnl: 20 }),
      skipOutcome("CCC", "max_positions"),
    ]);
    const r = buildReport({ replay, strategyTrades, shortsDropped: 2, date: "2026-05-22", symbols: ["AAA", "BBB"] });
    const text = renderReportConsole(r);

    expect(typeof text).toBe("string");
    expect(text).toContain("2026-05-22");
    expect(text).toContain("BasTrade");
    expect(text).toContain("Strategy");
    expect(text).toContain("AAA"); // a per-trade row
    expect(text).toContain("max_positions"); // a skip reason
    expect(text).toMatch(/short/i); // shorts-dropped line
    expect(text).toContain("2"); // the shortsDropped count appears
  });

  it("renders the honesty caveat (frictionless fills vs the strategy's Net P&L)", () => {
    const r = buildReport({ replay: replayResult([]), strategyTrades, shortsDropped: 0, date: "2026-05-22", symbols: ["AAA"] });
    const console_ = renderReportConsole(r);
    const md = renderReportMarkdown(r);
    // Caveat must flag that BasTrade fills are frictionless while the strategy uses Net P&L.
    expect(console_).toMatch(/frictionless|not apples-to-apples|commission|slippage/i);
    expect(md).toMatch(/frictionless|not apples-to-apples|commission|slippage/i);
  });

  it("renders the assumptions note incl. deterministic same-minute ordering", () => {
    const r = buildReport({ replay: replayResult([]), strategyTrades, shortsDropped: 0, date: "2026-05-22", symbols: ["AAA"] });
    const console_ = renderReportConsole(r);
    const md = renderReportMarkdown(r);
    // Same-minute determinism: an exit due at minute T is booked before a signal at minute T.
    expect(console_).toMatch(/same-minute|booked before/i);
    expect(md).toMatch(/same-minute|booked before/i);
    // IST normalization assumption is also surfaced.
    expect(md).toMatch(/IST/);
  });

  it("renders breakeven counts in the win/loss line", () => {
    const replay = replayResult([
      tradeOutcome({ symbol: "AAA", entryPrice: 100, exitPrice: 102, exitReason: "target", pnl: 20 }),
      tradeOutcome({ symbol: "BBB", entryPrice: 100, exitPrice: 100, exitReason: "eod", pnl: 0 }),
    ]);
    const r = buildReport({ replay, strategyTrades: [], shortsDropped: 0, date: "2026-05-22", symbols: ["AAA"] });
    const md = renderReportMarkdown(r);
    expect(md).toMatch(/breakeven|BE/i);
  });
});

// ── Cost overlay (plan docs/plans/2026-06-15-backtest-cost-model.md) ─────────────────────────
// Costs are a REPORTING OVERLAY on the BasTrade side only: each taken trade is annotated with its
// realistic Angel One intraday round-trip cost + a net P&L (gross − cost), and the headline gains
// total costs, net P&L, and a net win-rate (a trade is a net win only if its GROSS P&L > its own
// cost). The existing gross P&L row is preserved (relabelled idealised/pre-cost). The strategy
// baseline is NOT re-costed.
import { roundTripCost } from "../../src/backtest/costs.ts";

describe("buildReport — cost overlay on the BasTrade side", () => {
  it("annotates each taken trade with its round-trip cost and net P&L (gross − cost)", () => {
    const replay = replayResult([
      tradeOutcome({ symbol: "AAA", entryPrice: 1000, exitPrice: 1020, exitReason: "target", pnl: 200, qty: 10 }),
    ]);
    const r = buildReport({ replay, strategyTrades: [], shortsDropped: 0, date: "2026-05-22", symbols: ["AAA"] });
    const row = r.bastrade.trades[0]!;
    // buyValue = 1000*10 = 10000, sellValue = 1020*10 = 10200.
    const expected = roundTripCost({ buyValue: 1000 * 10, sellValue: 1020 * 10 });
    expect(row.cost).toBeCloseTo(expected.total, 9);
    expect(row.netPnl).toBeCloseTo(200 - expected.total, 9);
  });

  it("keeps the existing gross P&L untouched (idealised/pre-cost) and reports total costs + net P&L", () => {
    const replay = replayResult([
      tradeOutcome({ symbol: "AAA", entryPrice: 100, exitPrice: 102, exitReason: "target", pnl: 20, qty: 100 }),
      tradeOutcome({ symbol: "BBB", entryPrice: 200, exitPrice: 198, exitReason: "stop_loss", pnl: -20, qty: 50 }),
    ]);
    const r = buildReport({ replay, strategyTrades: [], shortsDropped: 0, date: "2026-05-22", symbols: ["AAA"] });
    // Gross row unchanged from today's behaviour.
    expect(r.bastrade.netPnl).toBeCloseTo(0, 6); // +20 - 20

    const cA = roundTripCost({ buyValue: 100 * 100, sellValue: 102 * 100 });
    const cB = roundTripCost({ buyValue: 200 * 50, sellValue: 198 * 50 });
    const totalCosts = cA.total + cB.total;
    expect(r.bastrade.totalCosts).toBeCloseTo(totalCosts, 9);
    // Net P&L = sum(gross) − sum(costs).
    expect(r.bastrade.netPnlAfterCosts).toBeCloseTo(r.bastrade.netPnl - totalCosts, 9);
  });

  it("net win-rate counts a trade as a net win only if its GROSS P&L exceeds its OWN cost", () => {
    // A tiny EOD gain whose gross P&L is smaller than its round-trip cost flips to a NET LOSS,
    // while a real target win clears its cost.
    const tinyCost = roundTripCost({ buyValue: 100 * 10, sellValue: 100.1 * 10 }); // ~₹1 gross
    expect(tinyCost.total).toBeGreaterThan(1); // sanity: cost exceeds the ₹1 gross
    const replay = replayResult([
      // Real win: +₹200 gross clears its cost → net win.
      tradeOutcome({ symbol: "AAA", entryPrice: 1000, exitPrice: 1020, exitReason: "target", pnl: 200, qty: 10 }),
      // Marginal "gross win" of ~₹1 that its cost erases → NET LOSS, not a net win.
      tradeOutcome({ symbol: "BBB", entryPrice: 100, exitPrice: 100.1, exitReason: "eod", pnl: 1, qty: 10 }),
    ]);
    const r = buildReport({ replay, strategyTrades: [], shortsDropped: 0, date: "2026-05-22", symbols: ["AAA"] });
    // Gross win-rate would be 2/2; net win-rate is 1/2 (the marginal trade is a net loser).
    expect(r.bastrade.winRate).toBeCloseTo(1, 6);
    expect(r.bastrade.netWins).toBe(1);
    expect(r.bastrade.netWinRate).toBeCloseTo(0.5, 6);
  });

  it("does NOT re-cost the strategy baseline (it stays TradingView's reported Net P&L)", () => {
    const replay = replayResult([
      tradeOutcome({ symbol: "AAA", entryPrice: 100, exitPrice: 102, exitReason: "target", pnl: 20, qty: 10 }),
    ]);
    const r = buildReport({ replay, strategyTrades, shortsDropped: 0, date: "2026-05-22", symbols: ["AAA"] });
    // Strategy net P&L is unchanged (50 - 20 = 30); no cost fields are attached to it.
    expect(r.strategy.netPnl).toBeCloseTo(30, 6);
    expect((r.strategy as unknown as Record<string, unknown>).totalCosts).toBeUndefined();
  });
});

describe("renderReport — cost overlay surfaced", () => {
  const replay = replayResult([
    tradeOutcome({ symbol: "AAA", entryPrice: 1000, exitPrice: 1020, exitReason: "target", pnl: 200, qty: 10 }),
  ]);
  const r = buildReport({ replay, strategyTrades, shortsDropped: 0, date: "2026-05-22", symbols: ["AAA"] });

  it("console output shows total costs, net P&L, a net win-rate, and labels the gross row pre-cost", () => {
    const text = renderReportConsole(r);
    expect(text).toMatch(/cost/i);
    expect(text).toMatch(/net P&L/i);
    expect(text).toMatch(/net win-rate/i);
    // The gross P&L row is preserved but relabelled as idealised / pre-cost.
    expect(text).toMatch(/idealised|pre-cost|gross/i);
  });

  it("markdown output shows the cost + net columns and the strategy 'not re-costed' label", () => {
    const md = renderReportMarkdown(r);
    expect(md).toMatch(/cost/i);
    expect(md).toMatch(/net P&L/i);
    // Strategy baseline explicitly flagged as TradingView's own figure, not re-costed.
    expect(md).toMatch(/not re-costed|costs unknown|as TradingView reports/i);
  });

  it("caveat notes slippage remains un-modelled", () => {
    const text = renderReportConsole(r);
    const md = renderReportMarkdown(r);
    expect(text).toMatch(/slippage/i);
    expect(md).toMatch(/slippage/i);
  });
});
