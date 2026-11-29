// Wave 2 R3a — the production wiring (bootstrap.wireApp): the SessionManager owns minting (manual
// route included), the FeedManager owns the sockets (a second login hot-swaps, never a second feed —
// R09-C), a REST session error re-mints once and the feeds follow, the live readiness needs the
// feeds, and /api/metrics carries the health picture.

import { describe, it, expect, beforeEach, afterEach } from "bun:test";
import { wireApp, type WiredApp, type WireConfig } from "../../src/bootstrap.ts";
import { buildResolver } from "../../src/broker/instruments.ts";
import { angelSessionRepo, dayStateRepo, symbolsRepo, settingsRepo } from "../../src/store/repositories.ts";
import { MockSmartApi } from "../helpers/mockSmartApi.ts";
import { MockAngelWs, waitFor } from "../helpers/mockAngelWs.ts";

const RESOLVER = buildResolver([{ token: "2885", symbol: "RELIANCE-EQ", name: "RELIANCE", exch_seg: "NSE", tick_size: "5.000000" }]);
const PASSWORD = "pw";
let api: MockSmartApi;
let ltp: MockAngelWs;
let ord: MockAngelWs;
let wired: WiredApp;
let cookie: string;

beforeEach(() => {
  api = new MockSmartApi();
  ltp = new MockAngelWs();
  ord = new MockAngelWs();
});
afterEach(() => {
  wired?.feedManager.stop();
  wired?.tracer.stop();
  api.stop();
  ltp.stop();
  ord.stop();
});

async function build(over: Partial<WireConfig> = {}): Promise<WiredApp> {
  const restBaseUrl = api.start();
  wired = wireApp({
    dbPath: ":memory:",
    auth: { password: PASSWORD, sessionSecret: "s".repeat(32) },
    angel: { apiKey: "k", clientCode: "C1", mpin: "1", totpSecret: "JBSWY3DPEHPK3PXP", restBaseUrl, wsUrl: ltp.start() },
    resolver: RESOLVER,
    orderUpdates: { url: ord.start() },
    rest: { readMinIntervalMs: 0 },
    feeds: { feedOptions: { reconnectDelayMs: 10, maxReconnectDelayMs: 40 }, orderUpdateOptions: { reconnectDelayMs: 10, maxReconnectDelayMs: 40 }, watchdogIntervalMs: 0, subscriptionPollMs: 0 },
    ...over,
  });
  symbolsRepo.upsert(wired.db, { symbol: "RELIANCE", enabled: true, product: "MIS", qty: 1, slPct: 1, targetPct: 2, bandLowerPct: 0, bandUpperPct: 50 });
  const res = await wired.app.fetch(new Request("http://x/api/login", { method: "POST", body: JSON.stringify({ password: PASSWORD }) }));
  cookie = res.headers.get("set-cookie")!.split(";")[0]!;
  return wired;
}
const login = () => wired.app.fetch(new Request("http://x/api/session", { method: "POST", headers: { cookie } }));

describe("R3a wiring — one owner of the session and the sockets", () => {
  it("a SECOND Generate Session hot-swaps the same feed and order client (never two sockets)", async () => {
    await build();
    expect((await login()).status).toBe(200);
    await waitFor(() => ltp.open === 1 && ord.open === 1);
    const feed = wired.feedManager.ltpFeed();
    expect((await login()).status).toBe(200);
    await waitFor(() => ltp.connections.length === 2 && ord.connections.length === 2);
    await waitFor(() => ltp.open === 1 && ord.open === 1);
    expect(wired.feedManager.ltpFeed()).toBe(feed);
    expect(ltp.connections[1]!.headers["authorization"]).toBe("mock-jwt-2");
    expect(ord.connections[1]!.headers["authorization"]).toBe("Bearer mock-jwt-2");
  });

  it("the manual route mints through the SessionManager (stamped, valid today) and never confirms capital", async () => {
    await build();
    await login();
    expect(wired.sessionManager.isValidToday()).toBe(true);
    const today = new Date(Date.now() + 5.5 * 3600_000).toISOString().slice(0, 10);
    expect(dayStateRepo.get(wired.db, today)?.capitalConfirmed ?? false).toBe(false);
  });

  it("a REST session error mid-day → ONE re-mint, the retry-safe read succeeds, both sockets swap tokens", async () => {
    await build({ session: { remint: { cooldownMs: 0 } } });
    api.checkAuth = true;
    ltp.authorize = (h) => h["authorization"] === api.currentJwt;
    ord.authorize = (h) => h["authorization"] === `Bearer ${api.currentJwt}`;
    await login();
    await waitFor(() => ltp.open === 1 && ord.open === 1);
    api.expireSession();
    const [a, b] = await Promise.all([wired.live.listOrders(), wired.live.listOrders()]);
    expect(a).toEqual([]);
    expect(b).toEqual([]);
    expect(api.logins).toBe(2); // the morning login + ONE re-mint
    await waitFor(() => ltp.connections.at(-1)?.headers["authorization"] === "mock-jwt-2" && ord.connections.at(-1)?.headers["authorization"] === "Bearer mock-jwt-2", 3000);
    expect(wired.sessionManager.status().remintsToday).toBe(1);
  });

  it("an earlier-day session row: REST calls carry no dead token and the feeds are not dialed", async () => {
    await build();
    angelSessionRepo.set(wired.db, { jwtToken: "yesterday", feedToken: "f", generatedAt: new Date(Date.now() - 2 * 86_400_000).toISOString() });
    await wired.live.listOrders().catch(() => {});
    expect(api.hits.at(-1)!.path).toMatch(/getOrderBook/);
    await expect(wired.connectLtpFeed([{ symbol: "RELIANCE", token: "2885" }])).rejects.toThrow(/session/);
    expect(ltp.handshakes).toBe(0);
  });
});

