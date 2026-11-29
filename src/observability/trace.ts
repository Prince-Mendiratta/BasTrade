// High-resolution tracer (v2 Batch A — millisecond observability).
//
// One trace per alert. The webhook mints a sortable ULID trace id at receipt; every stage
// along the hot path (and every asynchronous follow-up: fills, protective orders, exits,
// reconciler repairs) appends a "mark" to that trace.
//
// ── Clock ─────────────────────────────────────────────────────────────────────────────
// Timestamps are epoch MICROseconds computed as `performance.timeOrigin + performance.now()`
// — the wall-clock origin of the process plus the monotonic high-resolution timer. They are
// never `Date.now()` alone (ms resolution, and it can step under NTP). Durations are taken
// from the monotonic timer only. Epoch µs (~1.8e15) is well inside 2^53, so a JS number
// holds it exactly.
//
// ── Recording never blocks the hot path ─────────────────────────────────────────────────
// mark() is a monotonic-clock read + an array push. Nothing is serialised or written on the
// caller's stack. Events sit in a bounded in-memory buffer and are batch-flushed into the
// append-only `trace_events` table by a timer, or — when the buffer reaches `batchSize` — by
// a deferred (setTimeout 0) flush that runs on a LATER macrotask, never inside the request.
// If the buffer is full, new events are DROPPED and counted; the caller never waits.
// A flush failure is swallowed and counted (the batch is dropped, not retried forever).
// stop() performs a final synchronous flush — wired to SIGTERM in src/index.ts.
//
// ── Secrets ─────────────────────────────────────────────────────────────────────────────
// attrs are redacted at the storage boundary (flush time, off the hot path): secret-named
// keys via the logger's key-redaction, and the live jwt/feed tokens via util/redact.ts.

import type { Database, Statement } from "bun:sqlite";
import { getLogger, redactFields } from "./logger.ts";
import { redactTokens, type RedactableTokens } from "../util/redact.ts";

/** Small flat-ish attribute map attached to a mark. Must be JSON-serialisable. */
export type TraceAttrs = Record<string, unknown>;

/** Fixed trace ids for system-level samples (never collide with ULIDs, which have no ':'). */
export const SYSTEM_TRACE = {
  feed: "sys:feed",
  clock: "sys:clock",
} as const;

const TIME_ORIGIN_MS = performance.timeOrigin;

/** Epoch microseconds for a `performance.now()` reading. */
export function monoToEpochUs(monoMs: number): number {
  return Math.round((TIME_ORIGIN_MS + monoMs) * 1000);
}

/** Current epoch time in microseconds (timeOrigin + monotonic timer). */
export function nowUs(): number {
  return monoToEpochUs(performance.now());
}

// ── ULID ────────────────────────────────────────────────────────────────────────────────
// 48-bit ms timestamp (10 chars) + 80 random bits (16 chars), Crockford base32. Monotonic:
// within the same millisecond the random part is incremented, so ids are strictly sortable.

const CROCKFORD = "0123456789ABCDEFGHJKMNPQRSTVWXYZ";
let lastUlidMs = -1;
const lastRand = new Uint8Array(16); // 16 base32 digits (0..31)

function incrementRand(): void {
  for (let i = 15; i >= 0; i -= 1) {
    const v = lastRand[i]!;
    if (v < 31) {
      lastRand[i] = v + 1;
      return;
    }
    lastRand[i] = 0;
  }
}

/** A new sortable ULID-style trace id (26 chars). */
export function newTraceId(): string {
  let ms = Math.floor(TIME_ORIGIN_MS + performance.now());
  if (ms <= lastUlidMs) {
    // Same (or, defensively, an earlier) millisecond: keep the time part, bump the random part.
    ms = lastUlidMs;
    incrementRand();
  } else {
    lastUlidMs = ms;
    crypto.getRandomValues(lastRand);
    for (let i = 0; i < 16; i += 1) lastRand[i] = lastRand[i]! & 31;
    // Leave headroom so same-ms increments cannot overflow the top digit in practice.
    lastRand[0] = lastRand[0]! & 15;
  }
  let time = "";
  let t = ms;
  for (let i = 0; i < 10; i += 1) {
    time = CROCKFORD[t % 32]! + time;
    t = Math.floor(t / 32);
  }
  let rand = "";
  for (let i = 0; i < 16; i += 1) rand += CROCKFORD[lastRand[i]!]!;
  return time + rand;
}

// ── Events / sink ───────────────────────────────────────────────────────────────────────

/** In-memory event, as buffered. */
interface TraceEvent {
  traceId: string;
  seq: number;
  stage: string;
  tsUs: number;
  durUs: number | null;
  attrs: TraceAttrs | null;
}

/** A persisted `trace_events` row. */
export interface TraceEventRow {
  id: number;
  trace_id: string;
  seq: number;
  stage: string;
  ts_us: number;
  dur_us: number | null;
  attrs: string | null;
}

