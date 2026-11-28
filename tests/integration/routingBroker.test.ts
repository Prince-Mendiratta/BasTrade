// Task I.3 — RoutingBroker: per-symbol paper/live dispatch.
//
// Hermetic. We instantiate a real PaperBroker against a fixture LTP source AND a small
// "spy live broker" that satisfies the Broker port and records every call. RoutingBroker
// dispatches between them based on (a) settings.global_paper_mode and (b) the symbol's
// paper_mode flag.

import { describe, it, expect, beforeEach, afterEach } from "bun:test";
import type { Database } from "bun:sqlite";
import { openDb } from "../../src/store/db.ts";
import {
  paperOrdersRepo,
  positionsRepo,
  settingsRepo,
  symbolsRepo,
} from "../../src/store/repositories.ts";
import { PaperBroker } from "../../src/broker/paper.ts";
import { RoutingBroker } from "../../src/broker/routing.ts";
import type {
  Broker,
  BrokerOrder,
  BrokerPosition,
  LtpSource,
  OrderId,
  OrderUpdate,
  OrderSpec,
  PlacedOrder,
  OrderUpdateHandler,
  ProtectiveOrderResult,
  TickHandler,
  TickSource,
} from "../../src/broker/types.ts";
import type { Product } from "../../src/engine/types.ts";

// ── Stub LTP source ──────────────────────────────────────────────────────────

interface StubLtp extends TickSource {
  setLtp(symbol: string, price: number): void;
}
function makeStubLtp(): StubLtp {
  const map = new Map<string, number>();
  const handlers: TickHandler[] = [];
  return {
    getLtp(symbol) {
      const v = map.get(symbol);
      if (v === undefined) throw new Error(`stub-ltp: no price for ${symbol}`);
      return v;
    },
    setLtp(symbol, price) {
      map.set(symbol, price);
      for (const h of [...handlers]) void h(symbol, price);
    },
    onTick(handler) {
      handlers.push(handler);
      return () => {
        const i = handlers.indexOf(handler);
        if (i >= 0) handlers.splice(i, 1);
      };
    },
  } satisfies StubLtp;
}

// ── Spy live broker (a recording fake satisfying the Broker port) ─────────────

interface CallLog {
  method: string;
  args: unknown[];
}

class SpyLiveBroker implements Broker {
  public readonly calls: CallLog[] = [];
  public readonly handlers: OrderUpdateHandler[] = [];
  public mockPositions: BrokerPosition[] = [];
  public mockOrders: BrokerOrder[] = [];
  public mockLtp = new Map<string, number>();
  private nextId = 1;

  async placeMarketBuy(symbol: string, qty: number, product: Product): Promise<OrderId> {
    const id = `live-${this.nextId++}`;
    this.calls.push({ method: "placeMarketBuy", args: [symbol, qty, product, id] });
    return id;
  }
  async placeMarketSell(symbol: string, qty: number, product: Product): Promise<OrderId> {
    const id = `live-${this.nextId++}`;
    this.calls.push({ method: "placeMarketSell", args: [symbol, qty, product, id] });
    return id;
  }
  async placeStopLoss(
    symbol: string,
    qty: number,
    triggerPrice: number,
    product: Product,
  ): Promise<ProtectiveOrderResult> {
    const id = `live-${this.nextId++}`;
    this.calls.push({ method: "placeStopLoss", args: [symbol, qty, triggerPrice, product, id] });
    return { orderId: id, price: triggerPrice };
  }
  async placeTarget(
    symbol: string,
    qty: number,
    limitPrice: number,
    product: Product,
  ): Promise<ProtectiveOrderResult> {
    const id = `live-${this.nextId++}`;
    this.calls.push({ method: "placeTarget", args: [symbol, qty, limitPrice, product, id] });
    return { orderId: id, price: limitPrice };
  }
  // Batch B: the Broker port's single order-construction seam (the order manager uses only this).
  async placeOrder(spec: OrderSpec): Promise<PlacedOrder> {
    const id = `live-${this.nextId++}`;
    this.calls.push({ method: "placeOrder", args: [spec, id] });
    const out: PlacedOrder = { orderId: id };
    if (spec.triggerPrice !== undefined) out.triggerPrice = spec.triggerPrice;
    if (spec.limitPrice !== undefined) out.limitPrice = spec.limitPrice;
    return out;
  }
  async cancelOrder(orderId: OrderId): Promise<void> {
    this.calls.push({ method: "cancelOrder", args: [orderId] });
  }
  getLtp(symbol: string): number {
    const v = this.mockLtp.get(symbol);
    if (v === undefined) throw new Error(`spy-live: no LTP for ${symbol}`);
    return v;
  }
  async listOpenPositions(): Promise<BrokerPosition[]> {
    return [...this.mockPositions];
  }
  async listOrders(): Promise<BrokerOrder[]> {
    return [...this.mockOrders];
  }
  onOrderUpdate(handler: OrderUpdateHandler): () => void {
    this.handlers.push(handler);
    return () => {
      const i = this.handlers.indexOf(handler);
      if (i >= 0) this.handlers.splice(i, 1);
    };
  }
  /** Test helper: drive an order-update through the live broker's subscribers. */
  async emit(update: OrderUpdate): Promise<void> {
    for (const h of [...this.handlers]) await h(update);
  }
}

