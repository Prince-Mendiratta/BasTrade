// T0b — redacted raw recorder: webhook bodies (+ arrival time) and raw order-update WebSocket
// messages, persisted to daily NDJSON files. These become golden fixtures: "replay yesterday
// exactly" (same alerts, same arrival times) and pinning the real order-update field names
// that src/broker/orderUpdates.ts mapOrderUpdate still guesses today.
//
// Hot path: recordWebhook()/recordOrderUpdate() only push a small object into a bounded buffer
// (DailyNdjsonWriter). Redaction, serialisation and the async file append all happen at flush
// time on the writer's timer. A full buffer drops and counts; the caller never waits.
//
// Disk safety (review R2/R3): a webhook BODY is stored only when it is JSON carrying the
// configured webhook secret. Anything that would fail the secret check (invalid_json, bad_secret,
// no secret configured), got a non-2xx answer, or is too large is recorded as metadata only (arrival, status, trace id,
// size, sha256) so spam cannot fill the disk; webhooks.ndjson also has a per-IST-day byte cap
// (RECORDER_WEBHOOK_MAX_MB_PER_DAY, default 20). Writers pause below the free-disk floor.
//
// Redaction (before ANYTHING is written):
//   1. key-based, on the raw text: the string value of any secret-named JSON key (secret,
//      jwt/jwtToken, feedToken, refreshToken, apiKey, clientcode, user-id, authorization, mpin,
//      totp, password, …) at any depth becomes "***";
//   2. value-based: every known secret value (the webhook secret, the session jwt + feed token,
//      the API key, the client code — from every provider, plus any value seen earlier today) is
//      replaced wherever it appears, which also covers plain-text bodies and unknown keys.
//   Both work on the raw text, so every other byte is preserved and a body can be replayed or
//   contract-tested verbatim.
//
// Files: <root>/<IST day>/webhooks.ndjson and <root>/<IST day>/order-updates.ndjson
// (dirs 0700, files 0600; gzipped once the day is over).

import type { App } from "../server/webhook.ts";
import { DailyNdjsonWriter, istDateOfUs, pruneRecordings, type WriterStats } from "./ndjsonWriter.ts";
import { nowUs } from "./trace.ts";

/** JSON keys whose string values are always redacted (compared lower-case). */
const SECRET_KEYS = [
  "secret",
  "webhooksecret",
  "password",
  "mpin",
  "totp",
  "totpsecret",
  "jwt",
  "jwttoken",
  "jwt_token",
  "refreshtoken",
  "refresh_token",
  "feedtoken",
  "feed_token",
  "apikey",
  "api_key",
  "x-api-key",
  "privatekey",
  "x-privatekey",
  "authorization",
  "cookie",
  "clientcode",
  "client_code",
  "x-client-code",
  "user-id",
  "userid",
  "user_id",
  "token",
  "accesstoken",
  "access_token",
  "auth",
  "passphrase",
  "sessionsecret",
];
const SECRET_KEY_SET = new Set(SECRET_KEYS);

// "key" : "value" with JSON string escapes. Keys are matched case-insensitively via the set.
const KEY_VALUE_RE = /"((?:[^"\\]|\\.)*)"(\s*:\s*)"((?:[^"\\]|\\.)*)"/g;
// "key" : 1234 / true / false (R5: a 4-digit MPIN or a numeric user-id is still a secret).
const KEY_SCALAR_RE = /"((?:[^"\\]|\\.)*)"(\s*:\s*)(-?\d+(?:\.\d+)?(?:[eE][+-]?\d+)?|true|false)/g;
// Plain (non-JSON) text: secret-ish key, then = or :, then a value.
const PLAIN_PAIR_RE =
  /\b(secret|webhooksecret|password|passwd|mpin|totp|token|jwt|jwttoken|feedtoken|refreshtoken|apikey|api_key|clientcode|client_code|authorization)\b(\s*[:=]\s*)("[^"]*"|'[^']*'|\S+)/gi;

/**
 * Secret values shorter than this are ignored (never shred ordinary text with "s"/"ab"). Values
 * from MIN_SECRET_LEN up to SHORT_SECRET_LEN (e.g. a 4-digit MPIN) are replaced only as a whole
 * token — not when they sit inside a longer word or number — so an order id or price that merely
 * contains the digits survives.
 */
const MIN_SECRET_LEN = 4;
const SHORT_SECRET_LEN = 6;

function isSecretKey(k: string): boolean {
  return SECRET_KEY_SET.has(k.toLowerCase());
}

const escapeRe = (v: string): string => v.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
const tokenRe = (v: string): RegExp => new RegExp(`(?<![A-Za-z0-9])${escapeRe(v)}(?![A-Za-z0-9])`, "g");

