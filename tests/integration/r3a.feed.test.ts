// Wave 2 R3a — LtpFeed hardening (audit 05 R17): jittered exponential backoff, the cache keyed by
// exchangeType:token (NSE and NFO tokens can collide), live (un)subscribe, a token hot-swap that
// keeps the warm cache, half-open detection (no inbound frame / pong), handshake-rejection
// classification (auth suspect → SessionManager), and no reconnecting with a dead session.

import { describe, it, expect, beforeEach, afterEach } from "bun:test";
import { LtpFeed, type LtpFeedDeps } from "../../src/broker/feed.ts";
import { MockAngelWs, startBlackholeWs, waitFor } from "../helpers/mockAngelWs.ts";

let mock: MockAngelWs;
let url: string;
let feed: LtpFeed | undefined;

beforeEach(() => {
  mock = new MockAngelWs();
  url = mock.start();
});
afterEach(() => {
  feed?.close();
  feed = undefined;
  mock.stop();
});

function make(over: Partial<LtpFeedDeps> = {}): LtpFeed {
  feed = new LtpFeed({
    url,
    jwtToken: "jwt-1",
    apiKey: "k",
    clientCode: "C1",
    feedToken: "feed-1",
    subscriptions: [{ symbol: "RELIANCE", token: "2885" }],
    reconnectDelayMs: 20,
    maxReconnectDelayMs: 80,
    ...over,
  });
  return feed;
}
const ltpOr = (f: LtpFeed, s: string): number | null => {
  try {
    return f.getLtp(s);
  } catch {
    return null;
  }
};

describe("LtpFeed — cache keyed by exchangeType:token", () => {
  it("an NSE and an NFO instrument with the SAME token never collide; subscribe groups tokens by exchange", async () => {
    const f = make({
      subscriptions: [
        { symbol: "RELIANCE", token: "2885" },
        { symbol: "NIFTY26DECFUT", token: "2885", exchangeType: 2 },
      ],
    });
    await f.connect();
    await waitFor(() => mock.subscriptionFrames().length >= 1);
    const lists = mock.subscriptionFrames()[0]!.tokenList;
    expect(lists).toContainEqual({ exchangeType: 1, tokens: ["2885"] });
    expect(lists).toContainEqual({ exchangeType: 2, tokens: ["2885"] });
    mock.emitLtp("2885", 250_000, 1);
    mock.emitLtp("2885", 2_400_000, 2);
    await waitFor(() => ltpOr(f, "RELIANCE") !== null && ltpOr(f, "NIFTY26DECFUT") !== null);
    expect(f.getLtp("RELIANCE")).toBe(2500);
    expect(f.getLtp("NIFTY26DECFUT")).toBe(24000);
    expect(f.getLtpByKey(2, "2885")).toBe(24000);
  });

  it("a tick for an unsubscribed exchange:token pair is ignored", async () => {
    const f = make();
    await f.connect();
    mock.emitLtp("2885", 100, 2); // same token, other exchange
    await Bun.sleep(30);
    expect(ltpOr(f, "RELIANCE")).toBeNull();
  });
});

describe("LtpFeed — live (un)subscribe", () => {
  it("setSubscriptions sends only the diff on the open socket; a removed symbol stops resolving", async () => {
    const f = make();
    await f.connect();
    await waitFor(() => mock.subscriptionFrames().length >= 1);
    mock.emitLtp("2885", 250_000);
    await waitFor(() => ltpOr(f, "RELIANCE") !== null);

    f.setSubscriptions([{ symbol: "TCS", token: "11536" }]);
    await waitFor(() => mock.subscriptionFrames().length >= 3);
    const [, a, b] = mock.subscriptionFrames();
    const unsub = [a, b].find((x) => x!.action === 0)!;
    const sub = [a, b].find((x) => x!.action === 1)!;
    expect(unsub.tokenList).toEqual([{ exchangeType: 1, tokens: ["2885"] }]);
    expect(sub.tokenList).toEqual([{ exchangeType: 1, tokens: ["11536"] }]);
    expect(ltpOr(f, "RELIANCE")).toBeNull();
    mock.emitLtp("11536", 400_000);
    await waitFor(() => ltpOr(f, "TCS") === 4000);
    expect(f.subscriptions().map((s) => s.symbol)).toEqual(["TCS"]);
  });

  it("an unchanged set sends nothing; a reconnect re-subscribes the CURRENT set", async () => {
    const f = make();
    await f.connect();
    await waitFor(() => mock.subscriptionFrames().length >= 1);
    f.setSubscriptions([{ symbol: "RELIANCE", token: "2885" }]);
    f.setSubscriptions([{ symbol: "RELIANCE", token: "2885" }, { symbol: "TCS", token: "11536" }]);
    await waitFor(() => mock.subscriptionFrames().length >= 2);
    await Bun.sleep(20);
    expect(mock.subscriptionFrames().length).toBe(2);
    mock.dropAll();
    await waitFor(() => mock.subscriptionFrames().length >= 3, 3000);
    expect(mock.subscriptionFrames()[2]!.tokenList).toEqual([{ exchangeType: 1, tokens: ["2885", "11536"] }]);
  });
});

