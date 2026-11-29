// R3a review H1 — a mint can never hang: the socket swap runs detached from the mint, both clients
// have a handshake timeout, the LtpFeed's first-connect promise is settled by ANY later open (or a
// close / timeout), and a mint in flight too long raises P1 session_mint_stuck.

import { describe, it, expect, afterEach } from "bun:test";
import { LtpFeed } from "../../src/broker/feed.ts";
import { WSOrderUpdates } from "../../src/broker/orderUpdates.ts";
import { SessionManager } from "../../src/broker/sessionManager.ts";
import { FeedManager } from "../../src/broker/feedManager.ts";
import { openDb } from "../../src/store/db.ts";
import { settingsRepo } from "../../src/store/repositories.ts";
import { MockAngelWs, waitFor } from "../helpers/mockAngelWs.ts";

/** A TCP listener that accepts and never answers the upgrade. */
function silentListener() {
  return Bun.listen({ hostname: "127.0.0.1", port: 0, socket: { data() {}, open() {} } });
}
const cleanups: (() => void)[] = [];
afterEach(() => {
  while (cleanups.length) cleanups.pop()!();
});
const settle = <T,>(p: Promise<T>, ms: number) =>
  Promise.race([p.then(() => "resolved", () => "rejected"), Bun.sleep(ms).then(() => "pending")]);

describe("H1 — handshake timeouts", () => {
  it("LtpFeed: an upgrade the server never answers → connect() rejects after handshakeTimeoutMs; the feed keeps retrying", async () => {
    const srv = silentListener();
    const f = new LtpFeed({ url: `ws://127.0.0.1:${srv.port}/`, jwtToken: "j", apiKey: "k", clientCode: "c", feedToken: "f", subscriptions: [], handshakeTimeoutMs: 100, reconnectDelayMs: 20, maxReconnectDelayMs: 40 });
    cleanups.push(() => (f.close(), srv.stop(true)));
    const t0 = performance.now();
    expect(await settle(f.connect(), 2000)).toBe("rejected");
    expect(performance.now() - t0).toBeLessThan(1500);
    expect(f.health().lastError).toMatch(/handshake timeout/);
    await waitFor(() => f.health().reconnectAttempts >= 2, 2000);
  });

  it("WSOrderUpdates: the same — start() rejects after handshakeTimeoutMs", async () => {
    const srv = silentListener();
    const c = new WSOrderUpdates({ url: `ws://127.0.0.1:${srv.port}/`, broker: { emitOrderUpdate() {} }, jwtToken: "j", apiKey: "k", clientCode: "c", feedToken: "f", handshakeTimeoutMs: 100, reconnectDelayMs: 20, maxReconnectDelayMs: 40 });
    cleanups.push(() => (c.stop(), srv.stop(true)));
    expect(await settle(c.start(), 2000)).toBe("rejected");
    expect(c.health().lastError).toMatch(/handshake timeout/);
  });
});

describe("H1 — the first-connect promise always settles", () => {
  it("updateAuth during the FIRST connect: connect() settles when the replacement socket opens (c.test)", async () => {
    let n = 0;
    const srv = Bun.serve({
      port: 0,
      hostname: "127.0.0.1",
      fetch(req, s) {
        n++;
        if (n === 1) return new Promise<Response>(() => {});
        if (s.upgrade(req)) return undefined;
        return new Response("x", { status: 400 });
      },
      websocket: { message() {} },
    });
    const f = new LtpFeed({ url: `ws://127.0.0.1:${srv.port}/`, jwtToken: "j", apiKey: "k", clientCode: "c", feedToken: "f", subscriptions: [] });
    cleanups.push(() => (f.close(), srv.stop(true)));
    const p = f.connect();
    await Bun.sleep(100);
    f.updateAuth({ jwtToken: "j2", feedToken: "f2" });
    expect(await settle(p, 2000)).toBe("resolved");
    expect(f.health().state).toBe("open");
  });

  it("close() during the first connect rejects connect() (never a forever-pending promise)", async () => {
    const srv = silentListener();
    const f = new LtpFeed({ url: `ws://127.0.0.1:${srv.port}/`, jwtToken: "j", apiKey: "k", clientCode: "c", feedToken: "f", subscriptions: [] });
    cleanups.push(() => srv.stop(true));
    const p = f.connect();
    await Bun.sleep(50);
    f.close();
    expect(await settle(p, 1000)).toBe("rejected");
  });

  it("WSOrderUpdates: stop() during start() rejects it", async () => {
    const srv = silentListener();
    const c = new WSOrderUpdates({ url: `ws://127.0.0.1:${srv.port}/`, broker: { emitOrderUpdate() {} }, jwtToken: "j", apiKey: "k", clientCode: "c", feedToken: "f" });
    cleanups.push(() => srv.stop(true));
    const p = c.start();
    await Bun.sleep(50);
    c.stop();
    expect(await settle(p, 1000)).toBe("rejected");
  });
});