function containsSecret(text: string, v: string): boolean {
  if (!text.includes(v)) return false;
  return v.length >= SHORT_SECRET_LEN ? true : tokenRe(v).test(text);
}

function substituteValues(text: string, values: readonly string[]): string {
  let out = text;
  for (const v of values) {
    if (!out.includes(v)) continue;
    out = v.length >= SHORT_SECRET_LEN ? out.split(v).join("***") : out.replace(tokenRe(v), "***");
  }
  return out;
}

/** True if a parsed JSON value still holds a secret: a secret key with a non-redacted value, or a secret value. */
function stillLeaks(v: unknown, values: readonly string[]): boolean {
  if (typeof v === "string") return values.some((s) => containsSecret(v, s));
  if (Array.isArray(v)) return v.some((x) => stillLeaks(x, values));
  if (v !== null && typeof v === "object") {
    for (const [k, child] of Object.entries(v as Record<string, unknown>)) {
      if (values.some((s) => containsSecret(k, s))) return true;
      if (isSecretKey(k)) {
        if (child !== null && child !== "***") return true;
        continue;
      }
      if (stillLeaks(child, values)) return true;
    }
  }
  return false;
}

/** Deep-redact a parsed JSON value (secret keys → "***" unless null; secret values substituted). */
function redactParsed(v: unknown, values: readonly string[]): unknown {
  if (typeof v === "string") return substituteValues(v, values);
  if (Array.isArray(v)) return v.map((x) => redactParsed(x, values));
  if (v !== null && typeof v === "object") {
    const out: Record<string, unknown> = {};
    for (const [k, child] of Object.entries(v as Record<string, unknown>)) {
      out[substituteValues(k, values)] = isSecretKey(k) ? (child === null ? null : "***") : redactParsed(child, values);
    }
    return out;
  }
  return v;
}

/**
 * Redact a raw text payload (JSON or not). Pure; never throws.
 *  1. Byte-preserving pass: string, number and boolean values under secret-named keys → "***";
 *     known secret values (≥ 6 chars) substituted anywhere.
 *  2. If the text is JSON, it is re-parsed and checked: anything the byte-level pass could not
 *     see (an object/array under a secret key, a key or value written with JSON \u escapes)
 *     triggers a full re-serialisation of the deep-redacted value. Formatting is lost only then.
 *  3. Non-JSON text: `secret: x` / `password=y` style pairs are redacted.
 */
export function redactRawText(text: string, secrets: readonly (string | null | undefined)[]): string {
  // Longest first, so a secret containing another is replaced whole.
  const values = [...new Set(secrets.filter((s): s is string => typeof s === "string" && s.length >= MIN_SECRET_LEN))].sort(
    (a, b) => b.length - a.length,
  );
  let out = text.replace(KEY_VALUE_RE, (whole, key: string, sep: string) => (isSecretKey(key) ? `"${key}"${sep}"***"` : whole));
  out = out.replace(KEY_SCALAR_RE, (whole, key: string, sep: string) => (isSecretKey(key) ? `"${key}"${sep}"***"` : whole));
  out = substituteValues(out, values);

  const t = out.trimStart();
  if (t.startsWith("{") || t.startsWith("[")) {
    let parsed: unknown;
    try {
      parsed = JSON.parse(out);
    } catch {
      return out.replace(PLAIN_PAIR_RE, (_w, k: string, sep: string) => `${k}${sep}***`);
    }
    return stillLeaks(parsed, values) ? JSON.stringify(redactParsed(parsed, values)) : out;
  }
  return out.replace(PLAIN_PAIR_RE, (_w, k: string, sep: string) => `${k}${sep}***`);
}

export type SecretsProvider = () => readonly (string | null | undefined)[];

interface WebhookEntry {
  recvTsUs: number;
  path: string;
  /** Empty when the body was too large to keep in memory. */
  body: string;
  bytes: number;
  tooLarge: boolean;
  status: number | null;
  traceId: string | null;
}

interface OrderUpdateEntry {
  recvTsUs: number;
  raw: string;
}

export type WebhookSecretProvider = () => string | null | undefined;

export interface RawRecorderDeps {
  /** Recordings root, e.g. ./data/recordings. */
  root: string;
  /** Flush cadence (ms). 0 = manual (tests). Default 1000. */
  flushIntervalMs?: number;
  /** Order-update buffer cap. Default 10 000. */
  maxBuffer?: number;
  /**
   * Webhook buffer cap. Default 2 000 — /webhook has no rate limit, so a burst must not pile up
   * in memory between 1 s flushes; beyond it arrivals are dropped and counted.
   */
  maxWebhookBuffer?: number;
  /** Bodies longer than this (chars) are recorded as metadata only (too_large). Default 16 384. */
  maxBodyBytes?: number;
  /** Secret values to scrub (read at flush time). More can be added with addSecrets(). */
  secrets?: SecretsProvider;
  /**
   * The configured webhook secret (R3). A body is stored only if it is JSON carrying this exact
   * secret; anything else (invalid_json, bad_secret, no secret configured) is metadata only.
   * More providers can be added with addWebhookSecret() (env + DB settings).
   */
  webhookSecret?: WebhookSecretProvider;
  /** Daily byte budget for webhooks.ndjson (R3). Lines beyond it are dropped + counted. Default 20 MiB. */
  maxWebhookBytesPerDay?: number;
}

