// WebSocket LTP feed — the warm in-memory price cache (implements LtpSource).
//
// Why a lean `ws`-based client (not the SDK's WebSocketV2): the SDK hardcodes the WS URL
// (untestable) and Bun's native WebSocket cannot set the custom handshake headers
// SmartAPI's header auth needs. The `ws` package supports handshake headers and is
// verified to work under Bun (see tests/integration/feed.test.ts — the project's biggest
// integration risk, now de-risked).
//
// Protocol (research §6 / SDK constants):
//   URL    wss://smartapisocket.angelone.in/smart-stream  (configurable for tests)
//   Headers Authorization: <raw jwt>  (NO "Bearer"), x-api-key, x-client-code, x-feed-token
//   Subscribe {action:1, params:{mode:1, tokenList:[{exchangeType:1, tokens:[...]}]}, correlationID}
//   Ticks   binary LE LTP frames; last_traded_price in paise → ÷100 (parseLtpTick).
//   Keepalive: send "ping" every 10s; on drop, reconnect + re-subscribe.
//
// getLtp throws on an unknown symbol AND on a stale tick (older than maxStalenessMs) so the
// engine fails safe (treats "no fresh price" as a skip) rather than trading on a frozen feed.

import WebSocket from "ws";
import type { LtpSource, TickHandler, TickSource } from "./types.ts";
import { parseLtpTick } from "./wsTick.ts";
import { getTracer, nowUs, SYSTEM_TRACE, type TraceRecorder } from "../observability/trace.ts";

const DEFAULT_URL = "wss://smartapisocket.angelone.in/smart-stream";
const PING_INTERVAL_MS = 10_000;
const DEFAULT_RECONNECT_MS = 1_000;
// A tick older than this is treated as "no price" (fail-safe). The live feed pushes every
// few seconds during market hours; 10s lets the engine reject a frozen/stale feed.
const DEFAULT_MAX_STALENESS_MS = 10_000;
const NSE_CM = 1; // exchangeType for NSE cash

export interface FeedSubscription {
  /** Alert symbol, e.g. "RELIANCE". */
  symbol: string;
  /** SmartAPI instrument token, e.g. "2885". */
  token: string;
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
  /** Reconnect backoff (ms) after a drop. Default 1s. */
  reconnectDelayMs?: number;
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

export class LtpFeed implements LtpSource, TickSource {
  private readonly url: string;
  private readonly maxStalenessMs: number;
  private readonly reconnectDelayMs: number;
  private readonly tokenToSymbol = new Map<string, string>();
  private readonly tokens: string[];
  private readonly cache = new Map<string, CachedTick>();
  // Phase 4: PaperBroker subscribes here to drive paper fills off the real feed.
  private readonly tickHandlers: TickHandler[] = [];

  private ws: WebSocket | null = null;
  private pingTimer: ReturnType<typeof setInterval> | null = null;
  private reconnectTimer: ReturnType<typeof setTimeout> | null = null;
  /** R1b — has a connection ever opened (so the next open is a REconnect)? */
  private openedOnce = false;
  private closed = false;
  /** Injectable clock (ms) for deterministic staleness tests. */
  private now: () => number;
  private readonly tracer: TraceRecorder;
  private readonly tickSampleEvery: number;
  private tickCount = 0;

  constructor(private readonly deps: LtpFeedDeps) {
    this.url = deps.url ?? DEFAULT_URL;
    this.maxStalenessMs = deps.maxStalenessMs ?? DEFAULT_MAX_STALENESS_MS;
    this.reconnectDelayMs = deps.reconnectDelayMs ?? DEFAULT_RECONNECT_MS;
    this.now = () => Date.now();
    this.tracer = deps.tracer ?? getTracer();
    this.tickSampleEvery = deps.tickSampleEvery ?? 100;
    this.tokens = deps.subscriptions.map((s) => s.token);
    for (const s of deps.subscriptions) {
      this.tokenToSymbol.set(s.token, s.symbol);
    }
  }

  /** Open the WebSocket and resolve once it is connected (and the subscribe is sent). */
  connect(): Promise<void> {
    this.closed = false;
    return this.open();
  }

