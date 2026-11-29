// T0b — TickRecorder: records market ticks to daily NDJSON for later replay.
//
// Isolation from trading: it opens its OWN SmartAPI WebSocket 2.0 market-data connection
// (Angel allows up to 3 per client code), separate from the trading LtpFeed. It never touches
// the feed's cache, handlers or socket, so a recorder bug, reconnect storm or slow disk cannot
// affect the hot path. Writes go through a bounded DailyNdjsonWriter (drop + count, never block).
//
// What it records (see recorders.ts recorderStreams):
//   (a) every enabled symbol's NSE equity token (exchangeType 1),
//   (b) the NIFTY 50 spot index 99926000 (type 1, LTP mode),
//   (c) the near + next NIFTY futures contracts from the scrip master (NFO, type 2),
//   (d) any extra exchangeType:token pairs from RECORDER_EXTRA_TOKENS.
// Ticks are keyed by exchangeType:token — tokens are unique only within an exchange, so an NSE
// and an NFO token with the same number are different streams (07-futures-code-impact §2.1).
//
// When it runs: only on IST weekdays inside the window (default 09:00–15:45), and only when
// the store holds TODAY's session (jwt + feed token from POST /api/session). No session, a
// stale session or no streams → it opens nothing. A periodic check (default 30 s) starts it
// once the operator logs in, stops it after the close, and reconnects with the new tokens when
// the session is re-minted. Drops reconnect with full-jitter exponential backoff; a socket that
// goes silent for staleTimeoutMs is recycled.
//
// Record line (one JSON object per tick, <dir>/<IST day>/ticks.ndjson):
//   {"recv_ts_us":1764475200123456,"ex":2,"token":"58875","ltp":26110.1,"mode":3,
//    "exch_ts_ms":1764475200000,"seq":123,"ltq":65,"atp":26100.5,"vol":4242,"oi":15000000}
// ltq/atp/vol need Quote or SnapQuote mode; oi needs SnapQuote.

import { istDate, nseCalendar } from "../util/calendar.ts";
import WebSocket from "ws";
import { instrumentKey, parseMarketTick, type MarketTick } from "../broker/wsTick.ts";
import type { AngelSession } from "../store/repositories.ts";
import { redactTokens } from "../util/redact.ts";
import type { WriterStats } from "./ndjsonWriter.ts";
import { istDateOf } from "./ndjsonWriter.ts";
import { nowUs } from "./trace.ts";

const DEFAULT_URL = "wss://smartapisocket.angelone.in/smart-stream";
const PING_INTERVAL_MS = 10_000;
const IST_OFFSET_MS = 5.5 * 60 * 60 * 1000;
const HHMM_RE = /^([01]\d|2[0-3]):([0-5]\d)$/;

// ── pure helpers ─────────────────────────────────────────────────────────────────────────

export interface RecordingWindow {
  /** IST "HH:MM", inclusive. */
  start: string;
  /** IST "HH:MM", exclusive. */
  end: string;
}

/** Parse "HH:MM-HH:MM" (IST). Throws on junk or an empty/inverted window. */
export function parseRecordingWindow(s: string): RecordingWindow {
  const [a, b, ...rest] = s.split("-").map((x) => x.trim());
  if (rest.length > 0 || !a || !b || !HHMM_RE.test(a) || !HHMM_RE.test(b) || a >= b) {
    throw new Error(`invalid recording window "${s}" (want HH:MM-HH:MM, start before end, IST)`);
  }
  return { start: a, end: b };
}

/** True on an NSE trading day (the shared calendar: weekends + holidays closed) with start <= HH:MM < end. */
export function isInRecordingWindow(
  now: Date,
  w: RecordingWindow,
  isTradingDay: (istDate: string) => boolean = (d) => nseCalendar().isTradingDay(d),
): boolean {
  if (!isTradingDay(istDate(now))) return false;
  const ist = new Date(now.getTime() + IST_OFFSET_MS);
  const hhmm = ist.toISOString().slice(11, 16);
  return hhmm >= w.start && hhmm < w.end;
}

