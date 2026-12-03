// Wave 2 R3a — FeedManager (audit 05 R09-C, R17, R18, §4.4). The ONE owner of the trading LTP feed
// and the order-update socket (the tick recorder keeps its own, separate socket).
//
//   • ensureLtp / ensureOrderUpdates create each client once; later calls re-subscribe / re-auth the
//     SAME client (a second Generate Session used to leave the old feed reconnecting with dead tokens).
//   • applySession(session) — the SessionManager's hot-swap: both sockets re-auth with the new
//     tokens (or come up, after the morning auto-mint). In-flight REST orders are untouched (each
//     call carries the JWT it was sent with); the order-update re-open fires onReconnect → the
//     supervisor catches up on anything that happened during the swap.
//   • canConnect: with no session valid today neither socket dials Angel (no dead-token loops).
//   • pollSubscriptions (every subscriptionPollMs): the enabled symbols are re-read and the live feed
//     (un)subscribes the diff — a symbol enabled mid-day is priced without a restart.
//   • watchdogTick (every watchdogIntervalMs), during market hours only:
//       – no tick on ANY subscribed token for noTickReconnectMs (default 15 s) → force a reconnect
//         + P1 ltp_no_ticks (once per episode; at most one forced reconnect per window);
//       – an enabled symbol with no tick for staleAlertMs (default 30 s) → P1 ltp_symbol_stale
//         (once per episode per symbol; a tick ends the episode);
//       – the order-update socket not open for orderDownAlertMs (default 60 s) → P1 order_updates_down.
//   • onReconnect(stream) on every RE-connect of either socket (bootstrap: the supervisor's kick()).
//   • onAuthSuspect(stream) when a socket's handshake keeps being rejected (bootstrap verifies the
//     session with one REST read; a session error there re-mints through the SessionManager).
//   • health() feeds /api/metrics; isLtpHealthy / orderStreamReady feed the live-entry readiness.

import { LtpFeed, type FeedSubscription, type LtpFeedDeps, type LtpFeedHealth } from "./feed.ts";
import { WSOrderUpdates, type OrderUpdateEmitter, type WSOrderUpdatesDeps, type WSOrderUpdatesHealth } from "./orderUpdates.ts";
import type { AngelSession } from "../store/repositories.ts";
import type { TraceRecorder } from "../observability/trace.ts";
import { getLogger } from "../observability/logger.ts";

export type FeedStream = "ltp" | "orders";

type FeedTuning = Partial<
  Pick<LtpFeedDeps, "reconnectDelayMs" | "maxReconnectDelayMs" | "random" | "pingIntervalMs" | "livenessTimeoutMs" | "maxStalenessMs" | "tickSampleEvery" | "authSuspectAfter" | "handshakeTimeoutMs">
>;
type OrderTuning = Partial<
  Pick<WSOrderUpdatesDeps, "reconnectDelayMs" | "maxReconnectDelayMs" | "random" | "pingIntervalMs" | "staleTimeoutMs" | "authSuspectAfter" | "handshakeTimeoutMs">
>;

