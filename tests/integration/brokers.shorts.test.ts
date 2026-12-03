// Batch B (v2) — side-aware brokers behind the Broker.placeOrder(spec) seam.
// Written BEFORE implementation (TDD: red → green).
//
//   • MockBroker    — records spec purpose/side/kind; a short entry is a working SELL; a flatten
//                     fills immediately; listOpenPositions/listOrders report the side.
//   • PaperBroker   — MARKET SELL entry fills at ltp − slippage (adverse for a seller); a BUY
//                     stop (SL-M) fills once ltp ≥ trigger at trigger + slippage (adverse for a
//                     buyer, gap-aware); a BUY LIMIT target fills AT its limit once ltp ≤ limit;
//                     EOD force-fills the protective BUYs (the buy-back) at LTP and tags
//                     the update as an EOD exit; listOpenPositions reports SHORT.
//   • AngelBroker   — exact SmartAPI payloads for a short: SELL MARKET entry (INTRADAY), BUY
//                     STOPLOSS_MARKET stop (variety STOPLOSS, trigger rounded per spec), BUY LIMIT
//                     target, BUY MARKET flatten; long specs through placeOrder produce the SAME
//                     payloads as the v1 methods; getPosition netqty < 0 → a SHORT position.
//   • RoutingBroker — placeOrder honours spec.mode (K.3), else resolves the symbol's lane.

import { describe, it, expect, beforeAll, afterAll, beforeEach, afterEach } from "bun:test";
import type { Database } from "bun:sqlite";
import { openDb } from "../../src/store/db.ts";
import { MockBroker } from "../../src/broker/mock.ts";
import { PaperBroker } from "../../src/broker/paper.ts";
import { AngelBroker } from "../../src/broker/angel.ts";
import { RoutingBroker } from "../../src/broker/routing.ts";
import { SmartApiRest } from "../../src/broker/smartApiRest.ts";
import { MARKET_SLM_LIMIT_POLICY } from "../../src/execution/orderPolicy.ts";
import { paperOrdersRepo, settingsRepo, symbolsRepo } from "../../src/store/repositories.ts";
import type { LtpSource, OrderUpdate } from "../../src/broker/types.ts";
import type { Instrument, InstrumentResolver } from "../../src/broker/instruments.ts";

// These broker-adapter tests pin the v1 / legacy (market_slm) specs and payloads byte for byte — the
// equity order-type swap kept that policy for rollback. limit_sll payloads: eqOrderTypes.test.ts.
const P = MARKET_SLM_LIMIT_POLICY;
const base = { symbol: "RELIANCE", qty: 10, product: "MIS" as const };

// ── MockBroker ────────────────────────────────────────────────────────────────

describe("MockBroker.placeOrder — shorts", () => {
  it("a SHORT entry is a working SELL that counts as an open SHORT position", async () => {
    const b = new MockBroker();
    const { orderId } = await b.placeOrder(P.entry({ ...base, positionSide: "SHORT" }));
    const o = b.getOrders().find((x) => x.id === orderId)!;
    expect(o).toMatchObject({ purpose: "entry", side: "SELL", kind: "MARKET", status: "OPEN" });
    expect(await b.listOpenPositions()).toEqual([
      { symbol: "RELIANCE", qty: 10, product: "MIS", side: "SHORT" },
    ]);
    const book = await b.listOrders();
    expect(book[0]!.side).toBe("SELL");
  });

  it("protective BUYs echo their raw levels; a BUY flatten fills immediately", async () => {
    const b = new MockBroker();
    const stop = await b.placeOrder(P.stop({ ...base, positionSide: "SHORT", level: 2525 }));
    const tgt = await b.placeOrder(P.target({ ...base, positionSide: "SHORT", level: 2450 }));
    expect(stop.triggerPrice).toBe(2525);
    expect(tgt.limitPrice).toBe(2450);
    const flat = await b.placeOrder(P.flatten({ ...base, positionSide: "SHORT" }));
    const f = b.getOrders().find((x) => x.id === flat.orderId)!;
    expect(f).toMatchObject({ purpose: "flatten", side: "BUY", status: "FILLED" });
    // Role names stay meaningful for both sides.
    expect(b.getOrders().find((x) => x.id === stop.orderId)!.type).toBe("STOP_LOSS");
    expect(b.getOrders().find((x) => x.id === tgt.orderId)!.type).toBe("TARGET");
    const book = await b.listOrders();
    expect(book.find((x) => x.orderId === stop.orderId)!.side).toBe("BUY");
  });

  it("failNextFlatten makes the next flatten (either side) reject once", async () => {
    const b = new MockBroker();
    b.failNextFlatten();
    await expect(b.placeOrder(P.flatten({ ...base, positionSide: "SHORT" }))).rejects.toThrow();
    await b.placeOrder(P.flatten({ ...base, positionSide: "SHORT" })); // one-shot
  });

  it("legacy LONG helpers are unchanged (MARKET_BUY / MARKET_SELL / STOP_LOSS / TARGET)", async () => {
    const b = new MockBroker();
    const e = await b.placeMarketBuy("RELIANCE", 10, "MIS");
    expect(b.getOrders()[0]).toMatchObject({ id: e, type: "MARKET_BUY", side: "BUY", status: "OPEN" });
    expect(await b.listOpenPositions()).toEqual([{ symbol: "RELIANCE", qty: 10, product: "MIS" }]);
  });
});

