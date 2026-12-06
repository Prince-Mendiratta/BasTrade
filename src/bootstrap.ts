// Production wiring: build the full live app (SmartApiRest + InstrumentResolver + AngelSession
// provider + AngelBroker + createApp + reconciler). Kept as a separate module so:
//   (a) src/index.ts stays a thin process entrypoint, and
//   (b) the e2e test (tests/e2e/fullPipeline.test.ts) stands up the SAME wiring against
//       in-process mock HTTP / WS servers + an injected fixture instrument resolver — entirely
//       hermetically, no real network.
//
// What wireApp does NOT do: construct/open the SmartAPI LtpFeed. The feed needs jwt+feedToken
// which only exist AFTER POST /api/session, so the caller (index.ts or the e2e test) calls
// `connectLtpFeed(...)` AFTER login. The AngelBroker boots with a NullLtpSource that throws —
// the engine handles a missing LTP by skipping with outside_price_band (fail-safe).

import { Database } from "bun:sqlite";
import type { App, AppDeps } from "./server/webhook.ts";
import { createApp } from "./server/webhook.ts";
import { openDb } from "./store/db.ts";
import { futuresSettingsRepo, orderSettingsRepo, settingsRepo, symbolsRepo } from "./store/repositories.ts";
import { marginHealth } from "./server/futuresView.ts";
import type { AuthConfig } from "./server/auth.ts";
import { SmartApiRest } from "./broker/smartApiRest.ts";
import { AngelBroker } from "./broker/angel.ts";
import { PaperBroker } from "./broker/paper.ts";
import { RoutingBroker } from "./broker/routing.ts";
import type { LtpFeed, FeedSubscription } from "./broker/feed.ts";
import type { WSOrderUpdates } from "./broker/orderUpdates.ts";
import { totp } from "./broker/totp.ts";
import { generateSession } from "./broker/session.ts";
import { SessionManager, type SessionManagerDeps } from "./broker/sessionManager.ts";
import { FeedManager, type FeedManagerDeps } from "./broker/feedManager.ts";
import { isSessionAuthError } from "./broker/authErrors.ts";
import { auditRepo } from "./store/repositories.ts";
import { getLogger } from "./observability/logger.ts";
import { getMetrics } from "./observability/metrics.ts";
import { reconcile } from "./execution/reconciler.ts";
import { bumpTagSequence, makeTradingWindow } from "./execution/supervisor.ts";
import type { LiveReadiness } from "./server/webhook.ts";
import { config } from "./config.ts";
import type { ReconcileOutcome } from "./execution/reconcilerLoop.ts";
import type { InstrumentResolver } from "./broker/instruments.ts";
import type { LtpSource, TickHandler, TickSource } from "./broker/types.ts";
import type { AngelSession } from "./store/repositories.ts";
import { angelSessionRepo } from "./store/repositories.ts";
import { TraceRecorder, nowUs } from "./observability/trace.ts";
import { wrapWithWebhookRecorder, type RawRecorder } from "./observability/rawRecorder.ts";
import { DeferredResolver } from "./broker/deferredResolver.ts";
import { SquareOffWatchdog, type SquareOffReport } from "./execution/squareOff.ts";
import { McxDailyChecks } from "./execution/mcxChecks.ts";
import { hhmmMinutes, istDate as istDateOf, istMidnight, nseCalendar, type TradingCalendar } from "./util/calendar.ts";
import { ExitWatchdog } from "./execution/exitWatchdog.ts";
import { exitWatchdogSettingsOf, mcxEngineSettingsOf } from "./server/futuresSettings.ts";
import { mcxEnabledIn, mcxMarketOpen, mcxOffsetsIn, mcxOpenedAt, mcxSessionWhenSupervised, mcxSupervisedIn } from "./execution/mcxLive.ts";
import { supervisorInterval } from "./execution/reconcilerLoop.ts";
import { fastStopsInterval } from "./execution/exitWatchdog.ts";
import { inSegmentSession } from "./util/segmentTimes.ts";
import type { McxWorkerDeps } from "./execution/alertWorker.ts";
import { eqWatchdogSettingsOf } from "./server/orderSettings.ts"; // equity order-type swap
import { AngelMarginSource, MarginCache } from "./broker/marginCache.ts";
import { snapshotOf, type Contract } from "./broker/instruments.ts";
import { enabledMcxFutures } from "./broker/mcxInstruments.ts";
import type { SymbolConfig } from "./engine/types.ts";
import type { ContractSnapshot } from "./engine/types.ts";
import { planFeedSubscriptions, type FutFeedConfig, type HeldInstrument } from "./broker/feedPlan.ts";
import { HealthModel, withHealthRoutes, type HealthThresholds } from "./notify/health.ts";
import { Throttle } from "./notify/failureStreak.ts";
import { applyFirstRunDefaults } from "./store/firstRunDefaults.ts";