export interface TraceSink {
  record(traceId: string, stage: string, tsUs: number, durUs: number | null, attrs: TraceAttrs | null): void;
}

/**
 * A handle on one trace. Cheap to create. `mark()` records a stage with the monotonic
 * duration since this handle's previous mark (null for the first). `measure()` records a
 * stage whose duration is an externally measured value (tick age, exchange lag, …) and does
 * not disturb the mark-to-mark chain.
 */
export class Trace {
  private lastMono: number | null = null;
  private readonly startMono: number;
  /** Epoch µs at which this handle was created (≈ webhook receipt for a fresh trace). */
  readonly startUs: number;
  /** Outcome noted by the webhook (decision/reason) — attached to the response mark. */
  outcome: { decision: string; reason: string | null } | null = null;

  constructor(
    readonly id: string,
    private readonly sink: TraceSink,
  ) {
    this.startMono = performance.now();
    this.startUs = monoToEpochUs(this.startMono);
  }

  // R1a review — every recording method swallows a sink failure: tracing must never be able to
  // change the outcome of the code it observes.
  mark(stage: string, attrs?: TraceAttrs): void {
    try {
      const mono = performance.now();
      const durUs = this.lastMono === null ? null : Math.round((mono - this.lastMono) * 1000);
      this.lastMono = mono;
      this.sink.record(this.id, stage, monoToEpochUs(mono), durUs, attrs ?? null);
    } catch {
      /* observability failure — swallowed by design */
    }
  }

  /** Record a stage at an explicit epoch-µs timestamp (e.g. socket receipt time). */
  markAt(stage: string, tsUs: number, attrs?: TraceAttrs): void {
    try {
      this.sink.record(this.id, stage, Math.round(tsUs), null, attrs ?? null);
    } catch {
      /* observability failure — swallowed by design */
    }
  }

  /** Record a measured duration (µs) as its own stage. */
  measure(stage: string, durUs: number, attrs?: TraceAttrs): void {
    try {
      this.sink.record(this.id, stage, nowUs(), Math.round(durUs), attrs ?? null);
    } catch {
      /* observability failure — swallowed by design */
    }
  }

  /** Note the webhook outcome (read when the response mark is written). */
  setOutcome(decision: string, reason: string | null): void {
    this.outcome = { decision, reason };
  }

  /** Monotonic µs since this handle was created. */
  elapsedUs(): number {
    return Math.round((performance.now() - this.startMono) * 1000);
  }
}

export interface TraceRecorderDeps {
  /** Target DB. Omitted → the recorder discards everything (safe default for un-wired code). */
  db?: Database;
  /** Timer flush cadence (ms). 0 disables the timer (tests flush manually). Default 250. */
  flushIntervalMs?: number;
  /** Hard cap on buffered events; beyond it new events are dropped + counted. Default 10 000. */
  maxBuffer?: number;
  /** Buffer size that triggers a deferred flush. Default 256. */
  batchSize?: number;
  /** Live session tokens to scrub from serialised attrs (defence in depth). */
  tokens?: () => RedactableTokens | null | undefined;
}

export interface TraceRecorderStats {
  buffered: number;
  /** Events lost for any reason (buffer full, unserialisable, failed write). */
  dropped: number;
  flushed: number;
  /** Failed batch writes (closed db, disk full, …). */
  flushErrors: number;
  /** Events skipped because their attrs could not be serialised (BigInt, cycle, …). */
  badEvents: number;
}

/** At most one trace_flush_error log line per this window. */
const FLUSH_ERROR_LOG_INTERVAL_MS = 60_000;

const INSERT_SQL =
  "INSERT INTO trace_events (trace_id, seq, stage, ts_us, dur_us, attrs) VALUES (?, ?, ?, ?, ?, ?)";

export class TraceRecorder implements TraceSink {
  private readonly db: Database | undefined;
  private readonly flushIntervalMs: number;
  private readonly maxBuffer: number;
  private readonly batchSize: number;
  private readonly tokens: (() => RedactableTokens | null | undefined) | undefined;
  private buffer: TraceEvent[] = [];
  private seq = 0;
  private dropped = 0;
  private flushed = 0;
  private flushErrors = 0;
  private badEvents = 0;
  private lastErrorLogAt = -Infinity;
  private timer: ReturnType<typeof setInterval> | null = null;
  private deferred: ReturnType<typeof setTimeout> | null = null;
  private insert: Statement | null = null;

  constructor(deps: TraceRecorderDeps = {}) {
    this.db = deps.db;
    this.flushIntervalMs = deps.flushIntervalMs ?? 250;
    this.maxBuffer = Math.max(1, deps.maxBuffer ?? 10_000);
    this.batchSize = Math.max(1, deps.batchSize ?? 256);
    this.tokens = deps.tokens;
  }

  /** Mint a fresh trace (new ULID). */
  newTrace(): Trace {
    return new Trace(newTraceId(), this);
  }

  /** A new handle on an existing trace id (asynchronous follow-up events). */
  resume(traceId: string): Trace {
    return new Trace(traceId, this);
  }

