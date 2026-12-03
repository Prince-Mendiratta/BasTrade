// Suite-wide network safety net (v2 Wave 2 T0a). Preloaded for EVERY `bun test` run, before any
// test or source module is imported, via `[test] preload` in bunfig.toml.
//
// ALWAYS RUN `bun test` FROM THE REPO ROOT (or from tests/ or one of its test directories). Bun
// reads bunfig.toml from the CURRENT directory only, so each of those directories carries its own
// bunfig.toml preloading this file. tests/unit/networkGuard.test.ts fails if any test directory
// lacks one. Run from anywhere else, NO guard is installed, and networkGuard.test.ts fails loudly
// if it is part of the run.
//
// A guarded call to any of these fails with `Network blocked in tests: <url>` BEFORE a socket is
// opened:
//   • production: bastrade.princem.si (+ subdomains), 20.219.30.202 (incl. ::ffff:-mapped);
//   • Angel One: *.angelone.in, *.angelbroking.com;
//   • R4 alerting: *.telegram.org, hc-ping.com, *.healthchecks.io (tests use local mock servers);
//   • the VM's local services: :8080 / :80 / :443 on any local address (the core and Caddy), and
//     :3000 (the dashboard) / :8787 (an unrelated service) on any host.
// Loopback on any other port is allowed: tests run their own servers on OS-picked ports.
//
// Decisions come from src/util/netTarget.ts, shared with scripts/tv-emulate.ts's production
// guard. Hosts are normalised (case, brackets, trailing dot, IPv4-mapped IPv6) and compared by
// address, including this machine's interface addresses.
//
// GUARDED:
//   • globalThis.fetch: asynchronous, so it also resolves plain DNS names (a name that resolves
//     to a local address on :8080 is blocked). Bun.fetch is replaced too, if Bun ever makes it
//     writable.
//   • fetch.preconnect, the global WebSocket constructor, the `ws` package's client constructor
//     (via mock.module), node:http and node:https request/get, and Bun.connect. These are
//     synchronous and judge by name or IP literal (localhost and this machine's hostname count as
//     local). They are NOT DNS-resolved.
//
// NOT COVERED (nothing in this codebase uses these for outbound calls):
//   • Bun.fetch: read-only and non-configurable in this Bun (globalThis.Bun is too), so it
//     cannot be replaced; a test pins this.
//   • Raw node:net / node:tls (net.connect, tls.connect, new net.Socket().connect), node:http2,
//     dgram, Bun.udpSocket, and subprocesses (e.g. spawning curl).
//   • DNS-name resolution in the synchronous wrappers (see above).
//   • CommonJS `require("ws")` (N4). Bun applies mock.module to require(), so it returns the
//     mocked EXPORTS OBJECT: `.WebSocket` and `.default` are guarded. The classic CJS form
//     `new (require("ws"))(url)` is therefore not constructible under the mock: it throws a
//     TypeError instead of bypassing the guard. All source modules use ESM `import WebSocket from "ws"`.
//   • fetch.preconnect (N5) IS wrapped (synchronous check); only Bun.fetch.preconnect is not.
//   • Agents and sockets passed in pre-connected (e.g. `http.request({ createConnection })`).
//   • Tests that inject their own fetch/WebSocket stubs are unaffected by design.
//
// TEST HOOKS (used only by tests/unit/networkGuard.test.ts):
//   globalThis[Symbol.for("bastrade.networkGuard")] === true      once installed
//   globalThis[Symbol.for("bastrade.networkGuard.inner")]         the ORIGINAL implementations,
//       { fetch, fetchPreconnect, WebSocket, ws, httpRequest, httpGet, httpsRequest, httpsGet,
//         bunConnect }. Each wrapper calls through this record AT CALL TIME, so a test can swap
//       in a recorder and prove that a blocked target never reaches the real implementation.
//   Symbol.for("bastrade.networkGuard.wrapped") is true on every wrapper.

import { mock } from "bun:test";
import { createRequire } from "node:module";
import { lookup } from "node:dns/promises";
import { blockedInTests, needsResolution } from "../../src/util/netTarget.ts";

const MARK = Symbol.for("bastrade.networkGuard");
const INNER = Symbol.for("bastrade.networkGuard.inner");
const WRAPPED = Symbol.for("bastrade.networkGuard.wrapped");
const g = globalThis as unknown as Record<symbol, unknown>;

// eslint-disable-next-line @typescript-eslint/no-explicit-any
type AnyFn = (...args: any[]) => any;

function urlOf(input: unknown): string {
  if (typeof input === "string") return input;
  if (input instanceof URL) return input.href;
  if (input instanceof Request) return input.url;
  return String(input);
}

function blockedError(url: string): Error {
  return new Error(`Network blocked in tests: ${url}`);
}

/** Synchronous check (no DNS). Throws if blocked. */
function assertAllowedSync(url: string | null): void {
  if (url !== null && blockedInTests(url) !== null) throw blockedError(url);
}

const bracket = (host: string): string => (host.includes(":") && !host.startsWith("[") ? `[${host}]` : host);

function markWrapped<T extends object>(f: T): T {
  Object.defineProperty(f, WRAPPED, { value: true });
  return f;
}

/**
 * The URL a node:http(s) request/get call would connect to, or null when it does not target a
 * network host (a unix socket) or cannot be parsed (the real API then rejects it). It handles
 * (url), (options), (url, options) with options overriding, and host "h:p" / "[v6]:p".
 */
