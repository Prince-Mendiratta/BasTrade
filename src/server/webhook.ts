// Webhook handler + app builder. The hot path: TradingView alert → decide() → order.
//
// createApp({ broker, db }) returns an object with a `fetch(req)` handler so both
// index.ts (production) and tests (MockBroker + in-memory sqlite) construct the app
// the same way. index.ts stays thin — all routing logic lives here.
//
// Flow (Task 1.3): parse → audit(webhook) → idempotency gate → assemble REAL engine
// inputs from the repos → decide() (the full §7 gauntlet) → on PLACE, place the MARKET
// BUY, simulate the near-instant fill at the warm LTP, place protective orders, persist.
//
// Idempotency-gate placement: it sits right after parsing, BEFORE decide() (which is
// where the secret is validated). So a bad-secret REPLAY consumes the key — explicitly
// accepted per the build plan: a forged/replayed key being burned is harmless because
// the secret check still blocks the trade.
//
// Persistence + row-mapping go through the typed repositories (Task 1.1).
//
// Event-driven fills (Task 1.7): the webhook PLACES the entry order and records a `pending`
// position; it no longer fakes the fill at the warm LTP. The fill arrives asynchronously
// via the broker's order-update stream — Broker.onOrderUpdate is wired to
// OrderManager.handleOrderUpdate at app construction, which on the entry fill places the
// protective OCO pair using the REAL avg fill price, and on a protective fill closes the
// position (P&L, lockout, halt). In tests MockBroker.markFilled drives this; in production
// the SmartAPI WSOrderUpdates feed does (Task 1.12).

import type { Database } from "bun:sqlite";
import type { Broker } from "../broker/types.ts";
import type { SmartApiRest } from "../broker/smartApiRest.ts";
import type { InstrumentResolver } from "../broker/instruments.ts";
import type { FeedSubscription, LtpFeed } from "../broker/feed.ts";
import { decide } from "../engine/decide.ts";
import { OrderManager } from "../execution/orderManager.ts";
import {
  settingsRepo,
  symbolsRepo,
  auditRepo,
  positionsRepo,
  dayStateRepo,
  lockoutRepo,
  idempotencyRepo,
  angelSessionRepo,
} from "../store/repositories.ts";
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
import { getTracer, TraceRecorder, type Trace } from "../observability/trace.ts";
import { runWithTrace } from "../observability/traceContext.ts";
import type { Signal, MarketContext, DayState } from "../engine/types.ts";

/**
 * R1 re-verify addendum — the live-entry readiness answer: true / false (legacy), or the reason
 * live entries are refused ("no_session" / "session_stale" / "tag_sequence_unverified").
 */
export type LiveReadiness = boolean | { ready: true } | { ready: false; reason: string };

export interface AppDeps {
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
  ensureLiveEntriesReady?: () => Promise<LiveReadiness>;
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
}

