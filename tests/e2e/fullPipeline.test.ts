// Task 1.12 — Full pipeline e2e against a mock SmartAPI server.
// Written BEFORE the production wiring was finalised (TDD: red → green).
//
// HERMETIC: the WHOLE app is brought up via wireApp() against:
//   • an in-process Bun.serve mock SmartAPI HTTP server (login, placeOrder, getPosition,
//     getOrderBook responders),
//   • an in-process `ws` mock SmartAPI WebSocket server (sends a binary LTP frame),
//   • an injected fixture InstrumentResolver (no real scrip-master download).
// NO real network. NO real credentials.
//
// The end-to-end sequence the test drives:
//   (a) GET /  → dashboard shell served.
//   (b) POST /api/login (correct password) → session cookie issued.
//   (c) POST /api/session → SmartAPI login (mock), jwt+feed tokens persisted.
//   (d) POST /api/capital → today's total_capital + capital_confirmed=true.
//   (e) Kill-switch is armed (seeded ON for this test).
//   (f) Connect the LTP feed and push a binary LTP tick on the mock WS → warm cache populated.
//   (g) POST /webhook with a valid alert → real MARKET BUY placed at the mock SmartAPI.
//   (h) Drive a FILLED order-update via broker.emitOrderUpdate → protective SL+target placed at
//       the mock SmartAPI; /api/positions reflects an active position; /api/status counts 1.
//   (i) Re-POST the same alert → SKIP `duplicate`; only one position remains.

import { describe, it, expect, beforeAll, afterAll, beforeEach } from "bun:test";
import { WebSocketServer, type WebSocket as WsSocket } from "ws";
import { wireApp } from "../../src/bootstrap.ts";
import { buildResolver, type ScripMasterRow } from "../../src/broker/instruments.ts";
import { dayStateRepo, symbolsRepo, settingsRepo } from "../../src/store/repositories.ts";
import { settledFetch } from "../helpers/settle.ts";

// ── Mock SmartAPI HTTP server (login / placeOrder / getPosition / getOrderBook) ─────────────

interface CapturedHttp {
  path: string;
  body: Record<string, unknown>;
}

let httpServer: ReturnType<typeof Bun.serve>;
let restBaseUrl: string;
const httpCaptured: CapturedHttp[] = [];

/** A counter used to mint deterministic broker order ids per-call. */
let nextOrderId = 0;
function mintOrderId(): string {
  nextOrderId += 1;
  return `mock-order-${nextOrderId}`;
}

beforeAll(() => {
  httpServer = Bun.serve({
    port: 0,
    async fetch(req) {
      const url = new URL(req.url);
      let body: Record<string, unknown> = {};
      try {
        body = (await req.json()) as Record<string, unknown>;
      } catch {
        body = {};
      }
      httpCaptured.push({ path: url.pathname, body });

      // /loginByPassword
      if (url.pathname.endsWith("/loginByPassword")) {
        return Response.json({
          status: true,
          message: "SUCCESS",
          errorcode: "",
          data: {
            jwtToken: "mock-jwt",
            refreshToken: "mock-refresh",
            feedToken: "mock-feed",
          },
        });
      }

      // /placeOrder
      if (url.pathname.endsWith("/placeOrder")) {
        const id = mintOrderId();
        return Response.json({
          status: true,
          message: "SUCCESS",
          errorcode: "",
          data: { orderid: id, uniqueorderid: `uniq-${id}` },
        });
      }

      // /getPosition / /getOrderBook / /getTradeBook — empty for the happy-path e2e. (R1 review:
      // live entries wait until the order + trade books were read for today's ordertags.)
      if (url.pathname.endsWith("/getPosition") || url.pathname.endsWith("/getOrderBook") || url.pathname.endsWith("/getTradeBook")) {
        return Response.json({ status: true, message: "SUCCESS", errorcode: "", data: [] });
      }

      // /cancelOrder
      if (url.pathname.endsWith("/cancelOrder")) {
        return Response.json({
          status: true,
          message: "SUCCESS",
          errorcode: "",
          data: { orderid: body.orderid ?? "" },
        });
      }

      return Response.json({ status: false, message: "unmocked", errorcode: "AB9999", data: null });
    },
  });
  restBaseUrl = `http://127.0.0.1:${httpServer.port}`;
});

