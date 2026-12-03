// v2 Wave 2, Batch T0 — the TradingView alert CONTRACT (TDD: written before the template exists).
//
// The single source of truth for what the trader pastes into the TradingView alert dialog is
// `contracts/tv-alert.buy.json` (Condition 3) and `contracts/tv-alert.sell.json` (Condition 4).
// These tests pin both ends of that contract:
//
//   (a) Render each template exactly the way TradingView does — `{{time}}`/`{{timenow}}` as UTC
//       `yyyy-MM-ddTHH:mm:ssZ`, `{{close}}` as an UNQUOTED fixed-point decimal — and assert the
//       result is valid JSON (so TradingView sends `application/json`), that `parseSignal` maps it
//       to the right Signal, and that `decide()` returns PLACE for a seeded config, BUY and SELL.
//   (b) Snapshot the Pine side: every `alertcondition(... message=...)` / `alert("...")` in
//       `script.pine` is today PLAIN TEXT, and the webhook rejects it as `invalid_json`. This
//       pins the known gap (we do not edit the trader's Pine); the setup doc must tell the trader
//       to paste the template instead. If the Pine messages are ever changed to the JSON template,
//       this test fails on purpose — update it to assert the Pine messages ARE the template.
//   (c) `action` is case-insensitive on the wire; an unknown action ("CLOSE") is skipped bad_action;
//       EXIT on a v2 (entry-only) symbol is exit_not_enabled.
//   (d) Strategy order-fill alerts are never used: no `{{strategy.*}}` placeholder in the template.
//   (e) Trading rules v3 — `contracts/tv-alert.exit.json` (GO LONG / GO SHORT / EXIT): every template
//       carries `"exchange": "{{exchange}}"`; EXIT renders, parses and decides EXIT for an open v3
//       position; a delayed chart ({{exchange}} NSE_DLY) is refused delayed_data_alert.
//   (f) MCX M5 — ONE template set for every exchange (`{{exchange}}` renders MCX on an MCX chart; a
//       hard-coded exchange would hide a delayed MCX_DLY chart). `contracts/tv-alert.mcx-examples.json`
//       pins what TradingView sends from MCX (and NSE) charts and the config / idempotency key each one
//       is filed under; the setup doc carries the MCX section and the session-input note.
//
// HERMETIC: pure engine + in-process createApp + MockBroker + in-memory sqlite. No network.

import { describe, it, expect, beforeEach, afterEach } from "bun:test";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import type { Database } from "bun:sqlite";
import { decide } from "../../src/engine/decide.ts";
import { parseSignal, createApp } from "../../src/server/webhook.ts";
import { configKeyOf } from "../../src/market/alertExchange.ts";
import { openDb } from "../../src/store/db.ts";
import { MockBroker } from "../../src/broker/mock.ts";
import { angelSessionRepo, dayStateRepo, inboxRepo, symbolsRepo } from "../../src/store/repositories.ts";
import { Logger, setLogger, getLogger } from "../../src/observability/logger.ts";
import type { DayState, MarketContext, OpenPosition, Settings, SymbolConfig } from "../../src/engine/types.ts";
import {
  SECRET_PLACEHOLDER,
  extractPineAlertMessages,
  formatTvPrice,
  formatTvTime,
  loadTemplate,
  renderTvTemplate,
} from "../../scripts/tv-emulate.ts";
import { settledFetch } from "../helpers/settle.ts";

const ROOT = join(import.meta.dir, "..", "..");
const SECRET = "contract-secret";
const NOW = new Date("2026-05-23T04:30:00.000Z"); // 10:00 IST, inside trading hours
const BAR = new Date("2026-05-23T04:25:00.000Z"); // the 09:55 IST bar
const FIRED = new Date("2026-05-23T04:30:00.000Z");
const ACTIONS = ["BUY", "SELL"] as const;

const settings: Settings = {
  killSwitch: true,
  maxOpenPositions: 5,
  maxDailyLoss: 0,
  totalCapital: 10_000_000,
  tradingStart: "09:15",
  tradingEnd: "15:15",
  webhookSecret: SECRET,
  globalPaperMode: false,
  paperTotalCapital: 10_000_000,
};

