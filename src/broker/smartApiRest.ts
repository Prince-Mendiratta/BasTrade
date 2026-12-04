// Lean fetch-based SmartAPI REST client.
//
// Why not the official `smartapi-javascript` SDK (research §9): it hardcodes the WS URL,
// resolves public/local IP + MAC on construct via `public-ip`/`address` (network
// side-effects that can hang in a sandbox), ships no types, and its axios interceptor
// resolves BOTH success and business errors (200 + `status:false`) to `response.data`
// without throwing — so callers must inspect the envelope themselves anyway. A small
// fetch client gives us: a configurable base URL (point at a Bun.serve mock in tests),
// explicit header control, and one place to enforce the `{status, errorcode}` contract.
//
// Decision: we took the LEAN path and do NOT use the SDK at runtime. See ARCHITECTURE
// note in the task report. `smartapi-javascript` is removed from dependencies.

import { isSessionAuthCode } from "./authErrors.ts";

export interface SmartApiRestDeps {
  /** REST base, e.g. "https://apiconnect.angelone.in". Tests point this at a mock. */
  baseUrl: string;
  /** SmartAPI app key → sent as the `X-PrivateKey` header. */
  apiKey: string;
  /** Returns the current JWT (from the daily session). Empty string before login. */
  getJwt: () => string;
  /** Injectable for tests; defaults to global fetch. */
  fetchImpl?: typeof fetch;
  /**
   * Placeholder client IPs / MAC. SmartAPI requires the headers to be present; the
   * registered static IP (research §7) governs acceptance, not these values. Overridable
   * for production wiring.
   */
  clientLocalIp?: string;
  clientPublicIp?: string;
  macAddress?: string;
  /**
   * Wave 2 R1a — hard timeout (ms) for order MUTATIONS (placeOrder / modifyOrder / cancelOrder).
   * Default 3000. A timed-out order is AMBIGUOUS (it may exist at the broker): the caller resolves
   * it by ordertag — this client never retries it.
   */
  orderTimeoutMs?: number;
  /** Wave 2 R1a — hard timeout (ms) for every other call (reads, login). Default 5000. */
  readTimeoutMs?: number;
  /**
   * R1 review 2 (H3) — minimum spacing (ms) between calls to the SAME rate-limited read endpoint
   * (getOrderBook / getTradeBook / getPosition / getHolding: 1 req/s each), shared by every caller
   * of this client (supervisor, resolver, poller). Default 1000.
   */
  readMinIntervalMs?: number;
  /**
   * Wave 2 R3a — called when an AUTHED call fails with a session error (AG8001 and relatives, see
   * authErrors.ts), with the JWT that call carried. Resolves true once a fresh session exists (the
   * SessionManager's single-flight re-mint). A retry-safe call (a read, or a cancel) is then re-sent
   * ONCE with the new JWT; placeOrder / modifyOrder are never re-sent here (an auth-rejected order
   * did not happen — the caller's R1 path handles it). A hook that throws counts as false.
   */
  onAuthError?: (info: { code: string; path: string; jwt: string }) => Promise<boolean>;
}

/** R1 review 2 (H3) — the read endpoints Angel rate-limits to about 1 request per second. */
const RATE_LIMITED_READS: ReadonlySet<string> = new Set([
  "/rest/secure/angelbroking/order/v1/getOrderBook",
  "/rest/secure/angelbroking/order/v1/getTradeBook",
  "/rest/secure/angelbroking/order/v1/getPosition",
  "/rest/secure/angelbroking/portfolio/v1/getHolding",
]);

/** Default hard timeouts (Wave 2 R1a). */
export const DEFAULT_ORDER_TIMEOUT_MS = 3000;
export const DEFAULT_READ_TIMEOUT_MS = 5000;

/** Order-mutation endpoints — the ones under the order timeout. */
const ORDER_MUTATION_PATHS: ReadonlySet<string> = new Set([
  "/rest/secure/angelbroking/order/v1/placeOrder",
  "/rest/secure/angelbroking/order/v1/modifyOrder",
  "/rest/secure/angelbroking/order/v1/cancelOrder",
]);

/**
 * Thrown when SmartAPI returns a business error: HTTP 200 with `status:false` and an
 * `errorcode` (research §8). Carries the broker's `errorcode` so callers can branch
 * (e.g. AG8001 = session expired).
 */
