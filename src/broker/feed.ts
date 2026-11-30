// WebSocket LTP feed — the warm in-memory price cache (implements LtpSource).
//
// Why a lean `ws`-based client (not the SDK's WebSocketV2): the SDK hardcodes the WS URL
// (untestable) and Bun's native WebSocket cannot set the custom handshake headers
// SmartAPI's header auth needs. The `ws` package supports handshake headers and is
// verified to work under Bun (see tests/integration/feed.test.ts — the project's biggest
// integration risk, now de-risked). NOTE: under Bun, `import "ws"` is Bun's own ws-compatible
// client: a rejected handshake surfaces only as "Expected 101 status code" (no HTTP status).
//
// Protocol (research §6 / SDK constants):
//   URL    wss://smartapisocket.angelone.in/smart-stream  (configurable for tests)
//   Headers Authorization: <raw jwt>  (NO "Bearer"), x-api-key, x-client-code, x-feed-token
//   Subscribe {action:1, params:{mode:1, tokenList:[{exchangeType, tokens:[...]}]}, correlationID}
//   Unsubscribe the same with action:0.
//   Ticks   binary LE LTP frames; last_traded_price in paise → ÷100 (parseLtpTick).
//   Keepalive: send "ping" every 10s (Angel answers "pong"); we also send a protocol ping.
//
// Wave 2 R3a hardening (audit 05 R17):
//   • jittered exponential reconnect backoff (default 0.5 s → 30 s cap) instead of a fixed 1 s;
//   • the cache is keyed by exchangeType:token — an NSE and an NFO token can be the same number;
//   • setSubscriptions() (un)subscribes the diff live; every (re)connect subscribes the current set;
//   • updateAuth() hot-swaps the jwt / feed token: an immediate reconnect, the warm cache is kept;
//   • half-open detection: no inbound frame (tick, "pong" or protocol pong) for livenessTimeoutMs →
//     terminate and reconnect;
//   • classification: a REJECTED handshake (non-101, e.g. 401) N times in a row → onAuthSuspect (the
//     FeedManager hands it to the SessionManager) instead of a tight retry loop; a network failure
//     (refused / reset) is only retried;
//   • canConnect(): with no session valid today the feed does not dial Angel with dead tokens
//     (state waiting_session) until updateAuth() or a later check finds a session.
//
// getLtp throws on an unknown symbol AND on a stale tick (older than maxStalenessMs) so the
// engine fails safe (treats "no fresh price" as a skip) rather than trading on a frozen feed.

import WebSocket from "ws";
import type { LtpSource, TickHandler, TickSource } from "./types.ts";
import { instrumentKey, parseLtpTick } from "./wsTick.ts";
import { getTracer, nowUs, SYSTEM_TRACE, type TraceRecorder } from "../observability/trace.ts";
import { Backoff } from "../util/backoff.ts";

const DEFAULT_URL = "wss://smartapisocket.angelone.in/smart-stream";
const DEFAULT_PING_INTERVAL_MS = 10_000;
const DEFAULT_RECONNECT_MS = 500;
const DEFAULT_MAX_RECONNECT_MS = 30_000;
const DEFAULT_LIVENESS_MS = 30_000;
// A tick older than this is treated as "no price" (fail-safe). The live feed pushes every
// few seconds during market hours; 10s lets the engine reject a frozen/stale feed.
const DEFAULT_MAX_STALENESS_MS = 10_000;
const NSE_CM = 1; // exchangeType for NSE cash
/** A handshake the server answered with something other than 101 (Bun's client / the ws package). */
export const HANDSHAKE_REJECTED_RE = /Expected 101 status code|Unexpected server response: \d+/i;

export interface FeedSubscription {
  /** Alert symbol, e.g. "RELIANCE". */
  symbol: string;
  /** SmartAPI instrument token, e.g. "2885". */
  token: string;
  /** R3a — SmartAPI exchangeType (1 nse_cm, 2 nse_fo, …). Default 1. */
  exchangeType?: number;
}

