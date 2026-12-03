// Webhook handler + app builder.
//
// createApp({ broker, db }) returns an object with a `fetch(req)` handler so both
// index.ts (production) and tests (MockBroker + in-memory sqlite) construct the app
// the same way. index.ts stays thin — all routing logic lives here.
//
// Wave 2 R2 — durable intake. POST /webhook no longer decides or places anything on the request:
//   body-size cap → parse → strategyId check → constant-time secret check → ONE transaction
//   (webhook audit row + alert_inbox row + idempotency key; ~1 fsync) → 200 {accepted, id}.
// The alert worker (src/execution/alertWorker.ts) then runs the idempotent, serial decide +
// reserve + place, so the 200 means "accepted and durable", not "placed" (design-spec §6). A
// crash after the 200 cannot lose the alert: the row is replayed on boot (subject to the
// MAX_ALERT_AGE_S staleness rule). A forged alert (wrong secret) never stores anything.
//
// Event-driven fills (Task 1.7) are unchanged: Broker.onOrderUpdate is wired to
// OrderManager.handleOrderUpdate at app construction.

import type { Database } from "bun:sqlite";
import type { Broker } from "../broker/types.ts";
import type { SmartApiRest } from "../broker/smartApiRest.ts";
import type { InstrumentResolver } from "../broker/instruments.ts";
import type { FeedSubscription, LtpFeed } from "../broker/feed.ts";
import { createHash, timingSafeEqual } from "node:crypto";
import { OrderManager } from "../execution/orderManager.ts";
import { AlertWorker, type LiveReadiness, type McxWorkerDeps } from "../execution/alertWorker.ts";
import type { MarginCache } from "../broker/marginCache.ts";
import { buildOrderPolicy } from "../execution/orderPolicy.ts";
import { mcxOrderSettingsOf, orderSettingsOf } from "./futuresSettings.ts";
import { equityOrderPolicyOf, equityOrderSettingsOf } from "./orderSettings.ts";
import { RejectTally } from "./rejectTally.ts";
import { LogSampler } from "../observability/logSampler.ts";
import { settingsRepo, auditRepo, idempotencyRepo, inboxRepo, futuresSettingsRepo, orderSettingsRepo } from "../store/repositories.ts";
import type { AngelSession } from "../store/repositories.ts";
import { handleSession } from "./session.ts";
import { handleCapital } from "./capital.ts";
import { handleReportsApi } from "./reports.ts";
import { handleTracesApi } from "./traces.ts";
import {
  handleLogin,
  handleLogout,
  isAuthenticated,
  type AuthConfig,
} from "./auth.ts";
import { handleDashboardApi } from "./dashboard.ts";
import { serveStatic } from "./static.ts";
import { config, type Instance } from "../config.ts";
import { getLogger } from "../observability/logger.ts";
import { getMetrics } from "../observability/metrics.ts";
import { getTracer, type TraceRecorder, type Trace } from "../observability/trace.ts";
import { runWithTrace } from "../observability/traceContext.ts";
import { guardTrace, newTraceSafe } from "../observability/traceGuard.ts";
import type { Signal } from "../engine/types.ts";
import { configKeyOf, parseAlertExchange, tickerAllowed } from "../market/alertExchange.ts";

export type { LiveReadiness };

/** Wave 2 R2 — the default body-size cap for POST /webhook (bytes). */
export const DEFAULT_WEBHOOK_MAX_BODY_BYTES = 16 * 1024;

