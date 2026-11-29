// v2 Wave 2 T0a — the suite-wide network safety net (tests/setup/networkGuard.ts, preloaded via
// bunfig.toml). During `bun test`, fetch, the global WebSocket and the `ws` package refuse to
// connect to production, Angel One, or the VM's well-known local service ports:
//   • bastrade.princem.si (+ subdomains) · 20.219.30.202 (incl. ::ffff:-mapped)
//   • *.angelone.in · *.angelbroking.com
//   • :8080 / :80 / :443 on any local address (loopback 127/8, ::1, 0.0.0.0, ::, link-local, any
//     interface address, localhost, this machine's hostname) — the core and Caddy
//   • :3000 (dashboard) and :8787 (an unrelated local service) on any host
// Loopback on any OTHER port stays allowed: tests run their own servers on OS-picked ports.
//
// SAFETY OF THIS FILE ITSELF: every test that would open a real connection first asserts the
// guard is installed, so if the preload ever goes missing these tests fail WITHOUT connecting.

import { describe, it, expect } from "bun:test";
import { hostname, networkInterfaces } from "node:os";
import WsClient, { WebSocketServer } from "ws";
import { blockedInTests } from "../../src/util/netTarget.ts";
import { LtpFeed } from "../../src/broker/feed.ts";

const MARK = Symbol.for("bastrade.networkGuard");
const INNER_FETCH = Symbol.for("bastrade.networkGuard.innerFetch");

/**
 * Run `fn` with the guard's INNER fetch (what it calls once a URL is allowed) replaced by a
 * recorder, so a regressed guard still cannot reach a real host from these tests.
 */
async function withRecordingInnerFetch(fn: () => Promise<void>): Promise<string[]> {
  const g = globalThis as unknown as Record<symbol, unknown>;
  const calls: string[] = [];
  const prev = g[INNER_FETCH];
  g[INNER_FETCH] = async (input: unknown) => {
    calls.push(String(input instanceof Request ? input.url : input));
    return new Response("stub");
  };
  try {
    await fn();
  } finally {
    g[INNER_FETCH] = prev;
  }
  return calls;
}
function requireGuard(): void {
  const g = globalThis as unknown as Record<symbol, unknown>;
  if (g[MARK] !== true) throw new Error("network guard NOT installed (bunfig.toml [test] preload) — refusing to connect");
}

const localV4 = Object.values(networkInterfaces())
  .flat()
  .filter((a): a is NonNullable<typeof a> => !!a && a.family === "IPv4")
  .map((a) => a.address);

const BLOCKED = [
  "https://bastrade.princem.si/webhook",
  "https://BASTRADE.princem.si./health",
  "https://api.bastrade.princem.si/x",
  "http://20.219.30.202/webhook",
  "http://[::ffff:20.219.30.202]:8443/",
  "https://apiconnect.angelone.in/rest/secure/angelbroking/order/v1/placeOrder",
  "wss://smartapisocket.angelone.in/smart-stream",
  "wss://tns.angelone.in/smart-order-update",
  "https://angelone.in/",
  "https://margincalculator.angelbroking.com/OpenAPI_File/files/OpenAPIScripMaster.json",
  "http://127.0.0.1:8080/health",
  "http://127.0.0.2:8080/health",
  "http://localhost:8080/health",
  "http://localhost.:8080/health",
  "http://[::1]:8080/health",
  "http://[::ffff:127.0.0.1]:8080/health",
  "http://0.0.0.0:8080/health",
  "ws://127.0.0.1:8080/",
  "http://127.0.0.1/",
  "https://localhost/",
  `http://${hostname()}:8080/health`,
  ...localV4.map((a) => `http://${a}:8080/health`),
  "http://127.0.0.1:3000/",
  "http://localhost:3000/api/x",
  "http://127.0.0.1:8787/",
  "http://localhost:8787/webhook",
];

const ALLOWED = [
  "http://127.0.0.1:41234/x",
  "http://localhost:41234/x",
  "ws://127.0.0.1:41234/",
  "http://[::1]:41234/",
  "http://127.0.0.1:8799/webhook",
  "http://127.0.0.1:1/health",
];

describe("blockedInTests (pure classification, no network)", () => {
  for (const u of BLOCKED) {
    it(`blocks ${u}`, () => expect(blockedInTests(u)).not.toBeNull());
  }
  for (const u of ALLOWED) {
    it(`allows ${u}`, () => expect(blockedInTests(u)).toBeNull());
  }
  it("a hostname that RESOLVES to a local address on :8080 is blocked", () => {
    expect(blockedInTests("http://some-alias:8080/", ["127.0.1.1"])).not.toBeNull();
    expect(blockedInTests("http://some-alias:41234/", ["127.0.1.1"])).toBeNull();
    expect(blockedInTests("http://some-alias:9/", ["20.219.30.202"])).not.toBeNull();
  });
});

