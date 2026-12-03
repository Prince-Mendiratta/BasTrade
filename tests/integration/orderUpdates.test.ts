// Task G.2 — WSOrderUpdates push feed for the order-update seam.
//
// HERMETIC: an in-process mock WebSocket server stands in for SmartAPI's
//   wss://tns.angelone.in/smart-order-update endpoint. The test:
//   • starts the WSOrderUpdates client pointed at the mock,
//   • asserts the handshake carries the required SmartAPI header-auth (research §3),
//   • pushes JSON text messages (FILLED / CANCELLED / REJECTED) and asserts the
//     downstream broker.emitOrderUpdate path runs (so the existing OrderManager
//     handleOrderUpdate path picks them up unchanged),
//   • asserts the one-way state guard rejects duplicate FILLED for the same orderId,
//   • drops the socket and asserts the client reconnects + a subsequent message
//     still drives emitOrderUpdate.
//
// No real network. No real credentials.

import { describe, it, expect, beforeEach, afterEach } from "bun:test";
import { WebSocketServer, type WebSocket as WsSocket } from "ws";
import type { IncomingMessage } from "http";
import { WSOrderUpdates, mapOrderUpdate } from "../../src/broker/orderUpdates.ts";
import type { OrderUpdate } from "../../src/broker/types.ts";
import { openDb } from "../../src/store/db.ts";
import { MockBroker } from "../../src/broker/mock.ts";
import { OrderManager } from "../../src/execution/orderManager.ts";
import type { OrderIntent } from "../../src/engine/types.ts";

interface MockServer {
  wss: WebSocketServer;
  url: string;
  sockets: WsSocket[];
  /** Per-connection captured handshake headers. */
  headers: Record<string, string | string[] | undefined>;
  /** Push a raw JSON text frame to all connected clients. */
  pushJson(payload: unknown): void;
  /** Drop every active client socket. */
  dropAll(): void;
  close(): Promise<void>;
}

async function startMockServer(): Promise<MockServer> {
  const wss = new WebSocketServer({ port: 0 });
  await new Promise<void>((r) => wss.on("listening", () => r()));
  const addr = wss.address();
  const port = typeof addr === "object" && addr ? addr.port : 0;

  const server: MockServer = {
    wss,
    url: `ws://127.0.0.1:${port}`,
    sockets: [],
    headers: {},
    pushJson(payload) {
      const text = JSON.stringify(payload);
      for (const s of server.sockets) if (s.readyState === s.OPEN) s.send(text);
    },
    dropAll() {
      for (const s of server.sockets) {
        try {
          s.terminate();
        } catch {
          /* already gone */
        }
      }
      server.sockets = [];
    },
    close() {
      for (const s of server.sockets) {
        try {
          s.terminate();
        } catch {
          /* already gone */
        }
      }
      server.sockets = [];
      return new Promise<void>((resolve) => {
        let done = false;
        const finish = () => {
          if (done) return;
          done = true;
          resolve();
        };
        wss.close(finish);
        setTimeout(finish, 200);
      });
    },
  };

  wss.on("connection", (socket: WsSocket, req: IncomingMessage) => {
    server.headers = req.headers;
    server.sockets.push(socket);
    socket.on("message", () => {
      // Client may send pings or no-ops — accept silently.
    });
  });

  return server;
}

async function waitFor(predicate: () => boolean, timeoutMs = 2000): Promise<void> {
  const start = Date.now();
  while (!predicate()) {
    if (Date.now() - start > timeoutMs) throw new Error("waitFor: timed out");
    await new Promise((r) => setTimeout(r, 10));
  }
}

/** A fake broker exposing only emitOrderUpdate — the single seam WSOrderUpdates drives. */
function makeFakeBroker() {
  const emitted: OrderUpdate[] = [];
  return {
    broker: {
      emitOrderUpdate(u: OrderUpdate) {
        emitted.push(u);
      },
    },
    emitted,
  };
}

