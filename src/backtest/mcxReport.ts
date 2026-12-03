// MCX M9a — the MCX backtest report (pure aggregates + console / markdown renderers).
//
// Separate from report.ts / futuresReport.ts so their pinned outputs stay byte-identical. Per the
// "results include the exact config" rule, every rendering ends with an "Exact test setup" section
// (mcxRun.ts:mcxSetupLines), which states the data source, and the Days table shows each date's
// MCX session, Angel cut-off, square-off and where its candles came from.
//
// Costs are a reporting overlay (mcxCosts.ts, each leg on its own date, on rupees per point); they
// never feed a decision.

import { costsMcx } from "./mcxCosts.ts";
import { MCX_SOURCE_LABEL, type McxDayRun, type McxExitReason, type McxReplayResult, type McxTrade } from "./mcxReplay.ts";
import type { SkipReason } from "../engine/types.ts";

export interface McxReportTradeRow extends McxTrade {
  entryDate: string;
  exitDate: string;
  cost: number;
  netPnl: number;
  /** False when a leg's date precedes every researched MCX cost schedule. */
  costCovered: boolean;
}

export interface McxStats {
  trades: number;
  wins: number;
  losses: number;
  breakeven: number;
  winRate: number;
  grossPnl: number;
  costs: number;
  netPnl: number;
}

/** The TradingView strategy's own result for one symbol (its net P&L, not re-costed). */
export interface McxStrategyBaseline {
  symbol: string;
  trades: number;
  netPnl: number;
}

export interface McxReport {
  title: string;
  trades: McxReportTradeRow[];
  totals: McxStats;
  bySide: { long: McxStats; short: McxStats };
  skipped: number;
  skipReasonCounts: Partial<Record<SkipReason, number>>;
  skipNotes: string[];
  noData: { symbol: string; barTime: string; error: string }[];
  closedSignals: number;
  exitReasonCounts: Record<McxExitReason, number>;
  /** Largest peak-to-trough fall of cumulative net P&L, trades in exit order. */
  maxDrawdownNet: number;
  costsUncovered: number;
  days: McxDayRun[];
  strategy: McxStrategyBaseline[];
  warnings: string[];
  setup: [string, string][];
}

export interface BuildMcxReportInput {
  replay: McxReplayResult;
  setup: [string, string][];
  title: string;
  warnings?: readonly string[];
  strategy?: readonly McxStrategyBaseline[];
}

const IST_MS = 330 * 60_000;
function toMs(ts: string): number {
  if (/^\d+$/.test(ts)) return Number(ts) * 1000;
  if (/[zZ]$|[+-]\d{2}:?\d{2}$|[+-]\d{2}$/.test(ts.trim())) return Date.parse(ts);
  const m = ts.trim().match(/^(\d{4})-(\d{2})-(\d{2})[ T](\d{2}):(\d{2})(?::(\d{2}))?/);
  if (!m) return Date.parse(ts);
  const [, y, mo, d, h, mi, s] = m;
  return Date.UTC(Number(y), Number(mo) - 1, Number(d), Number(h), Number(mi), s ? Number(s) : 0) - IST_MS;
}
const istDate = (ts: string) => new Date(toMs(ts) + IST_MS).toISOString().slice(0, 10);
const hm = (ts: string) => new Date(toMs(ts) + IST_MS).toISOString().slice(11, 16);

function stats(rows: readonly McxReportTradeRow[]): McxStats {
  const wins = rows.filter((r) => r.pnl > 0).length;
  const losses = rows.filter((r) => r.pnl < 0).length;
  const grossPnl = rows.reduce((a, r) => a + r.pnl, 0);
  const costs = rows.reduce((a, r) => a + r.cost, 0);
  return {
    trades: rows.length,
    wins,
    losses,
    breakeven: rows.length - wins - losses,
    winRate: rows.length > 0 ? wins / rows.length : 0,
    grossPnl,
    costs,
    netPnl: grossPnl - costs,
  };
}

