// Thin entrypoint. All wiring lives in src/bootstrap.ts so the e2e test (tests/e2e/fullPipeline)
// stands up the SAME app against in-process mocks.
//
// Wave 2 R2 — LISTEN-FIRST boot (src/server/lifecycle.ts):
//   1. Fail fast if dashboard auth is misconfigured (I1).
//   2. Build the wired app with a DEFERRED instrument resolver and the alert worker NOT started,
//      then start Bun.serve at once: from here POST /webhook durably accepts alerts into the inbox.
//   3. Recover (runRecovery): the scrip master (bounded download, stale-cache fallback + P1; fatal
//      only with no usable copy), optional steps guarded one by one, the boot supervisor pass (R1)
//      through the supervisor loop, the feeds, then the safety steps (poller / supervisor loop),
//      which are fatal if they throw. A drain that begins meanwhile aborts it. P1 boot_not_ready
//      if the worker has not started BOOT_NOT_READY_MS after the listener.
//   4. Start the alert worker: settle crashed 'processing' rows from their intents, replay the
//      'received' rows (subject to MAX_ALERT_AGE_S).
//   5. SIGTERM / SIGINT → the bounded drain (worker, background, feeds, server, flush, checkpoint).
//
// Wave 2 R3a — the SessionManager owns the Angel session: a row from an earlier IST day is not a
// session (no dead token is sent, no socket is dialed with it). With AUTO_MINT_SESSION=1 (Prince's
// decision, default OFF) it logs in at AUTO_MINT_AT (08:45 IST) on trading days and catches up after a
// late boot; otherwise the operator's morning POST /api/session does it. A session error mid-day
// re-mints once (single-flight, cooldown, daily cap, P1s) and the FeedManager hot-swaps both sockets.
// Capital is NEVER confirmed automatically. The scrip master refreshes daily at SCRIP_REFRESH_AT.

import { config } from "./config.ts";
import { assertAuthConfigured } from "./server/auth.ts";
import { wireApp, feedSubscriptions } from "./bootstrap.ts";
import { loadInstrumentResolver } from "./broker/instrumentMaster.ts";
import { DeferredResolver } from "./broker/deferredResolver.ts";
import { angelSessionRepo, auditRepo, symbolsRepo } from "./store/repositories.ts";
import { closeDb } from "./store/db.ts";
import { OrderPoller } from "./broker/orderPoller.ts";
import { ReconcilerLoop } from "./execution/reconcilerLoop.ts";
import { redactTokens } from "./util/redact.ts";
import { getLogger } from "./observability/logger.ts";
import { startObservabilityMaintenance } from "./observability/maintenance.ts";
import { extractFuturesRows, type FuturesMasterRow } from "./broker/futuresContracts.ts";
import { createRawRecorder, startRecorders } from "./observability/recorders.ts";
import { coreServeOptions, listenFirstBoot, makeShutdown, runRecovery } from "./server/lifecycle.ts";
import { ScripMasterRefresher, countEquity, countFutIdx } from "./broker/scripMasterRefresh.ts";
import { enabledMcxFutures, mcxMasterIssue, refreshMcxDevolvement, scanMcxBootRows } from "./broker/mcxInstruments.ts";
import { tradedExchanges } from "./market/segment.ts";
import { mcxEnabledIn, mcxSessionWhenSupervised } from "./execution/mcxLive.ts";
import { statSync } from "node:fs";
import { startAlerting } from "./notify/wiring.ts";
import { failurePager } from "./notify/failureStreak.ts";
import { sdNotify } from "./notify/sdNotify.ts";
import { istDate, nseCalendar } from "./util/calendar.ts";

// Fail closed (I1): refuse to start if DASHBOARD_PASSWORD / SESSION_SECRET are unset.
assertAuthConfigured({ password: config.dashboardPassword, sessionSecret: config.sessionSecret });

