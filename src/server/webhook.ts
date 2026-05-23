// Webhook handler + app builder. The hot path: TradingView alert → decide() → order.
//
// createApp({ broker, db }) returns an object with a `fetch(req)` handler so both
// index.ts (production) and tests (MockBroker + in-memory sqlite) construct the app
// the same way. index.ts stays thin — all routing logic lives here.
//
// SKELETON (Task 0.6): only signal + settings + symbolConfig drive the decision today
// (decide's skeleton path). market/openPositions/day are reasonable placeholders that
// Phase 1 will fully wire (the full §7 gauntlet is Task 1.2). On a PLACE we place the
// MARKET BUY and — because a market order fills near-instantly — simulate the fill at
// the warm LTP, then place protective orders and persist the position.
//
// Persistence + row-mapping go through the typed repositories (Task 1.1).

import type { Database } from "bun:sqlite";
import type { Broker } from "../broker/types.ts";
import { decide } from "../engine/decide.ts";
import { OrderManager } from "../execution/orderManager.ts";
import { settingsRepo, symbolsRepo, auditRepo } from "../store/repositories.ts";
import type { Signal, MarketContext, DayState } from "../engine/types.ts";

export interface AppDeps {
  broker: Broker;
  db: Database;
  /**
   * Injected clock. Defaults to `() => new Date()` in production; tests pin it so the
   * IST trading-hours gate (and the dated day_state/lockout lookups) are deterministic.
   */
  now?: () => Date;
}

export interface App {
  fetch: (req: Request) => Promise<Response>;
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
    auditRepo.append(db, "webhook", JSON.stringify(body), null, null);

    // Settings (single row id=1). A missing row is a misconfiguration, not a skip.
    let settings;
    try {
      settings = settingsRepo.get(db);
    } catch {
      auditRepo.append(db, "error", null, null, "settings_missing");
      return Response.json({ ok: false, error: "settings_missing" }, { status: 500 });
    }

    const symbolConfig = symbolsRepo.get(db, signal.symbol);

    // Phase-0 placeholders for inputs the skeleton decide() doesn't yet use.
    // Task 1.3 wires these (DayState, openPositions, idempotency) for the full gauntlet.
    let ltp = signal.price;
    try {
      ltp = broker.getLtp(signal.symbol);
    } catch {
      // Unknown symbol in the warm feed — fall back to the signal's reference price.
    }
    const nowDate = now();
    const market: MarketContext = { ltp, now: nowDate };
    const day: DayState = {
      date: nowDate.toISOString().slice(0, 10),
      realizedPnl: 0,
      deployedCapital: 0,
      tradesCount: 0,
      halted: false,
      capitalConfirmed: true,
      stoppedOutToday: [],
    };

    const decision = decide(signal, market, symbolConfig, settings, [], day);
    auditRepo.append(
      db,
      "decision",
      JSON.stringify(body),
      decision.type,
      decision.type === "SKIP" ? decision.reason : null,
    );

    if (decision.type === "SKIP") {
      return Response.json({ ok: true, decision: "SKIP", reason: decision.reason });
    }

    // PLACE: market order fills near-instantly → place protective OCO + persist.
    const { entryOrderId, context } = await orderManager.placeEntry(decision.order);
    // TODO(Task 1.x): SKELETON PLACEHOLDER — a MARKET order's real fill price is NOT the
    // LTP. The gap between the warm LTP and the actual execution price is slippage
    // (see design-spec §11 backtesting, §15 risks). When the real async fill confirmation
    // arrives from the broker, onEntryFilled MUST be driven by the broker's actual fill
    // price, not market.ltp — otherwise SL/target levels (and PnL) are computed off a
    // fictional price.
    const fillPrice = market.ltp; // skeleton: assume fill at the warm LTP.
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

    return new Response("Not found", { status: 404 });
  }

  return { fetch };
}
