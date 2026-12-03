// Batch B3.4 — Multi-day backtest orchestration (ADDITIVE, read-only; one-off backtest tooling).
//
// The single-day `replay()` (B2) is the BACKTEST adapter around the pure `decide()` engine. A
// DATE-RANGE backtest is just that adapter run once PER TRADING DAY, with FRESH day-state each
// day — capital re-confirmed, daily-loss-halt off, lockout cleared, no overnight positions —
// exactly like the live system (MIS EOD square-off; nothing carries to the next morning). This
// module is the thin orchestrator that:
//   1. groups the parsed entry signals (BUY/SELL) by their IST trading day and keeps only days inside the
//      [from, to] window that have >= 1 signal (no signals → no candle fetch, no replay);
//   2. for each such day, asks the caller (via an injected `getDayCandles`) for that day's
//      candles, builds a FRESH single-day ReplayInput, and runs the UNCHANGED `replay()`;
//   3. merges every day's outcomes into ONE combined ReplayResult so the existing `buildReport`
//      aggregates across the whole window (its drawdown already walks trades in EXIT-time order,
//      and exit timestamps carry the full date, so the cross-day equity curve is correct).
//
// It performs no I/O itself (the runner injects the candle fetch + does the logging) and is not
// wired into the production server. It does NOT touch decide()/replay()/buildReport internals —
// it only orchestrates the per-day loop and concatenates results.

import { replay, type BacktestSignal, type ReplayOutcome, type ReplayResult } from "./replay.ts";
import type { EquityOrderPolicyName } from "../execution/orderPolicy.ts";
import type { Candle } from "../broker/candles.ts";
import type { DayState, Settings, SymbolConfig } from "../engine/types.ts";

/** Outcome of fetching one day's candles for a symbol (lets the runner log+continue on failure). */
export type DayCandleFetch =
  | { ok: true; candles: readonly Candle[] }
  | { ok: false; error: string };

export interface ReplayMultiDayInput {
  /** Inclusive date window, "YYYY-MM-DD" (IST). `from === to` is a single day (back-compat). */
  from: string;
  to: string;
  /** All entry signals (BUY and SELL) across the window (any order); grouped by IST day internally. */
  signals: readonly BacktestSignal[];
  /** Per-symbol config keyed by symbol; a missing entry → symbol_not_allowed in decide(). */
  configsBySymbol: Readonly<Record<string, SymbolConfig>>;
  settings: Settings;
  /** Morning capital re-confirmation (defaults true) — applied FRESH every day. */
  capitalConfirmed?: boolean;
  /**
   * Fetch one day's candles for one symbol. Injected so this module stays pure/testable: the
   * runner wires `fetchDayCandles` (B1) here; tests pass synthetic candles. A failure is
   * reported as `{ ok:false }` and that day's symbol is skipped (logged + counted), never abort.
   */
  getDayCandles: (symbol: string, date: string) => DayCandleFetch | Promise<DayCandleFetch>;
  /** Equity order-type swap — the order types every day's replay models (default limit_sll). */
  orderPolicy?: EquityOrderPolicyName;
  /** limit_sll: the marketable-LIMIT entry buffer, % (default 0.2). */
  entryBufferPct?: number;
}

/** Per-day record so the runner can log what happened and surface candle-fetch failures. */
export interface DayRun {
  date: string;
  /** Symbols that had >= 1 signal that day. */
  symbols: string[];
  /** Signals replayed that day (after dropping symbols whose candle fetch failed). */
  signalCount: number;
  /** Symbols whose candle fetch failed that day (signals for them were skipped). */
  failedSymbols: string[];
  /** This day's own single-day ReplayResult (null if every symbol's fetch failed). */
  result: ReplayResult | null;
}

export interface ReplayMultiDayResult {
  /** A combined ReplayResult (all days' outcomes concatenated) for buildReport. */
  merged: ReplayResult;
  /** Per-day breakdown (ordered chronologically). */
  days: DayRun[];
  /** Days with >= 1 in-window signal that we attempted to replay. */
  tradingDays: number;
  /** Distinct (date, symbol) pairs whose candle fetch failed. */
  candleFetchFailures: { date: string; symbol: string; error: string }[];
}

/**
 * Run the single-day {@link replay} once per in-window trading day with fresh day-state, then
 * merge the days into one {@link ReplayResult}. See the module header for the contract.
 */
