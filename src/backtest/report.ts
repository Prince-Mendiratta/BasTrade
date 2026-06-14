// Batch B3.2 — System-vs-strategy reporter (ADDITIVE, read-only; one-off backtest tooling).
//
// Aggregates a B2 ReplayResult (what BasTrade WOULD have done over last Friday's real candles)
// alongside the strategy's OWN long trades (the B3.1 baseline), into a structured report plus
// console + markdown/JSON renderers. It computes pure aggregates only — no I/O (the runner
// writes the artifact) and it is not wired into the production server.
//
// What it surfaces (per the plan / trader-confirmed framing):
//   • BasTrade trades TAKEN vs SKIPPED, with per-reason skip counts,
//   • per-trade rows (symbol, entry, exit, reason, P&L),
//   • aggregates: net P&L, win-rate, max drawdown,
//   • the strategy's long-trade aggregates SIDE BY SIDE,
//   • an explicit "SHORT trades dropped (long-only)" line.

import type { ReplayResult, TradeOutcome } from "./replay.ts";
import type { StrategyTrade } from "./ingest.ts";
import type { SkipReason } from "../engine/types.ts";

/** A flattened per-trade row for the report table. */
export interface ReportTradeRow {
  symbol: string;
  entryTime: string;
  entryPrice: number;
  exitTime: string;
  exitPrice: number;
  exitReason: "target" | "stop_loss" | "eod";
  qty: number;
  pnl: number;
}

/** BasTrade's simulated performance for the day. */
export interface BastradeSummary {
  taken: number;
  skipped: number;
  skipReasonCounts: Partial<Record<SkipReason, number>>;
  trades: ReportTradeRow[];
  netPnl: number;
  wins: number;
  losses: number;
  winRate: number; // wins / taken (0 when no trades)
  maxDrawdown: number; // peak-to-trough of the realized-P&L equity curve (>= 0)
  exitReasonCounts: Record<"target" | "stop_loss" | "eod", number>;
}

/** The strategy's own long-trade baseline. */
export interface StrategySummary {
  tradeCount: number;
  netPnl: number;
  wins: number;
  losses: number;
  winRate: number;
  maxDrawdown: number;
}

export interface BacktestReport {
  date: string;
  symbols: string[];
  bastrade: BastradeSummary;
  strategy: StrategySummary;
  shortsDropped: number;
  /** A compact note describing BasTrade-vs-strategy delta (net P&L). */
  deltaNetPnl: number; // bastrade.netPnl - strategy.netPnl
}

export interface BuildReportInput {
  replay: ReplayResult;
  strategyTrades: readonly StrategyTrade[];
  shortsDropped: number;
  date: string;
  symbols: readonly string[];
}

/** Aggregate a ReplayResult + strategy baseline into a structured {@link BacktestReport}. */
export function buildReport(input: BuildReportInput): BacktestReport {
  const trades: ReportTradeRow[] = [];
  const skipReasonCounts: Partial<Record<SkipReason, number>> = {};
  const exitReasonCounts = { target: 0, stop_loss: 0, eod: 0 };

  for (const o of input.replay.outcomes) {
    if (o.kind === "trade") {
      const t = o as TradeOutcome;
      trades.push({
        symbol: t.symbol,
        entryTime: t.entryTime,
        entryPrice: t.entryPrice,
        exitTime: t.exitTime,
        exitPrice: t.exitPrice,
        exitReason: t.exitReason,
        qty: t.qty,
        pnl: t.pnl,
      });
      exitReasonCounts[t.exitReason]++;
    } else {
      const reason = o.decision.type === "SKIP" ? o.decision.reason : undefined;
      if (reason) skipReasonCounts[reason] = (skipReasonCounts[reason] ?? 0) + 1;
    }
  }

  // Realized P&L books at EXIT time, so the drawdown equity curve walks trades in EXIT-time
  // order (B3 fix #2). With overlapping multi-symbol trades, entry-time order would mis-state
  // the peak-to-trough. The display `trades` array keeps the original (entry/signal) order.
  const byExit = trades
    .slice()
    .sort((a, b) => new Date(a.exitTime).getTime() - new Date(b.exitTime).getTime());

  const bastrade: BastradeSummary = {
    taken: trades.length,
    skipped: input.replay.outcomes.filter((o) => o.kind === "skip").length,
    skipReasonCounts,
    trades,
    netPnl: sum(trades.map((t) => t.pnl)),
    wins: trades.filter((t) => t.pnl > 0).length,
    losses: trades.filter((t) => t.pnl < 0).length,
    winRate: trades.length > 0 ? trades.filter((t) => t.pnl > 0).length / trades.length : 0,
    maxDrawdown: maxDrawdown(byExit.map((t) => t.pnl)),
    exitReasonCounts,
  };

  // Strategy baseline drawdown also walks in EXIT-time order (P&L books at exit) — fix #2.
  const stratByExit = input.strategyTrades
    .slice()
    .sort((a, b) => new Date(a.exitTime).getTime() - new Date(b.exitTime).getTime());
  const strategy: StrategySummary = {
    tradeCount: input.strategyTrades.length,
    netPnl: sum(input.strategyTrades.map((t) => t.pnl)),
    wins: input.strategyTrades.filter((t) => t.pnl > 0).length,
    losses: input.strategyTrades.filter((t) => t.pnl < 0).length,
    winRate:
      input.strategyTrades.length > 0
        ? input.strategyTrades.filter((t) => t.pnl > 0).length / input.strategyTrades.length
        : 0,
    maxDrawdown: maxDrawdown(stratByExit.map((t) => t.pnl)),
  };

  return {
    date: input.date,
    symbols: [...input.symbols],
    bastrade,
    strategy,
    shortsDropped: input.shortsDropped,
    deltaNetPnl: bastrade.netPnl - strategy.netPnl,
  };
}

