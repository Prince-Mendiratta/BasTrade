// MCX M9a — the INTRADAY MCX commodity-futures backtest around the pure decide() (ADDITIVE).
//
// Separate from futuresReplay.ts (NFO) so the NFO and equity pins stay byte-identical. MCX differs
// in three ways that every number below depends on:
//
// 1. The session runs into the evening and its end moves by date. Each date's times are a
//    parameter (`dayTimes`): open, close, Angel's intraday cut-off, and the entry start, last entry
//    and square-off derived from them (the CLI passes M2's mcxDayTimes). Per date the
//    engine settings get tradingStart = entryStart, futLastEntry = lastEntry and futSquareOffTime =
//    squareOffAt, so decide() opens and closes the entry window on MCX time, and MIS positions
//    square off at the close of the squareOffAt candle (the convention of both existing replays),
//    before Angel's cut-off. A date with no session is reported `closed`.
//
// 2. ₹ per point is the commodity's multiplier, not the master lotsize (02 §1.4): GOLDM's lotsize
//    is 100 (grams) but 1 lot moving ₹1 is ₹10. ONE form is used everywhere: rupeesPerPoint = order
//    qty × mcxSpec(u).pointValuePerQtyUnit = lots × (lotSize × per unit) — mcxContracts.ts reads it
//    only through names that keep their meaning across M3a's rename. P&L, risk at the stop, notional,
//    the margin charge and (in the report) costs all use it. The order quantity (lots × lotSize, what
//    Angel's order counts) is reported separately.
//
// 3. ENGINE VIEW (until M1/M4 merge). Today's engine refuses any contract whose exchange is not NFO
//    (contractResolved) and has no multiplier (sizeFutures computes lots × lotSize × price). So the
//    replay presents the MCX contract to decide() in "₹-per-point units": an NFO-shaped FUT snapshot
//    whose lotSize is the ₹ per point per lot. With that, every engine figure is in correct rupees:
//    units = lots × ₹/pt/lot, notional = units × LTP, risk = units × stop distance, the margin
//    plausibility check compares against one lot's real notional, and open positions' notional and
//    risk sum correctly. This is the backtest's private adapter (no order is ever placed). When M1
//    (the multiplier on snapshots) and M4 (contractResolved accepting MCX) land, `engineInstrument`
//    becomes {exchange: "MCX", lotSize: contract.lotSize, pointValue: ₹ per order unit (M1's
//    snapshot meaning), qtyUnit} and nothing else moves.
//
// 4. THE FILL (review HIGH-1). TradingView's continuous 1! rolls by VOLUME, days before expiry
//    (02 §8.5), so an alert's price can be the next month's while the traded contract is still the
//    expiring one (or the reverse). The fill is therefore ALWAYS the traded contract's candle open at
//    the signal minute, never the alert price, and the band compares the alert price with that
//    traded contract (bandRef "traded"; chart_contract is refused: which month the chart showed is
//    unknown until alerts carry syminfo.current_contract). A month spread beyond the band skips
//    outside_price_band, which is the safe side.
//
// Intraday only (MCX carry-forward is out of scope: 03 §7): per IST date the day state is fresh and
// no position survives the date. The market LTP (and the fill) is the traded contract's candle OPEN at
// the signal minute, else the latest earlier close. One candle spanning both levels resolves
// stop-first (pessimistic). Exits are walked only on candles at or after the entry; with none, the
// position squares off at its own entry time and price (review LOW-4).
//
// Pure apart from the injected candle fetcher; no clock, no network of its own.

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
import { brokerQtyOf, makeMcxPicker, rupeesPerPointPerLot, type McxBacktestContract, type ResolvedMcxContract } from "./mcxContracts.ts";
import { mcxSpec, type McxTradingCalendar } from "../market/mcx/index.ts";
import type { DevolvementStatus } from "../util/mcxCalendar.ts";

// ── Types ─────────────────────────────────────────────────────────────────────────────────────

/** Where a (contract, day)'s candles came from. */
export type McxSource = "live_contract" | "recorded";