describe("the preloaded guard", () => {
  it("is installed for every test file (bunfig.toml preload)", () => {
    requireGuard();
  });

  it("a deliberate fetch to http://127.0.0.1:8080/health throws before connecting", async () => {
    requireGuard();
    const calls = await withRecordingInnerFetch(async () => {
      await expect(fetch("http://127.0.0.1:8080/health")).rejects.toThrow(
        "Network blocked in tests: http://127.0.0.1:8080/health",
      );
    });
    expect(calls).toEqual([]);
  });

  it("fetch rejects every blocked class (string, URL and Request inputs)", async () => {
    requireGuard();
    const calls = await withRecordingInnerFetch(async () => {
      for (const u of BLOCKED.filter((x) => x.startsWith("http"))) {
        await expect(fetch(u)).rejects.toThrow(/Network blocked in tests/);
      }
      await expect(fetch(new URL("https://apiconnect.angelone.in/x"))).rejects.toThrow(/Network blocked in tests/);
      await expect(fetch(new Request("http://localhost:3000/"))).rejects.toThrow(/Network blocked in tests/);
    });
    expect(calls).toEqual([]);
  });

  it("an allowed URL reaches the inner fetch (the hook really is the guard's inner call)", async () => {
    requireGuard();
    const calls = await withRecordingInnerFetch(async () => {
      expect(await (await fetch("http://127.0.0.1:41234/x")).text()).toBe("stub");
    });
    expect(calls).toEqual(["http://127.0.0.1:41234/x"]);
  });

  it("the global WebSocket constructor throws for blocked targets", () => {
    requireGuard();
    expect(() => new WebSocket("wss://smartapisocket.angelone.in/smart-stream")).toThrow(/Network blocked in tests/);
    expect(() => new WebSocket("ws://127.0.0.1:8080/")).toThrow(/Network blocked in tests/);
  });

  it("the ws package constructor throws for blocked targets", () => {
    requireGuard();
    expect(() => new WsClient("wss://tns.angelone.in/smart-order-update")).toThrow(/Network blocked in tests/);
    expect(() => new WsClient("ws://localhost:8080/")).toThrow(/Network blocked in tests/);
    expect(() => new WsClient(new URL("wss://bastrade.princem.si/"))).toThrow(/Network blocked in tests/);
  });

  it("SOURCE modules importing ws are guarded too: LtpFeed on its default Angel URL is blocked", async () => {
    requireGuard();
    const feed = new LtpFeed({ jwtToken: "j", apiKey: "k", clientCode: "c", feedToken: "f", subscriptions: [], reconnectDelayMs: 60_000 });
    await expect(feed.connect()).rejects.toThrow("Network blocked in tests: wss://smartapisocket.angelone.in/smart-stream");
    feed.close();
  });

  it("an ephemeral-port loopback HTTP server still works through fetch", async () => {
    requireGuard();
    const srv = Bun.serve({ hostname: "127.0.0.1", port: 0, fetch: () => new Response("pong") });
    try {
      const res = await fetch(`http://127.0.0.1:${srv.port}/ping`);
      expect(await res.text()).toBe("pong");
    } finally {
      srv.stop(true);
    }
  });

  it("an ephemeral-port loopback ws server still works through the ws client and global WebSocket", async () => {
    requireGuard();
    const wss = new WebSocketServer({ host: "127.0.0.1", port: 0 });
    await new Promise<void>((r) => wss.on("listening", () => r()));
    const addr = wss.address();
    const port = typeof addr === "object" && addr ? addr.port : 0;
    wss.on("connection", (sock) => sock.send("hello"));
    try {
      const viaWs = await new Promise<string>((resolve, reject) => {
        const c = new WsClient(`ws://127.0.0.1:${port}`);
        c.on("message", (m) => {
          resolve(String(m));
          c.close();
        });
        c.on("error", reject);
      });
      expect(viaWs).toBe("hello");
      const viaGlobal = await new Promise<string>((resolve, reject) => {
        const c = new WebSocket(`ws://127.0.0.1:${port}`);
        c.onmessage = (e) => {
          resolve(String(e.data));
          c.close();
        };
        c.onerror = () => reject(new Error("ws error"));
      });
      expect(viaGlobal).toBe("hello");
    } finally {
      await new Promise<void>((r) => wss.close(() => r()));
    }
  });
});