export interface WireConfig {
  /**
   * Simple-UX (Dec 2026) — apply the first-run defaults on boot (src/store/firstRunDefaults.ts): once,
   * only unset values. The production boot (src/index.ts) sets it; tests that build a fresh app keep the
   * schema defaults unless they opt in.
   */
  firstRunDefaults?: boolean;
  /**
   * Wave 2 F4 — the PAPER-only futures margin fallback, % of one lot's notional, used while Angel's
   * margin calculator has given no quote (THE TRADER'S DECISION; default 15). null disables it.
   */
  futMarginFallbackPct?: number | null;
  /** sqlite DB path. ":memory:" is allowed for tests. */
  dbPath: string;
  /**
   * R1 re-verify — the trading-window predicate the supervisor obeys (no order placement outside
   * it). Default: Mon–Fri 09:15–15:30 IST. Production injects the NSE holiday calendar here (R3).
   */
  inTradingWindow?: (now: Date) => boolean;
  /** R1 re-verify N1(a) — override the config echo gate (tests; default from config). */
  ordertagEcho?: { required: boolean; verified: boolean };
  /** Dashboard auth: password + HMAC session secret. */
  auth: AuthConfig;
  /** Angel One credentials + REST/WS endpoints. */
  angel: {
    apiKey: string;
    clientCode: string;
    mpin: string;
    totpSecret: string;
    /** REST base URL — e.g. "https://apiconnect.angelone.in" or a mock for tests. */
    restBaseUrl: string;
    /** WebSocket URL — e.g. "wss://smartapisocket.angelone.in/smart-stream" or a mock. */
    wsUrl: string;
  };
  /**
   * Already-built InstrumentResolver. Production loads it from the published scrip master via
   * loadInstrumentResolver(); the e2e injects a small fixture so it doesn't hit the network.
   */
  resolver: InstrumentResolver;
  /** Injected clock. Defaults to () => new Date(). */
  now?: () => Date;
  /**
   * Optional order-update push feed wiring. When supplied AND `useOrderPoller` is false, a
   * successful /api/session call also kicks off the WSOrderUpdates push client (symmetry with
   * the LTP feed auto-connect). When omitted (e.g. tests that don't care), the route still
   * succeeds — it just doesn't start the push client.
   *
   * `useOrderPoller=true` mirrors the env-toggle rollback hatch: when set, the session route
   * skips the push-client start and the boot-time poller path in src/index.ts handles updates.
   */
  orderUpdates?: {
    /** WS URL. Defaults to wss://tns.angelone.in/smart-order-update (research §3). */
    url?: string;
    /** When true, the session route does NOT start the push client (poller fallback active). */
    useOrderPoller?: boolean;
  };
  /** v2 Batch A — tracer tuning (defaults: 250 ms flush, 10 000-event buffer, 1-in-100 ticks). */
  trace?: {
    flushIntervalMs?: number;
    maxBuffer?: number;
    feedTickSampleEvery?: number;
  };
  /**
   * T0b — optional redacted raw recorder (RECORDER_ENABLED). When set, POST /webhook bodies and
   * every raw WSOrderUpdates message are recorded (buffer push only; written off the hot path),
   * with the session tokens, API key, client code and webhook secret scrubbed.
   */
  rawRecorder?: RawRecorder;
  /**
   * Wave 2 R2 — alert inbox / worker options (see AppDeps.inbox). Production (src/index.ts) passes
   * `autoStart: false`: the listen-first boot starts the worker only after recovery.
   */
  inbox?: AppDeps["inbox"];
  /** TEST-ONLY — REST timing overrides (drills; production uses the SmartApiRest defaults). */
  rest?: { orderTimeoutMs?: number; readTimeoutMs?: number; readMinIntervalMs?: number };
  /** TEST-ONLY — crash points for the drills (see AppDeps.faults). */
  faults?: (point: string) => void;
  // ── Wave 2 R3a — session + feeds ────────────────────────────────────────────────────
  /** SessionManager options (auto-mint default OFF; re-mint on, 60 s cooldown, 3/day). */
  session?: Pick<SessionManagerDeps, "autoMint" | "remint" | "retry" | "noSessionAlertAt" | "dayEndAt" | "maxAttemptsPerDay" | "mintStuckMs">;
  /** FeedManager options. */
  feeds?: Pick<
    FeedManagerDeps,
    "noTickReconnectMs" | "staleAlertMs" | "orderDownAlertMs" | "watchdogIntervalMs" | "subscriptionPollMs" | "feedOptions" | "orderUpdateOptions" | "marketOpen" | "marketOpenAt" | "markets"
  > & {
    /**
     * Live entries also need a fresh tick for their symbol (within liveFreshTickMs, default 10 s) and
     * the order-update stream (or the poller). Production on (index.ts); default off for tests.
     */
    liveReadiness?: boolean;
    liveFreshTickMs?: number;
  };
  /** P1 sink for the managers (default: an `alert:P1:<kind>` audit row + an error log line). */
  alert?: (kind: string, payload: Record<string, unknown>) => void;
  // ── Wave 2 R3b ──
  /** The NSE calendar (default: the shared one — built-in holidays + NSE_HOLIDAYS). */
  calendar?: TradingCalendar;
  /**
   * Override the trading-day test (default: `calendar.isTradingDay`). ONE predicate for the alert
   * worker (R3b) and the R3a managers (SessionManager auto-mint / no-session alarm, scrip refresh).
   */
  isTradingDay?: (istDate: string) => boolean;
  /** Wave 2 R4 — health thresholds (default: config.alerting — INBOX_BACKLOG_ALERT_S etc.). */
  health?: Partial<HealthThresholds>;
}

/** MCX M7 — the websocket exchangeType of MCX contracts (mcx_fo): the feed watchdog's MCX market. */
const MCX_EXCHANGE_TYPE = 5;

export interface WiredApp {
  /** The built fetch handler — ready to hand to Bun.serve. */
  app: App;
  /** Underlying DB connection (production owns the lifetime). */
  db: Database;
  /**
   * The routing broker — every webhook → OrderManager call flows through this. Per-call
   * dispatch to `live` or `paper` based on settings.global_paper_mode + the symbol's
   * paper_mode flag.
   */
  broker: RoutingBroker;
  /** The underlying live broker. Used by OrderPoller / WSOrderUpdates push client. */
  live: AngelBroker;
  /** The underlying paper broker — handles paper fills off the shared LTP feed. */
  paper: PaperBroker;
  /**
   * Build an LtpFeed for `subscriptions` using the session tokens currently in the DB, connect
   * it, and wire it as the broker's LtpSource. Returns the feed so the caller can close() it
   * on shutdown. Production calls this once after POST /api/session has succeeded; the e2e
   * test calls it after seeding angel_session via a real session login against the mock.
   */
  connectLtpFeed: (subscriptions: readonly FeedSubscription[]) => Promise<LtpFeed>;
  /**
   * Start the WSOrderUpdates push client using the session tokens currently in the DB. Throws
   * if `orderUpdates` was not configured on wireApp() OR `useOrderPoller` is true (poller
   * fallback active). The session route + index.ts call this; tests can call it directly.
   * The returned client is tracked internally so shutdownOrderUpdates() can stop it.
   */
  startOrderUpdates: () => Promise<WSOrderUpdates>;
  /** Stop the currently-running push client (idempotent; no-op if not started). */
  shutdownOrderUpdates: () => void;
  /**
   * Run the startup reconciler (Task 1.11). Production calls this before serving traffic.
   * Tests can omit it. v2 Batch A: with no Angel session there is nothing to reconcile
   * against, so it returns "skipped_no_session" without calling the broker.
   */
  reconcileOnce: () => Promise<ReconcileOutcome>;
  /**
   * v2 Batch A — the db-backed trace recorder (already started). The caller stops it on
   * shutdown (final flush) and runs retention/clock maintenance against it.
   */
  tracer: TraceRecorder;
  /** Wave 2 R1b — called on every LTP / order-update feed REconnect (point it at the supervisor's kick). */
  setReconnectHandler: (fn: () => void) => void;
  /** R1 re-verify addendum — live-entry readiness (session today + tag sequence verified); never throws. */
  ensureLiveEntriesReady: (symbol?: string) => Promise<LiveReadiness>;
  /** Wave 2 R2 — close every LTP feed this app connected (the SIGTERM drain). Idempotent. */
  shutdownLtpFeeds: () => void;
  /** Wave 2 R3a — the session owner (validity, re-mint, optional auto-mint). index.ts starts its timer. */
  sessionManager: SessionManager;
  /** Wave 2 R3a — the sockets owner (LTP + order updates). index.ts starts its watchdog. */
  feedManager: FeedManager;
  /**
   * R3a review M3 — THE trading-day predicate (IST date → open; R3b's NSE calendar by default) used by
   * the worker and the R3a managers. index.ts hands it to the scrip refresher.
   */
  isTradingDay: (isoDate: string) => boolean;
  /**
   * Wave 2 R3b — our own end-of-day square-off (live + paper, the NSE calendar). index.ts runs it
   * on every supervisor-loop tick (boot = the catch-up), replacing PaperBroker.runEodSquareOff.
   */
  squareOff: SquareOffWatchdog;
  /** F3 review — the exit watchdog (stop gap-through, exit reprice, FUT entry TTL); run by supervisorTick. */
  exitWatchdog: ExitWatchdog;
  /** Wave 2 F4 — the futures margin-per-lot cache (index.ts starts / stops its refresh timer). */
  margins: MarginCache;
  squareOffOnce: () => Promise<SquareOffReport>;
  /**
   * R3b review H2 — ONE supervisor-loop tick: the supervisor pass, then the square-off — which runs
   * EVEN WHEN the pass throws (an order-book outage, a session error), so neither lane misses its
   * square-off. The pass's error is re-thrown afterwards (the loop logs it); a square-off error is
   * logged + paged by the watchdog itself and never masks the pass's outcome.
   */
  supervisorTick: () => Promise<ReconcileOutcome>;
  /**
   * Wave 2 R4 — the health model behind /health/live, /health/ready, the Healthchecks.io pinger and
   * the health monitor. index.ts hands it the drain flag and the scrip master's freshness.
   */
  health: HealthModel;
  /**
   * MCX M7 — the supervisor loop's cadence on the UNION (index.ts): 15 s in NSE hours and, while MCX is
   * supervised (the switch, or an MCX row held), through the MCX session; 5 min otherwise.
   */
  supervisorInterval: (now: Date) => number;
  /** MCX M7 — the 2 s stop pass's cadence on the same union (index.ts startFastStops). */
  fastStopsInterval: (now: Date) => number;
  /**
   * R4 review MED-1 — late-bind the DIRECT P1 sink (index.ts: the notifier, started after wireApp).
   * Used where no audit row can be written (the webhook's inbox commit failed).
   */
  setDirectAlert: (fn: (kind: string, payload: Record<string, unknown>) => void) => void;
}

