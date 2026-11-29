// M1 (b) — default-deny: a GLOBAL function middleware, registered in app/start.ts,
// runs the operator-session check for EVERY server function before its own
// middleware, validator and handler. Only `fetchSession` (in lib/auth/guard.ts) is
// exempt. The per-handler requireOperatorSession() call stays as a second layer.
//
// Covered here:
//   • the middleware's decision on fixture metadata (unguarded fn, the allowed fn,
//     a spoofed "fetchSession" from another file, an authenticated caller);
//   • app/start.ts registers it FIRST, and keeps CSRF protection (a start
//     instance replaces Start's default CSRF middleware, so it must be explicit);
//   • a deliberately UNGUARDED fixture server function, run through the REAL
//     Start server-fn middleware chain, is rejected before its handler runs.

import { describe, test, expect, vi, beforeEach } from "vitest";
import { createServerFn } from "@tanstack/react-start";
import { runWithStartContext } from "@tanstack/start-storage-context";
import { unguardedHandler, unguardedMeta, FIXTURE_SECRET } from "./fixtures/unguarded-server-fn";

const getSession = vi.fn();
vi.mock("@/lib/auth/server", () => ({ getAuth: () => ({ api: { getSession } }) }));
vi.mock("@tanstack/react-start/server", () => ({ getRequestHeaders: () => new Headers() }));

import {
  requireSessionMiddleware,
  isPublicServerFn,
  NO_SESSION_ERROR,
} from "@/lib/auth/session-middleware";
import { startInstance } from "@/start";

const CSRF = Symbol.for("tanstack-start:csrf-middleware");

type ServerMw = (ctx: { next: () => Promise<unknown>; serverFnMeta: unknown }) => Promise<unknown>;
const serverStep = (requireSessionMiddleware as unknown as { options: { server: ServerMw } }).options.server;

const OPERATOR = { user: { id: "op1", email: "op@bastrade.local", name: "Op" } };

beforeEach(() => {
  getSession.mockReset();
  getSession.mockResolvedValue(null);
});

describe("isPublicServerFn (the allow-list of one)", () => {
  test("only fetchSession defined in app/lib/auth/guard.ts is public", () => {
    expect(isPublicServerFn({ id: "a", name: "fetchSession", filename: "app/lib/auth/guard.ts" })).toBe(true);
    // The compiler may report a leading slash and a split query.
    expect(isPublicServerFn({ id: "a", name: "fetchSession", filename: "/app/lib/auth/guard.ts?tss-serverfn-split" })).toBe(true);
  });

  test("anything else is private — including a same-named fn elsewhere and missing metadata", () => {
    expect(isPublicServerFn({ id: "a", name: "fetchSession", filename: "app/server/evil.ts" })).toBe(false);
    expect(isPublicServerFn({ id: "a", name: "getPositions", filename: "app/server/core-fns.ts" })).toBe(false);
    expect(isPublicServerFn(unguardedMeta)).toBe(false);
    expect(isPublicServerFn(undefined)).toBe(false);
    expect(isPublicServerFn({ id: "a", name: "", filename: "" })).toBe(false);
  });
});

describe("requireSessionMiddleware", () => {
  test("rejects an unguarded server fn without a session and never calls next()", async () => {
    const next = vi.fn(async () => ({ result: FIXTURE_SECRET }));
    await expect(serverStep({ next, serverFnMeta: unguardedMeta })).rejects.toThrow(NO_SESSION_ERROR);
    expect(next).not.toHaveBeenCalled();
  });

  test("a spoofed fetchSession from another file is rejected", async () => {
    const next = vi.fn(async () => ({}));
    await expect(
      serverStep({ next, serverFnMeta: { id: "x", name: "fetchSession", filename: "app/server/evil.ts" } }),
    ).rejects.toThrow(/unauthorized/);
    expect(next).not.toHaveBeenCalled();
  });

  test("fetchSession passes through without a session (it reports 'signed out')", async () => {
    const next = vi.fn(async () => ({ ok: true }));
    await expect(
      serverStep({ next, serverFnMeta: { id: "s", name: "fetchSession", filename: "app/lib/auth/guard.ts" } }),
    ).resolves.toEqual({ ok: true });
    expect(getSession).not.toHaveBeenCalled();
  });

  test("an operator session lets any server fn through", async () => {
    getSession.mockResolvedValue(OPERATOR);
    const next = vi.fn(async () => ({ ok: true }));
    await expect(serverStep({ next, serverFnMeta: unguardedMeta })).resolves.toEqual({ ok: true });
    expect(next).toHaveBeenCalledOnce();
  });
});

describe("app/start.ts", () => {
  test("registers the session middleware as the FIRST global function middleware", async () => {
    const opts = await startInstance.getOptions();
    expect(opts.functionMiddleware?.[0]).toBe(requireSessionMiddleware);
  });

  test("keeps CSRF protection for server fns (a start instance replaces the default)", async () => {
    const opts = await startInstance.getOptions();
    const request = (opts.requestMiddleware ?? []) as object[];
    expect(request.some((m) => CSRF in m)).toBe(true);
  });
});

describe("a deliberately unguarded fixture server fn, run through the real Start chain", () => {
  async function runFixture() {
    // What the compiler emits: the RPC stub carries serverFnMeta; the handler is the real fn.
    const extracted = Object.assign(async () => undefined, { serverFnMeta: unguardedMeta });
    const handler = vi.fn(unguardedHandler);
    const fn = (
      createServerFn({ method: "GET" }).handler as unknown as (
        e: unknown,
        h: unknown,
      ) => { __executeServer: (o: { data: unknown; context: object }) => Promise<{ result: unknown; error: unknown }> }
    )(extracted, handler);
    const startOptions = await startInstance.getOptions();
    const out = await runWithStartContext(
      {
        getRouter: () => {
          throw new Error("no router in this test");
        },
        request: new Request("http://127.0.0.1/_serverFn/fixture-unguarded"),
        startOptions,
        contextAfterGlobalMiddlewares: {},
        executedRequestMiddlewares: new Set(),
        handlerType: "serverFn",
      },
      () => fn.__executeServer({ data: undefined, context: {} }),
    );
    return { out, handler };
  }

  test("without a session: rejected by the middleware; the handler never runs; nothing leaks", async () => {
    const { out, handler } = await runFixture();
    expect(handler).not.toHaveBeenCalled();
    expect(out.result).toBeUndefined();
    expect(String((out.error as Error | undefined)?.message)).toBe(NO_SESSION_ERROR);
    expect(JSON.stringify(out)).not.toContain(FIXTURE_SECRET);
  });

  test("with a session: the same fixture runs (the chain is real, not just failing)", async () => {
    getSession.mockResolvedValue(OPERATOR);
    const { out, handler } = await runFixture();
    expect(handler).toHaveBeenCalledOnce();
    expect(out.error).toBeUndefined();
    expect(out.result).toEqual({ secret: FIXTURE_SECRET });
  });
});
