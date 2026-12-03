// v2 Wave 2 T0a — the suite-wide network safety net (tests/setup/networkGuard.ts, preloaded via
// bunfig.toml). During `bun test`, fetch, the global WebSocket and the `ws` package refuse to
// connect to production, Angel One, or the VM's well-known local service ports:
//   • bastrade.princem.si (+ subdomains) · 20.219.30.202 (incl. ::ffff:-mapped)
//   • *.angelone.in · *.angelbroking.com
//   • :8080 / :80 / :443 on any local address (loopback 127/8, ::1, 0.0.0.0, ::, link-local, any
//     interface address, localhost, this machine's hostname) — the core and Caddy
//   • :3000 (dashboard) and :8787 (an unrelated local service) on any host
//   • R4 alerting: *.telegram.org · hc-ping.com · *.healthchecks.io (tests use local mocks)
// Loopback on any OTHER port stays allowed: tests run their own servers on OS-picked ports.
//
// SAFETY OF THIS FILE ITSELF: every test that would open a real connection to a blocked target
//   (1) asserts the guard is installed and the API under test is a guard WRAPPER (marker),
//   (2) asserts blockedInTests(url) classifies the target as blocked, and
//   (3) swaps the guard's INNER implementation (what it calls once a target is allowed) for a
//       recorder,
// so a regression in the preload, the wrapper or the classifier fails these tests WITHOUT
// connecting anywhere.

