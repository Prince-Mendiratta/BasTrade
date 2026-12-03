// Wave 2 R3a — FeedManager (audit 05 §4.4): ONE owner of the trading LTP feed and the order-update
// socket. Token hot-swap without a second feed (R09-C), live re-subscribe from the enabled symbols,
// the no-tick watchdog (reconnect + P1) during market hours, per-symbol stale P1s, the order-update
// reconnect → supervisor kick, auth-suspect hand-off, and the health picture for /api/metrics.

import { describe, it, expect, beforeEach, afterEach, setSystemTime } from "bun:test";
import { FeedManager, type FeedManagerDeps } from "../../src/broker/feedManager.ts";
import type { FeedSubscription } from "../../src/broker/feed.ts";
import type { AngelSession } from "../../src/store/repositories.ts";
import type { OrderUpdate } from "../../src/broker/types.ts";
import { MockAngelWs, waitFor } from "../helpers/mockAngelWs.ts";

let ltpMock: MockAngelWs;
let ordMock: MockAngelWs;
let fm: FeedManager | undefined;
let session: AngelSession | null;
let subs: FeedSubscription[];
let alerts: { kind: string; payload: Record<string, unknown> }[];
let reconnects: string[];
let suspects: string[];
let market: boolean;
let emitted: OrderUpdate[];
let ltpSources: number;

beforeEach(() => {
  ltpMock = new MockAngelWs();
  ordMock = new MockAngelWs();
  session = { jwtToken: "jwt-1", feedToken: "feed-1", generatedAt: new Date().toISOString() };
  subs = [{ symbol: "RELIANCE", token: "2885" }];
  alerts = [];
  reconnects = [];
  suspects = [];
  market = true;
  emitted = [];
  ltpSources = 0;
});
afterEach(() => {
  fm?.stop();
  fm = undefined;
  ltpMock.stop();
  ordMock.stop();
});

function make(over: Partial<FeedManagerDeps> = {}): FeedManager {
  fm = new FeedManager({
    ltpUrl: ltpMock.start(),
    orderUpdateUrl: ordMock.start(),
    apiKey: "k",
    clientCode: "C1",
    session: () => session,
    subscriptions: () => subs,
    orderUpdateBroker: { emitOrderUpdate: (u) => void emitted.push(u) },
    onLtpSource: () => (ltpSources += 1),
    onReconnect: (stream) => reconnects.push(stream),
    onAuthSuspect: (stream) => suspects.push(stream),
    alert: (kind, payload) => alerts.push({ kind, payload }),
    marketOpen: () => market,
    noTickReconnectMs: 80,
    staleAlertMs: 150,
    orderDownAlertMs: 100,
    watchdogIntervalMs: 0, // tests drive watchdogTick()
    subscriptionPollMs: 0,
    feedOptions: { reconnectDelayMs: 10, maxReconnectDelayMs: 40 },
    orderUpdateOptions: { reconnectDelayMs: 10, maxReconnectDelayMs: 40 },
    ...over,
  });
  return fm;
}
const kinds = () => alerts.map((a) => a.kind);

describe("FeedManager — one owner", () => {
  it("ensureLtp creates ONE feed; a second call re-subscribes it instead of opening another", async () => {
    const m = make();
    const f1 = await m.ensureLtp();
    subs = [{ symbol: "RELIANCE", token: "2885" }, { symbol: "TCS", token: "11536" }];
    const f2 = await m.ensureLtp();
    expect(f2).toBe(f1);
    expect(ltpMock.connections.length).toBe(1);
    await waitFor(() => ltpMock.subscriptionFrames().length >= 2);
    expect(ltpMock.subscriptionFrames()[1]!.tokenList).toEqual([{ exchangeType: 1, tokens: ["11536"] }]);
    expect(ltpSources).toBe(1);
  });

  it("applySession hot-swaps BOTH sockets (new tokens, same objects — never a second feed)", async () => {
    const m = make();
    const feed = await m.ensureLtp();
    const client = await m.ensureOrderUpdates();
    session = { jwtToken: "jwt-2", feedToken: "feed-2", generatedAt: new Date().toISOString() };
    await m.applySession(session);
    await waitFor(() => ltpMock.connections.length === 2 && ordMock.connections.length === 2);
    expect(ltpMock.connections[1]!.headers["authorization"]).toBe("jwt-2");
    expect(ordMock.connections[1]!.headers["authorization"]).toBe("Bearer jwt-2");
    expect(await m.ensureLtp()).toBe(feed);
    expect(await m.ensureOrderUpdates()).toBe(client);
    await waitFor(() => ltpMock.open === 1 && ordMock.open === 1);
  });

  it("applySession with no feeds yet (the 08:45 auto-mint) brings both up", async () => {
    const m = make();
    await m.applySession(session!);
    await waitFor(() => ltpMock.connections.length === 1 && ordMock.connections.length === 1);
    expect(m.health().ltp.state).toBe("open");
    expect(m.health().orderUpdates.state).toBe("open");
  });

  it("poller mode: no order-update socket; the order stream counts as ready", async () => {
    const m = make({ usePoller: true });
    await m.applySession(session!);
    await waitFor(() => ltpMock.connections.length === 1);
    expect(ordMock.handshakes).toBe(0);
    expect(m.health().orderUpdates.state).toBe("poller");
    expect(m.orderStreamReady()).toBe(true);
    await expect(m.ensureOrderUpdates()).rejects.toThrow(/poller/);
  });
});