export interface LtpFeedDeps {
  jwtToken: string;
  apiKey: string;
  clientCode: string;
  feedToken: string;
  subscriptions: readonly FeedSubscription[];
  /** WS endpoint. Defaults to the live SmartAPI URL; tests point it at a mock. */
  url?: string;
  /** Reject getLtp for ticks older than this (ms). Default 10s. */
  maxStalenessMs?: number;
  /** First (minimum) reconnect delay (ms). Default 0.5 s; it grows exponentially with jitter. */
  reconnectDelayMs?: number;
  /** R3a — reconnect delay cap (ms). Default 30 s. */
  maxReconnectDelayMs?: number;
  /** R3a — jitter source (tests pin it). */
  random?: () => number;
  /** R3a — keepalive cadence (ms). Default 10 s. */
  pingIntervalMs?: number;
  /** R3a — no inbound frame for this long → the socket is presumed half-open. Default 30 s. */
  livenessTimeoutMs?: number;
  /** R3a review H1 — an upgrade not answered within this (ms) is a failed attempt. Default 10 s. */
  handshakeTimeoutMs?: number;
  /** R3a — consecutive rejected handshakes before onAuthSuspect. Default 2. */
  authSuspectAfter?: number;
  /** R3a — the handshake keeps being rejected (likely a dead token). Called once per episode. */
  onAuthSuspect?: (why: string) => void;
  /** R3a — false → do not dial (no session valid today). Default: always true. */
  canConnect?: () => boolean;
  /** Correlation id echoed on the subscribe frame. */
  correlationID?: string;
  /** v2 Batch A — tracer for sampled tick-lag events. Defaults to the (discarding) global. */
  tracer?: TraceRecorder;
  /** v2 Batch A — record feed.tick_lag for every Nth tick (default 100; 0 disables). */
  tickSampleEvery?: number;
  /** Wave 2 R1b — called on every successful RE-connect (not the first): the supervisor re-checks. */
  onReconnect?: () => void;
}

interface CachedTick {
  ltp: number;
  /** Local receipt time (ms) — used for the staleness check. */
  receivedAt: number;
  /** v2 Batch A — local receipt time, epoch µs (high-resolution tick age). */
  receivedAtUs: number;
}

export type FeedState = "idle" | "connecting" | "open" | "backoff" | "waiting_session" | "closed";

export interface LtpFeedHealth {
  state: FeedState;
  /** Successful RE-connects (the first connect is not counted). */
  reconnects: number;
  /** Reconnect attempts scheduled after a drop / failure. */
  reconnectAttempts: number;
  /** The most recent scheduled reconnect delays (ms), oldest first (bounded). */
  delays: number[];
  /** The handshake is being rejected (likely an expired token). */
  authSuspect: boolean;
  halfOpenDetections: number;
  /** Newest tick receipt across every subscription (ms epoch), or null. */
  lastTickAt: number | null;
  /** Newest inbound frame of any kind (ms epoch), or null. */
  lastInboundAt: number | null;
  subscriptions: number;
  lastError: string | null;
  lastReconnectReason: string | null;
  /** When the current socket opened (ms epoch), or null while not open. */
  openSince: number | null;
}

export class LtpFeed implements LtpSource, TickSource {
  private readonly url: string;
  private readonly maxStalenessMs: number;
  private readonly pingIntervalMs: number;
  private readonly livenessTimeoutMs: number;
  private readonly authSuspectAfter: number;
  private readonly handshakeTimeoutMs: number;
  private readonly backoff: Backoff;
  /** R3a review H1 — ONE first-connect deferred per feed: settled by any open, a failure, a timeout or close(). */
  private firstOpen: { resolve: () => void; reject: (e: unknown) => void } | null = null;
  private handshakeTimer: ReturnType<typeof setTimeout> | null = null;
  /** key ("exchangeType:token") → symbol, in subscription order. */
  private keyToSymbol = new Map<string, string>();
  private symbolToKey = new Map<string, string>();
  private subs: FeedSubscription[] = [];
  private readonly cache = new Map<string, CachedTick>();
  // Phase 4: PaperBroker subscribes here to drive paper fills off the real feed.
  private readonly tickHandlers: TickHandler[] = [];
  private auth: { jwtToken: string; feedToken: string };