export const MCX_SOURCE_LABEL: Record<McxSource, string> = {
  live_contract: "live contract (Angel MCX)",
  recorded: "recorded",
};

export type McxContractDayFetch =
  | { ok: true; candles: readonly Candle[]; source: McxSource }
  | { ok: false; error: string };

/** One date's MCX times, IST "HH:MM" (the fields of M2's mcxDayTimes the replay reads). */
export interface McxDayTimes {
  open: string;
  close: string;
  /** Angel's intraday square-off for the date (15 min before the close; 45 on devolvement days). */
  brokerCutoff: string;
  /** First entry. */
  entryStart: string;
  /** Last entry. */
  lastEntry: string;
  /** Our MIS square-off (before brokerCutoff). */
  squareOffAt: string;
  /** M2: every piece of the day's calendar data is published and verified. */
  covered?: boolean;
  /** M2: false when the close comes from an inferred switch. */
  closeVerified?: boolean;
  /** M2: whether the day is an option-devolvement day ("assumed" = unknown, early cut-off used). */
  devolvement?: DevolvementStatus;
}

export interface McxSymbolSetup {
  /** kind FUT, the MCX underlying, lots, product MIS, exit mode, bandRef traded (the only one MCX accepts). */
  config: SymbolConfig;
}

type Fetch<T> = T | Promise<T>;

export interface McxReplayInput {
  from: string;
  to: string;
  signals: readonly BacktestSignal[];
  /** Keyed by the alert symbol (e.g. "CRUDEOIL1!"); any other symbol → symbol_not_allowed. */
  symbols: Readonly<Record<string, McxSymbolSetup>>;
  /** Caps, capital and the futures risk settings; the per-date MCX times are laid over them. */
  settings: EngineSettings;
  /** The date's MCX times, or null when MCX is closed. */
  dayTimes: (date: string) => McxDayTimes | null;
  /** M2's McxCalendar that `dayTimes` came from; M3a's resolver counts its windows on it. */
  calendar: McxTradingCalendar;
  /** Every contract the window may trade (M3a contracts: live master + expired), any underlying. */
  contracts: readonly McxBacktestContract[];
  /** M3a's rollDays: leave a contract this many MCX trading days before its block / expiry. */
  rollDays: number;
  /** M3a's blockDaysBeforeTender (delivery commodities); absent = M3a's default (5). */
  blockDaysBeforeTender?: number;
  /** Absent = makeMcxPicker: M3a's resolveMcxFuture on `calendar`. */
  pick?: (underlying: string, date: string) => ResolvedMcxContract | { error: string };
  /** Margin per lot as a % of one lot's notional (price × ₹ per point per lot). */
  marginPct: number;
  capitalConfirmed?: boolean;
  getContractCandles: (c: McxBacktestContract, date: string) => Fetch<McxContractDayFetch>;
}

export type McxExitReason = "target" | "stop_loss" | "eod";

export interface McxTrade {
  symbol: string;
  exchange: "MCX";
  underlying: string;
  contract: string;
  expiry: string;
  /** True when the traded contract is already the next one (roll window). */
  rolled: boolean;
  side: PositionSide;
  lots: number;
  /** Angel's lotsize: order units per lot. */
  lotSize: number;
  /** What Angel's order `quantity` would carry: lots × lotSize. */
  brokerQty: number;
  /** ₹ per 1.0 move per lot (= lotSize × pointValuePerQtyUnit). */
  pointValuePerLot: number;
  /** mcxSpec: ₹ per 1.0 move per order unit (brokerQty × this = rupeesPerPoint). */
  pointValuePerQtyUnit: number;
  /** ₹ per 1.0 price move for the position: brokerQty × pointValuePerQtyUnit. */
  rupeesPerPoint: number;
  entryTime: string;
  entryPrice: number;
  /** Always the traded contract's candle (review HIGH-1). */
  fillFrom: "contract_candle";
  slPrice: number;
  targetPrice: number;
  exitMode: "pct" | "points";
  exitTime: string;
  exitPrice: number;
  exitReason: McxExitReason;
  /** Price move in the position's favour, in points. */
  points: number;
  /** Gross ₹ P&L = points × rupeesPerPoint. */
  pnl: number;
  /** ₹ notional at the fill: entryPrice × rupeesPerPoint. */
  notional: number;
  /** ₹ margin charged (marginPct% of the notional at the signal LTP). */
  capitalCharge: number;
  /** ₹ at the stop the engine sized against. */
  riskAtStop: number;
  source: McxSource;
  /** The date's square-off time (for the report). */
  squareOffAt: string;
  decision: Decision;
}