export interface FeedManagerDeps {
  ltpUrl: string;
  orderUpdateUrl?: string;
  apiKey: string;
  clientCode: string;
  /** Today's session (SessionManager.current), or null. */
  session: () => AngelSession | null;
  /** The enabled symbols' subscriptions (re-read by pollSubscriptions). */
  subscriptions: () => readonly FeedSubscription[];
  /** Where order updates go (the LIVE broker's emitOrderUpdate). */
  orderUpdateBroker: OrderUpdateEmitter;
  /** The first LTP feed was created: point the brokers' LtpSource at it. */
  onLtpSource?: (feed: LtpFeed) => void;
  onReconnect?: (stream: FeedStream) => void;
  onAuthSuspect?: (stream: FeedStream, why: string) => void;
  /** P1 sink. */
  alert?: (kind: string, payload: Record<string, unknown>) => void;
  /** Market hours (the watchdog is idle outside them). */
  marketOpen?: () => boolean;
  /**
   * F-1 (T1) — the epoch-ms instant TODAY's market session opened (the shared calendar's session
   * hours: 09:15, or a special session's own open), or null. Every staleness clock starts no earlier
   * than it: the pre-open ends at 09:08, so "no tick since 09:08" must not alarm at 09:15:00. An
   * instant in the future (a test forcing marketOpen) is ignored.
   */
  marketOpenAt?: (nowMs: number) => number | null;
  /**
   * MCX M7 — PER-MARKET hours (03 §3.11): each subscription's market (`of`), whether a market is open now,
   * and the instant it opened today. A subscription's staleness is watched only while ITS market is open
   * (an NSE token is never stale in the MCX evening), and the no-tick reconnect runs only while some
   * subscription's market is open; the order-update alarm while any market is. Absent = ONE market for
   * every subscription: `marketOpen` / `marketOpenAt`, exactly as before.
   */
  markets?: {
    list: readonly string[];
    of: (sub: FeedSubscription) => string;
    open: (market: string, nowMs: number) => boolean;
    openAt: (market: string, nowMs: number) => number | null;
  };
  /** ANGEL_USE_ORDER_POLLER=1: no order-update socket (the REST poller is the order stream). */
  usePoller?: boolean;
  /** Defaults: 15 s / 30 s / 60 s, watchdog every 1 s, subscription poll every 5 s (0 = no timer). */
  noTickReconnectMs?: number;
  staleAlertMs?: number;
  orderDownAlertMs?: number;
  watchdogIntervalMs?: number;
  subscriptionPollMs?: number;
  tracer?: TraceRecorder;
  /**
   * F4 — each ENABLED symbol's feed label (equity: itself; a FUT symbol: its active contract's
   * "NFO:<token>", null when none today) — health() reports `bySymbol` from it (the dashboard and the
   * sim's morning check look a symbol up without knowing its contract).
   */
  symbolLabels?: () => readonly { symbol: string; label: string | null }[];
  /** T0b — raw order-update messages (the recorder tap). */
  onOrderUpdateEvent?: WSOrderUpdatesDeps["onEvent"];
  /** Test / tuning overrides passed through to the clients. */
  feedOptions?: FeedTuning;
  orderUpdateOptions?: OrderTuning;
}

export interface FeedManagerHealth {
  ltp: (LtpFeedHealth | { state: "none" }) & {
    subscriptions: number;
    reconnects: number;
    symbols: Record<string, { tickAgeMs: number | null; stale: boolean }>;
    /** F4 — by enabled symbol (a FUT symbol resolved to its active contract's label). */
    bySymbol?: Record<string, { label: string | null; tickAgeMs: number | null; stale: boolean }>;
  };
  orderUpdates: WSOrderUpdatesHealth | { state: "none" | "poller" };
  noTickReconnects: number;
}

export class FeedManager {
  private ltp: LtpFeed | null = null;
  private ltpConnecting: Promise<LtpFeed> | null = null;
  private orders: WSOrderUpdates | null = null;
  private ordersStarting: Promise<WSOrderUpdates> | null = null;
  private stopped = false;
  /** R3a review N2 — the newest applySession call (latest wins) and the newest session applied. */
  private applySeq = 0;
  private appliedAt: string | null = null;
  private watchdogTimer: ReturnType<typeof setInterval> | null = null;
  private pollTimer: ReturnType<typeof setInterval> | null = null;
  private readonly noTickMs: number;
  private readonly staleAlertMs: number;
  private readonly orderDownMs: number;
  private noTickReconnects = 0;
  private noTickEpisode = false;
  private lastForcedAt = 0;
  /** R3a review — consecutive forced no-tick reconnects with no tick in between (the gap doubles). */
  private tickless = 0;
  private readonly staleSymbols = new Set<string>();
  /** When the watchdog first saw each subscribed symbol in market hours (the baseline before a tick). */
  private readonly watchedSince = new Map<string, number>();
  private ordersDownAlerted = false;

