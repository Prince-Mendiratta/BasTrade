// Loads configuration from the environment. Bun auto-loads `.env`.
// Secrets live here only; never hard-code them elsewhere.

/**
 * Parse a numeric env value; blank / non-numeric / below `min` → `fallback`. Keeps a typo in
 * an observability knob from turning into NaN timers or a zero-day retention.
 */
export function numberFromEnv(raw: string | undefined, fallback: number, min: number): number {
  if (raw === undefined || raw.trim() === "") return fallback;
  const n = Number(raw);
  return Number.isFinite(n) && n >= min ? n : fallback;
}

/**
 * R1 re-verify addendum — NSE_HOLIDAYS: comma-separated ISO dates (IST), e.g.
 * "2026-12-25,2027-01-26". Anything that is not a real YYYY-MM-DD date is ignored.
 */
export function parseHolidays(raw: string | undefined): string[] {
  if (!raw) return [];
  return raw
    .split(",")
    .map((d) => d.trim())
    .filter((d) => {
      if (!/^\d{4}-\d{2}-\d{2}$/.test(d)) return false;
      const t = Date.parse(`${d}T00:00:00.000Z`);
      return Number.isFinite(t) && new Date(t).toISOString().slice(0, 10) === d;
    });
}

/** Which BasTrade deployment this is; reported on /health so tools can refuse production. */
export type Instance = "prod" | "dev" | "test";

/**
 * Parse BASTRADE_INSTANCE. FAIL-SAFE: unset, blank or unknown → "prod", so a deployment that
 * forgot to set it is always treated as production by test tooling (scripts/tv-emulate.ts).
 */
export function instanceFromEnv(raw: string | undefined): Instance {
  const v = (raw ?? "").trim().toLowerCase();
  return v === "dev" || v === "test" ? v : "prod";
}

/** T0b — recorder settings (opt-in). See docs/runbooks/live-canary.md and recorders.ts. */
export interface RecorderConfig {
  /** RECORDER_ENABLED=1 turns on the tick recorder AND the raw webhook/order-update recorder. */
  enabled: boolean;
  /** Recordings root; daily files go in <dir>/<IST YYYY-MM-DD>/. */
  dir: string;
  /** IST weekday window "HH:MM-HH:MM" the tick recorder connects in. */
  window: string;
  /** Tick subscription mode for equity + futures: ltp (1), quote (2, +volume), snap (3, +OI). */
  mode: "ltp" | "quote" | "snap";
  /** Index-futures underlyings to record (near + next contracts each). */
  futUnderlyings: string[];
  /** Contracts per underlying, nearest expiry first. */
  futContracts: number;
  /** Extra "exchangeType:token" pairs, comma separated. */
  extraTokens: string;
  flushIntervalMs: number;
  bufferMax: number;
  /** Raw webhook/order-update files are kept this many days (≥ 1). */
  rawRetentionDays: number;
  /** Tick files are kept this many days (≥ 1; default 180 — the root disk is shared with the DB). */
  tickRetentionDays: number;
  /** Free-disk floor (GB): below it every recorder stops writing (the trading DB shares the disk). */
  minFreeGb: number;
  /** Daily byte cap for webhooks.ndjson. */
  webhookMaxBytesPerDay: number;
}

const RECORDER_MODES = new Set(["ltp", "quote", "snap"]);

