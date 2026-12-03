// ORDER-TYPE POLICY — the single seam that decides WHICH broker order types BasTrade uses.
//
// Why this module exists: every order the system places (the entry, the protective stop, the
// target, and the flatten / square-off) is built HERE, keyed by (purpose, position side). The
// brokers only execute the resulting OrderSpec; the order manager only asks the policy for a
// spec. Nothing else in the codebase chooses an order type.
//
// EQUITY — Prince's decision (Dec 2026): NSE rejects algo MARKET orders (NSE/MSD/67753 §8.1.1.12),
// Angel's docs contradict themselves on MARKET, and SL-M's status at Angel is undocumented
// (docs/research/2026-11-28-algo/01-regulation.md §2.3, §4). So equity now uses, by default, a
// marketable LIMIT entry, an SL-LIMIT stop, the LIMIT target and a marketable LIMIT flatten /
// square-off (equityLimitSllPolicy), with the exit watchdog repricing a gapped stop / a left-behind
// exit and expiring an unfilled entry. The v1 MARKET / SL-M / LIMIT / MARKET policy is kept for
// rollback. ONE setting chooses (settings.eq_order_policy: "limit_sll" default | "market_slm"),
// read per order by switchableEquityPolicy. A position records the policy its entry used
// (positions.order_policy) and every later order of that position (stop, target, re-arm, modify,
// flatten, square-off) is built with THAT policy — a switch only affects positions opened after it
// and can never change an order already working. docs/runbooks/order-types.md.
//
//   purpose  │ limit_sll (default)                         │ market_slm (legacy, v1)
//   ─────────┼─────────────────────────────────────────────┼────────────────────────────────────
//   entry    │ LIMIT, LTP ± eqEntryBufferPct               │ MARKET
//   stop     │ SL-L, trigger = level, limit ∓ eqStopLimitGapPct │ STOPLOSS_MARKET
//   target   │ LIMIT at the level (unchanged)              │ LIMIT at the level
//   flatten  │ LIMIT, LIVE LTP ∓ eqExitBufferPct           │ MARKET
//
// FUTURES (F3): always LIMIT / SL-L (futuresOrderPolicy). MCX M6: MCX commodity futures too
// (mcxOrderPolicy — the same shapes with MCX's own settings and bounds). kindAwarePolicy routes on the
// instrument's SEGMENT.
//
// The legacy policy reproduces v1 exactly for LONG positions and mirrors it for SHORTS:
//
//   purpose  │ LONG                                  │ SHORT
//   ─────────┼───────────────────────────────────────┼───────────────────────────────────────
//   entry    │ MARKET BUY                            │ MARKET SELL
//   stop     │ STOPLOSS_MARKET SELL, nearest tick    │ STOPLOSS_MARKET BUY, rounded DOWN
//   target   │ LIMIT SELL, nearest tick              │ LIMIT BUY, rounded UP
//   flatten  │ MARKET SELL                           │ MARKET BUY
//
// Every spec carries the request's routing lane (`mode`): the gauntlet's lane for an entry, the
// POSITION's persisted mode for its stop / target / flatten. Rounding is per price
// (triggerRounding / limitRounding) so an SL-Limit can round trigger and limit independently.
//
// Short rounding is directed toward the fill so a short never risks more than the configured
// SL% and never asks for more than the configured target% (the long side keeps v1's nearest-
// tick rounding byte-for-byte; moving it to the same convention would be a policy edit here).

import type { OrderSpec, TickRounding } from "../broker/types.ts";
import type { ContractKind, InstrumentExchange, PositionSide, Product } from "../engine/types.ts";
import { entryOrderSide, exitOrderSide } from "../engine/side.ts";
import { segmentOf, type Segment } from "../market/segment.ts";
import { roundToTickDirected } from "../broker/tick.ts";

interface OrderRequestBase {
  symbol: string;
  qty: number;
  product: Product;
  positionSide: PositionSide;
  /**
   * Wave 2 F3 — the instrument kind of the contract traded. Absent = "EQ" (every pre-F3 caller).
   * kindAwarePolicy routes on it; the equity policy ignores it.
   */
  kind?: ContractKind;
  /**
   * MCX M1 — the exchange of the contract traded, when the caller knows it (the order manager passes
   * it for every futures contract). Absent = an NSE contract. kindAwarePolicy routes on the SEGMENT
   * (kind + exchange); no policy copies it onto the spec.
   */
  exchange?: InstrumentExchange;
  /**
   * The routing lane, copied verbatim onto the spec for RoutingBroker. Entry: the gauntlet's lane
   * (K.3). Stop / target / flatten: the POSITION's persisted mode (never a fresh lookup).
   */
  mode?: "paper" | "live";
  /**
   * EQUITY only — the policy this order must be built with: the POSITION's recorded policy for a
   * stop / target / flatten (so a switch never changes how an open position is handled). Absent →
   * the current setting (a new entry, an orphan). switchableEquityPolicy routes on it; FUT ignores it.
   */
  orderPolicy?: EquityOrderPolicyName;
  /**
   * The traded instrument's tick (₹), when known. A marketable LIMIT (entry, flatten, roll legs) is
   * then at least ONE tick through the quote: on a low-priced stock a % buffer can be under a tick
   * and round back onto the LTP (review — it might never fill).
   */
  tickSize?: number;
}