/** An LtpSource that always throws — used until a real LtpFeed is connected post-login. */
const NULL_LTP_SOURCE: LtpSource = {
  getLtp(symbol: string): number {
    throw new Error(`LTP source not yet connected (POST /api/session first; symbol "${symbol}")`);
  },
};

/**
 * A TickSource that throws on getLtp and never delivers ticks. Used by PaperBroker until
 * the real LtpFeed is connected post-login (mirrors AngelBroker's NULL_LTP_SOURCE). Returning
 * a noop unsubscribe keeps the PaperBroker constructor's tick subscription contract intact.
 */
const NULL_TICK_SOURCE: TickSource = {
  getLtp(symbol: string): number {
    throw new Error(`Tick source not yet connected (POST /api/session first; symbol "${symbol}")`);
  },
  onTick(_handler: TickHandler): () => void {
    return () => {};
  },
};

/**
 * Build the live app. Does NOT call Bun.serve — the caller owns the server lifecycle.
 * Does NOT connect the LTP feed — call `connectLtpFeed` after a session is minted.
 * Does NOT call reconcile() — exposed as `reconcileOnce` so the caller can sequence it.
 */
export function wireApp(cfg: WireConfig): WiredApp {
  const now = cfg.now ?? (() => new Date());
  const db = openDb(cfg.dbPath);
  // A brand-new prod DB boots ready: ensure the singleton settings row exists with safe defaults.
  const freshSettings = settingsRepo.ensureDefault(db);
  // Simple-UX — the first-run defaults (once; only unset values; the production boot opts in).
  if (cfg.firstRunDefaults === true) applyFirstRunDefaults(db, { fresh: freshSettings, now });

  // v2 Batch A — one batch-flushing recorder for the whole process. Session tokens are
  // scrubbed from serialised attrs at flush time (defence in depth).
  const tracer = new TraceRecorder({
    db,
    ...(cfg.trace?.flushIntervalMs !== undefined ? { flushIntervalMs: cfg.trace.flushIntervalMs } : {}),
    ...(cfg.trace?.maxBuffer !== undefined ? { maxBuffer: cfg.trace.maxBuffer } : {}),
    tokens: () => angelSessionRepo.get(db) ?? null,
  });
  tracer.start();
  /** T0b — optional raw webhook/order-update recorder (see WireConfig.rawRecorder). */
  const rawRecorder = cfg.rawRecorder;

  // SmartApiRest: jwt is read from the persisted session row on every call (lazy). Before
  // POST /api/session it returns "" — every authed call then fails with a typed BrokerError,
  // which is exactly the safety we want (you cannot trade without a session).
  // R3a — the JWT comes from the SessionManager: TODAY's session only ("" otherwise — a dead token is
  // never sent). A session error on an authed call is reported to it (single-flight re-mint; a
  // retry-safe read / cancel is re-sent once with the new JWT).
  const log = getLogger();
  const alert =
    cfg.alert ??
    ((kind: string, payload: Record<string, unknown>): void => {
      log.error(kind, payload);
      try {
        auditRepo.append(db, "error", JSON.stringify(payload), "P1", `alert:P1:${kind}`);
      } catch {
        /* the log line stands */
      }
    });
  let sessionManagerRef: SessionManager | null = null;
  const rest = new SmartApiRest({
    baseUrl: cfg.angel.restBaseUrl,
    apiKey: cfg.angel.apiKey,
    getJwt: () => sessionManagerRef?.jwt() ?? "",
    onAuthError: (info) => sessionManagerRef?.reportAuthError(info) ?? Promise.resolve(false),
    ...(cfg.rest ?? {}),
  });

  const live = new AngelBroker({
    rest,
    resolver: cfg.resolver,
    ltpSource: NULL_LTP_SOURCE,
    db,
  });

  // Paper broker reads slippage + tick size from the symbols + resolver, so paper fills
  // are realistic. Both fall back to safe defaults if the symbol row is missing (a routing
  // mismatch would be caught earlier by the gauntlet; here we never throw on lookup).
  const paper = new PaperBroker({
    db,
    ltpSource: NULL_TICK_SOURCE,
    slippageTicksFor: (symbol) => symbolsRepo.get(db, symbol)?.paperSlippageTicks ?? 1,
    tickSizeFor: (symbol) => {
      try {
        return cfg.resolver.resolve(symbol).tickSize;
      } catch {
        return 0.05; // sensible default if symbol isn't in the scrip master yet
      }
    },
    now,
    // Wave 2 F3 — paper refuses what live refuses (freeze qty, lot size) for NFO orders.
    contractFacts: (key) => {
      try {
        return cfg.resolver.byKey?.(key);
      } catch {
        return undefined;
      }
    },
  });

  const broker = new RoutingBroker({ db, paper, live });
  // R1b — a feed reconnect may have hidden fills: the caller (index.ts) points this at the
  // supervisor loop's kick().
  let reconnectHandler: () => void = () => {};

  // R1 review (part 1, H2) — LIVE entries wait until the positions sequence is known to be past
  // every ordertag the broker saw today (a same-day DB restore would re-use tags). One read of the
  // order book + trade book, needing today's session; retried until it succeeds.
  // R1 re-verify addendum — run EAGERLY on POST /api/session success and on the supervisor's
  // passes (so the first live alert does not pay the two rate-limited reads); never throws.
  let tagSequenceVerified = false;
  const liveFreshTickMs = cfg.feeds?.liveFreshTickMs ?? 10_000;
  async function ensureLiveEntriesReady(symbol?: string): Promise<LiveReadiness> {
    const session = angelSessionRepo.get(db);
    if (!session) return { ready: false, reason: "no_session" }; // no live orders possible yet
    // A session row from an earlier IST day: its JWT is dead — live orders would be rejected.
    // (Earlier day only: a generatedAt AHEAD of the injected clock — wall-clock stamp vs a test clock — is not stale.)
    if (isEarlierIstDay(session.generatedAt, now())) return { ready: false, reason: "session_stale" };
    // R3a — a session error was seen and its re-mint is running / owed: hold, do not send.
    // R3a review nit — `session_dead` when no re-mint will happen (a manual Generate Session is needed).
    const unusable = sessionManager.unusableReason();
    if (unusable !== null) return { ready: false, reason: unusable };
    // R3a — the feeds: the fills must be heard (order-update socket open, or the poller) and the price
    // must be fresh (a tick for THIS symbol within liveFreshTickMs). In-memory checks only.
    if (cfg.feeds?.liveReadiness) {
      if (!feedManager.orderStreamReady()) return { ready: false, reason: "order_stream_down" };
      if (symbol !== undefined && !feedManager.isLtpHealthy(symbol, liveFreshTickMs)) return { ready: false, reason: "ltp_unhealthy" };
    }
    if (tagSequenceVerified) return { ready: true };
    try {
      await bumpTagSequence(db, broker, now, "live");
    } catch {
      return { ready: false, reason: "tag_sequence_unverified" }; // the book is unreadable: retried
    }
    tagSequenceVerified = true;
    return { ready: true };
  }
  // The supervisor obeys this window (read-only outside it): 09:15–15:30 IST on an NSE trading day
  // (R3b: the shared calendar — built-in holidays + NSE_HOLIDAYS).
  const calendar = cfg.calendar ?? nseCalendar();
  const inTradingWindow = cfg.inTradingWindow ?? makeTradingWindow(config.nseHolidays, calendar);

  // R3a review M3 + the R3b merge — ONE trading-day predicate (the NSE calendar) for the alert worker
  // and every R3a manager (session auto-mint / no-session alarm, scrip refresh).
  const isTradingDay = cfg.isTradingDay ?? ((d: string) => calendar.isTradingDay(d));
  const nseMarketOpen = cfg.feeds?.marketOpen ?? (() => inTradingWindow(now()));
  // F-1 — today's session open from the shared calendar (special sessions included): staleness
  // clocks start no earlier. Wall clock, like the feed's own tick ages.
  const nseMarketOpenAt =
    cfg.feeds?.marketOpenAt ??
    ((nowMs: number) => {
      const date = istDate(nowMs);
      const hours = calendar.sessionHours(date);
      const open = hours ? hhmmMinutes(hours.open) : null;
      return open === null ? null : istMidnight(date).getTime() + open * 60_000;
    });
  // MCX M7 — "MCX supervised" (the trader's switch, or an MCX row still held): the process-level
  // schedules (cadence, session day, health hours) follow the union of the sessions while it is on.
  const mcxSupervised = (): boolean => mcxSupervisedIn(db);

  // R3a — the FeedManager is the ONE owner of the trading LTP feed and the order-update socket. A
  // second login hot-swaps their tokens (the old code built a new LtpFeed and left the old one
  // reconnecting with dead tokens — R09-C).
  const feedManager: FeedManager = new FeedManager({
    ltpUrl: cfg.angel.wsUrl,
    ...(cfg.orderUpdates?.url !== undefined ? { orderUpdateUrl: cfg.orderUpdates.url } : {}),
    apiKey: cfg.angel.apiKey,
    clientCode: cfg.angel.clientCode,
    session: () => sessionManager.current(),
    // R3a review M2 — enabled symbols ∪ every symbol still holding an open / pending position.
    subscriptions: () => feedSubscriptions(db, cfg.resolver, now(), { isTradingDay }),
    // F4 — /api/metrics feed health by enabled symbol (a FUT symbol by its active contract).
    symbolLabels: () => enabledSymbolLabels(db, cfg.resolver, now(), isTradingDay),
    // WSOrderUpdates is a LIVE-only feed: drive the LIVE broker's emitOrderUpdate (its subscribers
    // include the RoutingBroker's fan-out).
    orderUpdateBroker: live,
    onLtpSource: (feed) => {
      live.setLtpSource(feed);
      // PaperBroker also rides the SAME WebSocket feed — paper does not subscribe its own.
      paper.setLtpSource(feed);
    },
    onReconnect: () => reconnectHandler(),
    onAuthSuspect: (stream, why) => void probeSession(stream, why),
    alert,
    marketOpen: nseMarketOpen,
    marketOpenAt: nseMarketOpenAt,
    // MCX M7 — per market: an MCX contract (exchangeType 5) is watched in the MCX session while MCX is
    // supervised; everything else in NSE hours, exactly as before.
    markets: cfg.feeds?.markets ?? {
      list: ["NSE", "MCX"],
      of: (s) => (s.exchangeType === MCX_EXCHANGE_TYPE ? "MCX" : "NSE"),
      open: (m) => (m === "MCX" ? mcxMarketOpen(db, now()) : nseMarketOpen()),
      openAt: (m, nowMs) => (m === "MCX" ? mcxOpenedAt(nowMs) : nseMarketOpenAt(nowMs)),
    },
    ...(cfg.orderUpdates?.useOrderPoller === true ? { usePoller: true } : {}),
    tracer,
    ...(cfg.trace?.feedTickSampleEvery !== undefined
      ? { feedOptions: { tickSampleEvery: cfg.trace.feedTickSampleEvery, ...(cfg.feeds?.feedOptions ?? {}) } }
      : cfg.feeds?.feedOptions
        ? { feedOptions: cfg.feeds.feedOptions }
        : {}),
    ...(cfg.feeds?.orderUpdateOptions ? { orderUpdateOptions: cfg.feeds.orderUpdateOptions } : {}),
    ...(cfg.feeds?.noTickReconnectMs !== undefined ? { noTickReconnectMs: cfg.feeds.noTickReconnectMs } : {}),
    ...(cfg.feeds?.staleAlertMs !== undefined ? { staleAlertMs: cfg.feeds.staleAlertMs } : {}),
    ...(cfg.feeds?.orderDownAlertMs !== undefined ? { orderDownAlertMs: cfg.feeds.orderDownAlertMs } : {}),
    ...(cfg.feeds?.watchdogIntervalMs !== undefined ? { watchdogIntervalMs: cfg.feeds.watchdogIntervalMs } : {}),
    ...(cfg.feeds?.subscriptionPollMs !== undefined ? { subscriptionPollMs: cfg.feeds.subscriptionPollMs } : {}),
    // T0b — tap raw messages for the recorder (a buffer push; the update path is unchanged).
    ...(rawRecorder
      ? {
          onOrderUpdateEvent: (e: { type: string; raw?: string }) => {
            if (e.type === "message" && e.raw !== undefined) rawRecorder.recordOrderUpdate(e.raw, nowUs());
          },
        }
      : {}),
  });

  // Wave 2 F4 — the futures margin per lot, refreshed OFF the hot path (every 5 min, and on every new
  // session) for every enabled FUT symbol's active contract; the alert worker reads it from memory.
  // Only with a usable session (no dead-token calls). index.ts starts / stops its timer.
  let sessionUsable: () => boolean = () => false;
  const margins = new MarginCache({
    source: new AngelMarginSource(rest),
    now: () => now().getTime(),
    contracts: () => futuresContractsToday(db, cfg.resolver, now(), isTradingDay),
    alert: (code, payload) => alert(code, payload),
    ready: () => sessionUsable(),
    ...(cfg.futMarginFallbackPct !== undefined ? { fallbackPct: cfg.futMarginFallbackPct } : {}),
  });

  // R3a — the SessionManager: today-only validity, single-flight re-mint, the optional auto-mint.
  // Every new session is hot-swapped into the feeds. It never confirms capital.
  const sessionManager: SessionManager = new SessionManager({
    db,
    now,
    login: () => generateSession(rest, cfg.angel.clientCode, cfg.angel.mpin, totp(cfg.angel.totpSecret)),
    onSession: (session) => {
      void margins.refresh(); // F4 — a new session: re-price the futures margin at once
      return feedManager.applySession(session);
    },
    alert,
    isTradingDay,
    // MCX M7 — the MCX day while MCX is supervised: an evening-only day auto-mints / pages too.
    extraSession: mcxSessionWhenSupervised(db),
    ...(cfg.session ?? {}),
  });
  sessionManagerRef = sessionManager;
  sessionUsable = () => sessionManager.isUsable();

  /**
   * R3a — a socket's handshake keeps being rejected. Verify the session with ONE authed REST read:
   * a session error there goes through the SessionManager (re-mint → both sockets swap). If the read
   * succeeds the JWT is fine and the socket problem is something else: P1, no re-mint. Single-flight.
   */
  let probing: Promise<void> | null = null;
  function probeSession(stream: string, why: string): Promise<void> {
    if (probing) return probing;
    probing = (async () => {
      if (!sessionManager.isValidToday()) return; // nothing to verify; the morning login is owed
      try {
        await live.listOrders();
        alert("feed_handshake_rejected", { stream, why, session: "ok" });
      } catch (e) {
        if (!isSessionAuthError(e)) alert("feed_handshake_rejected", { stream, why, session: "unverified" });
      }
    })().finally(() => {
      probing = null;
    });
    return probing;
  }

  async function connectLtpFeed(subscriptions: readonly FeedSubscription[]): Promise<LtpFeed> {
    if (!sessionManager.current()) {
      throw new Error("connectLtpFeed: no angel_session valid today — POST /api/session first.");
    }
    return feedManager.ensureLtp(subscriptions);
  }

  async function startOrderUpdates(): Promise<WSOrderUpdates> {
    if (!cfg.orderUpdates) {
      throw new Error("startOrderUpdates: order-update wiring not configured on wireApp()");
    }
    if (cfg.orderUpdates.useOrderPoller) {
      throw new Error("startOrderUpdates: poller fallback is active (useOrderPoller=true)");
    }
    if (!sessionManager.current()) {
      throw new Error("startOrderUpdates: no angel_session valid today — POST /api/session first.");
    }
    return feedManager.ensureOrderUpdates();
  }

  function shutdownOrderUpdates(): void {
    feedManager.stopOrderUpdates();
  }

  // R3a — /api/metrics `health`: the session, the sockets, and the live-readiness inputs.
  getMetrics().registerHealth("session", () => sessionManager.status());
  getMetrics().registerHealth("feeds", () => ({
    ...feedManager.health(),
    liveReadiness: {
      required: cfg.feeds?.liveReadiness === true,
      sessionValidToday: sessionManager.isValidToday(),
      orderStreamReady: feedManager.orderStreamReady(),
      freshTickMs: liveFreshTickMs,
    },
  }));
  // Wave 2 F6 — the margin cache's freshness per active FUT contract (the dashboard's health panel).
  const marginsHealth = () =>
    marginHealth({
      contracts: futuresContractsToday(db, cfg.resolver, now(), isTradingDay),
      quote: (c) => margins.get(c),
      nowMs: now().getTime(),
      maxAgeS: futuresSettingsRepo.get(db).futMarginMaxAgeS ?? 600,
      fallbackPct: margins.fallbackPct,
    });
  getMetrics().registerHealth("margins", marginsHealth);

  // Whether to offer the auto-start to the session route. Tied to the env-toggle: when the
  // poller fallback is active, the route MUST NOT start the push client (a single source of
  // truth feeds OrderManager). When orderUpdates is omitted entirely, the route also skips.
  const pushClientEnabled =
    cfg.orderUpdates !== undefined && cfg.orderUpdates.useOrderPoller !== true;

  // T0b — the raw recorder scrubs these values (read at flush time, off the hot path).
  rawRecorder?.addSecrets(() => {
    const session = angelSessionRepo.get(db);
    let webhookSecret: string | undefined;
    try {
      webhookSecret = settingsRepo.get(db).webhookSecret;
    } catch {
      webhookSecret = undefined;
    }
    return [session?.jwtToken, session?.feedToken, cfg.angel.apiKey, cfg.angel.clientCode, cfg.angel.mpin, webhookSecret];
  });
  // T0b review R3 — webhook bodies are stored only when they carry the configured secret.
  rawRecorder?.addWebhookSecret(() => {
    try {
      return settingsRepo.get(db).webhookSecret;
    } catch {
      return null;
    }
  });

  // R4 review MED-1 — the direct P1 sink, bound by index.ts once the notifier exists.
  let directAlert: (kind: string, payload: Record<string, unknown>) => void = () => {};
  const coreApp = createApp({
    alertDirect: (kind, payload) => directAlert(kind, payload),
    // createApp consumes a Broker port; the RoutingBroker satisfies it (per-symbol
    // dispatch is transparent to webhook + OrderManager).
    broker,
    db,
    now,
    sessionRest: rest,
    totpProvider: () => totp(cfg.angel.totpSecret),
    sessionCredentials: { clientCode: cfg.angel.clientCode, mpin: cfg.angel.mpin },
    // R3a — the manual login is single-flight with any automatic re-mint and hot-swaps the feeds.
    sessionMint: () => sessionManager.mint("manual"),
    // R3a review M1 — a stop / target rejected by a dead token is re-placed once after the re-mint.
    awaitSessionUsable: (ms) => sessionManager.waitUsable(ms),
    auth: cfg.auth,
    tracer,
    // Wave 2 F1 — positions snapshot their contract; follow-ups are placed by its key.
    instruments: cfg.resolver,
    // Wave 2 F4 — the worker's futures snapshot reads the margin per lot from this cache.
    futures: { margins },
    ensureLiveEntriesReady,
    ordertagEcho: cfg.ordertagEcho ?? { required: config.liveRequiresOrdertagEcho, verified: config.ordertagEchoVerified },
    // Auto-connect the LTP feed on a successful /api/session. Best-effort and non-blocking —
    // the session route awaits the start of the attempt but the feed connect itself fires
    // and audits its own outcome (decision: ltp_feed_connected / ltp_feed_failed).
    connectLtpFeed,
    enabledSubscriptions: () => feedSubscriptions(db, cfg.resolver, now(), { isTradingDay }),
    // Symmetry with G.1 — start the order-update push client on /api/session success too,
    // so a fresh-day workflow (server up → first login) brings BOTH feeds online without
    // a restart. Only wired when the poller fallback is NOT active.
    ...(pushClientEnabled ? { startOrderUpdates } : {}),
    ...(cfg.inbox ? { inbox: cfg.inbox } : {}),
    ...(cfg.faults ? { faults: cfg.faults } : {}),
    // R2 review L4 — the listen-first boot's resolver is deferred: no login until it is loaded.
    ...(cfg.resolver instanceof DeferredResolver ? { bootReady: () => (cfg.resolver as DeferredResolver).isReady() } : {}),
    // R3b — no entries on a non-trading IST day (the NSE calendar).
    isTradingDay,
    // MCX M7 — M5's worker seams from the STORED settings (re-read per alert): MCX off by default.
    mcx: mcxWorkerDeps(db),
  });
  const recordedApp = rawRecorder ? wrapWithWebhookRecorder(coreApp, rawRecorder) : coreApp;

  // ── Wave 2 R4 — health: /health/live (public), /health/ready (loopback / dashboard session) ──
  // `/health` itself is unchanged (createApp). Read from memory + one indexed inbox query.
  const health = new HealthModel({
    db,
    now,
    worker: coreApp.worker,
    // MCX M7 — the union: NSE hours, or the MCX session while MCX is supervised (unchanged when off).
    inMarketHours: (at) => inTradingWindow(at) || mcxMarketOpen(db, at),
    marketOpenAt: (nowMs) => {
      const hours = calendar.sessionHours(istDate(nowMs));
      const open = hours ? hhmmMinutes(hours.open) : null;
      const nse = open === null ? null : istMidnight(istDate(nowMs)).getTime() + open * 60_000;
      // MCX M7 — in the MCX evening (NSE closed) the clocks start at the MCX open.
      if (!inTradingWindow(new Date(nowMs)) && mcxMarketOpen(db, new Date(nowMs))) return mcxOpenedAt(nowMs);
      return nse;
    },
    session: () => ({ validToday: sessionManager.isValidToday(), state: sessionManager.status().state }),
    feeds: () => {
      const h = feedManager.ltpFeed()?.health();
      return {
        ltpState: h?.state ?? "none",
        newestTickAgeMs: h?.lastTickAt ? Math.max(0, Date.now() - h.lastTickAt) : null,
        subscriptions: h?.subscriptions ?? 0,
        orderUpdates: feedManager.orderStreamReady() ? "open" : "down",
        expected: symbolsRepo.listEnabled(db).length,
      };
    },
    // R4 review round 2 F2 — when today's session became valid (a manual login mid-morning).
    sessionValidSince: () => {
      if (!sessionManager.isValidToday()) return null;
      const t = Date.parse(angelSessionRepo.get(db)?.generatedAt ?? "");
      return Number.isFinite(t) ? t : null;
    },
    // R4 review HIGH-1 — the last GOOD supervisor pass (ReconcilerLoop → metrics.markReconciled).
    supervisorLastOkAt: () => {
      const iso = getMetrics().lastReconciledAt();
      return iso ? Date.parse(iso) : null;
    },
    calendarCoverage: (today) => calendar.coverageWarning(today),
    margins: marginsHealth,
    thresholds: {
      backlogAlertMs: cfg.health?.backlogAlertMs ?? config.alerting.backlogAlertMs,
      processingAlertMs: cfg.health?.processingAlertMs ?? config.alerting.processingAlertMs,
      feedFreshMs: cfg.health?.feedFreshMs ?? config.alerting.feedFreshMs,
      feedGraceMs: cfg.health?.feedGraceMs ?? config.alerting.feedGraceMs,
      supervisorStaleMs: cfg.health?.supervisorStaleMs ?? config.alerting.supervisorStaleMs,
      bootGraceMs: cfg.health?.bootGraceMs ?? config.bootNotReadyMs,
    },
  });
  const app = withHealthRoutes(recordedApp, health, cfg.auth);
  // ── end R4 ──

  // ── Wave 2 R3b — the end-of-day square-off watchdog (both lanes, the app's order manager so
  //    it shares the per-position locks). Live orders need TODAY's Angel session.
  // F3 review HIGH-2 / HIGH-3 / MEDIUM-6 — the exit watchdog (stop gap-through, exit reprice, FUT entry
  // TTL), both lanes, on every supervisor tick after the square-off. The live lane needs a session.
  const exitWatchdog = new ExitWatchdog({
    db,
    orderManager: coreApp.orderManager,
    now,
    // F4 — the trader's stored watchdog settings (unset → the defaults), re-read every tick.
    // Equity order-type swap — plus the stored equity LIMIT-entry TTL (eqEntryTtlS).
    settings: () => ({ ...exitWatchdogSettingsOf(futuresSettingsRepo.get(db)), ...eqWatchdogSettingsOf(orderSettingsRepo.get(db)) }),
    liveReady: () => sessionManager.isUsable(),
    alert: (a) => {
      log.warn("exit_watchdog_alert", { level: a.level, code: a.code, ...a.payload });
      try {
        auditRepo.append(db, "error", JSON.stringify(a.payload), a.level, `alert:${a.level}:${a.code}`);
      } catch {
        /* the log line stands */
      }
    },
  });

  const squareOff = new SquareOffWatchdog({
    db,
    orderManager: coreApp.orderManager,
    now,
    calendar,
    // The R3b/R3a merge — the SAME session picture as the worker: usable today. While a re-mint is in
    // flight / owed (it WILL be retried) wait for it briefly rather than page squareoff_no_session; a
    // dead session (no re-mint coming) or none at all is not ready.
    liveReady: async (maxWaitMs?: number) => {
      if (sessionManager.isUsable()) return true;
      // N1 — never wait past the deadline guard the watchdog passes in.
      const wait = Math.min(10_000, maxWaitMs ?? 10_000);
      if (sessionManager.unusableReason() === "session_reminting" && wait > 0) return sessionManager.waitUsable(wait);
      return false;
    },
    deadlineMarginMs: config.squareOffDeadlineMarginS * 1000,
    // MCX M7 — the live MCX square-off while MCX is supervised (the switch, or a live MCX row still held),
    // at the trader's offsets.
    mcxLive: () => mcxSupervisedIn(db, "live"),
    mcxOffsets: () => mcxOffsetsIn(db),
  });

  // MCX M7a — the daily MCX checks (review dates, the devolvement expected set, MCX_* config issues),
  // on every supervisor tick, throttled inside; silent while MCX is disabled (config issues: P2).
  // MCX M3b — `master`: the MCX index of the resolver in use (the boot load or the last refresh;
  // null while MCX is not a traded exchange). Check (b) reads the devolvement derivation the scrip
  // loads feed (refreshMcxDevolvement → setMcxDevolvementFromMaster).
  // MCX M7 — "enabled" is the trader's stored switch (M7a's hand-off), re-read on every run.
  const mcxChecks = new McxDailyChecks({ db, now, master: () => cfg.resolver.mcxMaster?.() ?? null, enabled: () => mcxEnabledIn(db) });

  // reconcile() needs the LIVE broker (it queries the SmartAPI order book / position book). Paper
  // rows live in our own paper_orders table and never need broker-side reconcile.
  const reconcileOnce = async (): Promise<ReconcileOutcome> => {
    const session = angelSessionRepo.get(db);
    if (!session) return "skipped_no_session";
    // The row outlives its JWT (Angel sessions are daily). A row from an earlier IST day
    // means "not logged in yet today" — skip quietly. A TODAY session that fails (a real
    // mid-day expiry, AG8001) still throws and is logged as an error by the caller.
    if (!isTodayIst(session.generatedAt, now())) return "skipped_stale_session";
    await ensureLiveEntriesReady(); // boot / each pass until done: unblocks live entries (never throws)
    // R1b — the PositionSupervisor: lane-scoped reads (live) through the routing broker, and
    // the app's own order manager, so its repairs share the live handlers' per-position locks
    // and route by each position's mode.
    await reconcile({
      broker,
      db,
      now,
      tracer,
      orderManager: app.orderManager,
      supervisor: {
        // R2 — the same echo flag the live-entry gate uses (an override in tests applies to both).
        ordertagEchoVerified: cfg.ordertagEcho?.verified ?? config.ordertagEchoVerified,
        nakedMaxMs: config.nakedMaxMs,
        inTradingWindow,
        // MCX M7 — an MCX row is acted on in the MCX session while MCX is supervised (NSE rows: unchanged).
        mcxTradingWindow: (at) => mcxSupervisedIn(db, "live") && inSegmentSession("MCX_FUT", at),
        mcxOffsets: () => mcxOffsetsIn(db),
      },
    });
    // R2 review F4 — a pass may have settled an entry a 'processing' inbox row is waiting on.
    app.worker.notify();
    return "ok";
  };

  // R4 review HIGH-1 — a supervisor-tick step that THROWS (the square-off, the exit watchdog, the paper
  // day-lapse) is a P1, at most one row per kind per 10 min; the log line stays on every tick.
  const tickThrottle = new Throttle(10 * 60_000, () => now().getTime());
  const tickAlert = (kind: string, e: unknown): void => {
    const message = e instanceof Error ? e.message : String(e);
    getLogger().error(kind, { message });
    if (tickThrottle.allow(kind)) alert(kind, { where: "supervisor_tick", message: message.slice(0, 300) });
  };

  return {
    app,
    db,
    broker,
    live,
    paper,
    connectLtpFeed,
    startOrderUpdates,
    shutdownOrderUpdates,
    supervisorTick: async (): Promise<ReconcileOutcome> => {
      let failure: unknown = null;
      let outcome: ReconcileOutcome = "ok";
      // Wave 2 F3 — paper NFO DAY orders lapse at the F&O close (before the pass reads the books).
      try {
        paper.lapseDayOrders(now());
      } catch (e) {
        tickAlert("paper_day_lapse_error", e);
      }
      try {
        outcome = await reconcileOnce();
      } catch (e) {
        failure = e;
      }
      try {
        await squareOff.tick();
      } catch (e) {
        if (e instanceof Error && e.name === "SimulatedCrash") throw e;
        tickAlert("squareoff_error", e);
      }
      try {
        await exitWatchdog.tick();
      } catch (e) {
        if (e instanceof Error && e.name === "SimulatedCrash") throw e;
        tickAlert("exit_watchdog_error", e);
      }
      // Never throws: a failing check pages P2 mcx_checks_error itself (one level per kind).
      mcxChecks.tick();
      if (failure !== null) throw failure;
      return outcome;
    },
    reconcileOnce,
    tracer,
    ensureLiveEntriesReady,
    supervisorInterval: (at: Date) => supervisorInterval(at, isTradingDay, mcxSupervised),
    fastStopsInterval: (at: Date) => fastStopsInterval(at, isTradingDay, mcxSupervised),
    setReconnectHandler: (fn: () => void) => {
      reconnectHandler = fn;
    },
    squareOff,
    exitWatchdog,
    margins,
    squareOffOnce: () => squareOff.tick(),
    shutdownLtpFeeds: () => feedManager.stopLtp(),
    sessionManager,
    feedManager,
    isTradingDay,
    health,
    setDirectAlert: (fn) => {
      directAlert = fn;
    },
  };
}