/** Full-jitter exponential backoff: uniform in [base, min(cap, base·2^attempt)]. */
export function jitteredBackoffMs(attempt: number, baseMs: number, maxMs: number, rand: () => number = Math.random): number {
  const ceil = Math.min(maxMs, baseMs * 2 ** Math.max(0, attempt));
  const r = Math.min(1, Math.max(0, rand()));
  return Math.round(baseMs + r * Math.max(0, ceil - baseMs));
}

export type SubscriptionMode = 1 | 2 | 3;

export interface RecorderStream {
  exchangeType: number;
  token: string;
  mode: SubscriptionMode;
  /** Human label for stats (symbol / contract), optional. */
  label?: string;
}

export interface SubscribeFrame {
  correlationID: string;
  action: 1;
  params: { mode: number; tokenList: { exchangeType: number; tokens: string[] }[] };
}

/**
 * SmartAPI subscribe frames: one per mode (ascending), tokens grouped by exchangeType in
 * first-seen order, de-duplicated by exchangeType:token, at most maxTokensPerFrame per frame.
 */
export function buildSubscribeFrames(
  streams: readonly RecorderStream[],
  correlationID: string,
  maxTokensPerFrame = 200,
): SubscribeFrame[] {
  const seen = new Set<string>();
  const byMode = new Map<number, RecorderStream[]>();
  for (const s of streams) {
    const k = instrumentKey(s.exchangeType, s.token);
    if (seen.has(k)) continue;
    seen.add(k);
    let list = byMode.get(s.mode);
    if (!list) byMode.set(s.mode, (list = []));
    list.push(s);
  }
  const frames: SubscribeFrame[] = [];
  for (const mode of [...byMode.keys()].sort((a, b) => a - b)) {
    const list = byMode.get(mode)!;
    for (let i = 0; i < list.length; i += maxTokensPerFrame) {
      const chunk = list.slice(i, i + maxTokensPerFrame);
      const byEx = new Map<number, string[]>();
      for (const s of chunk) {
        let toks = byEx.get(s.exchangeType);
        if (!toks) byEx.set(s.exchangeType, (toks = []));
        toks.push(s.token);
      }
      frames.push({
        correlationID,
        action: 1,
        params: { mode, tokenList: [...byEx].map(([exchangeType, tokens]) => ({ exchangeType, tokens })) },
      });
    }
  }
  return frames;
}

/** "2:12345,1:2885" → pairs. Junk entries are skipped. */
export function parseExtraTokens(s: string | undefined): { exchangeType: number; token: string }[] {
  if (!s) return [];
  const out: { exchangeType: number; token: string }[] = [];
  for (const part of s.split(",")) {
    const m = /^\s*(\d+):(\d+)\s*$/.exec(part);
    if (m) out.push({ exchangeType: Number(m[1]), token: m[2]! });
  }
  return out;
}

/** One recorded tick (the on-disk line). */
export interface TickRecord {
  recv_ts_us: number;
  ex: number;
  token: string;
  ltp: number;
  mode: number;
  exch_ts_ms: number;
  seq: number;
  ltq?: number;
  atp?: number;
  vol?: number;
  oi?: number;
}

export function tickToRecord(t: MarketTick, recvTsUs: number): TickRecord {
  const r: TickRecord = {
    recv_ts_us: recvTsUs,
    ex: t.exchangeType,
    token: t.token,
    ltp: t.ltp,
    mode: t.mode,
    exch_ts_ms: t.exchangeTimestamp,
    seq: t.sequenceNumber,
  };
  if (t.lastTradedQty !== undefined) r.ltq = t.lastTradedQty;
  if (t.avgTradedPrice !== undefined) r.atp = t.avgTradedPrice;
  if (t.volume !== undefined) r.vol = t.volume;
  if (t.openInterest !== undefined) r.oi = t.openInterest;
  return r;
}

// ── the recorder ─────────────────────────────────────────────────────────────────────────

export interface TickSink {
  push(rec: TickRecord): boolean;
  start(): void;
  stop(): Promise<void>;
  stats(): WriterStats;
}