  constructor(private readonly deps: FeedManagerDeps) {
    this.noTickMs = deps.noTickReconnectMs ?? 15_000;
    this.staleAlertMs = deps.staleAlertMs ?? 30_000;
    this.orderDownMs = deps.orderDownAlertMs ?? 60_000;
  }

  /** Start the watchdog + subscription-poll timers (unref'd). */
  start(): void {
    const wd = this.deps.watchdogIntervalMs ?? 1_000;
    const poll = this.deps.subscriptionPollMs ?? 5_000;
    if (wd > 0 && !this.watchdogTimer) {
      this.watchdogTimer = setInterval(() => this.watchdogTick(), wd);
      (this.watchdogTimer as { unref?: () => void }).unref?.();
    }
    if (poll > 0 && !this.pollTimer) {
      this.pollTimer = setInterval(() => this.pollSubscriptions(), poll);
      (this.pollTimer as { unref?: () => void }).unref?.();
    }
  }

  stop(): void {
    this.stopped = true;
    if (this.watchdogTimer) clearInterval(this.watchdogTimer);
    if (this.pollTimer) clearInterval(this.pollTimer);
    this.watchdogTimer = null;
    this.pollTimer = null;
    this.ltp?.close();
    this.orders?.stop();
  }

  /** Close the order-update socket (a later ensureOrderUpdates creates a fresh one). */
  stopOrderUpdates(): void {
    this.orders?.stop();
    this.orders = null;
  }

  /** Close the LTP feed (the drain). The brokers keep the closed feed: its prices go stale → fail-safe. */
  stopLtp(): void {
    this.ltp?.close();
    this.ltp = null;
  }

  /** The LTP feed (created + connected on first use; afterwards re-subscribed / re-authed). */
  async ensureLtp(subscriptions?: readonly FeedSubscription[]): Promise<LtpFeed> {
    if (this.stopped) throw new Error("FeedManager: stopped");
    const subs = subscriptions ?? this.deps.subscriptions();
    if (this.ltpConnecting) {
      const f = await this.ltpConnecting;
      f.setSubscriptions(subs);
      return f;
    }
    const session = this.deps.session();
    if (this.ltp) {
      this.ltp.setSubscriptions(subs);
      if (session) this.ltp.updateAuth(session);
      // Not connected and the last attempt failed: report it (the feed keeps retrying in the background).
      const h = this.ltp.health();
      if (h.state !== "open" && h.state !== "connecting" && h.lastError) throw new Error(`LTP feed not connected: ${h.lastError}`);
      return this.ltp;
    }
    if (!session) throw new Error("FeedManager: no session valid today — log in first.");
    const feed = new LtpFeed({
      url: this.deps.ltpUrl,
      jwtToken: session.jwtToken,
      apiKey: this.deps.apiKey,
      clientCode: this.deps.clientCode,
      feedToken: session.feedToken,
      subscriptions: subs,
      ...(this.deps.tracer ? { tracer: this.deps.tracer } : {}),
      ...(this.deps.feedOptions ?? {}),
      canConnect: () => this.deps.session() !== null,
      onReconnect: () => this.reconnected("ltp"),
      onAuthSuspect: (why) => this.suspect("ltp", why),
    });
    this.ltp = feed;
    this.deps.onLtpSource?.(feed);
    const p = feed.connect().then(() => feed);
    this.ltpConnecting = p;
    try {
      return await p;
    } finally {
      this.ltpConnecting = null;
    }
  }