describe("FeedManager — live re-subscribe", () => {
  it("pollSubscriptions applies a changed enabled-symbol set to the live feed (and ignores an unchanged one)", async () => {
    const m = make();
    await m.ensureLtp();
    await waitFor(() => ltpMock.subscriptionFrames().length === 1);
    m.pollSubscriptions();
    await Bun.sleep(20);
    expect(ltpMock.subscriptionFrames().length).toBe(1);
    subs = [{ symbol: "TCS", token: "11536" }];
    m.pollSubscriptions();
    await waitFor(() => ltpMock.subscriptionFrames().length === 3);
    expect(m.health().ltp.subscriptions).toBe(1);
  });
});

describe("FeedManager — no-tick watchdog", () => {
  it("market hours, no tick on any subscribed token for noTickReconnectMs → reconnect + P1 ltp_no_ticks", async () => {
    const m = make();
    await m.ensureLtp();
    await Bun.sleep(100);
    m.watchdogTick();
    await waitFor(() => ltpMock.connections.length === 2);
    expect(kinds()).toContain("ltp_no_ticks");
    expect(m.health().noTickReconnects).toBe(1);
    // The reconnect resets the clock: an immediate second tick does not reconnect again.
    m.watchdogTick();
    await Bun.sleep(20);
    expect(ltpMock.connections.length).toBe(2);
  });

  it("ticking → no reconnect; outside market hours → no reconnect and no alert", async () => {
    const m = make({ noTickReconnectMs: 400, staleAlertMs: 1_000 });
    await m.ensureLtp();
    for (let i = 0; i < 5; i++) {
      ltpMock.emitLtp("2885", 250_000);
      await Bun.sleep(30);
      m.watchdogTick();
    }
    expect(ltpMock.connections.length).toBe(1);
    market = false;
    await Bun.sleep(450);
    m.watchdogTick();
    await Bun.sleep(20);
    expect(ltpMock.connections.length).toBe(1);
    expect(alerts).toEqual([]);
  });

  it("an enabled symbol stale > staleAlertMs → P1 ltp_symbol_stale once per episode (reset by a tick)", async () => {
    subs = [{ symbol: "RELIANCE", token: "2885" }, { symbol: "TCS", token: "11536" }];
    const m = make({ noTickReconnectMs: 10_000 });
    await m.ensureLtp();
    const tickReliance = setInterval(() => ltpMock.emitLtp("2885", 250_000), 20);
    try {
      await Bun.sleep(180);
      m.watchdogTick();
      m.watchdogTick();
      const stale = alerts.filter((a) => a.kind === "ltp_symbol_stale");
      expect(stale.length).toBe(1);
      expect(stale[0]!.payload.symbol).toBe("TCS");
      ltpMock.emitLtp("11536", 400_000);
      await Bun.sleep(20);
      m.watchdogTick();
      await Bun.sleep(180);
      m.watchdogTick();
      expect(alerts.filter((a) => a.kind === "ltp_symbol_stale").length).toBe(2);
    } finally {
      clearInterval(tickReliance);
    }
  });

  it("order-update socket down longer than orderDownAlertMs in market hours → P1 order_updates_down once", async () => {
    const m = make();
    await m.ensureOrderUpdates();
    ordMock.refuse();
    await Bun.sleep(130);
    m.watchdogTick();
    m.watchdogTick();
    expect(kinds().filter((k) => k === "order_updates_down").length).toBe(1);
  });
});

