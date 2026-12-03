// ORDER-TYPE POLICY — the single seam that decides WHICH broker order types BasTrade uses.
//
// Why this module exists: every order the system places (the entry, the protective stop, the
// target, and the flatten / square-off) is built HERE, keyed by (purpose, position side). The
// brokers only execute the resulting OrderSpec; the order manager only asks the policy for a
// spec. Nothing else in the codebase chooses an order type.
//
// NSE now bans MARKET orders for algorithmic orders. Prince will decide a swap to LIMIT entries
// and SL-Limit stops. When that decision lands it MUST be a policy change only — write a new
// OrderTypePolicy (or edit CURRENT_ORDER_POLICY) and point CURRENT_ORDER_POLICY at it. No edits
// to the engine (src/engine/*) or the order manager (src/execution/orderManager.ts) are needed:
// the brokers already execute every OrderKind (MARKET, LIMIT, STOPLOSS_MARKET, STOPLOSS_LIMIT)
// on both sides. A LIMIT entry can read a reference price from `EntryOrderRequest.quote` (the
// warm in-memory LTP); a flatten gets `refPrice` (the known fill). See tests/unit/orderPolicy.test.ts
// for a worked LIMIT + SL-Limit policy driving the unchanged order manager.
//
// The CURRENT policy reproduces v1 exactly for LONG positions and mirrors it for SHORTS:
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
  /** Best known reference price (the entry fill) — for a policy that flattens with a LIMIT. */
  refPrice?: number;
  /**
   * Wave 2 F3 — lazily read the live LTP of the position's OWN contract (throws if cold). A futures
   * flatten / square-off prices its marketable LIMIT off it; the entry fill can be hours stale.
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
  if (!quote) throw new Error(`${what}: a futures order needs a live quote (none given)`);
  const q = quote(); // a cold / stale feed throws here — propagated (fail closed)
  if (!Number.isFinite(q) || q <= 0) throw new Error(`${what}: the live quote must be a positive price, got ${q}`);
  return q;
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
  const forEntry = (): FuturesOrderSettings => {
    const s = read();
    const bad = validateFuturesOrderSettings(s);
    if (bad) throw new Error(`futures entry refused: ${bad}`);
    return s;
  };
  const forExit = (): FuturesOrderSettings => {
    let s: FuturesOrderSettings;
    try {
      s = read();
    } catch {
      return DEFAULT_FUTURES_ORDER_SETTINGS;
    }
    return validateFuturesOrderSettings(s) === null ? s : DEFAULT_FUTURES_ORDER_SETTINGS;
  };
  const base = (req: OrderRequestBase, purpose: OrderSpec["purpose"], side: OrderSpec["side"]) => ({
    purpose,
    positionSide: req.positionSide,
    symbol: req.symbol,
    qty: req.qty,
    product: req.product,
    side,
  });
  /** A marketable LIMIT on the ENTRY side: BUY above the quote (rounded down), SELL below (up). */
  const entryLimit = (req: OrderRequestBase, purpose: "entry" | "roll_entry", q: number, pct: number): OrderSpec => {
    const side = entryOrderSide(req.positionSide);
    const buy = side === "BUY";
    return withMode(
      {
        ...base(req, purpose, side),
        kind: "LIMIT",
        limitPrice: buy ? q * (1 + pct / 100) : q * (1 - pct / 100),
        limitRounding: buy ? "down" : "up",
      },
      req,
    );
  };
  /** A marketable LIMIT on the EXIT side: SELL below the quote (rounded up), BUY above (down). */
  const exitLimit = (req: OrderRequestBase, purpose: "flatten" | "roll_exit", q: number, pct: number): OrderSpec => {
    const side = exitOrderSide(req.positionSide);
    const sell = side === "SELL";
    return withMode(
      {
        ...base(req, purpose, side),
        kind: "LIMIT",
        limitPrice: sell ? q * (1 - pct / 100) : q * (1 + pct / 100),
        limitRounding: sell ? "up" : "down",
      },
      req,
    );
  };

  return {
    name: "fut-limit-sll-limit",

    entry(req) {
      const s = forEntry();
      return entryLimit(req, "entry", liveQuote(req.quote, "futures entry"), s.entryLimitBufferPct);
    },

    stop(req) {
      const gap = forExit().stopLimitGapPct / 100;
      const short = req.positionSide === "SHORT";
      return withMode(
        {
          ...base(req, "stop", exitOrderSide(req.positionSide)),
          kind: "STOPLOSS_LIMIT",
          triggerPrice: req.level,
          // Toward the fill: a LONG's stop (below) rounds up, a SHORT's (above) rounds down.
          triggerRounding: short ? "down" : "up",
          limitPrice: short ? req.level * (1 + gap) : req.level * (1 - gap),
          // Away from the trigger: the widest fillable limit inside the gap.
          limitRounding: short ? "up" : "down",
        },
        req,
      );
    },

    target(req) {
      return withMode(
        {
          ...base(req, "target", exitOrderSide(req.positionSide)),
          kind: "LIMIT",
          limitPrice: req.level,
          limitRounding: req.positionSide === "SHORT" ? "up" : "down",
        },
        req,
      );
    },

    flatten(req) {
      // The quote of the position's own contract. Review MEDIUM-4: NEVER refPrice (the entry fill can
      // be hours old — a limit off it may sit unfilled, or sit outside LPP). The order manager's quote
      // already falls back to the last LTP regardless of age (paging P1 flatten_priced_stale).
      let q: number;
      try {
        q = liveQuote(req.quote, "futures flatten");
      } catch (e) {
        throw new Error(`futures flatten: no price (${e instanceof Error ? e.message : String(e)})`);
      }
      return exitLimit(req, "flatten", q, forExit().exitLimitBufferPct);
    },

    rollExit(req) {
      return exitLimit(req, "roll_exit", liveQuote(req.quote, "futures roll exit"), forExit().exitLimitBufferPct);
    },

    rollEntry(req) {
      const s = forEntry();
      return entryLimit(req, "roll_entry", liveQuote(req.quote, "futures roll entry"), s.entryLimitBufferPct);
    },
  };
}