// ── PaperBroker ───────────────────────────────────────────────────────────────

interface StubLtp extends LtpSource {
  setLtp(symbol: string, price: number): void;
  onTick(h: (s: string, p: number) => void | Promise<void>): () => void;
}
function makeStubLtp(): StubLtp {
  const map = new Map<string, number>();
  const handlers: ((s: string, p: number) => void | Promise<void>)[] = [];
  return {
    getLtp(s) {
      const p = map.get(s);
      if (p === undefined) throw new Error(`no ltp ${s}`);
      return p;
    },
    setLtp(s, p) {
      map.set(s, p);
      for (const h of [...handlers]) void h(s, p);
    },
    onTick(h) {
      handlers.push(h);
      return () => handlers.splice(handlers.indexOf(h), 1);
    },
  };
}
const flush = (): Promise<void> => new Promise((r) => setTimeout(r, 0));
const SLIP = 0.05;

describe("PaperBroker.placeOrder — shorts", () => {
  let db: Database;
  let ltp: StubLtp;
  let broker: PaperBroker;
  let fills: OrderUpdate[];

  beforeEach(() => {
    db = openDb(":memory:");
    settingsRepo.ensureDefault(db);
    ltp = makeStubLtp();
    broker = new PaperBroker({
      db,
      ltpSource: ltp,
      slippageTicksFor: () => 1,
      tickSizeFor: () => 0.05,
      now: () => new Date("2026-05-23T04:30:00.000Z"),
    });
    fills = [];
    broker.onOrderUpdate((u) => {
      fills.push(u);
    });
  });
  afterEach(() => {
    broker.close();
    db.close();
  });

  it("MARKET SELL entry fills at ltp − slippage (adverse for the seller)", async () => {
    const { orderId } = await broker.placeOrder(P.entry({ ...base, positionSide: "SHORT" }));
    expect(paperOrdersRepo.getById(db, orderId)).toMatchObject({ side: "SELL", type: "MARKET" });
    ltp.setLtp("RELIANCE", 2500);
    await flush();
    expect(fills).toHaveLength(1);
    expect(fills[0]!.avgPrice).toBeCloseTo(2500 - SLIP, 9);
  });

  it("BUY stop (SL-M) does not fill below the trigger; fills at ≥ trigger at max(trigger, ltp) + slippage", async () => {
    const { orderId } = await broker.placeOrder(P.stop({ ...base, positionSide: "SHORT", level: 2525 }));
    expect(paperOrdersRepo.getById(db, orderId)).toMatchObject({ side: "BUY", type: "STOPLOSS_MARKET" });
    ltp.setLtp("RELIANCE", 2510);
    ltp.setLtp("RELIANCE", 2524.95);
    await flush();
    expect(fills).toHaveLength(0);
    ltp.setLtp("RELIANCE", 2526);
    await flush();
    expect(fills).toHaveLength(1);
    expect(fills[0]!.orderId).toBe(orderId);
    expect(fills[0]!.avgPrice).toBeCloseTo(2526 + SLIP, 9); // gapped to 2526 → ltp + slip
  });

  it("BUY LIMIT target does not fill above the limit; fills AT the limit once ltp ≤ limit", async () => {
    const { orderId } = await broker.placeOrder(P.target({ ...base, positionSide: "SHORT", level: 2450 }));
    expect(paperOrdersRepo.getById(db, orderId)).toMatchObject({ side: "BUY", type: "LIMIT" });
    ltp.setLtp("RELIANCE", 2460);
    await flush();
    expect(fills).toHaveLength(0);
    ltp.setLtp("RELIANCE", 2449);
    await flush();
    expect(fills).toHaveLength(1);
    expect(fills[0]!.avgPrice).toBe(2450);
  });

  it("EOD square-off buys back: the protective BUYs are force-filled at LTP and tagged as an EOD exit", async () => {
    const eod = new Date("2026-05-23T09:51:00.000Z"); // 15:21 IST, past trading_end 15:15
    const stop = await broker.placeOrder(P.stop({ ...base, positionSide: "SHORT", level: 2525 }));
    const tgt = await broker.placeOrder(P.target({ ...base, positionSide: "SHORT", level: 2450 }));
    ltp.setLtp("RELIANCE", 2490);
    await flush();
    expect(fills).toHaveLength(0);
    await broker.runEodSquareOff(eod);
    expect(fills.map((f) => f.orderId).sort()).toEqual([stop.orderId, tgt.orderId].sort());
    for (const f of fills) {
      expect(f.avgPrice).toBe(2490);
      expect(f.exitReason).toBe("eod");
    }
    expect(paperOrdersRepo.getById(db, stop.orderId)!.side).toBe("BUY");
  });

  it("listOpenPositions reports a SHORT paper position with its side", async () => {
    db.query(
      `INSERT INTO positions (symbol, qty, product, entry_price, status, mode, side, opened_at)
       VALUES ('RELIANCE', 10, 'MIS', 2500, 'open', 'paper', 'SHORT', '2026-05-23T04:30:00.000Z'),
              ('TCS', 5, 'MIS', 3500, 'open', 'paper', 'LONG', '2026-05-23T04:30:00.000Z')`,
    ).run();
    expect(await broker.listOpenPositions()).toEqual([
      { symbol: "RELIANCE", qty: 10, product: "MIS", side: "SHORT" },
      { symbol: "TCS", qty: 5, product: "MIS" },
    ]);
  });
});