describe("H1 — the mint never waits on the sockets", () => {
  it("a mint resolves (and the session is usable) even though the socket swap never completes (a.test H2)", async () => {
    const srv = silentListener();
    const db = openDb(":memory:");
    settingsRepo.ensureDefault(db);
    let sm!: SessionManager;
    const fm = new FeedManager({
      ltpUrl: `ws://127.0.0.1:${srv.port}/`,
      orderUpdateUrl: `ws://127.0.0.1:${srv.port}/o`,
      apiKey: "k",
      clientCode: "c",
      session: () => sm.current(),
      subscriptions: () => [{ symbol: "A", token: "1" }],
      orderUpdateBroker: { emitOrderUpdate() {} },
    });
    sm = new SessionManager({ db, login: async () => ({ jwtToken: "j1", feedToken: "f1", generatedAt: "" }), onSession: (s) => fm.applySession(s) });
    cleanups.push(() => (fm.stop(), srv.stop(true), db.close()));
    expect(await settle(sm.mint("manual"), 1000)).toBe("resolved");
    expect(sm.isUsable()).toBe(true);
    expect(sm.status().state).toBe("valid");
  });

  it("a second ensureLtp while the first connect hangs is bounded too (the handshake timeout), never stuck", async () => {
    const srv = silentListener();
    let sm!: SessionManager;
    const db = openDb(":memory:");
    settingsRepo.ensureDefault(db);
    const fm = new FeedManager({
      ltpUrl: `ws://127.0.0.1:${srv.port}/`,
      apiKey: "k",
      clientCode: "c",
      session: () => sm.current(),
      subscriptions: () => [{ symbol: "A", token: "1" }],
      orderUpdateBroker: { emitOrderUpdate() {} },
      feedOptions: { handshakeTimeoutMs: 150 },
    });
    sm = new SessionManager({ db, login: async () => ({ jwtToken: "j1", feedToken: "f1", generatedAt: "" }) });
    cleanups.push(() => (fm.stop(), srv.stop(true), db.close()));
    await sm.mint("manual");
    const a = fm.ensureLtp();
    const b = fm.ensureLtp();
    expect(await settle(a, 2000)).toBe("rejected");
    expect(await settle(b, 2000)).toBe("rejected");
  });

  it("P1 session_mint_stuck when a login stays in flight longer than mintStuckMs (once)", async () => {
    const db = openDb(":memory:");
    settingsRepo.ensureDefault(db);
    let clock = new Date("2026-11-30T05:00:00.000Z");
    const alerts: string[] = [];
    const sm = new SessionManager({ db, now: () => clock, login: () => new Promise(() => {}), alert: (k) => alerts.push(k), mintStuckMs: 30_000 });
    cleanups.push(() => db.close());
    void sm.mint("manual");
    await sm.tick();
    expect(alerts).toEqual([]);
    clock = new Date(clock.getTime() + 31_000);
    await sm.tick();
    await sm.tick();
    expect(alerts).toEqual(["session_mint_stuck"]);
  });
});

describe("H1 — the mock sanity (a normal server still connects quickly)", () => {
  it("a normal handshake is unaffected by the timeout", async () => {
    const mock = new MockAngelWs();
    const url = mock.start();
    const f = new LtpFeed({ url, jwtToken: "j", apiKey: "k", clientCode: "c", feedToken: "f", subscriptions: [], handshakeTimeoutMs: 100 });
    cleanups.push(() => (f.close(), mock.stop()));
    await f.connect();
    await Bun.sleep(150);
    expect(f.health().state).toBe("open");
  });
});