/**
 * MCX M7 — M5's alert-worker seams from the STORED settings, re-read for every MCX alert: `settings` = M4's
 * McxSettings keys the trader configured (MCX M8's columns; absent mcxEnabled = OFF → segment_disabled),
 * `offsets` = the trader's MCX offsets (unset = M2's defaults). The calendar stays the process one.
 */
export function mcxWorkerDeps(db: Database): McxWorkerDeps {
  return {
    settings: () => mcxEngineSettingsOf(futuresSettingsRepo.get(db)),
    offsets: () => mcxOffsetsIn(db),
  };
}

const IST_OFFSET_MS = 5.5 * 60 * 60 * 1000;
const istDate = (ms: number): string => new Date(ms + IST_OFFSET_MS).toISOString().slice(0, 10);

/** True iff ISO `generatedAt` falls on an EARLIER IST calendar date than `now`. Unparseable → true. */
function isEarlierIstDay(generatedAt: string, now: Date): boolean {
  const t = Date.parse(generatedAt);
  if (!Number.isFinite(t)) return true;
  return istDate(t) < istDate(now.getTime());
}

/** True iff ISO `generatedAt` falls on the same IST calendar date as `now`. Unparseable → false. */
function isTodayIst(generatedAt: string, now: Date): boolean {
  const t = Date.parse(generatedAt);
  return Number.isFinite(t) && istDate(t) === istDate(now.getTime());
}

