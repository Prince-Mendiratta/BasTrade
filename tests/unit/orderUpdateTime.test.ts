// v2 Batch A — exchange timestamp on order updates.
//
// SmartAPI order payloads carry exchange times as IST wall-clock strings
// ("25-Feb-2021 13:00:57", field `exchorderupdatetime` / `exchtime`). mapOrderUpdate must
// surface them as epoch ms (`exchangeTimeMs`) when present, and leave the update untouched
// (no field) when absent or unparseable — existing consumers are unaffected.

import { describe, it, expect } from "bun:test";
import { mapOrderUpdate, parseExchangeTime } from "../../src/broker/orderUpdates.ts";

describe("parseExchangeTime", () => {
  it("parses SmartAPI 'DD-Mon-YYYY HH:mm:ss' as IST", () => {
    // 13:00:57 IST == 07:30:57 UTC
    expect(parseExchangeTime("25-Feb-2021 13:00:57")).toBe(Date.UTC(2021, 1, 25, 7, 30, 57));
  });
  it("accepts ISO strings and epoch-ms numbers", () => {
    expect(parseExchangeTime("2026-05-23T04:30:00Z")).toBe(Date.UTC(2026, 4, 23, 4, 30, 0));
    expect(parseExchangeTime(1_700_000_000_000)).toBe(1_700_000_000_000);
    expect(parseExchangeTime("1700000000000")).toBe(1_700_000_000_000);
  });
  it("returns undefined for blanks / junk", () => {
    expect(parseExchangeTime("")).toBeUndefined();
    expect(parseExchangeTime("not a time")).toBeUndefined();
    expect(parseExchangeTime(undefined)).toBeUndefined();
    expect(parseExchangeTime("31-Foo-2021 10:00:00")).toBeUndefined();
  });
});

describe("mapOrderUpdate — exchange time", () => {
  it("adds exchangeTimeMs from exchorderupdatetime (preferred) or exchtime", () => {
    const u = mapOrderUpdate({
      orderid: "1",
      orderstatus: "complete",
      averageprice: "100",
      exchorderupdatetime: "25-Feb-2021 13:00:57",
      exchtime: "25-Feb-2021 13:00:50",
    });
    expect(u).toEqual({
      orderId: "1",
      status: "FILLED",
      avgPrice: 100,
      exchangeTimeMs: Date.UTC(2021, 1, 25, 7, 30, 57),
    });
    const v = mapOrderUpdate({ orderid: "2", orderstatus: "rejected", exchtime: "25-Feb-2021 13:00:50" });
    expect(v).toEqual({ orderId: "2", status: "REJECTED", exchangeTimeMs: Date.UTC(2021, 1, 25, 7, 30, 50) });
  });
  it("omits the field when there is no usable exchange time", () => {
    expect(mapOrderUpdate({ orderid: "3", orderstatus: "cancelled", exchtime: "" })).toEqual({
      orderId: "3",
      status: "CANCELLED",
    });
  });
});
