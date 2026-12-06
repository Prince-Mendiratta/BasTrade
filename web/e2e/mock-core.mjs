// A throwaway MOCK of the trading core's JSON API for the Playwright e2e run.
//
// It speaks the same shapes as the real core (src/server/*.ts) — login cookie,
// symbols with allowLong/allowShort + the sides route (400 on short + CNC),
// positions with side, side-split reports, traces, metrics, /health — from
// in-memory state. It never talks to Angel, never opens a database, and binds
// to 127.0.0.1 on the port given (E2E_CORE_PORT). Started and stopped by
// playwright.config.ts as a webServer.
//
//   node e2e/mock-core.mjs            (PORT from E2E_CORE_PORT, password from CORE_DASHBOARD_PASSWORD)

import { createServer } from "node:http";

const PORT = Number(process.env.E2E_CORE_PORT ?? "47614");
const PASSWORD = process.env.CORE_DASHBOARD_PASSWORD ?? "e2e-core-password";
const COOKIE = "bt_session=e2e-mock-session";

// Refuse the production ports outright (live dashboard, live core, unrelated service).
if ([80, 443, 3000, 8080, 8787].includes(PORT)) {
  console.error(`mock-core: refusing to bind production port ${PORT}`);
  process.exit(1);
}

const sym = (over) => ({
  enabled: true,
  product: "MIS",
  qty: 10,
  slPct: 1,
  targetPct: 2,
  bandLowerPct: 5,
  bandUpperPct: 5,
  paperMode: true,
  paperSlippageTicks: 1,
  allowLong: true,
  allowShort: false,
  ...over,
});

const state = {
  symbols: [
    sym({ symbol: "E2EMIS" }),
    sym({ symbol: "E2ECNC", product: "CNC" }),
    sym({ symbol: "E2ELIVE", paperMode: false, allowShort: true }),
  ],
};

const now = Date.now();
const iso = (ms) => new Date(ms).toISOString();
const START_US = (now - 60_000) * 1000;

const TRACE_PLACED = {
  traceId: "01JE2ETRACEPLACED0000000001",
  receivedAt: iso(now - 60_000),
  symbol: "SBIN",
  action: "SELL",
  strategyId: null,
  outcome: { status: 200, decision: "PLACE", reason: null },
  durationsUs: {
    handler: 1_840,
    decide: 42,
    broker: 118_000,
    tvDelivery: 870_000,
    ltpAge: 310_000,
    toFill: 246_000,
    fillToProtected: 182_000,
  },
  position: { stage: "position.opened", attrs: { side: "SHORT" } },
  eventCount: 9,
};

const TRACE_SKIPPED = {
  traceId: "01JE2ETRACESKIPPED000000002",
  receivedAt: iso(now - 120_000),
  symbol: "E2EMIS",
  action: "BUY",
  strategyId: "kk-v9",
  outcome: { status: 200, decision: "SKIP", reason: "stopped_out_today" },
  durationsUs: { handler: 910, decide: 31, broker: null, tvDelivery: 640_000, ltpAge: null, toFill: null, fillToProtected: null },
  position: null,
  eventCount: 6,
};

const ev = (seq, stage, sinceStartUs, durUs, attrs) => ({
  seq,
  stage,
  tsUs: START_US + sinceStartUs,
  at: iso((START_US + sinceStartUs) / 1000),
  durUs,
  sinceStartUs,
  sincePrevUs: 0,
  attrs,
});

