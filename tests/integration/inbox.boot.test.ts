// Wave 2 R2 review M2 + L4 — boot readiness is visible, and a login during boot is refused.
//   • GET /health reports `ready` (the alert worker has started). The HTTP status stays 200 so
//     Caddy keeps routing — alerts must be ACCEPTED into the inbox during boot (that is the point
//     of listen-first); monitors read `ready`.
//   • POST /api/session answers 503 "booting" until the instrument master is loaded, so a login
//     during boot cannot open a zero-subscription LTP feed.

import { describe, it, expect } from "bun:test";
import { openDb } from "../../src/store/db.ts";
import { MockBroker } from "../../src/broker/mock.ts";
import { createApp } from "../../src/server/webhook.ts";
import { wireApp } from "../../src/bootstrap.ts";
import { DeferredResolver } from "../../src/broker/deferredResolver.ts";
import { buildResolver } from "../../src/broker/instruments.ts";

describe("boot readiness (review M2, L4)", () => {
  it("GET /health says ready:false until the worker starts, then ready:true — always HTTP 200", async () => {
    const db = openDb(":memory:");
    const app = createApp({ broker: new MockBroker(), db, auth: { password: "p", sessionSecret: "s".repeat(32) }, inbox: { autoStart: false }, instance: "test" });
    const h1 = await app.fetch(new Request("http://localhost/health"));
    expect(h1.status).toBe(200);
    expect(await h1.json()).toMatchObject({ ok: true, service: "bastrade", instance: "test", ready: false });
    app.worker.start();
    expect(await (await app.fetch(new Request("http://localhost/health"))).json()).toMatchObject({ ok: true, ready: true });
    await app.worker.stop(500);
    db.close();
  });

  it("POST /api/session is 503 'booting' until the instrument master is loaded", async () => {
    const resolver = new DeferredResolver();
    const wired = wireApp({
      dbPath: ":memory:",
      auth: { password: "pw", sessionSecret: "s".repeat(32) },
      angel: { apiKey: "k", clientCode: "C", mpin: "1", totpSecret: "JBSWY3DPEHPK3PXP", restBaseUrl: "http://127.0.0.1:9", wsUrl: "ws://127.0.0.1:9" },
      resolver,
      inbox: { autoStart: false },
      rest: { orderTimeoutMs: 300, readTimeoutMs: 300 },
    });
    const login = await wired.app.fetch(new Request("http://localhost/api/login", { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ password: "pw" }) }));
    const cookie = login.headers.get("set-cookie")!.split(";")[0]!;
    const session = () => wired.app.fetch(new Request("http://localhost/api/session", { method: "POST", headers: { cookie } }));
    const booting = await session();
    expect(booting.status).toBe(503);
    expect(await booting.json()).toEqual({ ok: false, error: "booting" });
    resolver.set(buildResolver([{ token: "2885", symbol: "RELIANCE-EQ", name: "RELIANCE", exch_seg: "NSE", tick_size: "5.000000" }]));
    const after = await session(); // now it really tries the (unreachable) broker login
    expect(((await after.json()) as { error?: string }).error).not.toBe("booting");
    wired.tracer.stop();
    wired.db.close();
  });
});
