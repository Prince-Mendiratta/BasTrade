// Task G.1 — POST /api/session also brings the LTP feed up.
//
// HERMETIC: stands up the full app via wireApp() against:
//   • an in-process Bun.serve mock SmartAPI HTTP server (loginByPassword),
//   • an in-process `ws` mock SmartAPI WebSocket server (accepts header-auth handshake
//     and lets the test push a binary LTP tick),
//   • an injected fixture InstrumentResolver.
// No real network. No real credentials.
//
// Asserts:
//   (1) on success, the route returns 200 + ok=true, the mock WS receives the subscribe
//       with the enabled symbols' tokens, pushing a tick makes broker.getLtp(symbol)
//       return the rupee value, and an audit row with reason "ltp_feed_connected"
//       is written.
//   (2) on failure (WS rejects the handshake immediately), the route STILL returns 200
//       (best-effort + non-blocking), an audit row reason "ltp_feed_failed" exists,
//       and the error string in the audit does NOT include the jwt / feedToken.

import { describe, it, expect, beforeAll, afterAll, beforeEach, afterEach } from "bun:test";
import { WebSocketServer, type WebSocket as WsSocket } from "ws";
import { wireApp } from "../../src/bootstrap.ts";
import { buildResolver, type ScripMasterRow } from "../../src/broker/instruments.ts";
import { symbolsRepo, settingsRepo, auditRepo, angelSessionRepo } from "../../src/store/repositories.ts";

// ── Mock SmartAPI HTTP server (loginByPassword) ────────────────────────────────────

let httpServer: ReturnType<typeof Bun.serve>;
let restBaseUrl: string;

