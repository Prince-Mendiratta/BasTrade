// OrderPoller — periodic getOrderBook diff that emits OrderUpdates on terminal transitions.
// Covers: intermediate "open" is not emitted; forward terminal transition emits once with
// avgPrice; same-status re-poll is a no-op; stale revert (terminal → "open") never re-emits
// (one-way guard); cancelled and rejected map to CANCELLED/REJECTED; stop() halts the timer.

import { describe, it, expect } from "bun:test";
import { OrderPoller, type PollableBroker } from "../../src/broker/orderPoller.ts";
import type { BrokerOrder, OrderUpdate } from "../../src/broker/types.ts";

/** Fake broker the poller is happy to consume — only the two methods it actually calls. */
function makeFakeBroker() {
  let staged: readonly BrokerOrder[] = [];
  const emitted: OrderUpdate[] = [];
  const broker: PollableBroker = {
    async listOrders() {
      return staged;
    },
    emitOrderUpdate(u) {
      emitted.push(u);
    },
  };
  return {
    broker,
    emitted,
    stage(orders: readonly BrokerOrder[]) {
      staged = orders;
    },
  };
}

const baseOrder: BrokerOrder = {
  orderId: "o1",
  status: "open",
  symbol: "RELIANCE",
  qty: 10,
  side: "BUY",
};

describe("OrderPoller.pollOnce", () => {
  it("does not emit for an intermediate 'open' status", async () => {
    const f = makeFakeBroker();
    f.stage([{ ...baseOrder, status: "open" }]);
    const p = new OrderPoller({ broker: f.broker });
    await p.pollOnce();
    expect(f.emitted).toEqual([]);
  });

  it("emits FILLED with avgPrice on open → complete transition", async () => {
    const f = makeFakeBroker();
    const p = new OrderPoller({ broker: f.broker });
    f.stage([{ ...baseOrder, status: "open" }]);
    await p.pollOnce();
    f.stage([{ ...baseOrder, status: "complete", avgPrice: 2500.5 }]);
    await p.pollOnce();
    expect(f.emitted).toEqual([{ orderId: "o1", status: "FILLED", avgPrice: 2500.5 }]);
  });

  it("does not re-emit when the same terminal status is seen again", async () => {
    const f = makeFakeBroker();
    const p = new OrderPoller({ broker: f.broker });
    f.stage([{ ...baseOrder, status: "complete", avgPrice: 2500 }]);
    await p.pollOnce();
    await p.pollOnce();
    await p.pollOnce();
    expect(f.emitted.length).toBe(1);
  });

  it("one-way guard: a stale revert (terminal → open) never re-emits", async () => {
    const f = makeFakeBroker();
    const p = new OrderPoller({ broker: f.broker });
    f.stage([{ ...baseOrder, status: "complete", avgPrice: 2500 }]);
    await p.pollOnce(); // first FILLED
    // Simulate a stale snapshot from a lagging replica/CDN: order appears "open" again.
    f.stage([{ ...baseOrder, status: "open" }]);
    await p.pollOnce(); // must NOT emit (poller stays on the terminal status)
    // Then a real "complete" again — must NOT re-emit either (already terminal in our view).
    f.stage([{ ...baseOrder, status: "complete", avgPrice: 2500 }]);
    await p.pollOnce();
    expect(f.emitted.length).toBe(1);
  });

  it("maps cancelled → CANCELLED and rejected → REJECTED", async () => {
    const f = makeFakeBroker();
    const p = new OrderPoller({ broker: f.broker });
    f.stage([
      { ...baseOrder, orderId: "c1", status: "cancelled" },
      { ...baseOrder, orderId: "r1", status: "rejected" },
    ]);
    await p.pollOnce();
    expect(f.emitted).toEqual([
      { orderId: "c1", status: "CANCELLED" },
      { orderId: "r1", status: "REJECTED" },
    ]);
  });

  it("does not include avgPrice on the update when the broker did not report one", async () => {
    const f = makeFakeBroker();
    const p = new OrderPoller({ broker: f.broker });
    f.stage([{ ...baseOrder, status: "complete" }]); // no avgPrice
    await p.pollOnce();
    expect(f.emitted[0]).toEqual({ orderId: "o1", status: "FILLED" });
  });
});

describe("OrderPoller.start/stop", () => {
  it("stop() halts the interval (no further polls)", async () => {
    const f = makeFakeBroker();
    let calls = 0;
    const broker: PollableBroker = {
      async listOrders() {
        calls++;
        return [];
      },
      emitOrderUpdate() {},
    };
    const p = new OrderPoller({ broker, intervalMs: 10 });
    p.start();
    await new Promise((r) => setTimeout(r, 35)); // ~3 ticks
    p.stop();
    const after = calls;
    await new Promise((r) => setTimeout(r, 50));
    expect(calls).toBe(after); // no further polls
  });
});