export interface RawRecorderStats {
  webhooks: WriterStats;
  orderUpdates: WriterStats;
  captureErrors: number;
  /** Webhook lines written without their body (failed secret check / too large). */
  webhookBodiesOmitted: number;
  /** Webhook lines dropped by the daily byte cap. */
  webhookCapDropped: number;
}

export const RAW_RECORDING_FILES = ["webhooks.ndjson", "order-updates.ndjson"] as const;

export type BodyOmitReason = "invalid_json" | "bad_secret" | "too_large" | "non_2xx";

export class RawRecorder {
  private readonly root: string;
  private readonly maxBodyBytes: number;
  private readonly maxWebhookBytesPerDay: number;
  private readonly providers: SecretsProvider[] = [];
  private readonly webhookSecrets: WebhookSecretProvider[] = [];
  /** Every secret value seen by any provider — a rotated jwt is still scrubbed later. */
  private readonly seen = new Set<string>();
  private readonly webhooks: DailyNdjsonWriter<WebhookEntry>;
  private readonly orderUpdates: DailyNdjsonWriter<OrderUpdateEntry>;
  private canWriteFn: () => boolean = () => true;
  private captureErrors = 0;
  private bodiesOmitted = 0;
  private capDropped = 0;
  /** IST day → webhook bytes written (only the current day or two are kept). */
  private readonly dayBytes = new Map<string, number>();

  constructor(deps: RawRecorderDeps) {
    this.root = deps.root;
    this.maxBodyBytes = deps.maxBodyBytes ?? 16_384;
    this.maxWebhookBytesPerDay = deps.maxWebhookBytesPerDay ?? 20 * 1024 * 1024;
    if (deps.secrets) this.providers.push(deps.secrets);
    if (deps.webhookSecret) this.webhookSecrets.push(deps.webhookSecret);
    const common = {
      root: deps.root,
      ...(deps.flushIntervalMs !== undefined ? { flushIntervalMs: deps.flushIntervalMs } : {}),
      maxBuffer: deps.maxBuffer ?? 10_000,
      canWrite: () => this.canWriteFn(),
    };
    this.webhooks = new DailyNdjsonWriter<WebhookEntry>({
      ...common,
      maxBuffer: deps.maxWebhookBuffer ?? 2_000,
      name: "webhooks",
      tsUsOf: (e) => e.recvTsUs,
      serialise: (e) => this.serialiseWebhook(e),
    });
    this.orderUpdates = new DailyNdjsonWriter<OrderUpdateEntry>({
      ...common,
      name: "order-updates",
      tsUsOf: (e) => e.recvTsUs,
      serialise: (e) => JSON.stringify({ recv_ts_us: e.recvTsUs, raw: redactRawText(e.raw, this.secretValues()) }),
    });
  }

  /** Register another secret-values provider (e.g. the session tokens once the DB exists). */
  addSecrets(provider: SecretsProvider): void {
    this.providers.push(provider);
  }

  /** Register another source of the configured webhook secret (e.g. the DB settings row). */
  addWebhookSecret(provider: WebhookSecretProvider): void {
    this.webhookSecrets.push(provider);
  }

  /** Free-disk floor (R2): while this returns false nothing is buffered or written. */
  setCanWrite(fn: () => boolean): void {
    this.canWriteFn = fn;
  }

  /** Hot path: buffer one webhook arrival. Never throws, never writes. */
  recordWebhook(e: { recvTsUs: number; body: string; path?: string; status?: number | null; traceId?: string | null }): void {
    const bytes = e.body.length;
    const tooLarge = bytes > this.maxBodyBytes;
    this.webhooks.push({
      recvTsUs: e.recvTsUs,
      path: e.path ?? "/webhook",
      body: tooLarge ? "" : e.body,
      bytes,
      tooLarge,
      status: e.status ?? null,
      traceId: e.traceId ?? null,
    });
  }

  /** Hot path: buffer one raw order-update message. Never throws, never writes. */
  recordOrderUpdate(raw: string, recvTsUs: number): void {
    this.orderUpdates.push({ recvTsUs, raw });
  }

  /** Count a capture failure (e.g. a webhook body that could not be read). */
  noteCaptureError(): void {
    this.captureErrors += 1;
  }