describe("WSOrderUpdates handshake + message mapping (G.2)", () => {
  let server: MockServer;
  let client: WSOrderUpdates | undefined;

  beforeEach(async () => {
    server = await startMockServer();
  });

  afterEach(async () => {
    client?.stop();
    client = undefined;
    await server.close();
  });

  it("sends header-auth on connect (Authorization Bearer + x-* headers)", async () => {
    const f = makeFakeBroker();
    client = new WSOrderUpdates({
      url: server.url,
      broker: f.broker,
      jwtToken: "jwt-abc",
      apiKey: "api-key",
      clientCode: "C123",
      feedToken: "feed-tok",
      reconnectDelayMs: 20,
      maxReconnectDelayMs: 80,
      staleTimeoutMs: 60_000,
    });
    await client.start();

    expect(server.headers["authorization"]).toBe("Bearer jwt-abc");
    expect(server.headers["x-api-key"]).toBe("api-key");
    expect(server.headers["x-client-code"]).toBe("C123");
    expect(server.headers["x-feed-token"]).toBe("feed-tok");
  });

  it("maps a FILLED JSON message to OrderUpdate FILLED with avgPrice", async () => {
    const f = makeFakeBroker();
    client = new WSOrderUpdates({
      url: server.url,
      broker: f.broker,
      jwtToken: "j",
      apiKey: "a",
      clientCode: "c",
      feedToken: "f",
      reconnectDelayMs: 20,
      maxReconnectDelayMs: 80,
      staleTimeoutMs: 60_000,
    });
    await client.start();

    server.pushJson({
      orderid: "o-1",
      status: "complete",
      averageprice: "2500.5",
      filledshares: "10",
    });
    await waitFor(() => f.emitted.length >= 1);
    // v2 Batch A: the client stamps socket-receipt time (epoch µs) on every emitted update.
    // R1b: the cumulative filled quantity (filledshares) is carried too.
    expect(f.emitted[0]).toEqual({ orderId: "o-1", status: "FILLED", avgPrice: 2500.5, filledQty: 10, receivedAtUs: expect.any(Number) });
  });

  it("maps CANCELLED and REJECTED statuses (no avgPrice)", async () => {
    const f = makeFakeBroker();
    client = new WSOrderUpdates({
      url: server.url,
      broker: f.broker,
      jwtToken: "j",
      apiKey: "a",
      clientCode: "c",
      feedToken: "f",
      reconnectDelayMs: 20,
      maxReconnectDelayMs: 80,
      staleTimeoutMs: 60_000,
    });
    await client.start();

    server.pushJson({ orderid: "c-1", status: "cancelled" });
    server.pushJson({ orderid: "r-1", status: "rejected" });
    await waitFor(() => f.emitted.length >= 2);
    const byId = new Map(f.emitted.map((u) => [u.orderId, u]));
    expect(byId.get("c-1")).toEqual({ orderId: "c-1", status: "CANCELLED", receivedAtUs: expect.any(Number) });
    expect(byId.get("r-1")).toEqual({ orderId: "r-1", status: "REJECTED", receivedAtUs: expect.any(Number) });
  });

  it("one-way guard: a duplicate FILLED for the same orderId is not re-emitted", async () => {
    const f = makeFakeBroker();
    client = new WSOrderUpdates({
      url: server.url,
      broker: f.broker,
      jwtToken: "j",
      apiKey: "a",
      clientCode: "c",
      feedToken: "f",
      reconnectDelayMs: 20,
      maxReconnectDelayMs: 80,
      staleTimeoutMs: 60_000,
    });
    await client.start();

    server.pushJson({ orderid: "o-7", status: "complete", averageprice: "100" });
    await waitFor(() => f.emitted.length >= 1);
    // Same terminal-state message again → should be ignored.
    server.pushJson({ orderid: "o-7", status: "complete", averageprice: "100" });
    // And a stale revert back to open → also ignored.
    server.pushJson({ orderid: "o-7", status: "open" });
    await new Promise((r) => setTimeout(r, 50));
    expect(f.emitted.length).toBe(1);
  });

  it("reconnects after a server drop and continues to drive emitOrderUpdate", async () => {
    const f = makeFakeBroker();
    client = new WSOrderUpdates({
      url: server.url,
      broker: f.broker,
      jwtToken: "j",
      apiKey: "a",
      clientCode: "c",
      feedToken: "f",
      reconnectDelayMs: 20,
      maxReconnectDelayMs: 80,
      staleTimeoutMs: 60_000,
    });
    await client.start();

    // First message lands.
    server.pushJson({ orderid: "first", status: "complete", averageprice: "10" });
    await waitFor(() => f.emitted.length >= 1);

    // Drop everything and wait for the client to reconnect.
    const socketsBefore = server.sockets.length;
    server.dropAll();
    await waitFor(() => server.sockets.length > 0 && server.sockets.length >= socketsBefore, 3000);

    // Send another message after reconnect.
    server.pushJson({ orderid: "after-reconnect", status: "complete", averageprice: "20" });
    await waitFor(() => f.emitted.some((u) => u.orderId === "after-reconnect"), 3000);
    const after = f.emitted.find((u) => u.orderId === "after-reconnect");
    expect(after).toEqual({ orderId: "after-reconnect", status: "FILLED", avgPrice: 20, receivedAtUs: expect.any(Number) });
  });
});