export interface App {
  fetch: (req: Request) => Promise<Response>;
  /** Wave 2 R1b — the app's order manager (the supervisor shares its per-position locks). */
  orderManager: OrderManager;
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
 * Batch B — `action` is case-insensitive on the wire: "buy" / " Sell " normalise to BUY / SELL
 * BEFORE the idempotency key is built and before decide() sees it. Anything else is passed
 * through verbatim so decide() rejects it as bad_action (and the audit shows what arrived).
 */
function normaliseAction(raw: unknown): unknown {
  return typeof raw === "string" ? raw.trim().toUpperCase() : raw;
}

/** Best-effort parse of the alert body into a Signal. Fields default to safe blanks. */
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

/** A trace even when the recorder is broken (a discarding one), so the webhook always runs. */
function newTraceSafe(tracer: TraceRecorder): Trace {
  try {
    return tracer.newTrace();
  } catch {
    return new TraceRecorder({}).newTrace();
  }
}

/**
 * The same trace, with every recording call guarded (a monkey-patched / broken trace cannot throw
 * into the webhook). Reads (id, outcome, elapsedUs) pass through to the real handle.
 */
function guardTrace(t: Trace): Trace {
  const g = Object.create(t) as Trace;
  const safe =
    <A extends unknown[]>(fn: (...a: A) => void) =>
    (...a: A): void => {
      try {
        fn.apply(t, a);
      } catch {
        /* observability failure — swallowed by design */
      }
    };
  g.mark = safe(t.mark);
  g.markAt = safe(t.markAt);
  g.measure = safe(t.measure);
  g.setOutcome = safe(t.setOutcome);
  g.elapsedUs = () => {
    try {
      return t.elapsedUs();
    } catch {
      return 0;
    }
  };
  return g;
}

/** YYYY-MM-DD of `d` in IST. */
/**
 * R1 re-verify addendum — an alert LOST to a missing / yesterday's session: P1, once a day. The
 * alert consumed its idempotency key and TradingView does not retry (R2's inbox fixes that).
 */
function sessionRefusedP1Once(db: Database, now: Date, symbol: string, reason: string): void {
  const seen = `seen:live_refused_session_stale:${istDateOf(now)}`;
  if (db.query<{ id: number }, [string]>("SELECT id FROM audit_log WHERE reason = ? LIMIT 1").get(seen)) return;
  auditRepo.append(db, "decision", null, "SEEN", seen);
  auditRepo.append(db, "error", JSON.stringify({ symbol, reason }), "P1", "alert:P1:live_refused_session_stale");
}

function istDateOf(d: Date): string {
  return new Date(d.getTime() + 5.5 * 60 * 60 * 1000).toISOString().slice(0, 10);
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
  const orderManager = new OrderManager(broker, db, now, undefined, tracer, {
    ...(deps.instruments !== undefined ? { instruments: deps.instruments } : {}),
  });
  // Event-driven fills: route every broker order update to the order manager. This is the
  // seam the live WSOrderUpdates feed (Task 1.12) and MockBroker.markFilled (tests) both
  // drive. handleOrderUpdate decides entry-fill vs protective-fill and acts accordingly.
  broker.onOrderUpdate((update) => orderManager.handleOrderUpdate(update));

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
    // H.3 — stamp the webhook lifecycle: the FINAL audit row (PLACE → order; SKIP →
    // decision) records the elapsed ms. Read once at entry; helper closes over t0.
    const t0 = performance.now();
    const elapsed = (): number => performance.now() - t0;
    const sessionRefusedP1 = (symbol: string, reason: string): void => {
      try {
        sessionRefusedP1Once(db, now(), symbol, reason);
      } catch {
        /* an alert write must not change the response */
      }
    };
    const log = getLogger();
    const metrics = getMetrics();

    let body: unknown;
    try {
      body = await req.json();
    } catch {
      trace.mark("webhook.parsed", { error: "invalid_json" });
      trace.setOutcome("ERROR", "invalid_json");
      auditRepo.append(db, "error", null, null, "invalid_json", elapsed());
      log.warn("webhook_invalid_json", {});
      metrics.incError();
      return Response.json({ ok: false, error: "invalid_json" }, { status: 400 });
    }

    // J.1 — validate the OPTIONAL strategyId BEFORE doing any other work. A malformed
    // value is a configuration error: we 400 with a clean reason and do NOT consume the
    // idempotency key (so re-firing the corrected alert later still works).
    const rawStrategyId = (body && typeof body === "object")
      ? (body as Record<string, unknown>).strategyId
      : undefined;
    const sidParse = parseStrategyId(rawStrategyId);
    if (sidParse.kind === "invalid") {
      trace.mark("webhook.parsed", { error: "invalid_strategy_id" });
      trace.setOutcome("ERROR", "invalid_strategy_id");
      auditRepo.append(db, "error", null, null, "invalid_strategy_id", elapsed());
      log.warn("webhook_invalid_strategy_id", {});
      metrics.incError();
      return Response.json({ ok: false, error: "invalid_strategy_id" }, { status: 400 });
    }
    const strategyId: string | null = sidParse.kind === "ok" ? sidParse.value : null;

    const signal = parseSignal(body, strategyId);
    const fired = parseFiredAt((body as Record<string, unknown> | null)?.firedAt);
    trace.mark("webhook.parsed", {
      symbol: clip(signal.symbol),
      action: clip(signal.action),
      // Batch B: BUY opens a LONG, SELL opens a SHORT (anything else is rejected by decide()).
      side: signal.action === "BUY" ? "LONG" : signal.action === "SELL" ? "SHORT" : null,
      barTime: clip(signal.barTime),
      strategyId,
      firedAt: fired.value,
      ...(fired.invalid ? { firedAtInvalid: true } : {}),
    });
    if (fired.ms !== undefined) {
      const lagUs = trace.startUs - fired.ms * 1000;
      if (Number.isFinite(lagUs) && Math.abs(lagUs) <= TV_DELIVERY_MAX_ABS_US) trace.measure("tv.delivery", lagUs);
    }
    // Audit payload with the shared secret redacted (computed once, reused below).
    const auditPayload = redactedAuditPayload(body);
    auditRepo.append(db, "webhook", auditPayload, null, null);
    trace.mark("audit.written");
    log.info("webhook_in", { symbol: signal.symbol, barTime: signal.barTime });

    // Idempotency gate (§7 step 3) — the one STATEFUL step, kept out of the pure engine.
    // Key = symbol+action+barTime, with the NORMALISED action (BUY and SELL on the same bar are
    // distinct keys; "sell" and "SELL" are the same key). Atomic INSERT OR IGNORE; a duplicate short-circuits
    // here WITHOUT calling decide() or the broker.
    const idemKey = `${signal.symbol}:${signal.action}:${signal.barTime}`;
    const claimed = idempotencyRepo.tryInsert(db, idemKey);
    trace.mark("idempotency.claimed", { duplicate: !claimed });
    if (!claimed) {
      trace.setOutcome("SKIP", "duplicate");
      auditRepo.append(db, "decision", auditPayload, "SKIP", "duplicate", elapsed());
      metrics.incWebhook("duplicate");
      log.info("webhook_decision", { symbol: signal.symbol, reason: "duplicate" });
      return Response.json({ ok: true, decision: "SKIP", reason: "duplicate" });
    }

    // Session gate (Task 1.5) — a webhook-level gate like idempotency, NOT a pure-engine
    // SkipReason. Without a valid daily SmartAPI session there is no JWT to authorise an
    // order and no feed token for LTP, so we refuse BEFORE calling decide(). The morning
    // POST /api/session establishes it.
    const hasSession = angelSessionRepo.get(db) !== undefined;
    trace.mark("session.gate", { ok: hasSession });
    if (!hasSession) {
      sessionRefusedP1(signal.symbol, "no_session");
      trace.setOutcome("SKIP", "no_session");
      auditRepo.append(db, "decision", auditPayload, "SKIP", "no_session", elapsed());
      metrics.incWebhook("no_session");
      log.info("webhook_decision", { symbol: signal.symbol, reason: "no_session" });
      return Response.json({ ok: true, decision: "SKIP", reason: "no_session" });
    }

    // Settings (single row id=1). A missing row is a misconfiguration, not a skip.
    let settings;
    try {
      settings = settingsRepo.get(db);
    } catch {
      trace.setOutcome("ERROR", "settings_missing");
      auditRepo.append(db, "error", null, null, "settings_missing", elapsed());
      metrics.incError();
      log.error("webhook_settings_missing", {});
      return Response.json({ ok: false, error: "settings_missing" }, { status: 500 });
    }

    const symbolConfig = symbolsRepo.get(db, signal.symbol);
    const nowDate = now();

    // LTP from the warm in-memory feed. If the symbol is unknown / the feed is cold,
    // getLtp throws — we must NOT fabricate a price that could pass the band guard, so
    // we pass NaN, which makes decide() fail safe to outside_price_band.
    let ltp: number;
    try {
      ltp = broker.getLtp(signal.symbol);
    } catch {
      ltp = NaN;
    }
    const market: MarketContext = { ltp, now: nowDate };

    // Real DayState: persisted fields from day_state (ensuring today's row exists), with
    // stoppedOutToday assembled from the day_lockout table.
    const today = nowDate.toISOString().slice(0, 10);
    const persistedDay = dayStateRepo.ensureToday(db, today);

    // J.2 — per-mode isolation. Resolve THIS symbol's routing lane and project the matching
    // counters into the DayState that `decide()` sees. For paper symbols the gauntlet reads
    // `paperRealizedPnl/paperDeployedCapital/paperHalted/paperTradesCount` and uses
    // `settings.paperTotalCapital` as the capital cap. For live symbols, the existing live
    // columns. The decision engine itself is UNCHANGED — only the caller (this webhook)
    // picks which counter pair to materialise.
    //
    // K.3 — resolve mode from the SAME settings + symbolConfig snapshot the engine sees,
    // not a fresh DB read. This guarantees the day-state lane and the intent's mode agree
    // even if global_paper_mode flips while the webhook is mid-flight. `decide()` itself
    // also derives mode from this snapshot and stamps it on OrderIntent.mode, which
    // RoutingBroker honours — so the gauntlet → broker handshake stays consistent.
    const symbolMode: "paper" | "live" =
      settings.globalPaperMode || symbolConfig?.paperMode === true ? "paper" : "live";
    const day: DayState = symbolMode === "paper"
      ? {
          ...persistedDay,
          realizedPnl: persistedDay.paperRealizedPnl,
          deployedCapital: persistedDay.paperDeployedCapital,
          tradesCount: persistedDay.paperTradesCount,
          halted: persistedDay.paperHalted,
          stoppedOutToday: lockoutRepo.listSymbols(db, today),
        }
      : {
          ...persistedDay,
          stoppedOutToday: lockoutRepo.listSymbols(db, today),
        };
    const effectiveSettings = symbolMode === "paper"
      ? { ...settings, totalCapital: settings.paperTotalCapital }
      : settings;

    // Active positions for the one-per-symbol + max-open gates: open AND pending. A pending
    // entry (placed, awaiting fill) must occupy its symbol so a second alert before the fill
    // cannot place a duplicate entry.
    const openPositions = positionsRepo.getActive(db);
    const ltpAgeUs = broker.getLtpAgeUs?.(signal.symbol);
    trace.mark("engine.inputs", { mode: symbolMode, ltp: Number.isFinite(ltp) ? ltp : null, ltpAgeUs: ltpAgeUs ?? null });
    if (ltpAgeUs !== undefined) trace.measure("ltp.tick_age", ltpAgeUs, { symbol: signal.symbol });

    // The engine stays pure: tracing brackets the call, never enters it.
    trace.mark("decide.start");
    const decision = decide(signal, market, symbolConfig, effectiveSettings, openPositions, day);
    trace.mark("decide.end", {
      decision: decision.type,
      reason: decision.type === "SKIP" ? decision.reason : null,
    });

    if (decision.type === "SKIP") {
      trace.setOutcome("SKIP", decision.reason);
      auditRepo.append(db, "decision", auditPayload, "SKIP", decision.reason, elapsed());
      metrics.incWebhook(decision.reason);
      log.info("webhook_decision", { symbol: signal.symbol, reason: decision.reason });
      return Response.json({ ok: true, decision: "SKIP", reason: decision.reason });
    }

    // R1 re-verify N1(a) — LIVE entries wait for a VERIFIED ordertag echo (the live canary flips
    // ORDERTAG_ECHO_VERIFIED): until then an ambiguous live order can neither be found reliably
    // nor proven absent. The paper lane is unaffected.
    if (deps.ordertagEcho?.required && !deps.ordertagEcho.verified && (decision.order.mode ?? "live") === "live") {
      const reason = "live_blocked_echo_unverified";
      trace.setOutcome("SKIP", reason);
      auditRepo.append(db, "decision", auditPayload, "SKIP", reason, elapsed());
      const day = istDateOf(now());
      const seenKey = `seen:live_blocked_echo_unverified:${day}`;
      if (!db.query<{ id: number }, [string]>("SELECT id FROM audit_log WHERE reason = ? LIMIT 1").get(seenKey)) {
        auditRepo.append(db, "decision", null, "SEEN", seenKey);
        auditRepo.append(db, "error", JSON.stringify({ symbol: signal.symbol }), "P1", "alert:P1:live_blocked_echo_unverified");
      }
      metrics.incWebhook(reason);
      log.warn("webhook_decision", { symbol: signal.symbol, reason });
      return Response.json({ ok: true, decision: "SKIP", reason });
    }

    // PLACE: write the (intermediate) decision row sans latency — the order row below is
    // the FINAL row of this lifecycle and carries the latency.
    auditRepo.append(db, "decision", auditPayload, decision.type, null);

    // PLACE: place the entry (BUY for a long, SELL for a short — order type per the order-type
    // policy) and record a `pending` position. The fill (and the
    // protective OCO placement that depends on its price) arrives later via the broker's
    // order-update stream → orderManager.handleOrderUpdate. We do NOT fake the fill here.
    if (deps.ensureLiveEntriesReady && (decision.order.mode ?? "live") === "live") {
      let reason: string | null = "tag_sequence_unverified";
      try {
        const r = await deps.ensureLiveEntriesReady();
        reason = r === true ? null : r === false ? "tag_sequence_unverified" : r.ready ? null : r.reason;
      } catch {
        reason = "tag_sequence_unverified";
      }
      if (reason !== null) {
        trace.setOutcome("ERROR", reason);
        auditRepo.append(db, "error", auditPayload, "REJECT", reason, elapsed());
        log.error("webhook_place_refused", { symbol: signal.symbol, reason });
        if (reason === "session_stale" || reason === "no_session") sessionRefusedP1(signal.symbol, reason);
        return Response.json({ ok: false, error: reason }, { status: 503 });
      }
    }
    let entryOrderId: string;
    try {
      ({ entryOrderId } = await orderManager.placeEntry(decision.order));
    } catch (e) {
      const message = e instanceof Error ? e.message : String(e);
      trace.setOutcome("ERROR", "place_failed");
      auditRepo.append(db, "error", null, null, `place_failed: ${message}`, elapsed());
      metrics.incError();
      log.error("webhook_place_failed", { symbol: signal.symbol, message });
      return Response.json({ ok: false, error: message }, { status: 500 });
    }
    auditRepo.append(
      db,
      "order",
      JSON.stringify({ ...decision.order, entryOrderId }),
      "PLACE",
      null,
      elapsed(),
    );
    trace.setOutcome("PLACE", null);
    metrics.incWebhook("placed");
    metrics.incOrderPlaced();
    log.info("webhook_decision", { symbol: signal.symbol, reason: "placed", entryOrderId });

    return Response.json({ ok: true, decision: "PLACE", entryOrderId });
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

      // Dashboard JSON API (symbols / settings / kill-switch / status / positions / log).
      const dash = await handleDashboardApi(req, pathname, { db, broker, now, tracer });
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
        if (!deps.sessionRest || !deps.totpProvider || !deps.sessionCredentials) {
          return Response.json({ ok: false, error: "session_not_configured" }, { status: 503 });
        }
        return handleSession({
          db,
          rest: deps.sessionRest,
          totpProvider: deps.totpProvider,
          credentials: deps.sessionCredentials,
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
      return Response.json({ ok: true, service: "bastrade", instance, ts: Date.now() });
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

  return { fetch, orderManager };
}
