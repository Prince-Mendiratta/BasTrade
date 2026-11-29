// SmartAPI WSOrderUpdates — push order-update feed (research §3).
//
// Connects to wss://tns.angelone.in/smart-order-update (URL env-overridable via
// ANGEL_ORDER_UPDATE_URL), authenticates via SmartAPI header-auth:
//   Authorization: Bearer <jwt>
//   x-client-code:  <clientCode>
//   x-api-key:      <apiKey>
//   x-feed-token:   <feedToken>
// Messages on this feed are **JSON text** (NOT binary, unlike the LTP feed).
// We parse → map to a normalised OrderUpdate { orderId, status, avgPrice? } → drive
// broker.emitOrderUpdate(...), which is the exact same downstream contract OrderPoller
// already drives. The order manager + OCO path are unchanged.
//
// One-way state guard (mirrors OrderPoller): once an orderId has reached a terminal state
// (FILLED/CANCELLED/REJECTED) we never re-emit, even if the server sends a duplicate or
// a stale revert to "open" / a second "complete".
//
// Reconnect: capped exponential backoff. On every drop we re-authenticate (the next
// connect carries the current jwt+feed headers); the SmartAPI server side is responsible
// for replaying any updates missed during the gap (the reconciler is the long-tail backstop
// either way).
//
// Stale detection: if no message arrives for `staleTimeoutMs`, force a reconnect — the
// session may have been silently dropped on a corporate-NAT timeout.
//
// FIELD-NAME CAVEAT (research §3): the exact JSON field names of SmartAPI's
// WSOrderUpdates payload need live-credential verification. We pick best-guess names
// based on the getOrderBook REST shape:
//   orderid / orderstatus|status / averageprice / filledshares
// and a defensive set of common camelCase variants (orderId / orderStatus / avgPrice).
// mapOrderUpdate is intentionally pure + small so tweaking it after the first live
// capture is trivial. ANGEL_ORDER_UPDATE_DEBUG=1 dumps every raw message to stderr —
// the operator turns it on for the first real-creds run, captures a real payload, and
// hard-pins the field names here.

import WebSocket from "ws";
import type { OrderUpdate, OrderUpdateStatus, OrderId } from "./types.ts";
import { nowUs } from "../observability/trace.ts";
import { Backoff } from "../util/backoff.ts";

const DEFAULT_URL = "wss://tns.angelone.in/smart-order-update";
const DEFAULT_RECONNECT_MS = 1_000;
const DEFAULT_MAX_RECONNECT_MS = 30_000;
const DEFAULT_STALE_TIMEOUT_MS = 30_000;

/**
 * Structural broker type the client needs — narrows AngelBroker to the one method this
 * module actually calls. Lets a unit test plug in a tiny fake without standing up the
 * full Angel adapter. Production passes a real AngelBroker, which satisfies this shape.
 */
export interface OrderUpdateEmitter {
  emitOrderUpdate(update: OrderUpdate): void | Promise<void>;
}

export interface WSOrderUpdatesDeps {
  broker: OrderUpdateEmitter;
  jwtToken: string;
  apiKey: string;
  clientCode: string;
  feedToken: string;
  /** WS endpoint. Defaults to SmartAPI's smart-order-update URL; env-overridable. */
  url?: string;
  /** Initial reconnect delay (ms). Grows exponentially (with jitter), capped at maxReconnectDelayMs. */
  reconnectDelayMs?: number;
  maxReconnectDelayMs?: number;
  /** R3a — jitter source (tests pin it). */
  random?: () => number;
  /** No-message inactivity window before forcing a reconnect (ms). */
  staleTimeoutMs?: number;
  /**
   * R3a — client keepalive cadence (ms, default 10 s): a text "ping" (UNVERIFIED that Angel's
   * order-update socket answers "pong" — the SDKs do this on the market-data socket) plus a protocol
   * ping, whose pong every RFC 6455 server must send. Any inbound frame resets the stale window, so
   * a quiet feed no longer churns the connection every 30 s (audit R18).
   */
  pingIntervalMs?: number;
  /** R3a review H1 — an upgrade not answered within this (ms) is a failed attempt. Default 10 s. */
  handshakeTimeoutMs?: number;
  /** R3a — consecutive rejected handshakes before onAuthSuspect. Default 2. */
  authSuspectAfter?: number;
  /** R3a — the handshake keeps being rejected (likely a dead token). Once per episode. */
  onAuthSuspect?: (why: string) => void;
  /** R3a — false → do not dial (no session valid today). */
  canConnect?: () => boolean;
  /** Test hook: called whenever a connection/error/state event happens. */
  onEvent?: (event: WSOrderUpdatesEvent) => void;
  /** Wave 2 R1b — called on every successful RE-connect (updates may have been missed). */
  onReconnect?: () => void;
}