  /** Hot path: append one event. Never throws, never writes, never blocks. */
  record(traceId: string, stage: string, tsUs: number, durUs: number | null, attrs: TraceAttrs | null): void {
    if (!this.db) return;
    if (this.buffer.length >= this.maxBuffer) {
      this.dropped += 1;
      return;
    }
    this.seq += 1;
    this.buffer.push({ traceId, seq: this.seq, stage, tsUs, durUs, attrs });
    if (this.buffer.length >= this.batchSize && this.deferred === null) {
      this.deferred = setTimeout(() => {
        this.deferred = null;
        this.flush();
      }, 0);
    }
  }

  /** Begin the periodic flush timer (unref'd — never holds the process open). */
  start(): void {
    if (this.timer || this.flushIntervalMs <= 0 || !this.db) return;
    this.timer = setInterval(() => this.flush(), this.flushIntervalMs);
    (this.timer as { unref?: () => void }).unref?.();
  }

  /** Stop timers and flush whatever is buffered (graceful shutdown). */
  stop(): void {
    if (this.timer) {
      clearInterval(this.timer);
      this.timer = null;
    }
    if (this.deferred) {
      clearTimeout(this.deferred);
      this.deferred = null;
    }
    this.flush();
  }

  /**
   * Write every buffered event in ONE transaction. Returns the number written. Off the hot
   * path by construction (timer, deferred, shutdown, or a dashboard read). Never throws.
   */
  flush(): number {
    if (!this.db || this.buffer.length === 0) return 0;
    const batch = this.buffer;
    this.buffer = [];

    // 1. Serialise each event on its own: one bad attrs value (BigInt, a cycle) skips only
    //    that event, never the whole batch.
    let tokens: RedactableTokens | null = null;
    try {
      tokens = this.tokens?.() ?? null;
    } catch {
      tokens = null;
    }
    const ready: { e: TraceEvent; attrs: string | null }[] = [];
    for (const e of batch) {
      try {
        ready.push({ e, attrs: serialiseAttrs(e.attrs, tokens) });
      } catch (err) {
        this.badEvents += 1;
        this.dropped += 1;
        this.logFlushError("serialise", err, e.stage);
      }
    }
    if (ready.length === 0) return 0;

    // 2. Write the good ones in ONE transaction.
    try {
      const insert = this.insert ?? (this.insert = this.db.prepare(INSERT_SQL));
      this.db.transaction(() => {
        for (const { e, attrs } of ready) {
          insert.run(e.traceId, e.seq, e.stage, e.tsUs, e.durUs, attrs);
        }
      })();
      this.flushed += ready.length;
      return ready.length;
    } catch (err) {
      // Closed DB, disk full, … — observability must never take the trading path down.
      this.insert = null;
      this.flushErrors += 1;
      this.dropped += ready.length;
      this.logFlushError("write", err);
      return 0;
    }
  }

  /** Log a flush problem at most once per minute (the counters carry the totals). */
  private logFlushError(kind: "serialise" | "write", err: unknown, stage?: string): void {
    const at = Date.now();
    if (at - this.lastErrorLogAt < FLUSH_ERROR_LOG_INTERVAL_MS) return;
    this.lastErrorLogAt = at;
    try {
      getLogger().warn("trace_flush_error", {
        kind,
        ...(stage !== undefined ? { stage } : {}),
        message: err instanceof Error ? err.message : String(err),
        badEvents: this.badEvents,
        flushErrors: this.flushErrors,
      });
    } catch {
      /* logging must not throw out of flush either */
    }
  }

  /** Delete events older than `retentionDays`. Returns rows deleted. Never throws. */
  prune(retentionDays: number, atUs: number = nowUs()): number {
    if (!this.db) return 0;
    const cutoff = atUs - retentionDays * 86_400_000_000;
    try {
      return this.db.query("DELETE FROM trace_events WHERE ts_us < ?").run(cutoff).changes;
    } catch {
      this.flushErrors += 1;
      return 0;
    }
  }

  stats(): TraceRecorderStats {
    return {
      buffered: this.buffer.length,
      dropped: this.dropped,
      flushed: this.flushed,
      flushErrors: this.flushErrors,
      badEvents: this.badEvents,
    };
  }
}

function serialiseAttrs(attrs: TraceAttrs | null, tokens: RedactableTokens | null): string | null {
  if (attrs === null) return null;
  const json = JSON.stringify(redactFields(attrs));
  return tokens ? redactTokens(json, tokens) : json;
}

// Module-level fallback — a recorder with no DB (discards). Production wiring passes a real
// recorder explicitly (bootstrap.ts → createApp/OrderManager/LtpFeed/reconciler), so tests
// that never wire one pay nothing and leak no timers.
let _tracer: TraceRecorder = new TraceRecorder({});

export function getTracer(): TraceRecorder {
  return _tracer;
}
export function setTracer(t: TraceRecorder): void {
  _tracer = t;
}
