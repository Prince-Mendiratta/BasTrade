// Server-only client for the trading core's JSON API.
//
// The browser NEVER talks to the core directly. This module runs only on the
// app's server: it logs into the core once with the dashboard password (read
// from env), caches the resulting `bt_session` cookie, attaches it to every
// subsequent request, and — on a 401 — re-logs-in exactly once and retries the
// original request. Secrets (the dashboard password, the session cookie) live
// only here, server-side, and never reach the client bundle.
//
// It is deliberately framework-agnostic (plain fetch) and injectable so it can
// be unit-tested with a mocked fetch and no real network.

import { coreBaseURL, coreDashboardPassword } from "./auth/env";
import { CoreClientError } from "./core-client-error";

// Re-export the (client-safe) error class so server-side callers keep importing it
// from here. Client routes import it from "./core-client-error" directly, which
// does NOT pull in this server-only module (and its `typeof window` throw).
export { CoreClientError } from "./core-client-error";

// Fail loudly if this module is ever pulled into a browser bundle — it holds the
// core's password and session cookie and must stay on the server.
if (typeof window !== "undefined") {
  throw new Error(
    "core-client is server-only and must never be imported into client code.",
  );
}

/** The core's session cookie name (matches src/server/auth.ts: SESSION_COOKIE). */
const SESSION_COOKIE = "bt_session";

export type FetchLike = (
  input: string | URL | Request,
  init?: RequestInit,
) => Promise<Response>;

export interface CoreClientOptions {
  /** Base URL of the core (no trailing slash needed), e.g. http://127.0.0.1:8080. */
  baseURL: string;
  /** The core dashboard password used to log in. */
  password: string;
  /** Injectable fetch (defaults to global fetch). Tests pass a mock. */
  fetch?: FetchLike;
}

export interface CoreClient {
  get<T = unknown>(path: string): Promise<T>;
  post<T = unknown>(path: string, body?: unknown): Promise<T>;
  /**
   * PUT a JSON body. Used by the only PUT mutation the core exposes —
   * `PUT /api/settings` (partial settings update). Shares the same
   * login / cookie / 401-retry lifecycle as get/post.
   */
  put<T = unknown>(path: string, body?: unknown): Promise<T>;
  /**
   * GET a path and return the raw response body as text (no JSON parse). Used for
   * CSV passthrough (the core's `?format=csv` reports). Shares the same
   * login / cookie / 401-retry lifecycle as get/post.
   */
  getText(path: string): Promise<string>;
}

/**
 * Build a core client. Holds a single cached session cookie and a single
 * in-flight login promise so concurrent first calls share one login.
 */
export function createCoreClient(opts: CoreClientOptions): CoreClient {
  const baseURL = opts.baseURL.replace(/\/+$/, "");
  const doFetch: FetchLike = opts.fetch ?? ((input, init) => fetch(input, init));

  /** The cached `name=value` session cookie, or null until we have one. */
  let sessionCookie: string | null = null;
  /** A login in progress, so parallel callers don't each trigger a login. */
  let loginInFlight: Promise<void> | null = null;

  /** Extract the `bt_session=...` pair from a Set-Cookie header value. */
  function captureSessionCookie(setCookie: string | null): void {
    if (!setCookie) return;
    // A Set-Cookie header is "name=value; Attr; Attr". Some runtimes fold
    // multiple cookies into one comma-joined header; scan each candidate.
    for (const part of setCookie.split(/,(?=[^;]+=)/)) {
      const pair = part.split(";", 1)[0]?.trim();
      if (pair && pair.startsWith(`${SESSION_COOKIE}=`)) {
        sessionCookie = pair;
        return;
      }
    }
  }

  /** Log into the core, capturing the session cookie. De-duped while in flight. */
  async function login(): Promise<void> {
    if (loginInFlight) return loginInFlight;
    loginInFlight = (async () => {
      const res = await doFetch(`${baseURL}/api/login`, {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ password: opts.password }),
      });
      if (!res.ok) {
        throw new CoreClientError(
          `core login failed (${res.status})`,
          res.status,
          await safeJson(res),
        );
      }
      captureSessionCookie(res.headers.get("set-cookie"));
      if (!sessionCookie) {
        throw new CoreClientError("core login did not return a session cookie", res.status);
      }
    })();
    try {
      await loginInFlight;
    } finally {
      loginInFlight = null;
    }
  }

  /** Issue one request with the cached cookie attached (if any). */
  async function request(path: string, init: RequestInit): Promise<Response> {
    const headers = new Headers(init.headers);
    if (sessionCookie) headers.set("cookie", sessionCookie);
    return doFetch(`${baseURL}${path}`, { ...init, headers });
  }

  /**
   * Run a request, logging in first if we have no cookie, and re-logging-in
   * exactly once on a 401 before retrying. A second 401 is surfaced as an error
   * (no infinite loop). Returns the raw Response (the caller decodes the body).
   * On a non-ok status it consumes the body to surface a useful error message.
   */
  async function callRaw(path: string, init: RequestInit): Promise<Response> {
    if (!sessionCookie) await login();

    let res = await request(path, init);
    if (res.status === 401) {
      // Cookie expired/invalid — drop it, re-login once, retry once.
      sessionCookie = null;
      await login();
      res = await request(path, init);
    }

    if (!res.ok) {
      const body = await safeJson(res);
      // The MESSAGE is what survives the server-function boundary (the class does not), so it
      // carries the core's `error`, else its `reason` (e.g. 409 { reason: "open_position" }).
      const field = (k: "error" | "reason"): string | null =>
        body && typeof body === "object" && k in body && typeof (body as Record<string, unknown>)[k] === "string"
          ? ((body as Record<string, unknown>)[k] as string)
          : null;
      const message = field("error") ?? field("reason") ?? `core request failed (${res.status})`;
      throw new CoreClientError(message, res.status, body);
    }
    return res;
  }

  async function call<T>(path: string, init: RequestInit): Promise<T> {
    const res = await callRaw(path, init);
    return (await safeJson(res)) as T;
  }

  return {
    get<T = unknown>(path: string) {
      return call<T>(path, { method: "GET" });
    },
    post<T = unknown>(path: string, body?: unknown) {
      return call<T>(path, {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify(body ?? {}),
      });
    },
    put<T = unknown>(path: string, body?: unknown) {
      return call<T>(path, {
        method: "PUT",
        headers: { "content-type": "application/json" },
        body: JSON.stringify(body ?? {}),
      });
    },
    async getText(path: string) {
      const res = await callRaw(path, { method: "GET" });
      return res.text();
    },
  };
}

/** Parse a JSON response body without throwing on an empty/invalid body. */
async function safeJson(res: Response): Promise<unknown> {
  try {
    const text = await res.text();
    return text ? JSON.parse(text) : null;
  } catch {
    return null;
  }
}

let cached: CoreClient | null = null;

/**
 * The app's singleton core client, configured from env. Lazily built so that
 * importing this module (e.g. for types) does not require the env to be present.
 *
 * The cached cookie/session here is intentionally ONE core session shared by the
 * whole app (BasTrade is single-operator). This is deliberately NOT per-request
 * isolation: every operator request flows through the same core login, so we keep
 * a single warm session rather than logging into the core per browser request.
 */
export function getCoreClient(): CoreClient {
  if (!cached) {
    cached = createCoreClient({
      baseURL: coreBaseURL(),
      password: coreDashboardPassword(),
    });
  }
  return cached;
}
