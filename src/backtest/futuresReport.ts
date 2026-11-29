// Wave 2 F5 — the futures backtest report (pure aggregates + console / markdown renderers).
//
// Separate from report.ts so the equity report stays byte-identical. Per the "results include the
// exact config" rule, every rendering ends with an "Exact test setup" section listing every
// setting the run used (built by futuresRun.ts:futuresSetupLines).
//
// Costs are a reporting overlay (the dated futures schedule in costs.ts, on each leg's own date);
// they never feed a decision, exactly as in the equity backtest.

import { tradeCost, type FuturesCostBreakdown } from "./costs.ts";
import { DATA_SOURCE_LABEL, type FutDataSource, type FutExitReason, type FutTrade, type FuturesReplayResult } from "./futuresReplay.ts";
import type { ParseFuturesTradeListResult } from "./futuresIngest.ts";
import type { EngineSettings, SkipReason, SymbolConfig } from "../engine/types.ts";
import { strictHhmm } from "../engine/futures.ts";

export interface FuturesReportTradeRow extends FutTrade {
  entryDate: string;
  exitDate: string;
  cost: number;
  netPnl: number;
  /** False when a leg's date precedes every researched cost schedule. */
  costCovered: boolean;
}

export interface FutSideStats {
  trades: number;
  wins: number;
  losses: number;
  breakeven: number;
  winRate: number;
  points: number;
  grossPnl: number;
  costs: number;
  netPnl: number;
}

export interface FuturesReportDay {
  date: string;
  label: string;
  sources: { contract: string; source: FutDataSource; note?: string }[];
  dataGaps: { contract: string; error: string }[];
  signals: number;
  carriedIn: number;
  carriedOut: number;
  realizedPnl: number;
  halted: boolean;
}

export interface FuturesReport {
  title: string;
  trades: FuturesReportTradeRow[];
  taken: number;
  skipped: number;
  noData: { symbol: string; barTime: string; error: string }[];
  skipReasonCounts: Partial<Record<SkipReason, number>>;
  exitReasonCounts: Record<FutExitReason, number>;
  bySide: { long: FutSideStats; short: FutSideStats; total: FutSideStats };
  maxDrawdownGross: number;
  maxDrawdownNet: number;
  /** Largest Σ margin held at one time. */
  peakMargin: number;
  maxRiskAtStop: number;
  nightsCarried: number;
  gapExits: number;
  /** Largest overnight open against a position, in points (0 if none). */
  worstAdverseGap: number;
  openAtEnd: number;
  days: FuturesReportDay[];
  approximateDays: number;
  costsUncovered: number;
  strategy: {
    trades: number;
    netPnl: number;
    long: { trades: number; netPnl: number };
    short: { trades: number; netPnl: number };
    qtyUnit: string | null;
    unitHint: string | null;
    inconsistentQty: number;
  };
  notConfigured: boolean;
  missingSettings: string[];
  warnings: string[];
  setup: [string, string][];
}

export interface BuildFuturesReportInput {
  replay: FuturesReplayResult;
  ingest?: Pick<ParseFuturesTradeListResult, "futuresTrades" | "qtyUnit" | "unitHint" | "inconsistentQty">;
  setup: [string, string][];
  title: string;
  config: SymbolConfig;
  settings: EngineSettings;
  /** Run-level warnings (futuresRun.ts:futuresRunWarnings), shown as banners. */
  warnings?: readonly string[];
}

const EXIT_REASONS: readonly FutExitReason[] = [
  "target",
  "stop_loss",
  "gap_stop",
  "gap_target",
  "eod",
  "roll_close",
  "expiry_close",
  "end_of_window",
];

const pos = (v: unknown) => typeof v === "number" && Number.isFinite(v) && v > 0;
const nonNeg = (v: unknown) => typeof v === "number" && Number.isFinite(v) && v >= 0;

/**
 * Which futures settings / symbol fields stop the engine from trading (its
 * `futures_not_configured` gate, src/engine/futures.ts:futuresConfigured), by name.
 */