export async function replayMultiDay(input: ReplayMultiDayInput): Promise<ReplayMultiDayResult> {
  // Group signals by IST trading day, keep only days inside [from, to] with >= 1 signal.
  const byDay = new Map<string, BacktestSignal[]>();
  for (const s of input.signals) {
    const day = istDateOf(s.barTime);
    if (day < input.from || day > input.to) continue; // out of window
    const bucket = byDay.get(day);
    if (bucket) bucket.push(s);
    else byDay.set(day, [s]);
  }

  const dates = [...byDay.keys()].sort();
  const days: DayRun[] = [];
  const mergedOutcomes: ReplayOutcome[] = [];
  const candleFetchFailures: { date: string; symbol: string; error: string }[] = [];
  let anyHalted = false;
  let lastFinalDay: DayState | null = null;

  for (const date of dates) {
    const daySignals = (byDay.get(date) ?? [])
      .slice()
      .sort((a, b) => new Date(a.barTime).getTime() - new Date(b.barTime).getTime());
    const symbols = [...new Set(daySignals.map((s) => s.symbol))];

    // Fetch each symbol's candles for the day; a failure drops that symbol (log + continue).
    const candlesBySymbol: Record<string, readonly Candle[]> = {};
    const failedSymbols: string[] = [];
    for (const symbol of symbols) {
      const fetched = await input.getDayCandles(symbol, date);
      if (fetched.ok) {
        candlesBySymbol[symbol] = fetched.candles;
      } else {
        failedSymbols.push(symbol);
        candleFetchFailures.push({ date, symbol, error: fetched.error });
      }
    }

    // Replay only the signals whose symbol's candles we have. (A symbol with no candles would
    // fail-safe to outside_price_band anyway, but we'd rather not pollute the skip stats with a
    // fetch failure — so we exclude those signals entirely and surface the failure separately.)
    const replayable = daySignals.filter((s) => candlesBySymbol[s.symbol] !== undefined);

    if (replayable.length === 0) {
      days.push({ date, symbols, signalCount: 0, failedSymbols, result: null });
      continue;
    }

    // FRESH single-day ReplayInput → fresh day-state (capital re-confirmed, halt off, lockout
    // cleared, no overnight positions). This is what makes each day independent, like live MIS.
    const result = replay({
      date,
      signals: replayable,
      candlesBySymbol,
      configsBySymbol: input.configsBySymbol,
      settings: input.settings,
      capitalConfirmed: input.capitalConfirmed ?? true,
      ...(input.orderPolicy !== undefined ? { orderPolicy: input.orderPolicy } : {}),
      ...(input.entryBufferPct !== undefined ? { entryBufferPct: input.entryBufferPct } : {}),
    });

    mergedOutcomes.push(...result.outcomes);
    anyHalted = anyHalted || result.finalDay.halted;
    lastFinalDay = result.finalDay;
    days.push({ date, symbols, signalCount: replayable.length, failedSymbols, result });
  }

  // A synthetic merged finalDay for buildReport: it reads only `.halted` from finalDay, so we set
  // it to "any day halted" and carry the last day's date for context. The other counters are
  // per-day concepts that don't sum meaningfully across days, so they're left at the last day's
  // values (unused by buildReport) — buildReport derives every cross-day aggregate from outcomes.
  const mergedFinalDay: DayState = lastFinalDay
    ? { ...lastFinalDay, halted: anyHalted }
    : {
        date: input.to,
        realizedPnl: 0,
        deployedCapital: 0,
        tradesCount: 0,
        halted: false,
        capitalConfirmed: input.capitalConfirmed ?? true,
        stoppedOutToday: [],
        paperRealizedPnl: 0,
        paperDeployedCapital: 0,
        paperTradesCount: 0,
        paperHalted: false,
      };

  return {
    merged: { outcomes: mergedOutcomes, finalDay: mergedFinalDay },
    days,
    tradingDays: dates.length,
    candleFetchFailures,
  };
}

/**
 * The IST calendar date ("YYYY-MM-DD") of a signal/trade timestamp — the grouping key for the
 * day loop. Reuses the same parse rules as the replay clock (offset-less → IST; explicit
 * offset/Z/epoch trusted) and projects the absolute instant into Asia/Kolkata, so a signal at
 * "2026-06-12T14:20:00+05:30" groups under "2026-06-12" on any host (incl. the UTC prod host).
 */
export function istDateOf(ts: string): string {
  const d = parseTs(ts);
  const parts = new Intl.DateTimeFormat("en-CA", {
    timeZone: "Asia/Kolkata",
    year: "numeric",
    month: "2-digit",
    day: "2-digit",
  }).formatToParts(d);
  const y = parts.find((p) => p.type === "year")?.value ?? "0000";
  const mo = parts.find((p) => p.type === "month")?.value ?? "01";
  const da = parts.find((p) => p.type === "day")?.value ?? "01";
  return `${y}-${mo}-${da}`;
}

/** IST is UTC+05:30 (no DST). Minutes to subtract from an IST wall-clock to get UTC. */
const IST_OFFSET_MINUTES = 5 * 60 + 30;

/**
 * Parse a broker / trade-list timestamp into a Date — mirrors replay.ts's parseTs (kept local so
 * this module has no dependency on replay internals): numeric epoch-seconds, an ISO string WITH
 * an explicit offset/Z, or an offset-less wall-clock interpreted as IST (NOT the host TZ).
 */
function parseTs(ts: string): Date {
  if (/^\d+$/.test(ts)) return new Date(Number(ts) * 1000);
  if (/[zZ]$|[+-]\d{2}:?\d{2}$|[+-]\d{2}$/.test(ts.trim())) return new Date(ts);
  const m = ts.trim().match(/^(\d{4})-(\d{2})-(\d{2})[ T](\d{2}):(\d{2})(?::(\d{2}))?/);
  if (!m) return new Date(ts);
  const [, y, mo, d, h, mi, s] = m;
  const utcMs = Date.UTC(Number(y), Number(mo) - 1, Number(d), Number(h), Number(mi), s ? Number(s) : 0);
  return new Date(utcMs - IST_OFFSET_MINUTES * 60_000);
}