  /** Internal connect used by both the initial connect() and reconnect (no closed reset). */
  private open(): Promise<void> {
    return new Promise<void>((resolve, reject) => {
      // A reconnect may have raced with close(); bail if we have since been closed.
      if (this.closed) {
        resolve();
        return;
      }
      const ws = new WebSocket(this.url, {
        headers: {
          // Raw jwt, NO "Bearer" prefix (research §6).
          Authorization: this.deps.jwtToken,
          "x-api-key": this.deps.apiKey,
          "x-client-code": this.deps.clientCode,
          "x-feed-token": this.deps.feedToken,
        },
      });
      this.ws = ws;
      let settled = false;

      ws.on("open", () => {
        this.subscribe();
        this.startPing();
        if (this.openedOnce) {
          try {
            this.deps.onReconnect?.();
          } catch {
            /* a hook must not break the feed */
          }
        }
        this.openedOnce = true;
        if (!settled) {
          settled = true;
          resolve();
        }
      });

      ws.on("message", (data: WebSocket.RawData) => this.onMessage(data));

      ws.on("close", () => {
        this.stopPing();
        // Unintentional drop → reconnect + re-subscribe.
        if (!this.closed) this.scheduleReconnect();
      });

      ws.on("error", (err) => {
        // Surface the FIRST connect failure to the caller; later errors trigger reconnect
        // via the close handler.
        if (!settled) {
          settled = true;
          reject(err);
        }
      });
    });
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
    const tick = this.cache.get(symbol);
    if (!tick) {
      throw new Error(`LtpFeed: no LTP for symbol "${symbol}" (unsubscribed or no tick yet)`);
    }
    if (this.now() - tick.receivedAt > this.maxStalenessMs) {
      throw new Error(`LtpFeed: stale LTP for symbol "${symbol}" (older than ${this.maxStalenessMs}ms)`);
    }
    return tick.ltp;
  }

  /**
   * v2 Batch A — µs since the cached tick for `symbol` was received, or undefined if none.
   * Pure observability: it never throws and does not apply the staleness rule.
   */
  getTickAgeUs(symbol: string): number | undefined {
    const tick = this.cache.get(symbol);
    return tick ? nowUs() - tick.receivedAtUs : undefined;
  }

  /** Stop the feed (no reconnect). */
  close(): void {
    this.closed = true;
    this.stopPing();
    if (this.reconnectTimer) {
      clearTimeout(this.reconnectTimer);
      this.reconnectTimer = null;
    }
    if (this.ws) {
      this.ws.removeAllListeners();
      try {
        this.ws.terminate();
      } catch {
        /* already closed */
      }
      this.ws = null;
    }
  }

  // ── internals ───────────────────────────────────────────────────────────────

  private subscribe(): void {
    if (!this.ws || this.ws.readyState !== this.ws.OPEN) return;
    if (this.tokens.length === 0) return;
    const reqBody: Record<string, unknown> = {
      action: 1, // subscribe
      params: {
        mode: 1, // LTP
        tokenList: [{ exchangeType: NSE_CM, tokens: this.tokens }],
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
    const symbol = this.tokenToSymbol.get(tick.token);
    if (!symbol) return; // a token we did not subscribe to
    this.cache.set(symbol, { ltp: tick.ltp, receivedAt: this.now(), receivedAtUs: rxUs });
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
      if (this.ws && this.ws.readyState === this.ws.OPEN) {
        this.ws.send("ping");
      }
    }, PING_INTERVAL_MS);
  }

  private stopPing(): void {
    if (this.pingTimer) {
      clearInterval(this.pingTimer);
      this.pingTimer = null;
    }
  }

  private scheduleReconnect(): void {
    if (this.closed || this.reconnectTimer) return;
    this.reconnectTimer = setTimeout(() => {
      this.reconnectTimer = null;
      if (this.closed) return;
      // open() re-runs the handshake → subscribe (re-subscription). It does NOT reset the
      // `closed` flag, so a concurrent close() wins. Swallow the reject; the close handler
      // will schedule another attempt.
      this.open().catch(() => this.scheduleReconnect());
    }, this.reconnectDelayMs);
  }
}

/** Normalise a `ws` RawData payload into a Buffer (binary frames only); null otherwise. */
function toBuffer(data: WebSocket.RawData): Buffer | null {
  if (Buffer.isBuffer(data)) return data;
  if (data instanceof ArrayBuffer) return Buffer.from(data);
  if (Array.isArray(data)) return Buffer.concat(data);
  return null;
}