export interface AppDeps {
  /**
   * R4 review MED-1 — a DIRECT P1 to the notifier (no audit row: the DB is what failed). Called,
   * sampled to once a minute, when an AUTHENTICATED alert is refused 503 because the inbox commit
   * (or the settings read) failed — TradingView resends up to 3 times, then the alert is lost.
   */
  alertDirect?: (kind: string, payload: Record<string, unknown>) => void;
  /** R3b — the NSE calendar's trading-day test for the alert worker (absent = no calendar gate). */
  isTradingDay?: (istDate: string) => boolean;
  /**
   * Wave 2 F4 — the margin-per-lot cache for index futures (bootstrap refreshes it off the hot path).
   * The futures resolver is `instruments` (resolveFuture).
   */
  futures?: { margins?: MarginCache };
  /**
   * MCX M5 — the alert worker's MCX inputs (calendar, offsets, the MCX segment settings). Absent = the
   * process MCX calendar, M2's default offsets and MCX OFF (every MCX entry SKIPs segment_disabled).
   */
  mcx?: McxWorkerDeps;
  broker: Broker;
  db: Database;
  /**
   * Injected clock. Defaults to `() => new Date()` in production; tests pin it so the
   * IST trading-hours gate (and the dated day_state/lockout lookups) are deterministic.
   */
  now?: () => Date;
  /**
   * Session-login wiring (Task 1.5). Optional so existing tests/skeleton can build the
   * app without it; when omitted, POST /api/session returns 503 (not configured) and the
   * webhook session gate still applies (refuses if angel_session is empty).
   */
  sessionRest?: SmartApiRest;
  totpProvider?: () => string;
  sessionCredentials?: { clientCode: string; mpin: string };
  /** R3a review M1 — wait (bounded) for a usable session: protective legs rejected by a dead token re-place once. */
  awaitSessionUsable?: (timeoutMs: number) => Promise<boolean>;
  /** Wave 2 R3a — the SessionManager's mint (POST /api/session goes through it when present). */
  sessionMint?: () => Promise<AngelSession>;
  /**
   * Dashboard auth (Task 1.9). The password the operator logs in with + the HMAC key that
   * signs the session cookie. Defaults to config (env) so production wires it automatically;
   * tests inject explicit values so they don't depend on process env.
   */
  auth?: AuthConfig;
  /**
   * G.1 — auto-connect the LTP feed on a successful POST /api/session. Best-effort and
   * non-blocking: a feed failure must not fail the route. When both are present the session
   * route fires the connect after persisting tokens and audits the outcome.
   */
  connectLtpFeed?: (subscriptions: readonly FeedSubscription[]) => Promise<LtpFeed>;
  enabledSubscriptions?: () => readonly FeedSubscription[];
  /**
   * Symmetry with the LTP feed auto-connect: when supplied, the session route also kicks
   * off the WSOrderUpdates push client after a successful login. Best-effort and non-blocking:
   * a failure must not fail the route. Wired by bootstrap.ts when the env-toggle has NOT
   * selected the poller fallback. Tests omit this when they don't care about the push feed.
   */
  startOrderUpdates?: () => Promise<unknown>;
  /**
   * v2 Batch A — high-resolution tracer. Production (bootstrap.ts) passes a db-backed,
   * batch-flushing recorder; when omitted, the global (discarding) recorder is used so
   * existing callers pay nothing and leak no timers.
   */
  tracer?: TraceRecorder;
  /**
   * Wave 2 F1 — instrument source: each new position snapshots its equity contract from it, and
   * every follow-up order is then placed by that contract's key. Omitted → legacy symbol path.
   */
  instruments?: InstrumentResolver;
  /**
   * R1 review (part 1, H2) — resolves true once the ordertag sequence is known to be past every tag
   * the broker saw today (a same-day DB restore would otherwise re-use tags). LIVE entries are
   * refused (503) until it does. Omitted → no gate (tests, paper-only).
   */
  ensureLiveEntriesReady?: (symbol?: string) => Promise<LiveReadiness>;
  /**
   * R1 re-verify N1(a) — `required` (LIVE_REQUIRES_ORDERTAG_ECHO, production default on) and
   * `verified` (ORDERTAG_ECHO_VERIFIED): while required and not verified, LIVE entries are skipped
   * (`live_blocked_echo_unverified`, P1 once a day). Omitted → no gate.
   */
  ordertagEcho?: { required: boolean; verified: boolean };
  /**
   * v2 Wave 2 T0 — deployment identity reported on /health (`instance`). Defaults to
   * config.instance (BASTRADE_INSTANCE, fail-safe "prod"). Test tooling refuses "prod".
   */
  instance?: Instance;
  /**
   * Wave 2 R2 — the alert inbox + worker. `autoStart` (default true) starts the worker at once;
   * the production listen-first boot passes false and starts it after recovery.
   */
  inbox?: {
    autoStart?: boolean;
    /** MAX_ALERT_AGE_S (default config.maxAlertAgeS = 60). */
    maxAlertAgeS?: number;
    holdRetryMs?: number;
    /** v3 (review MED-3) — how often a waiting reversal re-reads the order book (ms). Default 3000. */
    reverseSettleMs?: number;
    ltpWarmupMs?: number;
    /** R3a — hold a LIVE alert with no fresh LTP instead of skipping it (see AlertWorkerDeps). */
    holdLiveOnMissingLtp?: boolean;
    /** R3a review — re-queue an entry rejected at the gateway for its token, once (see AlertWorkerDeps). */
    authRequeueEntry?: boolean;
    /** Body-size cap (default config.webhookMaxBodyBytes = 16 KB). */
    maxBodyBytes?: number;
  };
  /**
   * TEST-ONLY — named crash points (drills K1/K2/K24): the webhook ("webhook.after_commit"), the
   * worker ("inbox.after_reserve") and the order manager ("before_send.E", "entry.after_ack", …).
   * A hook that throws SimulatedCrash aborts the flow there, as a SIGKILL would. Absent in production.
   */
  faults?: (point: string) => void;
  /** Review L4 — false while the boot has not loaded the instrument master (POST /api/session → 503). */
  bootReady?: () => boolean;
  /** Review M1 — coalesced reject-audit cadence (ms); default 60 000. 0 disables the timer (tests). */
  rejectFlushMs?: number;
}

