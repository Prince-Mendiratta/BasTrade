// Thin entrypoint. All wiring lives in src/bootstrap.ts so the e2e test (tests/e2e/fullPipeline)
// stands up the SAME app against in-process mocks. This file just:
//   1. Fails fast if dashboard auth is misconfigured (I1).
//   2. Loads the scrip master (cached daily on disk).
//   3. Builds the wired app via wireApp(...).
//   4. Runs the startup reconciler (Task 1.11) so the DB is in sync with the broker.
//   5. Starts Bun.serve.
//
// What does NOT happen at boot: minting an Angel session and connecting the LTP feed. Both
// require interactive TOTP input — the operator hits POST /api/session each morning. Once a
// session row exists, a subsequent call to wired.connectLtpFeed(subs) brings the LTP feed up;
// here we wire that to fire automatically the first time the session route succeeds, by
// polling the angel_session table after boot. For v1 simplicity we leave LTP connection to a
// follow-up (the engine fails safe to outside_price_band without LTP — no naked trades).

import { config } from "./config.ts";
import { assertAuthConfigured } from "./server/auth.ts";
import { wireApp, enabledSubscriptions } from "./bootstrap.ts";
import { loadInstrumentResolver } from "./broker/instrumentMaster.ts";
import { angelSessionRepo } from "./store/repositories.ts";
import { closeDb } from "./store/db.ts";
import { OrderPoller } from "./broker/orderPoller.ts";
import { ReconcilerLoop, supervisorInterval } from "./execution/reconcilerLoop.ts";
import { redactTokens } from "./util/redact.ts";
import { getLogger } from "./observability/logger.ts";
import { startObservabilityMaintenance } from "./observability/maintenance.ts";
import { extractFuturesRows, type FuturesMasterRow } from "./broker/futuresContracts.ts";
import { createRawRecorder, startRecorders } from "./observability/recorders.ts";

// Fail closed (I1): refuse to start if DASHBOARD_PASSWORD / SESSION_SECRET are unset.
assertAuthConfigured({ password: config.dashboardPassword, sessionSecret: config.sessionSecret });

// T0b — keep the (few) index-futures rows for the tick recorder; the full 38 MB array is
// dropped as soon as the resolver is built.
let futuresRows: FuturesMasterRow[] = [];
const resolver = await loadInstrumentResolver({
  url: config.angel.instrumentMasterUrl,
  cachePath: config.angel.instrumentMasterCachePath,
  ...(config.recorder.enabled
    ? {
        onRows: (rows) => {
          futuresRows = extractFuturesRows(rows, config.recorder.futUnderlyings);
        },
      }
    : {}),
});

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
});

// T0b — the tick recorder opens its OWN market-data socket (never the trading feed's), only on
// weekdays inside RECORDER_WINDOW_IST and only once today's session exists.
const recorders = startRecorders({
  cfg: config.recorder,
  db: wired.db,
  apiKey: config.angel.apiKey,
  clientCode: config.angel.clientCode,
  wsUrl: config.angel.wsUrl,
  resolver,
  futuresRows: () => futuresRows,
  raw: rawRecorder,
});

// v2 Batch A — clock health (boot + hourly) and trace retention (boot + daily). Fire-and-
// forget: fails soft and never delays boot.
const obsMaintenance = startObservabilityMaintenance({
  tracer: wired.tracer,
  retentionDays: config.traceRetentionDays,
  clockIntervalMs: config.clockCheckIntervalMs,
});

/** Strip any current jwt/feedToken from a log string before printing (defence in depth). */
function safeMsg(e: unknown): string {
  const raw = e instanceof Error ? e.message : String(e);
  return redactTokens(raw, angelSessionRepo.get(wired.db));
}

const log = getLogger();

// Bring the DB view in line with the broker before serving traffic. Best-effort: if the broker
// isn't reachable yet (no session), this throws and we log; the operator then logs in and the
// next periodic reconciler run (future) or restart will catch up.
// v2 Batch A — no session yet is a normal pre-login state (one info note); a real failure
// (session present but the broker call failed) is logged as an error.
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