import { describe, it, expect } from "bun:test";
import { hostname, networkInterfaces } from "node:os";
import { existsSync, readdirSync, readFileSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import http from "node:http";
import https from "node:https";
import { request as namedHttpRequest } from "node:http";
import WsClient, { WebSocketServer } from "ws";
import { blockedInTests } from "../../src/util/netTarget.ts";
import { LtpFeed } from "../../src/broker/feed.ts";

const MARK = Symbol.for("bastrade.networkGuard");
/** The guard's originals, called once a target is allowed: { fetch, fetchPreconnect, WebSocket, ws, httpRequest, … }. */
const INNER = Symbol.for("bastrade.networkGuard.inner");
/** Set (via property or Proxy get-trap) on every guard wrapper. */
const WRAPPED = Symbol.for("bastrade.networkGuard.wrapped");
const g = globalThis as unknown as Record<symbol, unknown>;

function requireGuard(): void {
  if (g[MARK] !== true) throw new Error("network guard NOT installed (bunfig.toml [test] preload) — refusing to connect");
}

/** Assert `api` is a guard wrapper, so calling it cannot reach the raw implementation. */
function requireWrapped(name: string, api: unknown): void {
  requireGuard();
  if (!api || (api as Record<symbol, unknown>)[WRAPPED] !== true) {
    throw new Error(`${name} is NOT wrapped by the network guard — refusing to call it`);
  }
}

function requireBlocked(url: string): void {
  if (blockedInTests(url) === null) throw new Error(`classifier no longer blocks ${url} — refusing to connect`);
}

/**
 * Run `fn` with the guard's inner `key` replaced by `stub`; returns what reached the stub. A
 * regressed guard that lets a blocked target through hits the stub, never the network.
 */
async function withInner(key: string, stub: unknown, fn: () => unknown | Promise<unknown>): Promise<void> {
  const inner = g[INNER] as Record<string, unknown> | undefined;
  if (!inner || !(key in inner)) throw new Error(`guard inner hook "${key}" missing — refusing to connect`);
  const prev = inner[key];
  inner[key] = stub;
  try {
    await fn();
  } finally {
    inner[key] = prev;
  }
}

async function withRecordingInnerFetch(fn: () => Promise<void>): Promise<string[]> {
  const calls: string[] = [];
  await withInner(
    "fetch",
    async (input: unknown) => {
      calls.push(String(input instanceof Request ? input.url : input));
      return new Response("stub");
    },
    fn,
  );
  return calls;
}

/** A constructor/function recorder for the non-fetch inner hooks. */
function recorder(): { calls: unknown[][]; fn: (...args: unknown[]) => unknown } {
  const calls: unknown[][] = [];
  return {
    calls,
    fn: function (...args: unknown[]) {
      calls.push(args);
      return {};
    },
  };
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
  // R4 — the alerting integrations: tests use local mock servers, never the real services.
  "https://api.telegram.org/bot123:abc/sendMessage",
  "https://API.Telegram.org./bot1/getMe",
  "https://hc-ping.com/0b6a9c3e-0000-4000-8000-000000000000",
  "https://hc-ping.com/0b6a9c3e-0000-4000-8000-000000000000/fail",
  "https://healthchecks.io/api/v3/checks/",
  "https://eu.healthchecks.io/ping/x",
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

  it("the global WebSocket constructor throws for blocked targets (N3: marker + classifier + recorder)", async () => {
    requireWrapped("globalThis.WebSocket", globalThis.WebSocket);
    const rec = recorder();
    await withInner("WebSocket", rec.fn, () => {
      for (const u of ["wss://smartapisocket.angelone.in/smart-stream", "ws://127.0.0.1:8080/"]) {
        requireBlocked(u);
        expect(() => new WebSocket(u)).toThrow(/Network blocked in tests/);
      }
    });
    expect(rec.calls).toEqual([]);
  });

  it("the ws package constructor throws for blocked targets (N3: marker + classifier + recorder)", async () => {
    requireWrapped("ws", WsClient);
    const rec = recorder();
    await withInner("ws", rec.fn, () => {
      for (const u of ["wss://tns.angelone.in/smart-order-update", "ws://localhost:8080/", "wss://bastrade.princem.si/"]) {
        requireBlocked(u);
        expect(() => new WsClient(u)).toThrow(/Network blocked in tests/);
      }
      expect(() => new WsClient(new URL("wss://bastrade.princem.si/"))).toThrow(/Network blocked in tests/);
    });
    expect(rec.calls).toEqual([]);
  });

  it("SOURCE modules importing ws are guarded too: LtpFeed on its default Angel URL is blocked", async () => {
    requireWrapped("ws", WsClient);
    requireBlocked("wss://smartapisocket.angelone.in/smart-stream");
    const rec = recorder();
    await withInner("ws", rec.fn, async () => {
      const feed = new LtpFeed({ jwtToken: "j", apiKey: "k", clientCode: "c", feedToken: "f", subscriptions: [], reconnectDelayMs: 60_000 });
      await expect(feed.connect()).rejects.toThrow("Network blocked in tests: wss://smartapisocket.angelone.in/smart-stream");
      feed.close();
    });
    expect(rec.calls).toEqual([]);
  });

  it("an allowed target reaches the inner ws constructor (the hook really is the guard's inner call)", async () => {
    requireWrapped("ws", WsClient);
    const rec = recorder();
    await withInner("ws", rec.fn, () => {
      new WsClient("ws://127.0.0.1:41234/");
    });
    expect(rec.calls.length).toBe(1);
    expect(rec.calls[0]?.[0]).toBe("ws://127.0.0.1:41234/");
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

// ── N1: the other outbound APIs ─────────────────────────────────────────────────────────────────

describe("N1: Bun.fetch, node:http/https and Bun.connect", () => {
  it("Bun.fetch is the guarded fetch where it is writable (read-only in this Bun → documented as uncovered)", () => {
    requireGuard();
    const d = Object.getOwnPropertyDescriptor(Bun, "fetch");
    if (d?.writable) {
      requireWrapped("Bun.fetch", Bun.fetch);
    } else {
      // Pin today's reality so a Bun upgrade that makes it writable turns this into a real check.
      expect(d?.writable).toBe(false);
    }
  });

  it("fetch.preconnect is guarded", async () => {
    requireWrapped("fetch.preconnect", (fetch as unknown as { preconnect: unknown }).preconnect);
    const rec = recorder();
    await withInner("fetchPreconnect", rec.fn, () => {
      requireBlocked("https://apiconnect.angelone.in/");
      expect(() => fetch.preconnect("https://apiconnect.angelone.in/")).toThrow(/Network blocked in tests/);
    });
    expect(rec.calls).toEqual([]);
  });

  const HTTP_CASES: [string, "http" | "https", "request" | "get", unknown[], string][] = [
    ["http.request(string)", "http", "request", ["http://127.0.0.1:8080/health"], "http://127.0.0.1:8080/health"],
    ["http.request(URL)", "http", "request", [new URL("http://[::1]:8080/x")], "http://[::1]:8080/x"],
    ["http.request(options)", "http", "request", [{ hostname: "localhost", port: 8080, path: "/" }], "http://localhost:8080/"],
    ["http.request(options, host:port)", "http", "request", [{ host: "127.0.0.1:3000" }], "http://127.0.0.1:3000/"],
    ["http.request(url, options override)", "http", "request", ["http://127.0.0.1:41234/", { port: 8080 }], "http://127.0.0.1:8080/"],
    ["http.get(string)", "http", "get", ["http://localhost:8787/"], "http://localhost:8787/"],
    ["https.request(string)", "https", "request", ["https://apiconnect.angelone.in/x"], "https://apiconnect.angelone.in/x"],
    ["https.get(options, default port)", "https", "get", [{ host: "bastrade.princem.si", path: "/health" }], "https://bastrade.princem.si/health"],
  ];
  for (const [label, mod, fn, args, url] of HTTP_CASES) {
    it(`${label} is blocked before connecting`, async () => {
      const m = mod === "http" ? http : https;
      const api = (m as unknown as Record<string, unknown>)[fn];
      requireWrapped(`${mod}.${fn}`, api);
      requireBlocked(url);
      const rec = recorder();
      const key = `${mod}${fn === "request" ? "Request" : "Get"}`;
      await withInner(key, rec.fn, () => {
        expect(() => (api as (...a: unknown[]) => unknown)(...args)).toThrow(/Network blocked in tests/);
      });
      expect(rec.calls).toEqual([]);
    });
  }

  it("the ESM named import of http.request sees the wrapper too", () => {
    requireWrapped("named http.request", namedHttpRequest);
  });

  it("Bun.connect is blocked before connecting", async () => {
    requireWrapped("Bun.connect", Bun.connect);
    const rec = recorder();
    await withInner("bunConnect", rec.fn, () => {
      for (const [hostname, port] of [["127.0.0.1", 8080], ["::1", 8080], ["localhost", 3000], ["20.219.30.202", 22], ["apiconnect.angelone.in", 443]] as const) {
        requireBlocked(`http://${hostname.includes(":") ? `[${hostname}]` : hostname}:${port}/`);
        expect(() => Bun.connect({ hostname, port, socket: { data() {} } })).toThrow(/Network blocked in tests/);
      }
    });
    expect(rec.calls).toEqual([]);
  });

  it("allowed: http.get and Bun.connect to an ephemeral loopback server still work", async () => {
    requireWrapped("http.get", http.get);
    requireWrapped("Bun.connect", Bun.connect);
    const srv = Bun.serve({ hostname: "127.0.0.1", port: 0, fetch: () => new Response("pong") });
    try {
      const body = await new Promise<string>((resolve, reject) => {
        http
          .get(`http://127.0.0.1:${srv.port}/`, (res) => {
            let b = "";
            res.on("data", (c) => (b += String(c)));
            res.on("end", () => resolve(b));
          })
          .on("error", reject);
      });
      expect(body).toBe("pong");
      const sock = await Bun.connect({ hostname: "127.0.0.1", port: srv.port!, socket: { data() {} } });
      sock.end();
    } finally {
      srv.stop(true);
    }
  });
});

// ── N2: the guard must be installed however `bun test` is started ────────────────────────────────

describe("N2: every test directory preloads the guard", () => {
  const ROOT = resolve(import.meta.dir, "..", "..");
  const GUARD = join(ROOT, "tests", "setup", "networkGuard.ts");

  function preloads(bunfig: string): string[] {
    const text = readFileSync(bunfig, "utf8");
    const m = /^\s*preload\s*=\s*\[([^\]]*)\]/m.exec(text);
    return m ? [...m[1]!.matchAll(/"([^"]+)"/g)].map((x) => resolve(dirname(bunfig), x[1]!)) : [];
  }

  function testDirs(dir: string): string[] {
    const out: string[] = [];
    const entries = readdirSync(dir, { withFileTypes: true });
    if (entries.some((e) => e.isFile() && e.name.endsWith(".test.ts"))) out.push(dir);
    for (const e of entries) if (e.isDirectory()) out.push(...testDirs(join(dir, e.name)));
    return out;
  }

  it("the repo-root bunfig.toml preloads the guard", () => {
    expect(preloads(join(ROOT, "bunfig.toml"))).toContain(GUARD);
  });

  it("tests/ and every directory holding *.test.ts has a bunfig.toml preloading the guard (subdirectory runs)", () => {
    const dirs = [join(ROOT, "tests"), ...testDirs(join(ROOT, "tests"))];
    for (const d of new Set(dirs)) {
      const f = join(d, "bunfig.toml");
      expect(existsSync(f) ? f : `MISSING ${f}`).toBe(f);
      expect(preloads(f)).toContain(GUARD);
    }
  });
});
