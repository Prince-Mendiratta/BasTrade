// UnknownOrderResolver (Wave 2 R1a; audit 05 §4.2.1 "lookup rules") — decides what happened to an
// order whose placement outcome was ambiguous (timeout, reset, unreadable response, gateway 5xx).
//
// It never places, cancels or re-sends anything: it only LOOKS, then reports one of
//   found       the broker has an order carrying our ordertag (order book, else trade book) —
//               the caller adopts its id;
//   absent      proven not at the broker: 3 order-book reads over ~5 s missed it, the trade book
//               has no execution with the tag, and the net position shows nothing our books
//               cannot explain;
//   unresolved  "lookup_failed" — a read failed, so nothing is proven; or "evidence" — the net
//               position disagrees with our books in the direction this order would have moved
//               it (an entry: unexplained quantity; an exit: our quantity is already gone).
//
// Rule 1 of the audit: "not found" is never proven on one read — the order book is eventually
// consistent and has been seen to omit live orders. Reads are spaced 0 s, 2.5 s, 2.5 s (within
// getOrderBook's 1 req/s limit). Each read is lane-scoped: a live order is looked up in the live
// book only.

import type { Database } from "bun:sqlite";
import type { Broker, BrokerOrder, BrokerOrderStatus, BrokerPosition, BrokerTrade, OrderId } from "../broker/types.ts";
import { auditRepo, type OrderIntentRecord } from "../store/repositories.ts";
import { config } from "../config.ts";
import { istYYMMDD } from "./ordertag.ts";

/** Delays before each order-book read: 3 reads over ~5 s. */
export const DEFAULT_LOOKUP_DELAYS_MS: readonly number[] = [0, 2500, 2500];
/**
 * Decided (lead, R1 follow-up): a protective leg (stop / target / flatten / square-off) is read
 * faster — 3 reads over ~3 s — because the position may be naked while it is unresolved.
 */
export const DEFAULT_PROTECTIVE_LOOKUP_DELAYS_MS: readonly number[] = [0, 1500, 1500];

export type Resolution =
  | {
      kind: "found";
      /** "shape" (R1 re-verify N1): echo unproven, matched by shape — exactly one candidate. */
      via: "orderbook" | "tradebook" | "shape";
      orderId: OrderId;
      /** The broker's view of the order (order-book hits; trade-book hits are "complete"). */
      status: BrokerOrderStatus;
      triggerPrice?: number;
      limitPrice?: number;
      /** R1b — the broker's average fill price and cumulative filled quantity, when known. */
      avgPrice?: number;
      filledQty?: number;
    }
  | { kind: "absent" }
  | { kind: "unresolved"; reason: UnresolvedReason; detail: string };

/**
 * Why an unknown order could not be settled:
 *   lookup_failed   a read failed — nothing proven
 *   evidence        the net position moved the way this order would have moved it
 *   echo_unverified not found, but nothing proved the book echoes ordertag (R1a review H1)
 *   mismatch        an order carries the tag but is not this order (side / qty / instrument)
 *   capacity        (placement) the exit-capacity guard refused: another exit may still be working
 */
export type UnresolvedReason = "lookup_failed" | "evidence" | "echo_unverified" | "mismatch" | "capacity";

/** R1a review M6 — the resolver's own read timeout (shorter than the client default). */
export const DEFAULT_RESOLVER_READ_TIMEOUT_MS = 2000;
/** R1a review H4 — wait before re-reading a net book that looks like evidence. */
export const DEFAULT_EVIDENCE_RECHECK_MS = 2000;