export class BrokerError extends Error {
  constructor(
    public readonly errorcode: string,
    message: string,
  ) {
    super(message);
    this.name = "BrokerError";
  }
}

/**
 * Error codes after which the request MAY have taken effect at the broker: the hard timeout, a
 * transport failure (reset / refused — we cannot tell which), an unreadable or empty response,
 * and a gateway 5xx. For an order these mean "outcome unknown": resolve by ordertag, never
 * re-POST blindly. Everything else (a business `status:false`, a 4xx, a local validation error,
 * a plain Error) is a DEFINITE failure.
 */
const AMBIGUOUS_CODES: ReadonlySet<string> = new Set([
  "TIMEOUT",
  "NETWORK",
  "INVALID_JSON",
  "EMPTY_RESPONSE",
  // R1a review M2 — Angel's generic server-side failures ("Something went wrong, please try
  // after sometime" and kin): the order may have been accepted, so they are NOT a rejection.
  "AB1004",
  "AB2000",
  "AB2001",
]);

/** R3a — calls that must never be re-sent automatically after a re-mint (a cancel is idempotent). */
const NEVER_RETRY_PATHS: ReadonlySet<string> = new Set([
  "/rest/secure/angelbroking/order/v1/placeOrder",
  "/rest/secure/angelbroking/order/v1/modifyOrder",
]);

export function isAmbiguousBrokerError(e: unknown): boolean {
  if (!(e instanceof BrokerError)) return false;
  return AMBIGUOUS_CODES.has(e.errorcode) || /^HTTP_5\d\d$/.test(e.errorcode);
}

/** The SmartAPI envelope shape (research §8). `data` varies per endpoint. */
export interface SmartApiEnvelope<T> {
  status: boolean;
  message: string;
  errorcode: string;
  data: T;
}

export class SmartApiRest {
  private readonly fetchImpl: typeof fetch;
  /** Per-endpoint next allowed send time (ms, performance clock). */
  private readonly nextSlot = new Map<string, number>();

  constructor(private readonly deps: SmartApiRestDeps) {
    this.fetchImpl = deps.fetchImpl ?? fetch;
  }

  /**
   * POST `path` with `body`, attaching the required SmartAPI headers, and return the
   * envelope's `data`. Throws BrokerError on `status:false`. `authed` controls whether
   * the Authorization bearer is sent (login itself is unauthed).
   */
  async post<T>(path: string, body: unknown, opts: { authed?: boolean; timeoutMs?: number } = {}): Promise<T> {
    return this.request<T>("POST", path, body, opts);
  }

  /**
   * GET `path` (no body). Angel's read endpoints (getOrderBook, getPosition, getTradeBook,
   * getHolding) are GET-only: a POST to them is rejected by Angel's gateway with an HTML
   * "Request Rejected" page (HTTP 200), seen live on 2026-12-04.
   */
  async get<T>(path: string, opts: { authed?: boolean; timeoutMs?: number } = {}): Promise<T> {
    return this.request<T>("GET", path, undefined, opts);
  }

  private async request<T>(method: "GET" | "POST", path: string, body: unknown, opts: { authed?: boolean; timeoutMs?: number }): Promise<T> {
    const authed = opts.authed ?? true;
    const jwt = authed ? this.deps.getJwt() : "";
    try {
      return await this.postOnce<T>(method, path, body, authed, jwt, opts.timeoutMs);
    } catch (e) {
      // R3a — a dead session: tell the SessionManager (single-flight re-mint), retry a safe call once.
      if (!authed || !this.deps.onAuthError || !(e instanceof BrokerError) || !isSessionAuthCode(e.errorcode)) throw e;
      let fresh = false;
      try {
        fresh = await this.deps.onAuthError({ code: e.errorcode, path, jwt });
      } catch {
        fresh = false;
      }
      if (!fresh || NEVER_RETRY_PATHS.has(path)) throw e;
      return this.postOnce<T>(method, path, body, true, this.deps.getJwt(), opts.timeoutMs);
    }
  }