/** Copy the request's lane onto a spec (only when given — absent stays absent). */
function withMode(spec: OrderSpec, req: OrderRequestBase): OrderSpec {
  if (req.mode !== undefined) spec.mode = req.mode;
  return spec;
}

export interface EntryOrderRequest extends OrderRequestBase {
  /**
   * Lazily read a reference price (the warm in-memory LTP). Throws if the feed is cold. A MARKET
   * policy never calls it; a LIMIT-entry policy derives its limit from it.
   */
  quote?: () => number;
}

export interface ProtectiveOrderRequest extends OrderRequestBase {
  /** The raw (pre-tick-rounding) protective level derived from the actual fill. */
  level: number;
}

export interface FlattenOrderRequest extends OrderRequestBase {
  /**
   * The entry fill. NO shipped policy prices off it (it can be hours stale); kept for test policies.
   */
  refPrice?: number;
  /**
   * Wave 2 F3 — lazily read the live LTP of the position's OWN contract (throws if cold). A LIMIT
   * flatten / square-off (futures, and equity limit_sll) prices its marketable LIMIT off it; the
   * order manager falls back to the LAST LTP regardless of age (paged), never the entry fill.
   */
  quote?: () => number;
}

/** Wave 2 F3 — a futures rollover leg (F8): the old contract's exit or the next contract's entry. */
export interface RollOrderRequest extends OrderRequestBase {
  /** The live LTP of the contract this leg trades (throws if cold). Required: no price, no roll. */
  quote?: () => number;
}

export interface OrderTypePolicy {
  readonly name: string;
  entry(req: EntryOrderRequest): OrderSpec;
  stop(req: ProtectiveOrderRequest): OrderSpec;
  target(req: ProtectiveOrderRequest): OrderSpec;
  flatten(req: FlattenOrderRequest): OrderSpec;
  /** Wave 2 F3 — the rollover legs (futures only; optional so equity-only test policies stay valid). */
  rollExit?(req: RollOrderRequest): OrderSpec;
  rollEntry?(req: RollOrderRequest): OrderSpec;
  /**
   * The equity policy a NEW entry would use right now (switchable policies only). The order manager
   * records it on the position, and builds every later order of that position with it.
   */
  equityVariant?(): EquityOrderPolicyName;
}

/** The two equity order-type policies the ONE setting chooses between. */
export type EquityOrderPolicyName = "limit_sll" | "market_slm";
export const EQUITY_ORDER_POLICY_NAMES: readonly EquityOrderPolicyName[] = Object.freeze(["limit_sll", "market_slm"]);
/** The default (a NULL stored setting): marketable LIMIT entry + SL-L stop. */
export const DEFAULT_EQUITY_ORDER_POLICY: EquityOrderPolicyName = "limit_sll";

export function isEquityOrderPolicyName(v: unknown): v is EquityOrderPolicyName {
  return v === "limit_sll" || v === "market_slm";
}

/** v1 order types: MARKET entry, SL-M stop, LIMIT target, MARKET flatten — side-mirrored. */
export const MARKET_SLM_LIMIT_POLICY: OrderTypePolicy = {
  name: "market-slm-limit",

  entry(req) {
    return withMode(
      {
        purpose: "entry",
        positionSide: req.positionSide,
        symbol: req.symbol,
        qty: req.qty,
        product: req.product,
        side: entryOrderSide(req.positionSide),
        kind: "MARKET",
      },
      req,
    );
  },

  stop(req) {
    const triggerRounding: TickRounding = req.positionSide === "SHORT" ? "down" : "nearest";
    return withMode({
      purpose: "stop",
      positionSide: req.positionSide,
      symbol: req.symbol,
      qty: req.qty,
      product: req.product,
      side: exitOrderSide(req.positionSide),
      kind: "STOPLOSS_MARKET",
      triggerPrice: req.level,
      triggerRounding,
    }, req);
  },

  target(req) {
    const limitRounding: TickRounding = req.positionSide === "SHORT" ? "up" : "nearest";
    return withMode({
      purpose: "target",
      positionSide: req.positionSide,
      symbol: req.symbol,
      qty: req.qty,
      product: req.product,
      side: exitOrderSide(req.positionSide),
      kind: "LIMIT",
      limitPrice: req.level,
      limitRounding,
    }, req);
  },

  flatten(req) {
    return withMode({
      purpose: "flatten",
      positionSide: req.positionSide,
      symbol: req.symbol,
      qty: req.qty,
      product: req.product,
      side: exitOrderSide(req.positionSide),
      kind: "MARKET",
    }, req);
  },
};

