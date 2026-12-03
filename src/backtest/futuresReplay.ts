// Wave 2 F5 — the futures backtest: ONE continuous multi-day replay around the pure decide().
//
// The equity backtest (replay.ts + multiday.ts) replays each day with FRESH state and skips days
// with no signals, which is right for MIS equity but cannot carry a position overnight. This module
// is the futures adapter (07 §3.7). It leaves the equity modules untouched and keeps ONE state
// across the window:
//   • Every trading day of [from, to] is visited. A day with open positions fetches their
//     contracts' candles even when it has no signals. A day with neither is skipped (no fetch).
//   • Per IST day the DayState resets: realised P&L 0, daily-loss halt off, lockout cleared,
//     capital re-confirmed. Open positions persist; deployedCapital = Σ their margin charges.
//   • Carried (NRML) positions: protection lapses at the close; at the next day's FIRST candle the
//     open is checked first (07 §3.5 rearmPlan). An open through the stop exits AT THE OPEN
//     (`gap_stop`, a stop for the lockout); an open through the target exits at the open
//     (`gap_target`, no lockout). Otherwise the stop and target are live again for the day.
//   • MIS positions square off at the futSquareOffTime candle's close (`eod`; absent = tradingEnd),
//     as live (R3b); the CLI defaults it to the live 15:10.
//   • Rollover policy `close-at-cutoff` (the default; the trader has not decided the roll rules):
//     on the day the resolver moves new entries to the next month, a position still on the old
//     contract is closed at the first candle at or after `rollCutoff` (`roll_close`, no lockout).
//     On a contract's own expiry day any position on it is closed the same way (`expiry_close`;
//     07 §3.6 safety net, which also catches MIS when rollDays is 0). `auto-roll` is a stub.
//   • Positions still open after the last day are closed at the last known close
//     (`end_of_window`, a mark-to-market, flagged in the report).
//
// Prices:
//   • market.ltp = the TRADED contract's price at the signal minute: the OPEN of the candle at
//     that minute (what a MARKET order meets), else the close of the latest earlier candle. The
//     equity replay uses the close at or before; using the open here avoids a minute of look-ahead.
//   • Fill: signal.price when the alert came from the contract chart (NIFTY1!) AND the traded
//     contract is the front month NIFTY1! shows AND its candles are real (live or recorded).
//     Otherwise the fill is the traded contract's price at the signal minute.
//   • APPROXIMATE (spot + basis) days (review F1): fill, exits and the band must share ONE series,
//     or any basis-model error lands straight in P&L. (b) The day's first contract-chart signal
//     CALIBRATES the front contract's basis: basis = signal.price − spot at that minute, applied to
//     that day's synthetic candles (so the first fill equals the signal price, and every later
//     price on that contract is spot + the same real-anchored basis). (a) Without a calibration
//     point (a spot-chart alert, or a next-month contract inside the roll window) the modelled
//     basis stays, and the fill comes from the synthetic candle too. A series already in use by an
//     open position that day is never re-calibrated.
//   • Band reference: chartContractLtp = the front month's price; underlyingLtp = spot's price.
//   • marginPerLot = marginPct% × lotSize × LTP, stamped fresh (marginAsOf = the signal time).
//   • Exits: protectiveLevels(side, fill, intent.exit, tick) — % or points (F2). One candle that
//     spans both levels resolves stop-first (pessimistic), as in the equity replay.
//
// Ordering: before each signal every open position is walked through the candles at or before the
// signal minute and due exits are booked in exit-time order (ties by entry order), so the caps,
// the halt and the lockout see them, exactly as the equity replay does.
//
// Pure apart from the injected candle fetchers; no clock, no network of its own.

import { lockoutKeyFor } from "../engine/futures.ts";
import { decide } from "../engine/decide.ts";
import { positionSideFor, protectiveLevels, realizedPnl } from "../engine/side.ts";
import type {
  DayState,
  Decision,
  EngineSettings,
  InstrumentContext,
  OpenPosition,
  PositionSide,
  Signal,
  SymbolConfig,
} from "../engine/types.ts";
import type { Candle } from "../broker/candles.ts";
import type { BacktestSignal } from "./replay.ts";
import type { DayCandleFetch } from "./multiday.ts";
import { resolveContract, type BacktestContract } from "./contractResolver.ts";
import { nseHolidays, tradingDaysInRange, type Holidays } from "./futuresCalendar.ts";

// ── Data sources ────────────────────────────────────────────────────────────────────────────

/** Where a (contract, day)'s candles came from. */
export type FutDataSource = "live_contract" | "recorded" | "spot_basis";

