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
//   • the strategy's own aggregates SIDE BY SIDE,
//   • Batch B: a LONG vs SHORT vs TOTAL split (trades, win rate, gross, costs, net) for
//     BasTrade and the strategy baseline, and a line counting trades a side filter excluded.

import type { ReplayResult, TradeOutcome } from "./replay.ts";
import type { StrategyTrade } from "./ingest.ts";
import type { PositionSide, SkipReason } from "../engine/types.ts";
import { tradeCost } from "./costs.ts";
import type { SideFilter } from "./ingest.ts";

/** A flattened per-trade row for the report table. */
export interface ReportTradeRow {
  symbol: string;
  /** Batch B — LONG or SHORT. */
  side: PositionSide;
  entryTime: string;
  entryPrice: number;
  exitTime: string;
  exitPrice: number;
  exitReason: "target" | "stop_loss" | "eod";
  qty: number;
  /** GROSS (idealised / pre-cost) realized P&L for this trade. */
  pnl: number;
  /** Realistic Angel One intraday round-trip cost overlaid on this trade (₹). */
  cost: number;
  /** Net realized P&L for this trade = gross pnl − cost. */
  netPnl: number;
}

/** Batch B — one side's (or the combined) BasTrade aggregate. */
export interface SideStats {
  trades: number;
  wins: number; // gross pnl > 0
  losses: number; // gross pnl < 0
  breakeven: number;
  winRate: number; // gross wins / trades (0 when none)
  grossPnl: number;
  costs: number;
  netPnl: number; // grossPnl − costs
  netWins: number; // trades whose gross pnl clears their own cost
  netWinRate: number;
}

/** Batch B — the strategy baseline per direction (TradingView's own net P&L, not re-costed). */
export interface StrategySideStats {
  trades: number;
  netPnl: number;
  wins: number;
  losses: number;
  breakeven: number;
  winRate: number;
}

/** BasTrade's simulated performance for the day. */
export interface BastradeSummary {
  taken: number;
  skipped: number;
  skipReasonCounts: Partial<Record<SkipReason, number>>;
  trades: ReportTradeRow[];
  netPnl: number; // GROSS (idealised / pre-cost) realized P&L — sum of trade gross pnls
  wins: number; // gross pnl > 0
  losses: number; // gross pnl < 0
  breakeven: number; // pnl == 0 (e.g. a flat EOD square-off); wins+losses+breakeven == taken
  winRate: number; // gross wins / taken (0 when no trades)
  // ── Cost overlay (reporting-only; never fed back into any decision) ──────────────────────
  /** Sum of every taken trade's realistic Angel One intraday round-trip cost (₹). */
  totalCosts: number;
  /** Net P&L after costs = netPnl (gross) − totalCosts. */
  netPnlAfterCosts: number;
  /** Net wins: trades whose GROSS pnl exceeds their OWN cost (tiny gross wins flip to losers). */
  netWins: number;
  /** Net win-rate = netWins / taken (0 when no trades). */
  netWinRate: number;
  maxDrawdown: number; // peak-to-trough of the realized-P&L equity curve (exit-time order, >= 0)
  exitReasonCounts: Record<"target" | "stop_loss" | "eod", number>;
  /** Whether the daily-loss halt fired during the replay (mirrors the live gauntlet rule). */
  halted: boolean;
  /** Batch B — long / short / total split. */
  bySide: { long: SideStats; short: SideStats; total: SideStats };
  /** Equity order-type swap — limit_sll entries that missed (only when the run stated its order model). */
  unfilled?: number;
}

/**
 * Equity order-type swap — the order types the replay modelled and the settings that matter (the
 * trader-results rule: every results doc states the exact config). Stated only when the run passes it.
 */
export type OrderModel =
  | { name: "limit_sll"; entryBufferPct: number; exitBufferPct: number; stopLimitGapPct: number; entryTtlS: number }
  | { name: "market_slm" };

/** The strategy's own long-trade baseline. */
export interface StrategySummary {
  tradeCount: number;
  netPnl: number;
  wins: number;
  losses: number;
  breakeven: number;
  winRate: number;
  maxDrawdown: number;
  /** Batch B — the baseline split by direction. */
  bySide: { long: StrategySideStats; short: StrategySideStats };
}