export interface UnknownOrderResolverDeps {
  broker: Broker;
  db: Database;
  /** Injected so tests do not wait ~5 s. */
  sleep?: (ms: number) => Promise<void>;
  /** Delay before each order-book read (default: entries 0 / 2.5 / 2.5 s, protective legs 0 / 1.5 / 1.5 s; set → both). */
  delaysMs?: readonly number[];
  /**
   * R1a review H1 — does Angel's order book echo ordertag? Unverified until the live canary
   * proves it (config ORDERTAG_ECHO_VERIFIED, default false). While false, "not found" counts as
   * absent ONLY if the same read showed one of today's known tagged orders with its tag.
   */
  ordertagEchoVerified?: boolean;
  /** Minimum spacing between order-book reads on the broker (shared; default 1000 ms). */
  minReadIntervalMs?: number;
  /** Timeout for each of the resolver's reads (default 2 s). */
  readTimeoutMs?: number;
  /** Delay before re-reading the net book when it looks like evidence (default 2 s). */
  evidenceRecheckMs?: number;
  /** Clock (IST day of a tag vs today). */
  now?: () => Date;
  /**
   * R1 final (L2) — the instrument's real tick for a symbol (the scrip master), used for the shape
   * tolerance of a legacy row without a tick snapshot. The tolerance is the larger of the two.
   */
  tickSizeFor?: (symbol: string) => number | undefined;
}

const realSleep = (ms: number): Promise<void> => (ms > 0 ? new Promise((r) => setTimeout(r, ms)) : Promise.resolve());

/** R1a review H3 — one shared order-book read clock per broker (getOrderBook allows 1 req/s). */
const lastBookReadAt = new WeakMap<Broker, number>();

export class UnknownOrderResolver {
  private readonly broker: Broker;
  private readonly db: Database;
  private readonly sleep: (ms: number) => Promise<void>;
  private readonly delaysMs: readonly number[];
  private readonly protectiveDelaysMs: readonly number[];
  private readonly echoVerified: boolean;
  private readonly minReadIntervalMs: number;
  private readonly readTimeoutMs: number;
  private readonly evidenceRecheckMs: number;
  private readonly now: () => Date;
  private readonly tickSizeFor: ((symbol: string) => number | undefined) | undefined;

  constructor(deps: UnknownOrderResolverDeps) {
    this.tickSizeFor = deps.tickSizeFor;
    this.now = deps.now ?? (() => new Date());
    this.broker = deps.broker;
    this.db = deps.db;
    this.sleep = deps.sleep ?? realSleep;
    this.delaysMs = deps.delaysMs ?? DEFAULT_LOOKUP_DELAYS_MS;
    this.protectiveDelaysMs = deps.delaysMs ?? DEFAULT_PROTECTIVE_LOOKUP_DELAYS_MS;
    this.echoVerified = deps.ordertagEchoVerified ?? config.ordertagEchoVerified;
    this.minReadIntervalMs = deps.minReadIntervalMs ?? 1000;
    this.readTimeoutMs = deps.readTimeoutMs ?? DEFAULT_RESOLVER_READ_TIMEOUT_MS;
    this.evidenceRecheckMs = deps.evidenceRecheckMs ?? DEFAULT_EVIDENCE_RECHECK_MS;
  }

  /** The enforced spacing between order-book reads on this broker (shared by every resolver). */
  readSpacingMs(): number {
    return this.minReadIntervalMs;
  }