const TIMELINE_PLACED = {
  traceId: TRACE_PLACED.traceId,
  startedAt: iso(START_US / 1000),
  startUs: START_US,
  totalUs: 610_000,
  events: [
    ev(1, "webhook.received", 0, null, null),
    ev(2, "tv.delivery", 30, 870_000, { barTime: "2026-11-28T04:00:00Z" }),
    ev(3, "webhook.parsed", 180, 180, { symbol: "SBIN", action: "SELL" }),
    ev(4, "ltp.tick_age", 260, 310_000, null),
    ev(5, "decide.end", 330, 42, { decision: "PLACE", side: "SHORT" }),
    ev(6, "broker.ack", 118_400, 118_000, { orderId: "E2E-1" }),
    ev(7, "webhook.response", 118_600, 200, { status: 200, decision: "PLACE" }),
    ev(8, "order.update", 364_400, null, { leg: "entry", status: "FILLED" }),
    ev(9, "protect.sl.ack", 546_400, 182_000, { orderId: "E2E-2" }),
  ],
  audit: [{ id: 1, ts: iso(now - 60_000), type: "webhook", payload: null, decision: "PLACE", reason: null }],
  position: {
    id: 1,
    symbol: "SBIN",
    side: "SHORT",
    qty: 5,
    product: "MIS",
    status: "open",
    mode: "paper",
    strategy_id: null,
    entry_price: 800,
    sl_price: 808,
    target_price: 784,
    opened_at: iso(now - 59_000),
    closed_at: null,
    exit_reason: null,
    pnl: null,
  },
};

const STAGES = {
  "tv.delivery": { count: 12, p50: 820_000, p95: 1_400_000, p99: 1_900_000, max: 2_100_000 },
  "webhook.parsed": { count: 12, p50: 170, p95: 260, p99: 300, max: 320 },
  "decide.end": { count: 12, p50: 40, p95: 61, p99: 77, max: 80 },
  "broker.ack": { count: 7, p50: 115_000, p95: 190_000, p99: 240_000, max: 250_000 },
  "webhook.total": { count: 12, p50: 1_800, p95: 2_600, p99: 3_100, max: 3_300 },
  "protect.sl.ack": { count: 7, p50: 180_000, p95: 260_000, p99: 300_000, max: 310_000 },
};

const ROW = (over) => ({
  symbol: "SBIN",
  strategyId: null,
  mode: "paper",
  side: "LONG",
  trades: 6,
  wins: 4,
  losses: 2,
  winRate: 4 / 6,
  grossPnl: 1_250,
  netPnl: 1_250,
  avgWin: 450,
  avgLoss: -275,
  maxDrawdown: 400,
  avgTimeInTradeSec: 2_400,
  exposureRupees: 48_000,
  ...over,
});

function bySide(rows) {
  const acc = (pick) => {
    const sel = rows.filter(pick);
    const trades = sel.reduce((a, r) => a + r.trades, 0);
    const wins = sel.reduce((a, r) => a + r.wins, 0);
    return {
      trades,
      wins,
      losses: sel.reduce((a, r) => a + r.losses, 0),
      winRate: trades > 0 ? wins / trades : 0,
      grossPnl: sel.reduce((a, r) => a + r.grossPnl, 0),
      netPnl: sel.reduce((a, r) => a + r.netPnl, 0),
    };
  };
  return { long: acc((r) => r.side === "LONG"), short: acc((r) => r.side === "SHORT"), total: acc(() => true) };
}

const json = (res, status, body, headers = {}) => {
  res.writeHead(status, { "content-type": "application/json", ...headers });
  res.end(JSON.stringify(body));
};

async function readJson(req) {
  let raw = "";
  for await (const chunk of req) raw += chunk;
  try {
    return raw ? JSON.parse(raw) : {};
  } catch {
    return null;
  }
}

