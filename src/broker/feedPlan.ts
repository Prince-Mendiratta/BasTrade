// Wave 2 F3 — what the trading LTP feed subscribes (pure; 07 §2.1 "Static subscriptions", §3.3).
//
// The R3a feed is keyed by `exchangeType:token`, and every subscription carries a LABEL — the
// string getLtp / onTick use. Equity keeps its symbol label ("RELIANCE"), byte-for-byte as before.
// Futures and index instruments are labelled by their instrument key ("NFO:58875", "NSE:99926000"):
// one alert symbol ("NIFTY1!") maps to several contracts at once (active, next, held after a roll),
// so the symbol cannot be the label. The PaperBroker fills an NFO order from ticks on its contract's
// label; the order manager quotes a futures position by its contract's label.
//
// Per enabled FUT symbol:
//   • the ACTIVE contract — resolveFuture(underlying, today, rollDays): what a new entry trades;
//   • the NEXT contract after it — the roll target (F8), kept warm from day one (a superset of
//     "from the start of the roll window": one more token, never a cold price at the roll);
//   • the band REFERENCE: spot → the NSE index token (exchangeType 1); chart_contract → the nearest
//     unexpired contract (what NIFTY1! shows); traded / absent → the active contract itself.
// Plus every contract an open / pending position HOLDS, by its stored snapshot — even one the master
// no longer lists. Deduplicated by exchangeType:token (first wins): equities, futures, then held.
// Nothing here throws: an unresolvable symbol is skipped and reported in `problems` (P2). MCX M1 — a
// HELD contract on an exchange the feed cannot subscribe is never skipped silently: it is an `alarm`
// (P1 — an open position with no price has no software stop, no exit reprice, no paper fill).

import type { FeedSubscription } from "./feed.ts";
import type { InstrumentResolver, ResolveFutureOptions } from "./instruments.ts";
import type { BandRef, InstrumentKey } from "../engine/types.ts";
import { isDerivativeExchange } from "../market/segment.ts";

/**
 * SmartAPI WebSocket 2.0 exchangeType per exchange (1 nse_cm, 2 nse_fo, 3 bse_cm, 5 mcx_fo — MCX M1;
 * docs/research/2026-12-03-mcx/02-angel-tradingview-mcx.md §2: the docs, the official SDK and the
 * forum agree; the M0 canary confirms the ticks).
 */
export const EXCHANGE_TYPE: Readonly<Record<string, number>> = Object.freeze({ NSE: 1, NFO: 2, BSE: 3, MCX: 5 });

/**
 * NSE spot index tokens (exchangeType 1, scrip master `AMXIDX` rows; 06 §2.2 [F1]). Only the two the
 * research confirmed — another underlying with bandRef "spot" is reported, never guessed.
 */
export const SPOT_INDEX_TOKENS: Readonly<Record<string, string>> = Object.freeze({ NIFTY: "99926000", BANKNIFTY: "99926009" });

/** The feed label of a futures / index instrument: its key string, e.g. "NFO:58875". */
export function feedLabel(key: InstrumentKey): string {
  return `${key.exchange}:${key.token}`;
}

export interface FutFeedConfig {
  /** The alert symbol, e.g. "NIFTY1!" (for problem messages only). */
  symbol: string;
  underlying: string;
  /** Trading days before expiry when new entries move to the next contract. Absent = 0. */
  rollDays?: number;
  /** Absent = "traded". */
  bandRef?: BandRef;
}

export interface HeldInstrument {
  symbol: string;
  exchange: string | null | undefined;
  token: string | null | undefined;
}

export interface FeedPlanInput {
  /** Enabled equity symbols, already resolved to their NSE cash token. */
  equities: readonly { symbol: string; token: string }[];
  futures: readonly FutFeedConfig[];
  /** Open / pending positions with a stored contract (rows without one are the caller's). */
  held: readonly HeldInstrument[];
  /** IST date "YYYY-MM-DD". */
  today: string;
  resolver: Pick<InstrumentResolver, "resolve" | "resolveFuture">;
  resolveOptions?: ResolveFutureOptions;
}