describe("LtpFeed — token hot-swap", () => {
  it("updateAuth reconnects at once with the new jwt/feed token, keeps the warm cache, fires onReconnect", async () => {
    let reconnects = 0;
    const f = make({ onReconnect: () => (reconnects += 1) });
    await f.connect();
    mock.emitLtp("2885", 250_000);
    await waitFor(() => ltpOr(f, "RELIANCE") !== null);
    f.updateAuth({ jwtToken: "jwt-2", feedToken: "feed-2" });
    await waitFor(() => mock.connections.length >= 2);
    expect(mock.connections[1]!.headers["authorization"]).toBe("jwt-2");
    expect(mock.connections[1]!.headers["x-feed-token"]).toBe("feed-2");
    expect(f.getLtp("RELIANCE")).toBe(2500); // the cache survived the swap
    await waitFor(() => reconnects === 1);
    expect(f.health().state).toBe("open");
  });

  it("updateAuth with the SAME tokens is a no-op (no reconnect)", async () => {
    const f = make();
    await f.connect();
    f.updateAuth({ jwtToken: "jwt-1", feedToken: "feed-1" });
    await Bun.sleep(40);
    expect(mock.connections.length).toBe(1);
  });
});

describe("LtpFeed — backoff and classification", () => {
  it("reconnect delays grow exponentially up to the cap while the server refuses connections", async () => {
    const f = make({ random: () => 1 });
    await f.connect();
    mock.refuse();
    await waitFor(() => f.health().reconnectAttempts >= 4, 3000);
    expect(f.health().delays.slice(0, 4)).toEqual([20, 40, 80, 80]);
    expect(f.health().authSuspect).toBe(false);
    url = mock.start(); // same port: it comes back
    await waitFor(() => f.health().state === "open", 3000);
    expect(f.health().reconnects).toBeGreaterThanOrEqual(1);
  });

  it("handshakes REJECTED (HTTP 401) twice in a row → onAuthSuspect once; a network failure never is", async () => {
    const suspects: string[] = [];
    const f = make({ onAuthSuspect: (why) => suspects.push(why) });
    await f.connect();
    mock.rejectHandshakes = true;
    mock.dropAll();
    await waitFor(() => suspects.length === 1, 3000);
    await Bun.sleep(150);
    expect(suspects.length).toBe(1);
    expect(f.health().authSuspect).toBe(true);
    mock.rejectHandshakes = false;
    await waitFor(() => f.health().state === "open", 3000);
    expect(f.health().authSuspect).toBe(false);
  });

  it("canConnect=false (no session valid today) → no reconnect attempts at all; updateAuth resumes", async () => {
    let allowed = true;
    const f = make({ canConnect: () => allowed });
    await f.connect();
    allowed = false;
    mock.dropAll();
    await Bun.sleep(150);
    expect(mock.handshakes).toBe(1);
    expect(f.health().state).toBe("waiting_session");
    allowed = true;
    f.updateAuth({ jwtToken: "jwt-2", feedToken: "feed-2" });
    await waitFor(() => f.health().state === "open", 3000);
    expect(mock.connections.at(-1)!.headers["authorization"]).toBe("jwt-2");
  });
});

describe("LtpFeed — half-open socket", () => {
  it("no inbound frame (no tick, no pong) within livenessTimeoutMs → terminate and reconnect", async () => {
    const hole = await startBlackholeWs();
    try {
      const f = make({ url: hole.url, pingIntervalMs: 20, livenessTimeoutMs: 80 });
      await f.connect();
      await waitFor(() => hole.accepted() >= 2, 3000, "a reconnect after the liveness timeout");
      expect(f.health().halfOpenDetections).toBeGreaterThanOrEqual(1);
    } finally {
      feed?.close();
      hole.stop();
    }
  });

  it("a live server answering the keepalive keeps the socket (no churn on a quiet feed)", async () => {
    const f = make({ pingIntervalMs: 20, livenessTimeoutMs: 80 });
    await f.connect();
    await Bun.sleep(300);
    expect(mock.connections.length).toBe(1);
    expect(f.health().halfOpenDetections).toBe(0);
    expect(mock.pings).toBeGreaterThan(3);
  });

  it("reconnectNow (the no-tick watchdog) forces a fresh connection", async () => {
    const f = make();
    await f.connect();
    f.reconnectNow("no_ticks");
    await waitFor(() => mock.connections.length >= 2);
    await waitFor(() => f.health().state === "open");
    expect(f.health().lastReconnectReason).toBe("no_ticks");
  });
});

describe("LtpFeed — tick ages", () => {
  it("lastTickAt per symbol and the newest tick across all subscriptions", async () => {
    const f = make({ subscriptions: [{ symbol: "RELIANCE", token: "2885" }, { symbol: "TCS", token: "11536" }] });
    await f.connect();
    expect(f.lastTickAt("RELIANCE")).toBeUndefined();
    mock.emitLtp("2885", 250_000);
    await waitFor(() => f.lastTickAt("RELIANCE") !== undefined);
    expect(f.lastTickAt("TCS")).toBeUndefined();
    expect(f.health().lastTickAt).toBe(f.lastTickAt("RELIANCE")!);
  });
});

describe("LtpFeed — canConnect fails closed", () => {
  it("a canConnect hook that throws (the DB closed during shutdown) means no reconnect, never an unhandled error", async () => {
    let broken = false;
    const f = make({
      canConnect: () => {
        if (broken) throw new Error("Cannot use a closed database");
        return true;
      },
    });
    await f.connect();
    broken = true;
    mock.dropAll();
    await Bun.sleep(100);
    expect(mock.handshakes).toBe(1);
    expect(f.health().state).toBe("waiting_session");
  });
});
