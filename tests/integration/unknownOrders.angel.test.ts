// Wave 2 R1a — drill K5 in miniature, against a mock SmartAPI server: placeOrder is accepted but
// its response arrives after the hard timeout. The real AngelBroker + SmartApiRest + OrderManager
// must turn that into exactly ONE order at the broker, found by its ordertag and adopted.

import { parseOrdertag } from "../../src/execution/ordertag.ts";
import { describe, it, expect, beforeAll, afterAll, beforeEach } from "bun:test";
import { openDb } from "../../src/store/db.ts";
import { AngelBroker } from "../../src/broker/angel.ts";
import { SmartApiRest } from "../../src/broker/smartApiRest.ts";
import { OrderManager } from "../../src/execution/orderManager.ts";
import { dayStateRepo, ordersRepo, positionsRepo, settingsRepo } from "../../src/store/repositories.ts";

const PLACE = "/rest/secure/angelbroking/order/v1/placeOrder";
const BOOK = "/rest/secure/angelbroking/order/v1/getOrderBook";
const TRADES = "/rest/secure/angelbroking/order/v1/getTradeBook";
const POSITIONS = "/rest/secure/angelbroking/order/v1/getPosition";
const NOW = new Date("2026-11-30T04:30:00.000Z");

interface Placed {
  orderid: string;
  body: Record<string, unknown>;
}
let server: ReturnType<typeof Bun.serve>;
let baseUrl: string;
const placed: Placed[] = [];
let slowPlace = 0;
let bookShowsOrders = true;
let tradeBookShowsOrders = false;

const env = (data: unknown): Response => Response.json({ status: true, message: "SUCCESS", errorcode: "", data });

beforeAll(() => {
  server = Bun.serve({
    port: 0,
    async fetch(req) {
      const path = new URL(req.url).pathname;
      const body = (await req.json().catch(() => ({}))) as Record<string, unknown>;
      if (path === PLACE) {
        const orderid = `A-${placed.length + 1}`;
        placed.push({ orderid, body }); // accepted at the "exchange" before the response is sent
        // One-shot: only the next placement is slow (the protective legs after it are not).
        const delay = slowPlace;
        slowPlace = 0;
        if (delay > 0) await Bun.sleep(delay);
        return env({ orderid });
      }
      const row = (p: Placed) => ({
        orderid: p.orderid,
        orderstatus: "open",
        transactiontype: p.body.transactiontype,
        tradingsymbol: p.body.tradingsymbol,
        symbolname: "RELIANCE",
        symboltoken: p.body.symboltoken,
        exchange: p.body.exchange,
        quantity: p.body.quantity,
        triggerprice: p.body.triggerprice,
        price: p.body.price,
        ordertag: p.body.ordertag,
      });
      if (path === BOOK) return env(bookShowsOrders ? placed.map(row) : []);
      if (path === TRADES) {
        return env(
          tradeBookShowsOrders
            ? placed.map((p) => ({
                orderid: p.orderid, tradingsymbol: p.body.tradingsymbol, transactiontype: p.body.transactiontype,
                fillsize: p.body.quantity, fillprice: "2500", ordertag: p.body.ordertag,
              }))
            : [],
        );
      }
      if (path === POSITIONS) return env([]);
      return env(null);
    },
  });
  baseUrl = `http://127.0.0.1:${server.port}`;
});
afterAll(() => server.stop(true));

beforeEach(() => {
  placed.length = 0;
  slowPlace = 0;
  bookShowsOrders = true;
  tradeBookShowsOrders = false;
});

function setup() {
  const db = openDb(":memory:");
  settingsRepo.ensureDefault(db);
  dayStateRepo.ensureToday(db, "2026-11-30");
  const angel = new AngelBroker({
    rest: new SmartApiRest({ baseUrl, apiKey: "k", getJwt: () => "jwt", orderTimeoutMs: 80, readTimeoutMs: 1000 }),
    resolver: { resolve: () => ({ tradingsymbol: "RELIANCE-EQ", symboltoken: "2885", tickSize: 0.05, exchange: "NSE" }) },
    ltpSource: { getLtp: () => 2500 },
    db,
  });
  const mgr = new OrderManager(angel, db, () => NOW, undefined, undefined, { unknownLookup: { sleep: async () => {} } });
  angel.onOrderUpdate((u) => mgr.handleOrderUpdate(u));
  return { db, angel, mgr };
}

const INTENT = { symbol: "RELIANCE", side: "BUY" as const, qty: 10, product: "MIS" as const, slPct: 1, targetPct: 2, mode: "live" as const };

describe("AngelBroker: accepted order, response after the hard timeout", () => {
  it("the entry is found in the order book by its ordertag and adopted — one POST, one order", async () => {
    const { db, mgr } = setup();
    slowPlace = 400;
    const { entryOrderId, positionId } = await mgr.placeEntry(INTENT);
    expect(placed).toHaveLength(1);
    expect(entryOrderId).toBe("A-1");
    expect(ordersRepo.listForPosition(db, positionId)[0]).toMatchObject({
      state: "placed",
      resolvedVia: "orderbook",
      brokerOrderId: "A-1",
      ordertag: placed[0]!.body.ordertag,
    });
    expect(positionsRepo.getByEntryOrderId(db, "A-1")!.status).toBe("pending");
  });

  it("falls back to the trade book when the order book does not show it", async () => {
    const { db, mgr } = setup();
    slowPlace = 400;
    bookShowsOrders = false;
    tradeBookShowsOrders = true;
    const { entryOrderId, positionId } = await mgr.placeEntry(INTENT);
    expect(entryOrderId).toBe("A-1");
    expect(ordersRepo.listForPosition(db, positionId)[0]).toMatchObject({ state: "placed", resolvedVia: "tradebook" });
    // One entry POST. R1b: a trade-book hit is an EXECUTED entry, so it is protected at once.
    // Equity order-type swap: LIMIT entry → SL-L stop → LIMIT target (was MARKET → SL-M → LIMIT).
    expect(placed.filter((p) => parseOrdertag(String(p.body.ordertag ?? ""))?.role === "E")).toHaveLength(1);
    expect(placed.map((p) => p.body.ordertype)).toEqual(["LIMIT", "STOPLOSS_LIMIT", "LIMIT"]);
  }, 30_000); // hygiene: a heavy test (~2 s idle) must not hit bun's 5 s default on a loaded VM

  it("a timed-out stop is adopted with the broker's held trigger; exactly one stop", async () => {
    const { db, angel, mgr } = setup();
    const { entryOrderId, positionId } = await mgr.placeEntry(INTENT);
    slowPlace = 400; // the stop's response is late
    await angel.emitOrderUpdate({ orderId: entryOrderId, status: "FILLED", avgPrice: 2500.03 });
    slowPlace = 0;
    const stops = placed.filter((p) => p.body.ordertype === "STOPLOSS_LIMIT"); // equity order-type swap: SL-L (was SL-M)
    expect(stops).toHaveLength(1);
    const pos = positionsRepo.getById(db, positionId)!;
    expect(pos.status).toBe("open");
    expect(pos.slOrderId).toBe(stops[0]!.orderid);
    // 2500.03 × 0.99 = 2475.0297 → the broker holds 2475.05 (nearest tick), not the raw level.
    expect(db.query<{ p: number }, []>("SELECT sl_price AS p FROM positions").get()!.p).toBe(Number(stops[0]!.body.triggerprice));
  });
});