const day: DayState = {
  date: "2026-05-23",
  realizedPnl: 0,
  deployedCapital: 0,
  tradesCount: 0,
  halted: false,
  capitalConfirmed: true,
  stoppedOutToday: [],
  paperRealizedPnl: 0,
  paperDeployedCapital: 0,
  paperTradesCount: 0,
  paperHalted: false,
};

function symbolConfig(symbol: string): SymbolConfig {
  return {
    symbol,
    enabled: true,
    product: "MIS",
    qty: 1,
    slPct: 1,
    targetPct: 2,
    bandLowerPct: 2,
    bandUpperPct: 2,
    allowLong: true,
    allowShort: true,
  };
}

function render(action: "BUY" | "SELL" | "EXIT", ticker: string, close: number, secret = SECRET, exchange?: string): string {
  return renderTvTemplate(loadTemplate(action), { ticker, close, time: BAR, timenow: FIRED, secret, ...(exchange ? { exchange } : {}) });
}

describe("TradingView placeholder formatting", () => {
  it("{{time}} / {{timenow}} render as UTC yyyy-MM-ddTHH:mm:ssZ (no millis)", () => {
    expect(formatTvTime(new Date("2026-05-23T04:25:00.000Z"))).toBe("2026-05-23T04:25:00Z");
    expect(formatTvTime(new Date("2026-05-23T04:25:07.999Z"))).toBe("2026-05-23T04:25:07Z");
    expect(formatTvTime(new Date("2026-01-02T03:04:05.000+05:30"))).toBe("2026-01-01T21:34:05Z");
  });

  it("{{close}} renders as a fixed-point decimal, never exponent notation", () => {
    expect(formatTvPrice(1245.25)).toBe("1245.25");
    expect(formatTvPrice(99.05)).toBe("99.05");
    expect(formatTvPrice(2500)).toBe("2500.00");
    expect(formatTvPrice(0.05)).toBe("0.05");
    expect(formatTvPrice(0.0000001, 7)).toBe("0.0000001");
    expect(() => formatTvPrice(Number.NaN)).toThrow();
  });

  it("unknown placeholders are left untouched (TradingView behaviour)", () => {
    expect(renderTvTemplate("{{ticker}} {{plot_0}}", { ticker: "SBIN", close: 1, time: BAR, timenow: FIRED })).toBe(
      "SBIN {{plot_0}}",
    );
  });
});

describe("(a) the template renders to valid JSON that parses into a Signal and PLACEs", () => {
  const EDGE: readonly [string, number][] = [
    ["RELIANCE", 1245.25],
    ["SBIN", 99.05],
    ["TCS", 2500],
    ["PENNY", 0.05],
  ];

  for (const action of ACTIONS) {
    it(`${action}: the raw template uses the agreed placeholders and quoting`, () => {
      const t = loadTemplate(action);
      expect(t).toContain(`"secret": "${SECRET_PLACEHOLDER}"`);
      expect(t).toContain(`"symbol": "{{ticker}}"`);
      expect(t).toMatch(/"price": \{\{close\}\}[,\n]/); // UNQUOTED
      expect(t).toContain(`"barTime": "{{time}}"`); // quoted
      expect(t).toContain(`"firedAt": "{{timenow}}"`); // quoted
      expect(t).toContain(`"exchange": "{{exchange}}"`); // v3 — a delayed chart (NSE_DLY) is refused
      expect(t).toContain(`"action": "${action}"`);
    });

    for (const [ticker, close] of EDGE) {
      it(`${action} ${ticker} @ ${close}: valid JSON → parseSignal → decide() = PLACE`, () => {
        const rendered = render(action, ticker, close);
        const body = JSON.parse(rendered) as Record<string, unknown>; // throws if TV would send text/plain
        expect(body.price).toBe(close); // the unquoted fixed-point number round-trips exactly
        expect(typeof body.price).toBe("number");

        const signal = parseSignal(body, typeof body.strategyId === "string" ? body.strategyId : null);
        expect(signal).toMatchObject({
          secret: SECRET,
          symbol: ticker,
          price: close,
          barTime: "2026-05-23T04:25:00Z",
          action,
          firedAt: "2026-05-23T04:30:00Z",
          exchange: "NSE",
        });

        const market: MarketContext = { ltp: close, now: NOW };
        const decision = decide(signal, market, symbolConfig(ticker), settings, [], day);
        expect(decision.type).toBe("PLACE");
        if (decision.type === "PLACE") {
          expect(decision.order.side).toBe(action);
          expect(decision.order.symbol).toBe(ticker);
        }
      });
    }
  }

  it("BUY and SELL templates differ ONLY in the action value", () => {
    const buy = loadTemplate("BUY");
    const sell = loadTemplate("SELL");
    expect(sell).toBe(buy.replace(`"action": "BUY"`, `"action": "SELL"`));
  });

  it("an unedited template (secret placeholder still in it) is skipped bad_secret, never traded", () => {
    const body = JSON.parse(
      renderTvTemplate(loadTemplate("BUY"), { ticker: "SBIN", close: 99.05, time: BAR, timenow: FIRED }),
    ) as Record<string, unknown>;
    expect(body.secret).toBe(SECRET_PLACEHOLDER);
    const d = decide(parseSignal(body, null), { ltp: 99.05, now: NOW }, symbolConfig("SBIN"), settings, [], day);
    expect(d).toEqual({ type: "SKIP", reason: "bad_secret" });
  });
});

