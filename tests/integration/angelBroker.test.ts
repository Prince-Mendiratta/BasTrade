// Task 1.4 — Angel One broker adapter (lean fetch-based REST client + AngelBroker).
// Written BEFORE implementation (TDD: red → green).
//
// HERMETIC: stands up a local Bun.serve mock SmartAPI server returning the documented
// envelopes (success + a status:false/errorcode failure). No real credentials, no real
// network. Asserts: exact payload fields/enums per order type, envelope success parsing,
// BrokerError thrown on status:false, roundToTick applied to SL/target prices, and the
// MIS→INTRADAY / CNC→DELIVERY product mapping.

import { describe, it, expect, beforeAll, afterAll, beforeEach } from "bun:test";
import { SmartApiRest, BrokerError } from "../../src/broker/smartApiRest.ts";
import { AngelBroker } from "../../src/broker/angel.ts";
import { roundToTick } from "../../src/broker/tick.ts";
import { openDb } from "../../src/store/db.ts";
import { positionsRepo } from "../../src/store/repositories.ts";
import type { Instrument, InstrumentResolver } from "../../src/broker/instruments.ts";
import type { LtpSource } from "../../src/broker/types.ts";

// ── roundToTick unit tests (pure helper) ─────────────────────────────────────

describe("roundToTick", () => {
  it("rounds to the nearest 0.05 tick (default)", () => {
    expect(roundToTick(2478.267, 0.05)).toBe(2478.25);
    expect(roundToTick(2478.28, 0.05)).toBe(2478.3);
    expect(roundToTick(100, 0.05)).toBe(100);
  });

  it("defaults the tick to 0.05 when omitted", () => {
    expect(roundToTick(2478.267)).toBe(2478.25);
  });

  it("handles half-up rounding at the midpoint", () => {
    expect(roundToTick(0.025, 0.05)).toBe(0.05);
  });

  it("respects a different tick size", () => {
    expect(roundToTick(101.13, 0.10)).toBe(101.1);
    expect(roundToTick(101.16, 0.10)).toBe(101.2);
  });

  it("throws a BrokerError on a non-finite price (money-safety guard)", () => {
    expect(() => roundToTick(NaN)).toThrow(BrokerError);
    expect(() => roundToTick(Infinity)).toThrow(BrokerError);
    expect(() => roundToTick(-Infinity)).toThrow(BrokerError);
  });

  it("throws on a non-positive price", () => {
    expect(() => roundToTick(0)).toThrow(BrokerError);
    expect(() => roundToTick(-5)).toThrow(BrokerError);
  });
});

// ── Mock SmartAPI HTTP server ────────────────────────────────────────────────

interface CapturedRequest {
  path: string;
  headers: Record<string, string>;
  body: Record<string, unknown>;
}

let server: ReturnType<typeof Bun.serve>;
let baseUrl: string;
const captured: CapturedRequest[] = [];
// Per-path canned responses (the test sets these before each scenario).
let responder: (req: CapturedRequest) => unknown;

beforeAll(() => {
  server = Bun.serve({
    port: 0,
    async fetch(req) {
      const url = new URL(req.url);
      const headers: Record<string, string> = {};
      req.headers.forEach((v, k) => (headers[k] = v));
      let body: Record<string, unknown> = {};
      try {
        body = (await req.json()) as Record<string, unknown>;
      } catch {
        body = {};
      }
      const captureEntry: CapturedRequest = { path: url.pathname, headers, body };
      captured.push(captureEntry);
      return Response.json(responder(captureEntry));
    },
  });
  baseUrl = `http://127.0.0.1:${server.port}`;
});

afterAll(() => server.stop(true));

// ── Fixtures ──────────────────────────────────────────────────────────────────

const INSTRUMENTS: Record<string, Instrument> = {
  RELIANCE: { tradingsymbol: "RELIANCE-EQ", symboltoken: "2885", tickSize: 0.05, exchange: "NSE" },
  SBIN: { tradingsymbol: "SBIN-EQ", symboltoken: "3045", tickSize: 0.05, exchange: "NSE" },
};

const resolver: InstrumentResolver = {
  resolve(symbol: string): Instrument {
    const inst = INSTRUMENTS[symbol];
    if (!inst) throw new Error(`unknown symbol ${symbol}`);
    return inst;
  },
};

const ltpStub: LtpSource = {
  getLtp(symbol: string): number {
    if (symbol === "RELIANCE") return 2500;
    throw new Error(`no ltp for ${symbol}`);
  },
};