/** Sum a list of numbers. */
function sum(xs: readonly number[]): number {
  return xs.reduce((a, b) => a + b, 0);
}

/**
 * Max drawdown of the cumulative-P&L equity curve: the largest peak-to-trough drop, as a
 * non-negative magnitude. The caller passes P&Ls in EXIT-time order (P&L books at exit).
 */
function maxDrawdown(pnls: readonly number[]): number {
  let cum = 0;
  let peak = 0;
  let maxDd = 0;
  for (const p of pnls) {
    cum += p;
    if (cum > peak) peak = cum;
    const dd = peak - cum;
    if (dd > maxDd) maxDd = dd;
  }
  return maxDd;
}

// ── Renderers ─────────────────────────────────────────────────────────────────────────────

const money = (n: number): string => (n < 0 ? `-₹${Math.abs(n).toFixed(2)}` : `₹${n.toFixed(2)}`);
const pct = (n: number): string => `${(n * 100).toFixed(1)}%`;

/** Render the report as a console-friendly plain-text string. */
export function renderReportConsole(r: BacktestReport): string {
  const L: string[] = [];
  L.push("═══════════════════════════════════════════════════════════════════════");
  L.push(`  BasTrade backtest — ${r.date}   symbols: ${r.symbols.join(", ") || "(none)"}`);
  L.push("═══════════════════════════════════════════════════════════════════════");
  L.push("");
  L.push(`  Long-only: ${r.shortsDropped} SHORT trade(s) dropped (out of v1 scope).`);
  L.push("");

  // Side-by-side headline aggregates.
  L.push("  ── Headline ─────────────────────────────────────────────────────────");
  L.push(pad("", 22) + pad("BasTrade (1%SL/2%TP)", 24) + "Strategy (own exits)");
  L.push(pad("  trades", 22) + pad(String(r.bastrade.taken), 24) + String(r.strategy.tradeCount));
  L.push(pad("  net P&L", 22) + pad(money(r.bastrade.netPnl), 24) + money(r.strategy.netPnl));
  L.push(
    pad("  win-rate", 22) +
      pad(`${pct(r.bastrade.winRate)} (${r.bastrade.wins}W/${r.bastrade.losses}L)`, 24) +
      `${pct(r.strategy.winRate)} (${r.strategy.wins}W/${r.strategy.losses}L)`,
  );
  L.push(pad("  max drawdown", 22) + pad(money(r.bastrade.maxDrawdown), 24) + money(r.strategy.maxDrawdown));
  L.push("");
  L.push(`  BasTrade − Strategy net P&L delta: ${money(r.deltaNetPnl)}`);
  L.push("");

  // BasTrade exit-reason + skip breakdown.
  L.push("  ── BasTrade decisions ───────────────────────────────────────────────");
  L.push(
    `  taken: ${r.bastrade.taken}  ` +
      `(target ${r.bastrade.exitReasonCounts.target}, ` +
      `stop_loss ${r.bastrade.exitReasonCounts.stop_loss}, ` +
      `eod ${r.bastrade.exitReasonCounts.eod})`,
  );
  L.push(`  skipped: ${r.bastrade.skipped}`);
  const reasons = Object.entries(r.bastrade.skipReasonCounts);
  if (reasons.length > 0) {
    for (const [reason, count] of reasons.sort((a, b) => b[1]! - a[1]!)) {
      L.push(`    • ${reason}: ${count}`);
    }
  }
  L.push("");

  // Per-trade rows.
  L.push("  ── BasTrade trades ──────────────────────────────────────────────────");
  if (r.bastrade.trades.length === 0) {
    L.push("  (no trades taken)");
  } else {
    L.push(
      "  " +
        pad("symbol", 12) +
        pad("entry", 12) +
        pad("exit", 12) +
        pad("reason", 12) +
        "P&L",
    );
    for (const t of r.bastrade.trades) {
      L.push(
        "  " +
          pad(t.symbol, 12) +
          pad(t.entryPrice.toFixed(2), 12) +
          pad(t.exitPrice.toFixed(2), 12) +
          pad(t.exitReason, 12) +
          money(t.pnl),
      );
    }
  }
  L.push("");
  L.push("═══════════════════════════════════════════════════════════════════════");
  return L.join("\n");
}