export interface BacktestReport {
  date: string;
  symbols: string[];
  bastrade: BastradeSummary;
  strategy: StrategySummary;
  shortsDropped: number;
  /** A compact note describing BasTrade-vs-strategy delta (net P&L). */
  deltaNetPnl: number; // bastrade.netPnl - strategy.netPnl
  /** The daily-loss halt limit (₹) the replay ran under (locked v1 rule); 0 = no halt. */
  maxDailyLoss: number;
  /** Batch B — which directions were replayed (the ingest side filter). */
  sides: SideFilter;
  /**
   * R3b — the MIS square-off time the replay used (IST "HH:MM"); absent = the pre-R3b 15:15
   * (tradingEnd). Present only when the run passed it, so older pinned outputs stay byte-identical.
   */
  squareOffTime?: string;
  /** R3b — the equity last-entry time the replay used, when set. */
  lastEntryTime?: string;
  /** Equity order-type swap — the order types modelled (present only when the run passed it). */
  orderModel?: OrderModel;
}

export interface BuildReportInput {
  replay: ReplayResult;
  strategyTrades: readonly StrategyTrade[];
  shortsDropped: number;
  date: string;
  symbols: readonly string[];
  /** The daily-loss halt limit (₹) the replay ran under. Defaults to 0 (no halt) if omitted. */
  maxDailyLoss?: number;
  /** Batch B — which directions were replayed; defaults to "both". Display only. */
  sides?: SideFilter;
  /** R3b — the square-off / last-entry times the replay used (stated in every rendering). */
  squareOffTime?: string;
  lastEntryTime?: string;
  /** Equity order-type swap — the order types the replay modelled (stated in every rendering). */
  orderModel?: OrderModel;
}