export interface FeedPlan {
  subscriptions: FeedSubscription[];
  /** P2: an enabled symbol (or its reference) that cannot be subscribed. */
  problems: string[];
  /** P1 (MCX M1): a HELD position whose contract cannot be subscribed (an exchange the feed does not know). */
  alarms: string[];
}

/** The day after an ISO date (UTC-calendar arithmetic, like the resolver). */
function dayAfter(iso: string): string {
  return new Date(Date.parse(`${iso}T00:00:00Z`) + 86_400_000).toISOString().slice(0, 10);
}

export function planFeedSubscriptions(input: FeedPlanInput): FeedPlan {
  const subscriptions: FeedSubscription[] = [];
  const problems: string[] = [];
  const alarms: string[] = [];
  const seen = new Set<string>();
  const add = (s: FeedSubscription): void => {
    const k = `${s.exchangeType ?? 1}:${s.token}`;
    if (seen.has(k)) return;
    seen.add(k);
    subscriptions.push(s);
  };
  const addKey = (key: InstrumentKey): void => {
    const exchangeType = EXCHANGE_TYPE[key.exchange];
    if (exchangeType !== undefined) add({ symbol: feedLabel(key), token: key.token, exchangeType });
  };

  for (const e of input.equities) add({ symbol: e.symbol, token: e.token, exchangeType: 1 });

  for (const f of input.futures) {
    // Bound to its resolver: production's DeferredResolver is a class whose methods use `this`.
    const r = input.resolver;
    const resolveFuture = r.resolveFuture ? (u: string, d: string, n: number, o: ResolveFutureOptions) => r.resolveFuture!(u, d, n, o) : undefined;
    if (!resolveFuture) {
      problems.push(`${f.symbol}: the instrument master has no futures lookup`);
      continue;
    }
    const opts = input.resolveOptions ?? {};
    let active;
    try {
      active = resolveFuture(f.underlying, input.today, f.rollDays ?? 0, opts);
    } catch (e) {
      problems.push(`${f.symbol}: ${e instanceof Error ? e.message : String(e)}`);
      continue;
    }
    addKey({ exchange: active.exchange, token: active.symboltoken });
    try {
      const next = resolveFuture(f.underlying, dayAfter(active.expiry!), 0, opts);
      addKey({ exchange: next.exchange, token: next.symboltoken });
    } catch {
      /* the last listed contract: no next one yet (the master adds it before the roll window) */
    }
    const ref = f.bandRef ?? "traded";
    if (ref === "spot") {
      const token = SPOT_INDEX_TOKENS[f.underlying];
      if (token) addKey({ exchange: "NSE", token });
      else problems.push(`${f.symbol}: no NSE index token known for ${f.underlying} (bandRef spot) — its reference price stays missing`);
    } else if (ref === "chart_contract") {
      try {
        const near = resolveFuture(f.underlying, input.today, 0, opts);
        addKey({ exchange: near.exchange, token: near.symboltoken });
      } catch (e) {
        problems.push(`${f.symbol}: ${e instanceof Error ? e.message : String(e)}`);
      }
    }
  }

  for (const h of input.held) {
    if (!h.token || !h.exchange) continue; // no stored contract: the caller resolves the symbol
    if (EXCHANGE_TYPE[h.exchange] === undefined) {
      alarms.push(`${h.symbol}: held on ${h.exchange}:${h.token}, an exchange the feed cannot subscribe — the open position has NO price`);
      continue;
    }
    // Equity keeps its symbol label (pre-F3 behaviour); a contract (NFO, MCX) its key label.
    if (isDerivativeExchange(h.exchange)) addKey({ exchange: h.exchange as InstrumentKey["exchange"], token: h.token });
    else add({ symbol: h.symbol, token: h.token, exchangeType: EXCHANGE_TYPE[h.exchange]! });
  }
  return { subscriptions, problems, alarms };
}