const TICK_SIZE = 0.05;
const SLIPPAGE_TICKS = 1;

function makePaper(db: Database, ltp: TickSource): PaperBroker {
  return new PaperBroker({
    db,
    ltpSource: ltp,
    slippageTicksFor: () => SLIPPAGE_TICKS,
    tickSizeFor: () => TICK_SIZE,
    now: () => new Date("2026-05-23T04:30:00.000Z"),
  });
}

describe("RoutingBroker — per-symbol paper/live dispatch (I.3)", () => {
  let db: Database;
  let ltp: StubLtp;
  let paper: PaperBroker;
  let live: SpyLiveBroker;
  let routing: RoutingBroker;

  beforeEach(() => {
    db = openDb(":memory:");
    settingsRepo.ensureDefault(db); // global_paper_mode defaults to true (fail-safe).
    // For this group: force globalPaperMode OFF so per-symbol routing is the deciding factor.
    settingsRepo.update(db, { globalPaperMode: false });
    ltp = makeStubLtp();
    ltp.setLtp("RELIANCE", 2500);
    ltp.setLtp("TCS", 4000);
    paper = makePaper(db, ltp);
    live = new SpyLiveBroker();
    live.mockLtp.set("RELIANCE", 2500);
    live.mockLtp.set("TCS", 4000);
    routing = new RoutingBroker({ db, paper, live });
  });
  afterEach(() => db.close());

  it("a symbol with paper_mode=1 routes placeMarketBuy to PaperBroker (and NOT to live)", async () => {
    symbolsRepo.upsert(db, {
      symbol: "RELIANCE",
      enabled: true,
      product: "MIS",
      qty: 10,
      slPct: 1,
      targetPct: 2,
      bandLowerPct: 0,
      bandUpperPct: 50,
      paperMode: true,
    });
    const orderId = await routing.placeMarketBuy("RELIANCE", 10, "MIS");
    expect(orderId).toMatch(/^paper-/);
    expect(live.calls.filter((c) => c.method === "placeMarketBuy")).toHaveLength(0);
    // The paper order is persisted.
    expect(paperOrdersRepo.getById(db, orderId)).toBeDefined();
  });

  it("a symbol with paper_mode=0 routes placeMarketBuy to AngelBroker (and NOT to paper)", async () => {
    symbolsRepo.upsert(db, {
      symbol: "RELIANCE",
      enabled: true,
      product: "MIS",
      qty: 10,
      slPct: 1,
      targetPct: 2,
      bandLowerPct: 0,
      bandUpperPct: 50,
      paperMode: false,
    });
    const orderId = await routing.placeMarketBuy("RELIANCE", 10, "MIS");
    expect(orderId).toMatch(/^live-/);
    expect(live.calls.filter((c) => c.method === "placeMarketBuy")).toHaveLength(1);
    expect(paperOrdersRepo.getById(db, orderId)).toBeUndefined();
  });

  it("placeStopLoss + placeTarget + placeMarketSell route per the same per-symbol mode", async () => {
    symbolsRepo.upsert(db, {
      symbol: "TCS",
      enabled: true,
      product: "MIS",
      qty: 5,
      slPct: 1,
      targetPct: 2,
      bandLowerPct: 0,
      bandUpperPct: 50,
      paperMode: true,
    });
    const sl = await routing.placeStopLoss("TCS", 5, 3960, "MIS");
    const tg = await routing.placeTarget("TCS", 5, 4080, "MIS");
    const sell = await routing.placeMarketSell("TCS", 5, "MIS");
    expect(sl.orderId).toMatch(/^paper-/);
    expect(tg.orderId).toMatch(/^paper-/);
    expect(sell).toMatch(/^paper-/);
    expect(live.calls).toHaveLength(0);
  });
});