  /**
   * `opts.delaysMs` overrides the read schedule — e.g. a single read for an intent left over
   * from before a restart (minutes old, so eventual consistency no longer matters).
   */
  async resolve(
    intent: OrderIntentRecord,
    opts: { delaysMs?: readonly number[]; book?: readonly BrokerOrder[] } = {},
  ): Promise<Resolution> {
    const tag = intent.ordertag;
    const lane = intent.mode;
    const read = { timeoutMs: this.readTimeoutMs };
    const known = this.knownTaggedOrders(intent);

    // 1. The order book, by tag, several times.
    let failedReads = 0;
    let lastError = "";
    let echoProven = this.echoVerified;
    // R1 final (L1) — every shape match seen on ANY read of the schedule (latest view per id).
    const seenShape = new Map<string, BrokerOrder>();
    const schedule = opts.book ? [0] : (opts.delaysMs ?? (intent.role === "E" ? this.delaysMs : this.protectiveDelaysMs));
    for (const delay of schedule) {
      if (!opts.book) await this.sleep(Math.max(delay, this.limiterWaitMs()));
      let book: readonly BrokerOrder[];
      if (opts.book) {
        book = opts.book; // R1 review 2 (H3): the supervisor's pass snapshot — no extra read
      } else {
        try {
          book = await this.broker.listOrders(lane, read);
        } catch (e) {
          failedReads += 1;
          lastError = errMsg(e);
          continue;
        } finally {
          lastBookReadAt.set(this.broker, performance.now());
        }
      }
      if (intent.role === "S" || intent.role === "T") for (const m of this.shapeMatches(intent, book)) seenShape.set(m.orderId, m);
      const hit = book.find((o) => o.ordertag === tag);
      if (hit) {
        // R1 review (part 1, H2) — an order placed BEFORE this intent existed cannot be it (a tag
        // re-used after a same-day DB restore). 2 s of slack for second-resolution broker clocks.
        const early = hit.placedAtMs !== undefined && hit.placedAtMs < Date.parse(intent.createdAt) - 2000;
        const mismatch = early ? `placed ${new Date(hit.placedAtMs!).toISOString()} before the intent` : this.mismatch(intent, hit.symbol, hit.side, hit.qty, hit.instrument);
        if (mismatch) return this.mismatched(intent, hit.orderId, mismatch);
        const found: Resolution = { kind: "found", via: "orderbook", orderId: hit.orderId, status: hit.status };
        if (hit.triggerPrice !== undefined) found.triggerPrice = hit.triggerPrice;
        if (hit.limitPrice !== undefined) found.limitPrice = hit.limitPrice;
        if (hit.avgPrice !== undefined) found.avgPrice = hit.avgPrice;
        if (hit.filledQty !== undefined) found.filledQty = hit.filledQty;
        if ((found.status === "complete" || (found.filledQty ?? 0) > 0) && found.avgPrice === undefined) {
          // C1 — an executed order with no price in the book: price it from the trade book.
          const px = await this.tradePrice(lane, hit.orderId);
          if (px !== undefined) found.avgPrice = px;
        }
        return found;
      }
      // H1 — this read proves the book echoes tags if an order we KNOW we tagged shows its tag.
      if (!echoProven && book.some((o) => o.ordertag !== undefined && known.get(o.orderId) === o.ordertag)) echoProven = true;
    }
    if (failedReads > 0) {
      return { kind: "unresolved", reason: "lookup_failed", detail: `order book: ${failedReads} failed read(s): ${lastError}` };
    }

    // 2. The trade book, by tag (an order that filled and dropped off a lagging order book).
    let trades: BrokerTrade[] | null = null;
    if (this.broker.listTrades) {
      try {
        trades = await this.broker.listTrades(lane, read);
        const hits = trades.filter((t) => t.ordertag === tag);
        if (hits.length > 0) {
          const first = hits[0]!;
          const qty = hits.reduce((n, t) => n + t.qty, 0);
          const mismatch = this.mismatch(intent, first.symbol, first.side, qty <= intent.qty ? intent.qty : qty, first.instrument);
          if (mismatch) return this.mismatched(intent, first.orderId, mismatch);
          const found: Resolution = { kind: "found", via: "tradebook", orderId: first.orderId, status: qty >= intent.qty ? "complete" : "open", filledQty: qty };
          const priced = hits.filter((t) => t.price !== undefined);
          if (priced.length > 0) found.avgPrice = priced.reduce((v, t) => v + t.qty * t.price!, 0) / priced.reduce((n, t) => n + t.qty, 0);
          return found;
        }
      } catch (e) {
        return { kind: "unresolved", reason: "lookup_failed", detail: `trade book: ${errMsg(e)}` };
      }
    }

    // 3. The net position: does the broker hold what our books say it should? A lagging net book
    //    is re-read once after a short delay before it counts as evidence (H4).
    let check = await this.netCheck(intent);
    if (check.kind === "unresolved" && check.reason === "evidence") {
      await this.sleep(this.evidenceRecheckMs);
      check = await this.netCheck(intent);
    }
    if (check.kind !== "absent") return check;

    // An exit leg tagged on an EARLIER IST day was a DAY order: it expired at that day's close, so
    // not being in today's book is conclusive without any echo proof.
    const priorDay = intent.role !== "E" && intent.ordertag.slice(1, 7) < istYYMMDD(this.now());
    // H1 — "not found" proves absence only if the book is known to echo our tags.
    if (!echoProven && !priorDay && (intent.role === "S" || intent.role === "T")) {
      // R1 re-verify N1(b) — without a proven echo, a protective leg is judged by SHAPE: exactly
      // one untracked matching order in the book IS it; none, with the broker holding the qty
      // (checked above) and no matching execution in the trade book, proves it absent.
      const matches = [...seenShape.values()];
      if (matches.length === 1) {
        const m = matches[0]!;
        const found: Resolution = { kind: "found", via: "shape", orderId: m.orderId, status: m.status };
        if (m.triggerPrice !== undefined) found.triggerPrice = m.triggerPrice;
        if (m.limitPrice !== undefined) found.limitPrice = m.limitPrice;
        if (m.avgPrice !== undefined) found.avgPrice = m.avgPrice;
        if (m.filledQty !== undefined) found.filledQty = m.filledQty;
        return found;
      }
      if (matches.length > 1) {
        return { kind: "unresolved", reason: "echo_unverified", detail: `${matches.length} orders match its shape` };
      }
      if (trades === null) {
        return { kind: "unresolved", reason: "echo_unverified", detail: "no echo and no trade book: absence cannot be proven" };
      }
      const tracked = this.trackedIds();
      const executions = trades.filter(
        (t) => t.side === intent.side && bareSymbol(t.symbol) === bareSymbol(intent.symbol) && !tracked.has(t.orderId),
      );
      if (executions.length > 0) {
        return { kind: "unresolved", reason: "echo_unverified", detail: "an untracked execution could be it" };
      }
      return { kind: "absent" };
    }
    if (!echoProven && !priorDay) {
      return {
        kind: "unresolved",
        reason: "echo_unverified",
        detail: "not found, but no order-book read proved that ordertag is echoed (ORDERTAG_ECHO_VERIFIED is off)",
      };
    }
    return { kind: "absent" };
  }