// ── AngelBroker ───────────────────────────────────────────────────────────────

interface Captured {
  path: string;
  body: Record<string, unknown>;
}
let server: ReturnType<typeof Bun.serve>;
let baseUrl: string;
const captured: Captured[] = [];
let responder: (c: Captured) => unknown;

beforeAll(() => {
  server = Bun.serve({
    port: 0,
    async fetch(req) {
      const url = new URL(req.url);
      let body: Record<string, unknown> = {};
      try {
        body = (await req.json()) as Record<string, unknown>;
      } catch {
        body = {};
      }
      const c = { path: url.pathname, body };
      captured.push(c);
      return Response.json(responder(c));
    },
  });
  baseUrl = `http://127.0.0.1:${server.port}`;
});
afterAll(() => server.stop(true));

const INST: Instrument = { tradingsymbol: "RELIANCE-EQ", symboltoken: "2885", tickSize: 0.05, exchange: "NSE" };
const resolver: InstrumentResolver = {
  resolve(s: string): Instrument {
    if (s !== "RELIANCE") throw new Error(`unknown ${s}`);
    return INST;
  },
};
const ok = { status: true, message: "SUCCESS", errorcode: "", data: { orderid: "A-1" } };

function makeAngel(): AngelBroker {
  const rest = new SmartApiRest({ baseUrl, apiKey: "k", getJwt: () => "jwt" });
  return new AngelBroker({ rest, resolver, ltpSource: { getLtp: () => 2500 }, db: openDb(":memory:") });
}

