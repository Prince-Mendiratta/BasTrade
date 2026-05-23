// Task 1.6 — WebSocket LTP feed integration tests (the project's biggest Bun risk).
//
// HERMETIC: stands up a local mock WebSocket server (the `ws` package) in-process that
//   - accepts the header-auth handshake,
//   - receives the subscribe frame,
//   - emits a BINARY LTP frame (paise),
// and asserts the feed exposes the correct rupee LTP via getLtp. A second test drops the
// server and asserts the client reconnects AND re-subscribes. This proves the
// ws-under-Bun + binary-parse + header-auth path works end-to-end.
//
// NO real credentials / network — the URL points at the local mock.

import { describe, it, expect, beforeEach, afterEach } from "bun:test";
import { WebSocketServer, type WebSocket as WsSocket } from "ws";
import { LtpFeed } from "../../src/broker/feed.ts";

/** Build a 47-byte SmartAPI LTP frame (little-endian) for token + paise price. */
function ltpFrame(token: string, ltpPaise: number): Buffer {
  const buf = Buffer.alloc(47);
  buf.writeInt8(1, 0); // subscription_mode = LTP
  buf.writeInt8(1, 1); // exchange_type = nse_cm
  buf.write(token, 2, "ascii");
  buf.writeBigInt64LE(1n, 27);
  buf.writeBigInt64LE(BigInt(Date.now()), 35);
  buf.writeInt32LE(ltpPaise, 43);
  return buf;
}

/** A mock SmartAPI WebSocket server. Captures handshake headers + subscribe frames. */
interface MockServer {
  wss: WebSocketServer;
  url: string;
  headers: Record<string, string | string[] | undefined>;
  subscribeFrames: unknown[];
  sockets: WsSocket[];
  /** Push a binary LTP frame to all connected clients. */
  emitLtp(token: string, ltpPaise: number): void;
  /** Forcibly drop all client connections (to test reconnect). */
  dropAll(): void;
  close(): Promise<void>;
}