/**
 * Build the list of enabled symbol subscriptions for the LTP feed. Reads `symbols` rows
 * with `enabled = 1` and resolves each to its SmartAPI symboltoken via the InstrumentResolver.
 * Unknown symbols (not in the scrip master) are silently skipped — the operator fixes them via
 * the dashboard. Exported so both the session route (auto-connect on login) and the boot-time
 * restart path (src/index.ts) share one helper.
 */
export function enabledSubscriptions(
  db: Database,
  resolver: InstrumentResolver,
): readonly FeedSubscription[] {
  const out: FeedSubscription[] = [];
  for (const cfg of symbolsRepo.listEnabled(db)) {
    if (cfg.kind === "FUT") continue; // F3 — a futures symbol is planned by feedSubscriptions
    try {
      const inst = resolver.resolve(cfg.symbol);
      out.push({ symbol: cfg.symbol, token: inst.symboltoken });
    } catch {
      // Symbol not in the scrip master → skip and let the operator fix it via the dashboard.
    }
  }
  return out;
}

/**
 * R3a review M2 — what the trading LTP feed subscribes: every enabled symbol, PLUS every symbol with
 * an open or pending position (by the position's stored contract — token + exchange — or, for a
 * pre-F1 row with no snapshot, by resolving its symbol). Disabling a symbol must not drop the price
 * of a position it still holds (paper SL / target / EOD fills, the supervisor's orphan-protect).
 * Deduplicated by exchangeType:token, enabled symbols first.
 *
 * Wave 2 F3 — futures (src/broker/feedPlan.ts): an enabled FUT symbol subscribes its active and next
 * contracts and its band reference; a held NFO contract is subscribed by its snapshot. Those carry
 * the key label "NFO:<token>" (or "NSE:<index token>"); equity labels are unchanged. FUT symbol
 * configs come from the store once it persists `kind` (F4) — until then only held contracts appear.
 */