export function buildMcxReport(input: BuildMcxReportInput): McxReport {
  const trades: McxReportTradeRow[] = input.replay.trades.map((t) => {
    const entryDate = istDate(t.entryTime);
    const exitDate = istDate(t.exitTime);
    const c = costsMcx({
      side: t.side,
      entryPrice: t.entryPrice,
      exitPrice: t.exitPrice,
      rupeesPerPoint: t.rupeesPerPoint,
      dates: { entry: entryDate, exit: exitDate },
    });
    return { ...t, entryDate, exitDate, cost: c.total, netPnl: t.pnl - c.total, costCovered: c.covered };
  });
  const skipReasonCounts: Partial<Record<SkipReason, number>> = {};
  const skipNotes: string[] = [];
  let skipped = 0;
  let closedSignals = 0;
  const noData: McxReport["noData"] = [];
  for (const o of input.replay.outcomes) {
    if (o.kind === "skip") {
      skipped += 1;
      if (o.decision.type === "SKIP") skipReasonCounts[o.decision.reason] = (skipReasonCounts[o.decision.reason] ?? 0) + 1;
      if (o.note) skipNotes.push(`${o.symbol} ${o.barTime}: ${o.note}`);
    } else if (o.kind === "no_data") noData.push({ symbol: o.symbol, barTime: o.barTime, error: o.error });
    else if (o.kind === "closed") closedSignals += 1;
  }
  const exitReasonCounts: Record<McxExitReason, number> = { target: 0, stop_loss: 0, eod: 0 };
  for (const t of trades) exitReasonCounts[t.exitReason] += 1;
  let cum = 0;
  let peak = 0;
  let maxDrawdownNet = 0;
  for (const t of trades.slice().sort((a, b) => toMs(a.exitTime) - toMs(b.exitTime))) {
    cum += t.netPnl;
    peak = Math.max(peak, cum);
    maxDrawdownNet = Math.max(maxDrawdownNet, peak - cum);
  }
  return {
    title: input.title,
    trades,
    totals: stats(trades),
    bySide: { long: stats(trades.filter((t) => t.side === "LONG")), short: stats(trades.filter((t) => t.side === "SHORT")) },
    skipped,
    skipReasonCounts,
    skipNotes,
    noData,
    closedSignals,
    exitReasonCounts,
    maxDrawdownNet,
    costsUncovered: trades.filter((t) => !t.costCovered).length,
    days: input.replay.days,
    strategy: [...(input.strategy ?? [])],
    warnings: [...(input.warnings ?? [])],
    setup: input.setup,
  };
}

const money = (v: number) => `₹${v.toLocaleString("en-IN", { minimumFractionDigits: 2, maximumFractionDigits: 2 })}`;
const px = (v: number) => (Number.isInteger(v) ? String(v) : v.toFixed(2));
const pctTxt = (v: number) => `${(v * 100).toFixed(1)}%`;

function bannerLines(r: McxReport): string[] {
  const out = [...r.warnings];
  if (r.costsUncovered > 0) out.push(`${r.costsUncovered} trade(s) predate every researched MCX cost schedule: their costs use the earliest one.`);
  if (r.noData.length > 0) out.push(`${r.noData.length} signal(s) had no candles for their contract (listed below): they are not in the totals.`);
  return out;
}

