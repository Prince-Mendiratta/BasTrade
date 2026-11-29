// Wave 2 R1b — mapOrderUpdate accepts BOTH Angel order-update shapes, and partial fills
// (written BEFORE implementation).
//
//   • nested: the documented smart-order-update shape — top-level user-id / status-code /
//     order-status (AB00–AB11) / error-message, the order under `orderData` (the T0b canary's
//     mock follows it; its dry run reported "understood 0 of 4" against the v1 mapper).
//   • flat: the v1 shape (order fields at the top level).
//   • A partial fill (still open, filledshares > 0) is forwarded as OPEN + filledQty; a cancel
//     after a partial fill keeps filledQty + avgPrice, so the filled part can be protected.
//   • The WS client marks an update handled only AFTER the handler succeeded, and de-duplicates
//     by (orderId, status, filledQty) — successive partial fills are all delivered.

import { describe, it, expect } from "bun:test";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { WSOrderUpdates, mapOrderUpdate } from "../../src/broker/orderUpdates.ts";
import type { OrderUpdate } from "../../src/broker/types.ts";

const FIX = join(import.meta.dir, "..", "fixtures");
const golden = JSON.parse(readFileSync(join(FIX, "order-updates", "golden.json"), "utf8")) as {
  cases: { name: string; raw: unknown; expected: Record<string, unknown> | null }[];
};

describe("mapOrderUpdate — golden fixtures (nested and flat)", () => {
  for (const c of golden.cases) {
    it(c.name, () => {
      const got = mapOrderUpdate(c.raw);
      if (c.expected === null) expect(got).toBeNull();
      else expect(got).toEqual(c.expected as unknown as OrderUpdate);
    });
  }
});

describe("mapOrderUpdate — the T0b canary captures (nested shape)", () => {
  for (const file of ["dry-run-equity.json", "dry-run-nfo.json"]) {
    it(`${file}: understands every order-bearing message`, () => {
      const run = JSON.parse(readFileSync(join(FIX, "canary", file), "utf8")) as {
        orderUpdates: { message: { "order-status": string; orderData: Record<string, unknown> } }[];
      };
      const terminal = run.orderUpdates.filter((u) => ["cancelled", "complete", "rejected"].includes(String(u.message.orderData.orderstatus)));
      expect(terminal.length).toBeGreaterThan(0);
      for (const u of terminal) {
        const m = mapOrderUpdate(u.message);
        expect(m).not.toBeNull();
        expect(m!.orderId).toBe(String(u.message.orderData.orderid));
        expect(m!.ordertag).toBe(String(u.message.orderData.ordertag));
      }
      // Connection acks and still-working orders with nothing filled are not forwarded.
      for (const u of run.orderUpdates.filter((x) => !terminal.includes(x))) expect(mapOrderUpdate(u.message)).toBeNull();
    });
  }
});

function client(handler: (u: OrderUpdate) => void | Promise<void>): WSOrderUpdates {
  return new WSOrderUpdates({
    url: "ws://127.0.0.1:0/never-connected",
    broker: { emitOrderUpdate: handler },
    jwtToken: "j",
    apiKey: "a",
    clientCode: "c",
    feedToken: "f",
  });
}

const nested = (orderData: Record<string, unknown>, code = "AB05") =>
  JSON.stringify({ "user-id": "***", "status-code": "200", "order-status": code, "error-message": "", orderData });

describe("WSOrderUpdates — handled only after success; partials de-duplicated by fill", () => {
  it("a handler failure leaves the update unmarked, so a redelivery is processed", async () => {
    let calls = 0;
    const seen: OrderUpdate[] = [];
    const c = client((u) => {
      calls += 1;
      if (calls === 1) throw new Error("db busy");
      seen.push(u);
    });
    const msg = nested({ orderid: "X1", orderstatus: "complete", quantity: "10", filledshares: "10", averageprice: "100" });
    await c.ingest(msg);
    await c.ingest(msg);
    await c.ingest(msg); // after success, a duplicate is dropped
    expect(calls).toBe(2);
    expect(seen).toHaveLength(1);
  });

  it("successive partial fills are all delivered; an exact duplicate is not", async () => {
    const seen: OrderUpdate[] = [];
    const c = client((u) => void seen.push(u));
    await c.ingest(nested({ orderid: "P1", orderstatus: "open", quantity: "10", filledshares: "4", averageprice: "100" }, "AB01"));
    await c.ingest(nested({ orderid: "P1", orderstatus: "open", quantity: "10", filledshares: "4", averageprice: "100" }, "AB01"));
    await c.ingest(nested({ orderid: "P1", orderstatus: "open", quantity: "10", filledshares: "7", averageprice: "100.1" }, "AB01"));
    await c.ingest(nested({ orderid: "P1", orderstatus: "complete", quantity: "10", filledshares: "10", averageprice: "100.2" }));
    // A stale partial after the terminal fill is ignored.
    await c.ingest(nested({ orderid: "P1", orderstatus: "open", quantity: "10", filledshares: "7", averageprice: "100.1" }, "AB01"));
    expect(seen.map((u) => [u.status, u.filledQty])).toEqual([
      ["OPEN", 4],
      ["OPEN", 7],
      ["FILLED", 10],
    ]);
  });
});
