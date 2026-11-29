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

export const config = {
  port: Number(process.env.PORT ?? 8080),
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
} as const;
