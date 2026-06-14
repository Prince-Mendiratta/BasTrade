// Server-only core-client unit tests — run under Vitest's Node project. They use
// a fully MOCKED fetch (no real network) to assert the cookie lifecycle:
//   1. logs in exactly once across multiple calls,
//   2. reuses the captured session cookie on subsequent requests,
//   3. re-logins exactly once after a 401, then retries the original request.

import { test, expect, describe } from "vitest";
import { createCoreClient } from "@/lib/core-client";

const BASE = "http://127.0.0.1:8080";
const PASSWORD = "core-dashboard-pw";
const SESSION = "bt_session=12345.abcdefSIGNATURE";

interface Call {
  url: string;
  method: string;
  cookie: string | null;
  body: string | null;
}

/**
 * Build a mock fetch that records every call and is driven by a queue of
 * responders. Each responder receives the recorded Call and returns a Response.
 */
function mockFetch(responders: Array<(call: Call) => Response>) {
  const calls: Call[] = [];
  let i = 0;
  const fetchImpl = async (input: string | URL | Request, init?: RequestInit): Promise<Response> => {
    const url = typeof input === "string" ? input : input.toString();
    const headers = new Headers(init?.headers);
    const call: Call = {
      url,
      method: init?.method ?? "GET",
      cookie: headers.get("cookie"),
      body: typeof init?.body === "string" ? init.body : null,
    };
    calls.push(call);
    const responder = responders[Math.min(i, responders.length - 1)];
    i += 1;
    if (!responder) throw new Error(`no responder for call #${i}`);
    return responder(call);
  };
  return { fetchImpl, calls };
}

function loginOk(): Response {
  return new Response(JSON.stringify({ ok: true }), {
    status: 200,
    headers: {
      "content-type": "application/json",
      // Mirror the core's Set-Cookie shape.
      "set-cookie": `${SESSION}; HttpOnly; SameSite=Strict; Path=/; Max-Age=43200`,
    },
  });
}

function jsonOk(payload: unknown): Response {
  return new Response(JSON.stringify(payload), {
    status: 200,
    headers: { "content-type": "application/json" },
  });
}

function unauthorized(): Response {
  return new Response(JSON.stringify({ ok: false, error: "unauthorized" }), {
    status: 401,
    headers: { "content-type": "application/json" },
  });
}

describe("core-client", () => {
  test("logs in once and reuses the cookie across multiple calls", async () => {
    const { fetchImpl, calls } = mockFetch([
      (c) => (c.url.endsWith("/api/login") ? loginOk() : jsonOk({})),
      () => jsonOk({ mode: "paper" }), // GET /api/status
      () => jsonOk([{ symbol: "RELIANCE" }]), // GET /api/symbols
    ]);

    const client = createCoreClient({ baseURL: BASE, password: PASSWORD, fetch: fetchImpl });

    const status = await client.get<{ mode: string }>("/api/status");
    const symbols = await client.get<Array<{ symbol: string }>>("/api/symbols");

    expect(status.mode).toBe("paper");
    expect(symbols[0]?.symbol).toBe("RELIANCE");

    // Exactly one login, then two data calls.
    const logins = calls.filter((c) => c.url.endsWith("/api/login"));
    expect(logins).toHaveLength(1);
    expect(logins[0]?.method).toBe("POST");
    expect(logins[0]?.body).toContain(PASSWORD);
    expect(calls).toHaveLength(3);

    // Both data calls carried the captured session cookie.
    const dataCalls = calls.filter((c) => !c.url.endsWith("/api/login"));
    expect(dataCalls).toHaveLength(2);
    for (const c of dataCalls) {
      expect(c.cookie).toContain("bt_session=");
    }
  });

  test("re-logins exactly once after a 401, then retries the original request", async () => {
    let dataHits = 0;
    const { fetchImpl, calls } = mockFetch([
      (c) => {
        if (c.url.endsWith("/api/login")) return loginOk();
        // First data hit → 401 (expired cookie); second → success.
        dataHits += 1;
        return dataHits === 1 ? unauthorized() : jsonOk({ ok: true, data: "fresh" });
      },
    ]);

    const client = createCoreClient({ baseURL: BASE, password: PASSWORD, fetch: fetchImpl });

    const res = await client.get<{ ok: boolean; data: string }>("/api/status");
    expect(res.data).toBe("fresh");

    // Two logins total: the initial one + one re-login after the 401.
    const logins = calls.filter((c) => c.url.endsWith("/api/login"));
    expect(logins).toHaveLength(2);
    // Sequence: login, status(401), login, status(200).
    expect(calls.map((c) => `${c.method} ${new URL(c.url).pathname}`)).toEqual([
      "POST /api/login",
      "GET /api/status",
      "POST /api/login",
      "GET /api/status",
    ]);
  });

  test("does not loop: a persistent 401 surfaces an error after a single re-login", async () => {
    const { fetchImpl, calls } = mockFetch([
      (c) => (c.url.endsWith("/api/login") ? loginOk() : unauthorized()),
    ]);

    const client = createCoreClient({ baseURL: BASE, password: PASSWORD, fetch: fetchImpl });

    await expect(client.get("/api/status")).rejects.toThrow();

    // At most: login, status(401), login, status(401) — never a third login.
    const logins = calls.filter((c) => c.url.endsWith("/api/login"));
    expect(logins).toHaveLength(2);
  });

  test("post forwards a JSON body and the session cookie", async () => {
    const { fetchImpl, calls } = mockFetch([
      (c) => (c.url.endsWith("/api/login") ? loginOk() : jsonOk({ ok: true })),
    ]);

    const client = createCoreClient({ baseURL: BASE, password: PASSWORD, fetch: fetchImpl });
    await client.post("/api/capital", { amount: 100000, mode: "paper" });

    const post = calls.find((c) => c.url.endsWith("/api/capital"));
    expect(post?.method).toBe("POST");
    expect(post?.cookie).toContain("bt_session=");
    expect(post?.body).toContain("100000");
    expect(post?.body).toContain("paper");
  });

  test("put forwards a JSON body and the session cookie (PUT /api/settings)", async () => {
    const { fetchImpl, calls } = mockFetch([
      (c) => (c.url.endsWith("/api/login") ? loginOk() : jsonOk({ ok: true })),
    ]);

    const client = createCoreClient({ baseURL: BASE, password: PASSWORD, fetch: fetchImpl });
    await client.put("/api/settings", { maxOpenPositions: 4 });

    const put = calls.find((c) => c.url.endsWith("/api/settings"));
    expect(put?.method).toBe("PUT");
    expect(put?.cookie).toContain("bt_session=");
    expect(put?.body).toContain("maxOpenPositions");
  });
});
