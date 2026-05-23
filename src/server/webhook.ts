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
// Fill-price note (still a placeholder): a MARKET order's real fill price is NOT the
// LTP. onEntryFilled is driven by the warm LTP here; the real async fill confirmation
// from the broker is a later task. The gap is slippage (design-spec §11, §15).

import type { Database } from "bun:sqlite";
import type { Broker } from "../broker/types.ts";
import type { SmartApiRest } from "../broker/smartApiRest.ts";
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
import type { Signal, MarketContext, DayState } from "../engine/types.ts";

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
}

export interface App {
  fetch: (req: Request) => Promise<Response>;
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

/** Best-effort parse of the alert body into a Signal. Fields default to safe blanks. */
function parseSignal(body: unknown): Signal {
  const b = (body ?? {}) as Record<string, unknown>;
  return {
    secret: typeof b.secret === "string" ? b.secret : "",
    symbol: typeof b.symbol === "string" ? b.symbol : "",
    price: typeof b.price === "number" ? b.price : Number(b.price ?? 0),
    barTime: typeof b.barTime === "string" ? b.barTime : String(b.barTime ?? ""),
    // decide() validates this; cast keeps the wire value (e.g. "SELL") for the gate.
    action: b.action as "BUY",
  };
}

export function createApp(deps: AppDeps): App {
  const { broker, db } = deps;
  const now = deps.now ?? (() => new Date());
  const orderManager = new OrderManager(broker, db);

  async function handleWebhook(req: Request): Promise<Response> {
    let body: unknown;
    try {
      body = await req.json();
    } catch {
      auditRepo.append(db, "error", null, null, "invalid_json");
      return Response.json({ ok: false, error: "invalid_json" }, { status: 400 });
    }

    const signal = parseSignal(body);
    // Audit payload with the shared secret redacted (computed once, reused below).
    const auditPayload = redactedAuditPayload(body);
    auditRepo.append(db, "webhook", auditPayload, null, null);

    // Idempotency gate (§7 step 3) — the one STATEFUL step, kept out of the pure engine.
    // Key = symbol+action+barTime. Atomic INSERT OR IGNORE; a duplicate short-circuits
    // here WITHOUT calling decide() or the broker.
    const idemKey = `${signal.symbol}:${signal.action}:${signal.barTime}`;
    if (!idempotencyRepo.tryInsert(db, idemKey)) {
      auditRepo.append(db, "decision", auditPayload, "SKIP", "duplicate");
      return Response.json({ ok: true, decision: "SKIP", reason: "duplicate" });
    }

    // Session gate (Task 1.5) — a webhook-level gate like idempotency, NOT a pure-engine
    // SkipReason. Without a valid daily SmartAPI session there is no JWT to authorise an
    // order and no feed token for LTP, so we refuse BEFORE calling decide(). The morning
    // POST /api/session establishes it.
    if (!angelSessionRepo.get(db)) {
      auditRepo.append(db, "decision", auditPayload, "SKIP", "no_session");
      return Response.json({ ok: true, decision: "SKIP", reason: "no_session" });
    }

    // Settings (single row id=1). A missing row is a misconfiguration, not a skip.
    let settings;
    try {
      settings = settingsRepo.get(db);
    } catch {
      auditRepo.append(db, "error", null, null, "settings_missing");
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
    const day: DayState = {
      ...persistedDay,
      stoppedOutToday: lockoutRepo.listSymbols(db, today),
    };

    // Real open positions from the store.
    const openPositions = positionsRepo.getOpen(db);

    const decision = decide(signal, market, symbolConfig, settings, openPositions, day);
    auditRepo.append(
      db,
      "decision",
      auditPayload,
      decision.type,
      decision.type === "SKIP" ? decision.reason : null,
    );

    if (decision.type === "SKIP") {
      return Response.json({ ok: true, decision: "SKIP", reason: decision.reason });
    }

    // PLACE: market order fills near-instantly → place protective OCO + persist.
    const { entryOrderId, context } = await orderManager.placeEntry(decision.order);
    // TODO(later task): drive onEntryFilled from the broker's ACTUAL async fill price,
    // not the warm LTP (see the fill-price note at the top of this file).
    const fillPrice = market.ltp; // placeholder: assume fill at the warm LTP.
    await orderManager.onEntryFilled(context, fillPrice);
    auditRepo.append(
      db,
      "order",
      JSON.stringify({ ...decision.order, entryOrderId, fillPrice }),
      "PLACE",
      null,
    );

    return Response.json({ ok: true, decision: "PLACE", entryOrderId });
  }

  async function fetch(req: Request): Promise<Response> {
    const { pathname } = new URL(req.url);

    if (pathname === "/health") {
      return Response.json({ ok: true, service: "bastrade", ts: Date.now() });
    }

    if (pathname === "/webhook" && req.method === "POST") {
      return handleWebhook(req);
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
      });
    }

    return new Response("Not found", { status: 404 });
  }

  return { fetch };
}