describe("(e) v3 — the EXIT template and {{exchange}}", () => {
  const v3Config = (symbol: string): SymbolConfig => ({ ...symbolConfig(symbol), signalMode: "v3_long_short_exit" });
  const openLong = (symbol: string): OpenPosition => ({
    id: 1, symbol, qty: 1, entryPrice: 100, slPrice: 70, targetPrice: 0, product: "MIS", openedAt: new Date("2026-05-23T04:00:00Z"),
    side: "LONG", strategyId: "kk-v9", signalBarTime: "2026-05-23T03:55:00Z",
  });

  it("the EXIT template uses the agreed placeholders and differs from BUY only in the action value", () => {
    const t = loadTemplate("EXIT");
    expect(t).toContain(`"action": "EXIT"`);
    expect(t).toContain(`"exchange": "{{exchange}}"`);
    expect(t).toBe(loadTemplate("BUY").replace(`"action": "BUY"`, `"action": "EXIT"`));
  });

  it("EXIT renders to valid JSON → parseSignal → decide() = EXIT for the open v3 position", () => {
    const body = JSON.parse(render("EXIT", "SBIN", 99.05)) as Record<string, unknown>;
    const signal = parseSignal(body, body.strategyId as string);
    expect(signal).toMatchObject({ action: "EXIT", exchange: "NSE", barTime: "2026-05-23T04:25:00Z", strategyId: "kk-v9" });
    const d = decide(signal, { ltp: 99.05, now: NOW }, v3Config("SBIN"), settings, [openLong("SBIN")], day);
    expect(d).toEqual({ type: "EXIT", close: { positionId: 1, symbol: "SBIN", side: "LONG" } });
  });

  it("a delayed chart ({{exchange}} = NSE_DLY): an entry is refused; an EXIT still closes (review: closing reduces risk)", () => {
    for (const action of ["BUY", "SELL"] as const) {
      const body = JSON.parse(render(action, "SBIN", 99.05, SECRET, "NSE_DLY")) as Record<string, unknown>;
      const signal = parseSignal(body, body.strategyId as string);
      expect(signal.exchange).toBe("NSE_DLY");
      expect(decide(signal, { ltp: 99.05, now: NOW }, v3Config("SBIN"), settings, [], day)).toEqual({ type: "SKIP", reason: "delayed_data_alert" });
    }
    const exit = JSON.parse(render("EXIT", "SBIN", 99.05, SECRET, "NSE_DLY")) as Record<string, unknown>;
    expect(decide(parseSignal(exit, "kk-v9"), { ltp: 99.05, now: NOW }, v3Config("SBIN"), settings, [openLong("SBIN")], day).type).toBe("EXIT");
  });
});

// ── Through the real HTTP handler (createApp) ────────────────────────────────────────────────

