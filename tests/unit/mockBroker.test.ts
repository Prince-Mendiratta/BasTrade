// Task 0.3 — MockBroker unit tests
// Written BEFORE implementation (TDD: red → green).

import { describe, it, expect, beforeEach } from "bun:test";
import { MockBroker } from "../../src/broker/mock.ts";

describe("MockBroker", () => {
  let broker: MockBroker;

  beforeEach(() => {
    broker = new MockBroker();
  });

  // ── placeMarketBuy ─────────────────────────────────────────────────────────

  it("placeMarketBuy returns a non-empty order id", async () => {
    const id = await broker.placeMarketBuy("RELIANCE", 10, "MIS");
    expect(typeof id).toBe("string");
    expect(id.length).toBeGreaterThan(0);
  });

  it("placeMarketBuy returns unique ids across calls", async () => {
    const id1 = await broker.placeMarketBuy("RELIANCE", 10, "MIS");
    const id2 = await broker.placeMarketBuy("INFY", 5, "CNC");
    expect(id1).not.toBe(id2);
  });

  it("placeMarketBuy records the call so tests can inspect it", async () => {
    await broker.placeMarketBuy("RELIANCE", 10, "MIS");
    const orders = broker.getOrders();
    expect(orders.length).toBe(1);
    const order = orders[0]!;
    expect(order.symbol).toBe("RELIANCE");
    expect(order.qty).toBe(10);
    expect(order.product).toBe("MIS");
    expect(order.type).toBe("MARKET_BUY");
    expect(order.status).toBe("OPEN");
  });

  // ── placeMarketSell (flatten / square-off) ──────────────────────────────────

  it("placeMarketSell records a FILLED MARKET_SELL for the qty", async () => {
    const id = await broker.placeMarketSell("RELIANCE", 10, "MIS");
    expect(typeof id).toBe("string");
    const order = broker.getOrders().find((o) => o.id === id)!;
    expect(order.type).toBe("MARKET_SELL");
    expect(order.qty).toBe(10);
    // A flatten sell is a realised exit, not a working order → does not appear as a position.
    expect(await broker.listOpenPositions()).toEqual([]);
  });

  it("failNextMarketSell makes the next placeMarketSell reject (one-shot)", async () => {
    broker.failNextMarketSell();
    await expect(broker.placeMarketSell("RELIANCE", 10, "MIS")).rejects.toThrow();
    // One-shot: the following call succeeds.
    await expect(broker.placeMarketSell("RELIANCE", 10, "MIS")).resolves.toBeDefined();
  });

  it("failNextStopLoss / failNextTarget make the next protective placement reject (one-shot)", async () => {
    broker.failNextStopLoss();
    await expect(broker.placeStopLoss("RELIANCE", 10, 2475, "MIS")).rejects.toThrow();
    await expect(broker.placeStopLoss("RELIANCE", 10, 2475, "MIS")).resolves.toBeDefined();

    broker.failNextTarget();
    await expect(broker.placeTarget("RELIANCE", 10, 2550, "MIS")).rejects.toThrow();
    await expect(broker.placeTarget("RELIANCE", 10, 2550, "MIS")).resolves.toBeDefined();
  });

  // ── placeStopLoss ──────────────────────────────────────────────────────────

  it("placeStopLoss records correct fields and echoes the price (no tick in the mock)", async () => {
    const { orderId, price } = await broker.placeStopLoss("RELIANCE", 10, 2400, "MIS");
    expect(typeof orderId).toBe("string");
    expect(price).toBe(2400);
    const orders = broker.getOrders();
    const order = orders.find((o) => o.id === orderId);
    expect(order).toBeDefined();
    expect(order!.type).toBe("STOP_LOSS");
    expect(order!.triggerPrice).toBe(2400);
  });

  // ── placeTarget ────────────────────────────────────────────────────────────

  it("placeTarget records correct fields and echoes the price", async () => {
    const { orderId, price } = await broker.placeTarget("RELIANCE", 10, 2500, "MIS");
    expect(typeof orderId).toBe("string");
    expect(price).toBe(2500);
    const orders = broker.getOrders();
    const order = orders.find((o) => o.id === orderId);
    expect(order).toBeDefined();
    expect(order!.type).toBe("TARGET");
    expect(order!.limitPrice).toBe(2500);
  });

  // ── cancelOrder ───────────────────────────────────────────────────────────

  it("cancelOrder marks the order CANCELLED", async () => {
    const id = await broker.placeMarketBuy("RELIANCE", 10, "MIS");
    await broker.cancelOrder(id);
    const orders = broker.getOrders();
    const order = orders.find((o) => o.id === id);
    expect(order!.status).toBe("CANCELLED");
  });

  it("cancelOrder on unknown id throws", async () => {
    await expect(broker.cancelOrder("nonexistent")).rejects.toThrow();
  });

  // ── getLtp ────────────────────────────────────────────────────────────────

  it("getLtp returns the price set by setLtp", () => {
    broker.setLtp("RELIANCE", 2450.5);
    expect(broker.getLtp("RELIANCE")).toBe(2450.5);
  });

  it("getLtp returns updated price after second setLtp call", () => {
    broker.setLtp("RELIANCE", 2450.5);
    broker.setLtp("RELIANCE", 2460.0);
    expect(broker.getLtp("RELIANCE")).toBe(2460.0);
  });

  it("getLtp throws for an unknown symbol (never set)", () => {
    expect(() => broker.getLtp("UNKNOWN")).toThrow();
  });

  // ── listOpenPositions ─────────────────────────────────────────────────────

  it("listOpenPositions returns empty list by default", async () => {
    const positions = await broker.listOpenPositions();
    expect(positions).toEqual([]);
  });

  it("listOpenPositions reflects positions after a market buy", async () => {
    await broker.placeMarketBuy("RELIANCE", 10, "MIS");
    const positions = await broker.listOpenPositions();
    expect(positions.length).toBe(1);
    const position = positions[0]!;
    expect(position.symbol).toBe("RELIANCE");
    expect(position.qty).toBe(10);
    expect(position.product).toBe("MIS");
  });

  it("listOpenPositions is empty after cancelling the only open MARKET_BUY", async () => {
    const id = await broker.placeMarketBuy("RELIANCE", 10, "MIS");
    await broker.cancelOrder(id);
    const positions = await broker.listOpenPositions();
    expect(positions).toEqual([]);
  });

  // ── markFilled (test hook) ────────────────────────────────────────────────

  it("markFilled transitions order to FILLED with a fill price", async () => {
    const id = await broker.placeMarketBuy("RELIANCE", 10, "MIS");
    broker.markFilled(id, 2445.0);
    const orders = broker.getOrders();
    const order = orders.find((o) => o.id === id);
    expect(order!.status).toBe("FILLED");
    expect(order!.fillPrice).toBe(2445.0);
  });

  it("markFilled on unknown id throws", () => {
    expect(() => broker.markFilled("nonexistent", 100)).toThrow();
  });

  // ── isolation: fresh broker per test ─────────────────────────────────────

  it("orders list starts empty for each new MockBroker", () => {
    expect(broker.getOrders().length).toBe(0);
  });
});