describe("WSOrderUpdates end-to-end with OrderManager (G.2)", () => {
  let server: MockServer;
  let client: WSOrderUpdates | undefined;

  beforeEach(async () => {
    server = await startMockServer();
  });

  afterEach(async () => {
    client?.stop();
    client = undefined;
    await server.close();
  });

  it("a FILLED message promotes a seeded pending position to open", async () => {
    const db = openDb(":memory:");
    db.query(
      `INSERT INTO settings (id, kill_switch, max_open_positions, max_daily_loss, total_capital, trading_start, trading_end, webhook_secret)
       VALUES (1, 1, 5, 0, 1000000, '09:15', '15:15', 'shared-secret')`,
    ).run();
    const broker = new MockBroker();
    const mgr = new OrderManager(broker, db, () => new Date("2026-05-23T04:30:00.000Z"));
    broker.onOrderUpdate((u) => mgr.handleOrderUpdate(u));

    const intent: OrderIntent = {
      symbol: "RELIANCE",
      side: "BUY",
      qty: 10,
      product: "MIS",
      slPct: 1,
      targetPct: 2,
    };
    // Seed a `pending` position via placeEntry — the broker mints the entry order id.
    broker.setLtp("RELIANCE", 2500); // equity order-type swap: set BEFORE the (now LIMIT) entry, which reads it
    const { entryOrderId } = await mgr.placeEntry(intent);

    client = new WSOrderUpdates({
      url: server.url,
      broker,
      jwtToken: "j",
      apiKey: "a",
      clientCode: "c",
      feedToken: "f",
      reconnectDelayMs: 20,
      maxReconnectDelayMs: 80,
      staleTimeoutMs: 60_000,
    });
    await client.start();

    // Push a FILLED message for the seeded pending entry order.
    server.pushJson({
      orderid: entryOrderId,
      status: "complete",
      averageprice: "2500",
    });

    // Wait for the pending → open promotion to land in the DB.
    await waitFor(() => {
      const row = db
        .query<{ status: string; entry_price: number | null }, [string]>(
          "SELECT status, entry_price FROM positions WHERE entry_order_id = ?",
        )
        .get(entryOrderId);
      return row?.status === "open";
    }, 3000);

    const promoted = db
      .query<{ status: string; entry_price: number | null }, [string]>(
        "SELECT status, entry_price FROM positions WHERE entry_order_id = ?",
      )
      .get(entryOrderId);
    expect(promoted!.status).toBe("open");
    expect(promoted!.entry_price).toBe(2500);

    // After the promotion, protective SL + LIMIT target orders exist on the mock broker.
    const orders = broker.getOrders();
    expect(orders.some((o) => o.type === "STOP_LOSS")).toBe(true);
    expect(orders.some((o) => o.type === "TARGET")).toBe(true);

    db.close();
  });

  it("CANCELLED message drives the existing cancel path (no crash) and REJECTED is safe", async () => {
    const db = openDb(":memory:");
    db.query(
      `INSERT INTO settings (id, kill_switch, max_open_positions, max_daily_loss, total_capital, trading_start, trading_end, webhook_secret)
       VALUES (1, 1, 5, 0, 1000000, '09:15', '15:15', 'shared-secret')`,
    ).run();
    const broker = new MockBroker();
    const mgr = new OrderManager(broker, db, () => new Date("2026-05-23T04:30:00.000Z"));
    broker.onOrderUpdate((u) => mgr.handleOrderUpdate(u));

    client = new WSOrderUpdates({
      url: server.url,
      broker,
      jwtToken: "j",
      apiKey: "a",
      clientCode: "c",
      feedToken: "f",
      reconnectDelayMs: 20,
      maxReconnectDelayMs: 80,
      staleTimeoutMs: 60_000,
    });
    await client.start();

    // No seeded position → CANCELLED for an unknown order id is a safe no-op (OCO idempotent).
    server.pushJson({ orderid: "unknown-1", status: "cancelled" });
    // REJECTED likewise.
    server.pushJson({ orderid: "unknown-2", status: "rejected" });

    // Give the loop time to consume.
    await new Promise((r) => setTimeout(r, 50));
    // No position rows should exist.
    const rows = db
      .query<{ n: number }, []>("SELECT COUNT(*) AS n FROM positions")
      .get();
    expect(rows!.n).toBe(0);

    db.close();
  });
});

describe("mapOrderUpdate (pure)", () => {
  it("returns null for non-terminal status or missing orderid", () => {
    expect(mapOrderUpdate({ orderid: "x", status: "open" })).toBeNull();
    expect(mapOrderUpdate({ orderid: "x", status: "trigger pending" })).toBeNull();
    expect(mapOrderUpdate({ status: "complete" })).toBeNull();
    expect(mapOrderUpdate({})).toBeNull();
  });

  it("uses averageprice number when present and finite-positive", () => {
    expect(mapOrderUpdate({ orderid: "o", status: "complete", averageprice: 12.5 })).toEqual({
      orderId: "o",
      status: "FILLED",
      avgPrice: 12.5,
    });
  });

  it("drops avgPrice when not parseable / non-positive", () => {
    expect(mapOrderUpdate({ orderid: "o", status: "complete", averageprice: 0 })).toEqual({
      orderId: "o",
      status: "FILLED",
    });
    expect(mapOrderUpdate({ orderid: "o", status: "complete", averageprice: "" })).toEqual({
      orderId: "o",
      status: "FILLED",
    });
  });

  it("matches alternative field names (orderId / orderStatus / avgPrice)", () => {
    // Defensive: if SmartAPI returns camelCase, we still map it.
    expect(mapOrderUpdate({ orderId: "x", orderStatus: "complete", avgPrice: 5 })).toEqual({
      orderId: "x",
      status: "FILLED",
      avgPrice: 5,
    });
  });
});