export function feedSubscriptions(
  db: Database,
  resolver: InstrumentResolver,
  now: Date = new Date(),
  /**
   * F4: extra FUT configs (tests); `isTradingDay` — F4 review low 2: THE trading-day predicate the
   * worker uses, so the feed, the margin cache and the worker always pick the same contract.
   */
  opts: { futures?: readonly FutFeedConfig[]; isTradingDay?: (isoDate: string) => boolean } = {},
): readonly FeedSubscription[] {
  const equities = enabledSubscriptions(db, resolver);
  // MCX M7 — an MCX:<ticker> symbol is planned only while MCX is on (off: nothing planned, nothing paged).
  // A HELD MCX contract is subscribed by its snapshot below whatever the switch says.
  const mcxOn = mcxEnabledIn(db);
  const stored = symbolsRepo
    .listEnabled(db)
    .filter((c) => c.kind === "FUT" && (mcxOn || !isMcxSymbol(c)))
    .map((c) => {
      // MCX M6 — an MCX:<ticker> symbol plans through the MCX resolver (its rule from the ticker),
      // never the NFO name lookup.
      if (isMcxSymbol(c)) {
        const m = enabledMcxFutures([c])[0];
        const f: FutFeedConfig = { symbol: c.symbol, underlying: m?.underlying ?? c.underlying ?? c.symbol, exchange: "MCX" };
        if (m) f.mcxRule = m.rule;
        if (c.bandRef !== undefined) f.bandRef = c.bandRef;
        return f;
      }
      const f: FutFeedConfig = { symbol: c.symbol, underlying: c.underlying ?? c.symbol };
      if (c.rollDaysBeforeExpiry !== undefined) f.rollDays = c.rollDaysBeforeExpiry;
      if (c.bandRef !== undefined) f.bandRef = c.bandRef;
      return f;
    });
  const futures = [...stored, ...(opts.futures ?? [])];
  const rows = db
    .query<{ symbol: string; inst_exchange: string | null; inst_token: string | null }, []>(
      "SELECT symbol, inst_exchange, inst_token FROM positions WHERE status IN ('open', 'pending') ORDER BY id",
    )
    .all();
  const held: HeldInstrument[] = [];
  for (const r of rows) {
    // MCX M1 — a stored contract is planned by its snapshot WHATEVER its exchange: one the feed cannot
    // subscribe is a P1 alarm (feed_held_unsubscribed), never re-resolved as an NSE equity symbol.
    if (r.inst_token && r.inst_exchange) {
      held.push({ symbol: r.symbol, exchange: r.inst_exchange, token: r.inst_token });
      continue;
    }
    try {
      held.push({ symbol: r.symbol, exchange: "NSE", token: resolver.resolve(r.symbol).symboltoken });
    } catch {
      /* not in the master: nothing to subscribe (the supervisor alarms on the position itself) */
    }
  }
  const plan = planFeedSubscriptions({
    equities: equities.map((e) => ({ symbol: e.symbol, token: e.token })),
    futures,
    held,
    today: istDateOf(now),
    resolver,
    ...(opts.isTradingDay ? { resolveOptions: { isTradingDay: opts.isTradingDay } } : {}),
  });
  reportFeedProblems(db, plan.problems);
  reportFeedProblems(db, plan.alarms, "P1", "feed_held_unsubscribed");
  // MCX M6 — an enabled symbol's contract on an exchange the feed cannot subscribe: P1, never silent.
  reportFeedProblems(db, plan.unsupported, "P1", "feed_exchange_unsupported");
  return plan.subscriptions;
}

