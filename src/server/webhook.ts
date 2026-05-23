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
// Phase-0 persistence note: settings/symbol rows are read via small inline sqlite
// queries; Task 1.1 refactors these into typed repositories.

import type { Database } from "bun:sqlite";
import type { Broker } from "../broker/types.ts";
import { decide } from "../engine/decide.ts";
import { OrderManager } from "../execution/orderManager.ts";
import type {
  Signal,
  SymbolConfig,
  Settings,
  MarketContext,
  DayState,
  Product,
} from "../engine/types.ts";

export interface AppDeps {
  broker: Broker;
  db: Database;
}

export interface App {
  fetch: (req: Request) => Promise<Response>;
}

// ── Row shapes (snake_case from sqlite) ──────────────────────────────────────

interface SettingsRow {
  kill_switch: number;
  max_open_positions: number;
  max_daily_loss: number;
  total_capital: number;
  trading_start: string;
  trading_end: string;
  webhook_secret: string;
}

interface SymbolRow {
  symbol: string;
  enabled: number;
  product: string;
  qty: number;
  sl_pct: number;
  target_pct: number;
  band_lower_pct: number;
  band_upper_pct: number;
}

// ── Mappers (snake_case row → camelCase domain type) ─────────────────────────

function toSettings(row: SettingsRow): Settings {
  return {
    killSwitch: row.kill_switch === 1,
    maxOpenPositions: row.max_open_positions,
    maxDailyLoss: row.max_daily_loss,
    totalCapital: row.total_capital,
    tradingStart: row.trading_start,
    tradingEnd: row.trading_end,
    webhookSecret: row.webhook_secret,
  };
}

function toSymbolConfig(row: SymbolRow): SymbolConfig {
  return {
    symbol: row.symbol,
    enabled: row.enabled === 1,
    product: row.product as Product,
    qty: row.qty,
    slPct: row.sl_pct,
    targetPct: row.target_pct,
    bandLowerPct: row.band_lower_pct,
    bandUpperPct: row.band_upper_pct,
  };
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

function audit(
  db: Database,
  type: "webhook" | "decision" | "order" | "error",
  payload: string | null,
  decisionStr: string | null,
  reason: string | null,
): void {
  db.query(
    "INSERT INTO audit_log (ts, type, payload, decision, reason) VALUES (?, ?, ?, ?, ?)",
  ).run(new Date().toISOString(), type, payload, decisionStr, reason);
}

export function createApp(deps: AppDeps): App {
  const { broker, db } = deps;
  const orderManager = new OrderManager(broker, db);

  async function handleWebhook(req: Request): Promise<Response> {
    let body: unknown;
    try {
      body = await req.json();
    } catch {
      audit(db, "error", null, null, "invalid_json");
      return Response.json({ ok: false, error: "invalid_json" }, { status: 400 });
    }

    const signal = parseSignal(body);
    audit(db, "webhook", JSON.stringify(body), null, null);

    // Load config + settings via small inline queries (typed repos arrive in Task 1.1).
    const settingsRow = db
      .query<SettingsRow, []>("SELECT * FROM settings WHERE id = 1")
      .get();
    if (!settingsRow) {
      audit(db, "error", null, null, "settings_missing");
      return Response.json({ ok: false, error: "settings_missing" }, { status: 500 });
    }
    const settings = toSettings(settingsRow);

    const symbolRow = db
      .query<SymbolRow, [string]>("SELECT * FROM symbols WHERE symbol = ?")
      .get(signal.symbol);
    const symbolConfig: SymbolConfig | undefined = symbolRow
      ? toSymbolConfig(symbolRow)
      : undefined;

    // Phase-0 placeholders for inputs the skeleton decide() doesn't yet use.
    // Phase 1 (Task 1.2) wires these for the full gauntlet.
    let ltp = signal.price;
    try {
      ltp = broker.getLtp(signal.symbol);
    } catch {
      // Unknown symbol in the warm feed — fall back to the signal's reference price.
    }
    const market: MarketContext = { ltp, now: new Date() };
    const day: DayState = {
      date: new Date().toISOString().slice(0, 10),
      realizedPnl: 0,
      deployedCapital: 0,
      tradesCount: 0,
      halted: false,
      capitalConfirmed: true,
      stoppedOutToday: [],
    };

    const decision = decide(signal, market, symbolConfig, settings, [], day);
    audit(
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
    audit(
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