const common = {
  duration: "DAY",
  squareoff: "0",
  stoploss: "0",
  quantity: "10",
  tradingsymbol: "RELIANCE-EQ",
  symboltoken: "2885",
  exchange: "NSE",
};

describe("AngelBroker.placeOrder — shorts", () => {
  beforeEach(() => {
    captured.length = 0;
    responder = () => ok;
  });

  it("SHORT entry → variety NORMAL, MARKET, SELL, INTRADAY", async () => {
    const r = await makeAngel().placeOrder(P.entry({ ...base, positionSide: "SHORT" }));
    expect(r.orderId).toBe("A-1");
    expect(captured[0]!.body).toEqual({
      ...common,
      variety: "NORMAL",
      ordertype: "MARKET",
      transactiontype: "SELL",
      producttype: "INTRADAY",
      price: "0",
      triggerprice: "0",
    });
  });

  it("SHORT stop → variety STOPLOSS, STOPLOSS_MARKET, BUY, trigger rounded DOWN to the tick", async () => {
    const r = await makeAngel().placeOrder(P.stop({ ...base, positionSide: "SHORT", level: 2525.04 }));
    expect(r.triggerPrice).toBe(2525);
    expect(captured[0]!.body).toEqual({
      ...common,
      variety: "STOPLOSS",
      ordertype: "STOPLOSS_MARKET",
      transactiontype: "BUY",
      producttype: "INTRADAY",
      price: "0",
      triggerprice: "2525",
    });
  });

  it("SHORT target → variety NORMAL, LIMIT, BUY, price rounded UP to the tick", async () => {
    const r = await makeAngel().placeOrder(P.target({ ...base, positionSide: "SHORT", level: 2449.96 }));
    expect(r.limitPrice).toBe(2450);
    expect(captured[0]!.body).toEqual({
      ...common,
      variety: "NORMAL",
      ordertype: "LIMIT",
      transactiontype: "BUY",
      producttype: "INTRADAY",
      price: "2450",
      triggerprice: "0",
    });
  });

  it("SHORT flatten → MARKET BUY", async () => {
    await makeAngel().placeOrder(P.flatten({ ...base, positionSide: "SHORT" }));
    expect(captured[0]!.body).toMatchObject({ variety: "NORMAL", ordertype: "MARKET", transactiontype: "BUY" });
  });

  // The v1 LONG payloads, pinned byte-for-byte (key order included) as AngelBroker sent them
  // before Batch B (b133107:src/broker/angel.ts). Both the policy path and the v1 convenience
  // methods must produce exactly these bodies.
  const V1 = (fields: string): string =>
    `{${fields},"squareoff":"0","stoploss":"0","quantity":"10","tradingsymbol":"RELIANCE-EQ","symboltoken":"2885","exchange":"NSE"}`;
  const V1_ENTRY = V1(`"variety":"NORMAL","ordertype":"MARKET","transactiontype":"BUY","producttype":"INTRADAY","duration":"DAY","price":"0","triggerprice":"0"`);
  const V1_STOP = V1(`"variety":"STOPLOSS","ordertype":"STOPLOSS_MARKET","transactiontype":"SELL","producttype":"INTRADAY","duration":"DAY","price":"0","triggerprice":"2475.1"`);
  const V1_TARGET = V1(`"variety":"NORMAL","ordertype":"LIMIT","transactiontype":"SELL","producttype":"INTRADAY","duration":"DAY","price":"2550.05","triggerprice":"0"`);
  const V1_FLATTEN = V1(`"variety":"NORMAL","ordertype":"MARKET","transactiontype":"SELL","producttype":"INTRADAY","duration":"DAY","price":"0","triggerprice":"0"`);

  it("LONG specs from the CURRENT policy produce the pinned v1 payloads exactly", async () => {
    const a = makeAngel();
    await a.placeOrder(P.entry({ ...base, positionSide: "LONG" }));
    await a.placeOrder(P.stop({ ...base, positionSide: "LONG", level: 2475.123 })); // nearest → 2475.1
    await a.placeOrder(P.target({ ...base, positionSide: "LONG", level: 2550.03 })); // nearest → 2550.05
    await a.placeOrder(P.flatten({ ...base, positionSide: "LONG" }));
    expect(captured.map((c) => JSON.stringify(c.body))).toEqual([V1_ENTRY, V1_STOP, V1_TARGET, V1_FLATTEN]);
  });

  it("the v1 convenience methods still produce the pinned v1 payloads exactly", async () => {
    const a = makeAngel();
    await a.placeMarketBuy("RELIANCE", 10, "MIS");
    await a.placeStopLoss("RELIANCE", 10, 2475.123, "MIS");
    await a.placeTarget("RELIANCE", 10, 2550.03, "MIS");
    await a.placeMarketSell("RELIANCE", 10, "MIS");
    expect(captured.map((c) => JSON.stringify(c.body))).toEqual([V1_ENTRY, V1_STOP, V1_TARGET, V1_FLATTEN]);
  });

  it("an SL-Limit spec rounds its trigger and its limit INDEPENDENTLY (triggerRounding / limitRounding)", async () => {
    const r = await makeAngel().placeOrder({
      ...P.stop({ ...base, positionSide: "SHORT", level: 2525.04 }), // triggerRounding: down → 2525
      kind: "STOPLOSS_LIMIT",
      limitPrice: 2537.66,
      limitRounding: "up", // → 2537.7
    });
    expect(r).toMatchObject({ triggerPrice: 2525, limitPrice: 2537.7 });
    expect(captured[0]!.body).toMatchObject({ variety: "STOPLOSS", ordertype: "STOPLOSS_LIMIT", triggerprice: "2525", price: "2537.7" });
  });

  it("listOpenPositions maps a negative netqty to a SHORT of |netqty| (longs unchanged)", async () => {
    responder = () => ({
      status: true,
      message: "SUCCESS",
      errorcode: "",
      data: [
        { tradingsymbol: "RELIANCE-EQ", symbolname: "RELIANCE", netqty: "-10", producttype: "INTRADAY" },
        { tradingsymbol: "SBIN-EQ", symbolname: "SBIN", netqty: "5", producttype: "DELIVERY" },
        { tradingsymbol: "TCS-EQ", symbolname: "TCS", netqty: "0", producttype: "INTRADAY" },
      ],
    });
    expect(await makeAngel().listOpenPositions()).toEqual([
      { symbol: "RELIANCE", qty: 10, product: "MIS", side: "SHORT" },
      { symbol: "SBIN", qty: 5, product: "CNC" },
    ]);
  });

  it("rejects a spec missing the price its kind needs (never sends triggerprice 'undefined')", async () => {
    const bad = { ...P.stop({ ...base, positionSide: "SHORT", level: 2525 }), triggerPrice: undefined };
    await expect(makeAngel().placeOrder(bad)).rejects.toThrow();
    expect(captured).toHaveLength(0);
  });
});

// ── RoutingBroker ─────────────────────────────────────────────────────────────

describe("RoutingBroker.placeOrder", () => {
  it("routes by spec.mode when present (K.3), else by the symbol's resolved lane", async () => {
    const db = openDb(":memory:");
    settingsRepo.ensureDefault(db);
    settingsRepo.update(db, { globalPaperMode: false });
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
    const paper = new MockBroker();
    const live = new MockBroker();
    const routing = new RoutingBroker({ db, paper, live });

    await routing.placeOrder(P.entry({ ...base, positionSide: "SHORT", mode: "paper" }));
    expect(paper.getOrders()).toHaveLength(1);
    expect(live.getOrders()).toHaveLength(0);

    await routing.placeOrder(P.stop({ ...base, positionSide: "SHORT", level: 2525 }));
    expect(live.getOrders()).toHaveLength(1); // no mode → resolved lane (live)
    db.close();
  });
});
