// Suite-wide network safety net (v2 Wave 2 T0a). Preloaded for EVERY `bun test` run via
// bunfig.toml `[test] preload`, before any test or source module is imported.
//
// It wraps the three ways this codebase opens connections — globalThis.fetch, the global
// WebSocket constructor, and the `ws` package's client constructor — so a test can never reach:
//   • production: bastrade.princem.si (+ subdomains), 20.219.30.202 (incl. ::ffff:-mapped);
//   • Angel One: *.angelone.in, *.angelbroking.com;
//   • the VM's local services: :8080 / :80 / :443 on any local address (the core and Caddy), and
//     :3000 (the dashboard) / :8787 (an unrelated service) on any host.
// Such a call fails with `Network blocked in tests: <url>` BEFORE any socket is opened.
// Loopback on any other port is allowed: tests run their own servers on OS-picked ports.
//
// Decisions come from src/util/netTarget.ts (shared with scripts/tv-emulate.ts's production
// guard): hosts are normalised (case, brackets, trailing dot, IPv4-mapped IPv6) and compared by
// address, including this machine's interface addresses. fetch also resolves plain DNS names
// (a name that resolves to a local address on :8080 is blocked); the WebSocket constructors are
// synchronous, so they classify by name / IP literal only.
//
// NOT covered: raw node:net / node:http / node:https sockets (the codebase does not use them for
// outbound calls). Tests that inject their own fetch/WebSocket stubs are unaffected.
//
// Test hooks (used only by tests/unit/networkGuard.test.ts):
//   globalThis[Symbol.for("bastrade.networkGuard")] === true        once installed
//   globalThis[Symbol.for("bastrade.networkGuard.innerFetch")]      the fetch called for ALLOWED
//                                                                   URLs (swappable for a recorder)

import { mock } from "bun:test";
import { createRequire } from "node:module";
import { lookup } from "node:dns/promises";
import { blockedInTests, needsResolution } from "../../src/util/netTarget.ts";

const MARK = Symbol.for("bastrade.networkGuard");
const INNER_FETCH = Symbol.for("bastrade.networkGuard.innerFetch");
const g = globalThis as unknown as Record<symbol, unknown>;

function urlOf(input: unknown): string {
  if (typeof input === "string") return input;
  if (input instanceof URL) return input.href;
  if (input instanceof Request) return input.url;
  return String(input);
}

function blockedError(url: string): Error {
  return new Error(`Network blocked in tests: ${url}`);
}

/** Synchronous check for constructors (no DNS). Throws if blocked. */
function assertAllowedSync(address: unknown): void {
  const url = urlOf(address);
  if (blockedInTests(url) !== null) throw blockedError(url);
}

if (g[MARK] !== true) {
  // ── fetch ──
  const realFetch = globalThis.fetch;
  g[INNER_FETCH] = realFetch;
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
    const inner = (g[INNER_FETCH] as typeof fetch | undefined) ?? realFetch;
    return inner(input, init);
  };
  globalThis.fetch = Object.assign(guardedFetch, realFetch) as typeof fetch;

  // ── global WebSocket ──
  const RealWebSocket = globalThis.WebSocket;
  globalThis.WebSocket = new Proxy(RealWebSocket, {
    construct(target, args) {
      assertAllowedSync(args[0]);
      return Reflect.construct(target, args) as object;
    },
  });

  // ── the `ws` package (src/broker/feed.ts, src/broker/orderUpdates.ts) ──
  const require = createRequire(import.meta.url);
  // `ws` is CJS: module.exports IS the WebSocket class (with WebSocketServer etc. as properties).
  const realWs = require("ws") as typeof import("ws").WebSocket;
  class GuardedWs extends realWs {
    constructor(...args: ConstructorParameters<typeof realWs>) {
      assertAllowedSync(args[0]);
      super(...args);
    }
  }
  const wsExports: Record<string, unknown> = {};
  for (const k of Object.keys(realWs)) wsExports[k] = (realWs as unknown as Record<string, unknown>)[k];
  wsExports.WebSocket = GuardedWs;
  wsExports.default = GuardedWs;
  mock.module("ws", () => wsExports);

  g[MARK] = true;
}