describe("FeedManager — reconnects, auth, health", () => {
  it("an order-update reconnect calls onReconnect('orders') (the supervisor kick catches missed fills)", async () => {
    const m = make();
    await m.ensureOrderUpdates();
    ordMock.dropAll();
    await waitFor(() => reconnects.includes("orders"), 3000);
  });

  it("rejected handshakes are handed to onAuthSuspect with the stream name", async () => {
    const m = make();
    await m.ensureLtp();
    ltpMock.rejectHandshakes = true;
    ltpMock.dropAll();
    await waitFor(() => suspects.includes("ltp"), 3000);
  });

  it("no session valid today → the feeds wait instead of dialing with dead tokens", async () => {
    const m = make();
    await m.ensureLtp();
    session = null;
    ltpMock.dropAll();
    await Bun.sleep(100);
    expect(ltpMock.handshakes).toBe(1);
    expect(m.health().ltp.state).toBe("waiting_session");
  });

  it("health(): per-symbol tick ages, reconnect counts, states; isLtpHealthy by freshness", async () => {
    const m = make();
    await m.ensureLtp();
    await m.ensureOrderUpdates();
    expect(m.isLtpHealthy("RELIANCE", 1000)).toBe(false);
    ltpMock.emitLtp("2885", 250_000);
    await waitFor(() => m.isLtpHealthy("RELIANCE", 1000));
    const h = m.health();
    expect(h.ltp.state).toBe("open");
    expect(h.ltp.symbols.RELIANCE!.tickAgeMs).toBeGreaterThanOrEqual(0);
    expect(h.ltp.reconnects).toBe(0);
    expect(h.orderUpdates.state).toBe("open");
    expect(m.orderStreamReady()).toBe(true);
    expect(m.isLtpHealthy("UNKNOWN", 1000)).toBe(false);
    await Bun.sleep(60);
    expect(m.isLtpHealthy("RELIANCE", 30)).toBe(false);
  });

  it("stop() closes both sockets and no further reconnects happen", async () => {
    const m = make();
    await m.ensureLtp();
    await m.ensureOrderUpdates();
    m.stop();
    await Bun.sleep(80);
    expect(ltpMock.open).toBe(0);
    expect(ordMock.open).toBe(0);
    expect(ltpMock.connections.length).toBe(1);
  });
});

describe("R3a review low — tickless reconnects back off", () => {
  it("a book in a lull: forced no-tick reconnects space out exponentially (not every window); a tick resets it", async () => {
    const m = make({ noTickReconnectMs: 40 });
    await m.ensureLtp();
    const t0 = Date.now();
    while (Date.now() - t0 < 700) {
      m.watchdogTick();
      await Bun.sleep(5);
    }
    // Without backoff ≈ 700/40 ≈ 17 reconnects; with doubling gaps (40, 80, 160, 320 …) at most ~4.
    expect(m.health().noTickReconnects).toBeGreaterThanOrEqual(2);
    expect(m.health().noTickReconnects).toBeLessThanOrEqual(5);
    expect(reconnects.filter((s) => s === "ltp").length).toBeLessThanOrEqual(5);
    // Ticks return → the backoff resets: the next lull reconnects after one window again.
    await waitFor(() => m.health().ltp.state === "open", 2000);
    ltpMock.emitLtp("2885", 250_000);
    await waitFor(() => m.isLtpHealthy("RELIANCE", 1000));
    m.watchdogTick();
    const before = m.health().noTickReconnects;
    await Bun.sleep(60);
    m.watchdogTick();
    expect(m.health().noTickReconnects).toBe(before + 1);
  });
});