/**
 * Wave 2 F4 — the contract each enabled FUT symbol trades today (resolveFuture with its roll days),
 * deduplicated: what the margin cache keeps priced. Never throws (an unresolvable symbol is skipped).
 */
export function futuresContractsToday(db: Database, resolver: InstrumentResolver, now: Date, isTradingDay?: (isoDate: string) => boolean): ContractSnapshot[] {
  const out = new Map<string, ContractSnapshot>();
  const mcxOn = mcxEnabledIn(db); // MCX M7 — MCX contracts are priced only while MCX is on
  for (const c of symbolsRepo.listEnabled(db)) {
    if (c.kind !== "FUT" || (!mcxOn && isMcxSymbol(c))) continue;
    try {
      const snap = snapshotOf(activeContractOf(c, resolver, now, isTradingDay));
      out.set(`${snap.exchange}:${snap.token}`, snap);
    } catch {
      /* not in the master today: the worker SKIPs contract_unresolved */
    }
  }
  return [...out.values()];
}

/**
 * F4 — each enabled symbol's feed label for the feed health (equity: itself; FUT: its active
 * contract's "NFO:<token>", null when it has none today). The same predicate as the worker.
 */
export function enabledSymbolLabels(db: Database, resolver: InstrumentResolver, now: Date, isTradingDay?: (isoDate: string) => boolean): { symbol: string; label: string | null }[] {
  const out: { symbol: string; label: string | null }[] = [];
  const mcxOn = mcxEnabledIn(db); // MCX M7 — an MCX symbol has a feed-health row only while MCX is on
  for (const c of symbolsRepo.listEnabled(db)) {
    if (!mcxOn && isMcxSymbol(c)) continue;
    if (c.kind !== "FUT") {
      out.push({ symbol: c.symbol, label: c.symbol });
      continue;
    }
    try {
      const k = activeContractOf(c, resolver, now, isTradingDay);
      out.push({ symbol: c.symbol, label: `${k.exchange}:${k.symboltoken}` });
    } catch {
      out.push({ symbol: c.symbol, label: null });
    }
  }
  return out;
}