export function missingFuturesSettings(cfg: SymbolConfig, s: EngineSettings): string[] {
  const out: string[] = [];
  if (!pos(s.futLeverageCap)) out.push("futLeverageCap");
  if (!pos(s.maxRiskPerTrade)) out.push("maxRiskPerTrade");
  if (!pos(s.futMarginBudget)) out.push("futMarginBudget");
  if (strictHhmm(s.futLastEntry) === null) out.push("futLastEntry");
  if (strictHhmm(s.futExpiryCutoff) === null) out.push("futExpiryCutoff");
  if (s.futMarginMaxAgeS !== undefined && !pos(s.futMarginMaxAgeS)) out.push("futMarginMaxAgeS");
  if (s.futMaxBasisPct !== undefined && !pos(s.futMaxBasisPct)) out.push("futMaxBasisPct");
  const mode = s.riskBudgetMode ?? "daily";
  if (mode !== "daily" && mode !== "off") out.push("riskBudgetMode");
  if (mode === "daily" && !pos(s.maxDailyLoss)) out.push("maxDailyLoss (> 0 while riskBudgetMode is daily)");
  if (cfg.product !== "MIS" && cfg.product !== "NRML") out.push("product (MIS | NRML)");
  if (cfg.product === "NRML") {
    if (!nonNeg(s.futCarryMarginBufferPct)) out.push("futCarryMarginBufferPct (NRML)");
    if (!nonNeg(s.futOvernightGapPct)) out.push("futOvernightGapPct (NRML)");
  }
  if (!(pos(cfg.lots) && Number.isInteger(cfg.lots))) out.push("lots");
  if (cfg.bandRef === undefined) out.push("bandRef");
  return out;
}

const IST_MS = 330 * 60_000;
/** Epoch ms of a trade timestamp: epoch seconds, ISO with an offset, or offset-less IST. */
function toMs(ts: string): number {
  if (/^\d+$/.test(ts)) return Number(ts) * 1000;
  return new Date(/[zZ]$|[+-]\d{2}:?\d{2}$/.test(ts) ? ts : `${ts.replace(" ", "T")}+05:30`).getTime();
}
function istDate(ts: string): string {
  return new Date(toMs(ts) + IST_MS).toISOString().slice(0, 10);
}

function sideStats(rows: readonly FuturesReportTradeRow[]): FutSideStats {
  const sum = (f: (r: FuturesReportTradeRow) => number) => rows.reduce((a, r) => a + f(r), 0);
  const wins = rows.filter((r) => r.pnl > 0).length;
  const grossPnl = sum((r) => r.pnl);
  const costs = sum((r) => r.cost);
  return {
    trades: rows.length,
    wins,
    losses: rows.filter((r) => r.pnl < 0).length,
    breakeven: rows.filter((r) => r.pnl === 0).length,
    winRate: rows.length > 0 ? wins / rows.length : 0,
    points: sum((r) => r.points),
    grossPnl,
    costs,
    netPnl: grossPnl - costs,
  };
}

function maxDrawdown(pnls: readonly number[]): number {
  let cum = 0;
  let peak = 0;
  let dd = 0;
  for (const p of pnls) {
    cum += p;
    peak = Math.max(peak, cum);
    dd = Math.max(dd, peak - cum);
  }
  return dd;
}

