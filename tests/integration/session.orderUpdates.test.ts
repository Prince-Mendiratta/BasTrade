// G.1-followup — POST /api/session also brings the WSOrderUpdates push client up.
//
// Symmetry with the LTP feed auto-connect (tests/integration/session.feedConnect.test.ts):
// on a fresh-day workflow (server up → first /api/session) the order-update push client
// must come online too, without a restart. The reconciler loop is the safety net, but the
// push feed is the low-latency primary path; not auto-starting it would be a UX footgun.
//
// HERMETIC: stands up the full app via wireApp() against:
//   • an in-process Bun.serve mock SmartAPI HTTP server (loginByPassword),
//   • an in-process `ws` mock SmartAPI WebSocket server for the LTP feed (always accepts),
//   • an in-process `ws` mock SmartAPI WebSocket server for the order-update feed
//     (mode: accept | reject),
//   • an injected fixture InstrumentResolver.
// No real network. No real credentials.
//
// Asserts:
//   (1) success — route returns 200/ok=true, the order-update mock saw a connection with
//       the expected SmartAPI header-auth (Bearer <jwt> + x-* trio), and an audit row
//       reason "order_updates_connected" is written.
//   (2) failure (handshake refused) — route still returns 200/ok=true, an audit row
//       reason "order_updates_failed: <redacted>" exists, and neither the jwt nor the
//       feedToken value appears in the persisted audit string.

import { describe, it, expect, beforeAll, afterAll, afterEach } from "bun:test";
import { WebSocketServer, type WebSocket as WsSocket } from "ws";
import type { IncomingMessage } from "http";
import { wireApp } from "../../src/bootstrap.ts";
import { buildResolver, type ScripMasterRow } from "../../src/broker/instruments.ts";
import { symbolsRepo, settingsRepo } from "../../src/store/repositories.ts";

// ── Mock SmartAPI HTTP server (loginByPassword) ────────────────────────────────────

let httpServer: ReturnType<typeof Bun.serve>;
let restBaseUrl: string;

const LOGIN_SUCCESS = {
  status: true,
  message: "SUCCESS",
  errorcode: "",
  data: {
    jwtToken: "jwt-secret-very-long-token-XYZ",
    refreshToken: "refresh-xyz",
    feedToken: "feed-secret-also-very-long-ABC",
  },
};

beforeAll(() => {
  httpServer = Bun.serve({
    port: 0,
    async fetch(req) {
      const url = new URL(req.url);
      if (url.pathname.endsWith("/loginByPassword")) {
        return Response.json(LOGIN_SUCCESS);
      }
      return Response.json({ status: false, message: "unmocked", errorcode: "AB9999", data: null });
    },
  });
  restBaseUrl = `http://127.0.0.1:${httpServer.port}`;
});

afterAll(() => httpServer.stop(true));

// ── Mock WS servers (LTP feed + order-update feed) ─────────────────────────────────

interface MockWs {
  wss: WebSocketServer;
  url: string;
  sockets: WsSocket[];
  /** Per-connection captured handshake headers (latest connection wins). */
  headers: Record<string, string | string[] | undefined>;
  close(): Promise<void>;
}

async function startMockLtpWs(): Promise<MockWs> {
  const wss = new WebSocketServer({ port: 0 });
  await new Promise<void>((r) => wss.on("listening", () => r()));
  const addr = wss.address();
  const port = typeof addr === "object" && addr ? addr.port : 0;
  const server: MockWs = {
    wss,
    url: `ws://127.0.0.1:${port}`,
    sockets: [],
    headers: {},
    close: closeWss,
  };
  wss.on("connection", (socket: WsSocket, req: IncomingMessage) => {
    server.headers = req.headers;
    server.sockets.push(socket);
    socket.on("message", () => {
      /* swallow pings / subscribe frames */
    });
  });
  return server;
}

async function startMockOrderUpdatesWs(mode: "accept" | "reject"): Promise<MockWs> {
  const wss =
    mode === "reject"
      ? new WebSocketServer({
          port: 0,
          verifyClient: (_info, cb) => cb(false, 401, "Unauthorized"),
        })
      : new WebSocketServer({ port: 0 });
  await new Promise<void>((r) => wss.on("listening", () => r()));
  const addr = wss.address();
  const port = typeof addr === "object" && addr ? addr.port : 0;
  const server: MockWs = {
    wss,
    url: `ws://127.0.0.1:${port}`,
    sockets: [],
    headers: {},
    close: closeWss,
  };
  wss.on("connection", (socket: WsSocket, req: IncomingMessage) => {
    server.headers = req.headers;
    server.sockets.push(socket);
    socket.on("message", () => {
      /* swallow */
    });
  });
  return server;
}