  /** The order-update socket (created on first use; afterwards re-authed). Throws in poller mode. */
  async ensureOrderUpdates(): Promise<WSOrderUpdates> {
    if (this.deps.usePoller) throw new Error("FeedManager: poller fallback is active (no order-update socket)");
    if (this.stopped) throw new Error("FeedManager: stopped");
    if (this.ordersStarting) return this.ordersStarting;
    const session = this.deps.session();
    if (this.orders) {
      if (session) this.orders.updateAuth(session);
      const h = this.orders.health();
      if (h.state !== "open" && h.state !== "connecting" && h.lastError) throw new Error(`order-update socket not connected: ${h.lastError}`);
      return this.orders;
    }
    if (!session) throw new Error("FeedManager: no session valid today — log in first.");
    const client = new WSOrderUpdates({
      broker: this.deps.orderUpdateBroker,
      jwtToken: session.jwtToken,
      apiKey: this.deps.apiKey,
      clientCode: this.deps.clientCode,
      feedToken: session.feedToken,
      ...(this.deps.orderUpdateUrl !== undefined ? { url: this.deps.orderUpdateUrl } : {}),
      ...(this.deps.orderUpdateOptions ?? {}),
      ...(this.deps.onOrderUpdateEvent ? { onEvent: this.deps.onOrderUpdateEvent } : {}),
      canConnect: () => this.deps.session() !== null,
      onReconnect: () => this.reconnected("orders"),
      onAuthSuspect: (why) => this.suspect("orders", why),
    });
    this.orders = client;
    const p = client.start().then(() => client);
    this.ordersStarting = p;
    try {
      return await p;
    } finally {
      this.ordersStarting = null;
    }
  }

  /** A new session: re-auth (or bring up) both sockets. Never throws. */
  async applySession(session: AngelSession): Promise<void> {
    if (this.stopped) return;
    // R3a review N2 — swaps run detached and can overlap: an OLDER session must never be applied after
    // a newer one. Drop a session older than the newest applied; and since every await can let a newer
    // call in, re-check "am I still the latest call?" before each step.
    if (this.appliedAt !== null && session.generatedAt < this.appliedAt) return;
    this.appliedAt = session.generatedAt;
    const seq = ++this.applySeq;
    const current = (): boolean => !this.stopped && seq === this.applySeq;
    const log = getLogger();
    try {
      if (this.ltp) this.ltp.updateAuth(session);
      else await this.ensureLtp();
    } catch (e) {
      log.warn("feed_apply_session_failed", { stream: "ltp", message: e instanceof Error ? e.message : String(e) });
    }
    if (this.deps.usePoller || !current()) return;
    try {
      if (this.orders) this.orders.updateAuth(session);
      else await this.ensureOrderUpdates();
    } catch (e) {
      log.warn("feed_apply_session_failed", { stream: "orders", message: e instanceof Error ? e.message : String(e) });
    }
  }

  /** Re-read the enabled symbols and (un)subscribe the diff on the live feed. Never throws. */
  pollSubscriptions(): void {
    if (!this.ltp || this.stopped) return;
    try {
      const next = this.deps.subscriptions();
      const cur = this.ltp.subscriptions();
      const sig = (l: readonly FeedSubscription[]) => l.map((s) => `${s.symbol}@${s.exchangeType ?? 1}:${s.token}`).join(",");
      if (sig(next) !== sig(cur)) this.ltp.setSubscriptions(next);
    } catch (e) {
      getLogger().warn("feed_subscription_poll_failed", { message: e instanceof Error ? e.message : String(e) });
    }
  }