export interface TickRecorderDeps {
  /** Today's session from the store (angelSessionRepo.get). Undefined → start nothing. */
  getSession: () => AngelSession | undefined;
  apiKey: string;
  clientCode: string;
  /** WS 2.0 endpoint. Defaults to the live SmartAPI URL; tests point it at a mock. */
  url?: string;
  /** Streams to subscribe, evaluated at every (re)connect. */
  streams: () => readonly RecorderStream[];
  writer: TickSink;
  window: RecordingWindow;
  now?: () => Date;
  /** Window/session re-check cadence (ms). 0 = only on start() and manual check(). Default 30 s. */
  checkIntervalMs?: number;
  reconnectBaseMs?: number;
  reconnectMaxMs?: number;
  /** Recycle a socket that has been silent this long while open (ms). Default 60 s. */
  staleTimeoutMs?: number;
  /**
   * The reconnect backoff resets only after the first tick on a connection, or after the socket
   * has stayed open this long (ms). Default 30 s. Resetting on mere "open" would let a server that
   * accepts and immediately closes drive a reconnect every 1–2 s all day.
   */
  stableAfterMs?: number;
  /**
   * N4 — gate for opening (and keeping) the socket, e.g. the free-disk floor. While it returns
   * false the recorder stays idle with idleReason "disk_low". Default: always true.
   */
  canConnect?: () => boolean;
  rand?: () => number;
}

export type TickRecorderState = "idle" | "connecting" | "open" | "waiting_reconnect";
export type TickRecorderIdleReason =
  | "not_started"
  | "stopped"
  | "no_session"
  | "stale_session"
  | "outside_window"
  | "no_streams"
  | "disk_low"
  | null;

export interface StreamStats {
  label: string | null;
  ticks: number;
  lastTickUs: number | null;
  lastLtp: number | null;
}

export interface TickRecorderStats {
  state: TickRecorderState;
  idleReason: TickRecorderIdleReason;
  connects: number;
  reconnects: number;
  ticks: number;
  badFrames: number;
  textFrames: number;
  subscribed: number;
  /** Current reconnect attempt (0 after a healthy connection). */
  backoffAttempt: number;
  lastError: string | null;
  writer: WriterStats;
  streams: Record<string, StreamStats>;
}

export class TickRecorder {
  private readonly url: string;
  private readonly now: () => Date;
  private readonly checkIntervalMs: number;
  private readonly reconnectBaseMs: number;
  private readonly reconnectMaxMs: number;
  private readonly staleTimeoutMs: number;
  private readonly stableAfterMs: number;
  private readonly rand: () => number;

  private started = false;
  private stopped = false;
  private state: TickRecorderState = "idle";
  private idleReason: TickRecorderIdleReason = "not_started";
  private ws: WebSocket | null = null;
  private wsJwt: string | null = null;
  private session: AngelSession | null = null;
  private attempt = 0;
  private checkTimer: ReturnType<typeof setInterval> | null = null;
  private pingTimer: ReturnType<typeof setInterval> | null = null;
  private reconnectTimer: ReturnType<typeof setTimeout> | null = null;
  private staleTimer: ReturnType<typeof setTimeout> | null = null;
  private stableTimer: ReturnType<typeof setTimeout> | null = null;
  /** No tick yet on the current connection. */
  private awaitingFirstTick = false;

  private connects = 0;
  private reconnects = 0;
  private ticks = 0;
  private badFrames = 0;
  private textFrames = 0;
  private subscribed = 0;
  private lastError: string | null = null;
  private readonly streamStats = new Map<string, StreamStats>();

  constructor(private readonly deps: TickRecorderDeps) {
    this.url = deps.url ?? DEFAULT_URL;
    this.now = deps.now ?? (() => new Date());
    this.checkIntervalMs = deps.checkIntervalMs ?? 30_000;
    this.reconnectBaseMs = deps.reconnectBaseMs ?? 1_000;
    this.reconnectMaxMs = deps.reconnectMaxMs ?? 60_000;
    this.staleTimeoutMs = deps.staleTimeoutMs ?? 60_000;
    this.stableAfterMs = deps.stableAfterMs ?? 30_000;
    this.rand = deps.rand ?? Math.random;
  }

  /** Begin the window/session scheduler (and the writer's flush timer). */
  start(): void {
    if (this.started) return;
    this.started = true;
    this.stopped = false;
    this.deps.writer.start();
    if (this.checkIntervalMs > 0) {
      this.checkTimer = setInterval(() => this.check(), this.checkIntervalMs);
      (this.checkTimer as { unref?: () => void }).unref?.();
    }
    this.check();
  }