export function buildFuturesReport(input: BuildFuturesReportInput): FuturesReport {
  const r = input.replay;
  const trades: FuturesReportTradeRow[] = r.trades.map((t) => {
    const entryDate = istDate(t.entryTime);
    const exitDate = istDate(t.exitTime);
    const c = tradeCost("FUT", t.side, t.entryPrice, t.exitPrice, t.units, { entry: entryDate, exit: exitDate }) as FuturesCostBreakdown;
    return { ...t, entryDate, exitDate, cost: c.total, netPnl: t.pnl - c.total, costCovered: c.covered };
  });

  const skipReasonCounts: Partial<Record<SkipReason, number>> = {};
  const noData: FuturesReport["noData"] = [];
  let skipped = 0;
  for (const o of r.outcomes) {
    if (o.kind === "skip" && o.decision.type === "SKIP") {
      skipped += 1;
      skipReasonCounts[o.decision.reason] = (skipReasonCounts[o.decision.reason] ?? 0) + 1;
    } else if (o.kind === "no_data") {
      noData.push({ symbol: o.symbol, barTime: o.barTime, error: o.error });
    }
  }
  const exitReasonCounts = Object.fromEntries(EXIT_REASONS.map((k) => [k, 0])) as Record<FutExitReason, number>;
  for (const t of trades) exitReasonCounts[t.exitReason] += 1;

  const ms = toMs;
  const byExit = trades.slice().sort((a, b) => ms(a.exitTime) - ms(b.exitTime));

  // Peak concurrent margin: exits at a minute are booked before entries at the same minute.
  const events = trades.flatMap((t) => [
    { at: ms(t.entryTime), order: 1, d: t.capitalCharge },
    { at: ms(t.exitTime), order: 0, d: -t.capitalCharge },
  ]);
  events.sort((a, b) => a.at - b.at || a.order - b.order);
  let held = 0;
  let peakMargin = 0;
  for (const e of events) {
    held += e.d;
    peakMargin = Math.max(peakMargin, held);
  }

  const days: FuturesReportDay[] = r.days.map((d) => {
    const labels = [...new Set(d.sources.map((x) => DATA_SOURCE_LABEL[x.source]))];
    if (d.dataGaps.length > 0) labels.push(`data gap: ${d.dataGaps.map((g) => g.contract).join(", ")}`);
    return {
      date: d.date,
      label: labels.join(" + ") || "no data",
      sources: d.sources,
      dataGaps: d.dataGaps,
      signals: d.signals,
      carriedIn: d.carriedIn,
      carriedOut: d.carriedOut,
      realizedPnl: d.realizedPnl,
      halted: d.halted,
    };
  });

  const ft = input.ingest?.futuresTrades ?? [];
  const sumPnl = (xs: readonly { pnl: number }[]) => xs.reduce((a, x) => a + x.pnl, 0);
  const longs = ft.filter((t) => t.direction === "long");
  const shorts = ft.filter((t) => t.direction === "short");

  const missing = missingFuturesSettings(input.config, input.settings);
  const reasons = Object.keys(skipReasonCounts);
  const notConfigured = trades.length === 0 && skipped > 0 && reasons.length === 1 && reasons[0] === "futures_not_configured";

  return {
    title: input.title,
    trades,
    taken: trades.length,
    skipped,
    noData,
    skipReasonCounts,
    exitReasonCounts,
    bySide: {
      long: sideStats(trades.filter((t) => t.side === "LONG")),
      short: sideStats(trades.filter((t) => t.side === "SHORT")),
      total: sideStats(trades),
    },
    maxDrawdownGross: maxDrawdown(byExit.map((t) => t.pnl)),
    maxDrawdownNet: maxDrawdown(byExit.map((t) => t.netPnl)),
    peakMargin,
    maxRiskAtStop: trades.reduce((a, t) => Math.max(a, t.riskAtStop), 0),
    nightsCarried: trades.reduce((a, t) => a + t.nightsHeld, 0),
    gapExits: trades.filter((t) => t.exitReason === "gap_stop" || t.exitReason === "gap_target").length,
    worstAdverseGap: trades.reduce((a, t) => Math.max(a, ...t.adverseGaps), 0),
    openAtEnd: r.openAtEnd,
    days,
    approximateDays: days.filter((d) => d.sources.some((x) => x.source === "spot_basis")).length,
    costsUncovered: trades.filter((t) => !t.costCovered).length,
    strategy: {
      trades: ft.length,
      netPnl: sumPnl(ft),
      long: { trades: longs.length, netPnl: sumPnl(longs) },
      short: { trades: shorts.length, netPnl: sumPnl(shorts) },
      qtyUnit: input.ingest?.qtyUnit ?? null,
      unitHint: input.ingest?.unitHint ?? null,
      inconsistentQty: input.ingest?.inconsistentQty ?? 0,
    },
    notConfigured,
    missingSettings: missing,
    warnings: [...(input.warnings ?? [])],
    setup: input.setup,
  };
}

// ── Renderers ───────────────────────────────────────────────────────────────────────────────

const money = (n: number): string => (n < 0 ? `-₹${Math.abs(n).toFixed(2)}` : `₹${n.toFixed(2)}`);
const pctS = (n: number): string => `${(n * 100).toFixed(1)}%`;
const px = (n: number): string => n.toFixed(2);
const hm = (ts: string): string => ts.replace("T", " ").replace(/:00\+05:30$/, "");

