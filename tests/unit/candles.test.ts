// Batch B1 — historical candle fetch (additive, read-only).
// Written BEFORE implementation (TDD: red → green).
//
// HERMETIC: never touches a real Angel One URL. Two layers under test:
//   1. getCandleData(rest, {...}) — POSTs the SmartAPI historical-candle endpoint with
//      {exchange, symboltoken, interval, fromdate, todate}, parses the [ts,o,h,l,c,v]
//      row envelope into a typed OHLCV array, and propagates BrokerError on status:false.
//   2. fetchDayCandles({...}) — a thin helper that resolves a symbol → symboltoken via the
//      instrument-master resolver and fetches that day's candles, applying a configurable
//      time buffer around the session.
//
// fetch is mocked at the SmartApiRest layer (deps.fetchImpl) so no network is hit.

import { describe, it, expect } from "bun:test";
import { SmartApiRest, BrokerError } from "../../src/broker/smartApiRest.ts";
import {
  getCandleData,
  fetchDayCandles,
  CANDLE_DATA_PATH,
  type Candle,
} from "../../src/broker/candles.ts";
import type { Instrument, InstrumentResolver } from "../../src/broker/instruments.ts";

// A captured request the mocked fetch records so tests can assert request shape.
interface Captured {
  url: string;
  method: string;
  headers: Record<string, string>;
  body: Record<string, unknown>;
}

// Build a SmartApiRest whose fetch is replaced by a stub that records the request and
// returns the provided JSON envelope. `ok`/`statusCode` let us simulate transport failures.
function restWithResponse(
  envelope: unknown,
  out: Captured[],
  opts: { ok?: boolean; statusCode?: number } = {},
): SmartApiRest {
  const fetchImpl = (async (input: RequestInfo | URL, init?: RequestInit) => {
    const url = String(input);
    const headers: Record<string, string> = {};
    const h = new Headers(init?.headers);
    h.forEach((v, k) => (headers[k] = v));
    out.push({
      url,
      method: init?.method ?? "GET",
      headers,
      body: init?.body ? (JSON.parse(String(init.body)) as Record<string, unknown>) : {},
    });
    return new Response(JSON.stringify(envelope), {
      status: opts.statusCode ?? 200,
      headers: { "Content-Type": "application/json" },
    });
  }) as unknown as typeof fetch;

  return new SmartApiRest({
    baseUrl: "https://mock.invalid",
    apiKey: "test-api-key",
    getJwt: () => "test-jwt",
    fetchImpl,
  });
}

// SmartAPI historical-candle success envelope: data is an array of
// [timestamp, open, high, low, close, volume] tuples.
const candleSuccess = {
  status: true,
  message: "SUCCESS",
  errorcode: "",
  data: [
    ["2026-06-12T09:15:00+05:30", 2500.0, 2505.5, 2499.0, 2503.25, 12345],
    ["2026-06-12T09:16:00+05:30", 2503.25, 2510.0, 2502.0, 2508.75, 6789],
  ],
};

describe("getCandleData", () => {
  it("POSTs the historical-candle endpoint with the documented body shape", async () => {
    const captured: Captured[] = [];
    const rest = restWithResponse(candleSuccess, captured);

    await getCandleData(rest, {
      exchange: "NSE",
      symboltoken: "2885",
      interval: "ONE_MINUTE",
      fromdate: "2026-06-12 09:15",
      todate: "2026-06-12 15:30",
    });

    expect(captured.length).toBe(1);
    const req = captured[0]!;
    expect(req.method).toBe("POST");
    // The endpoint path constant is part of the contract.
    expect(req.url).toBe(`https://mock.invalid${CANDLE_DATA_PATH}`);
    // Body fields exactly per the SmartAPI getCandleData contract.
    expect(req.body.exchange).toBe("NSE");
    expect(req.body.symboltoken).toBe("2885");
    expect(req.body.interval).toBe("ONE_MINUTE");
    expect(req.body.fromdate).toBe("2026-06-12 09:15");
    expect(req.body.todate).toBe("2026-06-12 15:30");
    // Authed call: the JWT bearer must be attached (reuses SmartApiRest headers).
    expect(req.headers["authorization"]).toBe("Bearer test-jwt");
    expect(req.headers["x-privatekey"]).toBe("test-api-key");
  });

  it("parses the [ts,o,h,l,c,v] envelope into a typed OHLCV array", async () => {
    const captured: Captured[] = [];
    const rest = restWithResponse(candleSuccess, captured);

    const candles = await getCandleData(rest, {
      exchange: "NSE",
      symboltoken: "2885",
      interval: "ONE_MINUTE",
      fromdate: "2026-06-12 09:15",
      todate: "2026-06-12 15:30",
    });

    expect(candles.length).toBe(2);
    const first: Candle = candles[0]!;
    expect(first.timestamp).toBe("2026-06-12T09:15:00+05:30");
    expect(first.open).toBe(2500.0);
    expect(first.high).toBe(2505.5);
    expect(first.low).toBe(2499.0);
    expect(first.close).toBe(2503.25);
    expect(first.volume).toBe(12345);

    const second = candles[1]!;
    expect(second.open).toBe(2503.25);
    expect(second.close).toBe(2508.75);
    expect(second.volume).toBe(6789);
  });

  it("coerces numeric string fields (defensive parse) into numbers", async () => {
    const captured: Captured[] = [];
    const rest = restWithResponse(
      {
        status: true,
        message: "SUCCESS",
        errorcode: "",
        data: [["2026-06-12T09:15:00+05:30", "2500.0", "2505.5", "2499.0", "2503.25", "100"]],
      },
      captured,
    );

    const candles = await getCandleData(rest, {
      exchange: "NSE",
      symboltoken: "2885",
      interval: "ONE_MINUTE",
      fromdate: "2026-06-12 09:15",
      todate: "2026-06-12 15:30",
    });
    expect(candles[0]!.open).toBe(2500.0);
    expect(candles[0]!.volume).toBe(100);
    expect(typeof candles[0]!.high).toBe("number");
  });

  it("returns an empty array when the broker returns no candles", async () => {
    const captured: Captured[] = [];
    const rest = restWithResponse(
      { status: true, message: "SUCCESS", errorcode: "", data: [] },
      captured,
    );
    const candles = await getCandleData(rest, {
      exchange: "NSE",
      symboltoken: "2885",
      interval: "ONE_MINUTE",
      fromdate: "2026-06-12 09:15",
      todate: "2026-06-12 15:30",
    });
    expect(candles).toEqual([]);
  });

  it("propagates a BrokerError on a status:false envelope (with errorcode)", async () => {
    const captured: Captured[] = [];
    const rest = restWithResponse(
      {
        status: false,
        message: "Invalid Token",
        errorcode: "AB1004",
        data: null,
      },
      captured,
    );

    let thrown: unknown;
    try {
      await getCandleData(rest, {
        exchange: "NSE",
        symboltoken: "2885",
        interval: "ONE_MINUTE",
        fromdate: "2026-06-12 09:15",
        todate: "2026-06-12 15:30",
      });
    } catch (e) {
      thrown = e;
    }
    expect(thrown).toBeInstanceOf(BrokerError);
    expect((thrown as BrokerError).errorcode).toBe("AB1004");
  });
});