  /** Close the socket, stop every timer and flush the writer. Idempotent. */
  async stop(): Promise<void> {
    this.stopped = true;
    if (this.checkTimer) {
      clearInterval(this.checkTimer);
      this.checkTimer = null;
    }
    this.disconnect("stopped");
    if (this.started) {
      this.started = false;
      await this.deps.writer.stop();
    }
  }

  /** Evaluate window + session; connect, keep, or disconnect accordingly. */
  check(): void {
    if (!this.started || this.stopped) return;
    const now = this.now();
    if (!isInRecordingWindow(now, this.deps.window)) return this.disconnect("outside_window");
    let canConnect = true;
    try {
      canConnect = this.deps.canConnect?.() ?? true;
    } catch {
      canConnect = false;
    }
    if (!canConnect) return this.disconnect("disk_low");
    let session: AngelSession | undefined;
    try {
      session = this.deps.getSession();
    } catch {
      session = undefined;
    }
    if (!session) return this.disconnect("no_session");
    if (!isSameIstDay(session.generatedAt, now)) return this.disconnect("stale_session");

    if (this.wsJwt !== null && this.wsJwt !== session.jwtToken) {
      // Re-minted session: drop the old socket and reconnect with the new tokens.
      this.disconnect(null);
    }
    this.session = session;
    if (this.ws || this.reconnectTimer) return; // connected/connecting, or a retry is pending
    this.connect(session);
  }

  stats(): TickRecorderStats {
    const streams: Record<string, StreamStats> = {};
    for (const [k, v] of this.streamStats) streams[k] = { ...v };
    return {
      state: this.state,
      idleReason: this.state === "idle" ? this.idleReason : null,
      connects: this.connects,
      reconnects: this.reconnects,
      ticks: this.ticks,
      badFrames: this.badFrames,
      textFrames: this.textFrames,
      subscribed: this.subscribed,
      backoffAttempt: this.attempt,
      lastError: this.lastError,
      writer: this.deps.writer.stats(),
      streams,
    };
  }

  // ── internals ───────────────────────────────────────────────────────────────────────

  private connect(session: AngelSession): void {
    let streams: readonly RecorderStream[];
    try {
      streams = this.deps.streams();
    } catch (e) {
      this.lastError = this.safe(e);
      streams = [];
    }
    const frames = buildSubscribeFrames(streams, "bt-recorder");
    if (frames.length === 0) {
      this.state = "idle";
      this.idleReason = "no_streams";
      return;
    }
    this.subscribed = new Set(streams.map((s) => instrumentKey(s.exchangeType, s.token))).size;
    for (const s of streams) {
      const k = instrumentKey(s.exchangeType, s.token);
      const prev = this.streamStats.get(k);
      if (!prev) this.streamStats.set(k, { label: s.label ?? null, ticks: 0, lastTickUs: null, lastLtp: null });
      else if (s.label && !prev.label) prev.label = s.label;
    }

    this.state = "connecting";
    this.idleReason = null;
    this.wsJwt = session.jwtToken;
    const ws = new WebSocket(this.url, {
      headers: {
        // Raw jwt, NO "Bearer" (same header auth as the trading feed).
        Authorization: session.jwtToken,
        "x-api-key": this.deps.apiKey,
        "x-client-code": this.deps.clientCode,
        "x-feed-token": session.feedToken,
      },
    });
    this.ws = ws;

    ws.on("open", () => {
      if (this.ws !== ws) return;
      this.connects += 1;
      this.state = "open";
      // R4 — do NOT reset the backoff here: only after the first tick or stableAfterMs.
      this.awaitingFirstTick = true;
      if (this.stableTimer) clearTimeout(this.stableTimer);
      this.stableTimer = setTimeout(() => {
        this.stableTimer = null;
        if (this.ws === ws) this.attempt = 0;
      }, this.stableAfterMs);
      (this.stableTimer as { unref?: () => void }).unref?.();
      for (const f of frames) ws.send(JSON.stringify(f));
      this.startPing(ws);
      this.resetStale(ws);
    });

    ws.on("message", (data: WebSocket.RawData, isBinary: boolean) => {
      const rxUs = nowUs();
      if (this.ws !== ws) return;
      this.resetStale(ws);
      if (!isBinary) {
        this.textFrames += 1;
        return;
      }
      const buf = toBuffer(data);
      const tick = buf ? parseMarketTick(buf) : null;
      if (!tick) {
        this.badFrames += 1;
        return;
      }
      this.ticks += 1;
      if (this.awaitingFirstTick) {
        this.awaitingFirstTick = false;
        this.attempt = 0;
      }
      const k = instrumentKey(tick.exchangeType, tick.token);
      let st = this.streamStats.get(k);
      if (!st) this.streamStats.set(k, (st = { label: null, ticks: 0, lastTickUs: null, lastLtp: null }));
      st.ticks += 1;
      st.lastTickUs = rxUs;
      st.lastLtp = tick.ltp;
      this.deps.writer.push(tickToRecord(tick, rxUs));
    });

    ws.on("error", (err) => {
      this.lastError = this.safe(err);
    });

    ws.on("close", () => {
      if (this.ws !== ws) return;
      this.clearSocketTimers();
      this.ws = null;
      this.wsJwt = null;
      if (this.stopped || !this.started) return;
      this.scheduleReconnect();
    });
  }