  /**
   * The market picture of one watchdog step: the markets open now, a subscription's market, and the
   * (clamped) instant a market opened today. Without `markets`: one market "*" = marketOpen / marketOpenAt.
   */
  private marketsNow(now: number): { open: ReadonlySet<string>; of: (s: FeedSubscription) => string; openedAt: (market: string) => number } {
    const clamp = (t: number | null): number => (t !== null && Number.isFinite(t) && t <= now ? t : 0);
    const mk = this.deps.markets;
    if (!mk) {
      const isOpen = !this.deps.marketOpen || this.deps.marketOpen();
      let at = 0;
      try {
        at = clamp(this.deps.marketOpenAt?.(now) ?? null);
      } catch {
        at = 0;
      }
      return { open: new Set(isOpen ? ["*"] : []), of: () => "*", openedAt: () => at };
    }
    const open = new Set<string>();
    for (const name of mk.list) {
      try {
        if (mk.open(name, now)) open.add(name);
      } catch {
        /* a market whose hours cannot be read is not watched */
      }
    }
    const at = new Map<string, number>();
    const openedAt = (name: string): number => {
      let t = at.get(name);
      if (t === undefined) {
        try {
          t = clamp(mk.openAt(name, now));
        } catch {
          t = 0;
        }
        at.set(name, t);
      }
      return t;
    };
    return {
      open,
      of: (s) => {
        try {
          return mk.of(s);
        } catch {
          return mk.list[0] ?? "*";
        }
      },
      openedAt,
    };
  }

  /** One watchdog step (market hours only; MCX M7 — per market with `markets`). */
  watchdogTick(): void {
    if (this.stopped) return;
    const now = Date.now();
    const markets = this.marketsNow(now);
    if (markets.open.size === 0) {
      this.noTickEpisode = false;
      this.staleSymbols.clear();
      this.watchedSince.clear();
      this.ordersDownAlerted = false;
      return;
    }
    // F-1 — nothing can be stale from before today's open (MCX M7: the earliest open of the open markets).
    const openedAt = Math.min(...[...markets.open].map((m) => markets.openedAt(m)));
    const feed = this.ltp;
    if (feed) {
      const h = feed.health();
      const all = feed.subscriptions();
      // MCX M7 — only subscriptions whose market is open are watched; a closed market's episode ends.
      const subs = all.filter((s) => markets.open.has(markets.of(s)));
      if (subs.length !== all.length) {
        for (const s of all) {
          if (markets.open.has(markets.of(s))) continue;
          this.staleSymbols.delete(s.symbol);
          this.watchedSince.delete(s.symbol);
        }
      }
      if (h.state === "open" && h.openSince !== null && subs.length > 0) {
        const lastAny = Math.max(h.openSince, h.lastTickAt ?? 0, openedAt);
        // R3a review — a tick since the last forced reconnect ends the lull: back to one window.
        if (h.lastTickAt !== null && h.lastTickAt > this.lastForcedAt) this.tickless = 0;
        // Each forced reconnect that brings no tick doubles the gap before the next (cap 5 min): a
        // small book in a lull must not reconnect — and kick the supervisor — every window.
        const gap = Math.min(this.noTickMs * 2 ** Math.min(this.tickless, 20), Math.max(this.noTickMs, 300_000));
        if (now - lastAny > this.noTickMs && now - this.lastForcedAt > gap) {
          this.noTickReconnects += 1;
          this.tickless += 1;
          this.lastForcedAt = now;
          if (!this.noTickEpisode) {
            this.noTickEpisode = true;
            this.alert("ltp_no_ticks", { ms: now - lastAny, subscriptions: subs.length });
          }
          getLogger().warn("ltp_no_ticks_reconnect", { ms: now - lastAny });
          feed.reconnectNow("no_ticks");
        } else if (h.lastTickAt !== null && now - h.lastTickAt <= this.noTickMs) {
          this.noTickEpisode = false;
        }
        for (const s of subs) {
          // Measured from the symbol's last tick (or since we started watching it) — NOT from the
          // latest socket open: a feed that keeps reconnecting without ticks must still alarm.
          if (!this.watchedSince.has(s.symbol)) this.watchedSince.set(s.symbol, h.openSince);
          const last = Math.max(feed.lastTickAt(s.symbol) ?? this.watchedSince.get(s.symbol)!, markets.openedAt(markets.of(s)));
          if (now - last > this.staleAlertMs) {
            if (!this.staleSymbols.has(s.symbol)) {
              this.staleSymbols.add(s.symbol);
              this.alert("ltp_symbol_stale", { symbol: s.symbol, ms: now - last });
            }
          } else {
            this.staleSymbols.delete(s.symbol);
          }
        }
        if (this.watchedSince.size > subs.length) {
          const live = new Set(subs.map((x) => x.symbol));
          for (const k of [...this.watchedSince.keys()]) if (!live.has(k)) this.watchedSince.delete(k);
        }
      }
    }
    if (this.orders && !this.deps.usePoller) {
      const oh = this.orders.health();
      if (oh.downSince === null) {
        this.ordersDownAlerted = false;
      } else {
        const since = Math.max(oh.downSince, openedAt);
        if (!this.ordersDownAlerted && now - since > this.orderDownMs) {
          this.ordersDownAlerted = true;
          this.alert("order_updates_down", { ms: now - since, downSince: oh.downSince, state: oh.state });
        }
      }
    }
  }

