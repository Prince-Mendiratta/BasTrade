// RoutingBroker — implements the Broker port; holds an AngelBroker + a PaperBroker and
// dispatches each call to one of them based on per-symbol mode (with a global override).
//
// Resolution rule for a symbol:
//   mode = (settings.global_paper_mode = 1 OR symbol.paper_mode = 1) ? 'paper' : 'live'
// Methods without a symbol (`listOpenPositions`, `listOrders`, `onOrderUpdate`,
// `cancelOrder` for an existing id) work as follows:
//   • listOpenPositions / listOrders — merge BOTH brokers, tagged with mode='paper'|'live'.
//   • onOrderUpdate — subscribe to BOTH; the returned unsubscribe detaches from both.
//   • cancelOrder(orderId) — look at the id prefix. Paper ids start with "paper-"; everything
//     else routes to live.
//
// canChangeMode(symbol) is a side-channel helper the dashboard's mode-toggle route consults
// BEFORE writing the new mode; the actual DB write of the mode column lives in the dashboard
// handler (Batch J), so the RoutingBroker only exposes the read-only check here.
//
// Constructor: { db, paper, live }.

import type { Database } from "bun:sqlite";
import type {
  Broker,
  BrokerOrder,
  BrokerPosition,
  BrokerTrade,
  LtpSource,
  ReadOpts,
  OrderId,
  OrderSpec,
  PlacedOrder,
  OrderUpdate,
  OrderUpdateHandler,
  ProtectiveOrderResult,
} from "./types.ts";
import type { Product } from "../engine/types.ts";
import { positionsRepo, settingsRepo, symbolsRepo } from "../store/repositories.ts";

export interface RoutingBrokerDeps {
  db: Database;
  paper: Broker;
  live: Broker;
}

export type RoutingMode = "paper" | "live";

/** Result of canChangeMode — the dashboard's mode-toggle handler consumes this. */
export type CanChangeModeResult = { ok: true } | { ok: false; reason: string };

/** Prefix used by every PaperBroker order id. Lets cancelOrder route without a DB lookup. */
const PAPER_ORDER_ID_PREFIX = "paper-";

/**
 * Standalone routing-mode resolver (J.2). Used by both RoutingBroker (to pick the underlying
 * broker for each call) and the webhook (to pick the per-mode day_state counters that flow
 * into `decide()`). Keeping the logic in one place means a future tweak to the routing rule
 * (e.g. per-symbol overrides) automatically applies everywhere — no chance of the broker and
 * the gauntlet disagreeing on which lane a symbol is in.
 *
 * Rule: global override wins. When `settings.global_paper_mode` is ON every symbol routes to
 * paper regardless of its own `paper_mode` flag. Otherwise the per-symbol flag decides.
 */
export function resolveMode(db: Database, symbol: string): RoutingMode {
  if (settingsRepo.get(db).globalPaperMode) return "paper";
  if (symbolsRepo.get(db, symbol)?.paperMode === true) return "paper";
  return "live";
}

export class RoutingBroker implements Broker {
  private readonly db: Database;
  private readonly paper: Broker;
  private readonly live: Broker;

  constructor(deps: RoutingBrokerDeps) {
    this.db = deps.db;
    this.paper = deps.paper;
    this.live = deps.live;
  }

  // ── Routing decision ──────────────────────────────────────────────────────

  /**
   * Resolve which lane handles `symbol`. Delegates to the standalone {@link resolveMode}
   * helper so the broker AND the webhook's day-state assembly use the SAME rule (J.2).
   */
  resolveMode(symbol: string): RoutingMode {
    return resolveMode(this.db, symbol);
  }

  /** Pick the underlying broker for `symbol` based on the resolved mode. */
  private brokerFor(symbol: string): Broker {
    return this.resolveMode(symbol) === "paper" ? this.paper : this.live;
  }

  /** The underlying broker of a lane. */
  private laneBroker(mode: RoutingMode): Broker {
    return mode === "paper" ? this.paper : this.live;
  }

