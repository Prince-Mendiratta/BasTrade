// Batch B2 — Replay harness around the pure decide() engine (ADDITIVE, read-only).
//
// "Live trading and backtest replay are two adapters around the same engine" (CLAUDE.md).
// This module is the BACKTEST adapter: given time-ordered entry signals (BUY = open a LONG,
// SELL = open a SHORT, Batch B) + per-symbol 1-minute
// candles + settings + per-symbol config, it reproduces what BasTrade WOULD have done — the
// entries it would take, the skips (with the engine's exact reason), the SL/target/EOD exits
// it would book, and the resulting day-state. It calls the REAL `decide()` UNCHANGED and
// mirrors `src/execution/orderManager.ts` bookkeeping. It performs no I/O and is not wired
// into the production server.
//
// ── Faithful reconstruction of decide()'s arguments (mirrors src/server/webhook.ts) ──────
//   • signal  — a Signal built from the BacktestSignal (secret/symbol/price/barTime/action),
//               so the secret + direction + price-band gates run exactly as in production.
//   • market  — { ltp, now }. The webhook takes LTP from the warm in-memory feed; here we
//               take it from the candle AT (or nearest BEFORE) the signal's barTime, which is
//               the closest faithful stand-in for "the last traded price at signal time" used
//               only by the price-band guard. `now` is the signal's barTime as a Date, so the
//               IST trading-hours gate evaluates against the real signal minute.
//   • config  — the per-symbol SymbolConfig (qty, slPct, targetPct, band, product). Undefined
//               when the symbol is unknown → decide() returns symbol_not_allowed.
//   • settings— the global Settings (capital, max-open, daily-loss, window, kill-switch).
//   • open    — the running open-positions list (one-per-symbol + max-open gates).
//   • day     — the running DayState (date, realizedPnl, deployedCapital, tradesCount, halted,
//               capitalConfirmed, stoppedOutToday lockout set).
//
// ── Mirrored orderManager.ts semantics (the engine is pure; bookkeeping lives here) ──────
// onEntryFilled:   deployedCapital += qty*fill ; tradesCount += 1 ;
//                  LONG  slPrice = fill*(1 - slPct/100) ; targetPrice = fill*(1 + targetPct/100)
//                  SHORT slPrice = fill*(1 + slPct/100) ; targetPrice = fill*(1 - targetPct/100)
//                  (both via src/engine/side.ts — the same helper the order manager uses).
// onProtectiveFilled: pnl = LONG (exit - entry)*qty | SHORT (entry - exit)*qty ; cost = entry*qty ;
//                  deployedCapital -= cost ; realizedPnl += pnl ;
//                  halted ||= (maxDailyLoss > 0 && realizedPnl <= -maxDailyLoss) ;
//                  on a STOP-LOSS exit add the symbol to the day lockout (a TARGET does not).
//
// ── Order types modelled (equity order-type swap, Dec 2026) ──────────────────────────────
// `orderPolicy` (default limit_sll — what production runs) — on 1-minute candles:
//   limit_sll   entry: a marketable LIMIT at the signal price ± entryBufferPct. It fills at the signal
//               price (as MARKET did) unless the NEXT minute never trades inside the limit (BUY: its
//               low above it; SELL: its high below) → an 'unfilled' outcome (live: the entry TTL
//               cancels it) — no trade, no capital, no slot, no lockout. Stop: SL-L — a candle that
//               OPENS through the stop (a gap) exits at that candle's open (the SL-L is left behind; the
//               exit watchdog reprices it to the market); touched intrabar → the stop level. The entry
//               minute's own open predates the entry and is never read as a gap.
//   market_slm  v1, byte for byte: entry at the signal price, stops exactly at the level.
// Target and EOD square-off are the same under both.
//
// We replay on the LIVE lane: decide() reads the live counters (deployedCapital/realizedPnl/
// halted) and the live `stoppedOutToday`, and orderManager's live branch updates those same
// fields. A backtest is conceptually a single-lane live replay, so globalPaperMode SHOULD be
// false in the input. See the WHERE-THE-MIRROR-COULD-DRIFT note at the bottom of the file.

