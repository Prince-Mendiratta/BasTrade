// Thin entrypoint. All wiring lives in src/bootstrap.ts so the e2e test (tests/e2e/fullPipeline)
// stands up the SAME app against in-process mocks.
//
// Wave 2 R2 — LISTEN-FIRST boot (src/server/lifecycle.ts):
//   1. Fail fast if dashboard auth is misconfigured (I1).
//   2. Build the wired app with a DEFERRED instrument resolver and the alert worker NOT started,
//      then start Bun.serve at once: from here POST /webhook durably accepts alerts into the inbox.
//   3. Recover: load the scrip master (fatal if it cannot be loaded → drain, exit 1), run the boot
//      supervisor pass (R1: reconcile, tag-sequence bump, readiness), bring the feeds up.
//   4. Start the alert worker: settle crashed 'processing' rows from their intents, replay the
//      'received' rows (subject to MAX_ALERT_AGE_S).
//   5. SIGTERM / SIGINT → the bounded drain (worker, background, feeds, server, flush, checkpoint).
//
// What does NOT happen at boot: minting an Angel session. It needs the operator's morning
// POST /api/session (TOTP). Without a session the supervisor and the live lane stay idle.

import { config } from "./config.ts";
import { assertAuthConfigured } from "./server/auth.ts";
import { wireApp, enabledSubscriptions } from "./bootstrap.ts";
import { loadInstrumentResolver } from "./broker/instrumentMaster.ts";
import { DeferredResolver } from "./broker/deferredResolver.ts";
import { angelSessionRepo } from "./store/repositories.ts";
import { closeDb } from "./store/db.ts";
import { OrderPoller } from "./broker/orderPoller.ts";
import { ReconcilerLoop, supervisorInterval } from "./execution/reconcilerLoop.ts";
import { redactTokens } from "./util/redact.ts";
import { getLogger } from "./observability/logger.ts";
import { startObservabilityMaintenance } from "./observability/maintenance.ts";
import { extractFuturesRows, type FuturesMasterRow } from "./broker/futuresContracts.ts";
import { createRawRecorder, startRecorders } from "./observability/recorders.ts";
import { FatalBootError, listenFirstBoot, makeShutdown } from "./server/lifecycle.ts";

// Fail closed (I1): refuse to start if DASHBOARD_PASSWORD / SESSION_SECRET are unset.
assertAuthConfigured({ password: config.dashboardPassword, sessionSecret: config.sessionSecret });

const log = getLogger();
const resolver = new DeferredResolver();
// T0b — keep the (few) index-futures rows for the tick recorder; the full 38 MB array is
// dropped as soon as the resolver is built.
let futuresRows: FuturesMasterRow[] = [];

// T0b — opt-in recorders (RECORDER_ENABLED=1). Raw recorder first: wireApp wraps /webhook with it.
const rawRecorder = createRawRecorder(
  config.recorder,
  () => [config.webhookSecret],
  () => config.webhookSecret,
);

const wired = wireApp({
  dbPath: config.dbPath,
  auth: { password: config.dashboardPassword, sessionSecret: config.sessionSecret },
  angel: {
    apiKey: config.angel.apiKey,
    clientCode: config.angel.clientCode,
    mpin: config.angel.mpin,
    totpSecret: config.angel.totpSecret,
    restBaseUrl: config.angel.restBaseUrl,
    wsUrl: config.angel.wsUrl,
  },
  resolver,
  orderUpdates: {
    url: config.angel.orderUpdateUrl,
    useOrderPoller: config.useOrderPoller,
  },
  trace: {
    flushIntervalMs: config.traceFlushIntervalMs,
    maxBuffer: config.traceBufferMax,
    feedTickSampleEvery: config.feedTickSampleEvery,
  },
  ...(rawRecorder ? { rawRecorder } : {}),
  // R2 — the worker starts after recovery (listen-first); cold-LTP alerts wait for the feed.
  inbox: { autoStart: false, ltpWarmupMs: config.ltpWarmupMs },
});

/** Strip any current jwt/feedToken from a log string before printing (defence in depth). */
function safeMsg(e: unknown): string {
  const raw = e instanceof Error ? e.message : String(e);
  return redactTokens(raw, angelSessionRepo.get(wired.db));
}

let server: ReturnType<typeof Bun.serve> | null = null;
let recorders: ReturnType<typeof startRecorders> = null;
let obsMaintenance: ReturnType<typeof startObservabilityMaintenance> | null = null;
let poller: OrderPoller | null = null;
// Periodic supervisor — long-tail safety net for silent drifts (broker-side cancels, RMS
// square-off, missed push messages); each tick also drives PaperBroker.runEodSquareOff.
const reconcilerLoop = new ReconcilerLoop({
  reconcileOnce: async () => {
    // v2 Batch A: a no-session pass RETURNS "skipped_no_session" instead of throwing, so the
    // paper EOD square-off below (which needs no Angel session) still runs pre-login.
    const outcome = await wired.reconcileOnce();
    await wired.paper.runEodSquareOff(new Date());
    return outcome;
  },
  // R1b — 15 s in market hours (IST), 5 min otherwise; RECONCILE_INTERVAL_MS forces a fixed interval.
  ...(process.env.RECONCILE_INTERVAL_MS ? { intervalMs: config.reconcileIntervalMs } : { intervalFor: supervisorInterval }),
});

