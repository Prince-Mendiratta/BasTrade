// Wave 2 R1a — SmartAPI REST hard timeouts (written BEFORE implementation; TDD red → green).
//
//   • Every call runs under AbortSignal.timeout: order mutations (placeOrder / cancelOrder /
//     modifyOrder) default to 3 s, reads to a configurable read timeout.
//   • A timeout surfaces as a typed BrokerError("TIMEOUT") — including a body that stalls after
//     the headers arrived (not a misleading INVALID_JSON).
//   • A transport failure is BrokerError("NETWORK").
//   • An order POST is NEVER retried: exactly one request reaches the server.
//   • isAmbiguousBrokerError() tells "the order may or may not exist" (timeout, reset, unreadable
//     response, gateway 5xx) apart from a definite rejection.

import { describe, it, expect, beforeAll, afterAll, beforeEach } from "bun:test";
import { BrokerError, SmartApiRest, isAmbiguousBrokerError } from "../../src/broker/smartApiRest.ts";
import { AngelBroker } from "../../src/broker/angel.ts";
import { openDb } from "../../src/store/db.ts";
import { MARKET_SLM_LIMIT_POLICY } from "../../src/execution/orderPolicy.ts";

const PLACE = "/rest/secure/angelbroking/order/v1/placeOrder";
const CANCEL = "/rest/secure/angelbroking/order/v1/cancelOrder";
const BOOK = "/rest/secure/angelbroking/order/v1/getOrderBook";

let server: ReturnType<typeof Bun.serve>;
let baseUrl: string;
const hits: string[] = [];
let delayMs = 0;
let stallBody = false;

const ok = { status: true, message: "SUCCESS", errorcode: "", data: { orderid: "A-1" } };

beforeAll(() => {
  server = Bun.serve({
    port: 0,
    async fetch(req) {
      const url = new URL(req.url);
      hits.push(url.pathname);
      if (stallBody) {
        // Headers now, the body never completes.
        const stream = new ReadableStream({
          start(c) {
            c.enqueue(new TextEncoder().encode('{"status":tr'));
          },
        });
        return new Response(stream, { headers: { "content-type": "application/json" } });
      }
      if (delayMs > 0) await Bun.sleep(delayMs);
      return Response.json(ok);
    },
  });
  baseUrl = `http://127.0.0.1:${server.port}`;
});
afterAll(() => server.stop(true));

beforeEach(() => {
  hits.length = 0;
  delayMs = 0;
  stallBody = false;
});

const rest = (o: { orderTimeoutMs?: number; readTimeoutMs?: number } = {}): SmartApiRest =>
  new SmartApiRest({ baseUrl, apiKey: "k", getJwt: () => "jwt", ...o });

async function codeOf(p: Promise<unknown>): Promise<string> {
  try {
    await p;
  } catch (e) {
    expect(e).toBeInstanceOf(BrokerError);
    return (e as BrokerError).errorcode;
  }
  throw new Error("expected a rejection");
}

describe("SmartApiRest — hard timeouts", () => {
  it("defaults: 3 s for order mutations; reads use the read timeout", () => {
    const r = rest();
    expect(r.timeoutMsFor(PLACE)).toBe(3000);
    expect(r.timeoutMsFor(CANCEL)).toBe(3000);
    expect(r.timeoutMsFor("/rest/secure/angelbroking/order/v1/modifyOrder")).toBe(3000);
    expect(r.timeoutMsFor(BOOK)).toBeGreaterThan(0);
    expect(rest({ readTimeoutMs: 1234 }).timeoutMsFor(BOOK)).toBe(1234);
    expect(rest({ orderTimeoutMs: 2500 }).timeoutMsFor(PLACE)).toBe(2500);
  });

  it("a slow placeOrder rejects with TIMEOUT at the order timeout", async () => {
    delayMs = 600;
    const t0 = performance.now();
    expect(await codeOf(rest({ orderTimeoutMs: 100 }).post(PLACE, {}))).toBe("TIMEOUT");
    expect(performance.now() - t0).toBeLessThan(450);
  });

  it("a slow read rejects with TIMEOUT at the read timeout; a fast one succeeds", async () => {
    delayMs = 400;
    expect(await codeOf(rest({ readTimeoutMs: 100 }).post(BOOK, {}))).toBe("TIMEOUT");
    delayMs = 10;
    expect(await rest({ readTimeoutMs: 400 }).post<{ orderid: string }>(BOOK, {})).toEqual({ orderid: "A-1" });
  });

  it("a per-call timeout overrides the default", async () => {
    delayMs = 300;
    expect(await codeOf(rest().post(BOOK, {}, { timeoutMs: 50 }))).toBe("TIMEOUT");
  });

  it("a body that stalls after the headers is a TIMEOUT, not INVALID_JSON", async () => {
    stallBody = true;
    expect(await codeOf(rest({ orderTimeoutMs: 150 }).post(PLACE, {}))).toBe("TIMEOUT");
  });

  it("a refused connection is a typed NETWORK error", async () => {
    // An OS-picked port that was bound and then released — nothing real listens there.
    const tmp = Bun.serve({ port: 0, fetch: () => new Response("") });
    const port = tmp.port;
    tmp.stop(true);
    const dead = new SmartApiRest({ baseUrl: `http://127.0.0.1:${port}`, apiKey: "k", getJwt: () => "jwt" });
    expect(await codeOf(dead.post(BOOK, {}))).toBe("NETWORK");
  });

  it("an order POST is never retried after a timeout", async () => {
    delayMs = 400;
    const angel = new AngelBroker({
      rest: rest({ orderTimeoutMs: 80 }),
      resolver: { resolve: () => ({ tradingsymbol: "RELIANCE-EQ", symboltoken: "2885", tickSize: 0.05, exchange: "NSE" }) },
      ltpSource: { getLtp: () => 2500 },
      db: openDb(":memory:"),
    });
    const spec = MARKET_SLM_LIMIT_POLICY.entry({ symbol: "RELIANCE", qty: 1, product: "MIS", positionSide: "LONG" }); // any well-formed spec (legacy MARKET: no quote needed)
    expect(await codeOf(angel.placeOrder(spec))).toBe("TIMEOUT");
    await Bun.sleep(600); // long enough for any retry to have landed
    expect(hits.filter((h) => h === PLACE)).toHaveLength(1);
  });
});

describe("isAmbiguousBrokerError", () => {
  it("timeouts, resets, unreadable responses and gateway 5xx are ambiguous", () => {
    for (const code of ["TIMEOUT", "NETWORK", "INVALID_JSON", "EMPTY_RESPONSE", "HTTP_502", "HTTP_503", "HTTP_504", "HTTP_500"]) {
      expect(isAmbiguousBrokerError(new BrokerError(code, "x"))).toBe(true);
    }
  });

  it("a business rejection, a 4xx, a bad spec or a plain Error is definite", () => {
    for (const code of ["AB1010", "AB4008", "HTTP_400", "HTTP_403", "INVALID_ORDER_SPEC", "INSTRUMENT_UNKNOWN", "UNKNOWN"]) {
      expect(isAmbiguousBrokerError(new BrokerError(code, "x"))).toBe(false);
    }
    expect(isAmbiguousBrokerError(new Error("boom"))).toBe(false);
    expect(isAmbiguousBrokerError("nope")).toBe(false);
  });
});