  private ws: WebSocket | null = null;
  private pingTimer: ReturnType<typeof setInterval> | null = null;
  private reconnectTimer: ReturnType<typeof setTimeout> | null = null;
  /** R1b — has a connection ever opened (so the next open is a REconnect)? */
  private openedOnce = false;
  private closed = false;
  private started = false;
  private state: FeedState = "idle";
  private reconnects = 0;
  private reconnectAttempts = 0;
  private readonly delays: number[] = [];
  private rejections = 0;
  private authSuspect = false;
  private halfOpenDetections = 0;
  private lastInboundAt: number | null = null;
  private lastError: string | null = null;
  private lastReconnectReason: string | null = null;
  private openSince: number | null = null;
  /** Injectable clock (ms) for deterministic staleness tests. */
  private now: () => number;
  private readonly tracer: TraceRecorder;
  private readonly tickSampleEvery: number;
  private tickCount = 0;

  constructor(private readonly deps: LtpFeedDeps) {
    this.url = deps.url ?? DEFAULT_URL;
    this.maxStalenessMs = deps.maxStalenessMs ?? DEFAULT_MAX_STALENESS_MS;
    this.pingIntervalMs = Math.max(5, deps.pingIntervalMs ?? DEFAULT_PING_INTERVAL_MS);
    this.livenessTimeoutMs = Math.max(10, deps.livenessTimeoutMs ?? DEFAULT_LIVENESS_MS);
    this.authSuspectAfter = Math.max(1, deps.authSuspectAfter ?? 2);
    this.handshakeTimeoutMs = Math.max(10, deps.handshakeTimeoutMs ?? 10_000);
    this.backoff = new Backoff({
      baseMs: deps.reconnectDelayMs ?? DEFAULT_RECONNECT_MS,
      capMs: deps.maxReconnectDelayMs ?? Math.max(DEFAULT_MAX_RECONNECT_MS, deps.reconnectDelayMs ?? 0),
      ...(deps.random ? { random: deps.random } : {}),
    });
    this.now = () => Date.now();
    this.tracer = deps.tracer ?? getTracer();
    this.tickSampleEvery = deps.tickSampleEvery ?? 100;
    this.auth = { jwtToken: deps.jwtToken, feedToken: deps.feedToken };
    this.applySubs(deps.subscriptions);
  }

  /** Open the WebSocket and resolve once it is connected (and the subscribe is sent). */
  connect(): Promise<void> {
    this.closed = false;
    this.started = true;
    const p = new Promise<void>((resolve, reject) => {
      this.firstOpen = { resolve, reject };
    });
    this.open();
    return p;
  }

  private settleFirst(err?: unknown): void {
    const f = this.firstOpen;
    if (!f) return;
    this.firstOpen = null;
    if (err === undefined) f.resolve();
    else f.reject(err);
  }

  /**
   * R3a — hot-swap the session tokens. Same tokens on a live socket → no-op. Otherwise the current
   * socket is replaced at once (backoff reset); the cached prices stay (bounded by maxStalenessMs).
   */
  updateAuth(auth: { jwtToken: string; feedToken: string }): void {
    const same = auth.jwtToken === this.auth.jwtToken && auth.feedToken === this.auth.feedToken;
    if (same && this.state !== "waiting_session" && !this.authSuspect) return;
    this.auth = { jwtToken: auth.jwtToken, feedToken: auth.feedToken };
    this.rejections = 0;
    this.authSuspect = false;
    if (!this.started || this.closed) return;
    this.backoff.reset();
    this.forceReconnect("auth_swap");
  }

