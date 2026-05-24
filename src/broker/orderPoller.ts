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
import type { BrokerOrderStatus, OrderUpdate, OrderUpdateStatus } from "./types.ts";

/** SmartAPI getOrderBook is rate-limited at 1 req/s — poll a touch slower. */
const DEFAULT_INTERVAL_MS = 2000;

export interface OrderPollerDeps {
  broker: AngelBroker;
  intervalMs?: number;
  /** Test hook: called whenever the poller catches an exception (logs only in prod). */
  onError?: (e: unknown) => void;
}

/**
 * Periodically polls the broker's order book and emits OrderUpdate events for orders that
 * transitioned to a terminal status since the last poll. Idempotent: a status the poller has
 * already emitted for a given orderId will not be re-emitted.
 */
export class OrderPoller {
  private readonly broker: AngelBroker;
  private readonly intervalMs: number;
  private readonly onError: (e: unknown) => void;
  private readonly emitted = new Map<string, BrokerOrderStatus>();
  private timer: ReturnType<typeof setInterval> | null = null;
  private polling = false;

  constructor(deps: OrderPollerDeps) {
    this.broker = deps.broker;
    this.intervalMs = deps.intervalMs ?? DEFAULT_INTERVAL_MS;
    this.onError = deps.onError ?? ((e) => console.error("[orderPoller]", e));
  }

  start(): void {
    if (this.timer) return;
    this.timer = setInterval(() => {
      // Don't stack polls if a previous one is still running (network slowness).
      if (this.polling) return;
      this.polling = true;
      this.pollOnce()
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
      if (last === o.status) continue;
      // We only forward transitions to terminal statuses; intermediate "open" → "open" is a no-op.
      const wireStatus = toWireStatus(o.status);
      if (!wireStatus) {
        this.emitted.set(o.orderId, o.status);
        continue;
      }
      const update: OrderUpdate = { orderId: o.orderId, status: wireStatus };
      if (o.avgPrice !== undefined) update.avgPrice = o.avgPrice;
      await this.broker.emitOrderUpdate(update);
      this.emitted.set(o.orderId, o.status);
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