export interface App {
  fetch: (req: Request) => Promise<Response>;
  /** Wave 2 R1b — the app's order manager (the supervisor shares its per-position locks). */
  orderManager: OrderManager;
  /** Wave 2 R2 — the serial decide + reserve worker that drains alert_inbox. */
  worker: AlertWorker;
  /** Wave 2 R2 review M1 — the coalesced reject audit (flush() on the drain). */
  rejects: RejectTally;
}

/**
 * Serialise the alert body for the audit log with the shared `secret` REDACTED. The audit
 * trail is a debugging/forensic record, not a credential store — persisting the plaintext
 * webhook secret on every call (incl. bad-secret attempts) would leak it. We replace only
 * the `secret` field and keep everything else verbatim.
 */
function redactedAuditPayload(body: unknown): string {
  if (body && typeof body === "object") {
    const b = body as Record<string, unknown>;
    if ("secret" in b) {
      return JSON.stringify({ ...b, secret: "***" });
    }
  }
  return JSON.stringify(body);
}

/**
 * Optional strategyId validation (J.1).
 *
 * Contract: alphanumeric + `_` + `-`, length 1..32. An absent field or empty string maps to
 * `null` ("default" bucket). A present-but-malformed value is rejected at the webhook (400)
 * BEFORE the idempotency-gate runs — a malformed alert is a configuration error, not a
 * forged-key event.
 *
 * The regex is deliberately CSV-safe (no commas, quotes, or control chars) so the Reports
 * tab's CSV export can never need to quote a strategyId. The CSV writer itself still quotes
 * defensively but should never need to.
 */
const STRATEGY_ID_RE = /^[A-Za-z0-9_-]+$/;
const STRATEGY_ID_MAX_LEN = 32;
// K.4 — 'default' is RESERVED. repositories.ts (strategy report repo) treats the filter
// string "default" as the NULL bucket; allowing it as a stored value would make that exact
// strategy unfilterable via the API. Case-insensitive check matches the spec wording.
const STRATEGY_ID_RESERVED = new Set(["default"]);

type StrategyIdParse =
  | { kind: "absent" }
  | { kind: "ok"; value: string }
  | { kind: "invalid" };

function parseStrategyId(raw: unknown): StrategyIdParse {
  if (raw === undefined || raw === null) return { kind: "absent" };
  if (raw === "") return { kind: "absent" };
  if (typeof raw !== "string") return { kind: "invalid" };
  if (raw.length > STRATEGY_ID_MAX_LEN) return { kind: "invalid" };
  if (!STRATEGY_ID_RE.test(raw)) return { kind: "invalid" };
  if (STRATEGY_ID_RESERVED.has(raw.toLowerCase())) return { kind: "invalid" };
  return { kind: "ok", value: raw };
}

/**
 * Batch B — `action` is case-insensitive on the wire: "buy" / " Sell " / "exit" normalise to BUY /
 * SELL / EXIT BEFORE the idempotency key is built and before decide() sees it (v3: EXIT gets its own
 * key, symbol:EXIT:barTime). Anything else is passed through verbatim so decide() rejects it as
 * bad_action (and the audit shows what arrived).
 */
function normaliseAction(raw: unknown): unknown {
  return typeof raw === "string" ? raw.trim().toUpperCase() : raw;
}

/**
 * v3 — TradingView `{{exchange}}`. MCX M5 — it also picks the config key (src/market/alertExchange.ts):
 * the normalised value (trimmed, upper-cased: NSE / BSE / MCX, optionally _DL / _DLY), or null when
 * absent OR unknown. The webhook refuses an unknown value (400 invalid_exchange) before parseSignal.
 */
export function parseExchange(raw: unknown): string | null {
  const p = parseAlertExchange(raw);
  return p.kind === "ok" ? p.value : null;
}

/**
 * Best-effort parse of the alert body into a Signal. Fields default to safe blanks. Unknown extra
 * fields (TradingView's `sl`, `reason`, `interval`, …) are accepted and ignored (kept in the audit).
 */
export function parseSignal(body: unknown, strategyId: string | null): Signal {
  const b = (body ?? {}) as Record<string, unknown>;
  return {
    secret: typeof b.secret === "string" ? b.secret : "",
    symbol: typeof b.symbol === "string" ? b.symbol : "",
    price: typeof b.price === "number" ? b.price : Number(b.price ?? 0),
    barTime: typeof b.barTime === "string" ? b.barTime : String(b.barTime ?? ""),
    // decide() validates this (BUY | SELL); the cast keeps any other wire value for the gate.
    action: normaliseAction(b.action) as Signal["action"],
    strategyId,
    // v2 Batch A — optional TradingView {{timenow}}; metadata only (engine ignores it).
    // Only a VALID value is kept (see parseFiredAt); junk becomes null.
    firedAt: parseFiredAt(b.firedAt).value,
    // v3 — {{exchange}}: a delayed feed ("NSE_DLY") is refused by decide() (delayed_data_alert).
    exchange: parseExchange(b.exchange),
  };
}