export type WSOrderUpdatesEvent =
  | { type: "open" }
  | { type: "message"; raw: string }
  | { type: "error"; error: unknown }
  | { type: "close" }
  | { type: "stale" };

export interface WSOrderUpdatesHealth {
  state: "idle" | "connecting" | "open" | "backoff" | "waiting_session" | "stopped";
  reconnects: number;
  reconnectAttempts: number;
  delays: number[];
  authSuspect: boolean;
  staleReconnects: number;
  /** Last inbound order-update message (ms epoch; keepalive answers excluded), or null. */
  lastMessageAt: number | null;
  /** Last inbound frame of any kind (ms epoch), or null. */
  lastInboundAt: number | null;
  lastError: string | null;
  /** Since when the socket has not been open (ms epoch), or null while open. */
  downSince: number | null;
}

const HANDSHAKE_REJECTED_RE = /Expected 101 status code|Unexpected server response: \d+/i;
const DEFAULT_PING_INTERVAL_MS = 10_000;

/**
 * Push client for SmartAPI's order-update feed. Drives broker.emitOrderUpdate so the
 * existing order-manager seam runs unchanged. Lifecycle: start() → background loop runs
 * until stop() is called.
 */
export class WSOrderUpdates {
  private readonly url: string;
  private readonly staleTimeoutMs: number;
  private readonly pingIntervalMs: number;
  private readonly authSuspectAfter: number;
  private readonly handshakeTimeoutMs: number;
  private handshakeTimer: ReturnType<typeof setTimeout> | null = null;
  private readonly onEvent: (e: WSOrderUpdatesEvent) => void;
  private readonly debug: boolean;
  private readonly backoff: Backoff;
  /** Terminal-state map for the one-way guard (mirrors OrderPoller.emitted). */
  private readonly terminal = new Set<OrderId>();
  /** R1b — (orderId|status|filledQty) keys already delivered successfully (partials included). */
  private readonly delivered = new Set<string>();
  private auth: { jwtToken: string; feedToken: string };

  private ws: WebSocket | null = null;
  private stopped = false;
  private started = false;
  private openedOnce = false;
  private reconnectTimer: ReturnType<typeof setTimeout> | null = null;
  private staleTimer: ReturnType<typeof setTimeout> | null = null;
  private pingTimer: ReturnType<typeof setInterval> | null = null;
  /** Resolves on the FIRST open. Subsequent reconnects do not block start(). */
  private firstOpen: { resolve: () => void; reject: (e: unknown) => void } | null = null;
  private state: WSOrderUpdatesHealth["state"] = "idle";
  private reconnects = 0;
  private reconnectAttempts = 0;
  private readonly delays: number[] = [];
  private rejections = 0;
  private authSuspect = false;
  private staleReconnects = 0;
  private lastMessageAt: number | null = null;
  private lastInboundAt: number | null = null;
  private lastError: string | null = null;
  private downSince: number | null = Date.now();

  constructor(private readonly deps: WSOrderUpdatesDeps) {
    this.url = deps.url ?? DEFAULT_URL;
    this.staleTimeoutMs = deps.staleTimeoutMs ?? DEFAULT_STALE_TIMEOUT_MS;
    this.pingIntervalMs = Math.max(5, deps.pingIntervalMs ?? DEFAULT_PING_INTERVAL_MS);
    this.authSuspectAfter = Math.max(1, deps.authSuspectAfter ?? 2);
    this.handshakeTimeoutMs = Math.max(10, deps.handshakeTimeoutMs ?? 10_000);
    this.onEvent = deps.onEvent ?? (() => {});
    this.backoff = new Backoff({
      baseMs: deps.reconnectDelayMs ?? DEFAULT_RECONNECT_MS,
      capMs: deps.maxReconnectDelayMs ?? DEFAULT_MAX_RECONNECT_MS,
      ...(deps.random ? { random: deps.random } : {}),
    });
    this.auth = { jwtToken: deps.jwtToken, feedToken: deps.feedToken };
    this.debug = process.env.ANGEL_ORDER_UPDATE_DEBUG === "1";
  }