function seed(db: Database): void {
  db.query(
    `INSERT INTO settings (id, kill_switch, max_open_positions, max_daily_loss, total_capital, trading_start, trading_end, webhook_secret, global_paper_mode)
     VALUES (1, 1, 5, 0, 10000000, '09:15', '15:15', ?, 0)`,
  ).run(SECRET);
  for (const symbol of ["RELIANCE", "SBIN"]) {
    symbolsRepo.upsert(db, { ...symbolConfig(symbol) });
  }
  dayStateRepo.ensureToday(db, "2026-05-23");
  dayStateRepo.update(db, "2026-05-23", { capitalConfirmed: true });
  angelSessionRepo.set(db, { jwtToken: "j", feedToken: "f", generatedAt: NOW.toISOString() });
}

describe("through createApp", () => {
  let db: Database;
  let broker: MockBroker;
  let fetch: (req: Request) => Promise<Response>;
  let prevLogger: ReturnType<typeof getLogger>;

  beforeEach(() => {
    db = openDb(":memory:");
    broker = new MockBroker();
    seed(db);
    broker.setLtp("RELIANCE", 1245.25);
    broker.setLtp("SBIN", 99.05);
    prevLogger = getLogger();
    setLogger(new Logger({ sink: { write: () => {} } }));
    fetch = settledFetch(createApp({ broker, db, now: () => NOW, auth: { password: "pw", sessionSecret: "s" } }), db);
  });
  afterEach(() => {
    setLogger(prevLogger);
    db.close();
  });

  async function post(body: string, contentType: string): Promise<{ status: number; json: Record<string, unknown> }> {
    const res = await fetch(
      new Request("http://localhost/webhook", { method: "POST", headers: { "content-type": contentType }, body }),
    );
    return { status: res.status, json: (await res.json()) as Record<string, unknown> };
  }

  for (const action of ACTIONS) {
    it(`${action}: the rendered template is PLACEd end to end`, async () => {
      const r = await post(render(action, "RELIANCE", 1245.25), "application/json; charset=utf-8");
      expect(r.status).toBe(200);
      expect(r.json.decision).toBe("PLACE");
      const entry = broker.getOrders().find((o) => o.id === r.json.entryOrderId);
      expect(entry?.side).toBe(action);
    });
  }

  describe("(b) the Pine side: script.pine's alert messages", () => {
    const pine = readFileSync(join(ROOT, "script.pine"), "utf8");
    const messages = extractPineAlertMessages(pine);

    it("extracts every alertcondition() message (4 named conditions in KK v9)", () => {
      const calls = pine.split("\n").filter((l) => /^\s*alertcondition\s*\(/.test(l)).length;
      expect(calls).toBe(4);
      expect(messages.length).toBe(calls);
      const titles = messages.map((m) => m.title);
      expect(titles.some((t) => t?.includes("Breakout Retest Confirmed"))).toBe(true); // Condition 3
      expect(titles.some((t) => t?.includes("Breakdown Retest Confirmed"))).toBe(true); // Condition 4
    });

    it("KNOWN GAP B1 (pinned): script.pine is a strategy(), so its alertcondition()s cannot raise alerts at all", () => {
      // TradingView ignores alertcondition() in a strategy script: Condition 3 / Condition 4 never
      // appear in the alert dialog. The alert source is being decided (setup doc banner). When the
      // trader's script changes (an indicator() twin, or alert() calls), update this test.
      const code = pine
        .split("\n")
        .filter((l) => !/^\s*\/\//.test(l))
        .join("\n");
      expect(code).toMatch(/^\s*strategy\s*\(/m);
      expect(code).not.toMatch(/^\s*indicator\s*\(/m);
      expect(messages.filter((m) => m.kind === "alertcondition").length).toBeGreaterThan(0);
    });

    it("KNOWN GAP (pinned): every current Pine message is ALSO plain text → invalid_json, no order", async () => {
      for (const m of messages) {
        const rendered = renderTvTemplate(m.message, {
          ticker: "RELIANCE",
          close: 1245.25,
          time: BAR,
          timenow: FIRED,
          interval: "5",
        });
        expect(() => JSON.parse(rendered)).toThrow(); // TradingView would send text/plain
        const r = await post(rendered, "text/plain; charset=utf-8");
        expect(r.status).toBe(400);
        expect(r.json).toEqual({ ok: false, error: "invalid_json" });
      }
      expect(broker.getOrders()).toEqual([]);
    });

    it("the setup doc tells the trader to paste the template (verbatim) instead", () => {
      const doc = readFileSync(join(ROOT, "docs", "specs", "tradingview-alert-setup.md"), "utf8");
      expect(doc).toContain(loadTemplate("BUY").trim());
      expect(doc).toContain(loadTemplate("SELL").trim());
      expect(doc).toContain("Condition 3");
      expect(doc).toContain("Condition 4");
      expect(doc).toContain("https://bastrade.princem.si/webhook");
      expect(doc.toLowerCase()).toContain("once per bar close");
      expect(doc.toLowerCase()).toContain("order fills"); // the never-use-strategy-fills warning
      expect(doc).toContain(SECRET_PLACEHOLDER);
    });

    it("v3: the outdated PENDING alert-source banner is gone (the trader alerts from INDICATORS' alertcondition)", () => {
      const doc = readFileSync(join(ROOT, "docs", "specs", "tradingview-alert-setup.md"), "utf8");
      const head = doc.split("\n").slice(0, 12).join("\n");
      expect(head).not.toContain("PENDING");
      expect(doc).toMatch(/indicator/i);
      expect(doc).toContain("alertcondition");
    });

    it("v3: the setup doc gives the EXIT alert verbatim and stresses Once Per Bar Close", () => {
      const doc = readFileSync(join(ROOT, "docs", "specs", "tradingview-alert-setup.md"), "utf8");
      expect(doc).toContain(loadTemplate("EXIT").trim());
      expect(doc).toContain("**Once Per Bar Close**");
      expect(doc).toContain("NSE_DLY");
    });

    it("nits: the doc warns about secret characters and exact ticker matching", () => {
      const doc = readFileSync(join(ROOT, "docs", "specs", "tradingview-alert-setup.md"), "utf8");
      expect(doc).toMatch(/must not contain[^\n]*`"`[^\n]*`\\`/);
      expect(doc).toContain("M&M");
      expect(doc).toContain("M_M");
    });

    it("nit: no doc or example puts a secret / password inline on the command line", () => {
      for (const f of ["docs/specs/tradingview-alert-setup.md", "README.md", "scripts/tv-emulate.ts"]) {
        const text = readFileSync(join(ROOT, f), "utf8");
        expect(text).not.toMatch(/\b(TV_EMULATE_SECRET|CORE_DASHBOARD_PASSWORD|DASHBOARD_PASSWORD)=[^\s$]/);
      }
    });
  });

  describe("(c) action handling", () => {
    for (const [wire, side] of [
      ["buy", "BUY"],
      [" Sell ", "SELL"],
      ["sElL", "SELL"],
    ] as const) {
      it(`"${wire}" is accepted case-insensitively as ${side}`, async () => {
        const body = render("BUY", "SBIN", 99.05).replace(`"action": "BUY"`, `"action": "${wire}"`);
        expect(parseSignal(JSON.parse(body), null).action).toBe(side);
        const r = await post(body, "application/json; charset=utf-8");
        expect(r.json.decision).toBe("PLACE");
        expect(broker.getOrders()[0]?.side).toBe(side);
      });
    }

    it(`an unknown action ("CLOSE") is skipped bad_action, no order`, async () => {
      const body = render("BUY", "SBIN", 99.05).replace(`"action": "BUY"`, `"action": "CLOSE"`);
      const r = await post(body, "application/json; charset=utf-8");
      expect(r.status).toBe(200);
      expect(r.json).toMatchObject({ decision: "SKIP", reason: "bad_action" });
      expect(broker.getOrders()).toEqual([]);
    });

    it(`v3: the EXIT template on a v2 (entry-only) symbol is skipped exit_not_enabled, no order`, async () => {
      const r = await post(render("EXIT", "SBIN", 99.05), "application/json; charset=utf-8");
      expect(r.status).toBe(200);
      expect(r.json).toMatchObject({ decision: "SKIP", reason: "exit_not_enabled" });
      expect(broker.getOrders()).toEqual([]);
    });
  });
});

describe("(d) strategy order-fill alerts are never used", () => {
  it("the template contains no {{strategy.*}} placeholder", () => {
    for (const action of ACTIONS) expect(loadTemplate(action)).not.toContain("{{strategy.");
  });
});

describe("(f) MCX M5 — the same templates on an MCX chart; contracts/tv-alert.mcx-examples.json", () => {
  interface Example {
    chart: string;
    template: "buy" | "sell" | "exit";
    vars: { ticker: string; exchange: string; close: number; time: string; timenow: string };
    body: Record<string, unknown>;
    configKey: string;
    idempotencyKey: string;
  }
  const file = JSON.parse(readFileSync(join(ROOT, "contracts", "tv-alert.mcx-examples.json"), "utf8")) as { examples: Example[] };
  const actionOf = (t: Example["template"]) => t.toUpperCase() as "BUY" | "SELL" | "EXIT";
  const renderEx = (e: Example, secret?: string) =>
    renderTvTemplate(loadTemplate(actionOf(e.template)), { ticker: e.vars.ticker, exchange: e.vars.exchange, close: e.vars.close, time: new Date(e.vars.time), timenow: new Date(e.vars.timenow), ...(secret ? { secret } : {}) });

  it("every template keeps \"exchange\": \"{{exchange}}\" — never a fixed exchange (a delayed MCX_DLY chart must stay visible)", () => {
    for (const a of ["BUY", "SELL", "EXIT"] as const) {
      expect(loadTemplate(a)).toContain(`"exchange": "{{exchange}}"`);
      expect(loadTemplate(a)).not.toMatch(/"exchange": "(NSE|BSE|MCX)/);
    }
  });

  it("the examples cover MCX continuous, single-contract and delayed charts, and NSE equity / index futures", () => {
    const charts = file.examples.map((e) => `${e.vars.exchange}:${e.vars.ticker}`);
    for (const c of ["MCX:CRUDEOIL1!", "MCX:GOLDMF2027", "MCX_DLY:CRUDEOIL1!", "NSE:RELIANCE", "NSE:NIFTY1!"]) expect(charts).toContain(c);
    expect(new Set(file.examples.map((e) => e.template))).toEqual(new Set(["buy", "sell", "exit"]));
  });

  for (const e of file.examples) {
    it(`${e.chart} ${e.template}: renders to the pinned body, filed under ${e.configKey}`, () => {
      expect(JSON.parse(renderEx(e))).toEqual(e.body);
      const signal = parseSignal(e.body, e.body.strategyId as string);
      expect(configKeyOf(signal.symbol, signal.exchange)).toBe(e.configKey);
      expect(`${configKeyOf(signal.symbol, signal.exchange)}:${signal.action}:${signal.barTime}`).toBe(e.idempotencyKey);
    });
  }

  it("through createApp: each example is accepted (200) and stored under its config key and idempotency key", async () => {
    const db = openDb(":memory:");
    seed(db);
    const app = createApp({ broker: new MockBroker(), db, now: () => NOW, inbox: { autoStart: false }, auth: { password: "pw", sessionSecret: "s" } });
    const prev = getLogger();
    setLogger(new Logger({ sink: { write: () => {} } }));
    try {
      for (const e of file.examples) {
        const res = await app.fetch(new Request("http://localhost/webhook", { method: "POST", headers: { "content-type": "application/json; charset=utf-8" }, body: renderEx(e, SECRET) }));
        expect(res.status).toBe(200);
        const { id } = (await res.json()) as { id: number };
        expect(inboxRepo.get(db, id)).toMatchObject({ symbol: e.configKey, idemKey: e.idempotencyKey });
      }
    } finally {
      setLogger(prev);
      await app.worker.stop(1000);
      db.close();
    }
  });

  it("the setup doc has the MCX section: the dashboard row is MCX:<ticker>, the same three messages, and the session-input note", () => {
    const doc = readFileSync(join(ROOT, "docs", "specs", "tradingview-alert-setup.md"), "utf8");
    expect(doc).toContain("## MCX commodity futures");
    expect(doc).toContain("`MCX:CRUDEOIL1!`");
    expect(doc).toContain("MCX_DLY");
    expect(doc).toContain("invalid_exchange");
    expect(doc).toMatch(/Intraday Session/);
    expect(doc).toContain("0915-1500");
    expect(doc).not.toContain("These templates are for **NSE equity** (cash) charts.");
  });
});
