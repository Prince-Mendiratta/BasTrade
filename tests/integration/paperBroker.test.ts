// Task I.2 — PaperBroker: simulates orders against a real LTP feed.
//
// Hermetic: a stub `LtpSource` lets each test drive ticks directly. PaperBroker subscribes
// to it via an injected `onTick` registration; we call the registered handler to simulate a
// new tick. Every fill is asserted to (a) emit an OrderUpdate FILLED with the slippage-
// adjusted avgPrice, and (b) persist the paper order row terminal in paper_orders. A second
// PaperBroker constructed against the same DB demonstrates restart-durability — a row left
// open by the previous instance gets filled by the next tick on the new instance.

import { describe, it, expect, beforeEach, afterEach } from "bun:test";
import type { Database } from "bun:sqlite";
import { openDb } from "../../src/store/db.ts";
import { paperOrdersRepo, settingsRepo } from "../../src/store/repositories.ts";
import { PaperBroker } from "../../src/broker/paper.ts";
import type { LtpSource, OrderUpdate } from "../../src/broker/types.ts";

// ── Stub LTP source: tests push ticks via setLtp(); registered subscribers fire. ─────────

interface StubLtpSource extends LtpSource {
  setLtp(symbol: string, price: number): void;
  onTick(handler: (symbol: string, price: number) => void | Promise<void>): () => void;
}

function makeStubLtp(): StubLtpSource {
  const map = new Map<string, number>();
  const handlers: ((symbol: string, price: number) => void | Promise<void>)[] = [];
  return {
    getLtp(symbol: string): number {
      const p = map.get(symbol);
      if (p === undefined) throw new Error(`stub-ltp: no price for ${symbol}`);
      return p;
    },
    setLtp(symbol, price) {
      map.set(symbol, price);
      // Synchronous fan-out — tests await the promise the broker returns from the handler.
      for (const h of [...handlers]) void h(symbol, price);
    },
    onTick(handler) {
      handlers.push(handler);
      return () => {
        const i = handlers.indexOf(handler);
        if (i >= 0) handlers.splice(i, 1);
      };
    },
  };
}

// Common fixture: tick size 0.05, paper slippage 1 tick (₹0.05).
const SLIPPAGE_TICKS = 1;
const TICK_SIZE = 0.05;
const SLIPPAGE = SLIPPAGE_TICKS * TICK_SIZE; // 0.05

function makeBroker(deps: {
  db: Database;
  ltpSource: StubLtpSource;
  now?: () => Date;
  tradingEnd?: string;
}): PaperBroker {
  return new PaperBroker({
    db: deps.db,
    ltpSource: deps.ltpSource,
    slippageTicksFor: () => SLIPPAGE_TICKS,
    tickSizeFor: () => TICK_SIZE,
    now: deps.now ?? (() => new Date("2026-05-23T04:30:00.000Z")),
  });
}

/**
 * Wait for the broker to drain pending tick work. PaperBroker.setLtp is fire-and-forget
 * via setImmediate-equivalent (microtasks); the stub's setLtp awaits the handler, so a
 * tick that produces a fill is awaitable synchronously in tests. But emit notifications
 * are awaited inside the handler. We give the event loop one tick to settle.
 */
async function flush(): Promise<void> {
  await new Promise((r) => setTimeout(r, 0));
}

describe("PaperBroker — MARKET fills (I.2)", () => {
  let db: Database;
  let ltp: StubLtpSource;

  beforeEach(() => {
    db = openDb(":memory:");
    ltp = makeStubLtp();
  });
  afterEach(() => db.close());

  it("MARKET BUY emits FILLED at ltp + slippage on the next tick", async () => {
    const broker = makeBroker({ db, ltpSource: ltp });
    ltp.setLtp("RELIANCE", 2500);
    await flush();
    const fills: OrderUpdate[] = [];
    broker.onOrderUpdate((u) => {
      fills.push(u);
    });
    const orderId = await broker.placeMarketBuy("RELIANCE", 10, "MIS");
    // Drive a tick at the same LTP (this is what PaperBroker waits for: a tick AFTER place).
    ltp.setLtp("RELIANCE", 2500);
    await flush();

    expect(fills.length).toBe(1);
    expect(fills[0]!.orderId).toBe(orderId);
    expect(fills[0]!.status).toBe("FILLED");
    expect(fills[0]!.avgPrice).toBeCloseTo(2500 + SLIPPAGE, 8);

    // Persisted: row terminal at status=complete with fill_price recorded.
    const row = paperOrdersRepo.getById(db, orderId)!;
    expect(row.status).toBe("complete");
    expect(row.fillPrice).toBeCloseTo(2500 + SLIPPAGE, 8);
  });

  it("MARKET SELL emits FILLED at ltp − slippage on the next tick", async () => {
    const broker = makeBroker({ db, ltpSource: ltp });
    ltp.setLtp("RELIANCE", 2500);
    await flush();
    const fills: OrderUpdate[] = [];
    broker.onOrderUpdate((u) => {
      fills.push(u);
    });
    await broker.placeMarketSell("RELIANCE", 10, "MIS");
    ltp.setLtp("RELIANCE", 2500);
    await flush();

    expect(fills.length).toBe(1);
    expect(fills[0]!.avgPrice).toBeCloseTo(2500 - SLIPPAGE, 8);
  });
});