import { decide } from "../engine/decide.ts";
import { positionSideFor, protectiveLevels, realizedPnl } from "../engine/side.ts";
import type {
  Decision,
  DayState,
  MarketContext,
  OpenPosition,
  PositionSide,
  Settings,
  Signal,
  SymbolConfig,
} from "../engine/types.ts";
import type { Candle } from "../broker/candles.ts";
import { DEFAULT_EQUITY_ORDER_POLICY, DEFAULT_EQUITY_ORDER_SETTINGS, type EquityOrderPolicyName } from "../execution/orderPolicy.ts";

/**
 * An entry signal to replay (BUY = open a LONG, SELL = open a SHORT). Mirrors the on-the-wire
 * {@link Signal} minus the runtime LTP — the
 * harness derives the market LTP from candles. `barTime` doubles as the dedup key component
 * AND the virtual clock / candle-lookup key, so it MUST be a parseable timestamp (ISO with an
 * IST offset, matching the candle timestamps, e.g. "2026-05-22T10:00:00+05:30").
 */
export interface BacktestSignal {
  secret: string;
  symbol: string;
  price: number;
  barTime: string;
  action: "BUY" | "SELL";
  strategyId?: string | null;
}

export type ExitReason = "target" | "stop_loss" | "eod";

/** A taken trade: a PLACE that filled and later exited (or squared off at EOD). */
export interface TradeOutcome {
  kind: "trade";
  decision: Decision; // the PLACE decision decide() returned
  symbol: string;
  /** Batch B — LONG (BUY entry) or SHORT (SELL entry). Absent (hand-built outcomes) = LONG. */
  side?: PositionSide;
  qty: number;
  entryTime: string; // signal barTime (MARKET fill on the confirmed bar)
  entryPrice: number; // signal reference price (MARKET fill)
  slPrice: number;
  targetPrice: number;
  exitTime: string; // timestamp of the candle that triggered the exit
  exitPrice: number; // the level filled at (sl/target level) or the EOD close
  exitReason: ExitReason;
  pnl: number;
}

/** A skipped signal: decide() returned SKIP (or it was deduped). */
export interface SkipOutcome {
  kind: "skip";
  decision: Decision; // the SKIP decision (carries the exact reason)
  symbol: string;
  exitReason?: undefined; // present so `outcomes[i].exitReason` is type-safe across the union
}

/**
 * Equity order-type swap — a PLACE whose marketable LIMIT entry never traded inside its limit in the
 * next minute (limit_sll only): live, the entry TTL cancels it ('unfilled'). Holds nothing.
 */
export interface UnfilledOutcome {
  kind: "unfilled";
  decision: Decision; // the PLACE decision decide() returned
  symbol: string;
  side: PositionSide;
  qty: number;
  entryTime: string;
  /** The LIMIT the entry would have rested at (signal price ± the entry buffer, unrounded). */
  limitPrice: number;
  exitReason?: undefined;
}

export type ReplayOutcome = TradeOutcome | SkipOutcome | UnfilledOutcome;

export interface ReplayInput {
  /** Trading day "YYYY-MM-DD" (IST) — seeds the DayState.date. */
  date: string;
  /** Entry signals (BUY/SELL) to replay; processed in the given order (caller sorts chronologically). */
  signals: readonly BacktestSignal[];
  /** Per-symbol 1-minute candles for the day, ascending by time. */
  candlesBySymbol: Readonly<Record<string, readonly Candle[]>>;
  /** Per-symbol config keyed by symbol; a missing entry → symbol_not_allowed. */
  configsBySymbol: Readonly<Record<string, SymbolConfig>>;
  settings: Settings;
  /**
   * Morning capital re-confirmation (gauntlet step 6). Defaults to true for the backtest —
   * the trader confirmed capital that morning; set false to exercise the gate.
   */
  capitalConfirmed?: boolean;
  /** Equity order-type swap — which equity order types to model (default limit_sll, the live default). */
  orderPolicy?: EquityOrderPolicyName;
  /** limit_sll: the marketable-LIMIT entry buffer, % (default DEFAULT_EQUITY_ORDER_SETTINGS.entryBufferPct). */
  entryBufferPct?: number;
}