/** v2 Batch A — result of validating the optional `firedAt` field. */
interface FiredAt {
  /** Normalised value (ISO string, or epoch-ms digits), or null if absent/invalid. */
  value: string | null;
  /** Epoch ms when valid. */
  ms: number | undefined;
  /** Present but rejected (too long / wrong shape / unparseable). */
  invalid: boolean;
}

const FIRED_AT_MAX_LEN = 40;
const FIRED_AT_ISO_RE = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}(:\d{2}(\.\d{1,6})?)?(Z|[+-]\d{2}:?\d{2})$/;
const EPOCH_MS_RE = /^\d{13}$/;

/**
 * v2 Batch A — validate `firedAt` (TradingView {{timenow}}): an ISO-8601 string with an
 * explicit zone, or a 13-digit epoch-ms number/string; at most 40 chars. {{timenow}} has
 * SECOND resolution, so the derived delivery lag is only good to ±1 s. Invalid input is
 * flagged, never echoed and never rejected — the field is metadata only.
 */
function parseFiredAt(raw: unknown): FiredAt {
  if (raw === undefined || raw === null || raw === "") return { value: null, ms: undefined, invalid: false };
  const s = typeof raw === "number" && Number.isInteger(raw) ? String(raw) : typeof raw === "string" ? raw : null;
  if (s === null || s.length > FIRED_AT_MAX_LEN) return { value: null, ms: undefined, invalid: true };
  if (EPOCH_MS_RE.test(s)) return { value: s, ms: Number(s), invalid: false };
  if (FIRED_AT_ISO_RE.test(s)) {
    const t = Date.parse(s);
    if (Number.isFinite(t)) return { value: s, ms: t, invalid: false };
  }
  return { value: null, ms: undefined, invalid: true };
}

/** A delivery lag beyond ±1 h is not a delivery lag (wrong clock / replayed alert): drop it. */
const TV_DELIVERY_MAX_ABS_US = 3_600_000_000;

/** Unauthenticated strings are clipped before they go into trace attrs. */
const ATTR_MAX_LEN = 64;
const clip = (v: unknown): string | null =>
  typeof v === "string" ? (v.length > ATTR_MAX_LEN ? v.slice(0, ATTR_MAX_LEN) : v) : null;

/** Constant-time secret check (SHA-256 of both sides, so lengths never leak). Empty config → false. */
function secretMatches(given: string, configured: string): boolean {
  if (configured.length === 0) return false;
  const a = createHash("sha256").update(given, "utf8").digest();
  const b = createHash("sha256").update(configured, "utf8").digest();
  return timingSafeEqual(a, b);
}

/** The caller's address as Caddy reports it (first X-Forwarded-For hop, or X-Real-IP), clipped. */
function sourceIpOf(req: Request): string | null {
  const xff = req.headers.get("x-forwarded-for");
  const ip = (xff ? xff.split(",")[0]! : req.headers.get("x-real-ip") ?? "").trim();
  return ip.length > 0 ? ip.slice(0, ATTR_MAX_LEN) : null;
}