/** Parse the recorder settings from an env map (pure; tested). */
export function recorderConfigFromEnv(env: Record<string, string | undefined>): RecorderConfig {
  const mode = (env.RECORDER_MODE ?? "snap").trim().toLowerCase();
  const underlyings = (env.RECORDER_FUT_UNDERLYINGS ?? "NIFTY")
    .split(",")
    .map((s) => s.trim().toUpperCase())
    .filter((s) => s.length > 0);
  return {
    enabled: env.RECORDER_ENABLED === "1" || env.RECORDER_ENABLED?.toLowerCase() === "true",
    dir: env.RECORDER_DIR?.trim() || "./data/recordings",
    window: env.RECORDER_WINDOW_IST?.trim() || "09:00-15:45",
    mode: (RECORDER_MODES.has(mode) ? mode : "snap") as RecorderConfig["mode"],
    futUnderlyings: underlyings,
    futContracts: numberFromEnv(env.RECORDER_FUT_CONTRACTS, 2, 0),
    extraTokens: env.RECORDER_EXTRA_TOKENS?.trim() ?? "",
    flushIntervalMs: numberFromEnv(env.RECORDER_FLUSH_INTERVAL_MS, 1000, 50),
    bufferMax: numberFromEnv(env.RECORDER_BUFFER_MAX, 50_000, 100),
    rawRetentionDays: numberFromEnv(env.RECORDING_RETENTION_DAYS, 30, 1),
    tickRetentionDays: numberFromEnv(env.TICK_RECORDING_RETENTION_DAYS, 180, 1),
    minFreeGb: numberFromEnv(env.RECORDER_MIN_FREE_GB, 10, 1),
    webhookMaxBytesPerDay: Math.round(numberFromEnv(env.RECORDER_WEBHOOK_MAX_MB_PER_DAY, 20, 1) * 1024 * 1024),
  };
}

/** Wave 2 R3a — session, feed and scrip-master settings. */
export interface R3aConfig {
  /** AUTO_MINT_SESSION — PRINCE'S DECISION, default OFF. Mandatory once any symbol carries overnight. */
  autoMintSession: boolean;
  /** AUTO_MINT_AT — IST "HH:MM" of the morning auto-mint (default 08:45). */
  autoMintAt: string;
  /** AUTO_REMINT_SESSION — re-mint once on a session error (needs a session minted today). Default ON. */
  autoRemintSession: boolean;
  remintCooldownMs: number;
  remintMaxPerDay: number;
  /** SESSION_MINT_MAX_ATTEMPTS_PER_DAY — automatic login attempts (auto-mint + re-mint) per IST day. */
  mintMaxAttemptsPerDay: number;
  /** AUTH_REQUEUE_ENTRY — an entry rejected at the gateway for its token is re-queued once. Default ON. */
  authRequeueEntry: boolean;
  /** NO_SESSION_ALERT_AT — P1 no_session at this IST time on a trading day without a session. */
  noSessionAlertAt: string;
  scripRefreshEnabled: boolean;
  /** SCRIP_REFRESH_AT — IST "HH:MM" of the daily scrip-master refresh (default 08:30). */
  scripRefreshAt: string;
  feedNoTickReconnectMs: number;
  feedStaleAlertMs: number;
  orderUpdatesDownAlertMs: number;
  /** LIVE_REQUIRES_FEEDS — a live entry needs a fresh tick + the order-update stream. Default ON. */
  liveRequiresFeeds: boolean;
  liveFreshTickMs: number;
  /** HOLD_LIVE_ON_MISSING_LTP — hold (not skip) a live alert with no fresh LTP. Default ON. */
  holdLiveOnMissingLtp: boolean;
}

function hhmmFromEnv(raw: string | undefined, fallback: string): string {
  const m = /^(\d{1,2}):(\d{2})$/.exec((raw ?? "").trim());
  if (!m || Number(m[1]) > 23 || Number(m[2]) > 59) return fallback;
  return `${m[1]!.padStart(2, "0")}:${m[2]}`;
}
const on = (raw: string | undefined): boolean => raw === "1" || raw?.toLowerCase() === "true";
const notOff = (raw: string | undefined): boolean => !(raw === "0" || raw?.toLowerCase() === "false");