  // ── Symbol-routed methods ─────────────────────────────────────────────────

  /**
   * Batch B — the single order-construction seam. `spec.mode` is authoritative whenever present:
   * an entry carries the gauntlet's lane (K.3) and a stop / target / flatten carries the
   * POSITION's persisted mode, so a global_paper_mode flip can never move a position's
   * protection to the other lane. Only a spec without a mode (legacy callers) falls back to a
   * fresh resolveMode read.
   */
  placeOrder(spec: OrderSpec): Promise<PlacedOrder> {
    const lane = spec.mode ?? this.resolveMode(spec.symbol);
    const broker = lane === "paper" ? this.paper : this.live;
    return broker.placeOrder(spec);
  }

  /** Wave 2 R1b — modify by the spec's lane (the position's mode), like placeOrder. */
  modifyOrder(orderId: OrderId, spec: OrderSpec): Promise<PlacedOrder> {
    const lane = spec.mode ?? (orderId.startsWith(PAPER_ORDER_ID_PREFIX) ? "paper" : "live");
    const b = this.laneBroker(lane);
    if (!b.modifyOrder) return Promise.reject(new Error(`RoutingBroker: the ${lane} broker cannot modify orders`));
    return b.modifyOrder(orderId, spec);
  }

  placeMarketBuy(
    symbol: string,
    qty: number,
    product: Product,
    mode?: RoutingMode,
  ): Promise<OrderId> {
    // K.3 — honour the gauntlet-resolved lane when present. A `mode` on the intent means
    // the engine already evaluated against that lane's capital + halt counters; we MUST
    // place the order there, even if global_paper_mode has since flipped. When absent
    // (legacy call sites or hand-built intents in tests) we fall back to a fresh
    // resolveMode read — the existing behaviour.
    const lane = mode ?? this.resolveMode(symbol);
    const broker = lane === "paper" ? this.paper : this.live;
    return broker.placeMarketBuy(symbol, qty, product);
  }

  placeMarketSell(symbol: string, qty: number, product: Product): Promise<OrderId> {
    return this.brokerFor(symbol).placeMarketSell(symbol, qty, product);
  }

  placeStopLoss(
    symbol: string,
    qty: number,
    triggerPrice: number,
    product: Product,
  ): Promise<ProtectiveOrderResult> {
    return this.brokerFor(symbol).placeStopLoss(symbol, qty, triggerPrice, product);
  }

  placeTarget(
    symbol: string,
    qty: number,
    limitPrice: number,
    product: Product,
  ): Promise<ProtectiveOrderResult> {
    return this.brokerFor(symbol).placeTarget(symbol, qty, limitPrice, product);
  }

  /**
   * getLtp delegates to LIVE — paper does not subscribe its own feed (it shares the live
   * WebSocket cache). The PaperBroker's own getLtp would otherwise just delegate to the
   * same LtpSource anyway; going via live keeps the call path uniform.
   */
  getLtp(symbol: string): number {
    return this.live.getLtp(symbol);
  }

  /** F3 review MEDIUM-4 — follows getLtp (the shared live feed). */
  getLastLtp(symbol: string): { price: number; ageMs: number } | undefined {
    return this.live.getLastLtp?.(symbol);
  }

  /** v2 Batch A — tick age follows getLtp (the shared live feed). */
  getLtpAgeUs(symbol: string): number | undefined {
    return this.live.getLtpAgeUs?.(symbol);
  }

  // ── Cross-broker methods ──────────────────────────────────────────────────

  /**
   * cancelOrder routes by id prefix: PaperBroker mints "paper-*" ids; everything else is
   * a live broker order. A bare lookup against paper_orders would also work but the
   * prefix is faster + sufficient (PaperBroker.cancelOrder is itself a no-op for unknown
   * ids, so a misroute can only fail silently in the paper lane — not lose live money).
   */
  cancelOrder(orderId: OrderId): Promise<void> {
    if (orderId.startsWith(PAPER_ORDER_ID_PREFIX)) {
      return this.paper.cancelOrder(orderId);
    }
    return this.live.cancelOrder(orderId);
  }