  /** R3a — replace the subscription set; the diff is (un)subscribed on the open socket. */
  setSubscriptions(subscriptions: readonly FeedSubscription[]): void {
    const before = new Map(this.keyToSymbol);
    this.applySubs(subscriptions);
    const removed: FeedSubscription[] = [];
    const added: FeedSubscription[] = [];
    for (const [key, symbol] of before) {
      if (this.keyToSymbol.get(key) !== symbol) {
        if (!this.keyToSymbol.has(key)) removed.push(fromKey(key, symbol));
        this.cache.delete(key);
      }
    }
    for (const s of this.subs) if (before.get(keyOfSub(s)) !== s.symbol) added.push(s);
    if (removed.length > 0) this.sendSubscription(0, removed);
    if (added.length > 0) this.sendSubscription(1, added);
  }

  /** R3a — the current subscription set. */
  subscriptions(): readonly FeedSubscription[] {
    return this.subs;
  }

  /** R3a — drop the socket and dial again now (the no-tick watchdog). */
  reconnectNow(reason: string): void {
    if (!this.started || this.closed) return;
    this.forceReconnect(reason);
  }

  /**
   * TickSource: subscribe to every incoming tick. Returns an unsubscribe fn. Used by
   * PaperBroker to drive simulated fills off the real WebSocket feed.
   */
  onTick(handler: TickHandler): () => void {
    this.tickHandlers.push(handler);
    return () => {
      const i = this.tickHandlers.indexOf(handler);
      if (i >= 0) this.tickHandlers.splice(i, 1);
    };
  }

  /** LtpSource: latest rupee LTP for `symbol`; throws if unknown or stale (fail-safe). */
  getLtp(symbol: string): number {
    const key = this.symbolToKey.get(symbol);
    const tick = key === undefined ? undefined : this.cache.get(key);
    if (!tick) {
      throw new Error(`LtpFeed: no LTP for symbol "${symbol}" (unsubscribed or no tick yet)`);
    }
    if (this.now() - tick.receivedAt > this.maxStalenessMs) {
      throw new Error(`LtpFeed: stale LTP for symbol "${symbol}" (older than ${this.maxStalenessMs}ms)`);
    }
    return tick.ltp;
  }

  /**
   * F3 review MEDIUM-4 — the last cached price for `symbol` and its age, WITHOUT the staleness rule
   * (getLtp throws past maxStalenessMs). For pricing an exit on a stale feed only. Never throws.
   */
  getLastLtp(symbol: string): { price: number; ageMs: number } | undefined {
    const key = this.symbolToKey.get(symbol);
    const tick = key === undefined ? undefined : this.cache.get(key);
    return tick ? { price: tick.ltp, ageMs: Math.max(0, this.now() - tick.receivedAt) } : undefined;
  }

  /** R3a — the same rule by instrument key (exchangeType + token). */
  getLtpByKey(exchangeType: number, token: string): number {
    const key = instrumentKey(exchangeType, token);
    const tick = this.cache.get(key);
    if (!tick) throw new Error(`LtpFeed: no LTP for ${key}`);
    if (this.now() - tick.receivedAt > this.maxStalenessMs) {
      throw new Error(`LtpFeed: stale LTP for ${key} (older than ${this.maxStalenessMs}ms)`);
    }
    return tick.ltp;
  }

  /**
   * v2 Batch A — µs since the cached tick for `symbol` was received, or undefined if none.
   * Pure observability: it never throws and does not apply the staleness rule.
   */
  getTickAgeUs(symbol: string): number | undefined {
    const key = this.symbolToKey.get(symbol);
    const tick = key === undefined ? undefined : this.cache.get(key);
    return tick ? nowUs() - tick.receivedAtUs : undefined;
  }

  /** R3a — receipt time (ms epoch) of `symbol`'s last tick, or undefined. */
  lastTickAt(symbol: string): number | undefined {
    const key = this.symbolToKey.get(symbol);
    return key === undefined ? undefined : this.cache.get(key)?.receivedAt;
  }

