// Minimal periodic order-book poller — production plumbing for the order-update seam.
//
// The proper production path is the SmartAPI WSOrderUpdates push feed (research §3); a
// REST poller of getOrderBook is the simple v1 fallback (rate-limited 1 req/s). We diff each
// poll against the previous snapshot and emit a normalised FILLED/CANCELLED/REJECTED order
// update via AngelBroker.emitOrderUpdate() — which already drives every subscriber registered
// through Broker.onOrderUpdate (including OrderManager.handleOrderUpdate).
//
// Tests do NOT need this: the e2e calls angelBroker.emitOrderUpdate() directly, which is the
// same code path the poller drives. So this module is exercised in production only and stays
// small, dependency-free, and easy to swap for WSOrderUpdates later.

import type { AngelBroker } from "./angel.ts";
import type { BrokerOrder, BrokerOrderStatus, OrderUpdate, OrderUpdateStatus } from "./types.ts";
import { getLogger } from "../observability/logger.ts";
import { getMetrics } from "../observability/metrics.ts";

/** SmartAPI getOrderBook is rate-limited at 1 req/s — poll a touch slower. */
const DEFAULT_INTERVAL_MS = 2000;

/**
 * Structural broker type the poller needs — narrows AngelBroker to the two methods this
 * module actually calls, so a unit test can drop in a tiny fake without constructing the
 * full Angel adapter. Production passes a real `AngelBroker`, which satisfies this shape.
 */
export interface PollableBroker {
  listOrders(): Promise<readonly BrokerOrder[]>;
  /** R1 review 2 (L4) — awaited: a handler failure leaves the order unmarked (re-polled). */
  emitOrderUpdate(update: OrderUpdate): void | Promise<void>;
}

export interface OrderPollerDeps {
  broker: PollableBroker;
  intervalMs?: number;
  /** Called whenever the poller catches an exception (index.ts: log + the R4 failure pager). */
  onError?: (e: unknown) => void;
  /** R4 review HIGH-1 — called after every successful poll (ends a failure episode). */
  onSuccess?: () => void;
}

/**
 * Periodically polls the broker's order book and emits OrderUpdate events for orders that
 * transitioned to a terminal status since the last poll. Idempotent: a status the poller has
 * already emitted for a given orderId will not be re-emitted.
 */
export class OrderPoller {
  private readonly broker: PollableBroker;
  private readonly intervalMs: number;
  private readonly onError: (e: unknown) => void;
  private readonly onSuccess: (() => void) | undefined;
  private readonly emitted = new Map<string, BrokerOrderStatus | string>();
  private timer: ReturnType<typeof setInterval> | null = null;
  private polling = false;

  constructor(deps: OrderPollerDeps) {
    this.broker = deps.broker;
    this.intervalMs = deps.intervalMs ?? DEFAULT_INTERVAL_MS;
    this.onSuccess = deps.onSuccess;
    this.onError = deps.onError ?? ((e) => {
      getLogger().error("order_poller_error", {
        message: e instanceof Error ? e.message : String(e),
      });
      getMetrics().incError();
    });
  }

  start(): void {
    if (this.timer) return;
    this.timer = setInterval(() => {
      // Don't stack polls if a previous one is still running (network slowness).
      if (this.polling) return;
      this.polling = true;
      this.pollOnce()
        .then(() => this.onSuccess?.())
        .catch((e) => this.onError(e))
        .finally(() => {
          this.polling = false;
        });
    }, this.intervalMs);
  }

  stop(): void {
    if (this.timer) {
      clearInterval(this.timer);
      this.timer = null;
    }
  }

  /** Run one poll cycle. Public so production callers can prime the cache on boot. */
  async pollOnce(): Promise<void> {
    const orders = await this.broker.listOrders();
    for (const o of orders) {
      const last = this.emitted.get(o.orderId);
      // One-way state machine: an order that already reached a terminal status never goes
      // back. If the broker briefly returns a stale "open" (replica lag, CDN cache) after
      // we've already emitted a terminal, ignore it — re-emitting on the next "complete"
      // would cause a double-FILLED. Downstream is already idempotent (handleOrderUpdate
      // guards by row status), but stopping it here keeps the audit log clean too.
      if (last === "complete" || last === "cancelled" || last === "rejected") continue;
      const filled = o.filledQty ?? 0;
      // R1 review 2 (M4) — a working order with a (new) partial fill is forwarded as OPEN + filledQty.
      const key = o.status === "open" && filled > 0 ? `open:${filled}` : o.status;
      if (last === key) continue;
      const wireStatus = toWireStatus(o.status) ?? (filled > 0 ? "OPEN" : null);
      if (!wireStatus) {
        this.emitted.set(o.orderId, o.status);
        continue;
      }
      const update: OrderUpdate = { orderId: o.orderId, status: wireStatus };
      if (o.avgPrice !== undefined) update.avgPrice = o.avgPrice;
      // R1b — carry the tag and the executed quantity (a cancel after a partial fill).
      if (o.ordertag !== undefined) update.ordertag = o.ordertag;
      if (filled > 0) update.filledQty = filled;
      await this.broker.emitOrderUpdate(update);
      this.emitted.set(o.orderId, key);
    }
  }
}

/** Map normalised BrokerOrderStatus → the wire OrderUpdateStatus, or null for intermediates. */
function toWireStatus(s: BrokerOrderStatus): OrderUpdateStatus | null {
  if (s === "complete") return "FILLED";
  if (s === "cancelled") return "CANCELLED";
  if (s === "rejected") return "REJECTED";
  return null; // "open" — keep watching.
}
