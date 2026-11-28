// Structured logger (Task H.4). One JSON line per event: `{ts, level, event, ...fields}`.
//
// Why a tiny in-house logger and not a dep: BasTrade is a single Bun process; we need ~3
// log shapes (info/warn/error), recursive secret redaction, and a swappable sink for tests.
// Pulling in pino/winston/etc. is bigger than the surface they cover here.
//
// Redaction (defence in depth): money-safety guarantee — no secret EVER appears in stdout
// or test capture. Keys are matched case-insensitively against a sensible default set
// (webhookSecret/jwt/jwtToken/feedToken/refreshToken/totp/totpSecret/mpin/apiKey/password/
// secret/sessionSecret) and the comparison walks nested objects + arrays.
//
// The audit_log layer still does its own redaction at the storage boundary; this logger
// covers the stdout/observability boundary. Belts AND braces.
//
// v2 Batch A: every line emitted inside an active trace (see traceContext.ts) carries a
// `traceId` field automatically, so one alert's log lines can be grepped end to end.

import { currentTraceId } from "./traceContext.ts";

export interface LogSink {
  write(line: string): void;
}

const STDOUT_SINK: LogSink = {
  write(line: string): void {
    process.stdout.write(line);
  },
};

const DEFAULT_REDACT_KEYS: readonly string[] = [
  "secret",
  "password",
  "webhooksecret",
  "jwt",
  "jwttoken",
  "refreshtoken",
  "feedtoken",
  "totp",
  "totpsecret",
  "mpin",
  "apikey",
  "sessionsecret",
  // Defense-in-depth: HTTP credential headers. No emitter logs these today, but if any
  // ever does (e.g. dumps `req.headers` for debugging), the values must not leak.
  "authorization",
  "cookie",
  "setcookie",
  "bearer",
];

export type LogLevel = "info" | "warn" | "error";

export interface LoggerDeps {
  /** Where to write each line. Defaults to process.stdout. Tests inject a buffer sink. */
  sink?: LogSink;
  /**
   * Extra keys to redact ON TOP of the defaults. Matched case-insensitively. Default keys
   * cannot be unset (they are baked in for safety).
   */
  redactKeys?: readonly string[];
}

export class Logger {
  private readonly sink: LogSink;
  private readonly redactSet: Set<string>;

  constructor(deps: LoggerDeps = {}) {
    this.sink = deps.sink ?? STDOUT_SINK;
    this.redactSet = new Set(DEFAULT_REDACT_KEYS);
    for (const k of deps.redactKeys ?? []) this.redactSet.add(k.toLowerCase());
  }

  info(event: string, fields: Record<string, unknown> = {}): void {
    this.emit("info", event, fields);
  }
  warn(event: string, fields: Record<string, unknown> = {}): void {
    this.emit("warn", event, fields);
  }
  error(event: string, fields: Record<string, unknown> = {}): void {
    this.emit("error", event, fields);
  }

  private emit(level: LogLevel, event: string, fields: Record<string, unknown>): void {
    const safe = redactWith(fields, this.redactSet) as Record<string, unknown>;
    const traceId = currentTraceId();
    const line = JSON.stringify(
      traceId === null
        ? { ts: new Date().toISOString(), level, event, ...safe }
        : { ts: new Date().toISOString(), level, event, traceId, ...safe },
    );
    this.sink.write(line + "\n");
  }
}

const DEFAULT_REDACT_SET: ReadonlySet<string> = new Set(DEFAULT_REDACT_KEYS);

/** Recursive deep-clone-with-redaction. Returns "***" wherever a redact key matches. */
function redactWith(input: unknown, keys: ReadonlySet<string>): unknown {
  if (input === null || input === undefined) return input;
  if (Array.isArray(input)) return input.map((v) => redactWith(v, keys));
  if (typeof input === "object") {
    const out: Record<string, unknown> = {};
    for (const [k, v] of Object.entries(input as Record<string, unknown>)) {
      if (keys.has(k.toLowerCase())) {
        out[k] = "***";
      } else {
        out[k] = redactWith(v, keys);
      }
    }
    return out;
  }
  return input;
}

/**
 * Key-based redaction with the default secret key set — shared with the tracer so trace
 * attrs get the same guarantee as log fields.
 */
export function redactFields(input: unknown): unknown {
  return redactWith(input, DEFAULT_REDACT_SET);
}

// Module-level singleton — keeps emit-sites terse (`getLogger().info(...)`) and lets tests
// swap a buffer-sink logger in via setLogger() before exercising the app.
let _logger: Logger = new Logger();

export function getLogger(): Logger {
  return _logger;
}
export function setLogger(l: Logger): void {
  _logger = l;
}