describe("RoutingBroker — global override forces paper (I.3)", () => {
  let db: Database;
  let ltp: StubLtp;
  let paper: PaperBroker;
  let live: SpyLiveBroker;
  let routing: RoutingBroker;

  beforeEach(() => {
    db = openDb(":memory:");
    settingsRepo.ensureDefault(db);
    // global_paper_mode defaults to true — even with the symbol set paperMode=false, routing must go to paper.
    ltp = makeStubLtp();
    ltp.setLtp("RELIANCE", 2500);
    paper = makePaper(db, ltp);
    live = new SpyLiveBroker();
    routing = new RoutingBroker({ db, paper, live });
    symbolsRepo.upsert(db, {
      symbol: "RELIANCE",
      enabled: true,
      product: "MIS",
      qty: 10,
      slPct: 1,
      targetPct: 2,
      bandLowerPct: 0,
      bandUpperPct: 50,
      paperMode: false, // per-symbol live, but global override forces paper
    });
  });
  afterEach(() => db.close());

  it("global_paper_mode=1 forces paper even if symbol.paper_mode=0", async () => {
    const orderId = await routing.placeMarketBuy("RELIANCE", 10, "MIS");
    expect(orderId).toMatch(/^paper-/);
    expect(live.calls).toHaveLength(0);
  });
});

describe("RoutingBroker — merged reads + cancelOrder (I.3)", () => {
  let db: Database;
  let ltp: StubLtp;
  let paper: PaperBroker;
  let live: SpyLiveBroker;
  let routing: RoutingBroker;

  beforeEach(() => {
    db = openDb(":memory:");
    settingsRepo.ensureDefault(db);
    settingsRepo.update(db, { globalPaperMode: false });
    ltp = makeStubLtp();
    ltp.setLtp("RELIANCE", 2500);
    ltp.setLtp("TCS", 4000);
    paper = makePaper(db, ltp);
    live = new SpyLiveBroker();
    routing = new RoutingBroker({ db, paper, live });
  });
  afterEach(() => db.close());

  it("listOpenPositions merges paper + live, tagged with mode", async () => {
    // Seed a paper-mode position into the DB (paper's listOpenPositions reads positions
    // rows with mode='paper' AND status='open').
    positionsRepo.insertOpen(db, {
      symbol: "RELIANCE",
      qty: 10,
      product: "MIS",
      entryPrice: 2500,
      slPrice: 2475,
      targetPrice: 2550,
      openedAt: new Date("2026-05-23T04:00:00.000Z"),
      entryOrderId: "paper-x",
      slOrderId: "paper-y",
      targetOrderId: "paper-z",
      mode: "paper",
    });
    // Seed a live position into the spy.
    live.mockPositions = [{ symbol: "TCS", qty: 5, product: "MIS" }];

    const merged = await routing.listOpenPositions();
    expect(merged).toHaveLength(2);
    const byMode = new Map(merged.map((p) => [p.symbol, p.mode]));
    expect(byMode.get("RELIANCE")).toBe("paper");
    expect(byMode.get("TCS")).toBe("live");
  });

  it("listOrders merges both broker order books, tagged with mode", async () => {
    paperOrdersRepo.insert(db, {
      id: "paper-1",
      symbol: "RELIANCE",
      side: "BUY",
      qty: 10,
      type: "MARKET",
      product: "MIS",
      triggerPrice: null,
      limitPrice: null,
      placedAt: new Date("2026-05-23T04:30:00.000Z"),
    });
    live.mockOrders = [
      { orderId: "live-9", symbol: "TCS", qty: 5, side: "BUY", status: "open" },
    ];

    const merged = await routing.listOrders();
    expect(merged).toHaveLength(2);
    const byOrderId = new Map(merged.map((o) => [o.orderId, o.mode]));
    expect(byOrderId.get("paper-1")).toBe("paper");
    expect(byOrderId.get("live-9")).toBe("live");
  });

  it("onOrderUpdate receives events from BOTH brokers via a single subscription", async () => {
    const fills: OrderUpdate[] = [];
    const unsub = routing.onOrderUpdate((u) => {
      fills.push(u);
    });

    // Paper emit: drive a paper market buy + tick → emits FILLED.
    symbolsRepo.upsert(db, {
      symbol: "RELIANCE",
      enabled: true,
      product: "MIS",
      qty: 10,
      slPct: 1,
      targetPct: 2,
      bandLowerPct: 0,
      bandUpperPct: 50,
      paperMode: true,
    });
    await routing.placeMarketBuy("RELIANCE", 10, "MIS");
    ltp.setLtp("RELIANCE", 2500);
    await new Promise((r) => setTimeout(r, 0));

    // Live emit: drive an order-update directly through the spy.
    await live.emit({ orderId: "live-foo", status: "FILLED", avgPrice: 4000 });

    expect(fills.length).toBe(2);
    const sources = fills.map((f) => f.orderId.split("-")[0]).sort();
    expect(sources).toEqual(["live", "paper"]);

    // The returned unsubscribe must detach BOTH.
    unsub();
    fills.length = 0;
    await live.emit({ orderId: "live-after", status: "FILLED", avgPrice: 4000 });
    await routing.placeMarketBuy("RELIANCE", 10, "MIS");
    ltp.setLtp("RELIANCE", 2500);
    await new Promise((r) => setTimeout(r, 0));
    expect(fills.length).toBe(0);
  });

  it("cancelOrder dispatches to paper for paper-* ids and to live for live-* ids", async () => {
    paperOrdersRepo.insert(db, {
      id: "paper-cancel-me",
      symbol: "RELIANCE",
      side: "SELL",
      qty: 10,
      type: "STOPLOSS_MARKET",
      product: "MIS",
      triggerPrice: 2475,
      limitPrice: null,
      placedAt: new Date("2026-05-23T04:30:00.000Z"),
    });
    await routing.cancelOrder("paper-cancel-me");
    expect(paperOrdersRepo.getById(db, "paper-cancel-me")!.status).toBe("cancelled");
    expect(live.calls.filter((c) => c.method === "cancelOrder")).toHaveLength(0);

    await routing.cancelOrder("live-xyz");
    expect(live.calls.filter((c) => c.method === "cancelOrder")).toHaveLength(1);
  });

  it("getLtp delegates to the live broker (shared cache — paper has no own feed)", () => {
    live.mockLtp.set("INFY", 1500);
    expect(routing.getLtp("INFY")).toBe(1500);
  });
});