/** Parse the R3a settings from an env map (pure; tested). */
export function r3aConfigFromEnv(env: Record<string, string | undefined>): R3aConfig {
  return {
    autoMintSession: on(env.AUTO_MINT_SESSION),
    autoMintAt: hhmmFromEnv(env.AUTO_MINT_AT, "08:45"),
    autoRemintSession: notOff(env.AUTO_REMINT_SESSION),
    remintCooldownMs: numberFromEnv(env.SESSION_REMINT_COOLDOWN_MS, 60_000, 0),
    remintMaxPerDay: numberFromEnv(env.SESSION_REMINT_MAX_PER_DAY, 3, 0),
    mintMaxAttemptsPerDay: numberFromEnv(env.SESSION_MINT_MAX_ATTEMPTS_PER_DAY, 5, 0),
    authRequeueEntry: notOff(env.AUTH_REQUEUE_ENTRY),
    noSessionAlertAt: hhmmFromEnv(env.NO_SESSION_ALERT_AT, "09:10"),
    scripRefreshEnabled: notOff(env.SCRIP_REFRESH_ENABLED),
    scripRefreshAt: hhmmFromEnv(env.SCRIP_REFRESH_AT, "08:30"),
    feedNoTickReconnectMs: numberFromEnv(env.FEED_NO_TICK_RECONNECT_MS, 15_000, 1_000),
    feedStaleAlertMs: numberFromEnv(env.FEED_STALE_ALERT_MS, 30_000, 1_000),
    orderUpdatesDownAlertMs: numberFromEnv(env.ORDER_UPDATES_DOWN_ALERT_MS, 60_000, 1_000),
    liveRequiresFeeds: notOff(env.LIVE_REQUIRES_FEEDS),
    liveFreshTickMs: numberFromEnv(env.LIVE_FRESH_TICK_MS, 10_000, 1_000),
    holdLiveOnMissingLtp: notOff(env.HOLD_LIVE_ON_MISSING_LTP),
  };
}

