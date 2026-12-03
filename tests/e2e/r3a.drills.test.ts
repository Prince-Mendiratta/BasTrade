// Wave 2 R3a — drills for the session, the feeds and the scrip master (audit 05 §6), hermetic:
// the REAL wiring (bootstrap.wireApp: SessionManager, FeedManager, AngelBroker, OrderManager,
// supervisor, alert worker) against a stateful mock SmartAPI REST (tests/helpers/mockSmartApi.ts,
// with session checking on) and mock LTP + order-update WebSockets (tests/helpers/mockAngelWs.ts),
// all on OS-picked ports, with a FILE-backed SQLite in a temp dir.
//
//   K16  session expired mid-day         → ONE re-mint, both sockets swap tokens, nothing lost
//   K17  LTP socket alive but no ticks   → the watchdog reconnects; P1s; a held alert places after
//   K18  order-update socket down with fills in between → the supervisor catches them on reconnect
//   SM   scrip-master refresh fails      → the old master is kept (P1); trading continues
//   DAY  a full simulated day with AUTO_MINT_SESSION on: no human action but the capital confirm
// After every drill the §6 invariants (I1–I7 + the inbox I3) must hold.
//
// (The audit's own K13–K15 are the square-off drills: batch R3b.)

import { describe, it, expect, beforeAll, afterAll, beforeEach, afterEach } from "bun:test";
import { mkdtempSync, rmSync, writeFileSync, utimesSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { openDb } from "../../src/store/db.ts";
import { wireApp, type WiredApp, type WireConfig } from "../../src/bootstrap.ts";
import { buildResolver, type ScripMasterRow } from "../../src/broker/instruments.ts";
import { DeferredResolver } from "../../src/broker/deferredResolver.ts";
import { ScripMasterRefresher } from "../../src/broker/scripMasterRefresh.ts";
import { loadInstrumentResolver } from "../../src/broker/instrumentMaster.ts";
import { auditRepo, dayStateRepo, inboxRepo, positionsRepo, settingsRepo, symbolsRepo } from "../../src/store/repositories.ts";
import { Logger, getLogger, setLogger } from "../../src/observability/logger.ts";
import { MockSmartApi, type MockOrder } from "../helpers/mockSmartApi.ts";
import { parseOrdertag } from "../../src/execution/ordertag.ts";
import { MockAngelWs, waitFor } from "../helpers/mockAngelWs.ts";
import { checkInbox, checkInvariants } from "../helpers/invariants.ts";

const TODAY = "2026-11-30"; // a Monday
const at = (ist: string) => Date.parse(`${TODAY}T${ist}:00.000+05:30`);
const SECRET = "drill-secret";
const PASSWORD = "pw";
const MAX_AGE_S = 60;
const ROWS: ScripMasterRow[] = [
  { token: "2885", symbol: "RELIANCE-EQ", name: "RELIANCE", exch_seg: "NSE", tick_size: "5.000000" },
  { token: "11536", symbol: "TCS-EQ", name: "TCS", exch_seg: "NSE", tick_size: "5.000000" },
];
const TOKEN: Record<string, string> = { RELIANCE: "2885", TCS: "11536" };

let api: MockSmartApi;
let restBaseUrl: string;
let ltp: MockAngelWs;
let ord: MockAngelWs;
let dir: string;
let dbPath: string;
let clock: number;
let core: Core | null;
let prevLogger: ReturnType<typeof getLogger>;

beforeAll(() => {
  prevLogger = getLogger();
  setLogger(new Logger({ sink: { write: () => {} } }));
});
afterAll(() => setLogger(prevLogger));

beforeEach(() => {
  api = new MockSmartApi();
  restBaseUrl = api.start();
  api.checkAuth = true;
  ltp = new MockAngelWs();
  ord = new MockAngelWs();
  // Angel's sockets accept only the CURRENT session's tokens.
  ltp.authorize = (h) => h["authorization"] === api.currentJwt;
  ord.authorize = (h) => h["authorization"] === `Bearer ${api.currentJwt}`;
  dir = mkdtempSync(join(tmpdir(), "bastrade-r3a-drill-"));
  dbPath = join(dir, "bastrade.db");
  clock = at("10:00");
  const db = openDb(dbPath);
  settingsRepo.ensureDefault(db);
  settingsRepo.update(db, { globalPaperMode: false, killSwitch: true, webhookSecret: SECRET, totalCapital: 1_000_000, maxOpenPositions: 5, tradingStart: "09:15", tradingEnd: "15:15" });
  for (const s of Object.keys(TOKEN)) symbolsRepo.upsert(db, { symbol: s, enabled: true, product: "MIS", qty: 10, slPct: 1, targetPct: 2, bandLowerPct: 0, bandUpperPct: 50 });
  db.close();
  core = null;
});
afterEach(() => {
  try {
    core?.stop();
    api.stop();
    ltp.stop();
    ord.stop();
  } finally {
    rmSync(dir, { recursive: true, force: true }); // even when a stop throws
  }
});

class Core {
  readonly wired: WiredApp;
  readonly passes: Promise<unknown>[] = [];
  cookie = "";
  constructor(over: Partial<WireConfig> = {}) {
    this.wired = wireApp({
      dbPath,
      auth: { password: PASSWORD, sessionSecret: "s".repeat(32) },
      angel: { apiKey: "k", clientCode: "C1", mpin: "1", totpSecret: "JBSWY3DPEHPK3PXP", restBaseUrl, wsUrl: ltp.start() },
      resolver: buildResolver(ROWS),
      now: () => new Date(clock),
      inTradingWindow: () => true,
      ordertagEcho: { required: true, verified: true },
      orderUpdates: { url: ord.start() },
      inbox: { holdRetryMs: 20, maxAlertAgeS: MAX_AGE_S, holdLiveOnMissingLtp: true },
      rest: { orderTimeoutMs: 1000, readTimeoutMs: 2000, readMinIntervalMs: 0 },
      trace: { flushIntervalMs: 0 },
      session: { remint: { cooldownMs: 0 } },
      feeds: {
        liveReadiness: true,
        liveFreshTickMs: 5_000,
        marketOpen: () => true,
        noTickReconnectMs: 250,
        staleAlertMs: 400,
        orderDownAlertMs: 200,
        watchdogIntervalMs: 25,
        subscriptionPollMs: 50,
        feedOptions: { reconnectDelayMs: 10, maxReconnectDelayMs: 60, pingIntervalMs: 50, livenessTimeoutMs: 400 },
        orderUpdateOptions: { reconnectDelayMs: 10, maxReconnectDelayMs: 60, pingIntervalMs: 50, staleTimeoutMs: 400 },
      },
      ...over,
    });
    // The supervisor loop's kick on every socket RE-connect (index.ts: reconcilerLoop.kick()).
    this.wired.setReconnectHandler(() => {
      this.passes.push(this.wired.reconcileOnce().catch(() => "error"));
    });
    this.wired.feedManager.start();
  }
  get db() {
    return this.wired.db;
  }
  async loginDashboard(): Promise<void> {
    const res = await this.wired.app.fetch(new Request("http://x/api/login", { method: "POST", body: JSON.stringify({ password: PASSWORD }) }));
    this.cookie = res.headers.get("set-cookie")!.split(";")[0]!;
  }
  /** The trader's ONE morning click. */
  async confirmCapital(): Promise<void> {
    const res = await this.wired.app.fetch(
      new Request("http://x/api/capital", { method: "POST", headers: { cookie: this.cookie }, body: JSON.stringify({ amount: 1_000_000 }) }),
    );
    expect(res.status).toBe(200);
  }
  /** Generate Session (the manual morning login; the full-day drill uses the auto-mint instead). */
  async generateSession(): Promise<void> {
    const res = await this.wired.app.fetch(new Request("http://x/api/session", { method: "POST", headers: { cookie: this.cookie } }));
    expect(res.status).toBe(200);
  }
  post(symbol: string, barTime: string): Promise<Response> {
    return this.wired.app.fetch(
      new Request("http://localhost/webhook", { method: "POST", body: JSON.stringify({ secret: SECRET, symbol, price: 2500, barTime, action: "BUY" }) }),
    );
  }
  async idle(): Promise<void> {
    await this.wired.app.worker.idle();
    await Promise.all(this.passes);
    await this.wired.app.orderManager.idle();
  }
  stop(): void {
    this.wired.feedManager.stop();
    this.wired.sessionManager.stop();
    void this.wired.app.worker.stop(0);
    this.wired.tracer.stop();
    this.wired.db.close(false);
  }
}

/** Angel's push message for an order's current state (the documented nested shape). */
function pushOrder(o: MockOrder): void {
  ord.emitJson({
    "user-id": "C1",
    "status-code": "200",
    "order-status": o.status === "complete" ? "AB05" : "AB01",
    orderData: {
      orderid: o.orderid,
      orderstatus: o.status,
      quantity: String(o.quantity),
      filledshares: String(o.filled),
      averageprice: o.avg,
      ordertag: o.ordertag,
    },
  });
}

/** Keep the LTP feed ticking for `symbols` (a market in session). */
function ticking(symbols: string[], everyMs = 20): () => void {
  const t = setInterval(() => {
    for (const s of symbols) ltp.emitLtp(TOKEN[s]!, 250_000);
  }, everyMs);
  return () => clearInterval(t);
}

// Equity order-type swap — orders are selected by their ROLE (the ordertag's role char), not their
// type: under the limit_sll default the entry, target and flattens are LIMITs and the stop an SL-L.
const roleOf = (o: { ordertag?: string | undefined }) => (o.ordertag ? parseOrdertag(o.ordertag)?.role : undefined);
const entriesAt = () => api.orders.filter((o) => roleOf(o) === "E" && o.transactiontype === "BUY");
/** Working protective legs: "STOP" (role S) or "TARGET" (role T). */
const working = (leg: "STOP" | "TARGET") => api.orders.filter((o) => roleOf(o) === (leg === "STOP" ? "S" : "T") && o.status === "open");
const p1s = (db: ReturnType<typeof openDb>) => auditRepo.getAll(db).filter((r) => r.decision === "P1").map((r) => r.reason);

function invariants(c: Core): void {
  expect(checkInvariants(c.db, api, TODAY)).toEqual([]);
  expect(checkInbox(c.db, new Date(clock), MAX_AGE_S)).toEqual([]);
}

/** Login + feeds up + capital confirmed + a protected RELIANCE position. */
async function morningWithPosition(c: Core): Promise<MockOrder> {
  await c.loginDashboard();
  await c.generateSession();
  await c.confirmCapital();
  await waitFor(() => ltp.open === 1 && ord.open === 1, 3000, "both sockets");
  await waitFor(() => c.wired.feedManager.isLtpHealthy("RELIANCE", 5_000), 3000, "a fresh tick");
  expect((await c.post("RELIANCE", "b1")).status).toBe(200);
  await waitFor(() => entriesAt().length === 1, 3000, "the entry");
  const entry = entriesAt()[0]!;
  api.fill(entry.orderid, 2500);
  pushOrder(api.get(entry.orderid));
  await waitFor(() => working("STOP").length === 1 && working("TARGET").length === 1, 3000, "protection");
  await c.idle();
  return entry;
}

describe("R3a drills (+ invariants I1–I7, I3)", () => {
  it("K16 — session expired mid-day → ONE re-mint, both sockets swap tokens, held alerts place, nothing lost", async () => {
    const stopTicks = ticking(["RELIANCE", "TCS"]);
    try {
      core = new Core();
      const c = core;
      await morningWithPosition(c);
      expect(api.logins).toBe(1);

      clock = at("12:00");
      api.expireSession(); // Angel invalidates the JWT; the sockets are dropped and refuse the old token
      ltp.dropAll();
      ord.dropAll();
      // The supervisor's next pass hits AG8001 → single-flight re-mint → the read is retried.
      await c.wired.reconcileOnce();
      expect(api.logins).toBe(2);
      await waitFor(
        () => ltp.connections.at(-1)?.headers["authorization"] === "mock-jwt-2" && ord.connections.at(-1)?.headers["authorization"] === "Bearer mock-jwt-2" && ltp.open === 1 && ord.open === 1,
        3000,
        "both sockets on the new token",
      );
      // An alert after the swap trades normally.
      expect((await c.post("TCS", "b2")).status).toBe(200);
      await waitFor(() => entriesAt().length === 2, 3000, "the TCS entry");
      const tcs = entriesAt()[1]!;
      api.fill(tcs.orderid, 2500);
      pushOrder(api.get(tcs.orderid));
      await waitFor(() => working("STOP").length === 2, 3000, "TCS protected");
      await c.idle();
      expect(api.logins).toBe(2); // still exactly ONE re-mint
      expect(c.wired.sessionManager.status().remintsToday).toBe(1);
      expect(dayStateRepo.get(c.db, TODAY)!.capitalConfirmed).toBe(true); // the morning click, untouched
      invariants(c);
    } finally {
      stopTicks();
    }
  });

  it("K16b — an alert that arrives while the re-mint is failing is HELD (session_reminting), then placed", async () => {
    const stopTicks = ticking(["RELIANCE", "TCS"]);
    try {
      core = new Core({ session: { remint: { cooldownMs: 0 }, retry: { baseMs: 100, capMs: 100, random: () => 0 } } });
      const c = core;
      await morningWithPosition(c);
      api.expireSession();
      api.failNextLogins(1);
      await c.wired.reconcileOnce().catch(() => {}); // AG8001 → the re-mint fails → owed (the pass errors)
      expect((await c.post("TCS", "held")).status).toBe(200);
      await waitFor(() => inboxRepo.listByState(c.db, ["received"]).some((r) => r.heldReason === "session_reminting"), 3000, "held");
      expect(entriesAt().length).toBe(1);
      clock += 200;
      await c.wired.sessionManager.tick(); // the owed re-mint succeeds
      await waitFor(() => entriesAt().length === 2, 3000, "the held TCS entry placed");
      const tcs = entriesAt()[1]!;
      expect(tcs.symbolname).toBe("TCS");
      api.fill(tcs.orderid, 2500);
      await waitFor(() => ord.open === 1, 3000);
      pushOrder(api.get(tcs.orderid));
      await waitFor(() => working("STOP").length === 2, 3000, "TCS protected");
      await c.idle();
      expect(api.logins).toBe(2);
      invariants(c);
    } finally {
      stopTicks();
    }
  });

  it("K17 — LTP socket alive but silent (no ticks) → watchdog reconnect + P1s; an alert meanwhile is held, then placed", async () => {
    let stopTicks = ticking(["RELIANCE"]);
    core = new Core();
    const c = core;
    await morningWithPosition(c);
    stopTicks(); // TCP stays up, pings are answered, no ticks
    const conns = ltp.connections.length;
    expect((await c.post("TCS", "k17")).status).toBe(200);
    await waitFor(() => ltp.connections.length > conns, 3000, "the watchdog reconnect");
    await waitFor(() => p1s(c.db).includes("alert:P1:ltp_no_ticks") && p1s(c.db).includes("alert:P1:ltp_symbol_stale"), 3000, "P1s");
    expect(entriesAt().length).toBe(1); // TCS held: no price → no order
    expect(inboxRepo.listByState(c.db, ["received"]).map((r) => r.heldReason)).toEqual(["ltp_unhealthy"]);
    stopTicks = ticking(["RELIANCE", "TCS"]);
    try {
      await waitFor(() => entriesAt().length === 2, 3000, "the held TCS entry placed once ticks resume");
      const tcs = entriesAt()[1]!;
      api.fill(tcs.orderid, 2500);
      pushOrder(api.get(tcs.orderid));
      await waitFor(() => working("STOP").length === 2, 3000, "TCS protected");
      await c.idle();
      expect(c.wired.feedManager.health().noTickReconnects).toBeGreaterThanOrEqual(1);
      invariants(c);
    } finally {
      stopTicks();
    }
  });

  it("K18 — order-update socket down with fills in between → reconnect kicks the supervisor; every fill protected", async () => {
    const stopTicks = ticking(["RELIANCE", "TCS"]);
    try {
      core = new Core();
      const c = core;
      await c.loginDashboard();
      await c.generateSession();
      await c.confirmCapital();
      await waitFor(() => ltp.open === 1 && ord.open === 1 && c.wired.feedManager.isLtpHealthy("RELIANCE", 5_000), 3000);
      expect((await c.post("RELIANCE", "k18")).status).toBe(200);
      await waitFor(() => entriesAt().length === 1, 3000);
      ord.refuse(); // the order-update socket is down…
      const entry = entriesAt()[0]!;
      api.fill(entry.orderid, 2500); // …and the entry fills meanwhile: no push ever arrives for it
      await waitFor(() => p1s(c.db).includes("alert:P1:order_updates_down"), 3000, "P1 order_updates_down");
      clock += 120_000; // the socket was down ~2 minutes (the supervisor leaves rows touched "just now" alone)
      ord.start(); // back (same port)
      await waitFor(() => working("STOP").length === 1 && working("TARGET").length === 1, 3000, "caught up + protected");
      await c.idle();
      expect(c.db.query<{ status: string }, []>("SELECT status FROM positions WHERE mode = 'live'").all().map((r) => r.status)).toEqual(["open"]);
      invariants(c);
    } finally {
      stopTicks();
    }
  });

  it("SM — the scrip-master refresh fails → the old master is kept (P1), and the day trades on it", async () => {
    const stopTicks = ticking(["RELIANCE"]);
    try {
      const cachePath = join(dir, "scripmaster.json");
      writeFileSync(cachePath, JSON.stringify(ROWS));
      const old = at("09:00") / 1000 - 86_400 * 3;
      utimesSync(cachePath, old, old);
      const resolver = new DeferredResolver();
      resolver.set(await loadInstrumentResolver({ cachePath, maxAgeMs: Number.POSITIVE_INFINITY }));
      core = new Core({ resolver });
      const c = core;
      const refresher = new ScripMasterRefresher({
        url: "http://scrip.invalid/x",
        cachePath,
        fetchImpl: (async () => new Response("<html>CDN down</html>", { status: 503 })) as unknown as typeof fetch,
        apply: (r) => resolver.set(r),
        alert: (kind, payload) => auditRepo.append(c.db, "error", JSON.stringify(payload), "P1", `alert:P1:${kind}`),
        now: () => new Date(clock),
      });
      refresher.noteRows(ROWS.length);
      await refresher.tick(); // the boot catch-up (cache from an earlier day) → fails
      expect(p1s(c.db)).toContain("alert:P1:scrip_master_refresh_failed");
      expect(resolver.resolve("RELIANCE").symboltoken).toBe("2885");
      await morningWithPosition(c); // the whole entry → protection path runs on the old master
      invariants(c);
    } finally {
      stopTicks();
    }
  });

  it("DAY — AUTO_MINT_SESSION on: boot → 08:45 mint → ticks → a feed drop → a token expiry → re-mint; only the capital click is human", async () => {
    clock = at("08:30");
    core = new Core({ session: { autoMint: { enabled: true, atIst: "08:45" }, remint: { cooldownMs: 0 } } });
    const c = core;
    await c.wired.sessionManager.tick();
    expect(api.logins).toBe(0); // before 08:45
    clock = at("08:45");
    await c.wired.sessionManager.tick(); // the auto-mint; the FeedManager brings both sockets up
    expect(api.logins).toBe(1);
    await waitFor(() => ltp.open === 1 && ord.open === 1, 3000, "sockets up after the auto-mint");
    expect(dayStateRepo.get(c.db, TODAY)?.capitalConfirmed ?? false).toBe(false); // never automatic

    // The ONE human action of the day.
    await c.loginDashboard();
    await c.confirmCapital();

    clock = at("09:30");
    let stopTicks = ticking(["RELIANCE", "TCS"]);
    try {
      await waitFor(() => c.wired.feedManager.isLtpHealthy("RELIANCE", 5_000), 3000);
      expect((await c.post("RELIANCE", "d1")).status).toBe(200);
      await waitFor(() => entriesAt().length === 1, 3000);
      const e1 = entriesAt()[0]!;
      api.fill(e1.orderid, 2500);
      pushOrder(api.get(e1.orderid));
      await waitFor(() => working("STOP").length === 1, 3000, "protected");

      // 11:00 — the LTP socket drops; it reconnects with backoff and re-subscribes.
      clock = at("11:00");
      const subsBefore = ltp.subscriptionFrames().length;
      ltp.dropAll();
      await waitFor(() => ltp.open === 1 && ltp.subscriptionFrames().length > subsBefore, 3000, "LTP back");

      // 13:00 — the token expires; the next supervisor pass re-mints; both sockets swap.
      clock = at("13:00");
      api.expireSession();
      ltp.dropAll();
      ord.dropAll();
      await c.wired.reconcileOnce();
      expect(api.logins).toBe(2);
      await waitFor(() => ltp.open === 1 && ord.open === 1 && ord.connections.at(-1)?.headers["authorization"] === "Bearer mock-jwt-2", 3000, "swapped");

      // 14:00 — the target fills while everything is on the new token: closed, sibling cancelled.
      clock = at("14:00");
      const target = working("TARGET")[0]!;
      api.fill(target.orderid, 2550);
      pushOrder(api.get(target.orderid));
      await waitFor(() => positionsRepo.getActive(c.db).length === 0, 3000, "closed on target");
      await waitFor(() => working("STOP").length === 0, 3000, "sibling stop cancelled");

      // A second trade after the re-mint.
      expect((await c.post("TCS", "d2")).status).toBe(200);
      await waitFor(() => entriesAt().length === 2, 3000);
      const e2 = entriesAt()[1]!;
      api.fill(e2.orderid, 2500);
      pushOrder(api.get(e2.orderid));
      await waitFor(() => working("STOP").length === 1, 3000, "second trade protected");
      await c.idle();
      expect(api.logins).toBe(2);
      invariants(c);
    } finally {
      stopTicks();
    }
    stopTicks = () => {};
  });

  it("H1 — a hung LTP handshake during Generate Session: the route answers, the session is usable, the alert waits on the price", async () => {
    const hole = Bun.listen({ hostname: "127.0.0.1", port: 0, socket: { data() {}, open() {} } });
    try {
      core = new Core({
        angel: { apiKey: "k", clientCode: "C1", mpin: "1", totpSecret: "JBSWY3DPEHPK3PXP", restBaseUrl, wsUrl: `ws://127.0.0.1:${hole.port}/` },
        feeds: {
          liveReadiness: true,
          liveFreshTickMs: 5_000,
          marketOpen: () => true,
          watchdogIntervalMs: 0,
          subscriptionPollMs: 0,
          feedOptions: { reconnectDelayMs: 50, maxReconnectDelayMs: 100, handshakeTimeoutMs: 200 },
          orderUpdateOptions: { reconnectDelayMs: 10, maxReconnectDelayMs: 60, handshakeTimeoutMs: 200 },
        },
      });
      const c = core;
      await c.loginDashboard();
      const t0 = performance.now();
      await c.generateSession();
      expect(performance.now() - t0).toBeLessThan(3_000);
      expect(c.wired.sessionManager.isUsable()).toBe(true);
      expect(auditRepo.getAll(c.db).some((r) => (r.reason ?? "").startsWith("ltp_feed_failed"))).toBe(true);
      // A second click while the LTP socket still cannot connect is bounded as well (never stuck).
      const t1 = performance.now();
      await c.generateSession();
      expect(performance.now() - t1).toBeLessThan(3_000);
      await c.confirmCapital();
      await waitFor(() => c.wired.feedManager.orderStreamReady(), 3000, "the order-update socket");
      expect(await c.wired.ensureLiveEntriesReady("RELIANCE")).toEqual({ ready: false, reason: "ltp_unhealthy" });
      invariants(c);
    } finally {
      hole.stop(true);
    }
  });

  for (const leg of ["STOP", "TARGET"] as const) {
    it(`M1 — AG8001 on the ${leg} placement → one re-mint → the leg is re-placed, never flattened`, async () => {
      const stopTicks = ticking(["RELIANCE"]);
      try {
        core = new Core();
        const c = core;
        await c.loginDashboard();
        await c.generateSession();
        await c.confirmCapital();
        await waitFor(() => ltp.open === 1 && ord.open === 1 && c.wired.feedManager.isLtpHealthy("RELIANCE", 5_000), 3000);
        expect((await c.post("RELIANCE", `m1-${leg}`)).status).toBe(200);
        await waitFor(() => entriesAt().length === 1, 3000);
        const entry = entriesAt()[0]!;
        // The token dies right before the leg goes out: the STOP itself (expire now), or the TARGET
        // (expire the moment the stop is accepted).
        if (leg === "STOP") api.expireSession();
        else
          api.onPlaced(async (o) => {
            if (roleOf(o) === "S") api.expireSession();
          });
        api.fill(entry.orderid, 2500);
        pushOrder(api.get(entry.orderid));
        await waitFor(() => working("STOP").length === 1 && working("TARGET").length === 1, 5000, "both legs working");
        await c.idle();
        expect(api.logins).toBe(2);
        expect(api.authRejects.some((p) => p.endsWith("/placeOrder"))).toBe(true);
        expect(api.orders.filter((o) => "FQX".includes(roleOf(o) ?? "?") && o.transactiontype === "SELL")).toEqual([]); // no flatten
        expect(c.db.query<{ status: string }, []>("SELECT status FROM positions WHERE mode = 'live'").all().map((r) => r.status)).toEqual(["open"]);
        invariants(c);
      } finally {
        stopTicks();
        api.onPlaced(null);
      }
    });
  }

  it("RQ — AG8001 on the ENTRY → one re-mint → the alert is re-queued once → placed ONCE (I1–I7, I5)", async () => {
    const stopTicks = ticking(["RELIANCE"]);
    try {
      core = new Core({ inbox: { holdRetryMs: 20, maxAlertAgeS: MAX_AGE_S, holdLiveOnMissingLtp: true, authRequeueEntry: true } });
      const c = core;
      await c.loginDashboard();
      await c.generateSession();
      await c.confirmCapital();
      await waitFor(() => ltp.open === 1 && ord.open === 1 && c.wired.feedManager.isLtpHealthy("RELIANCE", 5_000), 3000);
      api.expireSession(); // nothing has noticed yet: the session still looks usable
      expect((await c.post("RELIANCE", "rq")).status).toBe(200);
      await waitFor(() => entriesAt().length === 1, 5000, "the re-queued entry placed");
      const entry = entriesAt()[0]!;
      api.fill(entry.orderid, 2500);
      await waitFor(() => ord.open === 1 && c.wired.feedManager.orderStreamReady(), 3000);
      pushOrder(api.get(entry.orderid));
      await waitFor(() => working("STOP").length === 1 && working("TARGET").length === 1, 5000, "protected");
      await c.idle();
      expect(api.logins).toBe(2);
      expect(api.authRejects.filter((p) => p.endsWith("/placeOrder")).length).toBe(1);
      expect(entriesAt().length).toBe(1); // exactly one entry order at the broker for the alert
      const rows = inboxRepo.recent(c.db, 5);
      expect(rows.length).toBe(1);
      expect([rows[0]!.state, rows[0]!.decision]).toEqual(["done", "PLACE"]);
      expect(p1s(c.db)).not.toContain("alert:P1:entry_failed");
      expect(auditRepo.getAll(c.db).some((r) => r.reason === "alert:P2:entry_auth_requeued")).toBe(true);
      invariants(c);
    } finally {
      stopTicks();
    }
  });
});
