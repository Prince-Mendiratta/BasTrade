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
import type { Broker, BrokerOrder, BrokerOrderStatus, BrokerPosition, OrderId } from "../broker/types.ts";
import type { OrderIntentRecord } from "../store/repositories.ts";

/** Delays before each order-book read: 3 reads over ~5 s. */
export const DEFAULT_LOOKUP_DELAYS_MS: readonly number[] = [0, 2500, 2500];

export type Resolution =
  | {
      kind: "found";
      via: "orderbook" | "tradebook";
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
  | { kind: "unresolved"; reason: "lookup_failed" | "evidence"; detail: string };

export interface UnknownOrderResolverDeps {
  broker: Broker;
  db: Database;
  /** Injected so tests do not wait ~5 s. */
  sleep?: (ms: number) => Promise<void>;
  /** Delay before each order-book read (default 0, 2.5 s, 2.5 s). */
  delaysMs?: readonly number[];
}

const realSleep = (ms: number): Promise<void> => (ms > 0 ? new Promise((r) => setTimeout(r, ms)) : Promise.resolve());

export class UnknownOrderResolver {
  private readonly broker: Broker;
  private readonly db: Database;
  private readonly sleep: (ms: number) => Promise<void>;
  private readonly delaysMs: readonly number[];

  constructor(deps: UnknownOrderResolverDeps) {
    this.broker = deps.broker;
    this.db = deps.db;
    this.sleep = deps.sleep ?? realSleep;
    this.delaysMs = deps.delaysMs ?? DEFAULT_LOOKUP_DELAYS_MS;
  }

  /**
   * `opts.delaysMs` overrides the read schedule — e.g. a single read for an intent left over
   * from before a restart (minutes old, so eventual consistency no longer matters).
   */
  async resolve(intent: OrderIntentRecord, opts: { delaysMs?: readonly number[] } = {}): Promise<Resolution> {
    const tag = intent.ordertag;
    const lane = intent.mode;

    // 1. The order book, by tag, several times.
    let failedReads = 0;
    let lastError = "";
    for (const delay of opts.delaysMs ?? this.delaysMs) {
      await this.sleep(delay);
      let book: BrokerOrder[];
      try {
        book = await this.broker.listOrders(lane);
      } catch (e) {
        failedReads += 1;
        lastError = errMsg(e);
        continue;
      }
      const hit = book.find((o) => o.ordertag === tag);
      if (hit) {
        const found: Resolution = { kind: "found", via: "orderbook", orderId: hit.orderId, status: hit.status };
        if (hit.triggerPrice !== undefined) found.triggerPrice = hit.triggerPrice;
        if (hit.limitPrice !== undefined) found.limitPrice = hit.limitPrice;
        if (hit.avgPrice !== undefined) found.avgPrice = hit.avgPrice;
        if (hit.filledQty !== undefined) found.filledQty = hit.filledQty;
        return found;
      }
    }
    if (failedReads > 0) {
      return { kind: "unresolved", reason: "lookup_failed", detail: `order book: ${failedReads} failed read(s): ${lastError}` };
    }

    // 2. The trade book, by tag (an order that filled and dropped off a lagging order book).
    if (this.broker.listTrades) {
      try {
        const hit = (await this.broker.listTrades(lane)).find((t) => t.ordertag === tag);
        if (hit) {
          const found: Resolution = { kind: "found", via: "tradebook", orderId: hit.orderId, status: "complete", filledQty: hit.qty };
          if (hit.price !== undefined) found.avgPrice = hit.price;
          return found;
        }
      } catch (e) {
        return { kind: "unresolved", reason: "lookup_failed", detail: `trade book: ${errMsg(e)}` };
      }
    }

    // 3. The net position: does the broker hold what our books say it should?
    let net: BrokerPosition[];
    try {
      net = await this.broker.listOpenPositions(lane);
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
        const holdings = await this.broker.listHoldings(lane);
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

  /** Open quantity our books hold on the intent's symbol + side + lane, excluding its own position. */
  private openQtyExcluding(intent: OrderIntentRecord): number {
    const row = this.db
      .query<{ n: number | null }, [string, string, string, number]>(
        `SELECT SUM(qty) AS n FROM positions
          WHERE status = 'open' AND symbol = ? AND side = ? AND mode = ? AND id != ?`,
      )
      .get(intent.symbol, intent.positionSide, intent.mode, intent.positionId ?? -1);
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

function errMsg(e: unknown): string {
  return e instanceof Error ? e.message : String(e);
}