  start(): void {
    this.webhooks.start();
    this.orderUpdates.start();
  }

  async stop(): Promise<void> {
    await Promise.all([this.webhooks.stop(), this.orderUpdates.stop()]);
  }

  async flush(): Promise<void> {
    await Promise.all([this.webhooks.flush(), this.orderUpdates.flush()]);
  }

  /** Delete raw recordings (and their .gz) older than `retentionDays`. Resolves to deleted paths. */
  prune(retentionDays: number, today: string): Promise<string[]> {
    return pruneRecordings({ root: this.root, fileNames: RAW_RECORDING_FILES, retentionDays, today });
  }

  stats(): RawRecorderStats {
    return {
      webhooks: this.webhooks.stats(),
      orderUpdates: this.orderUpdates.stats(),
      captureErrors: this.captureErrors,
      webhookBodiesOmitted: this.bodiesOmitted,
      webhookCapDropped: this.capDropped,
    };
  }

  /** Flush time: body or metadata only, redacted, within the day's byte budget (null = skip). */
  private serialiseWebhook(e: WebhookEntry): string | null {
    const omit = this.omitReason(e);
    const meta = {
      recv_ts_us: e.recvTsUs,
      path: e.path,
      status: e.status,
      trace_id: e.traceId,
      bytes: e.bytes,
    };
    let line: string;
    if (omit) {
      line = JSON.stringify({
        ...meta,
        body_omitted: omit,
        ...(e.tooLarge ? {} : { body_sha256: new Bun.CryptoHasher("sha256").update(e.body).digest("hex") }),
      });
    } else {
      line = JSON.stringify({ ...meta, body: redactRawText(e.body, this.secretValues()) });
    }
    const day = istDateOfUs(e.recvTsUs);
    const used = this.dayBytes.get(day) ?? 0;
    const lineBytes = Buffer.byteLength(line) + 1; // N3 — UTF-8 bytes on disk, incl. the newline
    if (used + lineBytes > this.maxWebhookBytesPerDay) {
      this.capDropped += 1;
      return null;
    }
    if (!this.dayBytes.has(day) && this.dayBytes.size >= 2) {
      const oldest = [...this.dayBytes.keys()].sort()[0]!;
      this.dayBytes.delete(oldest);
    }
    this.dayBytes.set(day, used + lineBytes);
    if (omit) this.bodiesOmitted += 1;
    return line;
  }

  private omitReason(e: WebhookEntry): BodyOmitReason | null {
    if (e.tooLarge) return "too_large";
    let parsed: unknown;
    try {
      parsed = JSON.parse(e.body);
    } catch {
      return "invalid_json";
    }
    const got = parsed !== null && typeof parsed === "object" ? (parsed as Record<string, unknown>).secret : undefined;
    if (typeof got !== "string" || got.length === 0) return "bad_secret";
    for (const p of this.webhookSecrets) {
      let want: string | null | undefined;
      try {
        want = p();
      } catch {
        want = null;
      }
      if (typeof want === "string" && want.length > 0 && want === got) {
        // A valid secret but a non-2xx answer (e.g. invalid_strategy_id): still metadata only.
        return e.status !== null && (e.status < 200 || e.status >= 300) ? "non_2xx" : null;
      }
    }
    return "bad_secret";
  }

  private secretValues(): string[] {
    for (const p of this.providers) {
      let values: readonly (string | null | undefined)[] = [];
      try {
        values = p();
      } catch {
        values = [];
      }
      for (const v of values) if (typeof v === "string" && v.length >= MIN_SECRET_LEN) this.seen.add(v);
    }
    return [...this.seen];
  }
}

/**
 * Wrap an App so every POST to `path` has its raw body recorded with its arrival time, the
 * response status and the trace id. The handler gets the ORIGINAL request and the response is
 * returned as soon as the handler resolves: the body is read from a clone in parallel and the
 * record is pushed in a callback after the response, so the request path never waits on it.
 */
export function wrapWithWebhookRecorder(app: App, recorder: RawRecorder, path = "/webhook"): App {
  return {
    // Every other App member (e.g. the R1 order manager the supervisor shares) is passed through.
    ...app,
    fetch(req: Request): Promise<Response> {
      if (req.method !== "POST" || new URL(req.url).pathname !== path) return app.fetch(req);
      const recvTsUs = nowUs();
      let bodyP: Promise<string>;
      try {
        bodyP = req.clone().text();
      } catch {
        recorder.noteCaptureError();
        return app.fetch(req);
      }
      const resP = app.fetch(req);
      Promise.all([bodyP, resP])
        .then(([body, res]) => {
          recorder.recordWebhook({ recvTsUs, body, path, status: res.status, traceId: res.headers.get("x-trace-id") });
        })
        .catch(() => recorder.noteCaptureError());
      return resP;
    },
  };
}