function closeWss(this: MockWs): Promise<void> {
  for (const s of this.sockets) {
    try {
      s.terminate();
    } catch {
      /* already gone */
    }
  }
  this.sockets = [];
  const wss = this.wss;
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
}

async function waitFor(predicate: () => boolean, timeoutMs = 3000): Promise<void> {
  const start = Date.now();
  while (!predicate()) {
    if (Date.now() - start > timeoutMs) throw new Error("waitFor: timed out");
    await new Promise((r) => setTimeout(r, 10));
  }
}

// ── Fixtures ────────────────────────────────────────────────────────────────────────

const PASSWORD = "g1f-dash-pw";
const SESSION_SECRET = "g1f-dash-session-secret";

const SCRIP_MASTER: ScripMasterRow[] = [
  { token: "2885", symbol: "RELIANCE-EQ", name: "RELIANCE", exch_seg: "NSE", tick_size: "5.000000" },
];
const resolver = buildResolver(SCRIP_MASTER);

describe("POST /api/session auto-starts WSOrderUpdates (symmetry with G.1)", () => {
  let ltpWs: MockWs;
  let orderWs: MockWs;

  afterEach(async () => {
    await ltpWs.close();
    await orderWs.close();
  });

  it("on success: order-update mock receives header-auth handshake; audits order_updates_connected", async () => {
    ltpWs = await startMockLtpWs();
    orderWs = await startMockOrderUpdatesWs("accept");
    const wired = wireApp({
      dbPath: ":memory:",
      auth: { password: PASSWORD, sessionSecret: SESSION_SECRET },
      angel: {
        apiKey: "mock-api-key",
        clientCode: "C123",
        mpin: "1234",
        totpSecret: "JBSWY3DPEHPK3PXP",
        restBaseUrl,
        wsUrl: ltpWs.url,
      },
      resolver,
      orderUpdates: { url: orderWs.url, useOrderPoller: false },
    });

    symbolsRepo.upsert(wired.db, {
      symbol: "RELIANCE",
      enabled: true,
      product: "MIS",
      qty: 10,
      slPct: 1,
      targetPct: 2,
      bandLowerPct: 0,
      bandUpperPct: 50,
    });
    settingsRepo.update(wired.db, { webhookSecret: "shared-secret" });

    const fetch = wired.app.fetch;
    const loginRes = await fetch(
      new Request("http://localhost/api/login", {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ password: PASSWORD }),
      }),
    );
    const cookie = loginRes.headers.get("set-cookie")!.split(";")[0]!;

    const res = await fetch(
      new Request("http://localhost/api/session", { method: "POST", headers: { cookie } }),
    );
    expect(res.status).toBe(200);
    const json = (await res.json()) as { ok: boolean };
    expect(json.ok).toBe(true);

    // The order-update mock saw a connection with the SmartAPI header-auth set.
    await waitFor(() => orderWs.sockets.length >= 1, 3000);
    expect(orderWs.headers["authorization"]).toBe(`Bearer ${LOGIN_SUCCESS.data.jwtToken}`);
    expect(orderWs.headers["x-client-code"]).toBe("C123");
    expect(orderWs.headers["x-api-key"]).toBe("mock-api-key");
    expect(orderWs.headers["x-feed-token"]).toBe(LOGIN_SUCCESS.data.feedToken);

    // Audit row of type=decision with reason=order_updates_connected exists.
    const audited = wired.db
      .query<{ n: number }, []>(
        "SELECT COUNT(*) AS n FROM audit_log WHERE type='decision' AND reason='order_updates_connected'",
      )
      .get();
    expect(audited!.n).toBeGreaterThanOrEqual(1);

    wired.shutdownOrderUpdates();
    wired.db.close();
  });

  it("on handshake failure: route still returns 200; audits order_updates_failed with tokens redacted", async () => {
    ltpWs = await startMockLtpWs();
    orderWs = await startMockOrderUpdatesWs("reject");
    const wired = wireApp({
      dbPath: ":memory:",
      auth: { password: PASSWORD, sessionSecret: SESSION_SECRET },
      angel: {
        apiKey: "mock-api-key",
        clientCode: "C123",
        mpin: "1234",
        totpSecret: "JBSWY3DPEHPK3PXP",
        restBaseUrl,
        wsUrl: ltpWs.url,
      },
      resolver,
      orderUpdates: { url: orderWs.url, useOrderPoller: false },
    });

    symbolsRepo.upsert(wired.db, {
      symbol: "RELIANCE",
      enabled: true,
      product: "MIS",
      qty: 10,
      slPct: 1,
      targetPct: 2,
      bandLowerPct: 0,
      bandUpperPct: 50,
    });
    settingsRepo.update(wired.db, { webhookSecret: "shared-secret" });

    const fetch = wired.app.fetch;
    const loginRes = await fetch(
      new Request("http://localhost/api/login", {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ password: PASSWORD }),
      }),
    );
    const cookie = loginRes.headers.get("set-cookie")!.split(";")[0]!;

    const res = await fetch(
      new Request("http://localhost/api/session", { method: "POST", headers: { cookie } }),
    );
    expect(res.status).toBe(200);
    const json = (await res.json()) as { ok: boolean };
    expect(json.ok).toBe(true);

    // Wait for the audit row to appear.
    await waitFor(
      () => {
        const r = wired.db
          .query<{ n: number }, []>(
            "SELECT COUNT(*) AS n FROM audit_log WHERE reason LIKE 'order_updates_failed%'",
          )
          .get();
        return (r?.n ?? 0) >= 1;
      },
      3000,
    );

    const rows = wired.db
      .query<{ payload: string | null; reason: string | null }, []>(
        "SELECT payload, reason FROM audit_log WHERE reason LIKE 'order_updates_failed%'",
      )
      .all();
    expect(rows.length).toBeGreaterThanOrEqual(1);
    for (const row of rows) {
      const blob = `${row.reason ?? ""} ${row.payload ?? ""}`;
      expect(blob).not.toContain(LOGIN_SUCCESS.data.jwtToken);
      expect(blob).not.toContain(LOGIN_SUCCESS.data.feedToken);
    }

    wired.shutdownOrderUpdates();
    wired.db.close();
  });

  it("when useOrderPoller=true: session route does NOT start the push client (poller fallback active)", async () => {
    ltpWs = await startMockLtpWs();
    orderWs = await startMockOrderUpdatesWs("accept");
    const wired = wireApp({
      dbPath: ":memory:",
      auth: { password: PASSWORD, sessionSecret: SESSION_SECRET },
      angel: {
        apiKey: "mock-api-key",
        clientCode: "C123",
        mpin: "1234",
        totpSecret: "JBSWY3DPEHPK3PXP",
        restBaseUrl,
        wsUrl: ltpWs.url,
      },
      resolver,
      // Poller fallback armed — symmetry with ANGEL_USE_ORDER_POLLER=1.
      orderUpdates: { url: orderWs.url, useOrderPoller: true },
    });

    symbolsRepo.upsert(wired.db, {
      symbol: "RELIANCE",
      enabled: true,
      product: "MIS",
      qty: 10,
      slPct: 1,
      targetPct: 2,
      bandLowerPct: 0,
      bandUpperPct: 50,
    });
    settingsRepo.update(wired.db, { webhookSecret: "shared-secret" });

    const fetch = wired.app.fetch;
    const loginRes = await fetch(
      new Request("http://localhost/api/login", {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ password: PASSWORD }),
      }),
    );
    const cookie = loginRes.headers.get("set-cookie")!.split(";")[0]!;

    const res = await fetch(
      new Request("http://localhost/api/session", { method: "POST", headers: { cookie } }),
    );
    expect(res.status).toBe(200);

    // Give a generous window — no order-update WS connection should ever land.
    await new Promise((r) => setTimeout(r, 150));
    expect(orderWs.sockets.length).toBe(0);
    const audited = wired.db
      .query<{ n: number }, []>(
        "SELECT COUNT(*) AS n FROM audit_log WHERE reason LIKE 'order_updates_%'",
      )
      .get();
    expect(audited!.n).toBe(0);

    wired.shutdownOrderUpdates();
    wired.db.close();
  });
});