export const DATA_SOURCE_LABEL: Record<FutDataSource, string> = {
  live_contract: "live contract",
  recorded: "recorded",
  spot_basis: "APPROXIMATE (spot + basis)",
};

export type ContractDayFetch =
  | {
      ok: true;
      candles: readonly Candle[];
      source: FutDataSource;
      note?: string;
      /** spot_basis only: the raw spot candles, so the replay can calibrate the basis (F5 review F1). */
      spot?: readonly Candle[];
    }
  | { ok: false; error: string };

/**
 * The futures-minus-spot premium model for the spot + basis fallback (06 §6). Both are stated in
 * the report.
 *   • constant: a fixed number of points.
 *   • linear: cost of carry, spot × annualPct% × calendarDaysToExpiry / 365. It decays linearly
 *     to 0 at expiry (06 §5.2: +92 points, 0.36%, with 32 days left on 27 Nov 2026 ≈ 4.1%/year).
 */
export type BasisModel = { mode: "constant"; points: number } | { mode: "linear"; annualPct: number };

export function describeBasis(b: BasisModel): string {
  return b.mode === "constant" ? `constant ${b.points} pts` : `linear carry ${b.annualPct}%/yr to expiry`;
}

/** Basis in points on `date` for a contract expiring `expiry`, at a spot price of `spot`. */
export function basisAt(b: BasisModel, spot: number, date: string, expiry: string): number {
  if (b.mode === "constant") return b.points;
  const days = Math.max(0, (Date.parse(`${expiry}T00:00:00Z`) - Date.parse(`${date}T00:00:00Z`)) / 86_400_000);
  return (spot * (b.annualPct / 100) * days) / 365;
}

function snap(px: number, tick: number): number {
  const dp = (tick.toString().split(".")[1] ?? "").length;
  return Number((Math.round(px / tick) * tick).toFixed(dp));
}

/** Spot candles shifted by a fixed number of points, snapped to the tick. */
export function spotPlusPoints(spot: readonly Candle[], points: number, tick: number): Candle[] {
  return spot.map((c) => ({
    timestamp: c.timestamp,
    open: snap(c.open + points, tick),
    high: snap(c.high + points, tick),
    low: snap(c.low + points, tick),
    close: snap(c.close + points, tick),
    volume: c.volume,
  }));
}

/** Spot candles shifted by the basis (per candle, from its own open), snapped to the tick. */
export function spotPlusBasis(spot: readonly Candle[], b: BasisModel, contract: BacktestContract, date: string): Candle[] {
  return spot.map((c) => {
    const basis = basisAt(b, c.open, date, contract.expiry);
    return {
      timestamp: c.timestamp,
      open: snap(c.open + basis, contract.tickSize),
      high: snap(c.high + basis, contract.tickSize),
      low: snap(c.low + basis, contract.tickSize),
      close: snap(c.close + basis, contract.tickSize),
      volume: c.volume,
    };
  });
}

type Fetch<T> = T | Promise<T>;

export interface CandleSourceOptions {
  /** Angel getCandleData on NFO for a live contract. Never called for a synthetic contract. */
  fetchLive: (c: BacktestContract, date: string) => Fetch<DayCandleFetch>;
  /** Our own recorded candles, if any. */
  fetchRecorded?: (c: BacktestContract, date: string) => Fetch<DayCandleFetch>;
  /** Spot index candles (NSE), for the spot + basis fallback. */
  fetchSpot?: (underlying: string, date: string) => Fetch<DayCandleFetch>;
  /** Absent = no spot + basis fallback. */
  basis?: BasisModel;
}

/** The source chain: live contract → recorded → spot + basis (labelled APPROXIMATE). */
export function makeContractCandleSource(o: CandleSourceOptions) {
  return async (c: BacktestContract, date: string): Promise<ContractDayFetch> => {
    const errors: string[] = [];
    const usable = (f: DayCandleFetch): f is { ok: true; candles: readonly Candle[] } => f.ok && f.candles.length > 0;
    if (!c.synthetic) {
      const live = await o.fetchLive(c, date);
      if (usable(live)) return { ok: true, candles: live.candles, source: "live_contract" };
      errors.push(`live: ${live.ok ? "0 candles" : live.error}`);
    } else {
      errors.push("live: expired contract (no Angel history)");
    }
    if (o.fetchRecorded) {
      const rec = await o.fetchRecorded(c, date);
      if (usable(rec)) return { ok: true, candles: rec.candles, source: "recorded" };
      errors.push(`recorded: ${rec.ok ? "0 candles" : rec.error}`);
    }
    if (o.fetchSpot && o.basis) {
      const spot = await o.fetchSpot(c.underlying, date);
      if (usable(spot)) {
        return {
          ok: true,
          candles: spotPlusBasis(spot.candles, o.basis, c, date),
          source: "spot_basis",
          note: `${DATA_SOURCE_LABEL.spot_basis}: modelled basis, ${describeBasis(o.basis)}`,
          spot: spot.candles,
        };
      }
      errors.push(`spot: ${spot.ok ? "0 candles" : spot.error}`);
    }
    return { ok: false, error: errors.join("; ") };
  };
}