  /** The net-position cross-check (no reads of the order book). */
  private async netCheck(intent: OrderIntentRecord): Promise<Resolution> {
    const lane = intent.mode;
    const read = { timeoutMs: this.readTimeoutMs };
    let net: BrokerPosition[];
    try {
      net = await this.broker.listOpenPositions(lane, read);
    } catch (e) {
      return { kind: "unresolved", reason: "lookup_failed", detail: `net position: ${errMsg(e)}` };
    }
    let held = net
      .filter((p) => matchesInstrument(p, intent) && !p.holdingSale && (p.side ?? "LONG") === intent.positionSide)
      .reduce((n, p) => n + p.qty, 0);
    // R1b — a CNC long bought on an earlier day lives in HOLDINGS, not in the day's net book
    // (and a DELIVERY sale today reduces it).
    if (intent.product === "CNC" && intent.positionSide === "LONG" && this.broker.listHoldings) {
      try {
        const holdings = await this.broker.listHoldings(lane, read);
        held += holdings.filter((h) => matchesInstrument(h, intent)).reduce((n, h) => n + h.qty, 0);
        held -= net.filter((p) => matchesInstrument(p, intent) && p.holdingSale).reduce((n, p) => n + p.qty, 0);
      } catch (e) {
        return { kind: "unresolved", reason: "lookup_failed", detail: `holdings: ${errMsg(e)}` };
      }
    }
    const others = this.openQtyExcluding(intent);
    if (intent.role === "E") {
      // Without this entry, the broker should hold exactly our other open quantity.
      if (held > others) {
        return { kind: "unresolved", reason: "evidence", detail: `broker holds ${held}, our other open positions ${others}` };
      }
    } else {
      // An exit leg: the broker should still hold this position's quantity on top of the others.
      const expected = others + intent.qty;
      if (held < expected) {
        return { kind: "unresolved", reason: "evidence", detail: `broker holds ${held}, expected ${expected}` };
      }
    }
    return { kind: "absent" };
  }