// If a session was minted on a previous run (persisted in DB), bring the LTP feed up now using
// the configured/enabled symbols. (Until the operator first logs in for the day, no session
// exists → LTP stays cold → the engine skips with outside_price_band, never trades naked.)
if (angelSessionRepo.get(wired.db)) {
  const subs = enabledSubscriptions(wired.db, resolver);
  if (subs.length > 0) {
    wired.connectLtpFeed(subs).catch((e) =>
      log.warn("boot_ltp_feed_failed", { message: safeMsg(e) }),
    );
  }
}

// Order-update plumbing. Two paths feed broker.emitOrderUpdate; createApp already wired
// broker.onOrderUpdate → OrderManager.handleOrderUpdate. We start ONE of them:
//
//   • Default (preferred): WSOrderUpdates — SmartAPI's push feed. Lower latency, no
//     1-req/s rate limit. Requires a live session (jwt+feedToken) so we only start it
//     once a session exists in the DB. On a fresh-day workflow (no session at boot)
//     the session route auto-starts it post-login (symmetry with the LTP feed).
//   • Fallback (ANGEL_USE_ORDER_POLLER=1): OrderPoller — REST poll of getOrderBook.
//     Day-one rollback hatch if the push feed misbehaves.
//
// Both have a one-way state guard, so they are interchangeable from the OrderManager's
// point of view.
// The order poller polls LIVE order-book updates (Angel One). PaperBroker has its own
// in-process fill engine driven by the LTP feed — it never needs a poller.
const poller = config.useOrderPoller ? new OrderPoller({ broker: wired.live }) : null;
if (poller) {
  poller.start();
} else if (angelSessionRepo.get(wired.db)) {
  // Restart path: a session already exists → start the push client now. The fresh-day path
  // (no session at boot) is handled by the session route post-login.
  wired.startOrderUpdates().catch((e) =>
    log.warn("boot_order_updates_failed", { message: safeMsg(e) }),
  );
}

const server = Bun.serve({
  port: config.port,
  hostname: config.host,
  fetch: wired.app.fetch,
});
log.info("boot_listening", { host: config.host, port: server.port });

// Periodic reconciler — long-tail safety net for silent drifts (broker-side cancels,
// RMS auto-square-off, missed push messages). Interval env-overridable via
// RECONCILE_INTERVAL_MS; default 5min. Overlap is coalesced (no stacked ticks).
//
// Phase 4: each reconciler tick also drives PaperBroker.runEodSquareOff so open paper
// MIS positions get force-flattened at trading_end (mirror of Angel's live MIS auto-
// square-off). The PaperBroker no-ops if it's not yet past trading_end.
const reconcilerLoop = new ReconcilerLoop({
  reconcileOnce: async () => {
    // v2 Batch A: a no-session pass now RETURNS "skipped_no_session" instead of throwing, so
    // the paper EOD square-off below (which needs no Angel session) still runs pre-login.
    const outcome = await wired.reconcileOnce();
    await wired.paper.runEodSquareOff(new Date());
    return outcome;
  },
  // R1b — the PositionSupervisor cadence: 15 s in market hours (IST), 5 min otherwise;
  // RECONCILE_INTERVAL_MS still forces a fixed interval when set explicitly.
  ...(process.env.RECONCILE_INTERVAL_MS ? { intervalMs: config.reconcileIntervalMs } : { intervalFor: supervisorInterval }),
});
reconcilerLoop.start();
// A feed reconnect may have hidden fills or exits: converge now instead of at the next tick.
wired.setReconnectHandler(() => reconcilerLoop.kick());

// Graceful-ish shutdown: stop the order-update client + reconciler loop, then exit.
// Bun.serve auto-cleans.
function shutdown(): void {
  // T0b — best-effort final flush of the recorders; never delays exit by more than ~1 s.
  if (recorders) {
    void Promise.race([recorders.stop(), new Promise((r) => setTimeout(r, 1000))]).finally(finishShutdown);
    return;
  }
  finishShutdown();
}
function finishShutdown(): void {
  poller?.stop();
  wired.shutdownOrderUpdates();
  reconcilerLoop.stop();
  obsMaintenance.stop();
  // v2 Batch A — final synchronous flush of buffered trace events before exit.
  wired.tracer.stop();
  // Wave 2 R1b — fold the WAL back into bastrade.db so the file alone is a complete copy.
  closeDb(wired.db);
  process.exit(0);
}
process.on("SIGINT", shutdown);
process.on("SIGTERM", shutdown);