  /** Open the connection and resolve once the first handshake completes. */
  start(): Promise<void> {
    this.stopped = false;
    this.started = true;
    return new Promise<void>((resolve, reject) => {
      this.firstOpen = { resolve, reject };
      this.open();
    });
  }

  /** Halt the client (no reconnect, no further emits). */
  stop(): void {
    this.stopped = true;
    this.state = "stopped";
    if (this.reconnectTimer) {
      clearTimeout(this.reconnectTimer);
      this.reconnectTimer = null;
    }
    this.clearStaleTimer();
    this.clearHandshakeTimer();
    this.stopPing();
    this.detach();
    // R3a review H1 — never leave start()'s promise pending forever.
    if (this.firstOpen) {
      this.firstOpen.reject(new Error("WSOrderUpdates: stopped before the first connection opened"));
      this.firstOpen = null;
    }
  }

  private clearHandshakeTimer(): void {
    if (this.handshakeTimer) {
      clearTimeout(this.handshakeTimer);
      this.handshakeTimer = null;
    }
  }

  /**
   * R3a — hot-swap the session tokens: same tokens on a live socket → no-op; otherwise reconnect at
   * once. The re-open fires onReconnect, so the supervisor catches up on anything missed meanwhile.
   */
  updateAuth(auth: { jwtToken: string; feedToken: string }): void {
    const same = auth.jwtToken === this.auth.jwtToken && auth.feedToken === this.auth.feedToken;
    if (same && this.state !== "waiting_session" && !this.authSuspect) return;
    this.auth = { jwtToken: auth.jwtToken, feedToken: auth.feedToken };
    this.rejections = 0;
    this.authSuspect = false;
    if (!this.started || this.stopped) return;
    this.backoff.reset();
    this.reconnectNow();
  }

  /** R3a — the client's health picture (for /api/metrics and readiness). */
  health(): WSOrderUpdatesHealth {
    return {
      state: this.state,
      reconnects: this.reconnects,
      reconnectAttempts: this.reconnectAttempts,
      delays: [...this.delays],
      authSuspect: this.authSuspect,
      staleReconnects: this.staleReconnects,
      lastMessageAt: this.lastMessageAt,
      lastInboundAt: this.lastInboundAt,
      lastError: this.lastError,
      downSince: this.state === "open" ? null : this.downSince,
    };
  }

  // ── internals ───────────────────────────────────────────────────────────────

  private reconnectNow(): void {
    if (this.reconnectTimer) {
      clearTimeout(this.reconnectTimer);
      this.reconnectTimer = null;
    }
    this.clearStaleTimer();
    this.stopPing();
    this.detach();
    if (!this.mayConnect()) {
      this.waitForSession();
      return;
    }
    this.open();
  }

  private detach(): void {
    const ws = this.ws;
    this.ws = null;
    this.downSince ??= Date.now();
    if (!ws) return;
    ws.removeAllListeners();
    ws.on("error", () => {}); // a late error on a detached socket must not be unhandled
    try {
      ws.terminate();
    } catch {
      /* already closed */
    }
  }