/** Render the report as a Markdown string (the saved artifact). */
export function renderReportMarkdown(r: BacktestReport): string {
  const L: string[] = [];
  L.push(`# BasTrade backtest — ${r.date}`);
  L.push("");
  L.push(`Symbols: ${r.symbols.map((s) => `\`${s}\``).join(", ") || "(none)"}`);
  L.push("");
  L.push(`**Long-only:** ${r.shortsDropped} SHORT trade(s) dropped (out of v1 scope).`);
  L.push("");
  L.push("## Headline — BasTrade vs Strategy");
  L.push("");
  L.push("| Metric | BasTrade (1% SL / 2% TP) | Strategy (own exits) |");
  L.push("| --- | --- | --- |");
  L.push(`| Trades | ${r.bastrade.taken} | ${r.strategy.tradeCount} |`);
  L.push(`| Net P&L | ${money(r.bastrade.netPnl)} | ${money(r.strategy.netPnl)} |`);
  L.push(
    `| Win-rate | ${pct(r.bastrade.winRate)} (${r.bastrade.wins}W/${r.bastrade.losses}L) | ` +
      `${pct(r.strategy.winRate)} (${r.strategy.wins}W/${r.strategy.losses}L) |`,
  );
  L.push(`| Max drawdown | ${money(r.bastrade.maxDrawdown)} | ${money(r.strategy.maxDrawdown)} |`);
  L.push("");
  L.push(`**BasTrade − Strategy net P&L delta:** ${money(r.deltaNetPnl)}`);
  L.push("");
  L.push("## BasTrade decisions");
  L.push("");
  L.push(
    `- Taken: ${r.bastrade.taken} ` +
      `(target ${r.bastrade.exitReasonCounts.target}, ` +
      `stop_loss ${r.bastrade.exitReasonCounts.stop_loss}, eod ${r.bastrade.exitReasonCounts.eod})`,
  );
  L.push(`- Skipped: ${r.bastrade.skipped}`);
  for (const [reason, count] of Object.entries(r.bastrade.skipReasonCounts).sort((a, b) => b[1]! - a[1]!)) {
    L.push(`  - ${reason}: ${count}`);
  }
  L.push("");
  L.push("## BasTrade trades");
  L.push("");
  if (r.bastrade.trades.length === 0) {
    L.push("_(no trades taken)_");
  } else {
    L.push("| Symbol | Entry | Exit | Reason | P&L |");
    L.push("| --- | --- | --- | --- | --- |");
    for (const t of r.bastrade.trades) {
      L.push(
        `| ${t.symbol} | ${t.entryPrice.toFixed(2)} | ${t.exitPrice.toFixed(2)} | ${t.exitReason} | ${money(t.pnl)} |`,
      );
    }
  }
  L.push("");
  return L.join("\n");
}

/** Left-justify-pad a cell to `width` (truncating if longer). */
function pad(s: string, width: number): string {
  if (s.length >= width) return s;
  return s + " ".repeat(width - s.length);
}