// ── Wave 2 F3 — futures (NFO) order types ───────────────────────────────────────────────
//
//   purpose     │ LONG                                         │ SHORT
//   ────────────┼──────────────────────────────────────────────┼─────────────────────────────────────
//   entry       │ LIMIT BUY  @ quote × (1 + entryBuffer), ↓    │ LIMIT SELL @ quote × (1 − entryBuffer), ↑
//   stop        │ SL-L SELL trigger ↑, limit = trig × (1 − gap) ↓ │ SL-L BUY trigger ↓, limit = trig × (1 + gap) ↑
//   target      │ LIMIT SELL, ↓ (toward the fill)             │ LIMIT BUY, ↑
//   flatten     │ LIMIT SELL @ quote × (1 − exitBuffer), ↑     │ LIMIT BUY  @ quote × (1 + exitBuffer), ↓
//   roll_exit   │ = flatten (purpose roll_exit)                │
//   roll_entry  │ = entry   (purpose roll_entry)               │
//   (↑ / ↓ = the tick-rounding direction the live adapter applies)
//
// Why (docs/research/2026-11-28-algo/06-futures.md §1, §2.3):
//   • NSE pre-emptively rejects ALGO MARKET orders in F&O too, so nothing here is MARKET. A
//     marketable LIMIT must stay inside the exchange's Limit Price Protection band (±2% of a 30-second
//     average for index futures) and should stay inside Angel's ~0.5% MPP band.
//   • SL-M on futures is UNVERIFIED for algos; an SL-L is accepted while |limit − trigger| ≤ 2% of the
//     trigger (error 16448 above it). The adapters re-check the gap after tick rounding.
//   • Rounding is directed so a price never goes past what the settings allow (an entry never pays
//     more than its buffer; a stop's trigger and a target sit on the fill's side of the raw level).
//
// THE SETTINGS ARE THE TRADER'S DECISION (defaults are 06 §6's proposal): the entry / exit buffer and
// the SL-L gap. Pending the ₹0 NFO far-LIMIT canary (F0).

/** The futures order-type settings (all in % of a price). */
export interface FuturesOrderSettings {
  /** Marketable LIMIT entry: % beyond the LTP (BUY above, SELL below). Also roll_entry. */
  entryLimitBufferPct: number;
  /** Marketable LIMIT exit (flatten, square-off, roll_exit): % beyond the LTP. */
  exitLimitBufferPct: number;
  /** SL-L: the limit's distance beyond the trigger, % of the trigger. */
  stopLimitGapPct: number;
}

/** Proposed defaults (06 §6: buffer 0.1–0.2%, SL-L gap ≈ 0.5%). The trader decides. */
export const DEFAULT_FUTURES_ORDER_SETTINGS: Readonly<FuturesOrderSettings> = Object.freeze({
  entryLimitBufferPct: 0.2,
  exitLimitBufferPct: 0.2,
  stopLimitGapPct: 0.5,
});

/** A marketable-LIMIT buffer above this is refused: LPP is ±2% of a 30 s AVERAGE, not of the LTP. */
export const FUT_LIMIT_BUFFER_MAX_PCT = 1;
/** NSE's SL-L limit-gap cap for index futures (error 16448); the setting must stay below it. */
export const FUT_STOP_LIMIT_GAP_MAX_PCT = 2;

/** An error message for out-of-range futures order settings, or null when they are fine. */
export function validateFuturesOrderSettings(s: FuturesOrderSettings): string | null {
  const ok = (v: number, max: number, inclusive: boolean) => Number.isFinite(v) && v > 0 && (inclusive ? v <= max : v < max);
  if (!ok(s.entryLimitBufferPct, FUT_LIMIT_BUFFER_MAX_PCT, true)) {
    return `entryLimitBufferPct must be > 0 and ≤ ${FUT_LIMIT_BUFFER_MAX_PCT}% (got ${s.entryLimitBufferPct})`;
  }
  if (!ok(s.exitLimitBufferPct, FUT_LIMIT_BUFFER_MAX_PCT, true)) {
    return `exitLimitBufferPct must be > 0 and ≤ ${FUT_LIMIT_BUFFER_MAX_PCT}% (got ${s.exitLimitBufferPct})`;
  }
  if (!ok(s.stopLimitGapPct, FUT_STOP_LIMIT_GAP_MAX_PCT, false)) {
    return `stopLimitGapPct must be > 0 and < ${FUT_STOP_LIMIT_GAP_MAX_PCT}% (got ${s.stopLimitGapPct})`;
  }
  return null;
}

/** A finite positive live price from `quote`, or a throw naming what was missing. */
function liveQuote(quote: (() => number) | undefined, what: string): number {
  if (!quote) throw new Error(`${what}: a LIMIT order needs a live quote (none given)`);
  const q = quote(); // a cold / stale feed throws here — propagated (fail closed)
  if (!Number.isFinite(q) || q <= 0) throw new Error(`${what}: the live quote must be a positive price, got ${q}`);
  return q;
}

/**
 * Read a policy's settings for an order. An ENTRY (or roll entry) with invalid or unreadable
 * settings throws — no trade on a bad setting. An EXIT-side order (stop, target, flatten, roll exit)
 * falls back to the defaults: a bad setting must never stop us protecting or closing a position.
 */