  private open(): void {
    if (this.stopped) return;
    this.state = "connecting";
    let ws: WebSocket;
    try {
      ws = new WebSocket(this.url, {
        headers: {
          Authorization: `Bearer ${this.auth.jwtToken}`,
          "x-client-code": this.deps.clientCode,
          "x-api-key": this.deps.apiKey,
          "x-feed-token": this.auth.feedToken,
        },
      });
    } catch (e) {
      // A constructor throw (a bad URL, a blocked target) is a failed attempt, never a throw out of a timer.
      const m = (e as { message?: unknown } | null)?.message;
      this.lastError = typeof m === "string" ? m : String(e);
      if (this.firstOpen) {
        this.firstOpen.reject(e);
        this.firstOpen = null;
      }
      this.scheduleReconnect();
      return;
    }
    this.ws = ws;
    // R3a review H1 — an upgrade the server never answers is a failed attempt, not a forever-connecting socket.
    this.clearHandshakeTimer();
    this.handshakeTimer = setTimeout(() => {
      this.handshakeTimer = null;
      if (this.ws !== ws || this.state !== "connecting") return;
      const err = new Error(`WSOrderUpdates: handshake timeout after ${this.handshakeTimeoutMs} ms`);
      this.lastError = err.message;
      this.rejections = 0;
      this.detach();
      this.onEvent({ type: "error", error: err });
      if (this.firstOpen) {
        this.firstOpen.reject(err);
        this.firstOpen = null;
      }
      this.scheduleReconnect();
    }, this.handshakeTimeoutMs);
    (this.handshakeTimer as { unref?: () => void }).unref?.();

    ws.on("open", () => {
      if (this.ws !== ws) return;
      this.clearHandshakeTimer();
      // Reset backoff on a successful handshake — a transient blip should not poison the next drop.
      this.backoff.reset();
      this.state = "open";
      this.downSince = null;
      this.lastError = null;
      this.rejections = 0;
      this.authSuspect = false;
      this.lastInboundAt = Date.now();
      this.onEvent({ type: "open" });
      if (this.openedOnce) {
        this.reconnects += 1;
        try {
          this.deps.onReconnect?.();
        } catch {
          /* a hook must not break the feed */
        }
      }
      this.openedOnce = true;
      this.resetStaleTimer();
      this.startPing();
      if (this.firstOpen) {
        this.firstOpen.resolve();
        this.firstOpen = null;
      }
    });

    ws.on("message", (data: WebSocket.RawData) => {
      if (this.ws !== ws) return;
      const rxUs = nowUs(); // v2 Batch A — socket receipt time, before any parsing
      const raw = data.toString("utf8");
      this.lastInboundAt = Date.now();
      this.resetStaleTimer();
      if (raw === "pong") return; // R3a — the keepalive answer: liveness only
      this.lastMessageAt = this.lastInboundAt;
      this.onEvent({ type: "message", raw });
      if (this.debug) {
        process.stderr.write(`[orderUpdates] raw: ${raw}\n`);
      }
      void this.ingest(raw, rxUs);
    });

    ws.on("pong", () => {
      if (this.ws !== ws) return;
      this.lastInboundAt = Date.now();
      this.resetStaleTimer();
    });

    ws.on("error", (err) => {
      if (this.ws !== ws) return;
      const msg = (err as { message?: unknown } | null)?.message;
      const text = typeof msg === "string" && msg !== "" ? msg : String(err);
      this.lastError = text;
      if (HANDSHAKE_REJECTED_RE.test(text)) {
        this.rejections += 1;
        if (this.rejections >= this.authSuspectAfter && !this.authSuspect) {
          this.authSuspect = true;
          try {
            this.deps.onAuthSuspect?.(text);
          } catch {
            /* a hook must not break the feed */
          }
        }
      } else {
        this.rejections = 0;
      }
      this.onEvent({ type: "error", error: err });
      // Surface the FIRST handshake failure to start()'s caller; later errors trigger reconnect
      // via the close handler. We resolve on close in any case so start() never hangs.
      if (this.firstOpen) {
        this.firstOpen.reject(err);
        this.firstOpen = null;
      }
    });

    ws.on("close", () => {
      if (this.ws !== ws) return; // a replaced socket (hot-swap / stale reconnect)
      this.clearHandshakeTimer();
      this.clearStaleTimer();
      this.stopPing();
      this.ws = null;
      this.downSince ??= Date.now();
      this.onEvent({ type: "close" });
      if (!this.stopped) this.scheduleReconnect();
    });
  }

  private waitForSession(): void {
    this.state = "waiting_session";
    if (this.reconnectTimer) return;
    this.reconnectTimer = setTimeout(() => {
      this.reconnectTimer = null;
      if (this.stopped) return;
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
    if (this.stopped || this.reconnectTimer) return;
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
      if (this.stopped) return;
      this.open();
    }, delay);
  }