export function createApp(deps: AppDeps): App {
  const { broker, db } = deps;
  const now = deps.now ?? (() => new Date());
  const auth: AuthConfig = deps.auth ?? {
    password: config.dashboardPassword,
    sessionSecret: config.sessionSecret,
  };
  const tracer = deps.tracer ?? getTracer();
  const instance: Instance = deps.instance ?? config.instance;
  // Equity order-type swap — equity through the ONE stored switch (settings.eq_order_policy: NULL →
  // limit_sll; market_slm = the legacy rollback) and the stored equity buffers / SL-L gap; futures
  // (F4): the trader's STORED buffers / SL-L gap. All re-read on every order; unset → code defaults.
  const policy = buildOrderPolicy({
    equityPolicy: () => equityOrderPolicyOf(orderSettingsRepo.get(db)),
    equitySettings: () => equityOrderSettingsOf(orderSettingsRepo.get(db)),
    futuresSettings: () => orderSettingsOf(futuresSettingsRepo.get(db)),
    // MCX M6 — the MCX buffers / gap (their own stored keys; never the NFO ones).
    mcxSettings: () => mcxOrderSettingsOf(futuresSettingsRepo.get(db)),
  });
  // v3 — an exit that settled wakes a reversal waiting on it (the worker is built just below).
  let workerRef: AlertWorker | null = null;
  const orderManager = new OrderManager(broker, db, now, policy, tracer, {
    ...(deps.instruments !== undefined ? { instruments: deps.instruments } : {}),
    ...(deps.faults ? { fault: deps.faults } : {}),
    ...(deps.awaitSessionUsable ? { awaitSessionUsable: deps.awaitSessionUsable } : {}),
    onExitSettled: (positionId) => workerRef?.exitSettled(positionId),
  });
  // Event-driven fills: route every broker order update to the order manager. This is the
  // seam the live WSOrderUpdates feed (Task 1.12) and MockBroker.markFilled (tests) both
  // drive. handleOrderUpdate decides entry-fill vs protective-fill and acts accordingly.
  broker.onOrderUpdate((update) => orderManager.handleOrderUpdate(update));
  const maxBodyBytes = deps.inbox?.maxBodyBytes ?? config.webhookMaxBodyBytes;
  const worker = new AlertWorker({
    db,
    broker,
    orderManager,
    now,
    tracer,
    ...(deps.ensureLiveEntriesReady ? { ensureLiveEntriesReady: deps.ensureLiveEntriesReady } : {}),
    ...(deps.ordertagEcho ? { ordertagEcho: deps.ordertagEcho } : {}),
    maxAlertAgeS: deps.inbox?.maxAlertAgeS ?? config.maxAlertAgeS,
    ...(deps.inbox?.holdRetryMs !== undefined ? { holdRetryMs: deps.inbox.holdRetryMs } : {}),
    ...(deps.inbox?.reverseSettleMs !== undefined ? { reverseSettleMs: deps.inbox.reverseSettleMs } : {}),
    ...(deps.inbox?.ltpWarmupMs !== undefined ? { ltpWarmupMs: deps.inbox.ltpWarmupMs } : {}),
    ...(deps.inbox?.holdLiveOnMissingLtp ? { holdLiveOnMissingLtp: true } : {}),
    ...(deps.inbox?.authRequeueEntry ? { authRequeueEntry: true } : {}),
    ...(deps.faults ? { fault: deps.faults } : {}),
    ...(deps.isTradingDay ? { isTradingDay: deps.isTradingDay } : {}),
    ...(deps.mcx ? { mcx: deps.mcx } : {}),
    ...(deps.instruments || deps.futures?.margins
      ? { futures: { ...(deps.instruments ? { resolver: deps.instruments } : {}), ...(deps.futures?.margins ? { margins: deps.futures.margins } : {}) } }
      : {}),
  });
  workerRef = worker;
  if (deps.inbox?.autoStart !== false) worker.start();
  const rejects = new RejectTally(db, deps.rejectFlushMs);
  // R4 — journal hygiene: the unauthenticated reject log lines are sampled (5 per reason per minute,
  // then one `log_sampled` summary); metrics + the coalesced reject audit rows still count them all.
  const junkLog = new LogSampler({ perWindow: 5, windowMs: 60_000, autoFlush: true });
  // R4 review MED-1 — the intake-failure page, at most once a minute (the log lines are sampled too).
  const intakeAlerts = new LogSampler({ perWindow: 1, windowMs: 60_000 });
  const intakeFailed = (reason: string, symbol: string | null, e?: unknown): void => {
    if (!intakeAlerts.allow("webhook_inbox_unavailable")) return;
    try {
      deps.alertDirect?.("webhook_inbox_unavailable", { reason, symbol, message: (e instanceof Error ? e.message : e === undefined ? reason : String(e)).slice(0, 200) });
    } catch {
      /* never break the request */
    }
  };

  /**
   * v2 Batch A — one trace per alert. Mint the ULID at receipt, run the handler inside the
   * trace context (so audit rows + log lines carry its id), then mark the response and
   * return the id in `x-trace-id`. Marks are in-memory pushes only; nothing is awaited.
   */
  async function handleWebhook(req: Request): Promise<Response> {
    // R1a review — every direct trace call in the webhook goes through a guard: a throw after
    // `idempotency.claimed` would otherwise consume the alert without placing the entry.
    const raw = newTraceSafe(tracer);
    const trace = guardTrace(raw);
    trace.mark("webhook.received");
    const res = await runWithTrace(raw, () => handleWebhookTraced(req, trace));
    trace.mark("webhook.response", {
      status: res.status,
      decision: trace.outcome?.decision ?? null,
      reason: trace.outcome?.reason ?? null,
    });
    trace.measure("webhook.total", trace.elapsedUs());
    res.headers.set("x-trace-id", trace.id);
    return res;
  }

  async function handleWebhookTraced(req: Request, trace: Trace): Promise<Response> {
    // Wave 2 R2 — DURABLE INTAKE. Cheap validation, the secret check, ONE commit (audit row +
    // inbox row + idempotency key), then 200 "accepted" at once. Deciding and placing happen in
    // the alert worker, off this request. Status policy (TradingView resends on any 5xx except
    // 504, up to 3 times; it ignores the body):
    //   413 body too large · 400 malformed JSON / strategyId · 401 wrong secret   (no resend)
    //   200 accepted · 200 duplicate (already in the inbox)                       (no resend)
    //   503 the DB (or the settings row) is unavailable: nothing was stored       (resend WANTED)
    // A business outcome (SKIP, a broker rejection) never reaches the caller: it is decided later.
    // Error bodies are generic codes; broker / internal error text is never echoed.
    const t0 = performance.now();
    const elapsed = (): number => performance.now() - t0;
    const log = getLogger();
    const metrics = getMetrics();
    // Review M1 — NO database write on any path before the secret is verified: a reject is a log
    // line (the caller's), a metrics counter and an in-memory tally that is written as ONE coalesced
    // audit row per reason later, off the request path (a junk flood cannot delay a real alert).
    const reject = (status: number, error: string, auditReason: string | null = error): Response => {
      trace.setOutcome("ERROR", error);
      if (auditReason !== null) {
        rejects.note("error", auditReason);
        metrics.incWebhook(auditReason);
      }
      metrics.incError();
      return Response.json({ ok: false, error }, { status });
    };

    // 1. Body-size cap (R27): before reading when the length is declared, and on the bytes read.
    const declared = Number(req.headers.get("content-length") ?? NaN);
    if (Number.isFinite(declared) && declared > maxBodyBytes) {
      trace.mark("webhook.parsed", { error: "payload_too_large" });
      if (junkLog.allow("webhook_payload_too_large")) log.warn("webhook_payload_too_large", { bytes: declared });
      return reject(413, "payload_too_large");
    }
    let text: string;
    try {
      text = await req.text();
    } catch {
      trace.mark("webhook.parsed", { error: "invalid_json" });
      return reject(400, "invalid_json");
    }
    if (Buffer.byteLength(text, "utf8") > maxBodyBytes) {
      trace.mark("webhook.parsed", { error: "payload_too_large" });
      if (junkLog.allow("webhook_payload_too_large")) log.warn("webhook_payload_too_large", { bytes: Buffer.byteLength(text, "utf8") });
      return reject(413, "payload_too_large");
    }

    let body: unknown;
    try {
      body = JSON.parse(text);
    } catch {
      trace.mark("webhook.parsed", { error: "invalid_json" });
      if (junkLog.allow("webhook_invalid_json")) log.warn("webhook_invalid_json", {});
      return reject(400, "invalid_json");
    }

    // J.1 — validate the OPTIONAL strategyId BEFORE doing any other work. A malformed value is a
    // configuration error: 400, and nothing is stored (re-firing the corrected alert still works).
    const rawStrategyId = (body && typeof body === "object")
      ? (body as Record<string, unknown>).strategyId
      : undefined;
    const sidParse = parseStrategyId(rawStrategyId);
    if (sidParse.kind === "invalid") {
      trace.mark("webhook.parsed", { error: "invalid_strategy_id" });
      if (junkLog.allow("webhook_invalid_strategy_id")) log.warn("webhook_invalid_strategy_id", {});
      return reject(400, "invalid_strategy_id");
    }
    const strategyId: string | null = sidParse.kind === "ok" ? sidParse.value : null;

    // v3 (review L5) — `exchange` fails closed: present but unreadable → 400, nothing stored (a delayed
    // chart must never slip through as an unreadable value). MCX M5 — and present but not one we know
    // (NSE / BSE / MCX, optionally _DL / _DLY): an exchange we do not trade is never read as one we do.
    // Review — the one new way a live alert can be dropped, so it is diagnosable: the (clipped) exchange
    // and symbol go into a sampled warn and the trace mark.
    const rawBody = body as Record<string, unknown> | null;
    const rawExchange = rawBody?.exchange;
    if (parseAlertExchange(rawExchange).kind === "invalid") {
      const seen = { exchange: clip(typeof rawExchange === "string" ? rawExchange : JSON.stringify(rawExchange) ?? String(rawExchange)), symbol: clip(rawBody?.symbol) };
      trace.mark("webhook.parsed", { error: "invalid_exchange", ...seen });
      if (junkLog.allow("webhook_invalid_exchange")) log.warn("webhook_invalid_exchange", seen);
      return reject(400, "invalid_exchange");
    }

    const signal = parseSignal(body, strategyId);
    // MCX M5 review — a ':' in a non-MCX ticker would spell an MCX key and burn the real MCX alert's
    // idempotency key: refused before anything is stored (TradingView's {{ticker}} has none).
    if (!tickerAllowed(signal.symbol, signal.exchange)) {
      const seen = { exchange: clip(signal.exchange), symbol: clip(signal.symbol) };
      trace.mark("webhook.parsed", { error: "invalid_symbol", ...seen });
      if (junkLog.allow("webhook_invalid_symbol")) log.warn("webhook_invalid_symbol", seen);
      return reject(400, "invalid_symbol");
    }
    // MCX M5 — the CONFIG KEY: "MCX:<ticker>" for an MCX alert, else the ticker (today's key, byte for
    // byte). It is the inbox row's symbol and the idempotency key's head; the worker never falls back.
    const configKey = configKeyOf(signal.symbol, signal.exchange);
    const fired = parseFiredAt((body as Record<string, unknown> | null)?.firedAt);
    trace.mark("webhook.parsed", {
      symbol: clip(signal.symbol),
      action: clip(signal.action),
      // Batch B: BUY opens a LONG, SELL opens a SHORT; v3: EXIT closes (anything else → bad_action).
      side: signal.action === "BUY" ? "LONG" : signal.action === "SELL" ? "SHORT" : signal.action === "EXIT" ? "EXIT" : null,
      barTime: clip(signal.barTime),
      strategyId,
      firedAt: fired.value,
      ...(fired.invalid ? { firedAtInvalid: true } : {}),
      ...(signal.exchange ? { exchange: clip(signal.exchange) } : {}),
      ...(configKey !== signal.symbol ? { configKey: clip(configKey) } : {}),
    });
    if (fired.ms !== undefined) {
      const lagUs = trace.startUs - fired.ms * 1000;
      if (Number.isFinite(lagUs) && Math.abs(lagUs) <= TV_DELIVERY_MAX_ABS_US) trace.measure("tv.delivery", lagUs);
    }
    const auditPayload = redactedAuditPayload(body);

    // 2. The secret, in constant time, BEFORE anything is stored (R27): a forged alert can neither
    // burn a real idempotency key nor fill the inbox. An empty configured secret refuses all.
    let configuredSecret: string;
    try {
      configuredSecret = settingsRepo.get(db).webhookSecret;
    } catch {
      trace.mark("secret.checked", { ok: null });
      if (junkLog.allow("webhook_settings_missing")) log.error("webhook_settings_missing", {});
      intakeFailed("settings_missing", clip(signal.symbol));
      return reject(503, "unavailable", "settings_missing");
    }
    const secretOk = secretMatches(signal.secret, configuredSecret);
    trace.mark("secret.checked", { ok: secretOk });
    if (!secretOk) {
      trace.setOutcome("SKIP", "bad_secret");
      rejects.note("decision", "bad_secret"); // coalesced off the request path (review M1)
      metrics.incWebhook("bad_secret");
      if (junkLog.allow("webhook_bad_secret")) log.warn("webhook_decision", { symbol: signal.symbol, reason: "bad_secret" });
      return Response.json({ ok: false, error: "unauthorized" }, { status: 401 });
    }

    log.info("webhook_in", { symbol: configKey, barTime: signal.barTime });

    // 3. ONE durable commit (WAL + synchronous=FULL → one fsync): the webhook audit row, the inbox
    // row and the idempotency key. Key = configKey+action+barTime with the NORMALISED action (MCX M5:
    // the config key — the bare symbol for every non-MCX alert, as before). The inbox's UNIQUE key is
    // the dedup gate; a duplicate writes its SKIP row in the same commit.
    const idemKey = `${configKey}:${signal.action}:${signal.barTime}`;
    let committed: { id: number; duplicate: boolean };
    try {
      committed = db.transaction(() => {
        auditRepo.append(db, "webhook", auditPayload, null, null);
        const r = inboxRepo.insert(db, {
          traceId: trace.id,
          idemKey,
          receivedAt: now(),
          receivedUs: trace.startUs,
          sourceIp: sourceIpOf(req),
          body: auditPayload,
          symbol: configKey,
          action: String(signal.action ?? ""),
          barTime: signal.barTime,
          price: signal.price,
          strategyId,
          firedAt: fired.value,
          exchange: signal.exchange ?? null,
        });
        if (r.duplicate) auditRepo.append(db, "decision", auditPayload, "SKIP", "duplicate", elapsed());
        else idempotencyRepo.tryInsert(db, idemKey); // kept for a rollback to pre-R2 code
        return r;
      })();
    } catch (e) {
      // Nothing was stored (the transaction rolled back): a resend is exactly what we want.
      trace.mark("inbox.committed", { error: true });
      if (junkLog.allow("webhook_inbox_unavailable")) log.error("webhook_inbox_unavailable", { message: e instanceof Error ? e.message : String(e) });
      intakeFailed("inbox_commit_failed", clip(signal.symbol), e);
      return reject(503, "unavailable", null);
    }
    trace.mark("inbox.committed", { id: committed.id, duplicate: committed.duplicate });
    deps.faults?.("webhook.after_commit"); // drills: the process dies after the commit, before the 200

    if (committed.duplicate) {
      trace.setOutcome("SKIP", "duplicate");
      metrics.incWebhook("duplicate");
      log.info("webhook_decision", { symbol: configKey, reason: "duplicate" });
      return Response.json({ ok: true, accepted: false, duplicate: true, id: committed.id, decision: "SKIP", reason: "duplicate" });
    }

    trace.setOutcome("ACCEPTED", null);
    worker.notify(); // a later macrotask: the 200 leaves before any decide work starts
    return Response.json({ ok: true, accepted: true, id: committed.id, traceId: trace.id });
  }

  /** The authenticated portion of the /api/* surface (everything except /api/login). */
  async function handleApi(req: Request, pathname: string): Promise<Response> {
    // Auth middleware: a valid signed session cookie is required for ALL /api/* routes below.
    if (!isAuthenticated(req, auth)) {
      return Response.json({ ok: false, error: "unauthorized" }, { status: 401 });
    }

    // Any throw in a gated handler (e.g. a missing settings row on a fresh DB) must surface
    // as clean JSON, not Bun's HTML fallback page — the dashboard JS parses res.json().
    try {
      if (req.method === "POST" && pathname === "/api/logout") {
        return handleLogout(req);
      }

      // Wave 2 R2 — the alert inbox (newest first) and its per-state counts.
      if (pathname === "/api/inbox" && req.method === "GET") {
        const raw = Number(new URL(req.url).searchParams.get("limit") ?? NaN);
        const limit = Number.isInteger(raw) && raw > 0 && raw <= 500 ? raw : 50;
        return Response.json({ counts: inboxRepo.counts(db), worker: { started: worker.isStarted(), inFlight: worker.inFlight() }, rows: inboxRepo.recent(db, limit) });
      }

      // Dashboard JSON API (symbols / settings / kill-switch / status / positions / log).
      const dash = await handleDashboardApi(req, pathname, {
        db,
        broker,
        now,
        tracer,
        // Wave 2 F6 — read-only futures sources for the symbol editor's quote.
        futures: {
          ...(deps.instruments ? { resolver: deps.instruments } : {}),
          ...(deps.futures?.margins ? { margins: deps.futures.margins } : {}),
          ...(deps.isTradingDay ? { isTradingDay: deps.isTradingDay } : {}),
        },
      });
      if (dash) return dash;

      if (pathname === "/api/capital" && req.method === "POST") {
        return handleCapital(req, { db, now });
      }

      // J.3 — reports (read-only system + strategy summaries, JSON or CSV).
      if (pathname.startsWith("/api/reports/")) {
        const r = handleReportsApi(req, { db, now });
        if (r) return r;
      }

      // v2 Batch A — trace timeline + recent traces (percentiles live on /api/metrics).
      if (pathname === "/api/traces" || pathname.startsWith("/api/traces/")) {
        const t = handleTracesApi(req, pathname, { db, tracer });
        if (t) return t;
      }

      if (pathname === "/api/session" && req.method === "POST") {
        // Review L4 — a login during boot (instrument master not loaded yet) would open an LTP feed
        // with zero subscriptions: refuse until the boot has loaded it.
        if (deps.bootReady && !deps.bootReady()) {
          return Response.json({ ok: false, error: "booting" }, { status: 503 });
        }
        if (!deps.sessionRest || !deps.totpProvider || !deps.sessionCredentials) {
          return Response.json({ ok: false, error: "session_not_configured" }, { status: 503 });
        }
        return handleSession({
          db,
          rest: deps.sessionRest,
          totpProvider: deps.totpProvider,
          credentials: deps.sessionCredentials,
          ...(deps.sessionMint ? { mint: deps.sessionMint } : {}),
          connectLtpFeed: deps.connectLtpFeed,
          enabledSubscriptions: deps.enabledSubscriptions,
          startOrderUpdates: deps.startOrderUpdates,
          // R1 re-verify addendum — eager: the tag-sequence read happens at login, not on the first alert.
          onSessionReady: deps.ensureLiveEntriesReady,
        });
      }

      return new Response("Not found", { status: 404 });
    } catch (e) {
      const message = e instanceof Error ? e.message : String(e);
      return Response.json({ ok: false, error: message }, { status: 500 });
    }
  }

  async function fetch(req: Request): Promise<Response> {
    const { pathname } = new URL(req.url);

    // ── Public routes (no cookie): /health and the webhook (own shared secret) ──
    if (pathname === "/health") {
      // Review M2 — `ready`: the alert worker has started (recovery is done). The status stays 200 on
      // purpose: listen-first means alerts must be ACCEPTED into the inbox during boot, and a 503 here
      // would make any health-checking proxy stop routing /webhook exactly then. Monitors read `ready`.
      return Response.json({ ok: true, service: "bastrade", instance, ready: worker.isStarted(), ts: Date.now() });
    }

    if (pathname === "/webhook" && req.method === "POST") {
      return handleWebhook(req);
    }

    // ── Auth: login is the only UNGATED /api route; everything else is gated ──
    if (pathname === "/api/login" && req.method === "POST") {
      return handleLogin(req, auth);
    }

    if (pathname.startsWith("/api/")) {
      return handleApi(req, pathname);
    }

    // ── Static dashboard UI (public shell; all data calls it makes are gated) ──
    const asset = serveStatic(req.method, pathname);
    if (asset) return asset;

    return new Response("Not found", { status: 404 });
  }

  return { fetch, orderManager, worker, rejects };
}