describe("PaperBroker — STOPLOSS_MARKET + LIMIT fills (I.2)", () => {
  let db: Database;
  let ltp: StubLtpSource;

  beforeEach(() => {
    db = openDb(":memory:");
    ltp = makeStubLtp();
    ltp.setLtp("RELIANCE", 2500); // warm the cache so placeStopLoss/Target have ltp context
  });
  afterEach(() => db.close());

  // Batch B fill model: a stop fills adverse to the WORSE of trigger and LTP (gap-aware), so a
  // tick AT the trigger fills at trigger − slip and a tick through it (2474) at ltp − slip.
  it("SL at trigger=2475 does NOT fill at 2490 / 2476; fills at the trigger at trigger − slippage", async () => {
    const broker = makeBroker({ db, ltpSource: ltp });
    const fills: OrderUpdate[] = [];
    broker.onOrderUpdate((u) => {
      fills.push(u);
    });
    const { orderId } = await broker.placeStopLoss("RELIANCE", 10, 2475, "MIS");

    // No fill above and at trigger margin.
    ltp.setLtp("RELIANCE", 2490);
    await flush();
    ltp.setLtp("RELIANCE", 2476);
    await flush();
    expect(fills.length).toBe(0);

    // Touched exactly → fill at trigger − slippage.
    ltp.setLtp("RELIANCE", 2475);
    await flush();
    expect(fills.length).toBe(1);
    expect(fills[0]!.orderId).toBe(orderId);
    expect(fills[0]!.avgPrice).toBeCloseTo(2475 - SLIPPAGE, 8);
  });

  it("SL at trigger=2475 gapped through by a 2474 tick fills at ltp − slippage (gap-aware)", async () => {
    const broker = makeBroker({ db, ltpSource: ltp });
    const fills: OrderUpdate[] = [];
    broker.onOrderUpdate((u) => {
      fills.push(u);
    });
    await broker.placeStopLoss("RELIANCE", 10, 2475, "MIS");
    ltp.setLtp("RELIANCE", 2474);
    await flush();
    expect(fills.length).toBe(1);
    expect(fills[0]!.avgPrice).toBeCloseTo(2474 - SLIPPAGE, 8);
  });

  // Batch B fill model: a limit order never fills better than its limit (v1 filled at
  // limit + slippage, i.e. in the trader's favour — a confirmed bug).
  it("LIMIT at 2550 does NOT fill at 2540; a 2551 tick fills AT the limit (2550)", async () => {
    const broker = makeBroker({ db, ltpSource: ltp });
    const fills: OrderUpdate[] = [];
    broker.onOrderUpdate((u) => {
      fills.push(u);
    });
    const { orderId } = await broker.placeTarget("RELIANCE", 10, 2550, "MIS");

    ltp.setLtp("RELIANCE", 2540);
    await flush();
    expect(fills.length).toBe(0);

    ltp.setLtp("RELIANCE", 2551);
    await flush();
    expect(fills.length).toBe(1);
    expect(fills[0]!.orderId).toBe(orderId);
    expect(fills[0]!.avgPrice).toBe(2550);
  });
});