const shutdown = makeShutdown({
  worker: wired.app.worker,
  stopBackground: () => {
    reconcilerLoop.stop();
    poller?.stop();
    obsMaintenance?.stop();
  },
  backgroundIdle: async () => {
    await reconcilerLoop.idle();
    await wired.app.orderManager.idle();
  },
  stopFeeds: () => {
    wired.shutdownOrderUpdates();
    wired.shutdownLtpFeeds();
  },
  stopServer: async () => {
    if (server) await server.stop(false);
  },
  flush: async () => {
    // T0b — best-effort final flush of the recorders; never more than ~1 s.
    if (recorders) await Promise.race([recorders.stop(), new Promise((r) => setTimeout(r, 1000))]);
    // v2 Batch A — final synchronous flush of buffered trace events.
    wired.tracer.stop();
  },
  // R1b — fold the WAL back into bastrade.db (TRUNCATE checkpoint) so the file alone is complete.
  closeDb: () => closeDb(wired.db),
  exit: (code) => process.exit(code),
  timeoutMs: config.shutdownDrainMs,
});
process.on("SIGINT", () => void shutdown("SIGINT"));
process.on("SIGTERM", () => void shutdown("SIGTERM"));

await listenFirstBoot({
  listen: () => {
    server = Bun.serve({ port: config.port, hostname: config.host, fetch: wired.app.fetch });
    log.info("boot_listening", { host: config.host, port: server.port });
  },
  recover: async () => {
    // 1. The scrip master (cached daily on disk). Without it nothing can be traded: fatal.
    try {
      resolver.set(
        await loadInstrumentResolver({
          url: config.angel.instrumentMasterUrl,
          cachePath: config.angel.instrumentMasterCachePath,
          ...(config.recorder.enabled
            ? {
                onRows: (rows) => {
                  futuresRows = extractFuturesRows(rows, config.recorder.futUnderlyings);
                },
              }
            : {}),
        }),
      );
    } catch (e) {
      throw new FatalBootError(`instrument master: ${safeMsg(e)}`);
    }

    // T0b — the tick recorder opens its OWN market-data socket (never the trading feed's), only
    // on weekdays inside RECORDER_WINDOW_IST and only once today's session exists.
    recorders = startRecorders({
      cfg: config.recorder,
      db: wired.db,
      apiKey: config.angel.apiKey,
      clientCode: config.angel.clientCode,
      wsUrl: config.angel.wsUrl,
      resolver,
      futuresRows: () => futuresRows,
      raw: rawRecorder,
    });
    // v2 Batch A — clock health (boot + hourly) and trace retention (boot + daily).
    obsMaintenance = startObservabilityMaintenance({
      tracer: wired.tracer,
      retentionDays: config.traceRetentionDays,
      clockIntervalMs: config.clockCheckIntervalMs,
    });

    // 2. The boot supervisor pass (R1): reconcile against the broker, bump the tag sequence,
    // re-arm protection. No session yet is a normal pre-login state (one info note).
    try {
      const outcome = await wired.reconcileOnce();
      if (outcome !== "ok") {
        log.info("boot_reconciler_skipped", {
          reason: outcome === "skipped_no_session" ? "no_session" : "stale_session",
        });
      }
    } catch (e) {
      log.error("boot_reconciler_error", { message: safeMsg(e) });
    }

    // 3. Feeds. A session minted on a previous run → bring the LTP feed up now (until the morning
    // login no session exists → LTP stays cold → the engine skips outside_price_band, never naked).
    if (angelSessionRepo.get(wired.db)) {
      const subs = enabledSubscriptions(wired.db, resolver);
      if (subs.length > 0) {
        wired.connectLtpFeed(subs).catch((e) => log.warn("boot_ltp_feed_failed", { message: safeMsg(e) }));
      }
    }
    // Order updates: the push client (default; needs a session — the fresh-day path is started by
    // the session route after login) or the REST poller fallback (ANGEL_USE_ORDER_POLLER=1).
    poller = config.useOrderPoller ? new OrderPoller({ broker: wired.live }) : null;
    if (poller) {
      poller.start();
    } else if (angelSessionRepo.get(wired.db)) {
      wired.startOrderUpdates().catch((e) => log.warn("boot_order_updates_failed", { message: safeMsg(e) }));
    }

    reconcilerLoop.start();
    // A feed reconnect may have hidden fills or exits: converge now instead of at the next tick.
    wired.setReconnectHandler(() => reconcilerLoop.kick());
  },
  startWorker: () => wired.app.worker.start(),
  onFatal: async () => {
    await shutdown("boot_fatal", { failed: true });
  },
});