// ── Replay types ────────────────────────────────────────────────────────────────────────────

export type RollPolicy = "close-at-cutoff" | "auto-roll";

export type FutExitReason =
  | "target"
  | "stop_loss"
  | "gap_stop"
  | "gap_target"
  | "eod"
  | "roll_close"
  | "expiry_close"
  | "end_of_window";

export interface FuturesSymbolSetup {
  /** kind FUT, lots, product MIS (intraday) | NRML (carry-forward), exit mode, bandRef. */
  config: SymbolConfig;
  /** Which chart the alert came from: the futures contract (NIFTY1!) or the spot index. */
  signalChart: "contract" | "spot";
}

export interface FuturesReplayInput {
  from: string;
  to: string;
  /** Absent = the built-in NSE calendar (futuresCalendar.ts). */
  holidays?: Holidays;
  signals: readonly BacktestSignal[];
  /** Keyed by the alert symbol (e.g. "NIFTY1!"). A signal for any other symbol → symbol_not_allowed. */
  symbols: Readonly<Record<string, FuturesSymbolSetup>>;
  settings: EngineSettings;
  /** Every contract the window may trade (live master + synthetic), any underlying. */
  contracts: readonly BacktestContract[];
  rollDays: number;
  rollPolicy: RollPolicy;
  /** "HH:MM" IST for roll / expiry closes. Absent = settings.futExpiryCutoff, else "15:00". */
  rollCutoff?: string;
  /** Margin per lot as a % of one lot's notional at the signal LTP. */
  marginPct: number;
  capitalConfirmed?: boolean;
  getContractCandles: (c: BacktestContract, date: string) => Fetch<ContractDayFetch>;
  /** Needed for spot-chart alerts / bandRef spot. */
  getSpotCandles?: (underlying: string, date: string) => Fetch<DayCandleFetch>;
}

export interface FutTrade {
  symbol: string;
  underlying: string;
  contract: string;
  expiry: string;
  side: PositionSide;
  product: SymbolConfig["product"];
  lots: number;
  lotSize: number;
  units: number;
  rupeesPerPoint: number;
  entryTime: string;
  entryPrice: number;
  fillFrom: "signal" | "contract_candle";
  slPrice: number;
  targetPrice: number;
  exitMode: "pct" | "points";
  exitTime: string;
  exitPrice: number;
  exitReason: FutExitReason;
  /** Price move in the position's favour, in points. */
  points: number;
  /** Gross ₹ P&L = points × units. */
  pnl: number;
  /** ₹ margin charged (incl. the carry buffer for NRML). */
  capitalCharge: number;
  /** ₹ at the stop the engine sized against (NRML: incl. the overnight gap allowance). */
  riskAtStop: number;
  /** Trading days from the entry day to the exit day, both inclusive (1 = same day). */
  daysHeld: number;
  /** Nights carried (daysHeld − 1). */
  nightsHeld: number;
  /** Overnight opens against the position, in points (worst first is not implied). */
  adverseGaps: number[];
  entrySource: FutDataSource;
  exitSource: FutDataSource;
  decision: Decision;
}

export type FutOutcome =
  | { kind: "trade"; trade: FutTrade }
  | { kind: "skip"; symbol: string; barTime: string; decision: Decision }
  | { kind: "no_data"; symbol: string; barTime: string; error: string };

export interface FutDayRun {
  date: string;
  signals: number;
  /** One row per (contract) fetched that day. */
  sources: { contract: string; source: FutDataSource; note?: string }[];
  /** Contracts that had no usable candles that day (positions on them simply carried). */
  dataGaps: { contract: string; error: string }[];
  carriedIn: number;
  carriedOut: number;
  realizedPnl: number;
  halted: boolean;
}

export interface FuturesReplayResult {
  outcomes: FutOutcome[];
  trades: FutTrade[];
  days: FutDayRun[];
  /** Positions closed `end_of_window`. */
  openAtEnd: number;
}