export const config = {
  /** v2 Wave 2 T0 — deployment identity on /health (default "prod"; see instanceFromEnv). */
  instance: instanceFromEnv(process.env.BASTRADE_INSTANCE),
  port: Number(process.env.PORT ?? 8080),
  // Bind address. Loopback by default: Caddy is the only public entry point (TLS, routing).
  host: process.env.BIND_HOST ?? "127.0.0.1",
  dbPath: process.env.DB_PATH ?? "./data/bastrade.db",
  webhookSecret: process.env.WEBHOOK_SECRET ?? "",
  dashboardPassword: process.env.DASHBOARD_PASSWORD ?? "",
  sessionSecret: process.env.SESSION_SECRET ?? "",
  angel: {
    apiKey: process.env.ANGEL_API_KEY ?? "",
    clientCode: process.env.ANGEL_CLIENT_CODE ?? "",
    mpin: process.env.ANGEL_MPIN ?? "",
    totpSecret: process.env.ANGEL_TOTP_SECRET ?? "", // used to derive the daily TOTP
    /** REST base. Override (e.g. to a staging endpoint) via env without code changes. */
    restBaseUrl: process.env.ANGEL_REST_BASE_URL ?? "https://apiconnect.angelone.in",
    /** Market-data WebSocket URL. */
    wsUrl: process.env.ANGEL_WS_URL ?? "wss://smartapisocket.angelone.in/smart-stream",
    /** Instrument master JSON URL (research §5; refresh daily). */
    instrumentMasterUrl:
      process.env.ANGEL_INSTRUMENT_MASTER_URL ??
      "https://margincalculator.angelbroking.com/OpenAPI_File/files/OpenAPIScripMaster.json",
    /** On-disk cache for the scrip master so a restart inside the day doesn't re-download. */
    instrumentMasterCachePath:
      process.env.ANGEL_INSTRUMENT_MASTER_CACHE_PATH ?? "./data/scripmaster.json",
    /** WSOrderUpdates push feed URL (research §3); env-overridable for tests/staging. */
    orderUpdateUrl:
      process.env.ANGEL_ORDER_UPDATE_URL ?? "wss://tns.angelone.in/smart-order-update",
  },
  /**
   * Day-one rollback hatch: when set to "1", src/index.ts starts the REST OrderPoller
   * instead of the WSOrderUpdates push client. Single-character flip if the push feed
   * misbehaves on go-live.
   */
  useOrderPoller: process.env.ANGEL_USE_ORDER_POLLER === "1",
  /**
   * R1a review H1 — set to 1 only once the live canary has PROVEN that Angel's getOrderBook echoes
   * `ordertag`. While 0 (default), an order not found by tag is never "proven absent" unless the
   * same read showed one of today's known tagged orders with its tag.
   */
  ordertagEchoVerified: process.env.ORDERTAG_ECHO_VERIFIED === "1",
  /**
   * R1 re-verify N1(a) — while ORDERTAG_ECHO_VERIFIED is off, refuse LIVE entries (paper is
   * unaffected). Default ON; set to 0 only deliberately. The live canary proving the echo is what
   * flips ORDERTAG_ECHO_VERIFIED=1 and opens the live lane.
   */
  liveRequiresOrdertagEcho: process.env.LIVE_REQUIRES_ORDERTAG_ECHO !== "0",
  /** R1 re-verify N1(b) — a held position with no working stop for longer than this is flattened. */
  nakedMaxMs: numberFromEnv(process.env.NAKED_MAX_MS, 120_000, 15_000),
  /** NSE holidays (IST dates) on which the supervisor is read-only (the R3 calendar replaces this). */
  nseHolidays: parseHolidays(process.env.NSE_HOLIDAYS),
  /**
   * Periodic reconciler interval (ms). Default 5 minutes — well under the 1 req/s budget
   * for getOrderBook. Env-overridable so the operator can crank it up during go-live.
   */
  reconcileIntervalMs: Number(process.env.RECONCILE_INTERVAL_MS ?? 5 * 60 * 1000),
  // ── v2 Batch A — observability ──────────────────────────────────────────────────
  /** Keep detailed trace events this many days; pruned once a day. */
  traceRetentionDays: numberFromEnv(process.env.TRACE_RETENTION_DAYS, 30, 1),
  /** Trace buffer → SQLite flush cadence (ms). */
  traceFlushIntervalMs: numberFromEnv(process.env.TRACE_FLUSH_INTERVAL_MS, 250, 10),
  /** Max buffered trace events before new ones are dropped (and counted). */
  traceBufferMax: numberFromEnv(process.env.TRACE_BUFFER_MAX, 10_000, 100),
  /** Record feed tick lag for every Nth LTP tick (0 disables). */
  feedTickSampleEvery: numberFromEnv(process.env.FEED_TICK_SAMPLE_EVERY, 100, 0),
  /** NTP sync/offset check cadence (ms). Default hourly. */
  clockCheckIntervalMs: numberFromEnv(process.env.CLOCK_CHECK_INTERVAL_MS, 3_600_000, 60_000),
  // ── Wave 2 R2 — durable alert intake ────────────────────────────────────────────────
  /**
   * MAX_ALERT_AGE_S — an inbox alert older than this when the worker reaches it (since receipt, or
   * since TradingView fired it) is marked stale and NOT traded. Default 60 s. THE TRADER'S
   * DECISION (docs/deploy/README.md): it bounds how late a held / replayed-after-restart alert
   * may still place an entry.
   */
  maxAlertAgeS: numberFromEnv(process.env.MAX_ALERT_AGE_S, 60, 1),
  /** POST /webhook body-size cap (bytes). TradingView alert messages are well under 1 KB. */
  webhookMaxBodyBytes: numberFromEnv(process.env.WEBHOOK_MAX_BODY_BYTES, 16 * 1024, 1024),
  /** SIGTERM drain bound (ms): in-flight entries / fills get this long before the DB is closed. */
  shutdownDrainMs: numberFromEnv(process.env.SHUTDOWN_DRAIN_MS, 20_000, 1000),
  /**
   * After a (re)start, an alert that fails ONLY because the LTP feed is still cold is held this
   * long (ms) instead of skipped outside_price_band. Still bounded by MAX_ALERT_AGE_S.
   */
  ltpWarmupMs: numberFromEnv(process.env.LTP_WARMUP_MS, 15_000, 0),
  /** R2 review M2 — P1 `boot_not_ready` if the alert worker has not started this long after listening. */
  bootNotReadyMs: numberFromEnv(process.env.BOOT_NOT_READY_MS, 60_000, 5_000),
  // ── v2 T0b — recorders (opt-in) ───────────────────────────────────────────────────
  recorder: recorderConfigFromEnv(process.env),
  /**
   * R3 deadline nit N1 — SQUAREOFF_DEADLINE_MARGIN_S: no live square-off round starts later than this
   * many seconds before the segment's deadline (Angel's 15:10 EQ / SmartAPI's 15:15 FUT); such rows
   * keep their stop and are left to Angel's RMS (P1 squareoff_missed). Default 60.
   */
  squareOffDeadlineMarginS: numberFromEnv(process.env.SQUAREOFF_DEADLINE_MARGIN_S, 60, 0),
  // ── Wave 2 R3a — session, feeds, scrip master ─────────────────────────────────────
  r3a: r3aConfigFromEnv(process.env),
} as const;
