// Security regression guard: EVERY server function requires an operator session.
//
// A TanStack Start server function is a directly callable RPC endpoint — the
// `_authed` route guard only protects navigation. So each one must verify the
// Better Auth session itself, FIRST, before it touches the core. The single
// exemption is `fetchSession`, which must stay callable to report "not signed in".
//
// How this test enumerates them (so a NEW server function that forgets the
// check fails CI):
//   1. Statically: every source file under app/ that calls `createServerFn(` must
//      be one of SERVER_FN_MODULES below (a new module must be added here).
//   2. Behaviourally: `createServerFn` is replaced by a recorder, each module is
//      imported, and EVERY export built by it is invoked with NO session (the
//      real requireOperatorSession, with Better Auth returning no session). Each
//      must reject as unauthorized WITHOUT having called the core.
//   3. Statically: in each handler, `await requireOperatorSession()` is the
//      first statement.

import { describe, test, expect, vi, beforeAll } from "vitest";
import { readdirSync, readFileSync, statSync } from "node:fs";
import { dirname, join, relative } from "node:path";
import { fileURLToPath } from "node:url";
import { scanSource, AUTH_ROUTE } from "./support/server-fn-scan";

// ── the explicit allow-list (keep it at ONE) ─────────────────────────────────
const UNAUTHENTICATED_ALLOWED = new Set(["fetchSession"]);

// Every module that defines server functions (paths relative to web/).
const SERVER_FN_MODULES = ["app/server/core-fns.ts", "app/lib/auth/guard.ts"] as const;

const webRoot = join(dirname(fileURLToPath(import.meta.url)), "..");

// ── recorder for createServerFn ──────────────────────────────────────────────
const SERVER_FN = Symbol.for("bastrade.test.serverFn");
interface RecordedFn {
  [SERVER_FN]: true;
  handler: (ctx: { data: unknown }) => Promise<unknown>;
}

vi.mock("@tanstack/react-start", () => {
  const createServerFn = () => {
    const builder = {
      validator: () => builder,
      inputValidator: () => builder,
      middleware: () => builder,
      handler: (fn: (ctx: { data: unknown }) => Promise<unknown>) => {
        const recorded = (() => {
          throw new Error("call .handler directly in this test");
        }) as unknown as RecordedFn;
        recorded[SERVER_FN] = true;
        recorded.handler = fn;
        return recorded;
      },
    };
    return builder;
  };
  return { createServerFn };
});

// No Better Auth session: the REAL requireOperatorSession must throw.
const getSession = vi.fn(async () => null);
vi.mock("@/lib/auth/server", () => ({ getAuth: () => ({ api: { getSession } }) }));
vi.mock("@tanstack/react-start/server", () => ({ getRequestHeaders: () => new Headers() }));

// The core client must never be reached without a session.
const coreCalls: string[] = [];
vi.mock("@/lib/core-client", () => {
  const record = (kind: string) => async (path: string) => {
    coreCalls.push(`${kind} ${path}`);
    return {};
  };
  return {
    getCoreClient: () => {
      coreCalls.push("getCoreClient");
      return { get: record("GET"), post: record("POST"), put: record("PUT"), getText: record("GETTEXT") };
    },
    CoreClientError: class extends Error {},
  };
});

function walk(dir: string): string[] {
  const out: string[] = [];
  for (const name of readdirSync(dir)) {
    const p = join(dir, name);
    if (statSync(p).isDirectory()) out.push(...walk(p));
    else if (/\.(ts|tsx)$/.test(name) && !name.endsWith(".gen.ts")) out.push(p);
  }
  return out;
}

let exportsByModule: Record<string, Record<string, unknown>> = {};

beforeAll(async () => {
  exportsByModule = {
    "app/server/core-fns.ts": await import("@/server/core-fns"),
    "app/lib/auth/guard.ts": await import("@/lib/auth/guard"),
  };
});

function serverFns(): Array<{ module: string; name: string; fn: RecordedFn }> {
  const out: Array<{ module: string; name: string; fn: RecordedFn }> = [];
  for (const [module, mod] of Object.entries(exportsByModule)) {
    for (const [name, value] of Object.entries(mod)) {
      if (value && (value as Partial<RecordedFn>)[SERVER_FN]) out.push({ module, name, fn: value as RecordedFn });
    }
  }
  return out;
}