// ── Replay ──────────────────────────────────────────────────────────────────────────────────

interface Live {
  seq: number;
  contract: BacktestContract;
  position: OpenPosition;
  trade: FutTrade;
  config: SymbolConfig;
  entryDay: string;
  /** Last day this position's candles were walked (gap check runs on the next day's first candle). */
  lastDay: string;
  lastClose: number;
  lastSource: FutDataSource;
  lastTs: string;
  /** Today's walk cursor into the contract's candles (null = no candles today). */
  cursor: number | null;
  gapChecked: boolean;
}

interface PendingExit {
  live: Live;
  reason: FutExitReason;
  price: number;
  time: string;
  ms: number;
  source: FutDataSource;
}

export async function replayFutures(input: FuturesReplayInput): Promise<FuturesReplayResult> {
  if (input.rollPolicy === "auto-roll") {
    // TODO(F8): automatic rollover — decision pending from the trader (07 §5 items 3–6: the roll day
    // and window, how the stop and target move across the roll, rolling while disarmed or halted,
    // what to do when the new leg fails). Until then the backtest only supports close-at-cutoff.
    throw new Error("rollPolicy auto-roll is not implemented: trader decision pending (07 §5 items 3–6); use close-at-cutoff");
  }
  if (input.rollPolicy !== "close-at-cutoff") throw new Error(`unknown rollPolicy ${String(input.rollPolicy)}`);

  // F3 review HIGH-1 — the live engine refuses NRML futures until F7 (fut_carry_disabled). The
  // backtest MODELS the close lapse and the next-open re-arm itself (07 §3.7), so it always opts in.
  const s = { ...input.settings, futCarryEnabled: true };
  const holidays = input.holidays ?? nseHolidays(); // R3b review L3 — live's merged calendar
  // R3b — MIS futures square off at futSquareOffTime, as live (absent = the pre-R3b tradingEnd).
  const tradingEndMin = hhmmToMinutes(s.futSquareOffTime ?? s.tradingEnd);
  const cutoffMin = hhmmToMinutes(input.rollCutoff ?? s.futExpiryCutoff ?? "15:00");

  // Signals grouped by IST day, inside the window.
  const byDay = new Map<string, BacktestSignal[]>();
  for (const sg of input.signals) {
    const d = istDateOf(parseTs(sg.barTime));
    if (d < input.from || d > input.to) continue;
    (byDay.get(d) ?? byDay.set(d, []).get(d)!).push(sg);
  }
  const days = [...new Set([...tradingDaysInRange(input.from, input.to, holidays), ...byDay.keys()])].sort();

  const outcomes: FutOutcome[] = [];
  const dayRuns: FutDayRun[] = [];
  const open: Live[] = [];
  const seenIdem = new Set<string>();
  let seq = 0;
  let openAtEnd = 0;

  for (const date of days) {
    const daySignals = (byDay.get(date) ?? [])
      .slice()
      .sort((a, b) => parseTs(a.barTime).getTime() - parseTs(b.barTime).getTime());
    if (daySignals.length === 0 && open.length === 0) continue;

    const run: FutDayRun = {
      date,
      signals: daySignals.length,
      sources: [],
      dataGaps: [],
      carriedIn: open.length,
      carriedOut: 0,
      realizedPnl: 0,
      halted: false,
    };
    dayRuns.push(run);

    // Per-day candle cache (contract tradingsymbol → fetch), recording sources once per contract.
    const cache = new Map<string, ContractDayFetch>();
    const candlesOf = async (c: BacktestContract): Promise<ContractDayFetch> => {
      const hit = cache.get(c.tradingsymbol);
      if (hit) return hit;
      const f = await input.getContractCandles(c, date);
      const usable: ContractDayFetch = f.ok && f.candles.length === 0 ? { ok: false, error: "0 candles" } : f;
      cache.set(c.tradingsymbol, usable);
      if (usable.ok) run.sources.push({ contract: c.tradingsymbol, source: usable.source, ...(usable.note ? { note: usable.note } : {}) });
      else run.dataGaps.push({ contract: c.tradingsymbol, error: usable.error });
      return usable;
    };
    // Review F1 — calibrate a spot + basis series from a real NIFTY1! price (once per contract per day).
    const calibrationTried = new Set<string>();
    const calibrate = async (c: BacktestContract, price: number, at: Date): Promise<void> => {
      const f = await candlesOf(c);
      if (!f.ok || f.source !== "spot_basis" || !f.spot || calibrationTried.has(c.tradingsymbol)) return;
      calibrationTried.add(c.tradingsymbol);
      if (open.some((l) => l.contract.tradingsymbol === c.tradingsymbol)) return; // series in use
      const spotPx = priceAt(f.spot, at);
      if (!Number.isFinite(spotPx) || !Number.isFinite(price)) return;
      const basis = price - spotPx;
      const hhmm = new Date(at.getTime() + IST_OFFSET_MINUTES * 60_000).toISOString().slice(11, 16);
      const note =
        `${DATA_SOURCE_LABEL.spot_basis}: basis calibrated from the ${hhmm} signal ` +
        `(${price} − spot ${spotPx} = ${basis.toFixed(1)} pts), held for the day`;
      cache.set(c.tradingsymbol, { ...f, candles: spotPlusPoints(f.spot, basis, c.tickSize), note });
      const row = run.sources.find((x) => x.contract === c.tradingsymbol);
      if (row) row.note = note;
    };
    const spotCache = new Map<string, DayCandleFetch>();
    const spotOf = async (u: string): Promise<DayCandleFetch> => {
      const hit = spotCache.get(u);
      if (hit) return hit;
      const f = input.getSpotCandles ? await input.getSpotCandles(u, date) : ({ ok: false, error: "no spot source" } as const);
      spotCache.set(u, f);
      return f;
    };

    // Fresh DayState; open positions persist and hold their margin.
    const lockout = new Set<string>();
    let day: DayState = {
      date,
      realizedPnl: 0,
      deployedCapital: open.reduce((a, l) => a + (l.position.capitalCharge ?? 0), 0),
      tradesCount: 0,
      halted: false,
      capitalConfirmed: input.capitalConfirmed ?? true,
      stoppedOutToday: [],
      paperRealizedPnl: 0,
      paperDeployedCapital: 0,
      paperTradesCount: 0,
      paperHalted: false,
    };

    // Load today's candles for every carried position; a position with none simply carries.
    for (const l of open) {
      const f = await candlesOf(l.contract);
      l.cursor = f.ok ? 0 : null;
      l.gapChecked = false;
    }

    const dayCandles = (l: Live): readonly Candle[] => {
      const f = cache.get(l.contract.tradingsymbol);
      return f && f.ok ? f.candles : [];
    };

    /** Today's forced-close minute for a position (roll / expiry), or null. */
    const forcedClose = (l: Live): FutExitReason | null => {
      if (l.contract.expiry === date) return "expiry_close";
      if (l.config.product !== "NRML") return null;
      const r = resolveContract(input.contracts.filter((c) => c.underlying === l.contract.underlying), {
        date,
        rollDays: input.rollDays,
        holidays,
      });
      return r && r.traded.tradingsymbol !== l.contract.tradingsymbol ? "roll_close" : null;
    };

    /** The first exit of `l` among today's candles with time ≤ untilMs (null if none). */
    const scan = (l: Live, untilMs: number, endOfDay: boolean): PendingExit | null => {
      if (l.cursor === null) return null;
      const candles = dayCandles(l);
      const src = (cache.get(l.contract.tradingsymbol) as { source: FutDataSource }).source;
      const side = l.trade.side;
      const sl = l.trade.slPrice;
      const tg = l.trade.targetPrice;
      const forced = forcedClose(l);
      const isMis = l.config.product === "MIS";
      const mk = (reason: FutExitReason, price: number, c: Candle): PendingExit => ({
        live: l,
        reason,
        price,
        time: c.timestamp,
        ms: parseTs(c.timestamp).getTime(),
        source: src,
      });
      let lastInSession: Candle | undefined = l.cursor > 0 ? candles[l.cursor - 1] : undefined;
      for (let i = l.cursor; i < candles.length; i++) {
        const c = candles[i]!;
        const ms = parseTs(c.timestamp).getTime();
        if (ms > untilMs) break;
        const min = istMinutesOfDay(new Date(ms));
        if (isMis && min > tradingEndMin) {
          if (lastInSession) return mk("eod", lastInSession.close, lastInSession);
          return mk("eod", c.open, c);
        }
        if (forced && min >= cutoffMin) return mk(forced, c.open, c);
        // Re-arm at the open: a carried position's first candle checks the gap first.
        if (i === 0 && l.entryDay < date && !l.gapChecked) {
          const gapStop = side === "SHORT" ? c.open >= sl : c.open <= sl;
          const gapTarget = side === "SHORT" ? c.open <= tg : c.open >= tg;
          if (gapStop) return mk("gap_stop", c.open, c);
          if (gapTarget) return mk("gap_target", c.open, c);
        }
        const hitsSl = side === "SHORT" ? c.high >= sl : c.low <= sl;
        const hitsTg = side === "SHORT" ? c.low <= tg : c.high >= tg;
        if (hitsSl) return mk("stop_loss", sl, c);
        if (hitsTg) return mk("target", tg, c);
        lastInSession = c;
      }
      if (endOfDay) {
        if (isMis) {
          const last = lastInSession ?? candles[candles.length - 1];
          if (last) return mk("eod", last.close, last);
        } else if (forced) {
          // No candle at or after the cut-off: close at the day's last close.
          const last = candles[candles.length - 1];
          if (last) return mk(forced, last.close, last);
        }
      }
      return null;
    };

    /** Advance every position through candles ≤ untilMs: mark progress, book due exits in time order. */
    const advance = (untilMs: number, endOfDay: boolean): void => {
      const due: PendingExit[] = [];
      for (const l of open) {
        const ex = scan(l, untilMs, endOfDay);
        if (ex) {
          due.push(ex);
          continue;
        }
        // No exit: move the cursor past the walked candles and remember the last price.
        if (l.cursor === null) {
          // An MIS position never carries: with no candles today, square it off at the last known
          // price (a data gap, listed in the day's dataGaps).
          // Likewise a position whose contract expires today (or already has) is never carried
          // past expiry: it closes at the last known price (`expiry_close`).
          const expiring = l.contract.expiry <= date;
          if (endOfDay && (l.config.product === "MIS" || expiring)) {
            const reason: FutExitReason = l.config.product === "MIS" ? "eod" : "expiry_close";
            due.push({ live: l, reason, price: l.lastClose, time: l.lastTs, ms: parseTs(l.lastTs).getTime(), source: l.lastSource });
          }
          continue;
        }
        const candles = dayCandles(l);
        let i = l.cursor;
        while (i < candles.length && parseTs(candles[i]!.timestamp).getTime() <= untilMs) i++;
        if (i > l.cursor) {
          if (l.cursor === 0) l.gapChecked = true;
          const c = candles[i - 1]!;
          l.lastClose = c.close;
          l.lastTs = c.timestamp;
          l.lastSource = (cache.get(l.contract.tradingsymbol) as { source: FutDataSource }).source;
          l.lastDay = date;
        }
        l.cursor = i;
      }
      due.sort((a, b) => a.ms - b.ms || a.live.seq - b.live.seq);
      for (const ex of due) book(ex.live, ex.reason, ex.price, ex.time, ex.source);
    };

    const book = (l: Live, reason: FutExitReason, price: number, time: string, source: FutDataSource): void => {
      const t = l.trade;
      t.exitReason = reason;
      t.exitPrice = price;
      t.exitTime = time;
      t.exitSource = source;
      t.pnl = realizedPnl(t.side, t.entryPrice, price, t.units);
      t.points = t.side === "SHORT" ? t.entryPrice - price : price - t.entryPrice;
      const exitDay = istDateOf(parseTs(time));
      t.daysHeld = tradingDaysInRange(l.entryDay, exitDay, holidays).length || 1;
      t.nightsHeld = t.daysHeld - 1;
      const realized = day.realizedPnl + t.pnl;
      day = {
        ...day,
        realizedPnl: realized,
        deployedCapital: day.deployedCapital - (l.position.capitalCharge ?? 0),
        halted: day.halted || (s.maxDailyLoss > 0 && realized <= -s.maxDailyLoss),
      };
      if (reason === "stop_loss" || reason === "gap_stop") {
        lockout.add(t.symbol);
        lockout.add(lockoutKeyFor(t.underlying)); // L6: lock the underlying too ("FUT:<u>"), so the next contract is locked
      }
      open.splice(open.indexOf(l), 1);
    };

    // Record adverse overnight gaps for carried positions (open vs the previous close).
    for (const l of open) {
      const c = dayCandles(l)[0];
      if (!c || !(l.entryDay < date)) continue;
      const gap = l.trade.side === "SHORT" ? c.open - l.lastClose : l.lastClose - c.open;
      if (gap > 0) l.trade.adverseGaps.push(Number(gap.toFixed(4)));
    }

    for (const bs of daySignals) {
      const now = parseTs(bs.barTime);
      advance(now.getTime(), false);

      const idem = `${bs.symbol}:${bs.action}:${bs.barTime}`;
      if (seenIdem.has(idem)) {
        outcomes.push({ kind: "skip", symbol: bs.symbol, barTime: bs.barTime, decision: { type: "SKIP", reason: "duplicate" } });
        continue;
      }
      seenIdem.add(idem);

      const setup = input.symbols[bs.symbol];
      const signal: Signal = {
        secret: bs.secret,
        symbol: bs.symbol,
        price: bs.price,
        barTime: bs.barTime,
        action: bs.action,
        strategyId: bs.strategyId ?? null,
      };
      day = { ...day, stoppedOutToday: Array.from(lockout) };

      // Unknown symbol, or no contract for the date: decide() still runs (symbol_not_allowed /
      // contract_unresolved), with no candles needed.
      const cfg = setup?.config;
      const underlying = cfg?.underlying ?? cfg?.symbol ?? bs.symbol;
      const resolved = cfg
        ? resolveContract(input.contracts.filter((c) => c.underlying === underlying), { date, rollDays: input.rollDays, holidays })
        : null;
      if (!cfg || !resolved) {
        const decision = decide(signal, { ltp: Number.NaN, now }, cfg, s, positionsOf(open), day);
        outcomes.push({ kind: "skip", symbol: bs.symbol, barTime: bs.barTime, decision });
        continue;
      }

      // A contract-chart alert's price is a real price of the FRONT contract: calibrate first.
      if (setup.signalChart === "contract") await calibrate(resolved.front, bs.price, now);
      const tradedF = await candlesOf(resolved.traded);
      if (!tradedF.ok) {
        outcomes.push({ kind: "no_data", symbol: bs.symbol, barTime: bs.barTime, error: `${resolved.traded.tradingsymbol}: ${tradedF.error}` });
        continue;
      }
      const ltp = priceAt(tradedF.candles, now);
      const sameAsFront = resolved.front.tradingsymbol === resolved.traded.tradingsymbol;
      const frontF = sameAsFront ? tradedF : await candlesOf(resolved.front);
      const chartContractLtp = frontF.ok ? priceAt(frontF.candles, now) : Number.NaN;
      let underlyingLtp = Number.NaN;
      if (setup.signalChart === "spot" || cfg.bandRef === "spot") {
        const sp = await spotOf(underlying);
        if (sp.ok) underlyingLtp = priceAt(sp.candles, now);
      }

      const k = resolved.traded;
      const instrument: InstrumentContext = {
        exchange: "NFO",
        token: k.token,
        kind: "FUT",
        underlying: k.underlying,
        tradingsymbol: k.tradingsymbol,
        expiry: k.expiry,
        lotSize: k.lotSize,
        tickSize: k.tickSize,
        marginPerLot: (input.marginPct / 100) * k.lotSize * ltp,
        marginAsOf: now.getTime(),
        ...(Number.isFinite(underlyingLtp) ? { underlyingLtp } : {}),
        ...(Number.isFinite(chartContractLtp) ? { chartContractLtp } : {}),
      };
      const decision = decide(signal, { ltp, now, instrument }, cfg, s, positionsOf(open), day);
      // v3 EXIT / REVERSE are not replayed (entry signals only): reported as skips, as decided.
      if (decision.type !== "PLACE") {
        outcomes.push({ kind: "skip", symbol: bs.symbol, barTime: bs.barTime, decision });
        continue;
      }

      const order = decision.order;
      const side = positionSideFor(order.side);
      // Never mix the real signal price with synthetic exits (review F1).
      const fromSignal = setup.signalChart === "contract" && sameAsFront && tradedF.source !== "spot_basis";
      const fill = fromSignal ? bs.price : ltp;
      const exit = order.exit ?? { mode: "pct" as const, sl: order.slPct, target: order.targetPct };
      const { slLevel, targetLevel } = protectiveLevels(side, fill, exit, k.tickSize);
      const units = order.qty;
      const position: OpenPosition = {
        symbol: order.symbol,
        qty: units,
        entryPrice: fill,
        slPrice: slLevel,
        targetPrice: targetLevel,
        product: order.product,
        openedAt: now,
        side,
        underlying: k.underlying,
        kind: "FUT",
        lotSize: k.lotSize,
        ...(order.capitalCharge !== undefined ? { capitalCharge: order.capitalCharge } : {}),
        ...(order.riskAtStop !== undefined ? { riskAtStop: order.riskAtStop } : {}),
      };
      day = { ...day, deployedCapital: day.deployedCapital + (order.capitalCharge ?? 0), tradesCount: day.tradesCount + 1 };
      const trade: FutTrade = {
        symbol: order.symbol,
        underlying: k.underlying,
        contract: k.tradingsymbol,
        expiry: k.expiry,
        side,
        product: order.product,
        lots: order.lots ?? units / k.lotSize,
        lotSize: k.lotSize,
        units,
        rupeesPerPoint: units,
        entryTime: bs.barTime,
        entryPrice: fill,
        fillFrom: fromSignal ? "signal" : "contract_candle",
        slPrice: slLevel,
        targetPrice: targetLevel,
        exitMode: exit.mode,
        exitTime: bs.barTime,
        exitPrice: fill,
        exitReason: "end_of_window",
        points: 0,
        pnl: 0,
        capitalCharge: order.capitalCharge ?? 0,
        riskAtStop: order.riskAtStop ?? 0,
        daysHeld: 1,
        nightsHeld: 0,
        adverseGaps: [],
        entrySource: tradedF.source,
        exitSource: tradedF.source,
        decision,
      };
      outcomes.push({ kind: "trade", trade });
      // The entry candle (the signal minute) is eligible to exit, as in the equity replay.
      const entryIdx = tradedF.candles.findIndex((c) => parseTs(c.timestamp).getTime() >= now.getTime());
      open.push({
        seq: seq++,
        contract: k,
        position,
        trade,
        config: cfg,
        entryDay: date,
        lastDay: date,
        lastClose: fill,
        lastSource: tradedF.source,
        lastTs: bs.barTime,
        cursor: entryIdx === -1 ? tradedF.candles.length : entryIdx,
        gapChecked: true,
      });
    }

    // End of the day: MIS squares off, roll / expiry closes happen, NRML walks to the close.
    advance(Number.POSITIVE_INFINITY, true);
    run.carriedOut = open.length;
    run.realizedPnl = day.realizedPnl;
    run.halted = day.halted;
  }

  // Positions still open after the window: mark to the last known close.
  for (const l of open.slice()) {
    const t = l.trade;
    t.exitReason = "end_of_window";
    t.exitPrice = l.lastClose;
    t.exitTime = l.lastTs;
    t.exitSource = l.lastSource;
    t.pnl = realizedPnl(t.side, t.entryPrice, l.lastClose, t.units);
    t.points = t.side === "SHORT" ? t.entryPrice - l.lastClose : l.lastClose - t.entryPrice;
    t.daysHeld = tradingDaysInRange(l.entryDay, l.lastDay, holidays).length || 1;
    t.nightsHeld = t.daysHeld - 1;
    openAtEnd += 1;
  }
  open.length = 0;

  const trades = outcomes.flatMap((o) => (o.kind === "trade" ? [o.trade] : []));
  return { outcomes, trades, days: dayRuns, openAtEnd };
}

