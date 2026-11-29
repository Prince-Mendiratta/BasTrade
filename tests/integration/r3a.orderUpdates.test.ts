// Wave 2 R3a — WSOrderUpdates hardening (audit 05 R18, §4.4): jittered backoff, a client keepalive
// so a quiet feed does not churn every 30 s, half-open detection, a token hot-swap (updateAuth),
// handshake-rejection → onAuthSuspect, no dialing without a session, and health().

import { describe, it, expect, beforeEach, afterEach } from "bun:test";
import { WSOrderUpdates, type WSOrderUpdatesDeps } from "../../src/broker/orderUpdates.ts";
import type { OrderUpdate } from "../../src/broker/types.ts";
import { MockAngelWs, startBlackholeWs, waitFor } from "../helpers/mockAngelWs.ts";

let mock: MockAngelWs;
let url: string;
let client: WSOrderUpdates | undefined;
let emitted: OrderUpdate[];

beforeEach(() => {
  mock = new MockAngelWs();
  url = mock.start();
  emitted = [];
});
afterEach(() => {
  client?.stop();
  client = undefined;
  mock.stop();
});

function make(over: Partial<WSOrderUpdatesDeps> = {}): WSOrderUpdates {
  client = new WSOrderUpdates({
    url,
    broker: { emitOrderUpdate: (u) => void emitted.push(u) },
    jwtToken: "jwt-1",
    apiKey: "k",
    clientCode: "C1",
    feedToken: "feed-1",
    reconnectDelayMs: 20,
    maxReconnectDelayMs: 80,
    ...over,
  });
  return client;
}

describe("WSOrderUpdates — R3a", () => {
  it("sends a keepalive; a server answering it keeps the socket open on a quiet feed (no 30 s churn)", async () => {
    const c = make({ pingIntervalMs: 20, staleTimeoutMs: 80 });
    await c.start();
    await Bun.sleep(300);
    expect(mock.pings).toBeGreaterThan(3);
    expect(mock.connections.length).toBe(1);
    expect(c.health().state).toBe("open");
  });

  it("half-open (nothing comes back) → reconnect after the stale window", async () => {
    const hole = await startBlackholeWs();
    try {
      const c = make({ url: hole.url, pingIntervalMs: 20, staleTimeoutMs: 80 });
      await c.start();
      await waitFor(() => hole.accepted() >= 2, 3000, "a reconnect");
      expect(c.health().staleReconnects).toBeGreaterThanOrEqual(1);
    } finally {
      client?.stop();
      hole.stop();
    }
  });

  it("updateAuth reconnects at once with the new tokens and fires onReconnect (the supervisor catch-up)", async () => {
    let kicks = 0;
    const c = make({ onReconnect: () => (kicks += 1) });
    await c.start();
    c.updateAuth({ jwtToken: "jwt-2", feedToken: "feed-2" });
    await waitFor(() => mock.connections.length >= 2);
    expect(mock.connections[1]!.headers["authorization"]).toBe("Bearer jwt-2");
    expect(mock.connections[1]!.headers["x-feed-token"]).toBe("feed-2");
    await waitFor(() => kicks === 1);
    // Updates keep flowing on the new socket.
    mock.emitJson({ orderid: "o-1", status: "complete", averageprice: "10", filledshares: "1" });
    await waitFor(() => emitted.length === 1);
  });

  it("updateAuth with the same tokens is a no-op", async () => {
    const c = make();
    await c.start();
    c.updateAuth({ jwtToken: "jwt-1", feedToken: "feed-1" });
    await Bun.sleep(40);
    expect(mock.connections.length).toBe(1);
  });

  it("a dropped socket reconnects with jittered, capped backoff and kicks the supervisor", async () => {
    let kicks = 0;
    const c = make({ random: () => 1, onReconnect: () => (kicks += 1) });
    await c.start();
    mock.refuse();
    await waitFor(() => c.health().reconnectAttempts >= 4, 3000);
    expect(c.health().delays.slice(0, 4)).toEqual([20, 40, 80, 80]);
    url = mock.start();
    await waitFor(() => kicks === 1, 3000);
    expect(c.health().reconnects).toBe(1);
  });

  it("rejected handshakes twice in a row → onAuthSuspect once", async () => {
    const suspects: string[] = [];
    const c = make({ onAuthSuspect: (w) => suspects.push(w) });
    await c.start();
    mock.rejectHandshakes = true;
    mock.dropAll();
    await waitFor(() => suspects.length === 1, 3000);
    await Bun.sleep(150);
    expect(suspects.length).toBe(1);
    expect(c.health().authSuspect).toBe(true);
  });

  it("canConnect=false → it does not dial; updateAuth resumes", async () => {
    let allowed = true;
    const c = make({ canConnect: () => allowed });
    await c.start();
    allowed = false;
    mock.dropAll();
    await Bun.sleep(150);
    expect(mock.handshakes).toBe(1);
    expect(c.health().state).toBe("waiting_session");
    allowed = true;
    c.updateAuth({ jwtToken: "jwt-2", feedToken: "feed-2" });
    await waitFor(() => c.health().state === "open", 3000);
  });

  it("health() reports the last message time", async () => {
    const c = make();
    await c.start();
    expect(c.health().lastMessageAt).toBeNull();
    mock.emitJson({ "status-code": "200", "order-status": "AB00", orderData: {} });
    await waitFor(() => c.health().lastMessageAt !== null);
  });
});