  /** R3a — the feed's health picture (for /api/metrics and readiness). */
  health(): LtpFeedHealth {
    let newest: number | null = null;
    for (const t of this.cache.values()) if (newest === null || t.receivedAt > newest) newest = t.receivedAt;
    return {
      state: this.state,
      reconnects: this.reconnects,
      reconnectAttempts: this.reconnectAttempts,
      delays: [...this.delays],
      authSuspect: this.authSuspect,
      halfOpenDetections: this.halfOpenDetections,
      lastTickAt: newest,
      lastInboundAt: this.lastInboundAt,
      subscriptions: this.subs.length,
      lastError: this.lastError,
      lastReconnectReason: this.lastReconnectReason,
      openSince: this.state === "open" ? this.openSince : null,
    };
  }

  /** Stop the feed (no reconnect). */
  close(): void {
    this.closed = true;
    this.state = "closed";
    this.stopPing();
    this.clearHandshakeTimer();
    this.settleFirst(new Error("LtpFeed: closed before the first connection opened"));
    if (this.reconnectTimer) {
      clearTimeout(this.reconnectTimer);
      this.reconnectTimer = null;
    }
    this.detach();
  }

  // ── internals ───────────────────────────────────────────────────────────────

  private applySubs(subscriptions: readonly FeedSubscription[]): void {
    this.subs = [];
    this.keyToSymbol = new Map();
    this.symbolToKey = new Map();
    for (const s of subscriptions) {
      const key = keyOfSub(s);
      if (this.keyToSymbol.has(key)) continue;
      this.subs.push({ symbol: s.symbol, token: s.token, exchangeType: s.exchangeType ?? NSE_CM });
      this.keyToSymbol.set(key, s.symbol);
      this.symbolToKey.set(s.symbol, key);
    }
  }

  /**
   * Internal connect used by both the initial connect() and reconnect (no closed reset). The outcome
   * of the FIRST connection settles connect()'s deferred (review H1): an open resolves it — whichever
   * socket opens; a failure, a handshake timeout or close() rejects it. Later attempts never block.
   */
  private open(): void {
    // A reconnect may have raced with close(); bail if we have since been closed.
    if (this.closed) return;
    this.state = "connecting";
    let ws: WebSocket;
    try {
      ws = new WebSocket(this.url, {
        headers: {
          // Raw jwt, NO "Bearer" prefix (research §6).
          Authorization: this.auth.jwtToken,
          "x-api-key": this.deps.apiKey,
          "x-client-code": this.deps.clientCode,
          "x-feed-token": this.auth.feedToken,
        },
      });
    } catch (e) {
      // A constructor throw (a bad URL, a blocked target) is a failed attempt like any other.
      this.lastError = errorText(e);
      this.settleFirst(e);
      this.scheduleReconnect();
      return;
    }
    this.ws = ws;
    // R3a review H1 — an upgrade the server never answers must not stay "connecting" forever.
    this.clearHandshakeTimer();
    this.handshakeTimer = setTimeout(() => {
      this.handshakeTimer = null;
      if (this.ws !== ws || this.state !== "connecting") return;
      const err = new Error(`LtpFeed: handshake timeout after ${this.handshakeTimeoutMs} ms`);
      this.lastError = err.message;
      this.rejections = 0;
      this.detach();
      this.settleFirst(err);
      this.scheduleReconnect();
    }, this.handshakeTimeoutMs);
    (this.handshakeTimer as { unref?: () => void }).unref?.();

    ws.on("open", () => {
      if (this.ws !== ws) return;
      this.clearHandshakeTimer();
      this.state = "open";
      this.openSince = this.now();
      this.lastError = null;
      this.rejections = 0;
      this.authSuspect = false;
      this.backoff.reset();
      this.lastInboundAt = this.now();
      this.sendSubscription(1, this.subs);
      this.startPing();
      if (this.openedOnce) {
        this.reconnects += 1;
        try {
          this.deps.onReconnect?.();
        } catch {
          /* a hook must not break the feed */
        }
      }
      this.openedOnce = true;
      this.settleFirst();
    });

    ws.on("message", (data: WebSocket.RawData) => {
      if (this.ws !== ws) return;
      this.lastInboundAt = this.now();
      this.onMessage(data);
    });
    ws.on("pong", () => {
      if (this.ws === ws) this.lastInboundAt = this.now();
    });

    ws.on("close", () => {
      if (this.ws !== ws) return; // a replaced socket (hot-swap / forced reconnect)
      this.clearHandshakeTimer();
      this.stopPing();
      this.ws = null;
      // Unintentional drop → reconnect + re-subscribe.
      if (!this.closed) this.scheduleReconnect();
    });

    ws.on("error", (err) => {
      if (this.ws !== ws) return;
      const msg = errorText(err);
      this.lastError = msg;
      if (HANDSHAKE_REJECTED_RE.test(msg)) {
        this.rejections += 1;
        if (this.rejections >= this.authSuspectAfter && !this.authSuspect) {
          this.authSuspect = true;
          try {
            this.deps.onAuthSuspect?.(msg);
          } catch {
            /* a hook must not break the feed */
          }
        }
      } else {
        this.rejections = 0;
      }
      // Surface the FIRST connect failure to the caller; later errors trigger reconnect via the close
      // handler (the feed keeps retrying in the background either way).
      this.settleFirst(err);
    });
  }