function positionsOf(open: readonly Live[]): OpenPosition[] {
  return open.map((l) => l.position);
}

/** Price at the signal minute: the open of the candle AT it, else the close of the latest earlier one. */
function priceAt(candles: readonly Candle[], now: Date): number {
  const t = now.getTime();
  let before: Candle | undefined;
  for (const c of candles) {
    const ct = parseTs(c.timestamp).getTime();
    if (ct === t) return c.open;
    if (ct < t) before = c;
    else break;
  }
  return before ? before.close : Number.NaN;
}

// ── Time helpers (IST; the same rules as replay.ts / multiday.ts) ────────────────────────────

const IST_OFFSET_MINUTES = 5 * 60 + 30;

function parseTs(ts: string): Date {
  if (/^\d+$/.test(ts)) return new Date(Number(ts) * 1000);
  if (/[zZ]$|[+-]\d{2}:?\d{2}$|[+-]\d{2}$/.test(ts.trim())) return new Date(ts);
  const m = ts.trim().match(/^(\d{4})-(\d{2})-(\d{2})[ T](\d{2}):(\d{2})(?::(\d{2}))?/);
  if (!m) return new Date(ts);
  const [, y, mo, d, h, mi, sec] = m;
  return new Date(Date.UTC(Number(y), Number(mo) - 1, Number(d), Number(h), Number(mi), sec ? Number(sec) : 0) - IST_OFFSET_MINUTES * 60_000);
}

function istDateOf(d: Date): string {
  return new Date(d.getTime() + IST_OFFSET_MINUTES * 60_000).toISOString().slice(0, 10);
}

function istMinutesOfDay(d: Date): number {
  const ist = new Date(d.getTime() + IST_OFFSET_MINUTES * 60_000);
  return ist.getUTCHours() * 60 + ist.getUTCMinutes();
}

function hhmmToMinutes(hhmm: string): number {
  const [h = "0", m = "0"] = hhmm.split(":");
  return Number(h) * 60 + Number(m);
}