export type McxOutcome =
  | { kind: "trade"; trade: McxTrade }
  | { kind: "skip"; symbol: string; barTime: string; decision: Decision; note?: string }
  | { kind: "no_data"; symbol: string; barTime: string; error: string }
  | { kind: "closed"; symbol: string; barTime: string; note: string };

export interface McxDayRun {
  date: string;
  /** The times the date used (null = closed). */
  times: McxDayTimes | null;
  signals: number;
  sources: { contract: string; source: McxSource }[];
  dataGaps: { contract: string; error: string }[];
  realizedPnl: number;
  halted: boolean;
}

export interface McxReplayResult {
  outcomes: McxOutcome[];
  trades: McxTrade[];
  days: McxDayRun[];
}

// ── Replay ────────────────────────────────────────────────────────────────────────────────────

interface Live {
  seq: number;
  trade: McxTrade;
  position: OpenPosition;
  contract: McxBacktestContract;
  /** Index of the next candle to walk. */
  cursor: number;
  /** Index of the first candle at or after the entry (exits never use an earlier one). */
  entryCursor: number;
  lastClose: number;
  lastTs: string;
}

interface PendingExit {
  live: Live;
  reason: McxExitReason;
  price: number;
  time: string;
  ms: number;
}

/**
 * The engine's view of an MCX contract (see the header, point 3): an NFO-shaped FUT snapshot in
 * ₹-per-point units. The one place to change when M1/M4 merge.
 */
function engineInstrument(
  k: McxBacktestContract,
  perLot: number,
  ltp: number,
  now: Date,
  marginPct: number,
): InstrumentContext {
  return {
    exchange: "NFO", // ENGINE VIEW: the live engine accepts only NFO futures until M4.
    token: k.symboltoken,
    kind: "FUT",
    underlying: k.underlying,
    tradingsymbol: k.tradingsymbol,
    expiry: k.expiry,
    lotSize: perLot, // ₹ per 1.0 move per lot: engine "units" are rupees per point
    tickSize: k.tickSize,
    marginPerLot: (marginPct / 100) * perLot * ltp,
    marginAsOf: now.getTime(),
  };
}