function makeBroker(): AngelBroker {
  const rest = new SmartApiRest({
    baseUrl,
    apiKey: "test-api-key",
    getJwt: () => "test-jwt",
  });
  // Each broker gets its own in-memory DB so its place→cancel happy-path tests are
  // self-contained. (The variety-durability tests in angelBroker.varietyDurability.test.ts
  // exercise restart-derived cancel against a pre-seeded DB.)
  const db = openDb(":memory:");
  return new AngelBroker({ rest, resolver, ltpSource: ltpStub, db });
}

const orderSuccess = {
  status: true,
  message: "SUCCESS",
  errorcode: "",
  data: { orderid: "201020000000080", uniqueorderid: "uniq-123", script: "RELIANCE-EQ" },
};

describe("AngelBroker", () => {
  beforeEach(() => {
    captured.length = 0;
    responder = () => orderSuccess;
  });

  it("getLtp delegates to the injected LtpSource", () => {
    const broker = makeBroker();
    expect(broker.getLtp("RELIANCE")).toBe(2500);
    expect(() => broker.getLtp("UNKNOWN")).toThrow();
  });

  it("placeMarketBuy sends the documented MARKET payload (MIS→INTRADAY) and returns orderid", async () => {
    const broker = makeBroker();
    const id = await broker.placeMarketBuy("RELIANCE", 10, "MIS");
    expect(id).toBe("201020000000080");

    expect(captured.length).toBe(1);
    const { body, headers } = captured[0]!;
    expect(body.variety).toBe("NORMAL");
    expect(body.ordertype).toBe("MARKET");
    expect(body.transactiontype).toBe("BUY");
    expect(body.producttype).toBe("INTRADAY");
    expect(body.duration).toBe("DAY");
    expect(body.quantity).toBe("10");
    expect(body.tradingsymbol).toBe("RELIANCE-EQ");
    expect(body.symboltoken).toBe("2885");
    expect(body.exchange).toBe("NSE");
    expect(body.price).toBe("0");
    expect(body.triggerprice).toBe("0");

    // Required SmartAPI headers.
    expect(headers["x-privatekey"]).toBe("test-api-key");
    expect(headers["x-usertype"]).toBe("USER");
    expect(headers["x-sourceid"]).toBe("WEB");
    expect(headers["authorization"]).toBe("Bearer test-jwt");
    expect(headers["x-clientlocalip"]).toBeDefined();
    expect(headers["x-clientpublicip"]).toBeDefined();
    expect(headers["x-macaddress"]).toBeDefined();
  });

  it("placeMarketBuy maps CNC→DELIVERY", async () => {
    const broker = makeBroker();
    await broker.placeMarketBuy("RELIANCE", 5, "CNC");
    expect(captured[0]!.body.producttype).toBe("DELIVERY");
    expect(captured[0]!.body.quantity).toBe("5");
  });

  it("placeMarketSell sends a NORMAL MARKET SELL (flatten / square-off path) and returns the orderid", async () => {
    const broker = makeBroker();
    const id = await broker.placeMarketSell("RELIANCE", 10, "MIS");
    expect(id).toBe("201020000000080");
    const { body } = captured[0]!;
    expect(body.variety).toBe("NORMAL");
    expect(body.ordertype).toBe("MARKET");
    expect(body.transactiontype).toBe("SELL");
    expect(body.producttype).toBe("INTRADAY");
    expect(body.quantity).toBe("10");
    expect(body.price).toBe("0");
    expect(body.triggerprice).toBe("0");
  });

  it("placeStopLoss sends STOPLOSS / STOPLOSS_MARKET / SELL with rounded triggerprice and returns the rounded price", async () => {
    const broker = makeBroker();
    const result = await broker.placeStopLoss("RELIANCE", 10, 2478.267, "MIS");
    const { body } = captured[0]!;
    expect(body.variety).toBe("STOPLOSS");
    expect(body.ordertype).toBe("STOPLOSS_MARKET");
    expect(body.transactiontype).toBe("SELL");
    expect(body.producttype).toBe("INTRADAY");
    // 2478.267 → rounded to 0.05 tick → 2478.25
    expect(body.triggerprice).toBe("2478.25");
    expect(body.price).toBe("0");
    // The adapter returns the tick-rounded price it actually submitted (carried-over review item).
    expect(result.orderId).toBe("201020000000080");
    expect(result.price).toBe(2478.25);
  });

  it("placeTarget sends LIMIT / SELL with rounded limit price and returns the rounded price", async () => {
    const broker = makeBroker();
    const result = await broker.placeTarget("RELIANCE", 10, 2552.733, "MIS");
    const { body } = captured[0]!;
    expect(body.variety).toBe("NORMAL");
    expect(body.ordertype).toBe("LIMIT");
    expect(body.transactiontype).toBe("SELL");
    // 2552.733 → rounded to 0.05 tick → 2552.75
    expect(body.price).toBe("2552.75");
    expect(body.triggerprice).toBe("0");
    expect(result.orderId).toBe("201020000000080");
    expect(result.price).toBe(2552.75);
  });

  it("throws a typed BrokerError carrying errorcode on a status:false envelope", async () => {
    responder = () => ({
      status: false,
      message: "Invalid order quantity",
      errorcode: "AB1004",
      data: null,
    });
    const broker = makeBroker();
    let caught: unknown;
    try {
      await broker.placeMarketBuy("RELIANCE", 10, "MIS");
    } catch (e) {
      caught = e;
    }
    expect(caught).toBeInstanceOf(BrokerError);
    expect((caught as BrokerError).errorcode).toBe("AB1004");
    expect((caught as BrokerError).message).toContain("Invalid order quantity");
  });

  it("cancelOrder uses variety=STOPLOSS when the order id matches a persisted sl_order_id (H.1)", async () => {
    // The broker derives variety from the positions table (restart-durable), not from
    // an in-memory map. Seed a row whose sl_order_id is the order to cancel.
    const db = openDb(":memory:");
    const rest = new SmartApiRest({ baseUrl, apiKey: "test-api-key", getJwt: () => "test-jwt" });
    const broker = new AngelBroker({ rest, resolver, ltpSource: ltpStub, db });
    positionsRepo.insertOpen(db, {
      symbol: "RELIANCE",
      qty: 10,
      product: "MIS",
      entryPrice: 2500,
      slPrice: 2475,
      targetPrice: 2550,
      openedAt: new Date(),
      entryOrderId: "e-1",
      slOrderId: "sl-1",
      targetOrderId: "t-1",
    });
    await broker.cancelOrder("sl-1");
    const { body } = captured[0]!;
    expect(body.orderid).toBe("sl-1");
    expect(body.variety).toBe("STOPLOSS");
    db.close();
  });

  it("cancelOrder defaults variety to NORMAL for a market/target order", async () => {
    const db = openDb(":memory:");
    const rest = new SmartApiRest({ baseUrl, apiKey: "test-api-key", getJwt: () => "test-jwt" });
    const broker = new AngelBroker({ rest, resolver, ltpSource: ltpStub, db });
    // Seed a pending row so the entry order id is known → NORMAL variety, no warn log.
    positionsRepo.insertPending(db, {
      symbol: "RELIANCE",
      qty: 10,
      product: "MIS",
      entryOrderId: "e-1",
      slPct: 1,
      targetPct: 2,
    });
    await broker.cancelOrder("e-1");
    expect(captured[0]!.body.variety).toBe("NORMAL");
    expect(captured[0]!.body.orderid).toBe("e-1");
    db.close();
  });

  it("listOpenPositions maps getPosition rows to BrokerPosition (net long only)", async () => {
    responder = () => ({
      status: true,
      message: "SUCCESS",
      errorcode: "",
      data: [
        { tradingsymbol: "RELIANCE-EQ", symbolname: "RELIANCE", netqty: "10", producttype: "INTRADAY" },
        { tradingsymbol: "SBIN-EQ", symbolname: "SBIN", netqty: "5", producttype: "DELIVERY" },
        { tradingsymbol: "TCS-EQ", symbolname: "TCS", netqty: "0", producttype: "INTRADAY" },
      ],
    });
    const broker = makeBroker();
    const positions = await broker.listOpenPositions();
    expect(positions).toEqual([
      { symbol: "RELIANCE", qty: 10, product: "MIS" },
      { symbol: "SBIN", qty: 5, product: "CNC" },
    ]);
  });

  it("listOpenPositions returns [] when the broker reports no positions (data null)", async () => {
    responder = () => ({ status: true, message: "SUCCESS", errorcode: "", data: null });
    const broker = makeBroker();
    expect(await broker.listOpenPositions()).toEqual([]);
  });
});