function settingsReader<S>(
  read: () => S,
  validate: (s: S) => string | null,
  defaults: Readonly<S>,
  label: string,
): { forEntry: () => S; forExit: () => S } {
  return {
    forEntry: () => {
      const s = read();
      const bad = validate(s);
      if (bad) throw new Error(`${label} entry refused: ${bad}`);
      return s;
    },
    forExit: () => {
      let s: S;
      try {
        s = read();
      } catch {
        return defaults;
      }
      return validate(s) === null ? s : defaults;
    },
  };
}

function specBase(req: OrderRequestBase, purpose: OrderSpec["purpose"], side: OrderSpec["side"]) {
  return { purpose, positionSide: req.positionSide, symbol: req.symbol, qty: req.qty, product: req.product, side };
}

/**
 * A marketable limit `pct` through quote `q` (BUY above, SELL below) and — when the tick is known — at
 * least ONE tick through it. The tick floor wins over the % (and so over the 0.5 % equity cap) only
 * where the % is under a tick: a ₹1 stock with a ₹0.01 tick gets 1 %, not a limit on the LTP.
 */
function throughQuote(buy: boolean, q: number, pct: number, tick: number | undefined): number {
  const raw = buy ? q * (1 + pct / 100) : q * (1 - pct / 100);
  if (tick === undefined || !(tick > 0)) return raw;
  if (buy) return Math.max(raw, q + tick);
  return q - tick > 0 ? Math.min(raw, q - tick) : raw;
}

/** A marketable LIMIT on the ENTRY side: BUY above the quote (rounded down), SELL below (up). */
function entryLimitSpec(req: OrderRequestBase, purpose: "entry" | "roll_entry", q: number, pct: number): OrderSpec {
  const side = entryOrderSide(req.positionSide);
  const buy = side === "BUY";
  return withMode(
    {
      ...specBase(req, purpose, side),
      kind: "LIMIT",
      limitPrice: throughQuote(buy, q, pct, req.tickSize),
      limitRounding: buy ? "down" : "up",
    },
    req,
  );
}

/** A marketable LIMIT on the EXIT side: SELL below the quote (rounded up), BUY above (down). */
function exitLimitSpec(req: OrderRequestBase, purpose: "flatten" | "roll_exit", q: number, pct: number): OrderSpec {
  const side = exitOrderSide(req.positionSide);
  const sell = side === "SELL";
  return withMode(
    {
      ...specBase(req, purpose, side),
      kind: "LIMIT",
      limitPrice: throughQuote(!sell, q, pct, req.tickSize),
      limitRounding: sell ? "up" : "down",
    },
    req,
  );
}

/**
 * An SL-L stop at `level`: the limit `gapPct` beyond the trigger, rounded AWAY from the trigger (the
 * widest fillable limit inside the gap); the trigger rounds per `triggerRounding`.
 */
function stopLimitSpec(req: ProtectiveOrderRequest, gapPct: number, triggerRounding: TickRounding, capPct?: number): OrderSpec {
  const gap = gapPct / 100;
  const short = req.positionSide === "SHORT";
  const limitRounding: TickRounding = short ? "up" : "down";
  let limitPrice = short ? req.level * (1 + gap) : req.level * (1 - gap);
  // MCX M6 review — with an exchange gap cap and a known tick: the adapter rounds the trigger toward the
  // fill and the limit AWAY from it, which can widen the gap by up to two ticks past the setting (CRUDEOIL
  // 1.99% → 2.0017%, refused). Then the limit is pulled in to the widest ON-TICK price within the cap of
  // the rounded trigger (an on-tick limit rounds to itself). Only a policy that passes `capPct` (MCX).
  const tick = req.tickSize;
  if (capPct !== undefined && tick !== undefined && tick > 0) {
    const t = roundToTickDirected(req.level, tick, triggerRounding);
    const l = roundToTickDirected(limitPrice, tick, limitRounding);
    const maxTicks = Math.floor((t * capPct) / 100 / tick + 1e-9);
    if (Math.abs(l - t) / tick > maxTicks + 1e-9) limitPrice = short ? t + maxTicks * tick : t - maxTicks * tick;
  }
  return withMode(
    {
      ...specBase(req, "stop", exitOrderSide(req.positionSide)),
      kind: "STOPLOSS_LIMIT",
      triggerPrice: req.level,
      triggerRounding,
      limitPrice,
      limitRounding,
    },
    req,
  );
}

/** A flatten priced off the live quote; no price → a throw the order manager handles (it keeps the stop). */
function flattenLimitSpec(req: FlattenOrderRequest, what: string, pct: number): OrderSpec {
  // NEVER refPrice (the entry fill can be hours old — a limit off it may sit unfilled, or sit outside
  // the price band). The order manager's quote already falls back to the last LTP regardless of age
  // (paging P1 flatten_priced_stale).
  let q: number;
  try {
    q = liveQuote(req.quote, what);
  } catch (e) {
    throw new Error(`${what}: no price (${e instanceof Error ? e.message : String(e)})`);
  }
  return exitLimitSpec(req, "flatten", q, pct);
}