  /**
   * R1 final nit — fresh reads of the order book on the protective schedule: true only when EVERY
   * read succeeded and showed neither the intent's tag nor an order of its shape.
   */
  async shapeAbsentOverSchedule(intent: OrderIntentRecord): Promise<boolean> {
    const read = { timeoutMs: this.readTimeoutMs };
    for (const delay of this.protectiveDelaysMs) {
      await this.sleep(Math.max(delay, this.limiterWaitMs()));
      let book: readonly BrokerOrder[];
      try {
        book = await this.broker.listOrders(intent.mode, read);
      } catch {
        return false;
      } finally {
        lastBookReadAt.set(this.broker, performance.now());
      }
      if (book.some((o) => o.ordertag === intent.ordertag) || this.shapeMatches(intent, book).length > 0) return false;
    }
    return true;
  }

  /** N1(b) — untracked working / complete orders in `book` shaped exactly like `intent`. */
  shapeMatches(intent: OrderIntentRecord, book: readonly BrokerOrder[]): BrokerOrder[] {
    const tracked = this.trackedIds();
    const pos = intent.positionId !== null ? this.db.query<{ t: number | null }, [number]>("SELECT inst_tick_size AS t FROM positions WHERE id = ?").get(intent.positionId) : null;
    let real: number | undefined;
    try {
      real = this.tickSizeFor?.(bareSymbol(intent.symbol));
    } catch {
      real = undefined;
    }
    const tick = Math.max(pos?.t ?? 0.05, real ?? 0) + 1e-9;
    return book.filter((o) => {
      if (o.status !== "open" && o.status !== "complete") return false;
      if (tracked.has(o.orderId) || o.side !== intent.side) return false;
      // MCX M1 — the same contract is exchange + token (MCX shares 117 tokens with NSE / NFO).
      const same = o.instrument && intent.instToken
        ? o.instrument.token === intent.instToken && (intent.instExchange === null || o.instrument.exchange === intent.instExchange)
        : bareSymbol(o.symbol) === bareSymbol(intent.symbol);
      if (!same || o.qty !== intent.qty) return false;
      if (intent.role === "S") {
        if (o.triggerPrice === undefined || intent.triggerPrice === null || Math.abs(o.triggerPrice - intent.triggerPrice) > tick) return false;
      } else if (o.triggerPrice !== undefined || o.limitPrice === undefined || intent.limitPrice === null || Math.abs(o.limitPrice - intent.limitPrice) > tick) {
        return false;
      }
      return !(o.placedAtMs !== undefined && o.placedAtMs < Date.parse(intent.createdAt) - 2000);
    });
  }

  /** Every broker order id our books already own (positions legs + intents). */
  private trackedIds(): Set<string> {
    const ids = new Set<string>();
    for (const r of this.db.query<{ b: string }, []>("SELECT broker_order_id AS b FROM orders WHERE broker_order_id IS NOT NULL").all()) ids.add(r.b);
    for (const r of this.db
      .query<{ e: string | null; s: string | null; t: string | null; f: string | null }, []>(
        "SELECT entry_order_id AS e, sl_order_id AS s, target_order_id AS t, flatten_order_id AS f FROM positions",
      )
      .all()) {
      for (const id of [r.e, r.s, r.t, r.f]) if (id) ids.add(id);
    }
    return ids;
  }

  /** How long until the shared 1 req/s order-book budget allows another read. */
  private limiterWaitMs(): number {
    const last = lastBookReadAt.get(this.broker);
    if (last === undefined) return 0;
    return Math.max(0, Math.ceil(this.minReadIntervalMs - (performance.now() - last)));
  }