describe("static scan: every server fn / server route stays visible to the checks", () => {
  test("no file under app/ violates the scan rules", () => {
    const violations = walk(join(webRoot, "app")).flatMap((f) =>
      scanSource(relative(webRoot, f), readFileSync(f, "utf8")),
    );
    expect(violations).toEqual([]);
  });

  test("every module that calls createServerFn( is enumerated here", () => {
    const found = walk(join(webRoot, "app"))
      .filter((f) => /\bcreateServerFn\s*[(<]/.test(readFileSync(f, "utf8").replace(/\/\/.*$/gm, "")))
      .map((f) => relative(webRoot, f))
      .sort();
    expect(found).toEqual([...SERVER_FN_MODULES].sort());
  });

  describe("the scanner catches each bypass (fixtures)", () => {
    const ok = 'import { createServerFn } from "@tanstack/react-start";\nexport const a = createServerFn({ method: "GET" }).handler(async () => {\n  await requireOperatorSession();\n  return 1;\n});\n';
    test("a well-formed module passes", () => {
      expect(scanSource("app/server/x.ts", ok)).toEqual([]);
    });
    test("aliased import", () => {
      const src = 'import { createServerFn as mk } from "@tanstack/react-start";\nexport const a = mk({ method: "GET" }).handler(async () => 1);\n';
      expect(scanSource("app/server/x.ts", src).join()).toMatch(/alias/);
    });
    test("namespace import", () => {
      const src = 'import * as start from "@tanstack/react-start";\nexport const a = start.createServerFn({ method: "GET" }).handler(async () => 1);\n';
      expect(scanSource("app/server/x.ts", src).join()).toMatch(/namespace import/);
    });
    test("generic call", () => {
      const src = 'import { createServerFn } from "@tanstack/react-start";\nexport const a = createServerFn<"GET">({ method: "GET" }).handler(async () => 1);\n';
      expect(scanSource("app/server/x.ts", src).join()).toMatch(/generic/);
    });
    test("non-exported server fn", () => {
      const src = 'import { createServerFn } from "@tanstack/react-start";\nconst hidden = createServerFn({ method: "GET" }).handler(async () => 1);\nexport const use = () => hidden;\n';
      expect(scanSource("app/server/x.ts", src).join()).toMatch(/not in the form/);
    });
    test("inline / default-exported server fn", () => {
      const src = 'import { createServerFn } from "@tanstack/react-start";\nexport default createServerFn({ method: "GET" }).handler(async () => 1);\n';
      expect(scanSource("app/server/x.ts", src).join()).toMatch(/not in the form/);
    });
    test("a commented-out call does not count", () => {
      const src = ok + "// const hidden = createServerFn({ method: 'GET' })\n/* createServerFn<'x'>( */\n";
      expect(scanSource("app/server/x.ts", src)).toEqual([]);
    });
    test("an unguarded server route handler in routes/api", () => {
      const src = 'export const Route = createFileRoute("/api/positions")({\n  server: { handlers: { GET: async () => Response.json({ secret: 1 }) } },\n});\n';
      expect(scanSource("app/routes/api/positions.ts", src).join()).toMatch(/server route handler without requireOperatorSession/);
    });
    test("a guarded server route handler passes; the Better Auth route is exempt", () => {
      const guarded = 'export const Route = createFileRoute("/api/x")({\n  server: { handlers: { GET: async () => { await requireOperatorSession(); return Response.json({}); } } },\n});\n';
      expect(scanSource("app/routes/api/x.ts", guarded)).toEqual([]);
      const auth = 'export const Route = createFileRoute("/api/auth/$")({ server: { handlers: { GET: h, POST: h } } });\n';
      expect(scanSource(AUTH_ROUTE, auth)).toEqual([]);
    });
  });
});

describe("server functions require an operator session", () => {
  test("the enumeration finds the server functions (sanity)", () => {
    const names = serverFns().map((s) => s.name);
    expect(names).toContain("fetchSession");
    expect(names).toContain("getPositions");
    expect(names).toContain("changeSymbolSides");
    expect(names.length).toBeGreaterThanOrEqual(21);
  });

  test("only fetchSession is exempt", () => {
    const exempt = serverFns().filter((s) => UNAUTHENTICATED_ALLOWED.has(s.name));
    expect(exempt.map((s) => s.name)).toEqual(["fetchSession"]);
  });

  test("each server function rejects as unauthorized without a session, before touching the core", async () => {
    const failures: string[] = [];
    for (const { module, name, fn } of serverFns()) {
      if (UNAUTHENTICATED_ALLOWED.has(name)) continue;
      coreCalls.length = 0;
      let outcome: string;
      try {
        await fn.handler({ data: {} });
        outcome = "resolved (returned data without a session)";
      } catch (e) {
        outcome = e instanceof Error && /unauthorized/i.test(e.message) ? "ok" : `threw ${String(e)}`;
      }
      if (outcome !== "ok") failures.push(`${module} ${name}: ${outcome}`);
      else if (coreCalls.length > 0) failures.push(`${module} ${name}: reached the core first (${coreCalls.join(", ")})`);
    }
    expect(failures).toEqual([]);
  });

  test("fetchSession stays callable and reports no session", async () => {
    const fn = serverFns().find((s) => s.name === "fetchSession")!.fn;
    await expect(fn.handler({ data: undefined })).resolves.toBeNull();
  });

  test("in every handler, requireOperatorSession() is the first statement", () => {
    const failures: string[] = [];
    for (const module of SERVER_FN_MODULES) {
      const src = readFileSync(join(webRoot, module), "utf8");
      const decls = src.split(/export const (\w+)\s*=\s*createServerFn\(/).slice(1);
      for (let i = 0; i < decls.length; i += 2) {
        const name = decls[i]!;
        const body = decls[i + 1]!;
        if (UNAUTHENTICATED_ALLOWED.has(name)) continue;
        const ok = /\.handler\(\s*async\s*\([^)]*\)\s*(?::\s*[^=]+)?=>\s*\{\s*await requireOperatorSession\(\);/.test(
          body,
        );
        if (!ok) failures.push(`${module} ${name}`);
      }
    }
    expect(failures).toEqual([]);
  });
});