/**
 * The futures (NFO) order-type policy. `settings` may be a getter (re-read on every order). If the
 * settings are invalid: an ENTRY (or roll entry) throws — no trade on a bad setting — while a stop,
 * target, flatten or roll exit uses DEFAULT_FUTURES_ORDER_SETTINGS: a bad setting must never stop us
 * protecting or closing a position we hold. A static invalid object throws at construction.
 */
export function futuresOrderPolicy(
  settings: FuturesOrderSettings | (() => FuturesOrderSettings) = DEFAULT_FUTURES_ORDER_SETTINGS,
): OrderTypePolicy {
  if (typeof settings !== "function") {
    const bad = validateFuturesOrderSettings(settings);
    if (bad) throw new Error(`futuresOrderPolicy: ${bad}`);
  }
  const read = typeof settings === "function" ? settings : () => settings;
  const { forEntry, forExit } = settingsReader(read, validateFuturesOrderSettings, DEFAULT_FUTURES_ORDER_SETTINGS, "futures");

  return limitSllFuturesPolicy("fut-limit-sll-limit", "futures", forEntry, forExit);
}

/**
 * The LIMIT / SL-L / LIMIT / LIMIT futures shapes (the table above), over a settings reader. NFO
 * (futuresOrderPolicy) and MCX (mcxOrderPolicy) differ only in their settings and bounds.
 */
function limitSllFuturesPolicy(
  name: string,
  what: string,
  forEntry: () => FuturesOrderSettings,
  forExit: () => FuturesOrderSettings,
  /** MCX M6 review — the exchange's SL-L gap cap to clamp the tick-rounded stop to (MCX only; NFO: none, unchanged). */
  stopGapCapPct?: number,
): OrderTypePolicy {
  return {
    name,

    entry(req) {
      const s = forEntry();
      return entryLimitSpec(req, "entry", liveQuote(req.quote, `${what} entry`), s.entryLimitBufferPct);
    },

    // Toward the fill: a LONG's stop trigger (below) rounds up, a SHORT's (above) rounds down.
    stop: (req) => stopLimitSpec(req, forExit().stopLimitGapPct, req.positionSide === "SHORT" ? "down" : "up", stopGapCapPct),

    target(req) {
      return withMode(
        {
          ...specBase(req, "target", exitOrderSide(req.positionSide)),
          kind: "LIMIT",
          limitPrice: req.level,
          limitRounding: req.positionSide === "SHORT" ? "up" : "down",
        },
        req,
      );
    },

    // Review MEDIUM-4 — the quote of the position's own contract, never refPrice.
    flatten: (req) => flattenLimitSpec(req, `${what} flatten`, forExit().exitLimitBufferPct),

    rollExit(req) {
      return exitLimitSpec(req, "roll_exit", liveQuote(req.quote, `${what} roll exit`), forExit().exitLimitBufferPct);
    },

    rollEntry(req) {
      const s = forEntry();
      return entryLimitSpec(req, "roll_entry", liveQuote(req.quote, `${what} roll entry`), s.entryLimitBufferPct);
    },
  };
}

// ── MCX M6 — MCX commodity futures order types ─────────────────────────────────────────
//
// The futures table above, unchanged (09-mcx.md §6, §12 item 6: "The NFO design carries over
// unchanged"): MCX refuses algo MARKET and IOC orders (CTCL master §11.4.6), SL-M is a market order at
// its trigger, so nothing here is MARKET. DAY validity, INTRADAY product (the adapters refuse the rest).
// Its OWN settings and bounds (never NFO's: a trader's NFO buffer must not move an MCX order):
//   • a marketable-LIMIT buffer ≤ 0.5% — inside Angel's MPP for commodity futures on both readings
//     (gold 0.5%, crude 1% in the risk policy; "~1%" in the MPP article: 02 §2.1) and well inside MCX's
//     3–4% DPL. No MCX limit-price-protection band was found (09 §6, UNVERIFIED);
//   • an SL-L gap < MCX_SL_LIMIT_GAP_MAX_PCT (2%: MCX's own cap is UNVERIFIED, canary C5 / 09 U14).
// THE SETTINGS ARE THE TRADER'S DECISION (defaults: 09 §12's proposal). Pending the MCX canary (M0).

/** The MCX order-type settings (all in % of a price) — the futures shape, MCX's own values. */
export type McxOrderSettings = FuturesOrderSettings;

/** Proposed defaults (09 §12 item 6: buffer 0.1–0.2%, SL-L gap ≈ 0.5%). THE TRADER DECIDES. */
export const DEFAULT_MCX_ORDER_SETTINGS: Readonly<McxOrderSettings> = Object.freeze({
  entryLimitBufferPct: 0.2,
  exitLimitBufferPct: 0.2,
  stopLimitGapPct: 0.5,
});

/** An MCX marketable-LIMIT buffer above this is refused: Angel's tighter commodity MPP reading (gold 0.5%). */
export const MCX_LIMIT_BUFFER_MAX_PCT = 0.5;
/**
 * The MCX SL-L gap setting stays below the cap the adapters check (src/broker/orderSpec.ts
 * MCX_SL_LIMIT_GAP_MAX_PCT, 2%, UNVERIFIED; equal by test — not imported: orderSpec → repositories →
 * this module would be a runtime import cycle).
 */
