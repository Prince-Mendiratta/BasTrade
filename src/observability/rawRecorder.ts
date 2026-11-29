// T0b — redacted raw recorder: webhook bodies (+ arrival time) and raw order-update WebSocket
// messages, persisted to daily NDJSON files. These become golden fixtures: "replay yesterday
// exactly" (same alerts, same arrival times) and pinning the real order-update field names
// that src/broker/orderUpdates.ts mapOrderUpdate still guesses today.
//
// Hot path: recordWebhook()/recordOrderUpdate() only push a small object into a bounded buffer
// (DailyNdjsonWriter). Redaction, serialisation and the async file append all happen at flush
// time on the writer's timer. A full buffer drops and counts; the caller never waits.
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
// Files: <root>/<IST day>/webhooks.ndjson and <root>/<IST day>/order-updates.ndjson.

import type { App } from "../server/webhook.ts";
import { DailyNdjsonWriter, pruneRecordings, type WriterStats } from "./ndjsonWriter.ts";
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
];
const SECRET_KEY_SET = new Set(SECRET_KEYS);

// "key" : "value" with JSON string escapes. Keys are matched case-insensitively via the set.
const KEY_VALUE_RE = /"((?:[^"\\]|\\.)*)"(\s*:\s*)"((?:[^"\\]|\\.)*)"/g;

/** Secret values shorter than this are ignored (never shred ordinary text with "s"/"ab"). */
const MIN_SECRET_LEN = 6;

/**
 * Redact a raw text payload (JSON or not). Byte-preserving apart from the replaced values.
 * Pure; never throws.
 */
export function redactRawText(text: string, secrets: readonly (string | null | undefined)[]): string {
  let out = text.replace(KEY_VALUE_RE, (whole, key: string, sep: string) =>
    SECRET_KEY_SET.has(key.toLowerCase()) ? `"${key}"${sep}"***"` : whole,
  );
  // Longest first, so a secret containing another is replaced whole.
  const values = [...new Set(secrets.filter((s): s is string => typeof s === "string" && s.length >= MIN_SECRET_LEN))].sort(
    (a, b) => b.length - a.length,
  );
  for (const v of values) {
    if (out.includes(v)) out = out.split(v).join("***");
  }
  return out;
}

export type SecretsProvider = () => readonly (string | null | undefined)[];

interface WebhookEntry {
  recvTsUs: number;
  path: string;
  body: string;
  bytes: number;
  truncated: boolean;
  status: number | null;
  traceId: string | null;
}

interface OrderUpdateEntry {
  recvTsUs: number;
  raw: string;
}

export interface RawRecorderDeps {
  /** Recordings root, e.g. ./data/recordings. */
  root: string;
  /** Flush cadence (ms). 0 = manual (tests). Default 1000. */
  flushIntervalMs?: number;
  /** Per-file buffer cap. Default 10 000. */
  maxBuffer?: number;
  /** Bodies longer than this (chars) are truncated. Default 16 384. */
  maxBodyBytes?: number;
  /** Secret values to scrub (read at flush time). More can be added with addSecrets(). */
  secrets?: SecretsProvider;
}

export interface RawRecorderStats {
  webhooks: WriterStats;
  orderUpdates: WriterStats;
  captureErrors: number;
}

export const RAW_RECORDING_FILES = ["webhooks.ndjson", "order-updates.ndjson"] as const;

export class RawRecorder {
  private readonly root: string;
  private readonly maxBodyBytes: number;
  private readonly providers: SecretsProvider[] = [];
  /** Every secret value seen by any provider — a rotated jwt is still scrubbed later. */
  private readonly seen = new Set<string>();
  private readonly webhooks: DailyNdjsonWriter<WebhookEntry>;
  private readonly orderUpdates: DailyNdjsonWriter<OrderUpdateEntry>;
  private captureErrors = 0;

  constructor(deps: RawRecorderDeps) {
    this.root = deps.root;
    this.maxBodyBytes = deps.maxBodyBytes ?? 16_384;
    if (deps.secrets) this.providers.push(deps.secrets);
    const common = {
      root: deps.root,
      ...(deps.flushIntervalMs !== undefined ? { flushIntervalMs: deps.flushIntervalMs } : {}),
      maxBuffer: deps.maxBuffer ?? 10_000,
    };
    this.webhooks = new DailyNdjsonWriter<WebhookEntry>({
      ...common,
      name: "webhooks",
      tsUsOf: (e) => e.recvTsUs,
      serialise: (e) => {
        const secrets = this.secretValues();
        return JSON.stringify({
          recv_ts_us: e.recvTsUs,
          path: e.path,
          status: e.status,
          trace_id: e.traceId,
          bytes: e.bytes,
          truncated: e.truncated,
          body: redactRawText(e.body, secrets),
        });
      },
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

  /** Hot path: buffer one webhook arrival. Never throws, never writes. */
  recordWebhook(e: { recvTsUs: number; body: string; path?: string; status?: number | null; traceId?: string | null }): void {
    const bytes = e.body.length;
    const truncated = bytes > this.maxBodyBytes;
    this.webhooks.push({
      recvTsUs: e.recvTsUs,
      path: e.path ?? "/webhook",
      body: truncated ? e.body.slice(0, this.maxBodyBytes) : e.body,
      bytes,
      truncated,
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

  /** Delete raw recordings older than `retentionDays` (0 = keep). Returns deleted paths. */
  prune(retentionDays: number, today: string): string[] {
    return pruneRecordings({ root: this.root, fileNames: RAW_RECORDING_FILES, retentionDays, today });
  }

  stats(): RawRecorderStats {
    return { webhooks: this.webhooks.stats(), orderUpdates: this.orderUpdates.stats(), captureErrors: this.captureErrors };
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