/** MCX M6 — an MCX FUT symbol: keyed "MCX:<ticker>" (03 §3.7) until the alert contract carries the exchange (M5). */
function isMcxSymbol(c: SymbolConfig): boolean {
  return c.kind === "FUT" && c.symbol.startsWith("MCX:");
}

/**
 * The contract an enabled FUT symbol's NEW entry trades today: NFO by its underlying and roll days
 * (resolveFuture); MCX M6 — an MCX:<ticker> symbol through the MCX resolver with its ticker's rule (M3b),
 * never the NFO lookup. Throws when there is none (the gate shut: MCX is not loaded).
 */
function activeContractOf(c: SymbolConfig, resolver: InstrumentResolver, now: Date, isTradingDay?: (isoDate: string) => boolean): Contract {
  if (isMcxSymbol(c)) {
    const m = enabledMcxFutures([c])[0];
    if (!m) throw new Error(`${c.symbol}: not a TradingView MCX ticker`);
    if (!resolver.resolveMcxFuture) throw new Error(`${c.symbol}: the instrument master has no MCX futures lookup`);
    return resolver.resolveMcxFuture(m.underlying, istDateOf(now), m.rule);
  }
  if (!resolver.resolveFuture) throw new Error(`${c.symbol}: the instrument master has no futures lookup`);
  return resolver.resolveFuture(c.underlying ?? c.symbol, istDateOf(now), c.rollDaysBeforeExpiry ?? 0, isTradingDay ? { isTradingDay } : {});
}

/** F3 review LOW-10 — feed-plan problems already reported, per DB, by this process (the plan re-runs every 5 s). */
const reportedFeedProblems = new WeakMap<Database, Set<string>>();

/**
 * Log each NEW feed-plan problem once, with one alert row: P2 feed_subscription_problem (an unsubscribed
 * contract or reference price); MCX M1 — P1 feed_held_unsubscribed for a HELD position with no price.
 */
function reportFeedProblems(db: Database, problems: readonly string[], level: "P1" | "P2" = "P2", code = "feed_subscription_problem"): void {
  if (problems.length === 0) return;
  let seen = reportedFeedProblems.get(db);
  if (!seen) reportedFeedProblems.set(db, (seen = new Set()));
  for (const p of problems) {
    if (seen.has(p)) continue;
    seen.add(p);
    getLogger().warn(code, { problem: p });
    try {
      auditRepo.append(db, "error", JSON.stringify({ problem: p }), level, `alert:${level}:${code}`);
    } catch {
      /* the log line stands */
    }
  }
}

export type { AngelSession };