// ── fetchDayCandles helper (resolver + candle fetch) ─────────────────────────

const INSTRUMENTS: Record<string, Instrument> = {
  RELIANCE: { tradingsymbol: "RELIANCE-EQ", symboltoken: "2885", tickSize: 0.05, exchange: "NSE" },
};

const resolver: InstrumentResolver = {
  resolve(symbol: string): Instrument {
    const inst = INSTRUMENTS[symbol];
    if (!inst) throw new Error(`unknown symbol ${symbol}`);
    return inst;
  },
};

describe("fetchDayCandles", () => {
  it("resolves symbol → symboltoken/exchange and fetches that day's 1-minute candles", async () => {
    const captured: Captured[] = [];
    const rest = restWithResponse(candleSuccess, captured);

    const candles = await fetchDayCandles({
      rest,
      resolver,
      symbol: "RELIANCE",
      date: "2026-06-12",
      interval: "ONE_MINUTE",
    });

    expect(candles.length).toBe(2);
    expect(candles[0]!.open).toBe(2500.0);

    const req = captured[0]!;
    expect(req.body.symboltoken).toBe("2885"); // resolved from RELIANCE
    expect(req.body.exchange).toBe("NSE");
    expect(req.body.interval).toBe("ONE_MINUTE");
    // Default session window with default buffer: 09:15 → 15:30 IST on the requested day.
    expect(req.body.fromdate).toBe("2026-06-12 09:15");
    expect(req.body.todate).toBe("2026-06-12 15:30");
  });

  it("applies a configurable time buffer (minutes) around the session window", async () => {
    const captured: Captured[] = [];
    const rest = restWithResponse(candleSuccess, captured);

    await fetchDayCandles({
      rest,
      resolver,
      symbol: "RELIANCE",
      date: "2026-06-12",
      interval: "ONE_MINUTE",
      bufferMinutes: 5,
    });

    const req = captured[0]!;
    // 5-minute buffer widens the window on both ends.
    expect(req.body.fromdate).toBe("2026-06-12 09:10");
    expect(req.body.todate).toBe("2026-06-12 15:35");
  });

  it("honours an explicit session start/end override", async () => {
    const captured: Captured[] = [];
    const rest = restWithResponse(candleSuccess, captured);

    await fetchDayCandles({
      rest,
      resolver,
      symbol: "RELIANCE",
      date: "2026-06-12",
      interval: "ONE_MINUTE",
      sessionStart: "09:30",
      sessionEnd: "15:00",
      bufferMinutes: 0,
    });

    const req = captured[0]!;
    expect(req.body.fromdate).toBe("2026-06-12 09:30");
    expect(req.body.todate).toBe("2026-06-12 15:00");
  });

  it("defaults the interval to ONE_MINUTE", async () => {
    const captured: Captured[] = [];
    const rest = restWithResponse(candleSuccess, captured);

    await fetchDayCandles({ rest, resolver, symbol: "RELIANCE", date: "2026-06-12" });
    expect(captured[0]!.body.interval).toBe("ONE_MINUTE");
  });

  it("propagates a resolver failure for an unknown symbol", async () => {
    const captured: Captured[] = [];
    const rest = restWithResponse(candleSuccess, captured);
    let thrown: unknown;
    try {
      await fetchDayCandles({ rest, resolver, symbol: "NOPE", date: "2026-06-12" });
    } catch (e) {
      thrown = e;
    }
    expect(thrown).toBeInstanceOf(Error);
    // No candle request should have been made.
    expect(captured.length).toBe(0);
  });
});