export function renderMcxReportMarkdown(r: McxReport): string {
  const L: string[] = [];
  L.push(`# MCX backtest — ${r.title}`, "");
  for (const w of bannerLines(r)) L.push(`> **Warning:** ${w}`, "");

  L.push("## Summary", "");
  L.push("| | Trades | Wins | Losses | Win rate | Gross | Costs | Net |", "|---|---|---|---|---|---|---|---|");
  for (const [label, st] of [["Long", r.bySide.long], ["Short", r.bySide.short], ["Total", r.totals]] as const) {
    L.push(`| ${label} | ${st.trades} | ${st.wins} | ${st.losses} | ${pctTxt(st.winRate)} | ${money(st.grossPnl)} | ${money(st.costs)} | ${money(st.netPnl)} |`);
  }
  L.push("");
  L.push(`- Max drawdown (net, trades in exit order): ${money(r.maxDrawdownNet)}`);
  L.push(`- Exits: target ${r.exitReasonCounts.target}, stop-loss ${r.exitReasonCounts.stop_loss}, square-off ${r.exitReasonCounts.eod}`);
  const reasons = Object.entries(r.skipReasonCounts).map(([k, v]) => `${k} ${v}`).join(", ");
  L.push(`- Skipped by the engine: ${r.skipped}${reasons ? ` (${reasons})` : ""}; no data: ${r.noData.length}; on closed days: ${r.closedSignals}`);
  L.push("");

  if (r.strategy.length > 0) {
    L.push("## TradingView strategy (baseline)", "", "| Symbol | Trades | Net P&L (TradingView, not re-costed) |", "|---|---|---|");
    for (const s of r.strategy) L.push(`| ${s.symbol} | ${s.trades} | ${money(s.netPnl)} |`);
    L.push("");
  }

  L.push("## Days", "");
  L.push(
    "| Date | Session | Angel cut-off | Entries | Square-off | Covered | Close verified | Devolvement | Signals | Candles | Gaps | Realised | Halted |",
    "|---|---|---|---|---|---|---|---|---|---|---|---|---|",
  );
  const yn = (v: boolean | undefined) => (v === undefined ? "—" : v ? "yes" : "no");
  for (const d of r.days) {
    const t = d.times;
    const sources = d.sources.map((x) => `${x.contract}: ${MCX_SOURCE_LABEL[x.source]}`).join("; ") || "—";
    const gaps = d.dataGaps.map((x) => `${x.contract}: ${x.error}`).join("; ") || "—";
    L.push(
      t
        ? `| ${d.date} | ${t.open}–${t.close} | ${t.brokerCutoff} | ${t.entryStart}–${t.lastEntry} | ${t.squareOffAt} | ` +
            `${yn(t.covered)} | ${yn(t.closeVerified)} | ${t.devolvement ?? "—"} | ${d.signals} | ${sources} | ${gaps} | ${money(d.realizedPnl)} | ${d.halted ? "yes" : "no"} |`
        : `| ${d.date} | closed | — | — | — | — | — | — | ${d.signals} | — | — | — | — |`,
    );
  }
  L.push("");

  L.push("## Trades", "");
  L.push(
    "| # | Date | Symbol | Contract | Side | Lots | Broker qty | ₹/pt | Entry | Fill | Exit | Exit price | Reason | Points | Gross | Cost | Net | Candles |",
    "|---|---|---|---|---|---|---|---|---|---|---|---|---|---|---|---|---|---|",
  );
  r.trades.forEach((x, i) => {
    L.push(
      `| ${i + 1} | ${x.entryDate} | ${x.symbol} | ${x.contract}${x.rolled ? " (rolled)" : ""} | ${x.side} | ${x.lots} | ${x.brokerQty} | ${x.rupeesPerPoint} | ` +
        `${hm(x.entryTime)} | ${px(x.entryPrice)} | ${hm(x.exitTime)} | ${px(x.exitPrice)} | ${x.exitReason} | ` +
        `${x.points.toFixed(2)} | ${money(x.pnl)} | ${money(x.cost)} | ${money(x.netPnl)} | ${MCX_SOURCE_LABEL[x.source]} |`,
    );
  });
  if (r.trades.length === 0) L.push("| — | no trades | | | | | | | | | | | | | | | | |");
  L.push("", "Fills are the traded contract's candle open at the signal minute, never the alert price. (rolled) = not the nearest contract (roll window or Angel's block).", "");

  if (r.noData.length > 0 || r.skipNotes.length > 0) {
    L.push("## Signals without a trade (data / spec)", "");
    for (const n of r.noData) L.push(`- ${n.symbol} ${n.barTime}: no data — ${n.error}`);
    for (const n of r.skipNotes) L.push(`- ${n}`);
    L.push("");
  }

  L.push("## Exact test setup", "", "| Setting | Value |", "|---|---|");
  for (const [k, v] of r.setup) L.push(`| ${k} | ${v.replace(/\|/g, "\\|")} |`);
  L.push("");
  return L.join("\n");
}

export function renderMcxReportConsole(r: McxReport): string {
  const L: string[] = [];
  L.push(`MCX backtest — ${r.title}`);
  for (const w of bannerLines(r)) L.push(`  WARNING: ${w}`);
  const t = r.totals;
  L.push(`  trades ${t.trades} (wins ${t.wins}, losses ${t.losses}, win rate ${pctTxt(t.winRate)})`);
  L.push(`  gross ${money(t.grossPnl)}  costs ${money(t.costs)}  net ${money(t.netPnl)}  max drawdown (net) ${money(r.maxDrawdownNet)}`);
  L.push(`  exits: target ${r.exitReasonCounts.target}, stop-loss ${r.exitReasonCounts.stop_loss}, square-off ${r.exitReasonCounts.eod}`);
  const reasons = Object.entries(r.skipReasonCounts).map(([k, v]) => `${k} ${v}`).join(", ");
  L.push(`  skipped ${r.skipped}${reasons ? ` (${reasons})` : ""}; no data ${r.noData.length}; closed days ${r.closedSignals}`);
  for (const s of r.strategy) L.push(`  strategy (TradingView) ${s.symbol}: ${s.trades} trades, net ${money(s.netPnl)}`);
  L.push("", "Exact test setup:");
  for (const [k, v] of r.setup) L.push(`  ${k}: ${v}`);
  return L.join("\n");
}