export const MCX_STOP_LIMIT_GAP_MAX_PCT = 2;

/** An error message for out-of-range MCX order settings, or null when they are fine. */
export function validateMcxOrderSettings(s: McxOrderSettings): string | null {
  const ok = (v: number, max: number, inclusive: boolean) => Number.isFinite(v) && v > 0 && (inclusive ? v <= max : v < max);
  if (!ok(s.entryLimitBufferPct, MCX_LIMIT_BUFFER_MAX_PCT, true)) {
    return `MCX entryLimitBufferPct must be > 0 and ≤ ${MCX_LIMIT_BUFFER_MAX_PCT}% (got ${s.entryLimitBufferPct})`;
  }
  if (!ok(s.exitLimitBufferPct, MCX_LIMIT_BUFFER_MAX_PCT, true)) {
    return `MCX exitLimitBufferPct must be > 0 and ≤ ${MCX_LIMIT_BUFFER_MAX_PCT}% (got ${s.exitLimitBufferPct})`;
  }
  if (!ok(s.stopLimitGapPct, MCX_STOP_LIMIT_GAP_MAX_PCT, false)) {
    return `MCX stopLimitGapPct must be > 0 and < ${MCX_STOP_LIMIT_GAP_MAX_PCT}% (got ${s.stopLimitGapPct})`;
  }
  return null;
}

/**
 * The MCX order-type policy (LIMIT / SL-L / LIMIT / LIMIT). `settings` may be a getter (re-read on every
 * order); invalid settings refuse an ENTRY but never a stop / target / flatten (defaults instead). A
 * static invalid object throws at construction. (Rollover legs exist on the shape, but kindAwarePolicy
 * refuses MCX rolls: carry-forward MCX is out of scope.)
 */
export function mcxOrderPolicy(settings: McxOrderSettings | (() => McxOrderSettings) = DEFAULT_MCX_ORDER_SETTINGS): OrderTypePolicy {
  if (typeof settings !== "function") {
    const bad = validateMcxOrderSettings(settings);
    if (bad) throw new Error(`mcxOrderPolicy: ${bad}`);
  }
  const read = typeof settings === "function" ? settings : () => settings;
  const { forEntry, forExit } = settingsReader(read, validateMcxOrderSettings, DEFAULT_MCX_ORDER_SETTINGS, "MCX");
  return limitSllFuturesPolicy("mcx-limit-sll-limit", "MCX", forEntry, forExit, MCX_STOP_LIMIT_GAP_MAX_PCT);
}

// ── EQUITY — marketable LIMIT entry + SL-L stop (Prince's decision, Dec 2026) ──────────────────
//
//   purpose  │ LONG                                         │ SHORT
//   ─────────┼──────────────────────────────────────────────┼─────────────────────────────────────
//   entry    │ LIMIT BUY  @ LTP × (1 + entryBuffer), ↓      │ LIMIT SELL @ LTP × (1 − entryBuffer), ↑
//   stop     │ SL-L SELL trigger = level (nearest, as v1),  │ SL-L BUY trigger = level ↓ (as v1),
//            │   limit = level × (1 − gap) ↓                │   limit = level × (1 + gap) ↑
//   target   │ LIMIT SELL, nearest (byte-identical to v1)   │ LIMIT BUY, ↑ (as v1)
//   flatten  │ LIMIT SELL @ LIVE LTP × (1 − exitBuffer), ↑  │ LIMIT BUY  @ LIVE LTP × (1 + exitBuffer), ↓
//   (↑ / ↓ = the tick-rounding direction the live adapter applies)
//
// • The buffers are capped at 0.5% — Angel's cash market-price-protection band (MPP article [S17]):
//   a limit further than Angel itself would price a protected market order buys nothing and risks a
//   price-band reject. 0.5% is also inside every NSE price band (the narrowest is 2%), except when the
//   stock trades within the buffer of its circuit — then the exchange rejects the order (an entry
//   simply fails; an exit fails and the watchdog / supervisor take over; runbook order-types.md).
// • The entry rounds so it never pays more than its buffer; at 0.2% the buffer is several ticks at
//   every NSE tick slab above ~₹5. Below that a % buffer can be under one tick (it would round back
//   onto the LTP and might never fill), so every marketable LIMIT is also at least ONE tick through
//   the quote when the order manager knows the tick (OrderRequestBase.tickSize).
// • The stop keeps the legacy TRIGGER and its rounding, so the stop LEVEL the trader sees is the
//   same under both policies — only the order type changes. The limit sits `gap` beyond it.
//   No exchange cap on the equity SL-L gap is known (NFO: 2%, error 16448); we cap the setting < 2%.
// • A gap through the limit leaves the SL-L triggered and unfilled: the exit watchdog reprices it,
//   then cancels and flattens (docs/runbooks/exit-watchdog.md). An unfilled entry is cancelled after
//   eqEntryTtlS (closed 'unfilled'; a part-fill is kept and protected).
//
// THE SETTINGS ARE THE TRADER'S DECISION (defaults below are a proposal, mirroring futures).