/** Banners shown before everything else (most important first). */
function banners(r: FuturesReport): string[] {
  const out: string[] = [];
  if (r.notConfigured) {
    out.push(
      `ALL ${r.skipped} signal(s) SKIPPED: futures_not_configured. The engine trades futures only once every ` +
        `required setting is set. Missing or invalid: ${r.missingSettings.join(", ") || "(see the engine's futuresConfigured)"}.`,
    );
  }
  out.push(...r.warnings);
  if (r.approximateDays > 0) {
    out.push(`${r.approximateDays} day(s) use APPROXIMATE (spot + basis) prices: contract history was unavailable. See "Data source per day".`);
  }
  if (r.openAtEnd > 0) out.push(`${r.openAtEnd} position(s) were still open at the end of the window and are marked to the last close (end_of_window).`);
  if (r.noData.length > 0) out.push(`${r.noData.length} signal(s) not replayed: no candles for the traded contract.`);
  if (r.costsUncovered > 0) out.push(`${r.costsUncovered} trade(s) predate the researched cost schedules; costed at the earliest schedule.`);
  if (r.strategy.qtyUnit && r.strategy.unitHint && r.strategy.unitHint !== "ambiguous" && r.strategy.unitHint !== r.strategy.qtyUnit) {
    out.push(`The TradingView qty column looks like ${r.strategy.unitHint}, but the run was told ${r.strategy.qtyUnit}. Check --qty-unit.`);
  }
  if (r.strategy.inconsistentQty > 0) out.push(`${r.strategy.inconsistentQty} strategy trade(s) have a qty that is not a whole number of lots.`);
  return out;
}

const CAVEATS: readonly string[] = [
  "Costs: Angel One NFO futures schedule, dated (06-futures.md §3: ₹20/order, STT 0.05% sell from 1 Apr 2026, NSE ₹182.99/cr + IPFT, SEBI ₹10/cr, stamp 0.002% buy, GST 18%). Reporting only; decisions use gross, as live.",
  "Slippage is not modelled: entries fill at the signal price or the candle open, exits exactly at the level (gap exits at the open).",
  "A candle spanning both the stop and the target resolves stop-first (pessimistic).",
  "Carry-forward: protection lapses overnight; at the next open a gap through the stop exits at the open (gap_stop, counts for the lockout), through the target at the open (gap_target).",
  "Daily-loss halt and lockout reset per IST day; a carried position's overnight MTM does NOT count toward the halt (trader decision pending, 07 §5 item 9).",
  "Rollover: close-at-cutoff only (no automatic roll). Roll and expiry closes fill at the open of the first candle at the cut-off.",
  "On the roll day the old-month NRML position stays open until the cut-off, so a next-month entry before the cut-off SKIPs position_exists (one position per underlying).",
  "APPROXIMATE (spot + basis) days: fill, exits and band share one synthetic series. The basis is calibrated from the day's first contract-chart signal (signal price − spot); otherwise the modelled basis is used.",
  "Holidays: the backtest uses the built-in NSE calendar, but the LIVE contract resolver still counts weekdays only until R3's calendar lands, so around a holiday the live roll day can differ by one day.",
  "Strategy baseline = TradingView's own net P&L, not re-costed; not apples-to-apples.",
];