describe("RoutingBroker — canChangeMode guard (I.3)", () => {
  let db: Database;
  let ltp: StubLtp;
  let paper: PaperBroker;
  let live: SpyLiveBroker;
  let routing: RoutingBroker;

  beforeEach(() => {
    db = openDb(":memory:");
    settingsRepo.ensureDefault(db);
    settingsRepo.update(db, { globalPaperMode: false });
    ltp = makeStubLtp();
    paper = makePaper(db, ltp);
    live = new SpyLiveBroker();
    routing = new RoutingBroker({ db, paper, live });
  });
  afterEach(() => db.close());

  it("returns ok when no open or pending positions exist for the symbol", () => {
    expect(routing.canChangeMode("RELIANCE")).toEqual({ ok: true });
  });

  it("returns reason 'open_position' when an open position exists, ok after it closes", () => {
    const id = positionsRepo.insertOpen(db, {
      symbol: "RELIANCE",
      qty: 10,
      product: "MIS",
      entryPrice: 2500,
      slPrice: 2475,
      targetPrice: 2550,
      openedAt: new Date("2026-05-23T04:00:00.000Z"),
      entryOrderId: "x-1",
      slOrderId: "x-2",
      targetOrderId: "x-3",
      mode: "paper",
    });
    const blocked = routing.canChangeMode("RELIANCE");
    expect(blocked.ok).toBe(false);
    if (!blocked.ok) expect(blocked.reason).toBe("open_position");

    // Close it → guard now permits.
    positionsRepo.close(db, id, "target", 500, new Date("2026-05-23T04:30:00.000Z"));
    expect(routing.canChangeMode("RELIANCE")).toEqual({ ok: true });
  });

  it("returns reason 'open_position' when a pending position exists", () => {
    positionsRepo.insertPending(db, {
      symbol: "TCS",
      qty: 5,
      product: "MIS",
      entryOrderId: "pending-1",
      slPct: 1,
      targetPct: 2,
    });
    const blocked = routing.canChangeMode("TCS");
    expect(blocked.ok).toBe(false);
  });
});