export interface ReplayResult {
  outcomes: ReplayOutcome[];
  finalDay: DayState;
}

/**
 * Replay entry signals (BUY → LONG, SELL → SHORT) through the real decide() and simulate BasTrade's exits over 1-minute
 * candles. Pure: same input → same output, no I/O.
 */
export function replay(input: ReplayInput): ReplayResult {
  const settings = input.settings;
  const limitSll = (input.orderPolicy ?? DEFAULT_EQUITY_ORDER_POLICY) === "limit_sll";
  const entryBufferPct = input.entryBufferPct ?? DEFAULT_EQUITY_ORDER_SETTINGS.entryBufferPct;
  // R3b — MIS squares off at squareOffTime, as live (absent = the pre-R3b tradingEnd, 15:15).
  const trailingEndMin = hhmmToMinutes(settings.squareOffTime ?? settings.tradingEnd);

  // Running engine inputs, mutated across signals exactly as the live path's repos would be.
  const openPositions: OpenPosition[] = [];
  // Lockout set kept as a Set for O(1) membership; projected to a readonly[] for DayState.
  const lockout = new Set<string>();
  const seenIdemKeys = new Set<string>(); // mirrors idempotencyRepo (symbol+action+barTime)

  let day: DayState = {
    date: input.date,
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

  const outcomes: ReplayOutcome[] = [];

  // A trade whose entry has filled but whose exit (computed up-front) has not yet "fired" on
  // the simulated clock. It occupies its symbol + an open-position slot from entry until exit,
  // mirroring the live system where a position stays open across wall-clock time between the
  // entry fill and the protective fill. We retire these in exit-time order as the clock (the
  // next signal's barTime) advances past each exit — that ordering is what makes the max-open
  // cap, the daily-loss halt, and the lockout fire at the right moment relative to later
  // signals (just as the live order-update stream would interleave fills with new webhooks).
  interface ActiveTrade {
    position: OpenPosition;
    exitMs: number;
    outcomeIndex: number; // slot reserved in `outcomes` at entry, finalised on exit
    exit: ExitResult;
    fill: number;
    qty: number;
    symbol: string;
    side: PositionSide;
  }
  const active: ActiveTrade[] = [];

  // Retire (book the exit of) every active trade whose exit time is <= `untilMs`, in exit-time
  // order. Applies onProtectiveFilled bookkeeping: free capital, book P&L, maybe halt, (SL)
  // lock out, and remove the position from the open list. Ties at the same exit minute are
  // broken by entry order (stable) — deterministic.
  const retireDueExits = (untilMs: number): void => {
    let progressed = true;
    while (progressed) {
      progressed = false;
      // Pick the earliest-exiting active trade that is due.
      let dueIdx = -1;
      for (let i = 0; i < active.length; i++) {
        const a = active[i]!;
        if (a.exitMs <= untilMs && (dueIdx === -1 || a.exitMs < active[dueIdx]!.exitMs)) {
          dueIdx = i;
        }
      }
      if (dueIdx === -1) break;
      const a = active.splice(dueIdx, 1)[0]!;
      bookExit(a);
      progressed = true;
    }
  };

  const bookExit = (a: ActiveTrade): void => {
    const pnl = realizedPnl(a.side, a.fill, a.exit.price, a.qty);
    const cost = a.fill * a.qty;
    const newRealizedPnl = day.realizedPnl + pnl;
    const halted =
      day.halted || (settings.maxDailyLoss > 0 && newRealizedPnl <= -settings.maxDailyLoss);
    day = {
      ...day,
      deployedCapital: day.deployedCapital - cost,
      realizedPnl: newRealizedPnl,
      halted,
    };
    // Remove the now-closed position from the open list.
    const oi = openPositions.indexOf(a.position);
    if (oi >= 0) openPositions.splice(oi, 1);
    // Re-entry lockout — stop-loss exits only (a target/EOD exit may re-enter, §6).
    if (a.exit.reason === "stop_loss") lockout.add(a.symbol);

    const slot = outcomes[a.outcomeIndex] as TradeOutcome;
    slot.exitTime = a.exit.time;
    slot.exitPrice = a.exit.price;
    slot.exitReason = a.exit.reason;
    slot.pnl = pnl;
  };

  for (const bs of input.signals) {
    const now = parseTs(bs.barTime);
    // Advance the simulated clock: any position whose exit already happened by `now` must be
    // booked BEFORE this signal is evaluated, so this signal sees the correct open list / day.
    retireDueExits(now.getTime());

    // ── Idempotency gate (webhook step 3) — symbol+action+barTime, BEFORE decide(). ──
    const idemKey = `${bs.symbol}:${bs.action}:${bs.barTime}`;
    if (seenIdemKeys.has(idemKey)) {
      outcomes.push({
        kind: "skip",
        symbol: bs.symbol,
        decision: { type: "SKIP", reason: "duplicate" },
      });
      continue;
    }
    seenIdemKeys.add(idemKey);

    const signal: Signal = {
      secret: bs.secret,
      symbol: bs.symbol,
      price: bs.price,
      barTime: bs.barTime,
      action: bs.action,
      strategyId: bs.strategyId ?? null,
    };

    const candles = input.candlesBySymbol[bs.symbol] ?? [];
    // Market LTP for the price-band guard = candle AT or nearest BEFORE the signal time
    // (the closest faithful stand-in for the warm-feed LTP at signal time). NaN if none —
    // which makes decide() fail safe to outside_price_band, mirroring the webhook's getLtp
    // catch path.
    const ltp = ltpAt(candles, now);
    const market: MarketContext = { ltp, now };

    // stoppedOutToday is read live from the lockout set, exactly as the webhook assembles it
    // from lockoutRepo.listSymbols.
    day = { ...day, stoppedOutToday: Array.from(lockout) };

    const config = input.configsBySymbol[bs.symbol];
    const decision = decide(signal, market, config, settings, openPositions, day);

    // v3 EXIT / REVERSE decisions are not replayed (this replay has entry signals only and no
    // position ids): reported as skips with the decision as it came back.
    if (decision.type !== "PLACE") {
      outcomes.push({ kind: "skip", symbol: bs.symbol, decision });
      continue;
    }

    // ── PLACE → simulate the fill, pre-compute the exit, and open the position. ──
    const order = decision.order;
    const side = positionSideFor(order.side);
    // limit_sll — the marketable LIMIT entry misses when the next minute never trades inside it.
    if (limitSll) {
      const limitPrice = side === "SHORT" ? bs.price * (1 - entryBufferPct / 100) : bs.price * (1 + entryBufferPct / 100);
      const next = candles.find((k) => parseTs(k.timestamp).getTime() > now.getTime());
      if (next && (side === "SHORT" ? next.high < limitPrice : next.low > limitPrice)) {
        outcomes.push({ kind: "unfilled", decision, symbol: order.symbol, side, qty: order.qty, entryTime: bs.barTime, limitPrice });
        continue;
      }
    }
    const fill = bs.price; // MARKET fill on the confirmed bar = the signal reference price
    const { slLevel: slPrice, targetLevel: targetPrice } = protectiveLevels(
      side,
      fill,
      order.slPct,
      order.targetPct,
    );

    // Mirror onEntryFilled: deploy capital + count the trade, and open the position so the
    // one-per-symbol + max-open gates see it for any later (still-open) signal.
    day = {
      ...day,
      deployedCapital: day.deployedCapital + order.qty * fill,
      tradesCount: day.tradesCount + 1,
    };
    const position: OpenPosition = {
      symbol: order.symbol,
      qty: order.qty,
      entryPrice: fill,
      slPrice,
      targetPrice,
      product: order.product,
      openedAt: now,
      side,
    };
    openPositions.push(position);

    // Walk candles to the first level touched (or EOD square-off). The exit is deterministic
    // from the candles, so we compute it now and BOOK it later when the clock reaches it.
    const exit = walkToExit(candles, now, side, slPrice, targetPrice, trailingEndMin, fill, limitSll);

    // Reserve this trade's outcome slot (exit fields filled in at booking time).
    const outcomeIndex = outcomes.length;
    outcomes.push({
      kind: "trade",
      decision,
      symbol: order.symbol,
      side,
      qty: order.qty,
      entryTime: bs.barTime,
      entryPrice: fill,
      slPrice,
      targetPrice,
      exitTime: exit.time,
      exitPrice: exit.price,
      exitReason: exit.reason,
      pnl: 0,
    });
    active.push({
      position,
      exitMs: parseTs(exit.time).getTime(),
      outcomeIndex,
      exit,
      fill,
      qty: order.qty,
      symbol: order.symbol,
      side,
    });
  }

  // End of the day: book every still-open position's exit (EOD square-off already encoded in
  // each `exit`), in exit-time order.
  retireDueExits(Number.POSITIVE_INFINITY);

  // Final day-state carries the assembled lockout set.
  const finalDay: DayState = { ...day, stoppedOutToday: Array.from(lockout) };
  return { outcomes, finalDay };
}

interface ExitResult {
  reason: ExitReason;
  price: number;
  time: string;
}

/**
 * Walk the candles strictly AFTER the entry minute, plus the entry candle itself, to the
 * FIRST level touched. Returns the exit level/reason/time; on no hit before trading_end,
 * squares off at the last in-session candle's close (EOD).
 *
 * ── Intrabar tie-break (DOCUMENTED ASSUMPTION) ──────────────────────────────────────────
 * When a single 1-minute candle's [low, high] spans BOTH the stop-loss and the target, we
 * cannot know the intrabar order of ticks, so we resolve CONSERVATIVELY as **stop-loss
 * first** (the worse outcome, for either side). This understates wins and overstates losses in
 * the rare straddle case — deliberately pessimistic so the backtest never flatters the system.
 *
 * Side mirror (Batch B): a LONG's stop is hit when the candle LOW reaches it and its target
 * when the HIGH does; a SHORT's stop (above the fill) is hit when the HIGH reaches it and its
 * target (below the fill) when the LOW does. The EOD square-off (sell-out for a long, buy-back
 * for a short) is at the last in-session close either way.
 *
 * The entry candle (the bar at the signal minute) IS eligible to exit: a MARKET fill on that
 * bar can still hit a protective level later within the same minute.
 */
function walkToExit(
  candles: readonly Candle[],
  entryTime: Date,
  side: PositionSide,
  slPrice: number,
  targetPrice: number,
  tradingEndMin: number,
  entryFill: number,
  /** limit_sll — a candle (after the entry minute) that OPENS through the stop exits at its open. */
  gapAware = false,
): ExitResult {
  const entryMs = entryTime.getTime();
  let lastInSession: Candle | undefined;

  for (const c of candles) {
    const ct = parseTs(c.timestamp);
    // Only candles at/after the entry minute are part of the holding period.
    if (ct.getTime() < entryMs) continue;
    // Past the square-off time (squareOffTime, else tradingEnd) → out of the holding window.
    if (istMinutesOfDay(ct) > tradingEndMin) break;

    lastInSession = c;

    const hitsSl = side === "SHORT" ? c.high >= slPrice : c.low <= slPrice;
    const hitsTarget = side === "SHORT" ? c.low <= targetPrice : c.high >= targetPrice;
    if (hitsSl) {
      // Tie-break: if BOTH levels are inside this candle, stop-loss wins (conservative).
      // limit_sll: a gap through the SL-L (the candle OPENS beyond the stop) exits at that open.
      const gapped = gapAware && ct.getTime() > entryMs && (side === "SHORT" ? c.open >= slPrice : c.open <= slPrice);
      return { reason: "stop_loss", price: gapped ? c.open : slPrice, time: c.timestamp };
    }
    if (hitsTarget) {
      return { reason: "target", price: targetPrice, time: c.timestamp };
    }
  }

  // No protective level hit by trading_end → EOD square-off at the last in-session close.
  if (lastInSession) {
    return { reason: "eod", price: lastInSession.close, time: lastInSession.timestamp };
  }
  // Degenerate: no candle at/after entry within the session (no holding-period data). We
  // cannot observe any movement, so the honest exit is flat at the entry fill price (P&L 0),
  // timestamped at the entry minute so booking order stays deterministic. In a real run
  // candles always cover the session, so this guards only against malformed input.
  return { reason: "eod", price: entryFill, time: entryTime.toISOString() };
}

/**
 * LTP for the price-band guard: the close of the candle AT or nearest BEFORE `now`. NaN when
 * there is no such candle (no prior data), which makes decide() fail safe to outside band.
 */
function ltpAt(candles: readonly Candle[], now: Date): number {
  const nowMs = now.getTime();
  let best: Candle | undefined;
  for (const c of candles) {
    const t = parseTs(c.timestamp).getTime();
    if (t <= nowMs) {
      if (!best || t > parseTs(best.timestamp).getTime()) best = c;
    }
  }
  return best ? best.close : Number.NaN;
}

/**
 * Parse a broker / trade-list timestamp into a Date.
 *
 * Accepts: numeric epoch-seconds, an ISO string WITH an explicit offset/Z, OR an offset-less
 * wall-clock string ("YYYY-MM-DD HH:MM[:SS]" or the "T" variant). An offset-less string is
 * interpreted as **IST (Asia/Kolkata, UTC+05:30)** — NOT the host timezone. This is the B3
 * fix #1 defence: TradingView trade-list cells are offset-less, and on a UTC production host a
 * naive `new Date("...")` would shift every signal 5.5h, landing 10:00 IST signals outside the
 * trading window (outside_hours) and silently emptying the backtest. ingest.ts also stamps an
 * explicit +05:30; this is belt-and-suspenders so a hand-built signal is safe too.
 */
function parseTs(ts: string): Date {
  // Numeric epoch-seconds (some exports use {{time}} as a unix seconds string).
  if (/^\d+$/.test(ts)) return new Date(Number(ts) * 1000);
  // Has an explicit timezone designator (Z, +HH:MM, -HHMM, +HH)? Trust the native parser.
  if (/[zZ]$|[+-]\d{2}:?\d{2}$|[+-]\d{2}$/.test(ts.trim())) return new Date(ts);
  // Offset-less wall-clock → interpret as IST.
  const ist = parseOffsetlessAsIst(ts);
  return ist ?? new Date(ts); // fall back to the native parser if the shape is unexpected
}

/** IST is UTC+05:30 (no DST). Minutes to subtract from an IST wall-clock to get UTC. */
const IST_OFFSET_MINUTES = 5 * 60 + 30;

/**
 * Parse an offset-less "YYYY-MM-DD[ T]HH:MM[:SS]" wall-clock string AS Indian Standard Time,
 * returning the corresponding absolute Date (or null if the shape doesn't match). Component
 * parsing + Date.UTC avoids any dependence on process.env.TZ.
 */
function parseOffsetlessAsIst(ts: string): Date | null {
  const m = ts
    .trim()
    .match(/^(\d{4})-(\d{2})-(\d{2})[ T](\d{2}):(\d{2})(?::(\d{2}))?/);
  if (!m) return null;
  const [, y, mo, d, h, mi, s] = m;
  const utcMs = Date.UTC(
    Number(y),
    Number(mo) - 1,
    Number(d),
    Number(h),
    Number(mi),
    s ? Number(s) : 0,
  );
  return new Date(utcMs - IST_OFFSET_MINUTES * 60_000);
}

/** Parse "HH:MM" into minutes since midnight. */
function hhmmToMinutes(hhmm: string): number {
  const [h = "0", m = "0"] = hhmm.split(":");
  return Number(h) * 60 + Number(m);
}

/**
 * Time-of-day in Asia/Kolkata (IST) as minutes since midnight — the SAME projection decide()
 * uses for its trading-hours gate, so the EOD cutoff here matches the engine's window exactly.
 */
function istMinutesOfDay(now: Date): number {
  const parts = new Intl.DateTimeFormat("en-US", {
    timeZone: "Asia/Kolkata",
    hour12: false,
    hour: "2-digit",
    minute: "2-digit",
  }).formatToParts(now);
  const hour = Number(parts.find((p) => p.type === "hour")?.value ?? "0");
  const minute = Number(parts.find((p) => p.type === "minute")?.value ?? "0");
  return (hour % 24) * 60 + minute;
}