  private clearHandshakeTimer(): void {
    if (this.handshakeTimer) {
      clearTimeout(this.handshakeTimer);
      this.handshakeTimer = null;
    }
  }

  /** Detach the current socket (its events are ignored from now on) and terminate it. */
  private detach(): void {
    const ws = this.ws;
    this.ws = null;
    if (!ws) return;
    ws.removeAllListeners();
    ws.on("error", () => {}); // a late error on a detached socket must not become an unhandled event
    try {
      ws.terminate();
    } catch {
      /* already closed */
    }
  }

  private forceReconnect(reason: string): void {
    this.lastReconnectReason = reason;
    this.stopPing();
    if (this.reconnectTimer) {
      clearTimeout(this.reconnectTimer);
      this.reconnectTimer = null;
    }
    this.detach();
    if (!this.mayConnect()) {
      this.waitForSession();
      return;
    }
    this.open();
  }

  private sendSubscription(action: 0 | 1, list: readonly FeedSubscription[]): void {
    if (!this.ws || this.ws.readyState !== this.ws.OPEN) return;
    if (list.length === 0) return;
    const groups = new Map<number, string[]>();
    for (const s of list) {
      const ex = s.exchangeType ?? NSE_CM;
      const g = groups.get(ex) ?? [];
      g.push(s.token);
      groups.set(ex, g);
    }
    const reqBody: Record<string, unknown> = {
      action, // 1 subscribe, 0 unsubscribe
      params: {
        mode: 1, // LTP
        tokenList: [...groups].map(([exchangeType, tokens]) => ({ exchangeType, tokens })),
      },
    };
    if (this.deps.correlationID) reqBody.correlationID = this.deps.correlationID;
    this.ws.send(JSON.stringify(reqBody));
  }

  private onMessage(data: WebSocket.RawData): void {
    const rxUs = nowUs();
    // Text keepalive echoes ("ping"/"pong") are not binary frames — ignore.
    const buf = toBuffer(data);
    if (!buf) return;
    const tick = parseLtpTick(buf);
    if (!tick) return;
    const key = instrumentKey(tick.exchangeType, tick.token);
    const symbol = this.keyToSymbol.get(key);
    if (!symbol) return; // an exchange:token we did not subscribe to
    this.cache.set(key, { ltp: tick.ltp, receivedAt: this.now(), receivedAtUs: rxUs });
    // v2 Batch A — sampled receive-vs-exchange lag (exchange stamp is ms resolution).
    if (this.tickSampleEvery > 0 && ++this.tickCount % this.tickSampleEvery === 0 && tick.exchangeTimestamp > 0) {
      this.tracer.record(SYSTEM_TRACE.feed, "feed.tick_lag", rxUs, rxUs - tick.exchangeTimestamp * 1000, {
        symbol,
        exchangeTsMs: tick.exchangeTimestamp,
      });
    }
    // Phase 4: fan the tick out to subscribers (PaperBroker). Fire-and-forget — a handler
    // throwing must not poison the cache update above. Handlers can be async; we don't
    // await them here (the WebSocket read loop must stay responsive).
    for (const h of [...this.tickHandlers]) {
      try {
        const ret = h(symbol, tick.ltp);
        if (ret && typeof (ret as Promise<unknown>).catch === "function") {
          (ret as Promise<unknown>).catch(() => {
            /* swallow — observability is the handler's responsibility */
          });
        }
      } catch {
        /* swallow */
      }
    }
  }