const LOGIN_SUCCESS = {
  status: true,
  message: "SUCCESS",
  errorcode: "",
  data: {
    jwtToken: "jwt-secret-abc-very-long-token-string",
    refreshToken: "refresh-xyz",
    feedToken: "feed-secret-123-also-long",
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

// ── Mock SmartAPI WS server (binary LTP frames) ────────────────────────────────────

interface MockWs {
  wss: WebSocketServer;
  url: string;
  sockets: WsSocket[];
  /** Captures the subscribe JSON frame each client sent. */
  subscribeFrames: unknown[];
  /** Push a binary LTP frame for `token` priced at `paise` to all connected clients. */
  pushLtp(token: string, paise: number): void;
  close(): Promise<void>;
}

function ltpFrame(token: string, ltpPaise: number): Buffer {
  const buf = Buffer.alloc(47);
  buf.writeInt8(1, 0);
  buf.writeInt8(1, 1);
  buf.write(token, 2, "ascii");
  buf.writeBigInt64LE(1n, 27);
  buf.writeBigInt64LE(BigInt(Date.now()), 35);
  buf.writeInt32LE(ltpPaise, 43);
  return buf;
}

async function startMockWs(mode: "accept" | "reject"): Promise<MockWs> {
  const wss =
    mode === "reject"
      ? new WebSocketServer({
          port: 0,
          // Refuse every handshake → the client's WebSocket.connect() rejects with an error.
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
    subscribeFrames: [],
    pushLtp(token, paise) {
      const frame = ltpFrame(token, paise);
      for (const s of server.sockets) if (s.readyState === s.OPEN) s.send(frame);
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

  wss.on("connection", (socket) => {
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

// ── Fixtures ────────────────────────────────────────────────────────────────────────

const PASSWORD = "g1-dash-pw";
const SESSION_SECRET = "g1-dash-session-secret";

const SCRIP_MASTER: ScripMasterRow[] = [
  { token: "2885", symbol: "RELIANCE-EQ", name: "RELIANCE", exch_seg: "NSE", tick_size: "5.000000" },
  { token: "3045", symbol: "SBIN-EQ", name: "SBIN", exch_seg: "NSE", tick_size: "5.000000" },
];
const resolver = buildResolver(SCRIP_MASTER);

describe("POST /api/session auto-connects the LTP feed (G.1)", () => {
  let wsServer: MockWs;

  afterEach(async () => {
    await wsServer.close();
  });

  it("on success: subscribes to enabled symbols, populates LTP cache, audits ltp_feed_connected", async () => {
    wsServer = await startMockWs("accept");
    const wired = wireApp({
      dbPath: ":memory:",
      auth: { password: PASSWORD, sessionSecret: SESSION_SECRET },
      angel: {
        apiKey: "mock-api-key",
        clientCode: "C123",
        mpin: "1234",
        totpSecret: "JBSWY3DPEHPK3PXP",
        restBaseUrl,
        wsUrl: wsServer.url,
      },
      resolver,
    });

    // Seed two enabled symbols.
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
    symbolsRepo.upsert(wired.db, {
      symbol: "SBIN",
      enabled: true,
      product: "MIS",
      qty: 5,
      slPct: 1,
      targetPct: 2,
      bandLowerPct: 0,
      bandUpperPct: 50,
    });
    settingsRepo.update(wired.db, { webhookSecret: "shared-secret" });

    // Log in to the dashboard so /api/session is reachable (it is gated by the cookie).
    const fetch = wired.app.fetch;
    const loginRes = await fetch(
      new Request("http://localhost/api/login", {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ password: PASSWORD }),
      }),
    );
    const cookie = loginRes.headers.get("set-cookie")!.split(";")[0]!;

    // POST /api/session: success path.
    const res = await fetch(
      new Request("http://localhost/api/session", { method: "POST", headers: { cookie } }),
    );
    expect(res.status).toBe(200);
    const json = (await res.json()) as { ok: boolean };
    expect(json.ok).toBe(true);

    // Session tokens were persisted.
    expect(angelSessionRepo.get(wired.db)?.jwtToken).toBe(LOGIN_SUCCESS.data.jwtToken);

    // The mock WS server received a subscribe frame containing both enabled tokens.
    await waitFor(() => wsServer.subscribeFrames.length >= 1, 3000);
    const sub = wsServer.subscribeFrames[0] as {
      action: number;
      params: { mode: number; tokenList: { exchangeType: number; tokens: string[] }[] };
    };
    expect(sub.action).toBe(1);
    expect(sub.params.mode).toBe(1);
    const tokens = sub.params.tokenList[0]!.tokens.slice().sort();
    expect(tokens).toEqual(["2885", "3045"]);

    // Push an LTP tick → broker.getLtp("RELIANCE") returns 495.05 rupees.
    wsServer.pushLtp("2885", 49505);
    await waitFor(() => {
      try {
        return wired.broker.getLtp("RELIANCE") === 495.05;
      } catch {
        return false;
      }
    }, 5000);
    expect(wired.broker.getLtp("RELIANCE")).toBe(495.05);

    // Audit row of type=decision with reason=ltp_feed_connected exists.
    const audited = wired.db
      .query<{ n: number }, []>(
        "SELECT COUNT(*) AS n FROM audit_log WHERE type='decision' AND reason='ltp_feed_connected'",
      )
      .get();
    expect(audited!.n).toBeGreaterThanOrEqual(1);

    wired.db.close();
  });

  it("on WS handshake failure: route still returns 200, audits ltp_feed_failed with tokens redacted", async () => {
    wsServer = await startMockWs("reject");
    const wired = wireApp({
      dbPath: ":memory:",
      auth: { password: PASSWORD, sessionSecret: SESSION_SECRET },
      angel: {
        apiKey: "mock-api-key",
        clientCode: "C123",
        mpin: "1234",
        totpSecret: "JBSWY3DPEHPK3PXP",
        restBaseUrl,
        wsUrl: wsServer.url,
      },
      resolver,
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
    // The feed failure must NOT fail the session route.
    expect(res.status).toBe(200);
    const json = (await res.json()) as { ok: boolean };
    expect(json.ok).toBe(true);

    // Wait briefly for the (best-effort, non-blocking) feed attempt to fail + audit.
    await waitFor(
      () => {
        const r = wired.db
          .query<{ n: number }, []>(
            "SELECT COUNT(*) AS n FROM audit_log WHERE reason LIKE 'ltp_feed_failed%'",
          )
          .get();
        return (r?.n ?? 0) >= 1;
      },
      3000,
    );

    // The audited reason must NOT include the jwt or feed token strings.
    const rows = wired.db
      .query<{ payload: string | null; reason: string | null }, []>(
        "SELECT payload, reason FROM audit_log WHERE reason LIKE 'ltp_feed_failed%'",
      )
      .all();
    expect(rows.length).toBeGreaterThanOrEqual(1);
    for (const row of rows) {
      const blob = `${row.reason ?? ""} ${row.payload ?? ""}`;
      expect(blob).not.toContain(LOGIN_SUCCESS.data.jwtToken);
      expect(blob).not.toContain(LOGIN_SUCCESS.data.feedToken);
    }

    wired.db.close();
  });
});
