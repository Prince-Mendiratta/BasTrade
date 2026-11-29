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
}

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

/** The SmartAPI envelope shape (research §8). `data` varies per endpoint. */
export interface SmartApiEnvelope<T> {
  status: boolean;
  message: string;
  errorcode: string;
  data: T;
}

export class SmartApiRest {
  private readonly fetchImpl: typeof fetch;

  constructor(private readonly deps: SmartApiRestDeps) {
    this.fetchImpl = deps.fetchImpl ?? fetch;
  }

  /**
   * POST `path` with `body`, attaching the required SmartAPI headers, and return the
   * envelope's `data`. Throws BrokerError on `status:false`. `authed` controls whether
   * the Authorization bearer is sent (login itself is unauthed).
   */
  async post<T>(path: string, body: unknown, opts: { authed?: boolean } = {}): Promise<T> {
    const authed = opts.authed ?? true;
    const res = await this.fetchImpl(`${this.deps.baseUrl}${path}`, {
      method: "POST",
      headers: this.headers(authed),
      body: JSON.stringify(body),
    });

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
    } catch {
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

  private headers(authed: boolean): Record<string, string> {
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
      h["Authorization"] = `Bearer ${this.deps.getJwt()}`;
    }
    return h;
  }
}