describe("F-1 (T1) — no false alarm at the open: staleness counts from the market-open instant", () => {
  // These two run on a FAKE clock (bun:test setSystemTime: Date.now() — which the watchdog, the feed
  // and the order-update client all read — returns exactly what the test sets). The watchdog is
  // stepped in 5 ms steps of fake time, so "before the window" and "after it" are exact instants,
  // not 20 ms of real-time margin a loaded machine can eat (the real-clock version flaked 1 in 46
  // under 6 concurrent sims + 8 test workers). Real timers still run: the sockets are real.
  const T0 = Date.parse("2026-12-01T09:14:59.800+05:30"); // the open ("09:15:00") is T0 + 200
  const at = (t: number): void => {
    setSystemTime(t);
  };
  /** Wait on REAL time (the repo's waitFor times out on Date.now(), which is frozen here). */
  const waitReal = async (pred: () => boolean, ms = 2000): Promise<void> => {
    const end = performance.now() + ms;
    while (!pred()) {
      if (performance.now() > end) throw new Error("waitReal: timed out");
      await Bun.sleep(5);
    }
  };

  it("ticks until the pre-open ends, then a lull: no P1 / reconnect before open + FEED_NO_TICK_RECONNECT_MS; a dead feed after the open alarms on time", async () => {
    at(T0);
    try {
      const openAt = T0 + 200; // "09:15:00"; the pre-open ticks stop well before it ("09:08")
      const m = make({
        marketOpen: () => Date.now() >= openAt,
        marketOpenAt: () => openAt,
        noTickReconnectMs: 120,
        staleAlertMs: 160,
      });
      await m.ensureLtp();
      ltpMock.emitLtp("2885", 250_000);
      await waitReal(() => m.isLtpHealthy("RELIANCE", 1000));
      // Watch through the pre-open and the first 100 ms of the market (< the 120 ms window).
      for (let t = T0; t < openAt + 100; t += 5) {
        at(t);
        m.watchdogTick();
      }
      expect(alerts).toEqual([]);
      expect(ltpMock.connections.length).toBe(1);
      // Still no tick: now it is a dead feed in market hours → alarms (and reconnects) on time. A
      // forced reconnect completes (real I/O) while the fake clock stands still, as the real-clock
      // version let it complete between its 5 ms ticks.
      for (let t = openAt + 100; t < openAt + 400; t += 5) {
        at(t);
        m.watchdogTick();
        if (m.health().ltp.state !== "open") await waitReal(() => m.health().ltp.state === "open");
      }
      expect(kinds()).toContain("ltp_no_ticks");
      expect(kinds()).toContain("ltp_symbol_stale");
      // on time: counted from the open (not from the last pre-open tick), the first step past each window
      expect(alerts.find((a) => a.kind === "ltp_no_ticks")!.payload.ms).toBe(125);
      expect(alerts.find((a) => a.kind === "ltp_symbol_stale")!.payload.ms).toBe(165);
      await waitReal(() => ltpMock.connections.length >= 2);
      expect(ltpMock.connections.length).toBeGreaterThanOrEqual(2);
    } finally {
      setSystemTime(); // the real clock again
    }
  });

  it("an order-update socket down since before the open → order_updates_down only once it has been down orderDownAlertMs INTO the market", async () => {
    at(T0);
    try {
      const openAt = T0 + 200;
      const m = make({ marketOpen: () => Date.now() >= openAt, marketOpenAt: () => openAt, orderDownAlertMs: 120 });
      await m.ensureOrderUpdates();
      ordMock.refuse(); // down from "08:50"
      await waitReal(() => (m.health().orderUpdates as { downSince?: number | null }).downSince != null);
      for (let t = T0; t < openAt + 80; t += 5) {
        at(t);
        m.watchdogTick();
      }
      expect(kinds()).not.toContain("order_updates_down");
      for (let t = openAt + 80; t < openAt + 300; t += 5) {
        at(t);
        m.watchdogTick();
      }
      expect(kinds().filter((k) => k === "order_updates_down")).toHaveLength(1);
      expect(alerts.find((a) => a.kind === "order_updates_down")!.payload.ms).toBe(125); // from the open, on time
    } finally {
      setSystemTime();
    }
  });

  it("a market-open instant in the FUTURE (a test override of marketOpen) is ignored — the feed still alarms", async () => {
    const m = make({ marketOpenAt: () => Date.now() + 3_600_000 });
    await m.ensureLtp();
    await Bun.sleep(100);
    m.watchdogTick();
    await waitFor(() => ltpMock.connections.length === 2);
    expect(kinds()).toContain("ltp_no_ticks");
  });
});
