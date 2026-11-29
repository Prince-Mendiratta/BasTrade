// T0b — I/O adapters for the live canary. Thin wrappers over existing public APIs only
// (SmartApiRest's constructor + post, WSOrderUpdates' onEvent hook); nothing in the trading
// path is modified.

import { SmartApiRest } from "../broker/smartApiRest.ts";
import { WSOrderUpdates } from "../broker/orderUpdates.ts";
import { nowUs } from "../observability/trace.ts";
import type { OrderUpdateTap, RestCapture } from "./canary.ts";

/** Never captured: the login request/response carries the MPIN, TOTP and session tokens. */
const UNCAPTURED_PATH_PARTS = ["loginByPassword", "generateTokens"];

export interface CapturingRestDeps {
  baseUrl: string;
  apiKey: string;
  getJwt: () => string;
  fetchImpl?: typeof fetch;
  /**
   * Spacing between reads of the same endpoint (SmartApiRest's 1 req/s limiter, default 1000 ms).
   * Only the in-process dry-run mock sets 0; a live canary keeps Angel's limit.
   */
  readMinIntervalMs?: number;
}

/**
 * A SmartApiRest whose fetch records every request body and the full response envelope
 * (status, message, errorcode, data) — SmartApiRest.post itself only returns `data` and throws
 * on status:false, so this is how the canary keeps the raw Angel responses for its fixture.
 * Captures are redacted later, when the fixture is written.
 */
export function makeCapturingRest(deps: CapturingRestDeps): { rest: SmartApiRest; captures: RestCapture[] } {
  const captures: RestCapture[] = [];
  const base = deps.fetchImpl ?? fetch;
  const capturing = (async (input: RequestInfo | URL, init?: RequestInit): Promise<Response> => {
    const url = typeof input === "string" ? input : input instanceof URL ? input.href : input.url;
    const path = new URL(url).pathname;
    const skip = UNCAPTURED_PATH_PARTS.some((p) => path.includes(p));
    let request: unknown = null;
    if (!skip && typeof init?.body === "string") {
      try {
        request = JSON.parse(init.body);
      } catch {
        request = init.body;
      }
    }
    let res: Response;
    try {
      res = await base(input, init);
    } catch (e) {
      if (!skip) captures.push({ path, request, httpStatus: null, response: null, atUs: nowUs(), error: e instanceof Error ? e.message : String(e) });
      throw e;
    }
    if (!skip) {
      const text = await res.clone().text();
      let response: unknown = text;
      try {
        response = JSON.parse(text);
      } catch {
        /* keep the text */
      }
      captures.push({ path, request, httpStatus: res.status, response, atUs: nowUs() });
    }
    return res;
  }) as typeof fetch;
  const rest = new SmartApiRest({
    baseUrl: deps.baseUrl,
    apiKey: deps.apiKey,
    getJwt: deps.getJwt,
    fetchImpl: capturing,
    ...(deps.readMinIntervalMs !== undefined ? { readMinIntervalMs: deps.readMinIntervalMs } : {}),
  });
  return { rest, captures };
}

export interface OrderUpdateTapDeps {
  url: string;
  jwtToken: string;
  feedToken: string;
  apiKey: string;
  clientCode: string;
  /** Give up on the first handshake after this long (ms). Default 8000. */
  connectTimeoutMs?: number;
}

/**
 * Listen to the SmartAPI order-update WebSocket with the existing WSOrderUpdates client and
 * hand every raw message to the canary. The client's broker seam is a no-op: the canary only
 * records; it never acts on an update.
 */
export function wsOrderUpdateTap(deps: OrderUpdateTapDeps): OrderUpdateTap {
  let client: WSOrderUpdates | null = null;
  return {
    async start(onMessage) {
      client = new WSOrderUpdates({
        broker: { emitOrderUpdate: () => {} },
        jwtToken: deps.jwtToken,
        feedToken: deps.feedToken,
        apiKey: deps.apiKey,
        clientCode: deps.clientCode,
        url: deps.url,
        onEvent: (e) => {
          if (e.type === "message") onMessage(e.raw, nowUs());
        },
      });
      const c = client;
      let timer: ReturnType<typeof setTimeout> | null = null;
      const timeout = new Promise<never>((_, reject) => {
        timer = setTimeout(() => reject(new Error("order-update WebSocket handshake timed out")), deps.connectTimeoutMs ?? 8000);
      });
      try {
        await Promise.race([c.start(), timeout]);
      } catch (e) {
        c.stop();
        client = null;
        throw e;
      } finally {
        if (timer) clearTimeout(timer);
      }
    },
    stop() {
      client?.stop();
      client = null;
    },
  };
}

/** The host's public IPv4 as seen from outside (first service that answers). */
export async function lookupPublicIp(
  urls: readonly string[] = ["https://api.ipify.org", "https://ifconfig.me/ip"],
  fetchImpl: typeof fetch = fetch,
): Promise<string> {
  let last: unknown = null;
  for (const u of urls) {
    try {
      const res = await fetchImpl(u, { signal: AbortSignal.timeout(5000), headers: { "User-Agent": "bastrade-canary" } });
      if (!res.ok) throw new Error(`HTTP ${res.status} from ${u}`);
      const ip = (await res.text()).trim();
      if (/^\d{1,3}(\.\d{1,3}){3}$/.test(ip)) return ip;
      throw new Error(`unexpected answer from ${u}`);
    } catch (e) {
      last = e;
    }
  }
  throw last instanceof Error ? last : new Error("public IP lookup failed");
}
