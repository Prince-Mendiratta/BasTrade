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
import { settingsRepo, symbolsRepo } from "./store/repositories.ts";
import type { AuthConfig } from "./server/auth.ts";
import { SmartApiRest } from "./broker/smartApiRest.ts";
import { AngelBroker } from "./broker/angel.ts";
import { PaperBroker } from "./broker/paper.ts";
import { RoutingBroker } from "./broker/routing.ts";
import { LtpFeed, type FeedSubscription } from "./broker/feed.ts";
import { WSOrderUpdates } from "./broker/orderUpdates.ts";
import { totp } from "./broker/totp.ts";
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
import { getLogger } from "./observability/logger.ts";
import { nseCalendar, type TradingCalendar } from "./util/calendar.ts";

export interface WireConfig {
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
  // ── Wave 2 R3b ──
  /** The NSE calendar (default: the shared one — built-in holidays + NSE_HOLIDAYS). */
  calendar?: TradingCalendar;
  /** Override the alert worker's trading-day test (default: `calendar.isTradingDay`). */
  isTradingDay?: (istDate: string) => boolean;
}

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
  ensureLiveEntriesReady: () => Promise<LiveReadiness>;
  /** Wave 2 R2 — close every LTP feed this app connected (the SIGTERM drain). Idempotent. */
  shutdownLtpFeeds: () => void;
  /**
   * Wave 2 R3b — our own end-of-day square-off (live + paper, the NSE calendar). index.ts runs it
   * on every supervisor-loop tick (boot = the catch-up), replacing PaperBroker.runEodSquareOff.
   */
  squareOff: SquareOffWatchdog;
  squareOffOnce: () => Promise<SquareOffReport>;
  /**
   * R3b review H2 — ONE supervisor-loop tick: the supervisor pass, then the square-off — which runs
   * EVEN WHEN the pass throws (an order-book outage, a session error), so neither lane misses its
   * square-off. The pass's error is re-thrown afterwards (the loop logs it); a square-off error is
   * logged + paged by the watchdog itself and never masks the pass's outcome.
   */
  supervisorTick: () => Promise<ReconcileOutcome>;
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
  settingsRepo.ensureDefault(db);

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
  const rest = new SmartApiRest({
    baseUrl: cfg.angel.restBaseUrl,
    apiKey: cfg.angel.apiKey,
    getJwt: () => angelSessionRepo.get(db)?.jwtToken ?? "",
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
  async function ensureLiveEntriesReady(): Promise<LiveReadiness> {
    const session = angelSessionRepo.get(db);
    if (!session) return { ready: false, reason: "no_session" }; // no live orders possible yet
    // A session row from an earlier IST day: its JWT is dead — live orders would be rejected.
    // (Earlier day only: a generatedAt AHEAD of the injected clock — wall-clock stamp vs a test clock — is not stale.)
    if (isEarlierIstDay(session.generatedAt, now())) return { ready: false, reason: "session_stale" };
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

  /** R2 — every feed connected, so the drain can close them (R16: the feed was never closed). */
  const ltpFeeds = new Set<LtpFeed>();

  async function connectLtpFeed(subscriptions: readonly FeedSubscription[]): Promise<LtpFeed> {
    const session = angelSessionRepo.get(db);
    if (!session) {
      throw new Error("connectLtpFeed: no angel_session — POST /api/session first.");
    }
    const feed = new LtpFeed({
      url: cfg.angel.wsUrl,
      jwtToken: session.jwtToken,
      apiKey: cfg.angel.apiKey,
      clientCode: cfg.angel.clientCode,
      feedToken: session.feedToken,
      subscriptions,
      tracer,
      ...(cfg.trace?.feedTickSampleEvery !== undefined ? { tickSampleEvery: cfg.trace.feedTickSampleEvery } : {}),
      onReconnect: () => reconnectHandler(),
    });
    await feed.connect();
    ltpFeeds.add(feed);
    live.setLtpSource(feed);
    // PaperBroker also rides the SAME WebSocket feed — paper does not subscribe its own.
    paper.setLtpSource(feed);
    return feed;
  }

  // Track the active push client so shutdown can stop it. A subsequent startOrderUpdates()
  // (e.g. operator triggers a second /api/session of the day) stops the previous one first.
  let activeOrderUpdates: WSOrderUpdates | null = null;

  async function startOrderUpdates(): Promise<WSOrderUpdates> {
    if (!cfg.orderUpdates) {
      throw new Error("startOrderUpdates: order-update wiring not configured on wireApp()");
    }
    if (cfg.orderUpdates.useOrderPoller) {
      throw new Error("startOrderUpdates: poller fallback is active (useOrderPoller=true)");
    }
    const session = angelSessionRepo.get(db);
    if (!session) {
      throw new Error("startOrderUpdates: no angel_session — POST /api/session first.");
    }
    if (activeOrderUpdates) {
      activeOrderUpdates.stop();
      activeOrderUpdates = null;
    }
    const client = new WSOrderUpdates({
      // WSOrderUpdates is a LIVE-only feed (push messages from Angel's order book).
      // Drive the LIVE broker's emitOrderUpdate so its subscribers (which include the
      // RoutingBroker's onOrderUpdate fan-out) see fills.
      broker: live,
      jwtToken: session.jwtToken,
      apiKey: cfg.angel.apiKey,
      clientCode: cfg.angel.clientCode,
      feedToken: session.feedToken,
      ...(cfg.orderUpdates.url !== undefined ? { url: cfg.orderUpdates.url } : {}),
      onReconnect: () => reconnectHandler(),
      // T0b — tap raw messages for the recorder (a buffer push; the update path is unchanged).
      ...(rawRecorder
        ? {
            onEvent: (e: { type: string; raw?: string }) => {
              if (e.type === "message" && e.raw !== undefined) rawRecorder.recordOrderUpdate(e.raw, nowUs());
            },
          }
        : {}),
    });
    await client.start();
    activeOrderUpdates = client;
    return client;
  }

  function shutdownOrderUpdates(): void {
    if (activeOrderUpdates) {
      activeOrderUpdates.stop();
      activeOrderUpdates = null;
    }
  }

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

  const coreApp = createApp({
    // createApp consumes a Broker port; the RoutingBroker satisfies it (per-symbol
    // dispatch is transparent to webhook + OrderManager).
    broker,
    db,
    now,
    sessionRest: rest,
    totpProvider: () => totp(cfg.angel.totpSecret),
    sessionCredentials: { clientCode: cfg.angel.clientCode, mpin: cfg.angel.mpin },
    auth: cfg.auth,
    tracer,
    // Wave 2 F1 — positions snapshot their contract; follow-ups are placed by its key.
    instruments: cfg.resolver,
    ensureLiveEntriesReady,
    ordertagEcho: cfg.ordertagEcho ?? { required: config.liveRequiresOrdertagEcho, verified: config.ordertagEchoVerified },
    // Auto-connect the LTP feed on a successful /api/session. Best-effort and non-blocking —
    // the session route awaits the start of the attempt but the feed connect itself fires
    // and audits its own outcome (decision: ltp_feed_connected / ltp_feed_failed).
    connectLtpFeed,
    enabledSubscriptions: () => enabledSubscriptions(db, cfg.resolver),
    // Symmetry with G.1 — start the order-update push client on /api/session success too,
    // so a fresh-day workflow (server up → first login) brings BOTH feeds online without
    // a restart. Only wired when the poller fallback is NOT active.
    ...(pushClientEnabled ? { startOrderUpdates } : {}),
    ...(cfg.inbox ? { inbox: cfg.inbox } : {}),
    ...(cfg.faults ? { faults: cfg.faults } : {}),
    // R2 review L4 — the listen-first boot's resolver is deferred: no login until it is loaded.
    ...(cfg.resolver instanceof DeferredResolver ? { bootReady: () => (cfg.resolver as DeferredResolver).isReady() } : {}),
    // R3b — no entries on a non-trading IST day (the NSE calendar).
    isTradingDay: cfg.isTradingDay ?? ((d: string) => calendar.isTradingDay(d)),
  });
  const app = rawRecorder ? wrapWithWebhookRecorder(coreApp, rawRecorder) : coreApp;

  // ── Wave 2 R3b — the end-of-day square-off watchdog (both lanes, the app's order manager so
  //    it shares the per-position locks). Live orders need TODAY's Angel session.
  const squareOff = new SquareOffWatchdog({
    db,
    orderManager: coreApp.orderManager,
    now,
    calendar,
    liveReady: () => {
      const session = angelSessionRepo.get(db);
      return !!session && isTodayIst(session.generatedAt, now());
    },
  });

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
      },
    });
    // R2 review F4 — a pass may have settled an entry a 'processing' inbox row is waiting on.
    app.worker.notify();
    return "ok";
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
      try {
        outcome = await reconcileOnce();
      } catch (e) {
        failure = e;
      }
      try {
        await squareOff.tick();
      } catch (e) {
        if (e instanceof Error && e.name === "SimulatedCrash") throw e;
        getLogger().error("squareoff_error", { message: e instanceof Error ? e.message : String(e) });
      }
      if (failure !== null) throw failure;
      return outcome;
    },
    reconcileOnce,
    tracer,
    ensureLiveEntriesReady,
    setReconnectHandler: (fn: () => void) => {
      reconnectHandler = fn;
    },
    squareOff,
    squareOffOnce: () => squareOff.tick(),
    shutdownLtpFeeds: () => {
      for (const f of ltpFeeds) {
        try {
          f.close();
        } catch {
          /* closing is best-effort */
        }
      }
      ltpFeeds.clear();
    },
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
    try {
      const inst = resolver.resolve(cfg.symbol);
      out.push({ symbol: cfg.symbol, token: inst.symboltoken });
    } catch {
      // Symbol not in the scrip master → skip and let the operator fix it via the dashboard.
    }
  }
  return out;
}

export type { AngelSession };