export async function replayMcx(input: McxReplayInput): Promise<McxReplayResult> {
  for (const [sym, setup] of Object.entries(input.symbols)) {
    if (setup.config.product !== "MIS") {
      throw new Error(`MCX backtest is intraday (MIS) only: ${sym} has product ${setup.config.product} (MCX carry-forward is out of scope, 03 §7)`);
    }
    if (setup.config.bandRef !== undefined && setup.config.bandRef !== "traded") {
      throw new Error(
        `MCX backtest band reference is traded only: ${sym} has ${setup.config.bandRef} (TradingView's 1! rolls by volume before expiry, so the chart's month is unknown)`,
      );
    }
  }
  const pick =
    input.pick ??
    makeMcxPicker({
      contracts: input.contracts,
      calendar: input.calendar,
      rollDays: input.rollDays,
      ...(input.blockDaysBeforeTender !== undefined ? { blockDaysBeforeTender: input.blockDaysBeforeTender } : {}),
    });

  const byDay = new Map<string, BacktestSignal[]>();
  for (const sg of input.signals) {
    const d = istDateOf(parseTs(sg.barTime));
    if (d < input.from || d > input.to) continue;
    (byDay.get(d) ?? byDay.set(d, []).get(d)!).push(sg);
  }

  const outcomes: McxOutcome[] = [];
  const dayRuns: McxDayRun[] = [];
  const seenIdem = new Set<string>();
  let seq = 0;

  for (const date of [...byDay.keys()].sort()) {
    const daySignals = byDay.get(date)!.slice().sort((a, b) => parseTs(a.barTime).getTime() - parseTs(b.barTime).getTime());
    const times = input.dayTimes(date);
    const run: McxDayRun = { date, times, signals: daySignals.length, sources: [], dataGaps: [], realizedPnl: 0, halted: false };
    dayRuns.push(run);
    if (!times) {
      for (const bs of daySignals) {
        outcomes.push({ kind: "closed", symbol: bs.symbol, barTime: bs.barTime, note: `no MCX session on ${date}` });
      }
      continue;
    }

    // The date's MCX times laid over the settings: decide() opens and closes the entry window on them.
    const s: EngineSettings = {
      ...input.settings,
      tradingStart: times.entryStart,
      tradingEnd: times.squareOffAt,
      futLastEntry: times.lastEntry,
      futExpiryCutoff: times.lastEntry, // no earlier expiry-day cut-off: rollDays ≥ 1 keeps entries off the last day
      futSquareOffTime: times.squareOffAt,
      futCarryEnabled: false,
    };
    const squareOffMin = hhmmToMinutes(times.squareOffAt);

    const cache = new Map<string, McxContractDayFetch>();
    const candlesOf = async (c: McxBacktestContract): Promise<McxContractDayFetch> => {
      const hit = cache.get(c.tradingsymbol);
      if (hit) return hit;
      const f = await input.getContractCandles(c, date);
      const usable: McxContractDayFetch = f.ok && f.candles.length === 0 ? { ok: false, error: "0 candles" } : f;
      cache.set(c.tradingsymbol, usable);
      if (usable.ok) run.sources.push({ contract: c.tradingsymbol, source: usable.source });
      else run.dataGaps.push({ contract: c.tradingsymbol, error: usable.error });
      return usable;
    };
    const dayCandles = (l: Live): readonly Candle[] => {
      const f = cache.get(l.contract.tradingsymbol);
      return f && f.ok ? f.candles : [];
    };

    const lockout = new Set<string>();
    const open: Live[] = [];
    let day: DayState = {
      date,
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

    /** The first exit of `l` among today's candles with time ≤ untilMs (null if none). */
    const scan = (l: Live, untilMs: number, endOfDay: boolean): PendingExit | null => {
      const candles = dayCandles(l);
      const { side, slPrice: sl, targetPrice: tg } = l.trade;
      const mk = (reason: McxExitReason, price: number, c: Candle): PendingExit => ({
        live: l,
        reason,
        price,
        time: c.timestamp,
        ms: parseTs(c.timestamp).getTime(),
      });
      let lastInSession: Candle | undefined = l.cursor > l.entryCursor ? candles[l.cursor - 1] : undefined;
      for (let i = l.cursor; i < candles.length; i++) {
        const c = candles[i]!;
        const ms = parseTs(c.timestamp).getTime();
        if (ms > untilMs) break;
        if (istMinutesOfDay(new Date(ms)) > squareOffMin) {
          return lastInSession ? mk("eod", lastInSession.close, lastInSession) : mk("eod", c.open, c);
        }
        const hitsSl = side === "SHORT" ? c.high >= sl : c.low <= sl;
        const hitsTg = side === "SHORT" ? c.low <= tg : c.high >= tg;
        if (hitsSl) return mk("stop_loss", sl, c);
        if (hitsTg) return mk("target", tg, c);
        lastInSession = c;
      }
      if (endOfDay) {
        // Only a candle at or after the entry can close it (LOW-4); none → its own entry time and price.
        const last = lastInSession;
        if (last) return mk("eod", last.close, last);
        return { live: l, reason: "eod", price: l.lastClose, time: l.lastTs, ms: parseTs(l.lastTs).getTime() };
      }
      return null;
    };

    const book = (l: Live, reason: McxExitReason, price: number, time: string): void => {
      const t = l.trade;
      t.exitReason = reason;
      t.exitPrice = price;
      t.exitTime = time;
      t.points = t.side === "SHORT" ? t.entryPrice - price : price - t.entryPrice;
      t.pnl = realizedPnl(t.side, t.entryPrice, price, t.rupeesPerPoint);
      const realized = day.realizedPnl + t.pnl;
      day = {
        ...day,
        realizedPnl: realized,
        deployedCapital: day.deployedCapital - (l.position.capitalCharge ?? 0),
        halted: day.halted || (s.maxDailyLoss > 0 && realized <= -s.maxDailyLoss),
      };
      if (reason === "stop_loss") {
        lockout.add(t.symbol);
        lockout.add(lockoutKeyFor(t.underlying));
      }
      open.splice(open.indexOf(l), 1);
    };

    /** Walk every open position through candles ≤ untilMs; book due exits in time order. */
    const advance = (untilMs: number, endOfDay: boolean): void => {
      const due: PendingExit[] = [];
      for (const l of open) {
        const ex = scan(l, untilMs, endOfDay);
        if (ex) {
          due.push(ex);
          continue;
        }
        const candles = dayCandles(l);
        let i = l.cursor;
        while (i < candles.length && parseTs(candles[i]!.timestamp).getTime() <= untilMs) i++;
        if (i > l.cursor) {
          l.lastClose = candles[i - 1]!.close;
          l.lastTs = candles[i - 1]!.timestamp;
        }
        l.cursor = i;
      }
      due.sort((a, b) => a.ms - b.ms || a.live.seq - b.live.seq);
      for (const ex of due) book(ex.live, ex.reason, ex.price, ex.time);
    };

    for (const bs of daySignals) {
      const now = parseTs(bs.barTime);
      advance(now.getTime(), false);

      const idem = `${bs.symbol}:${bs.action}:${bs.barTime}`;
      if (seenIdem.has(idem)) {
        outcomes.push({ kind: "skip", symbol: bs.symbol, barTime: bs.barTime, decision: { type: "SKIP", reason: "duplicate" } });
        continue;
      }
      seenIdem.add(idem);

      const signal: Signal = {
        secret: bs.secret,
        symbol: bs.symbol,
        price: bs.price,
        barTime: bs.barTime,
        action: bs.action,
        strategyId: bs.strategyId ?? null,
      };
      day = { ...day, stoppedOutToday: Array.from(lockout) };
      const positions = open.map((l) => l.position);

      const setup = input.symbols[bs.symbol];
      const cfg = setup?.config;
      const underlying = cfg?.underlying ?? cfg?.symbol ?? bs.symbol;
      const resolved = cfg ? pick(underlying, date) : null;
      if (!setup || !cfg || !resolved || "error" in resolved) {
        // Unknown symbol or no tradable contract: decide() still runs (symbol_not_allowed /
        // contract_unresolved), with M3a's reason as the note.
        const decision = decide(signal, { ltp: Number.NaN, now }, cfg, s, positions, day);
        const note = resolved && "error" in resolved ? resolved.error : undefined;
        outcomes.push({ kind: "skip", symbol: bs.symbol, barTime: bs.barTime, decision, ...(note ? { note } : {}) });
        continue;
      }
      const k = resolved.traded;
      const perLot = rupeesPerPointPerLot(k);
      if (perLot === null) {
        outcomes.push({
          kind: "skip",
          symbol: bs.symbol,
          barTime: bs.barTime,
          decision: { type: "SKIP", reason: "contract_unresolved" },
          note: `${k.tradingsymbol}: no usable ₹ per point (lotSize ${k.lotSize}, qtyUnit ${k.qtyUnit}; mcxSpec(${k.underlying}) must agree)`,
        });
        continue;
      }

      const tradedF = await candlesOf(k);
      if (!tradedF.ok) {
        outcomes.push({ kind: "no_data", symbol: bs.symbol, barTime: bs.barTime, error: `${k.tradingsymbol}: ${tradedF.error}` });
        continue;
      }
      const ltp = priceAt(tradedF.candles, now);
      const instrument = engineInstrument(k, perLot, ltp, now, input.marginPct);
      const decision = decide(signal, { ltp, now, instrument }, cfg, s, positions, day);
      // v3 EXIT / REVERSE are not replayed (entry signals only): reported as skips, as decided.
      if (decision.type !== "PLACE") {
        outcomes.push({ kind: "skip", symbol: bs.symbol, barTime: bs.barTime, decision });
        continue;
      }

      const order = decision.order;
      const side = positionSideFor(order.side);
      const fill = ltp; // HIGH-1: the traded contract's candle, never the alert price
      const exit = order.exit ?? { mode: "pct" as const, sl: order.slPct, target: order.targetPct };
      const { slLevel, targetLevel } = protectiveLevels(side, fill, exit, k.tickSize);
      const lots = order.lots ?? cfg.lots ?? 1;
      const rupeesPerPoint = order.qty; // engine units = lots × pointValue (ENGINE VIEW)
      const position: OpenPosition = {
        symbol: order.symbol,
        qty: rupeesPerPoint,
        entryPrice: fill,
        slPrice: slLevel,
        targetPrice: targetLevel,
        product: order.product,
        openedAt: now,
        side,
        underlying: k.underlying,
        kind: "FUT",
        lotSize: perLot,
        ...(order.capitalCharge !== undefined ? { capitalCharge: order.capitalCharge } : {}),
        ...(order.riskAtStop !== undefined ? { riskAtStop: order.riskAtStop } : {}),
      };
      day = { ...day, deployedCapital: day.deployedCapital + (order.capitalCharge ?? 0), tradesCount: day.tradesCount + 1 };
      const trade: McxTrade = {
        symbol: order.symbol,
        exchange: "MCX",
        underlying: k.underlying,
        contract: k.tradingsymbol,
        expiry: k.expiry,
        rolled: resolved.rolled,
        side,
        lots,
        lotSize: k.lotSize,
        brokerQty: brokerQtyOf(k, lots),
        pointValuePerLot: perLot,
        pointValuePerQtyUnit: mcxSpec(k.underlying).pointValuePerQtyUnit,
        rupeesPerPoint,
        entryTime: bs.barTime,
        entryPrice: fill,
        fillFrom: "contract_candle",
        slPrice: slLevel,
        targetPrice: targetLevel,
        exitMode: exit.mode,
        exitTime: bs.barTime,
        exitPrice: fill,
        exitReason: "eod",
        points: 0,
        pnl: 0,
        notional: fill * rupeesPerPoint,
        capitalCharge: order.capitalCharge ?? 0,
        riskAtStop: order.riskAtStop ?? 0,
        source: tradedF.source,
        squareOffAt: times.squareOffAt,
        decision,
      };
      outcomes.push({ kind: "trade", trade });
      // The entry candle (the signal minute) is eligible to exit, as in the other replays.
      const entryIdx = tradedF.candles.findIndex((c) => parseTs(c.timestamp).getTime() >= now.getTime());
      open.push({
        seq: seq++,
        trade,
        position,
        contract: k,
        cursor: entryIdx === -1 ? tradedF.candles.length : entryIdx,
        entryCursor: entryIdx === -1 ? tradedF.candles.length : entryIdx,
        lastClose: fill,
        lastTs: bs.barTime,
      });
    }

    // End of the date: stops and targets until the square-off, then MIS squares off. Nothing carries.
    advance(Number.POSITIVE_INFINITY, true);
    run.realizedPnl = day.realizedPnl;
    run.halted = day.halted;
  }

  const trades = outcomes.flatMap((o) => (o.kind === "trade" ? [o.trade] : []));
  return { outcomes, trades, days: dayRuns };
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

// ── Time helpers (IST; the same rules as futuresReplay.ts) ──────────────────────────────────────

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