/** The equity LIMIT / SL-L order settings (all in % of a price). */
export interface EquityOrderSettings {
  /** Marketable LIMIT entry: % beyond the LTP (BUY above, SELL below). */
  entryBufferPct: number;
  /** Marketable LIMIT exit (flatten, square-off, gap flatten, exit reprice): % beyond the LTP. */
  exitBufferPct: number;
  /** SL-L: the limit's distance beyond the trigger, % of the trigger. */
  stopLimitGapPct: number;
}

/** Proposed defaults (0.2% buffers, 0.5% SL-L gap — as futures). THE TRADER DECIDES. */
export const DEFAULT_EQUITY_ORDER_SETTINGS: Readonly<EquityOrderSettings> = Object.freeze({
  entryBufferPct: 0.2,
  exitBufferPct: 0.2,
  stopLimitGapPct: 0.5,
});

/** Angel's cash-market MPP band (~0.5%): an equity marketable-LIMIT buffer above it is refused. */
export const EQ_LIMIT_BUFFER_MAX_PCT = 0.5;
/** Review — a buffer under 0.05% is no buffer at all (and the tick floor would do all the work). */
export const EQ_LIMIT_BUFFER_MIN_PCT = 0.05;
/** No exchange cap on an equity SL-L gap is known; the setting stays below NFO's 2% for sanity. */
export const EQ_STOP_LIMIT_GAP_MAX_PCT = 2;

/** An error message for out-of-range equity order settings, or null when they are fine. */
export function validateEquityOrderSettings(s: EquityOrderSettings): string | null {
  const ok = (v: number, max: number, inclusive: boolean) => Number.isFinite(v) && v > 0 && (inclusive ? v <= max : v < max);
  const buffer = (v: number) => ok(v, EQ_LIMIT_BUFFER_MAX_PCT, true) && v >= EQ_LIMIT_BUFFER_MIN_PCT;
  if (!buffer(s.entryBufferPct)) {
    return `entryBufferPct must be ≥ ${EQ_LIMIT_BUFFER_MIN_PCT}% and ≤ ${EQ_LIMIT_BUFFER_MAX_PCT}% (got ${s.entryBufferPct})`;
  }
  if (!buffer(s.exitBufferPct)) {
    return `exitBufferPct must be ≥ ${EQ_LIMIT_BUFFER_MIN_PCT}% and ≤ ${EQ_LIMIT_BUFFER_MAX_PCT}% (got ${s.exitBufferPct})`;
  }
  if (!ok(s.stopLimitGapPct, EQ_STOP_LIMIT_GAP_MAX_PCT, false)) {
    return `stopLimitGapPct must be > 0 and < ${EQ_STOP_LIMIT_GAP_MAX_PCT}% (got ${s.stopLimitGapPct})`;
  }
  return null;
}

/**
 * The equity LIMIT / SL-L policy ("limit_sll"). `settings` may be a getter (re-read on every order);
 * invalid settings refuse an ENTRY but never a stop / target / flatten (defaults instead). A static
 * invalid object throws at construction.
 */
export function equityLimitSllPolicy(
  settings: EquityOrderSettings | (() => EquityOrderSettings) = DEFAULT_EQUITY_ORDER_SETTINGS,
): OrderTypePolicy {
  if (typeof settings !== "function") {
    const bad = validateEquityOrderSettings(settings);
    if (bad) throw new Error(`equityLimitSllPolicy: ${bad}`);
  }
  const read = typeof settings === "function" ? settings : () => settings;
  const { forEntry, forExit } = settingsReader(read, validateEquityOrderSettings, DEFAULT_EQUITY_ORDER_SETTINGS, "equity");
  return {
    name: "eq-limit-sll-limit",
    entry(req) {
      const s = forEntry();
      return entryLimitSpec(req, "entry", liveQuote(req.quote, "equity entry"), s.entryBufferPct);
    },
    // The legacy trigger rounding (LONG nearest, SHORT down): the stop LEVEL is unchanged by the swap.
    stop: (req) => stopLimitSpec(req, forExit().stopLimitGapPct, req.positionSide === "SHORT" ? "down" : "nearest"),
    target: (req) => MARKET_SLM_LIMIT_POLICY.target(req),
    flatten: (req) => flattenLimitSpec(req, "equity flatten", forExit().exitBufferPct),
  };
}

/**
 * THE ONE SWITCH — route each EQUITY request to `variants[req.orderPolicy]` (a position's recorded
 * policy), else to the current setting (re-read per order: a NEW entry, an orphan). An unreadable or
 * unknown setting falls back to DEFAULT_EQUITY_ORDER_POLICY — never to MARKET by accident.
 */
export function switchableEquityPolicy(
  variants: Readonly<Record<EquityOrderPolicyName, OrderTypePolicy>>,
  current: () => EquityOrderPolicyName,
): OrderTypePolicy {
  const now = (): EquityOrderPolicyName => {
    try {
      const v = current();
      return isEquityOrderPolicyName(v) ? v : DEFAULT_EQUITY_ORDER_POLICY;
    } catch {
      return DEFAULT_EQUITY_ORDER_POLICY;
    }
  };
  const pick = (r: OrderRequestBase): OrderTypePolicy => variants[isEquityOrderPolicyName(r.orderPolicy) ? r.orderPolicy : now()];
  return {
    name: `eq-switch(${EQUITY_ORDER_POLICY_NAMES.map((n) => variants[n].name).join("|")})`,
    entry: (req) => pick(req).entry(req),
    stop: (req) => pick(req).stop(req),
    target: (req) => pick(req).target(req),
    flatten: (req) => pick(req).flatten(req),
    equityVariant: now,
  };
}