describe("R3a wiring — live readiness needs the feeds (feeds.liveReadiness)", () => {
  it("not ready: order stream down → then ltp_unhealthy for a symbol without a fresh tick → then ready", async () => {
    await build({ feeds: { liveReadiness: true, liveFreshTickMs: 5_000, watchdogIntervalMs: 0, subscriptionPollMs: 0 }, orderUpdates: { url: ord.start() } });
    settingsRepo.update(wired.db, { globalPaperMode: false });
    angelSessionRepo.set(wired.db, { jwtToken: "j", feedToken: "f", generatedAt: new Date().toISOString() });
    expect(await wired.ensureLiveEntriesReady("RELIANCE")).toEqual({ ready: false, reason: "order_stream_down" });
    await wired.startOrderUpdates();
    expect(await wired.ensureLiveEntriesReady("RELIANCE")).toEqual({ ready: false, reason: "ltp_unhealthy" });
    await wired.connectLtpFeed([{ symbol: "RELIANCE", token: "2885" }]);
    ltp.emitLtp("2885", 250_000);
    await waitFor(() => wired.feedManager.isLtpHealthy("RELIANCE", 5_000));
    expect(await wired.ensureLiveEntriesReady("RELIANCE")).toEqual({ ready: true });
  });

  it("poller mode: the order stream counts as ready", async () => {
    await build({ feeds: { liveReadiness: true, watchdogIntervalMs: 0, subscriptionPollMs: 0 }, orderUpdates: { url: ord.start(), useOrderPoller: true } });
    angelSessionRepo.set(wired.db, { jwtToken: "j", feedToken: "f", generatedAt: new Date().toISOString() });
    expect(await wired.ensureLiveEntriesReady()).toEqual({ ready: true });
  });
});

describe("R3a wiring — /api/metrics health", () => {
  it("reports the session, the LTP feed (per-symbol tick age) and the order-update stream", async () => {
    await build();
    await login();
    await waitFor(() => ltp.open === 1 && ord.open === 1);
    ltp.emitLtp("2885", 250_000);
    await waitFor(() => wired.feedManager.isLtpHealthy("RELIANCE", 5_000));
    const res = await wired.app.fetch(new Request("http://x/api/metrics", { headers: { cookie } }));
    const m = (await res.json()) as { health: { session: { state: string }; feeds: { ltp: { state: string; symbols: Record<string, { tickAgeMs: number }> }; orderUpdates: { state: string } } } };
    expect(m.health.session.state).toBe("valid");
    expect(m.health.feeds.ltp.state).toBe("open");
    expect(m.health.feeds.ltp.symbols.RELIANCE!.tickAgeMs).toBeGreaterThanOrEqual(0);
    expect(m.health.feeds.orderUpdates.state).toBe("open");
  });
});

describe("R3a wiring — readiness while the session is being re-minted", () => {
  it("a failed re-mint → live entries are held 'session_reminting' (never sent with a dead token)", async () => {
    await build({ session: { remint: { cooldownMs: 0 }, retry: { baseMs: 60_000, capMs: 60_000 } } });
    api.checkAuth = true;
    await login();
    api.expireSession();
    api.failNextLogins(1);
    await wired.live.listOrders().catch(() => {});
    expect(await wired.ensureLiveEntriesReady("RELIANCE")).toEqual({ ready: false, reason: "session_reminting" });
  });
});