/**
 * Wave 2 F3 — route each request by its instrument; MCX M1 — by its SEGMENT (src/market/segment.ts):
 * NSE_FUT (kind FUT, or an NFO contract) → `fut`, NSE_EQ (absent = EQ) → `eq`, each called with the
 * request unchanged so equity and NFO specs stay byte-identical. MCX_FUT is REFUSED (throws): MCX's
 * order rules (price protection, SL-L gap, accepted types) are unconfirmed, and its policy is MCX M6's.
 * Roll legs are futures only.
 */
export function kindAwarePolicy(eq: OrderTypePolicy, fut: OrderTypePolicy): OrderTypePolicy {
  const segOf = (r: OrderRequestBase): Segment => {
    const seg = segmentOf({ kind: r.kind ?? null, exchange: r.exchange ?? null });
    if (seg === "MCX_FUT") throw new Error(`order policy: no MCX order policy yet (MCX M6) — refused ${r.symbol}`);
    return seg;
  };
  const isFut = (r: OrderRequestBase) => segOf(r) === "NSE_FUT";
  const roll = (leg: "rollExit" | "rollEntry") => (req: RollOrderRequest): OrderSpec => {
    if (!isFut(req)) throw new Error(`${leg}: a rollover leg is for futures only (got ${req.kind ?? "EQ"} ${req.symbol})`);
    const f = fut[leg];
    if (!f) throw new Error(`${leg}: the futures policy ${fut.name} has no rollover legs`);
    return f(req);
  };
  return {
    name: `${eq.name}|${fut.name}`,
    entry: (req) => (isFut(req) ? fut.entry(req) : eq.entry(req)),
    stop: (req) => (isFut(req) ? fut.stop(req) : eq.stop(req)),
    target: (req) => (isFut(req) ? fut.target(req) : eq.target(req)),
    flatten: (req) => (isFut(req) ? fut.flatten(req) : eq.flatten(req)),
    rollExit: roll("rollExit"),
    rollEntry: roll("rollEntry"),
  };
}

/**
 * The policy the running system uses. Swapping order types = pointing this elsewhere. Equity: the v1
 * MARKET / SL-M / LIMIT policy (the swap is pending Prince's decision). Futures (F3): LIMIT / SL-L.
 */
export const CURRENT_ORDER_POLICY: OrderTypePolicy = kindAwarePolicy(MARKET_SLM_LIMIT_POLICY, futuresOrderPolicy());