export function renderFuturesReportMarkdown(r: FuturesReport): string {
  const L: string[] = [];
  L.push(`# BasTrade futures backtest — ${r.title}`);
  L.push("");
  for (const b of banners(r)) L.push(`> **${b}**`, "");
  const t = r.bySide.total;
  L.push("## Headline");
  L.push("");
  L.push("| Metric | BasTrade | Strategy (TradingView) |");
  L.push("| --- | --- | --- |");
  L.push(`| Trades | ${r.taken} (skipped ${r.skipped}) | ${r.strategy.trades} |`);
  L.push(`| Points | ${t.points.toFixed(1)} | — |`);
  L.push(`| Gross P&L | ${money(t.grossPnl)} | ${money(r.strategy.netPnl)} (TV net, not re-costed) |`);
  L.push(`| Costs | ${money(t.costs)} | — |`);
  L.push(`| **Net P&L** | **${money(t.netPnl)}** | — |`);
  L.push(`| Win rate (gross) | ${pctS(t.winRate)} (${t.wins}W/${t.losses}L/${t.breakeven}BE) | — |`);
  L.push(`| Max drawdown (gross / net) | ${money(r.maxDrawdownGross)} / ${money(r.maxDrawdownNet)} | — |`);
  L.push(`| Peak margin used | ${money(r.peakMargin)} | — |`);
  L.push(`| Max risk at stop (one trade) | ${money(r.maxRiskAtStop)} | — |`);
  L.push(`| Nights carried / gap exits | ${r.nightsCarried} / ${r.gapExits} | — |`);
  L.push(`| Worst adverse overnight gap | ${r.worstAdverseGap.toFixed(1)} pts | — |`);
  L.push("");
  L.push("## By side");
  L.push("");
  L.push("| Side | Trades | Win rate | Points | Gross | Costs | Net | Strategy trades | Strategy net (TV) |");
  L.push("| --- | --- | --- | --- | --- | --- | --- | --- | --- |");
  const st = r.strategy;
  for (const [label, s, sv] of [
    ["Long", r.bySide.long, st.long],
    ["Short", r.bySide.short, st.short],
    ["Total", r.bySide.total, { trades: st.trades, netPnl: st.netPnl }],
  ] as const) {
    L.push(`| ${label} | ${s.trades} | ${pctS(s.winRate)} | ${s.points.toFixed(1)} | ${money(s.grossPnl)} | ${money(s.costs)} | ${money(s.netPnl)} | ${sv.trades} | ${money(sv.netPnl)} |`);
  }
  L.push("");
  L.push("## Exits and skips");
  L.push("");
  L.push(`- Exits: ${EXIT_REASONS.filter((k) => r.exitReasonCounts[k] > 0).map((k) => `${k} ${r.exitReasonCounts[k]}`).join(", ") || "none"}`);
  L.push(`- Skipped: ${r.skipped}`);
  for (const [k, v] of Object.entries(r.skipReasonCounts).sort((a, b) => b[1]! - a[1]!)) L.push(`  - ${k}: ${v}`);
  for (const n of r.noData) L.push(`- Not replayed (no data): ${n.barTime} — ${n.error}`);
  L.push("");
  L.push("## Trades");
  L.push("");
  if (r.trades.length === 0) {
    L.push("_(no trades taken)_");
  } else {
    L.push("| Entry | Exit | Contract | Side | Hold | Lots | Lot size | Units | Entry px | Exit px | Reason | Points | ₹/pt | Gross | Cost | Net | Margin | Risk at stop | Days held | Source |");
    L.push("| --- | --- | --- | --- | --- | --- | --- | --- | --- | --- | --- | --- | --- | --- | --- | --- | --- | --- | --- | --- |");
    for (const x of r.trades) {
      const src = x.entrySource === x.exitSource ? DATA_SOURCE_LABEL[x.entrySource] : `${DATA_SOURCE_LABEL[x.entrySource]} → ${DATA_SOURCE_LABEL[x.exitSource]}`;
      L.push(
        `| ${hm(x.entryTime)} | ${hm(x.exitTime)} | ${x.contract} | ${x.side} | ${x.product} | ${x.lots} | ${x.lotSize} | ${x.units} | ` +
          `${px(x.entryPrice)}${x.fillFrom === "contract_candle" ? "*" : ""} | ${px(x.exitPrice)} | ${x.exitReason} | ${x.points.toFixed(1)} | ${x.rupeesPerPoint} | ` +
          `${money(x.pnl)} | ${money(x.cost)} | ${money(x.netPnl)} | ${money(x.capitalCharge)} | ${money(x.riskAtStop)} | ${x.daysHeld} | ${src} |`,
      );
    }
    L.push("");
    L.push("\\* entry filled from the traded contract's candle (spot-chart alert, or a roll-window entry on the next month).");
  }
  L.push("");
  L.push("## Data source per day");
  L.push("");
  L.push("| Date | Source | Contracts | Signals | Carried in → out | Day P&L (realised) | Halted |");
  L.push("| --- | --- | --- | --- | --- | --- | --- |");
  for (const d of r.days) {
    const contracts = d.sources.map((x) => x.contract).concat(d.dataGaps.map((g) => `${g.contract} (none)`)).join(", ");
    L.push(`| ${d.date} | ${d.label} | ${contracts} | ${d.signals} | ${d.carriedIn} → ${d.carriedOut} | ${money(d.realizedPnl)} | ${d.halted ? "yes" : "no"} |`);
  }
  const notes = [...new Set(r.days.flatMap((d) => d.sources.flatMap((x) => (x.note ? [x.note] : []))))];
  for (const n of notes) L.push("", `_${n}_`);
  L.push("");
  L.push(`## Strategy baseline (TradingView, qty unit: ${st.qtyUnit ?? "n/a"})`);
  L.push("");
  L.push(`- Trades: ${st.trades} (long ${st.long.trades}, short ${st.short.trades}); TV net P&L ${money(st.netPnl)}.`);
  if (st.unitHint) L.push(`- The qty column reads like: ${st.unitHint}.`);
  L.push("");
  L.push("## Exact test setup");
  L.push("");
  L.push("| Setting | Value |");
  L.push("| --- | --- |");
  for (const [k, v] of r.setup) L.push(`| ${k} | ${v} |`);
  L.push("");
  L.push("## Read this");
  L.push("");
  for (const c of CAVEATS) L.push(`- ${c}`);
  L.push("");
  return L.join("\n");
}