  private startPing(): void {
    this.stopPing();
    this.pingTimer = setInterval(() => {
      const ws = this.ws;
      if (!ws || ws.readyState !== ws.OPEN) return;
      // R3a — half-open: nothing at all came back (no tick, no "pong", no protocol pong).
      if (this.lastInboundAt !== null && this.now() - this.lastInboundAt > this.livenessTimeoutMs) {
        this.halfOpenDetections += 1;
        this.forceReconnect("half_open");
        return;
      }
      try {
        ws.send("ping");
        ws.ping();
      } catch {
        /* the close handler reconnects */
      }
    }, this.pingIntervalMs);
    (this.pingTimer as { unref?: () => void }).unref?.();
  }

  private stopPing(): void {
    if (this.pingTimer) {
      clearInterval(this.pingTimer);
      this.pingTimer = null;
    }
  }

  /** No session valid today: do not dial; re-check at the backoff cap (updateAuth resumes at once). */
  private waitForSession(): void {
    this.state = "waiting_session";
    if (this.reconnectTimer) return;
    this.reconnectTimer = setTimeout(() => {
      this.reconnectTimer = null;
      if (this.closed) return;
      if (!this.mayConnect()) {
        this.waitForSession();
        return;
      }
      this.open();
    }, this.deps.maxReconnectDelayMs ?? DEFAULT_MAX_RECONNECT_MS);
    (this.reconnectTimer as { unref?: () => void }).unref?.();
  }

  /** canConnect(), fail-closed: a hook that throws (e.g. the DB closed during shutdown) means "no". */
  private mayConnect(): boolean {
    if (!this.deps.canConnect) return true;
    try {
      return this.deps.canConnect();
    } catch {
      return false;
    }
  }

  private scheduleReconnect(): void {
    if (this.closed || this.reconnectTimer) return;
    if (!this.mayConnect()) {
      this.waitForSession();
      return;
    }
    const delay = this.backoff.next();
    this.reconnectAttempts += 1;
    this.delays.push(delay);
    if (this.delays.length > 20) this.delays.shift();
    this.state = "backoff";
    this.reconnectTimer = setTimeout(() => {
      this.reconnectTimer = null;
      if (this.closed) return;
      // open() re-runs the handshake → subscribe (re-subscription). It does NOT reset the
      // `closed` flag, so a concurrent close() wins; a failure schedules the next attempt.
      this.open();
    }, delay);
  }
}

/** Bun's ws client emits an ErrorEvent (not an Error); both carry `message`. */
export function errorText(err: unknown): string {
  const m = (err as { message?: unknown } | null)?.message;
  return typeof m === "string" && m !== "" ? m : String(err);
}

function keyOfSub(s: FeedSubscription): string {
  return instrumentKey(s.exchangeType ?? NSE_CM, s.token);
}

function fromKey(key: string, symbol: string): FeedSubscription {
  const i = key.indexOf(":");
  return { symbol, exchangeType: Number(key.slice(0, i)), token: key.slice(i + 1) };
}

/** Normalise a `ws` RawData payload into a Buffer (binary frames only); null otherwise. */
function toBuffer(data: WebSocket.RawData): Buffer | null {
  if (Buffer.isBuffer(data)) return data;
  if (data instanceof ArrayBuffer) return Buffer.from(data);
  if (Array.isArray(data)) return Buffer.concat(data);
  return null;
}