describe("PaperBroker — cancel + one-shot guard (I.2)", () => {
  let db: Database;
  let ltp: StubLtpSource;

  beforeEach(() => {
    db = openDb(":memory:");
    ltp = makeStubLtp();
    ltp.setLtp("RELIANCE", 2500);
  });
  afterEach(() => db.close());

  it("cancelOrder on an open paper order prevents a subsequent crossing tick from filling it", async () => {
    const broker = makeBroker({ db, ltpSource: ltp });
    const fills: OrderUpdate[] = [];
    broker.onOrderUpdate((u) => {
      fills.push(u);
    });
    const { orderId } = await broker.placeStopLoss("RELIANCE", 10, 2475, "MIS");
    await broker.cancelOrder(orderId);
    expect(paperOrdersRepo.getById(db, orderId)!.status).toBe("cancelled");

    ltp.setLtp("RELIANCE", 2474); // would have filled, but cancelled
    await flush();
    expect(fills.length).toBe(0);
  });

  it("a filled SL is one-shot: a subsequent crossing tick does NOT re-emit", async () => {
    const broker = makeBroker({ db, ltpSource: ltp });
    const fills: OrderUpdate[] = [];
    broker.onOrderUpdate((u) => {
      fills.push(u);
    });
    await broker.placeStopLoss("RELIANCE", 10, 2475, "MIS");
    ltp.setLtp("RELIANCE", 2474);
    await flush();
    expect(fills.length).toBe(1);

    // Another tick that would have crossed again — must NOT re-fire.
    ltp.setLtp("RELIANCE", 2473);
    await flush();
    expect(fills.length).toBe(1);
  });
});

describe("PaperBroker — restart simulation (I.2)", () => {
  let db: Database;
  let ltp: StubLtpSource;

  beforeEach(() => {
    db = openDb(":memory:");
    ltp = makeStubLtp();
    ltp.setLtp("RELIANCE", 2500);
  });
  afterEach(() => db.close());

  it("a fresh PaperBroker against the same DB fills a previously persisted open SL on the next tick", async () => {
    const old = makeBroker({ db, ltpSource: ltp });
    const { orderId } = await old.placeStopLoss("RELIANCE", 10, 2475, "MIS");
    // Old broker dies (no fill yet) — simulate by stopping its tick subscription. Now
    // stand up a new broker against the same DB; the persisted paper_orders row should
    // be picked up + filled on the next tick.
    old.close();

    const fresh = makeBroker({ db, ltpSource: ltp });
    const fills: OrderUpdate[] = [];
    fresh.onOrderUpdate((u) => {
      fills.push(u);
    });

    ltp.setLtp("RELIANCE", 2474);
    await flush();

    expect(fills.length).toBe(1);
    expect(fills[0]!.orderId).toBe(orderId);
    expect(paperOrdersRepo.getById(db, orderId)!.status).toBe("complete");
  });
});

describe("PaperBroker — EOD square-off (I.2)", () => {
  let db: Database;
  let ltp: StubLtpSource;

  beforeEach(() => {
    db = openDb(":memory:");
    // settings row is required: PaperBroker reads `trading_end` to decide whether EOD has hit.
    settingsRepo.ensureDefault(db);
    ltp = makeStubLtp();
    ltp.setLtp("RELIANCE", 2500);
  });
  afterEach(() => db.close());

  it("runEodSquareOff after the trading-end window fills every open paper MIS order at current LTP", async () => {
    // Use a clock past 15:20 IST = 09:50 UTC. The check just compares HH:MM to settings.trading_end.
    const eodTime = new Date("2026-05-23T09:51:00.000Z");
    const broker = makeBroker({
      db,
      ltpSource: ltp,
      now: () => eodTime,
    });
    const fills: OrderUpdate[] = [];
    broker.onOrderUpdate((u) => {
      fills.push(u);
    });

    // Two open paper MIS orders that have NOT yet crossed.
    const { orderId: slId } = await broker.placeStopLoss("RELIANCE", 10, 2400, "MIS");
    const { orderId: targetId } = await broker.placeTarget("RELIANCE", 10, 2600, "MIS");

    await broker.runEodSquareOff(eodTime);

    // Both orders force-filled at the current LTP (2500), no slippage applied (EOD is at LTP).
    expect(fills.length).toBe(2);
    const ids = fills.map((f) => f.orderId).sort();
    expect(ids).toEqual([slId, targetId].sort());
    for (const f of fills) {
      expect(f.avgPrice).toBe(2500);
    }
  });

  it("runEodSquareOff is idempotent on already-cancelled / already-filled rows", async () => {
    const eodTime = new Date("2026-05-23T09:51:00.000Z");
    const broker = makeBroker({ db, ltpSource: ltp, now: () => eodTime });
    const fills: OrderUpdate[] = [];
    broker.onOrderUpdate((u) => {
      fills.push(u);
    });
    const { orderId } = await broker.placeStopLoss("RELIANCE", 10, 2400, "MIS");
    await broker.cancelOrder(orderId);

    await broker.runEodSquareOff(eodTime);
    expect(fills.length).toBe(0); // nothing open → nothing forced
  });
});