  private scheduleReconnect(): void {
    if (this.reconnectTimer) return;
    this.state = "waiting_reconnect";
    const delay = jitteredBackoffMs(this.attempt, this.reconnectBaseMs, this.reconnectMaxMs, this.rand);
    this.attempt += 1;
    this.reconnectTimer = setTimeout(() => {
      this.reconnectTimer = null;
      if (this.stopped || !this.started) return;
      this.reconnects += 1;
      this.state = "idle";
      this.check();
    }, delay);
    (this.reconnectTimer as { unref?: () => void }).unref?.();
  }

  private disconnect(reason: TickRecorderIdleReason): void {
    if (this.reconnectTimer) {
      clearTimeout(this.reconnectTimer);
      this.reconnectTimer = null;
    }
    this.clearSocketTimers();
    if (this.ws) {
      const ws = this.ws;
      this.ws = null;
      ws.removeAllListeners();
      ws.on("error", () => {}); // a late error on a discarded socket must not crash the process
      try {
        ws.terminate();
      } catch {
        /* already closed */
      }
    }
    this.wsJwt = null;
    this.state = "idle";
    if (reason !== null) this.idleReason = reason;
  }

  private startPing(ws: WebSocket): void {
    this.stopPing();
    this.pingTimer = setInterval(() => {
      if (ws.readyState === ws.OPEN) ws.send("ping");
    }, PING_INTERVAL_MS);
    (this.pingTimer as { unref?: () => void }).unref?.();
  }

  private stopPing(): void {
    if (this.pingTimer) {
      clearInterval(this.pingTimer);
      this.pingTimer = null;
    }
  }

  private resetStale(ws: WebSocket): void {
    if (this.staleTimer) clearTimeout(this.staleTimer);
    if (this.staleTimeoutMs <= 0) return;
    this.staleTimer = setTimeout(() => {
      this.staleTimer = null;
      this.lastError = "stale: no message within staleTimeoutMs";
      try {
        ws.terminate(); // close handler schedules the reconnect
      } catch {
        /* gone */
      }
    }, this.staleTimeoutMs);
    (this.staleTimer as { unref?: () => void }).unref?.();
  }

  private clearSocketTimers(): void {
    this.stopPing();
    if (this.stableTimer) {
      clearTimeout(this.stableTimer);
      this.stableTimer = null;
    }
    if (this.staleTimer) {
      clearTimeout(this.staleTimer);
      this.staleTimer = null;
    }
  }

  private safe(e: unknown): string {
    const raw = e instanceof Error ? e.message : String(e);
    return redactTokens(raw, this.session);
  }
}

function isSameIstDay(generatedAt: string, now: Date): boolean {
  const t = Date.parse(generatedAt);
  return Number.isFinite(t) && istDateOf(new Date(t)) === istDateOf(now);
}

function toBuffer(data: WebSocket.RawData): Buffer | null {
  if (Buffer.isBuffer(data)) return data;
  if (data instanceof ArrayBuffer) return Buffer.from(data);
  if (Array.isArray(data)) return Buffer.concat(data);
  return null;
}