  /** Merge BOTH brokers' positions, tagging each with mode='paper'|'live'. */
  async listOpenPositions(mode?: RoutingMode, opts?: ReadOpts): Promise<BrokerPosition[]> {
    // R1a — a lane-scoped read touches only that lane's broker.
    if (mode !== undefined) {
      const rows = await this.laneBroker(mode).listOpenPositions(undefined, opts);
      return rows.map((p) => ({ ...p, mode }));
    }
    const [paper, live] = await Promise.all([
      this.paper.listOpenPositions(),
      this.live.listOpenPositions(),
    ]);
    return [
      ...paper.map((p) => ({ ...p, mode: "paper" as const })),
      ...live.map((p) => ({ ...p, mode: "live" as const })),
    ];
  }

  /** Merge BOTH brokers' order books, tagging each with mode. */
  async listOrders(mode?: RoutingMode, opts?: ReadOpts): Promise<BrokerOrder[]> {
    // R1a — a lane-scoped read touches only that lane's broker.
    if (mode !== undefined) {
      const rows = await this.laneBroker(mode).listOrders(undefined, opts);
      return rows.map((o) => ({ ...o, mode }));
    }
    const [paper, live] = await Promise.all([this.paper.listOrders(), this.live.listOrders()]);
    return [
      ...paper.map((o) => ({ ...o, mode: "paper" as const })),
      ...live.map((o) => ({ ...o, mode: "live" as const })),
    ];
  }

  /** R1b — delivery holdings of one lane (the live broker's; paper has none). */
  async listHoldings(mode: RoutingMode = "live", opts?: ReadOpts): Promise<BrokerPosition[]> {
    const b = this.laneBroker(mode);
    return b.listHoldings ? b.listHoldings(undefined, opts) : [];
  }

  /**
   * Wave 2 R1a — the trade book: one lane when `mode` is given, else both (a lane whose broker
   * has no trade book contributes nothing).
   */
  async listTrades(mode?: RoutingMode, opts?: ReadOpts): Promise<BrokerTrade[]> {
    const read = async (m: RoutingMode): Promise<BrokerTrade[]> => {
      const b = this.laneBroker(m);
      return b.listTrades ? (await b.listTrades(undefined, opts)).map((t) => ({ ...t, mode: m })) : [];
    };
    if (mode !== undefined) return read(mode);
    const [paper, live] = await Promise.all([read("paper"), read("live")]);
    return [...paper, ...live];
  }

  /**
   * Subscribe the same handler to BOTH brokers' order-update streams. The OrderManager
   * registers exactly once via Broker.onOrderUpdate; this fan-out is what lets a single
   * subscription receive paper fills AND live fills.
   */
  onOrderUpdate(handler: OrderUpdateHandler): () => void {
    const offPaper = this.paper.onOrderUpdate(handler);
    const offLive = this.live.onOrderUpdate(handler);
    return () => {
      offPaper();
      offLive();
    };
  }

  // ── Mode-change guard (consumed by the dashboard's symbol mode-toggle) ───

  /**
   * Mode-change predicate: is `symbol` safe to flip between paper and live? The guard
   * rejects when ANY open or pending position exists for that symbol — an in-flight or
   * filled paper position must NOT suddenly route its protective fills through the live
   * broker (and vice versa). Operator must close all positions for that symbol first.
   */
  canChangeMode(symbol: string): CanChangeModeResult {
    if (positionsRepo.hasActiveBySymbol(this.db, symbol)) {
      return { ok: false, reason: "open_position" };
    }
    return { ok: true };
  }
}

// Re-export LtpSource so dependents importing the RoutingBroker don't double-import.
export type { LtpSource };