const log = getLogger();
const bootT0 = performance.now();
const resolver = new DeferredResolver();
// Wave 2 F4 — the exchanges the resolver holds: NSE equity + the NFO index futures (FUTIDX).
// MCX M1 — GATE 1: defined in src/market/segment.ts (tested there). MCX M7 — opened by the trader's stored
// switch (tradedExchanges(mcxEnabled)); off by default, which is exactly NSE + NFO.
// T0b — keep the (few) index-futures rows for the tick recorder; the full 38 MB array is
// dropped as soon as the resolver is built.
let futuresRows: FuturesMasterRow[] = [];
/** R3a — the boot master's row count (the refresh's plausibility baseline). */
let bootScripRows = 0;
let bootEquityRows = 0;
let bootFutRows = 0;
/** MCX M3b — the boot master's MCX FUTCOM rows (the refresh's MCX baseline once MCX is enabled). */
let bootMcxRows = 0;
/** MCX M3b review (a) — the IST day the boot paged mcx_master_invalid (the refresher's page is spent). */
let bootMcxAlertDay: string | null = null;
let scripRefresher: ScripMasterRefresher | null = null;

// T0b — opt-in recorders (RECORDER_ENABLED=1). Raw recorder first: wireApp wraps /webhook with it.
const rawRecorder = createRawRecorder(
  config.recorder,
  () => [config.webhookSecret],
  () => config.webhookSecret,
);