  /** Today's orders we placed with a tag and know the broker id of (the echo proof set). */
  private knownTaggedOrders(intent: OrderIntentRecord): Map<string, string> {
    const m = new Map<string, string>();
    const yymmdd = intent.ordertag.slice(1, 7);
    const rows = this.db
      .query<{ b: string; t: string }, [string, string]>(
        "SELECT broker_order_id AS b, ordertag AS t FROM orders WHERE broker_order_id IS NOT NULL AND mode = ? AND ordertag LIKE ?",
      )
      .all(intent.mode, `B${yymmdd}%`);
    for (const r of rows) m.set(r.b, r.t);
    return m;
  }

  /** M3 — does a tagged order really look like this intent (tags can be reused after a DB restore)? */
  private mismatch(
    intent: OrderIntentRecord,
    symbol: string,
    side: "BUY" | "SELL",
    qty: number,
    instrument: { exchange: string; token: string } | undefined,
  ): string | null {
    const sameInstrument =
      instrument && intent.instExchange && intent.instToken
        ? instrument.exchange === intent.instExchange && instrument.token === intent.instToken
        : bareSymbol(symbol) === bareSymbol(intent.symbol);
    if (!sameInstrument) return `instrument ${symbol} ≠ ${intent.symbol}`;
    if (side !== intent.side) return `side ${side} ≠ ${intent.side}`;
    if (qty !== intent.qty) return `qty ${qty} ≠ ${intent.qty}`;
    return null;
  }

  private mismatched(intent: OrderIntentRecord, orderId: OrderId, why: string): Resolution {
    auditRepo.append(
      this.db,
      "error",
      JSON.stringify({ ordertag: intent.ordertag, orderId, positionId: intent.positionId, why }),
      "P1",
      "alert:P1:ordertag_mismatch",
    );
    return { kind: "unresolved", reason: "mismatch", detail: `${orderId} carries ${intent.ordertag} but ${why}` };
  }

  /** The VWAP of an order's executions in the trade book, if any. */
  private async tradePrice(lane: OrderIntentRecord["mode"], orderId: OrderId): Promise<number | undefined> {
    if (!this.broker.listTrades) return undefined;
    try {
      const t = (await this.broker.listTrades(lane, { timeoutMs: this.readTimeoutMs })).filter((x) => x.orderId === orderId && x.price !== undefined);
      if (t.length === 0) return undefined;
      return t.reduce((v, x) => v + x.qty * x.price!, 0) / t.reduce((n, x) => n + x.qty, 0);
    } catch {
      return undefined;
    }
  }

  /** Open quantity our books hold on the intent's symbol + side + lane, excluding its own position. */
  private openQtyExcluding(intent: OrderIntentRecord): number {
    const row = this.db
      .query<{ n: number | null }, [string, string, string, number, string | null, string | null]>(
        `SELECT SUM(p.qty - COALESCE((SELECT SUM(COALESCE(o.filled_qty, 0)) FROM orders o
                  WHERE o.position_id = p.id AND o.role IN ('S','T','F','Q')), 0)) AS n
           FROM positions p
          WHERE p.status = 'open' AND p.symbol = ? AND p.side = ? AND p.mode = ? AND p.id != ?
            AND (? IS NULL OR p.inst_token IS NULL OR p.inst_token = ?)`,
      )
      .get(intent.symbol, intent.positionSide, intent.mode, intent.positionId ?? -1, intent.instToken, intent.instToken);
    return row?.n ?? 0;
  }
}

/** Same contract: by instrument key when both sides have one, else by symbol. */
function matchesInstrument(p: BrokerPosition, intent: OrderIntentRecord): boolean {
  if (p.instrument && intent.instExchange && intent.instToken) {
    return p.instrument.exchange === intent.instExchange && p.instrument.token === intent.instToken;
  }
  return p.symbol === intent.symbol;
}

/** "RELIANCE-EQ" → "RELIANCE" (books may report the trading symbol or the bare name). */
function bareSymbol(s: string): string {
  return s.replace(/-EQ$/, "");
}

function errMsg(e: unknown): string {
  return e instanceof Error ? e.message : String(e);
}