afterAll(() => httpServer.stop(true));

// ── Mock SmartAPI WebSocket server (binary LTP frames) ──────────────────────────────────────

interface MockWs {
  wss: WebSocketServer;
  url: string;
  sockets: WsSocket[];
  /** Push a binary LTP frame for `token` priced at `paise` to all connected clients. */
  pushLtp(token: string, paise: number): void;
  close(): Promise<void>;
}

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

async function startMockWs(): Promise<MockWs> {
  const wss = new WebSocketServer({ port: 0 });
  await new Promise<void>((r) => wss.on("listening", () => r()));
  const addr = wss.address();
  const port = typeof addr === "object" && addr ? addr.port : 0;
  const server: MockWs = {
    wss,
    url: `ws://127.0.0.1:${port}`,
    sockets: [],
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
    // The client may send a subscribe frame + pings — ignore.
    socket.on("message", () => {
      /* no-op */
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

// ── Fixtures ─────────────────────────────────────────────────────────────────

const PASSWORD = "e2e-password";
const SESSION_SECRET = "e2e-session-secret";
const WEBHOOK_SECRET = "shared-secret";
const NOW = new Date("2026-05-23T04:30:00.000Z"); // 10:00 IST
const TODAY = "2026-05-23";

// One symbol is enough for the pipeline test.
const SCRIP_MASTER: ScripMasterRow[] = [
  { token: "2885", symbol: "RELIANCE-EQ", name: "RELIANCE", exch_seg: "NSE", tick_size: "5.000000" },
];
const resolver = buildResolver(SCRIP_MASTER);

describe("full pipeline e2e (mock SmartAPI HTTP + WS)", () => {
  let wsServer: MockWs;

  beforeAll(async () => {
    wsServer = await startMockWs();
  });

  afterAll(async () => {
    await wsServer.close();
  });

  beforeEach(() => {
    httpCaptured.length = 0;
    nextOrderId = 0;
  });

  it("end-to-end: login → session → capital → LTP tick → webhook → fill → SL+target placed → duplicate skipped", async () => {
    // Build the WHOLE app via the production wiring against the mock servers.
    const wired = wireApp({
      // The post-canary world: Angel's ordertag echo is verified, so the live lane is open.
      ordertagEcho: { required: true, verified: true },
      // R3b — the fixture clock (23 May 2026) is a SATURDAY; the NSE calendar gate would skip
      // every alert as outside_hours. This e2e is about the pipeline, not the calendar.
      isTradingDay: () => true,
      dbPath: ":memory:",
      auth: { password: PASSWORD, sessionSecret: SESSION_SECRET },
      angel: {
        apiKey: "mock-api-key",
        clientCode: "C123",
        mpin: "1234",
        totpSecret: "JBSWY3DPEHPK3PXP", // valid base32 (not actually used — totpProvider in tests works)
        restBaseUrl,
        wsUrl: wsServer.url,
      },
      resolver,
      now: () => NOW,
    });

    // Seed: enable the symbol + set today's day_state + webhook secret. capital_confirmed is
    // flipped via POST /api/capital later. kill_switch is armed (1) by ensureDefault default
    // is OFF — we explicitly arm it for this test.
    //
    // Phase 4: a fresh DB now defaults globalPaperMode=1 (fail-safe). This existing
    // scenario verifies the LIVE pipeline end-to-end, so explicitly seed globalPaperMode=0
    // AND keep the symbol's paperMode=0 (default) — every call routes live.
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
    settingsRepo.update(wired.db, {
      webhookSecret: WEBHOOK_SECRET,
      killSwitch: true,
      globalPaperMode: false,
    });
    dayStateRepo.ensureToday(wired.db, TODAY);

    // R2 — the webhook answers 200 "accepted"; settledFetch waits for the worker's decision.
    const fetch = settledFetch(wired.app, wired.db);
    const req = (path: string, init?: RequestInit) =>
      fetch(new Request(`http://localhost${path}`, init));

    // (a) dashboard shell served.
    const home = await req("/");
    expect(home.status).toBe(200);

    // (b) login.
    const login = await req("/api/login", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ password: PASSWORD }),
    });
    expect(login.status).toBe(200);
    const cookie = login.headers.get("set-cookie")!.split(";")[0]!;
    const authed = (path: string, init: RequestInit = {}) => {
      const headers = new Headers(init.headers);
      headers.set("cookie", cookie);
      return req(path, { ...init, headers });
    };
    const postJson = (path: string, body: unknown, method = "POST") =>
      authed(path, { method, headers: { "content-type": "application/json" }, body: JSON.stringify(body) });

    // (c) generate a SmartAPI session (mock login).
    const sessionRes = await authed("/api/session", { method: "POST" });
    expect(sessionRes.status).toBe(200);
    expect(httpCaptured.some((c) => c.path.endsWith("/loginByPassword"))).toBe(true);

    // (d) confirm today's capital.
    const capRes = await postJson("/api/capital", { amount: 1_000_000 });
    expect(capRes.status).toBe(200);
    expect(dayStateRepo.get(wired.db, TODAY)?.capitalConfirmed).toBe(true);

    // (e) sanity: kill-switch armed.
    expect(settingsRepo.get(wired.db).killSwitch).toBe(true);

    // (f) bring the LTP feed up (production code path) and push a binary tick.
    const feed = await wired.connectLtpFeed([{ symbol: "RELIANCE", token: "2885" }]);
    wsServer.pushLtp("2885", 250000); // ₹2500.00
    await waitFor(() => {
      try {
        return wired.broker.getLtp("RELIANCE") === 2500;
      } catch {
        return false;
      }
    });

    // (g) POST /webhook → MARKET BUY at the mock SmartAPI.
    const alert = {
      secret: WEBHOOK_SECRET,
      symbol: "RELIANCE",
      price: 2500,
      barTime: "1716450900",
      action: "BUY",
    };
    const buysBefore = httpCaptured.filter((c) => c.path.endsWith("/placeOrder")).length;
    const wh = await req("/webhook", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify(alert),
    });
    expect(wh.status).toBe(200);
    const whJson = (await wh.json()) as { decision: string; entryOrderId?: string };
    expect(whJson.decision).toBe("PLACE");
    expect(whJson.entryOrderId).toBeDefined();
    // A real BUY went to the mock SmartAPI — since the equity order-type swap a marketable LIMIT at
    // LTP 2,500 × 1.002 (was MARKET).
    const placeAfter = httpCaptured.filter((c) => c.path.endsWith("/placeOrder"));
    expect(placeAfter.length).toBe(buysBefore + 1);
    const buyBody = placeAfter[placeAfter.length - 1]!.body;
    expect(buyBody.transactiontype).toBe("BUY");
    expect(buyBody.ordertype).toBe("LIMIT");
    expect(buyBody.price).toBe("2505");
    expect(buyBody.tradingsymbol).toBe("RELIANCE-EQ");
    expect(buyBody.quantity).toBe("10");

    // (h) drive a FILLED entry-update — the seam the order poller / WSOrderUpdates feed plug
    // in. For the LIVE path we drive the LIVE broker's emit; RoutingBroker's onOrderUpdate
    // fan-out routes it to OrderManager.
    const entryOrderId = whJson.entryOrderId!;
    await wired.live.emitOrderUpdate({ orderId: entryOrderId, status: "FILLED", avgPrice: 2500 });

    // Protective orders went to the mock SmartAPI (SL-L + LIMIT target — the stop was SL-M before the swap).
    const sellLegs = httpCaptured
      .filter((c) => c.path.endsWith("/placeOrder"))
      .map((c) => c.body);
    const sl = sellLegs.find(
      (b) => b.variety === "STOPLOSS" && b.ordertype === "STOPLOSS_LIMIT" && b.transactiontype === "SELL",
    );
    const target = sellLegs.find(
      (b) => b.variety === "NORMAL" && b.ordertype === "LIMIT" && b.transactiontype === "SELL",
    );
    expect(sl).toBeDefined();
    expect(target).toBeDefined();
    // SL = 2500 × 0.99 = 2475 → already on-tick (0.05). Target = 2500 × 1.02 = 2550 → on-tick.
    expect(sl!.triggerprice).toBe("2475");
    expect(sl!.price).toBe("2462.6"); // 2475 × 0.995 = 2462.625 → rounded DOWN to the tick
    expect(target!.price).toBe("2550");

    // /api/status counts 1 open position.
    const statusRes = await authed("/api/status");
    expect(statusRes.status).toBe(200);
    const status = (await statusRes.json()) as { openPositions: number };
    expect(status.openPositions).toBe(1);

    // /api/positions surfaces the active row.
    const positionsRes = await authed("/api/positions");
    const positions = (await positionsRes.json()) as { active: { symbol: string }[] };
    expect(positions.active.length).toBe(1);
    expect(positions.active[0]?.symbol).toBe("RELIANCE");

    // (i) re-POST the SAME alert → duplicate. No second MARKET BUY at the broker.
    const buysBeforeDup = httpCaptured.filter(
      (c) => c.path.endsWith("/placeOrder") && c.body.transactiontype === "BUY",
    ).length;
    const dup = await req("/webhook", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify(alert),
    });
    const dupJson = (await dup.json()) as { decision: string; reason: string };
    expect(dupJson.decision).toBe("SKIP");
    expect(dupJson.reason).toBe("duplicate");
    const buysAfterDup = httpCaptured.filter(
      (c) => c.path.endsWith("/placeOrder") && c.body.transactiontype === "BUY",
    ).length;
    expect(buysAfterDup).toBe(buysBeforeDup);

    // Still exactly one active position.
    const positions2 = (await (await authed("/api/positions")).json()) as { active: unknown[] };
    expect(positions2.active.length).toBe(1);

    // Cleanup the feed (the in-process server expects clients to disconnect).
    feed.close();
    wired.db.close();
  });

  // ── Phase 4 / Batch I.4 — default global paper mode end-to-end ──────────────────────
  //
  // A brand-new DB defaults global_paper_mode=1 (fail-safe). The webhook should route the
  // entry through PaperBroker — NO placeOrder HTTP call hits the mock SmartAPI — and a
  // simulated tick fills the order so the position is opened. Protective SL+target also
  // route paper. /api/positions surfaces the active row tagged mode='paper'.
  it("default global paper mode: webhook routes paper (no live placeOrder); tick fills; SL+target route paper", async () => {
    const wired = wireApp({
      // The post-canary world: Angel's ordertag echo is verified, so the live lane is open.
      ordertagEcho: { required: true, verified: true },
      // R3b — the fixture clock (23 May 2026) is a SATURDAY; the NSE calendar gate would skip
      // every alert as outside_hours. This e2e is about the pipeline, not the calendar.
      isTradingDay: () => true,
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
      now: () => NOW,
    });

    // Seed: enable symbol, webhook secret, kill switch armed. DO NOT flip globalPaperMode
    // off — we want to verify the default behaviour.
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
    settingsRepo.update(wired.db, { webhookSecret: WEBHOOK_SECRET, killSwitch: true });
    dayStateRepo.ensureToday(wired.db, TODAY);

    // Sanity: ensureDefault (called by wireApp) gave us global_paper_mode=true.
    expect(settingsRepo.get(wired.db).globalPaperMode).toBe(true);

    // R2 — the webhook answers 200 "accepted"; settledFetch waits for the worker's decision.
    const fetch = settledFetch(wired.app, wired.db);
    const req = (path: string, init?: RequestInit) =>
      fetch(new Request(`http://localhost${path}`, init));

    const login = await req("/api/login", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ password: PASSWORD }),
    });
    const cookie = login.headers.get("set-cookie")!.split(";")[0]!;
    const authed = (path: string, init: RequestInit = {}) => {
      const headers = new Headers(init.headers);
      headers.set("cookie", cookie);
      return req(path, { ...init, headers });
    };
    const postJson = (path: string, body: unknown, method = "POST") =>
      authed(path, { method, headers: { "content-type": "application/json" }, body: JSON.stringify(body) });

    await authed("/api/session", { method: "POST" });
    // J.2 — in paper mode the deployment cap is the paper one. Confirm capital for BOTH
    // lanes (capital_confirmed is shared; both /api/capital calls just route the amount
    // to the right column).
    await postJson("/api/capital", { amount: 1_000_000, mode: "paper" });

    // Bring the LTP feed up so PaperBroker has a tick subscription + getLtp.
    const feed = await wired.connectLtpFeed([{ symbol: "RELIANCE", token: "2885" }]);
    wsServer.pushLtp("2885", 250000);
    await waitFor(() => {
      try {
        return wired.broker.getLtp("RELIANCE") === 2500;
      } catch {
        return false;
      }
    });

    // Snapshot the live broker's placeOrder count BEFORE the webhook.
    const placeOrdersBefore = httpCaptured.filter((c) => c.path.endsWith("/placeOrder")).length;

    // POST /webhook → routed PAPER. No HTTP placeOrder hits the live broker.
    const alert = {
      secret: WEBHOOK_SECRET,
      symbol: "RELIANCE",
      price: 2500,
      barTime: "1716450900",
      action: "BUY",
    };
    const wh = await req("/webhook", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify(alert),
    });
    const whJson = (await wh.json()) as { decision: string; entryOrderId?: string };
    expect(whJson.decision).toBe("PLACE");
    expect(whJson.entryOrderId).toBeDefined();
    expect(whJson.entryOrderId!.startsWith("paper-")).toBe(true);

    // The mock SmartAPI saw NO new placeOrder calls — paper bypasses the broker REST.
    const placeOrdersAfterWebhook = httpCaptured.filter((c) => c.path.endsWith("/placeOrder")).length;
    expect(placeOrdersAfterWebhook).toBe(placeOrdersBefore);

    // Push another tick — PaperBroker fills the marketable LIMIT BUY (avgPrice = 2500 + slippage, ≤ its limit).
    wsServer.pushLtp("2885", 250000);
    await waitFor(() => {
      const positions = wired.db
        .query<{ status: string; mode: string }, []>("SELECT status, mode FROM positions ORDER BY id DESC LIMIT 1")
        .get();
      return positions?.status === "open" && positions.mode === "paper";
    });

    // Protective SL+target also routed paper — visible as new rows in paper_orders.
    const paperOrders = wired.db
      .query<{ type: string; status: string }, []>("SELECT type, status FROM paper_orders")
      .all();
    // Equity order-type swap: the stop is an SL-L; the (filled) entry is a LIMIT too, so count the open one.
    const slCount = paperOrders.filter((o) => o.type === "STOPLOSS_LIMIT").length;
    const targetCount = paperOrders.filter((o) => o.type === "LIMIT" && o.status === "open").length;
    expect(slCount).toBe(1);
    expect(targetCount).toBe(1);

    // STILL no live placeOrder calls.
    const placeOrdersAfterProtect = httpCaptured.filter((c) => c.path.endsWith("/placeOrder")).length;
    expect(placeOrdersAfterProtect).toBe(placeOrdersBefore);

    // /api/positions surfaces the active row.
    const positionsRes = await authed("/api/positions");
    const positions = (await positionsRes.json()) as { active: { symbol: string }[] };
    expect(positions.active.length).toBe(1);
    expect(positions.active[0]?.symbol).toBe("RELIANCE");

    feed.close();
    wired.db.close();
  });
});