  private async postOnce<T>(method: "GET" | "POST", path: string, body: unknown, authed: boolean, jwt: string, timeoutMsOpt: number | undefined): Promise<T> {
    await this.rateLimit(path);
    // Wave 2 R1a — every call has a hard deadline covering the response headers AND the body.
    // One attempt only: nothing here ever re-sends a request.
    const timeoutMs = timeoutMsOpt ?? this.timeoutMsFor(path);
    const signal = AbortSignal.timeout(timeoutMs);
    let res: Response;
    try {
      res = await this.fetchImpl(`${this.deps.baseUrl}${path}`, {
        method,
        headers: this.headers(authed, jwt),
        ...(method === "POST" ? { body: JSON.stringify(body) } : {}),
        signal,
      });
    } catch (e) {
      throw transportError(path, e, signal, timeoutMs);
    }

    // Transport-level failure (non-2xx). The SDK swallows these; we surface them.
    if (!res.ok) {
      throw new BrokerError(`HTTP_${res.status}`, `SmartAPI ${path} failed: HTTP ${res.status}`);
    }

    // v2 Batch A — a non-JSON body (e.g. an HTML/plain "Invalid Token" page when there is no
    // session) or a null/non-object envelope is a typed BrokerError, not a raw SyntaxError /
    // TypeError ("Failed to parse JSON", "null is not an object (evaluating 'envelope.status')").
    let parsed: unknown;
    try {
      parsed = await res.json();
    } catch (e) {
      // A body that stalled past the deadline is a TIMEOUT, not a parse error.
      if (signal.aborted) throw transportError(path, e, signal, timeoutMs);
      throw new BrokerError("INVALID_JSON", `SmartAPI ${path} returned a non-JSON body (HTTP ${res.status})`);
    }
    if (parsed === null || typeof parsed !== "object") {
      throw new BrokerError("EMPTY_RESPONSE", `SmartAPI ${path} returned an empty/non-object envelope`);
    }
    const envelope = parsed as SmartApiEnvelope<T>;
    if (envelope.status !== true) {
      throw new BrokerError(
        envelope.errorcode || "UNKNOWN",
        envelope.message || `SmartAPI ${path} returned status:false`,
      );
    }
    return envelope.data;
  }

  /** Reserve this endpoint's next slot and wait for it (no-op for order mutations / login). */
  private async rateLimit(path: string): Promise<void> {
    if (!RATE_LIMITED_READS.has(path)) return;
    const gap = this.deps.readMinIntervalMs ?? 1000;
    if (gap <= 0) return;
    const now = performance.now();
    const slot = Math.max(now, this.nextSlot.get(path) ?? 0);
    this.nextSlot.set(path, slot + gap);
    if (slot > now) await new Promise((r) => setTimeout(r, slot - now));
  }

  /** The hard timeout applied to `path`: the order timeout for order mutations, else the read timeout. */
  timeoutMsFor(path: string): number {
    return ORDER_MUTATION_PATHS.has(path)
      ? (this.deps.orderTimeoutMs ?? DEFAULT_ORDER_TIMEOUT_MS)
      : (this.deps.readTimeoutMs ?? DEFAULT_READ_TIMEOUT_MS);
  }

  private headers(authed: boolean, jwt: string): Record<string, string> {
    const h: Record<string, string> = {
      "Content-Type": "application/json",
      Accept: "application/json",
      "X-UserType": "USER",
      "X-SourceID": "WEB",
      "X-PrivateKey": this.deps.apiKey,
      "X-ClientLocalIP": this.deps.clientLocalIp ?? "127.0.0.1",
      "X-ClientPublicIP": this.deps.clientPublicIp ?? "127.0.0.1",
      "X-MACAddress": this.deps.macAddress ?? "00:00:00:00:00:00",
    };
    if (authed) {
      h["Authorization"] = `Bearer ${jwt}`;
    }
    return h;
  }
}

/** Map a fetch / body-read rejection to a typed BrokerError: TIMEOUT when our deadline fired, else NETWORK. */
function transportError(path: string, e: unknown, signal: AbortSignal, timeoutMs: number): BrokerError {
  if (signal.aborted || (e instanceof Error && (e.name === "TimeoutError" || e.name === "AbortError"))) {
    return new BrokerError("TIMEOUT", `SmartAPI ${path} timed out after ${timeoutMs} ms`);
  }
  const msg = e instanceof Error ? e.message : String(e);
  return new BrokerError("NETWORK", `SmartAPI ${path} transport failure: ${msg}`);
}