/** Aggregate a ReplayResult + strategy baseline into a structured {@link BacktestReport}. */
export function buildReport(input: BuildReportInput): BacktestReport {
  const trades: ReportTradeRow[] = [];
  const skipReasonCounts: Partial<Record<SkipReason, number>> = {};
  const exitReasonCounts = { target: 0, stop_loss: 0, eod: 0 };

  for (const o of input.replay.outcomes) {
    if (o.kind === "trade") {
      const t = o as TradeOutcome;
      const side: PositionSide = t.side ?? "LONG";
      // Cost overlay (reporting-only): LONG buys at entry / sells at exit; SHORT sells at entry /
      // buys back at exit — tradeCost puts STT and stamp duty on the right legs. We only
      // annotate the already-simulated trade, never re-decide.
      const cost = tradeCost(side, t.entryPrice, t.exitPrice, t.qty).total;
      trades.push({
        symbol: t.symbol,
        side,
        entryTime: t.entryTime,
        entryPrice: t.entryPrice,
        exitTime: t.exitTime,
        exitPrice: t.exitPrice,
        exitReason: t.exitReason,
        qty: t.qty,
        pnl: t.pnl,
        cost,
        netPnl: t.pnl - cost,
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

  const totalCosts = sum(trades.map((t) => t.cost));
  const grossNetPnl = sum(trades.map((t) => t.pnl));
  // A trade is a NET win only if its GROSS pnl clears its OWN round-trip cost (== netPnl > 0).
  const netWins = trades.filter((t) => t.netPnl > 0).length;
  const bastrade: BastradeSummary = {
    taken: trades.length,
    skipped: input.replay.outcomes.filter((o) => o.kind === "skip").length,
    skipReasonCounts,
    trades,
    netPnl: grossNetPnl,
    wins: trades.filter((t) => t.pnl > 0).length,
    losses: trades.filter((t) => t.pnl < 0).length,
    breakeven: trades.filter((t) => t.pnl === 0).length,
    winRate: trades.length > 0 ? trades.filter((t) => t.pnl > 0).length / trades.length : 0,
    totalCosts,
    netPnlAfterCosts: grossNetPnl - totalCosts,
    netWins,
    netWinRate: trades.length > 0 ? netWins / trades.length : 0,
    maxDrawdown: maxDrawdown(byExit.map((t) => t.pnl)),
    exitReasonCounts,
    halted: input.replay.finalDay.halted,
    bySide: {
      long: sideStats(trades.filter((t) => t.side === "LONG")),
      short: sideStats(trades.filter((t) => t.side === "SHORT")),
      total: sideStats(trades),
    },
    ...(input.orderModel !== undefined ? { unfilled: input.replay.outcomes.filter((o) => o.kind === "unfilled").length } : {}),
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
    breakeven: input.strategyTrades.filter((t) => t.pnl === 0).length,
    winRate:
      input.strategyTrades.length > 0
        ? input.strategyTrades.filter((t) => t.pnl > 0).length / input.strategyTrades.length
        : 0,
    maxDrawdown: maxDrawdown(stratByExit.map((t) => t.pnl)),
    bySide: {
      long: strategySideStats(input.strategyTrades.filter((t) => t.direction === "long")),
      short: strategySideStats(input.strategyTrades.filter((t) => t.direction === "short")),
    },
  };

  return {
    date: input.date,
    symbols: [...input.symbols],
    bastrade,
    strategy,
    shortsDropped: input.shortsDropped,
    deltaNetPnl: bastrade.netPnl - strategy.netPnl,
    maxDailyLoss: input.maxDailyLoss ?? 0,
    sides: input.sides ?? "both",
    ...(input.squareOffTime !== undefined ? { squareOffTime: input.squareOffTime } : {}),
    ...(input.orderModel !== undefined ? { orderModel: { ...input.orderModel } } : {}),
    ...(input.lastEntryTime !== undefined ? { lastEntryTime: input.lastEntryTime } : {}),
  };
}

/** Batch B — aggregate a set of BasTrade trade rows (one side, or all). */
function sideStats(rows: readonly ReportTradeRow[]): SideStats {
  const grossPnl = sum(rows.map((t) => t.pnl));
  const costs = sum(rows.map((t) => t.cost));
  const wins = rows.filter((t) => t.pnl > 0).length;
  const netWins = rows.filter((t) => t.netPnl > 0).length;
  return {
    trades: rows.length,
    wins,
    losses: rows.filter((t) => t.pnl < 0).length,
    breakeven: rows.filter((t) => t.pnl === 0).length,
    winRate: rows.length > 0 ? wins / rows.length : 0,
    grossPnl,
    costs,
    netPnl: grossPnl - costs,
    netWins,
    netWinRate: rows.length > 0 ? netWins / rows.length : 0,
  };
}

/** Batch B — aggregate a set of strategy round-trips (one direction). */
function strategySideStats(rows: readonly StrategyTrade[]): StrategySideStats {
  const wins = rows.filter((t) => t.pnl > 0).length;
  return {
    trades: rows.length,
    netPnl: sum(rows.map((t) => t.pnl)),
    wins,
    losses: rows.filter((t) => t.pnl < 0).length,
    breakeven: rows.filter((t) => t.pnl === 0).length,
    winRate: rows.length > 0 ? wins / rows.length : 0,
  };
}

/** Human label for the replayed directions. */
function sidesLabel(sides: SideFilter): string {
  return sides === "both" ? "long + short" : sides === "long" ? "long only" : "short only";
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

/** "2W/1L/0BE" win/loss/breakeven tally so wins + losses + breakeven == taken (fix #6). */
const wlbe = (s: { wins: number; losses: number; breakeven: number }): string =>
  `${s.wins}W/${s.losses}L/${s.breakeven}BE`;

/** Render the report as a console-friendly plain-text string. */
export function renderReportConsole(r: BacktestReport): string {
  const L: string[] = [];
  L.push("═══════════════════════════════════════════════════════════════════════");
  L.push(`  BasTrade backtest — ${r.date}   symbols: ${r.symbols.join(", ") || "(none)"}`);
  L.push("═══════════════════════════════════════════════════════════════════════");
  L.push("");
  L.push(`  Sides replayed: ${sidesLabel(r.sides)}.`);
  if (r.shortsDropped > 0) {
    L.push(`  ${r.shortsDropped} SHORT trade(s) excluded by the side filter.`);
  }
  for (const line of orderModelLines(r)) L.push(`  ${line}`);
  L.push("");

  // Side-by-side headline aggregates. The BasTrade side shows GROSS (idealised / pre-cost) AND
  // net (after realistic Angel One intraday costs). The strategy side is TradingView's own Net
  // P&L — costs unknown; NOT re-costed (some KK round-trips are positional, a different schedule).
  L.push("  ── Headline ─────────────────────────────────────────────────────────");
  L.push(pad("", 24) + pad("BasTrade (1%SL/2%TP)", 24) + "Strategy (own exits)");
  L.push(pad("  trades", 24) + pad(String(r.bastrade.taken), 24) + String(r.strategy.tradeCount));
  L.push(
    pad("  gross P&L (pre-cost)", 24) +
      pad(money(r.bastrade.netPnl), 24) +
      `${money(r.strategy.netPnl)}  (as TV reports; not re-costed)`,
  );
  L.push(pad("  total costs", 24) + pad(money(r.bastrade.totalCosts), 24) + "—");
  L.push(pad("  net P&L (after costs)", 24) + pad(money(r.bastrade.netPnlAfterCosts), 24) + "—");
  L.push(
    pad("  win-rate (gross)", 24) +
      pad(`${pct(r.bastrade.winRate)} (${wlbe(r.bastrade)})`, 24) +
      `${pct(r.strategy.winRate)} (${wlbe(r.strategy)})`,
  );
  L.push(
    pad("  net win-rate", 24) +
      pad(`${pct(r.bastrade.netWinRate)} (${r.bastrade.netWins}/${r.bastrade.taken})`, 24) +
      "—",
  );
  L.push(pad("  max drawdown", 24) + pad(money(r.bastrade.maxDrawdown), 24) + money(r.strategy.maxDrawdown));
  L.push("");
  L.push(`  BasTrade − Strategy net P&L delta (gross): ${money(r.deltaNetPnl)}`);
  L.push(
    `  Daily-loss halt: ${r.maxDailyLoss > 0 ? `limit ${money(r.maxDailyLoss)}` : "disabled"}` +
      ` — ${r.bastrade.halted ? "FIRED (subsequent entries blocked)" : "not triggered"}`,
  );
  L.push("");

  // Batch B — long vs short vs total.
  L.push("  ── By side ──────────────────────────────────────────────────────────");
  L.push(
    "  " +
      pad("", 8) +
      pad("trades", 8) +
      pad("win-rate", 10) +
      pad("gross P&L", 14) +
      pad("costs", 12) +
      pad("net P&L", 14) +
      "strategy (trades / TV net)",
  );
  for (const [label, b, st] of sideRows(r)) {
    L.push(
      "  " +
        pad(label, 8) +
        pad(String(b.trades), 8) +
        pad(pct(b.winRate), 10) +
        pad(money(b.grossPnl), 14) +
        pad(money(b.costs), 12) +
        pad(money(b.netPnl), 14) +
        `${st.trades} / ${money(st.netPnl)}`,
    );
  }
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
        pad("side", 7) +
        pad("entry", 12) +
        pad("exit", 12) +
        pad("reason", 12) +
        pad("gross P&L", 14) +
        pad("cost", 12) +
        "net P&L",
    );
    for (const t of r.bastrade.trades) {
      L.push(
        "  " +
          pad(t.symbol, 12) +
          pad(t.side, 7) +
          pad(t.entryPrice.toFixed(2), 12) +
          pad(t.exitPrice.toFixed(2), 12) +
          pad(t.exitReason, 12) +
          pad(money(t.pnl), 14) +
          pad(money(t.cost), 12) +
          money(t.netPnl),
      );
    }
  }
  L.push("");

  // Honesty caveat + assumptions (fixes #3 / #5).
  L.push("  ── Read this ────────────────────────────────────────────────────────");
  for (const line of caveatLines(r)) L.push(`  ${line}`);
  L.push("");
  L.push("═══════════════════════════════════════════════════════════════════════");
  return L.join("\n");
}

/**
 * Honesty caveat + assumptions, shared by the console and markdown renderers so the disclosure
 * never drifts between them.
 *   • #3 — BasTrade fills are frictionless (entry at the reference price, exits exactly at the
 *          SL/target level), while the strategy baseline uses TradingView's Net P&L (which may
 *          include commission/slippage). The comparison is therefore NOT apples-to-apples.
 *   • #5 — Deterministic same-minute ordering: an exit due at minute T is booked BEFORE a signal
 *          at minute T (so caps/halt/lockout fire correctly relative to later same-minute signals).
 *   • Intrabar straddles resolve conservatively as stop-loss-first; timestamps are IST-normalized.
 */
const CAVEAT_LINES: readonly string[] = [
  "Costs: the BasTrade side now shows GROSS (idealised / pre-cost) AND net P&L after a realistic",
  "Angel One equity-INTRADAY (MIS) cost overlay (brokerage, STT, NSE txn, SEBI, stamp, GST —",
  "source: angelone.in/exchange-transaction-charges, June 2026). Costs are REPORTING-ONLY: they",
  "do NOT feed the daily-loss halt, lockout, or any decision (the live engine halts on GROSS, so",
  "the replay does too). SLIPPAGE remains UN-MODELLED — fills are still assumed exactly at the",
  "reference / SL / target level, so net P&L is still an optimistic estimate on that axis.",
  "NOT apples-to-apples vs the strategy: the strategy baseline is TradingView's own reported Net",
  "P&L (costs unknown; NOT re-costed — some KK round-trips are positional, a different schedule),",
  "so the BasTrade-vs-strategy comparison is directional, not a like-for-like P&L.",
  "Assumptions: timestamps normalized to IST (+05:30); a single candle straddling both levels",
  "resolves conservatively as stop-loss-first (for longs AND shorts); shorts mirror longs (stop",
  "above / target below the fill; STT on the short's entry sell, stamp on its buy-back); same-",
  "minute ordering is deterministic — an exit",
  "due at minute T is booked before a signal at minute T (so caps/halt/lockout fire correctly",
  "relative to later same-minute signals); EOD square-off at 15:15 IST.",
];

/**
 * Equity order-type swap — the "Order types modelled" lines (and the unfilled count), or none when the
 * run did not state its model (a pre-swap run: its bytes stay identical).
 */
function orderModelLines(r: BacktestReport): string[] {
  const m = r.orderModel;
  if (m === undefined) return [];
  if (m.name === "market_slm") {
    return [
      "Order types modelled: market_slm (legacy) — MARKET entry at the signal price, SL-M stop filled exactly at the stop level (optimistic on a gap), LIMIT target, MARKET square-off at the close.",
    ];
  }
  return [
    `Order types modelled: limit_sll (the live default) — marketable LIMIT entry at the signal price ± ${m.entryBufferPct}% ` +
      `(it MISSES when the next minute never trades inside the limit — 'unfilled'; live, the entry TTL of ${m.entryTtlS} s cancels it), ` +
      `SL-L stop (limit ${m.stopLimitGapPct}% beyond the trigger; a candle that OPENS through the stop exits at that open — live, the exit watchdog reprices it to the market), ` +
      `LIMIT target, LIMIT square-off at the close (its ${m.exitBufferPct}% exit buffer is not visible on 1-minute candles).`,
    `Unfilled entries: ${r.bastrade.unfilled ?? 0}.`,
  ];
}

/**
 * R3b — the caveat with the square-off (and last-entry) time the run actually used. A report
 * without them (a pre-R3b run) keeps the original 15:15 wording byte for byte.
 */
function caveatLines(r: BacktestReport): readonly string[] {
  if (r.squareOffTime === undefined && r.lastEntryTime === undefined) return CAVEAT_LINES;
  const tail = `relative to later same-minute signals); EOD square-off at ${r.squareOffTime ?? "15:15"} IST` +
    (r.lastEntryTime !== undefined ? `; last entry ${r.lastEntryTime} IST.` : ".");
  return [...CAVEAT_LINES.slice(0, -1), tail];
}

/** Render the report as a Markdown string (the saved artifact). */
export function renderReportMarkdown(r: BacktestReport): string {
  const L: string[] = [];
  L.push(`# BasTrade backtest — ${r.date}`);
  L.push("");
  L.push(`Symbols: ${r.symbols.map((s) => `\`${s}\``).join(", ") || "(none)"}`);
  L.push("");
  L.push(`**Sides replayed:** ${sidesLabel(r.sides)}.`);
  const om = orderModelLines(r);
  if (om.length > 0) {
    L.push("");
    const [first, ...rest] = om;
    L.push(`**${first!.slice(0, first!.indexOf(":") + 1)}**${first!.slice(first!.indexOf(":") + 1)}`);
    for (const line of rest) L.push(`- ${line}`);
  }
  if (r.shortsDropped > 0) {
    L.push("");
    L.push(`${r.shortsDropped} SHORT trade(s) excluded by the side filter.`);
  }
  L.push("");
  L.push("## Headline — BasTrade vs Strategy");
  L.push("");
  L.push("| Metric | BasTrade (1% SL / 2% TP) | Strategy (own exits) |");
  L.push("| --- | --- | --- |");
  L.push(`| Trades | ${r.bastrade.taken} | ${r.strategy.tradeCount} |`);
  L.push(
    `| Gross P&L (idealised / pre-cost) | ${money(r.bastrade.netPnl)} | ` +
      `${money(r.strategy.netPnl)} _(as TradingView reports it — costs unknown; not re-costed)_ |`,
  );
  L.push(`| Total costs | ${money(r.bastrade.totalCosts)} | — |`);
  L.push(`| **Net P&L (gross − costs)** | **${money(r.bastrade.netPnlAfterCosts)}** | — |`);
  L.push(
    `| Win-rate (gross) | ${pct(r.bastrade.winRate)} (${wlbe(r.bastrade)}) | ` +
      `${pct(r.strategy.winRate)} (${wlbe(r.strategy)}) |`,
  );
  L.push(`| Net win-rate | ${pct(r.bastrade.netWinRate)} (${r.bastrade.netWins}/${r.bastrade.taken}) | — |`);
  L.push(`| Max drawdown | ${money(r.bastrade.maxDrawdown)} | ${money(r.strategy.maxDrawdown)} |`);
  L.push("");
  L.push(`**BasTrade − Strategy net P&L delta (gross):** ${money(r.deltaNetPnl)}`);
  L.push("");
  L.push(
    `**Daily-loss halt:** ${r.maxDailyLoss > 0 ? `limit ${money(r.maxDailyLoss)}` : "disabled"}` +
      ` — ${r.bastrade.halted ? "FIRED (subsequent entries blocked)" : "not triggered"}`,
  );
  L.push("");
  L.push("> **Read this — NOT apples-to-apples.** " + caveatLines(r).join(" "));
  L.push("");
  L.push("## By side — long vs short");
  L.push("");
  L.push("| Side | Trades | Win-rate (gross) | Gross P&L | Costs | Net P&L | Strategy trades | Strategy net (TV) |");
  L.push("| --- | --- | --- | --- | --- | --- | --- | --- |");
  for (const [label, b, st] of sideRows(r)) {
    L.push(
      `| ${label} | ${b.trades} | ${pct(b.winRate)} | ${money(b.grossPnl)} | ${money(b.costs)} | ` +
        `${money(b.netPnl)} | ${st.trades} | ${money(st.netPnl)} |`,
    );
  }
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
    L.push("| Symbol | Side | Entry | Exit | Reason | Gross P&L | Cost | Net P&L |");
    L.push("| --- | --- | --- | --- | --- | --- | --- | --- |");
    for (const t of r.bastrade.trades) {
      L.push(
        `| ${t.symbol} | ${t.side} | ${t.entryPrice.toFixed(2)} | ${t.exitPrice.toFixed(2)} | ${t.exitReason} | ` +
          `${money(t.pnl)} | ${money(t.cost)} | ${money(t.netPnl)} |`,
      );
    }
  }
  L.push("");
  return L.join("\n");
}

/** The Long / Short / Total rows shared by both renderers (strategy total = long + short). */
function sideRows(r: BacktestReport): [string, SideStats, { trades: number; netPnl: number }][] {
  const sl = r.strategy.bySide.long;
  const ss = r.strategy.bySide.short;
  return [
    ["Long", r.bastrade.bySide.long, sl],
    ["Short", r.bastrade.bySide.short, ss],
    ["Total", r.bastrade.bySide.total, { trades: sl.trades + ss.trades, netPnl: sl.netPnl + ss.netPnl }],
  ];
}

/** Left-justify-pad a cell to `width` (truncating if longer). */
function pad(s: string, width: number): string {
  if (s.length >= width) return s;
  return s + " ".repeat(width - s.length);
}