const wired = wireApp({
  dbPath: config.dbPath,
  // Simple-UX — a new database boots with futures configured and the kill switch armed (paper by default).
  firstRunDefaults: true,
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
  // R3a — a LIVE alert with no fresh LTP (a feed reconnecting / a re-mint) is held, not skipped.
  inbox: {
    autoStart: false,
    ltpWarmupMs: config.ltpWarmupMs,
    holdLiveOnMissingLtp: config.r3a.holdLiveOnMissingLtp,
    // R3a review — an entry rejected at the gateway for its token is re-decided once after the re-mint.
    authRequeueEntry: config.r3a.authRequeueEntry,
  },
  // ── R3a — session + feeds (the trading-day predicate is bootstrap's: wired.isTradingDay) ──
  session: {
    autoMint: { enabled: config.r3a.autoMintSession, atIst: config.r3a.autoMintAt },
    remint: { enabled: config.r3a.autoRemintSession, cooldownMs: config.r3a.remintCooldownMs, maxPerDay: config.r3a.remintMaxPerDay },
    noSessionAlertAt: config.r3a.noSessionAlertAt,
    maxAttemptsPerDay: config.r3a.mintMaxAttemptsPerDay,
  },
  feeds: {
    liveReadiness: config.r3a.liveRequiresFeeds,
    liveFreshTickMs: config.r3a.liveFreshTickMs,
    noTickReconnectMs: config.r3a.feedNoTickReconnectMs,
    staleAlertMs: config.r3a.feedStaleAlertMs,
    orderDownAlertMs: config.r3a.orderUpdatesDownAlertMs,
  },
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
// square-off, missed push messages); each tick also drives the R3b end-of-day square-off watchdog
// (live + paper; its first run at boot is the catch-up).
// R4 review HIGH-1 — a failing supervisor pass PAGES (audit R10: it failed every 5 min for 14 days,
// log-only): 3 failures in a row or > 60 s without a good pass, in market hours → P1 supervisor_failing.
// (A HUNG pass never fails: the health monitor's supervisor_stale catches that.)
const supervisorPager = failurePager({
  kind: "supervisor_failing",
  alert: (kind, payload) => p1(kind, payload),
  active: () => wired.health.marketHoursNow(),
});
/** R4 review round 2 — when the in-flight supervisor pass started (a slow pass is not a hung one). */
let supervisorPassSince: number | null = null;
const reconcilerLoop = new ReconcilerLoop({
  reconcileOnce: async () => {
    supervisorPassSince = Date.now();
    // v2 Batch A: a no-session pass RETURNS "skipped_no_session" instead of throwing, so the
    // square-off below still runs pre-login (the paper lane needs no Angel session; the live lane
    // pages P1 squareoff_no_session instead of placing orders).
    // R3b review H2 — supervisorTick runs the square-off even when the supervisor pass throws.
    try {
      const outcome = await wired.supervisorTick();
      supervisorPager.onSuccess();
      return outcome;
    } finally {
      supervisorPassSince = null;
    }
  },
  // R1b — 15 s in market hours (IST), 5 min otherwise; RECONCILE_INTERVAL_MS forces a fixed interval.
  // MCX M7 — the union cadence (also the MCX session while MCX is supervised): wired.supervisorInterval.
  ...(process.env.RECONCILE_INTERVAL_MS ? { intervalMs: config.reconcileIntervalMs } : { intervalFor: wired.supervisorInterval }),
  onError: (e) => {
    log.error("reconciler_error", { message: safeMsg(e) });
    supervisorPager.onError(new Error(safeMsg(e)));
  },
});

/** A P1 alert row (R4's audit tail pages it), written off any request path; never throws. True when written. */
function p1(kind: string, payload: Record<string, unknown>): boolean {
  log.error(kind, payload);
  try {
    auditRepo.append(wired.db, "error", JSON.stringify(payload), "P1", `alert:P1:${kind}`);
    return true;
  } catch {
    return false; /* the log line stands */
  }
}

/** R2 review L2 — set the moment a drain begins; recovery checks it before starting anything new. */
let shuttingDown = false;

// ── Wave 2 R4 — tell Prince: Telegram + Healthchecks.io, the health monitor, the 15:45 digest ──
// Started BEFORE the listener so boot_not_ready / scrip_master_stale page too. With no TELEGRAM_* /
// HEALTHCHECKS_* configured nothing is sent (the monitor still writes its P1 rows for the dashboard).
let scripStale = false;
wired.health.setDraining(() => shuttingDown);
wired.health.setSupervisorRunningSince(() => supervisorPassSince);
// R4 review MED-1 — the webhook's intake failure goes DIRECT to the notifier (bound below).
wired.setDirectAlert((kind, payload) => alerting.notifyDirect({ level: "P1", kind, payload }));
wired.health.setScripMaster(() => {
  try {
    const mtime = statSync(config.angel.instrumentMasterCachePath).mtime;
    return { asOf: mtime.toISOString(), ageH: Math.round((Date.now() - mtime.getTime()) / 360_000) / 10, stale: scripStale };
  } catch {
    return { asOf: null, ageH: null, stale: scripStale };
  }
});
const alerting = startAlerting({
  cfg: config.alerting,
  instance: config.instance,
  db: wired.db,
  health: wired.health,
  now: () => new Date(),
  isTradingDay: wired.isTradingDay,
  calendar: nseCalendar(),
  autoMint: config.r3a.autoMintSession,
  autoMintAt: config.r3a.autoMintAt,
  loginBy: config.r3a.noSessionAlertAt,
  // MCX M7 — the capital page covers the MCX day too while MCX is supervised (an evening-only day).
  extraSession: mcxSessionWhenSupervised(wired.db),
  p1,
});
const systemd = sdNotify();
// R26 — a crash is logged and paged before the process exits (through the bounded drain). The hooks
// are registered next to SIGTERM/SIGINT, once the drain exists.
function onCrash(kind: "uncaught_exception" | "unhandled_rejection", e: unknown): void {
  const payload = { cause: kind, message: safeMsg(e).slice(0, 300) };
  log.error("process_crash", { ...payload, stack: e instanceof Error ? (e.stack ?? "").slice(0, 2_000) : undefined });
  if (!p1("process_crash", payload)) alerting.notifyDirect({ level: "P1", kind: "process_crash", payload });
  void shutdown(kind, { failed: true });
}
// ── end R4 ──
const drain = makeShutdown({
  worker: wired.app.worker,
  stopBackground: () => {
    alerting.stopBackground(); // R4 — monitor, digest, Healthchecks pings (a drain is not an outage)
    systemd.stop();
    reconcilerLoop.stop();
    wired.exitWatchdog.stopFastStops(); // equity order-type swap — the 2 s stop gap-through timer
    poller?.stop();
    obsMaintenance?.stop();
    wired.sessionManager.stop();
    scripRefresher?.stop();
  },
  backgroundIdle: async () => {
    await reconcilerLoop.idle();
    await wired.exitWatchdog.idleFastStops(); // equity order-type swap
    await wired.app.orderManager.idle();
  },
  stopFeeds: () => {
    wired.shutdownOrderUpdates();
    wired.shutdownLtpFeeds();
    wired.feedManager.stop();
    wired.margins.stop();
  },
  stopServer: async () => {
    if (server) await server.stop(false);
  },
  flush: async () => {
    // R4 — the last alerts out (a final audit-tail poll + a bounded Telegram flush, ≤ 3 s).
    await alerting.flush(3_000).catch(() => false);
    // T0b — best-effort final flush of the recorders; never more than ~1 s.
    if (recorders) await Promise.race([recorders.stop(), new Promise((r) => setTimeout(r, 1000))]);
    // R2 review M1 — the coalesced reject-audit rows still pending.
    wired.app.rejects.stop();
    // v2 Batch A — final synchronous flush of buffered trace events.
    wired.tracer.stop();
  },
  // R1b — fold the WAL back into bastrade.db (TRUNCATE checkpoint) so the file alone is complete.
  closeDb: () => closeDb(wired.db),
  exit: (code) => process.exit(code),
  timeoutMs: config.shutdownDrainMs,
  alert: (kind, payload) => p1(kind, payload), // R4 review HIGH-1 — drain_timeout
});
function shutdown(signal: string, opts?: { failed?: boolean }): Promise<void> {
  shuttingDown = true;
  return drain(signal, opts);
}
process.on("SIGINT", () => void shutdown("SIGINT"));
process.on("SIGTERM", () => void shutdown("SIGTERM"));
process.on("uncaughtException", (e) => onCrash("uncaught_exception", e)); // R4 (R26)
process.on("unhandledRejection", (e) => onCrash("unhandled_rejection", e));

await listenFirstBoot({
  listen: () => {
    // R2 review L3 — the socket refuses huge bodies (413) before buffering them.
    server = Bun.serve({ port: config.port, hostname: config.host, fetch: wired.app.fetch, ...coreServeOptions(config.webhookMaxBodyBytes) });
    log.info("boot_listening", { host: config.host, port: server.port });
    systemd.ready(); // R4 — optional sd_notify (only under systemd with NOTIFY_SOCKET)
    systemd.startWatchdog();
  },
  // R2 review M2 — alerts are being accepted but nothing decides them: page once.
  notReadyAfterMs: config.bootNotReadyMs,
  onNotReady: (ms) => p1("boot_not_ready", { ms }),
  shuttingDown: () => shuttingDown,
  recover: async () => {
    await runRecovery({
      // 1. The scrip master (cached daily on disk; a failed / hung download falls back to the stale
      //    cache with a P1). With no usable copy at all nothing can be traded: fatal.
      loadInstruments: async () => {
        resolver.set(
          await loadInstrumentResolver({
            url: config.angel.instrumentMasterUrl,
            cachePath: config.angel.instrumentMasterCachePath,
            // Wave 2 F4 — the NFO index futures too (FUTIDX rows only; equity resolution is unchanged).
            // MCX M7 — GATE 1: + MCX FUTCOM when the trader's stored switch (mcxEnabled) is on at boot.
            exchanges: tradedExchanges(mcxEnabledIn(wired.db)),
            onStale: (why) => {
              scripStale = true;
              p1("scrip_master_stale", { why: safeMsg(why) });
            },
            onRows: (rows) => {
              bootScripRows = rows.length;
              bootEquityRows = countEquity(rows, ["NSE"]);
              bootFutRows = countFutIdx(rows);
              if (config.recorder.enabled) futuresRows = extractFuturesRows(rows, config.recorder.futUnderlyings);
              // MCX M3b — the MCX baseline count and the M2 carry-over (the boot master's devolvement
              // days feed the MCX calendar), in one call that never throws: a corrupt MCX row must not
              // fail the boot (review MED). On failure the static devolvement list stays.
              const mcxScan = scanMcxBootRows(rows, istDate(new Date()));
              bootMcxRows = mcxScan.futcomRows;
              if (mcxScan.error) log.error("mcx_devolvement_refresh_failed", { message: safeMsg(mcxScan.error) });
            },
          }),
        );
        // MCX M3b — a commodity whose rows fail the spec cross-check is not tradable: page (never a
        // throw that stops the boot). Nothing to report while MCX is not a traded exchange.
        const mcxIssue = mcxMasterIssue(resolver.mcxMaster());
        if (mcxIssue) {
          p1("mcx_master_invalid", { underlyings: mcxIssue.underlyings, problems: mcxIssue.problems });
          bootMcxAlertDay = istDate(new Date());
        }
      },
      optional: [
        {
          // R3a — the daily scrip-master refresh (SCRIP_REFRESH_AT, default 08:30 IST) + a boot catch-up
          // when the cache is from an earlier day. Validated download, atomic write, one-reference swap;
          // a failure keeps the master in use (P1 scrip_master_refresh_failed). Never empties it.
          name: "scripRefresh",
          run: () => {
            if (!config.r3a.scripRefreshEnabled) return;
            scripRefresher = new ScripMasterRefresher({
              url: config.angel.instrumentMasterUrl,
              cachePath: config.angel.instrumentMasterCachePath,
              // MCX M7 — re-read at every refresh: switching MCX on loads it at the next refresh (or a restart).
              exchanges: () => tradedExchanges(mcxEnabledIn(wired.db)),
              refreshAt: config.r3a.scripRefreshAt,
              isTradingDay: wired.isTradingDay,
              // R3a review — a refresh that loses a symbol we trade (enabled, or held) is refused.
              current: resolver,
              requiredSymbols: () => [
                ...symbolsRepo.listEnabled(wired.db).map((s) => s.symbol),
                ...wired.db
                  .query<{ symbol: string }, []>("SELECT DISTINCT symbol FROM positions WHERE status IN ('open', 'pending') AND COALESCE(inst_kind, 'EQ') = 'EQ'")
                  .all()
                  .map((r) => r.symbol),
              ],
              // F4 review low 1 — every enabled FUT underlying must still resolve in a new master.
              requiredFutures: () =>
                symbolsRepo
                  .listEnabled(wired.db)
                  .filter((s) => s.kind === "FUT")
                  .map((s) => ({ symbol: s.symbol, underlying: s.underlying ?? s.symbol, rollDays: s.rollDaysBeforeExpiry ?? 0 })),
              // MCX M3b — read only once MCX is a traded exchange (M7): every enabled MCX symbol must
              // still resolve; and every refresh feeds the MCX calendar its devolvement days.
              requiredMcxFutures: () => enabledMcxFutures(symbolsRepo.listEnabled(wired.db)),
              mcxDevolvement: refreshMcxDevolvement,
              alert: (kind, payload) => p1(kind, payload),
              apply: (r, rows) => {
                scripStale = false;
                resolver.set(r);
                if (config.recorder.enabled) futuresRows = extractFuturesRows(rows, config.recorder.futUnderlyings);
              },
            });
            scripRefresher.noteCounts(bootScripRows, bootEquityRows);
            scripRefresher.noteFutures(bootFutRows);
            scripRefresher.noteMcxFutures(bootMcxRows);
            scripRefresher.noteMcxMasterAlerted(bootMcxAlertDay); // review (a): one page a day, boot included
            scripRefresher.start(60_000);
          },
        },
        {
          // T0b — the tick recorder opens its OWN market-data socket (never the trading feed's), only
          // on weekdays inside RECORDER_WINDOW_IST and only once today's session exists.
          name: "recorders",
          run: () => {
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
          },
        },
        {
          // v2 Batch A — clock health (boot + hourly) and trace retention (boot + daily).
          name: "maintenance",
          run: () => {
            obsMaintenance = startObservabilityMaintenance({
              tracer: wired.tracer,
              // R4 — the prune time / window are configurable (NSE defaults; bad values are reported).
              pruneAtIst: config.maintenance.pruneAtIst,
              marketWindowIst: config.maintenance.marketWindowIst,
              retentionDays: config.traceRetentionDays,
              clockIntervalMs: config.clockCheckIntervalMs,
            });
          },
        },
      ],
      // 2. The boot supervisor pass (R1: reconcile, tag-sequence bump, re-arm), through the loop's
      //    runOnce so the drain waits for it (review L2). A broker failure is logged by the loop.
      bootPass: () => reconcilerLoop.runOnce(),
      // 3. Feeds (optional). A session minted on a previous run → bring the LTP feed + the push client
      //    up now (until the morning login no session exists → LTP stays cold → never naked).
      feeds: [
        {
          // R3a — the session scheduler (auto-mint when enabled, owed re-mints, the 09:10 P1) and the
          // feed watchdog / live re-subscribe. A mint brings both sockets up through the FeedManager.
          name: "sessionManager",
          run: () => {
            wired.sessionManager.start(15_000);
            wired.feedManager.start();
            wired.margins.start(); // F4 — the futures margin refresh (off the hot path; needs a session)
          },
        },
        {
          name: "ltpFeed",
          run: () => {
            // R3a — only TODAY's session: an earlier day's row carries dead tokens (audit R09-B).
            if (!wired.sessionManager.isValidToday()) return;
            const subs = feedSubscriptions(wired.db, resolver, new Date(), { isTradingDay: wired.isTradingDay });
            if (subs.length > 0) {
              wired.connectLtpFeed(subs).catch((e) => log.warn("boot_ltp_feed_failed", { message: safeMsg(e) }));
            }
          },
        },
        {
          name: "orderUpdates",
          run: () => {
            if (config.useOrderPoller || !wired.sessionManager.isValidToday()) return;
            wired.startOrderUpdates().catch((e) => log.warn("boot_order_updates_failed", { message: safeMsg(e) }));
          },
        },
      ],
      // 4. Safety steps: a throw here is fatal (the worker must not trade unsupervised).
      mandatory: [
        {
          // The REST poller fallback (ANGEL_USE_ORDER_POLLER=1) IS the order-update path then.
          name: "orderPoller",
          run: () => {
            if (!config.useOrderPoller) return;
            // R4 review HIGH-1 — the poller IS the fill path in this mode: its failures page too.
            const pollerPager = failurePager({ kind: "order_poller_failing", alert: (kind, payload) => p1(kind, payload), active: () => wired.health.marketHoursNow() });
            poller = new OrderPoller({
              broker: wired.live,
              onError: (e) => {
                log.error("order_poller_error", { message: safeMsg(e) });
                pollerPager.onError(new Error(safeMsg(e)));
              },
              onSuccess: () => pollerPager.onSuccess(),
            });
            poller.start();
          },
        },
        {
          name: "reconcilerLoop",
          run: () => {
            reconcilerLoop.start();
            // Equity order-type swap (review) — the stop gap-through check on its own 2 s timer: under
            // SL-L the watchdog is the exit of a gapped stop, so it must not wait for the 15 s pass.
            // MCX M7 — on the union cadence (the MCX session too while MCX is supervised).
            wired.exitWatchdog.startFastStops((now) => wired.fastStopsInterval(now));
            // A feed reconnect may have hidden fills or exits: converge now, not at the next tick.
            wired.setReconnectHandler(() => reconcilerLoop.kick());
          },
        },
      ],
      shuttingDown: () => shuttingDown,
      alert: (kind, payload) => p1(kind, payload), // R4 review HIGH-1 — boot_optional_step_failed
    });
  },
  startWorker: () => {
    wired.app.worker.start();
    alerting.coreStarted(performance.now() - bootT0); // R4 — a silent "core started"
  },
  onFatal: async (e) => {
    p1("boot_fatal", { message: safeMsg(e).slice(0, 300) }); // R4 — paged before the exit (the drain flushes it)
    await shutdown("boot_fatal", { failed: true });
  },
});