export function httpTargetUrl(defaultProtocol: "http:" | "https:", args: readonly unknown[]): string | null {
  const [a, b] = args;
  let base: URL | undefined;
  let opts: Record<string, unknown> = {};
  if (typeof a === "string") {
    try {
      base = new URL(a);
    } catch {
      return null;
    }
  } else if (a instanceof URL) base = a;
  else if (a && typeof a === "object") opts = { ...(a as Record<string, unknown>) };
  if (b && typeof b === "object") opts = { ...opts, ...(b as Record<string, unknown>) };
  if (typeof opts.socketPath === "string") return null;
  const protocol = typeof opts.protocol === "string" ? opts.protocol : (base?.protocol ?? defaultProtocol);
  let host = typeof opts.hostname === "string" ? opts.hostname : undefined;
  let port = opts.port !== undefined && opts.port !== null && opts.port !== "" ? String(opts.port) : undefined;
  if (host === undefined && typeof opts.host === "string") {
    const m = /^\[([^\]]+)\](?::(\d+))?$/.exec(opts.host) ?? /^([^:]+):(\d+)$/.exec(opts.host);
    if (m) {
      host = m[1];
      port ??= m[2];
    } else host = opts.host;
  }
  host ??= base?.hostname ?? "localhost";
  port ??= base?.port || undefined;
  const path = typeof opts.path === "string" ? opts.path : base ? base.pathname + base.search : "/";
  return `${protocol}//${bracket(host)}${port ? `:${port}` : ""}${path}`;
}

if (g[MARK] !== true) {
  const require = createRequire(import.meta.url);
  const inner: Record<string, unknown> = {};
  g[INNER] = inner;
  const call = (key: string): AnyFn => inner[key] as AnyFn;

  // ── fetch (+ preconnect, + Bun.fetch where writable) ──
  const realFetch = globalThis.fetch;
  inner.fetch = realFetch;
  inner.fetchPreconnect = realFetch.preconnect.bind(realFetch);
  const guardedFetch = async (input: string | URL | Request, init?: RequestInit): Promise<Response> => {
    const url = urlOf(input);
    let reason = blockedInTests(url);
    if (reason === null && needsResolution(url)) {
      let addrs: string[] = [];
      try {
        addrs = (await lookup(new URL(url).hostname, { all: true })).map((r) => r.address);
      } catch {
        // unresolvable: the real fetch will fail on its own
      }
      reason = blockedInTests(url, addrs);
    }
    if (reason !== null) throw blockedError(url);
    return call("fetch")(input, init) as Promise<Response>;
  };
  const preconnect = markWrapped((url: string | URL, options?: unknown) => {
    assertAllowedSync(urlOf(url));
    return call("fetchPreconnect")(url, options);
  });
  globalThis.fetch = markWrapped(Object.assign(guardedFetch, realFetch, { preconnect })) as typeof fetch;
  if (Object.getOwnPropertyDescriptor(Bun, "fetch")?.writable) {
    (Bun as unknown as { fetch: typeof fetch }).fetch = globalThis.fetch;
  }

  // ── constructors: the global WebSocket and the `ws` package ──
  const guardConstructor = <T extends object>(real: T, key: string): T => {
    inner[key] = real;
    return new Proxy(real, {
      construct(_target, args) {
        assertAllowedSync(urlOf(args[0]));
        return Reflect.construct(inner[key] as AnyFn, args) as object;
      },
      get(target, prop, receiver) {
        return prop === WRAPPED ? true : Reflect.get(target, prop, receiver);
      },
    });
  };
  globalThis.WebSocket = guardConstructor(globalThis.WebSocket, "WebSocket");

  // `ws` is CJS: module.exports IS the WebSocket class (with WebSocketServer etc. as properties).
  // Used by src/broker/feed.ts and src/broker/orderUpdates.ts.
  const realWs = require("ws") as typeof import("ws").WebSocket;
  const guardedWs = guardConstructor(realWs, "ws");
  const wsExports: Record<string, unknown> = {};
  for (const k of Object.keys(realWs)) wsExports[k] = (realWs as unknown as Record<string, unknown>)[k];
  wsExports.WebSocket = guardedWs;
  wsExports.default = guardedWs;
  mock.module("ws", () => wsExports);

  // ── node:http / node:https request + get ──
  // Mutating the module object is visible to `import http from`, named `import { request }`
  // and require() alike.
  for (const [name, protocol, prefix] of [
    ["node:http", "http:", "http"],
    ["node:https", "https:", "https"],
  ] as const) {
    const mod = require(name) as Record<string, unknown>;
    for (const fn of ["request", "get"] as const) {
      const key = `${prefix}${fn === "request" ? "Request" : "Get"}`;
      inner[key] = mod[fn];
      mod[fn] = markWrapped(function (this: unknown, ...args: unknown[]) {
        assertAllowedSync(httpTargetUrl(protocol, args));
        return call(key).apply(this, args);
      });
    }
  }

  // ── Bun.connect (raw TCP/TLS) ──
  const bunAny = Bun as unknown as { connect: AnyFn };
  inner.bunConnect = bunAny.connect;
  bunAny.connect = markWrapped(function (this: unknown, opts: { hostname?: unknown; port?: unknown; unix?: unknown }) {
    if (opts && typeof opts.hostname === "string" && opts.unix === undefined) {
      assertAllowedSync(`http://${bracket(opts.hostname)}:${String(opts.port)}/`);
    }
    return call("bunConnect").call(Bun, opts);
  });

  g[MARK] = true;
}