  private startPing(): void {
    this.stopPing();
    this.pingTimer = setInterval(() => {
      const ws = this.ws;
      if (!ws || ws.readyState !== ws.OPEN) return;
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

  private resetStaleTimer(): void {
    this.clearStaleTimer();
    this.staleTimer = setTimeout(() => {
      this.onEvent({ type: "stale" });
      this.staleReconnects += 1;
      // Force a reconnect: drop the socket and dial again (the open fires onReconnect → catch-up).
      this.reconnectNow();
    }, this.staleTimeoutMs);
    (this.staleTimer as { unref?: () => void }).unref?.();
  }

  private clearStaleTimer(): void {
    if (this.staleTimer) {
      clearTimeout(this.staleTimer);
      this.staleTimer = null;
    }
  }

  /**
   * Parse + forward one raw message. Public so tests (and a future replay tool) can drive the
   * mapping and the guard without a socket.
   *
   * Wave 2 R1b — the guard records an update as handled only AFTER the handler resolved: a
   * handler that throws (DB busy, a transient error) leaves it unmarked, so a redelivery — or the
   * supervisor's order-book pass — still gets to handle it. De-duplication is by
   * (orderId, status, filledQty), so successive PARTIAL fills are each delivered; nothing is
   * delivered for an order after its terminal update.
   */
  async ingest(raw: string, rxUs?: number): Promise<void> {
    let parsed: unknown;
    try {
      parsed = JSON.parse(raw);
    } catch {
      // Non-JSON keepalive / heartbeat — ignore.
      return;
    }
    const update = mapOrderUpdate(parsed);
    if (!update) return;

    if (this.terminal.has(update.orderId)) return;
    const key = `${update.orderId}|${update.status}|${update.filledQty ?? ""}`;
    if (this.delivered.has(key)) return;
    if (rxUs !== undefined) update.receivedAtUs = rxUs;

    try {
      await this.deps.broker.emitOrderUpdate(update);
    } catch (e) {
      // Not marked: a redelivery is processed again. Must not crash the WS loop.
      this.onEvent({ type: "error", error: e });
      return;
    }
    this.delivered.add(key);
    if (update.status !== "OPEN") this.terminal.add(update.orderId);
    if (this.delivered.size > 10_000) this.delivered.clear(); // bounded; terminal set still guards
  }
}

/** Wave 2 R1b — the documented AB order-status codes → the order's status word (fallback only). */
const AB_STATUS: Record<string, string> = {
  AB01: "open",
  AB02: "cancelled",
  AB03: "rejected",
  AB04: "open", // modified
  AB05: "complete",
  AB06: "open", // after-market order received
  AB07: "cancelled", // after-market order cancelled
  AB08: "open", // after-market order modified
  AB09: "open", // open pending
  AB10: "open", // trigger pending
  AB11: "open", // modify pending
};

/** A finite number from a number or numeric string, else undefined. */
function num(v: unknown): number | undefined {
  if (typeof v === "number") return Number.isFinite(v) ? v : undefined;
  if (typeof v === "string" && v.trim() !== "") {
    const n = Number(v);
    return Number.isFinite(n) ? n : undefined;
  }
  return undefined;
}

/**
 * Pure: parse one raw SmartAPI order-update JSON message to our normalised OrderUpdate, or null.
 *
 * Wave 2 R1b — BOTH shapes are accepted (neither is verified against a live capture yet; the live
 * canary pins the real one — tests/fixtures/order-updates/golden.json holds each):
 *   nested  { "user-id", "status-code", "order-status": "AB00".."AB11", "error-message",
 *             "orderData": { orderid, orderstatus, quantity, filledshares, averageprice, ordertag, … } }
 *           — Angel's documented smart-order-update shape. AB00 (connection ack, empty orderData)
 *           is not an order update.
 *   flat    the same order fields at the top level (the v1 assumption).
 *
 * Forwarded:
 *   complete → FILLED · cancelled → CANCELLED · rejected → REJECTED (each with filledQty when the
 *   message carries filledshares; avgPrice when positive) · a still-working order with
 *   filledshares > 0 → OPEN + filledQty (a PARTIAL fill). A working order with nothing filled
 *   (open, trigger pending, modified, …) → null.
 * Field names: orderid|orderId · orderstatus|status|orderStatus (else the AB code) ·
 * averageprice|avgPrice · filledshares · quantity · ordertag · exchorderupdatetime|exchtime.
 */
export function mapOrderUpdate(raw: unknown): OrderUpdate | null {
  if (!raw || typeof raw !== "object") return null;
  const top = raw as Record<string, unknown>;
  const nestedData = top.orderData;
  const isNested = nestedData !== undefined && nestedData !== null && typeof nestedData === "object";
  const r = (isNested ? nestedData : top) as Record<string, unknown>;

  const orderIdField = r.orderid ?? r.orderId;
  if (typeof orderIdField !== "string" || orderIdField.length === 0) return null;

  let statusField = r.orderstatus ?? r.status ?? r.orderStatus;
  if (typeof statusField !== "string" || statusField === "") {
    const code = isNested ? top["order-status"] : undefined;
    statusField = typeof code === "string" ? AB_STATUS[code] : undefined;
  }
  if (typeof statusField !== "string") return null;

  const filled = num(r.filledshares);
  const filledQty = filled !== undefined && filled >= 0 ? Math.trunc(filled) : undefined;
  let wireStatus = toWireStatus(statusField);
  if (!wireStatus) {
    // A still-working order: forwarded only as a PARTIAL fill.
    if (filledQty === undefined || filledQty <= 0) return null;
    wireStatus = "OPEN";
  }

  const update: OrderUpdate = { orderId: orderIdField, status: wireStatus };

  const avg = num(r.averageprice ?? r.avgPrice);
  if (avg !== undefined && avg > 0 && wireStatus !== "REJECTED") update.avgPrice = avg;
  if (filledQty !== undefined) update.filledQty = filledQty;
  const qty = num(r.quantity);
  if (qty !== undefined && qty > 0) update.qty = Math.trunc(qty);
  if (typeof r.ordertag === "string" && r.ordertag !== "") update.ordertag = r.ordertag;

  // v2 Batch A — exchange timestamp (observability only). Prefer the exchange's own
  // order-update time; fall back to exchtime. Absent / unparseable → no field.
  const exch =
    parseExchangeTime(r.exchorderupdatetime) ?? parseExchangeTime(r.exchtime) ?? parseExchangeTime(r.exchangeTime);
  if (exch !== undefined) update.exchangeTimeMs = exch;
  return update;
}

const MONTHS: Record<string, number> = {
  jan: 0, feb: 1, mar: 2, apr: 3, may: 4, jun: 5, jul: 6, aug: 7, sep: 8, oct: 9, nov: 10, dec: 11,
};
const IST_OFFSET_MS = 5.5 * 60 * 60 * 1000;
const SMARTAPI_TIME_RE = /^(\d{1,2})-([A-Za-z]{3})-(\d{4}) (\d{1,2}):(\d{2}):(\d{2})$/;

/**
 * v2 Batch A — parse a broker exchange timestamp to epoch ms. Accepts SmartAPI's IST
 * wall-clock "DD-Mon-YYYY HH:mm:ss" (second resolution), ISO-8601 strings, and epoch-ms
 * numbers / numeric strings. Returns undefined for anything else (never throws).
 */
export function parseExchangeTime(raw: unknown): number | undefined {
  if (typeof raw === "number") return Number.isFinite(raw) && raw > 0 ? raw : undefined;
  if (typeof raw !== "string") return undefined;
  const s = raw.trim();
  if (s === "") return undefined;
  if (/^\d{12,}$/.test(s)) return Number(s);
  const m = SMARTAPI_TIME_RE.exec(s);
  if (m) {
    const month = MONTHS[m[2]!.toLowerCase()];
    if (month === undefined) return undefined;
    const utc = Date.UTC(Number(m[3]), month, Number(m[1]), Number(m[4]), Number(m[5]), Number(m[6]));
    return utc - IST_OFFSET_MS;
  }
  if (!/^\d{4}-\d{2}-\d{2}T/.test(s)) return undefined;
  const t = Date.parse(s);
  return Number.isFinite(t) ? t : undefined;
}

/** Map SmartAPI's free-form orderstatus string to a normalised wire status. */
function toWireStatus(raw: string): OrderUpdateStatus | null {
  const s = raw.toLowerCase();
  if (s === "complete") return "FILLED";
  if (s === "cancelled") return "CANCELLED";
  if (s === "rejected") return "REJECTED";
  return null; // "open", "trigger pending", "validation pending", …
}