async function startMockServer(onConnect?: (s: WsSocket) => void): Promise<MockServer> {
  const wss = new WebSocketServer({ port: 0 });
  await new Promise<void>((r) => wss.on("listening", () => r()));
  const addr = wss.address();
  const port = typeof addr === "object" && addr ? addr.port : 0;

  const server: MockServer = {
    wss,
    url: `ws://127.0.0.1:${port}`,
    headers: {},
    subscribeFrames: [],
    sockets: [],
    emitLtp(token, ltpPaise) {
      const frame = ltpFrame(token, ltpPaise);
      for (const s of server.sockets) {
        if (s.readyState === s.OPEN) s.send(frame);
      }
    },
    dropAll() {
      for (const s of server.sockets) s.terminate();
      server.sockets = [];
    },
    close() {
      // Terminate any lingering client sockets first so the server can shut down.
      for (const s of server.sockets) {
        try {
          s.terminate();
        } catch {
          /* already gone */
        }
      }
      server.sockets = [];
      // Under Bun, ws's WebSocketServer.close() callback can stall once a connection has
      // existed; resolve on the callback OR a short timeout so cleanup never hangs the
      // suite (the port is ephemeral, so a not-fully-released listener is harmless).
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

  wss.on("connection", (socket, req) => {
    server.headers = req.headers;
    server.sockets.push(socket);
    socket.on("message", (data) => {
      const text = data.toString();
      if (text === "ping") return;
      try {
        server.subscribeFrames.push(JSON.parse(text));
      } catch {
        /* ignore non-JSON */
      }
    });
    onConnect?.(socket);
  });

  return server;
}

/** Spin until `predicate()` is true or the timeout elapses. */
async function waitFor(predicate: () => boolean, timeoutMs = 2000): Promise<void> {
  const start = Date.now();
  while (!predicate()) {
    if (Date.now() - start > timeoutMs) throw new Error("waitFor: timed out");
    await new Promise((r) => setTimeout(r, 10));
  }
}

const SUBS = [{ symbol: "RELIANCE", token: "2885" }];

describe("LtpFeed (ws under Bun + binary parse)", () => {
  let server: MockServer;
  let feed: LtpFeed | undefined;

  beforeEach(async () => {
    server = await startMockServer();
  });

  afterEach(async () => {
    feed?.close();
    feed = undefined;
    await server.close();
  });

  it("connects with header auth, subscribes, and exposes the rupee LTP", async () => {
    feed = new LtpFeed({
      url: server.url,
      jwtToken: "jwt-raw",
      apiKey: "api-key",
      clientCode: "C123",
      feedToken: "feed-tok",
      subscriptions: SUBS,
    });
    await feed.connect();

    // Header auth (research §6): raw jwt (no Bearer), x-api-key, x-client-code, x-feed-token.
    expect(server.headers["authorization"]).toBe("jwt-raw");
    expect(server.headers["x-api-key"]).toBe("api-key");
    expect(server.headers["x-client-code"]).toBe("C123");
    expect(server.headers["x-feed-token"]).toBe("feed-tok");

    // Subscribe frame shape.
    await waitFor(() => server.subscribeFrames.length >= 1);
    const sub = server.subscribeFrames[0] as {
      action: number;
      params: { mode: number; tokenList: { exchangeType: number; tokens: string[] }[] };
      correlationID?: string;
    };
    expect(sub.action).toBe(1);
    expect(sub.params.mode).toBe(1);
    expect(sub.params.tokenList[0]!.exchangeType).toBe(1);
    expect(sub.params.tokenList[0]!.tokens).toEqual(["2885"]);

    // A 49505-paise tick → ₹495.05.
    server.emitLtp("2885", 49505);
    await waitFor(() => {
      try {
        return feed!.getLtp("RELIANCE") === 495.05;
      } catch {
        return false;
      }
    });
    expect(feed.getLtp("RELIANCE")).toBe(495.05);
  });

  it("getLtp throws for an unknown symbol", async () => {
    feed = new LtpFeed({
      url: server.url,
      jwtToken: "j",
      apiKey: "a",
      clientCode: "c",
      feedToken: "f",
      subscriptions: SUBS,
    });
    await feed.connect();
    expect(() => feed!.getLtp("UNKNOWN")).toThrow();
  });

  it("treats a stale tick (older than the freshness window) as unknown → throws", async () => {
    feed = new LtpFeed({
      url: server.url,
      jwtToken: "j",
      apiKey: "a",
      clientCode: "c",
      feedToken: "f",
      subscriptions: SUBS,
      maxStalenessMs: 50, // tiny window for the test
    });
    await feed.connect();
    server.emitLtp("2885", 49505);
    await waitFor(() => {
      try {
        feed!.getLtp("RELIANCE");
        return true;
      } catch {
        return false;
      }
    });
    // Let the tick go stale.
    await new Promise((r) => setTimeout(r, 80));
    expect(() => feed!.getLtp("RELIANCE")).toThrow();
  });

  it("reconnects and re-subscribes after the server drops the connection", async () => {
    feed = new LtpFeed({
      url: server.url,
      jwtToken: "j",
      apiKey: "a",
      clientCode: "c",
      feedToken: "f",
      subscriptions: SUBS,
      reconnectDelayMs: 20,
    });
    await feed.connect();
    await waitFor(() => server.subscribeFrames.length >= 1);

    const subsBeforeDrop = server.subscribeFrames.length;
    server.dropAll();

    // After reconnect, a NEW subscribe frame must arrive (re-subscription).
    await waitFor(() => server.subscribeFrames.length > subsBeforeDrop, 3000);

    // And ticks flow again on the new connection.
    server.emitLtp("2885", 60000);
    await waitFor(() => {
      try {
        return feed!.getLtp("RELIANCE") === 600;
      } catch {
        return false;
      }
    }, 3000);
    expect(feed.getLtp("RELIANCE")).toBe(600);
  });
});