  /** A fresh tick for `symbol` within `maxAgeMs` on an existing feed. */
  isLtpHealthy(symbol: string, maxAgeMs: number): boolean {
    const t = this.ltp?.lastTickAt(symbol);
    return t !== undefined && Date.now() - t <= maxAgeMs;
  }

  /** The order-update stream is connected (or the REST poller is the stream). */
  orderStreamReady(): boolean {
    if (this.deps.usePoller) return true;
    return this.orders?.health().state === "open";
  }

  /** The current LTP feed, if any. */
  ltpFeed(): LtpFeed | null {
    return this.ltp;
  }

  health(): FeedManagerHealth {
    const now = Date.now();
    const symbols: Record<string, { tickAgeMs: number | null; stale: boolean }> = {};
    let ltp: FeedManagerHealth["ltp"];
    if (this.ltp) {
      const h = this.ltp.health();
      for (const s of this.ltp.subscriptions()) {
        const t = this.ltp.lastTickAt(s.symbol);
        symbols[s.symbol] = { tickAgeMs: t === undefined ? null : now - t, stale: this.staleSymbols.has(s.symbol) };
      }
      ltp = { ...h, symbols };
    } else {
      ltp = { state: "none", subscriptions: 0, reconnects: 0, symbols };
    }
    if (this.deps.symbolLabels) {
      const bySymbol: Record<string, { label: string | null; tickAgeMs: number | null; stale: boolean }> = {};
      try {
        for (const { symbol, label } of this.deps.symbolLabels()) {
          const t = label !== null ? this.ltp?.lastTickAt(label) : undefined;
          bySymbol[symbol] = { label, tickAgeMs: t === undefined ? null : now - t, stale: label !== null && this.staleSymbols.has(label) };
        }
      } catch {
        /* health must never throw */
      }
      ltp.bySymbol = bySymbol;
    }
    const orderUpdates: FeedManagerHealth["orderUpdates"] = this.deps.usePoller
      ? { state: "poller" }
      : this.orders
        ? this.orders.health()
        : { state: "none" };
    return { ltp, orderUpdates, noTickReconnects: this.noTickReconnects };
  }

  // ── internals ───────────────────────────────────────────────────────────────

  private reconnected(stream: FeedStream): void {
    try {
      this.deps.onReconnect?.(stream);
    } catch {
      /* a hook must not break the feed */
    }
  }

  private suspect(stream: FeedStream, why: string): void {
    getLogger().warn("feed_auth_suspect", { stream, why });
    try {
      this.deps.onAuthSuspect?.(stream, why);
    } catch {
      /* a hook must not break the feed */
    }
  }

  private alert(kind: string, payload: Record<string, unknown>): void {
    try {
      this.deps.alert?.(kind, payload);
    } catch {
      /* never break the watchdog */
    }
  }
}