const pad = (s: string, w: number) => (s.length >= w ? s : s + " ".repeat(w - s.length));

export function renderFuturesReportConsole(r: FuturesReport): string {
  const L: string[] = [];
  const bar = "═".repeat(72);
  L.push(bar, `  BasTrade futures backtest — ${r.title}`, bar, "");
  for (const b of banners(r)) L.push(`  !! ${b}`);
  if (banners(r).length > 0) L.push("");
  const t = r.bySide.total;
  L.push(`  trades ${r.taken} (skipped ${r.skipped}) · points ${t.points.toFixed(1)} · gross ${money(t.grossPnl)} · costs ${money(t.costs)} · net ${money(t.netPnl)}`);
  L.push(`  win rate ${pctS(t.winRate)} · max DD ${money(r.maxDrawdownGross)} gross / ${money(r.maxDrawdownNet)} net`);
  L.push(`  peak margin ${money(r.peakMargin)} · max risk at stop ${money(r.maxRiskAtStop)} · nights carried ${r.nightsCarried} · gap exits ${r.gapExits}`);
  L.push(`  strategy (TV, qty unit ${r.strategy.qtyUnit ?? "n/a"}): ${r.strategy.trades} trades, net ${money(r.strategy.netPnl)}`);
  L.push("");
  L.push("  " + pad("side", 7) + pad("trades", 8) + pad("gross", 14) + pad("costs", 12) + "net");
  for (const [label, s] of [["Long", r.bySide.long], ["Short", r.bySide.short], ["Total", r.bySide.total]] as const) {
    L.push("  " + pad(label, 7) + pad(String(s.trades), 8) + pad(money(s.grossPnl), 14) + pad(money(s.costs), 12) + money(s.netPnl));
  }
  L.push("");
  L.push(`  exits: ${EXIT_REASONS.filter((k) => r.exitReasonCounts[k] > 0).map((k) => `${k} ${r.exitReasonCounts[k]}`).join(", ") || "none"}`);
  for (const [k, v] of Object.entries(r.skipReasonCounts)) L.push(`  skip ${k}: ${v}`);
  L.push("");
  for (const x of r.trades) {
    L.push(
      "  " +
        pad(hm(x.entryTime), 17) +
        pad(x.contract, 17) +
        pad(x.side, 6) +
        pad(`${x.lots}x${x.lotSize}`, 7) +
        pad(px(x.entryPrice), 10) +
        pad(px(x.exitPrice), 10) +
        pad(x.exitReason, 14) +
        pad(`${x.points.toFixed(1)}pt`, 10) +
        pad(money(x.netPnl), 14) +
        (x.entrySource === x.exitSource
          ? DATA_SOURCE_LABEL[x.entrySource]
          : `${DATA_SOURCE_LABEL[x.entrySource]} → ${DATA_SOURCE_LABEL[x.exitSource]}`),
    );
  }
  L.push("");
  L.push("  data source per day:");
  for (const d of r.days) L.push(`    ${d.date}: ${d.label}`);
  L.push("");
  L.push("  Exact test setup:");
  for (const [k, v] of r.setup) L.push(`    ${pad(k, 26)} ${v}`);
  L.push("", bar);
  return L.join("\n");
}