const server = createServer(async (req, res) => {
  const url = new URL(req.url ?? "/", `http://127.0.0.1:${PORT}`);
  const path = url.pathname;
  const method = req.method ?? "GET";

  if (path === "/health") return json(res, 200, { ok: true, service: "bastrade", instance: "e2e-mock", ts: Date.now() });

  if (path === "/api/login" && method === "POST") {
    const body = await readJson(req);
    if (!body || body.password !== PASSWORD) return json(res, 401, { ok: false, error: "bad_password" });
    return json(res, 200, { ok: true }, { "set-cookie": `${COOKIE}; Path=/; HttpOnly` });
  }

  if (!path.startsWith("/api/")) return json(res, 404, { ok: false, error: "not_found" });
  if (!(req.headers.cookie ?? "").includes(COOKIE)) return json(res, 401, { ok: false, error: "unauthorized" });

  if (path === "/api/status") {
    return json(res, 200, {
      sessionValid: true,
      capitalConfirmed: true,
      killSwitch: true,
      openPositions: 2,
      realizedPnl: 0,
      maxDailyLoss: 5_000,
      totalCapital: 500_000,
      paperTotalCapital: 500_000,
      deployedCapital: 7_000,
      tradesCount: 2,
      halted: false,
      marketOpen: true,
      nowIst: "10:15",
      date: iso(now).slice(0, 10),
      stoppedOutToday: ["E2EMIS"],
      latencyP50: 2,
      latencyP95: 3,
      paperCapitalConfirmed: true,
      paperRealizedPnl: 150,
      paperTradesCount: 1,
      futMarginBudget: null,
    });
  }
  if (path === "/api/settings") {
    return json(res, 200, {
      settings: {
        killSwitch: true,
        maxOpenPositions: 5,
        maxDailyLoss: 5_000,
        totalCapital: 500_000,
        tradingStart: "09:15",
        tradingEnd: "15:15",
        globalPaperMode: true,
        paperTotalCapital: 500_000,
        webhookSecretSet: true,
      },
    });
  }
  if (path === "/api/symbols" && method === "GET") return json(res, 200, { symbols: state.symbols });

  const sides = path.match(/^\/api\/symbols\/([^/]+)\/sides$/);
  if (sides && method === "POST") {
    const symbol = decodeURIComponent(sides[1]);
    const cfg = state.symbols.find((s) => s.symbol === symbol);
    if (!cfg) return json(res, 404, { ok: false, error: "symbol_not_found" });
    const body = (await readJson(req)) ?? {};
    const allowLong = typeof body.allowLong === "boolean" ? body.allowLong : cfg.allowLong;
    const allowShort = typeof body.allowShort === "boolean" ? body.allowShort : cfg.allowShort;
    if (allowShort && cfg.product !== "MIS") {
      return json(res, 400, { ok: false, error: "allowShort requires product MIS (shorts are intraday only)" });
    }
    cfg.allowLong = allowLong;
    cfg.allowShort = allowShort;
    return json(res, 200, { ok: true, symbol, allowLong, allowShort });
  }
  const toggle = path.match(/^\/api\/symbols\/([^/]+)\/(enabled|mode)$/);
  if (toggle && method === "POST") return json(res, 200, { ok: true, symbol: decodeURIComponent(toggle[1]) });

  if (path === "/api/positions") {
    return json(res, 200, {
      active: [
        { symbol: "SBIN", qty: 5, entryPrice: 800, slPrice: 808, targetPrice: 784, product: "MIS", openedAt: iso(now - 59_000), side: "SHORT" },
        { symbol: "INFY", qty: 2, entryPrice: 1_500, slPrice: 1_485, targetPrice: 1_530, product: "CNC", openedAt: iso(now - 3_600_000), side: "LONG" },
      ],
      closed: [
        { id: 7, symbol: "TATASTEEL", qty: 20, product: "MIS", entryPrice: 150, exitReason: "target", pnl: 60, openedAt: iso(now - 7_200_000), closedAt: iso(now - 5_400_000), side: "SHORT" },
        { id: 6, symbol: "E2EMIS", qty: 10, product: "MIS", entryPrice: 200, exitReason: "stop_loss", pnl: -20, openedAt: iso(now - 9_000_000), closedAt: iso(now - 8_000_000), side: "LONG" },
      ],
    });
  }
  if (path === "/api/log") return json(res, 200, { entries: [] });
  // Simple-UX — the alert inbox (Today's latest alerts, Trades → Alerts) and the futures settings.
  if (path === "/api/inbox") {
    return json(res, 200, {
      counts: { done: 2 },
      worker: { started: true, inFlight: 0 },
      rows: [
        { id: 2, receivedAt: iso(now - 60_000), symbol: "E2EMIS", action: "BUY", price: 200, strategyId: null, state: "done", decision: "SKIP", reason: "stopped_out_today", mode: null, heldReason: null },
        { id: 1, receivedAt: iso(now - 600_000), symbol: "RELIANCE", action: "BUY", price: 2500, strategyId: "kk-v9", state: "done", decision: "PLACE", reason: null, mode: "paper", heldReason: null },
      ],
    });
  }
  if (path === "/api/futures-settings" && method === "GET") {
    return json(res, 200, { settings: { futLeverageCap: 5, maxRiskPerTrade: 7000, futLastEntry: "15:00", futExpiryCutoff: "14:30" } });
  }

  if (path === "/api/reports/strategy") {
    const side = (url.searchParams.get("side") ?? "").toUpperCase();
    let rows = [ROW({}), ROW({ side: "SHORT", trades: 3, wins: 1, losses: 2, winRate: 1 / 3, grossPnl: -180, netPnl: -180 })];
    if (side === "LONG" || side === "SHORT") rows = rows.filter((r) => r.side === side);
    if (url.searchParams.get("format") === "csv") {
      res.writeHead(200, { "content-type": "text/csv; charset=utf-8" });
      return res.end(`symbol,side,trades\r\n${rows.map((r) => `${r.symbol},${r.side},${r.trades}`).join("\r\n")}\r\n`);
    }
    return json(res, 200, { rows, bySide: bySide(rows) });
  }
  if (path === "/api/reports/system") {
    if (url.searchParams.get("format") === "csv") {
      res.writeHead(200, { "content-type": "text/csv; charset=utf-8" });
      return res.end("metric,value\r\n");
    }
    return json(res, 200, {
      range: { from: iso(now - 7 * 86_400_000).slice(0, 10), to: iso(now).slice(0, 10) },
      filters: {},
      webhooks: { total: 12, byReason: { placed: 7, stopped_out_today: 5 } },
      orders: { placed: { paper: 7, live: 0 }, errors: 0 },
      latency: { p50: 2, p95: 3, samples: 12 },
      reconnects: { ltpFeed: 0, orderUpdates: 0 },
      halts: { paperHaltMinutes: 0, liveHaltMinutes: 0 },
      sessionDowntimeMinutes: 0,
      openPositionsSnapshot: { paper: 2, live: 0 },
      notes: [],
    });
  }

  if (path === "/api/traces") return json(res, 200, { traces: [TRACE_PLACED, TRACE_SKIPPED] });
  if (path.startsWith("/api/traces/")) {
    const id = decodeURIComponent(path.slice("/api/traces/".length));
    if (id === TRACE_PLACED.traceId) return json(res, 200, TIMELINE_PLACED);
    if (id === TRACE_SKIPPED.traceId) {
      return json(res, 200, {
        ...TIMELINE_PLACED,
        traceId: id,
        events: TIMELINE_PLACED.events.slice(0, 5).map((e) => (e.stage === "decide.end" ? { ...e, attrs: { decision: "SKIP", reason: "stopped_out_today" } } : e)),
        position: null,
        audit: [],
        totalUs: 330,
      });
    }
    return json(res, 404, { ok: false, error: "trace_not_found" });
  }
  if (path === "/api/metrics") {
    const windowSec = Number(url.searchParams.get("window") ?? "86400");
    // A shorter window sees fewer alerts — makes the window switch visible.
    const scale = windowSec <= 3_600 ? 0.25 : windowSec >= 604_800 ? 4 : 1;
    const stages = Object.fromEntries(
      Object.entries(STAGES).map(([k, v]) => [k, { ...v, count: Math.max(1, Math.round(v.count * scale)) }]),
    );
    return json(res, 200, {
      webhooks_total: 12,
      traces: {
        window_sec: windowSec,
        include: { system: false, rejected: false },
        rows: 64,
        truncated: false,
        stages,
        recorder: { buffered: 0, dropped: 0, flushed: 64, flushErrors: 0, badEvents: 0 },
      },
      clock: {
        checkedAt: iso(now - 600_000),
        source: "chrony",
        ntpEnabled: true,
        ntpSynchronized: true,
        offsetUs: -240,
        error: null,
        driftUs: 6_200,
      },
    });
  }

  return json(res, 404, { ok: false, error: "not_found" });
});

server.listen(PORT, "127.0.0.1", () => {
  console.log(`mock-core listening on http://127.0.0.1:${PORT}`);
});