/**
 * Wave 2 F3 — route each request by its instrument; MCX M1 — by its SEGMENT (src/market/segment.ts):
 * NSE_FUT (kind FUT, or an NFO contract) → `fut`, NSE_EQ (absent = EQ) → `eq`, each called with the
 * request unchanged so equity and NFO specs stay byte-identical. MCX M6 — MCX_FUT → `mcx`; with no
 * `mcx` policy given it is REFUSED (throws), never routed to the NFO or equity policy. Roll legs are
 * NFO futures only (an MCX roll is carry-forward: out of scope).
 */
export function kindAwarePolicy(eq: OrderTypePolicy, fut: OrderTypePolicy, mcx?: OrderTypePolicy): OrderTypePolicy {
  const pick = (r: OrderRequestBase): OrderTypePolicy => {
    const seg: Segment = segmentOf({ kind: r.kind ?? null, exchange: r.exchange ?? null });
    if (seg === "MCX_FUT") {
      if (!mcx) throw new Error(`order policy: no MCX order policy in ${eq.name}|${fut.name} — refused ${r.symbol}`);
      return mcx;
    }
    return seg === "NSE_FUT" ? fut : eq;
  };
  const roll = (leg: "rollExit" | "rollEntry") => (req: RollOrderRequest): OrderSpec => {
    const seg: Segment = segmentOf({ kind: req.kind ?? null, exchange: req.exchange ?? null });
    if (seg === "MCX_FUT") throw new Error(`${leg}: no MCX rollover (carry-forward MCX is out of scope) — refused ${req.symbol}`);
    if (seg !== "NSE_FUT") throw new Error(`${leg}: a rollover leg is for futures only (got ${req.kind ?? "EQ"} ${req.symbol})`);
    const f = fut[leg];
    if (!f) throw new Error(`${leg}: the futures policy ${fut.name} has no rollover legs`);
    return f(req);
  };
  return {
    name: mcx ? `${eq.name}|${fut.name}|${mcx.name}` : `${eq.name}|${fut.name}`,
    entry: (req) => pick(req).entry(req),
    stop: (req) => pick(req).stop(req),
    target: (req) => pick(req).target(req),
    flatten: (req) => pick(req).flatten(req),
    rollExit: roll("rollExit"),
    rollEntry: roll("rollEntry"),
    ...(eq.equityVariant ? { equityVariant: () => eq.equityVariant!() } : {}),
  };
}

/** Where the running system reads its order-type settings (each re-read on every order). */
export interface OrderPolicySources {
  /** The ONE equity switch (settings.eq_order_policy; NULL → DEFAULT_EQUITY_ORDER_POLICY). */
  equityPolicy?: () => EquityOrderPolicyName;
  /** The equity LIMIT / SL-L buffers and gap (NULL keys → DEFAULT_EQUITY_ORDER_SETTINGS). */
  equitySettings?: () => EquityOrderSettings;
  /** The futures buffers and gap (F4; NULL keys → DEFAULT_FUTURES_ORDER_SETTINGS). */
  futuresSettings?: () => FuturesOrderSettings;
  /** MCX M6 — the MCX buffers and gap (NULL keys → DEFAULT_MCX_ORDER_SETTINGS). Never the NFO ones. */
  mcxSettings?: () => McxOrderSettings;
}

/**
 * The production policy: equity through the ONE switch (limit_sll | market_slm), NFO futures through the
 * futures policy, MCX (M6) through the MCX policy. The webhook wires it to the stored settings; absent
 * sources → the code defaults.
 */
export function buildOrderPolicy(src: OrderPolicySources = {}): OrderTypePolicy {
  const eq = switchableEquityPolicy(
    { limit_sll: equityLimitSllPolicy(src.equitySettings ?? DEFAULT_EQUITY_ORDER_SETTINGS), market_slm: MARKET_SLM_LIMIT_POLICY },
    src.equityPolicy ?? (() => DEFAULT_EQUITY_ORDER_POLICY),
  );
  return kindAwarePolicy(
    eq,
    futuresOrderPolicy(src.futuresSettings ?? DEFAULT_FUTURES_ORDER_SETTINGS),
    mcxOrderPolicy(src.mcxSettings ?? DEFAULT_MCX_ORDER_SETTINGS),
  );
}

/**
 * The policy an OrderManager uses when none is injected (the webhook wires the stored settings
 * instead — src/server/webhook.ts): equity limit_sll (the code default) with market_slm on request,
 * futures LIMIT / SL-L. Swapping order types = pointing this elsewhere.
 */
export const CURRENT_ORDER_POLICY: OrderTypePolicy = buildOrderPolicy();
