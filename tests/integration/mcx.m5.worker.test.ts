// MCX M5 — the alert WORKER for MCX (03 §3.7–§3.8, §4 M5). Through the real webhook + worker
// (createApp, settledFetch), MockBroker, in-memory sqlite. Written BEFORE the code.
//
//   • an MCX alert reaches its MCX:<ticker> row; with the gates shut (no mcxEnabled) it ends in a clean
//     SKIP segment_disabled — never an error, never an order;
//   • NO FALL-BACK: an MCX alert never reaches a bare row; a bare (or NSE) alert never reaches an MCX row,
//     even when its ticker is literally "MCX:…"; a bare v3 EXIT never closes an MCX position (the
//     close's position match is by exchange);
//   • exchange NSE and an absent exchange are decided EXACTLY as before (same row, key, order);
//   • the calendar gate is the SYMBOL's segment, after the config lookup: an MCX alert on an
//     evening-only day (an NSE holiday) is accepted; on an MCX holiday (an NSE trading day) it SKIPs
//     outside_hours, while the NSE alert of that day trades;
//   • with the gate opened through the worker's MCX settings seam (M7 wires the stored settings), an
//     MCX entry is decided on the MCX contract M3b's resolver picks (by roll window), priced by its
//     feed label "MCX:<token>", with the readiness check on that label;
//   • v3 EXIT / reversal on an MCX symbol: an MCX EXIT closes the MCX position (in the MCX evening,
//     up to M2's latestSquareOff); the close needs no entry gate.

import { afterEach, beforeEach, describe, expect, it, spyOn } from "bun:test";
import type { Database } from "bun:sqlite";
import { openDb } from "../../src/store/db.ts";
import { MockBroker } from "../../src/broker/mock.ts";
import { MarginCache } from "../../src/broker/marginCache.ts";
import { buildResolver, snapshotOf, type ScripMasterRow } from "../../src/broker/instruments.ts";
import { createApp, type AppDeps } from "../../src/server/webhook.ts";
import { angelSessionRepo, auditRepo, dayStateRepo, futuresSettingsRepo, inboxRepo, settingsRepo, symbolsRepo } from "../../src/store/repositories.ts";
import type { McxSettings, SymbolConfig } from "../../src/engine/types.ts";
import { McxCalendar } from "../../src/util/mcxCalendar.ts";
import { settledFetch } from "../helpers/settle.ts";
import { NFO_ROWS } from "../helpers/nfo.ts";
import { insertMcxRow, loadMcxExcerpt } from "../helpers/mcx.ts";

const SECRET = "m5-worker";
const DATE = "2026-12-09"; // Wed: an NSE trading day; MCX US-winter (close 23:55, Angel's cut-off 23:40)
const EVENING_ONLY = "2026-12-18"; // Fri: an NSE holiday (test), MCX evening only from 17:00; CRUDEOIL Dec's expiry
const MCX_CLOSED = "2026-12-16"; // Wed: an NSE trading day, MCX closed all day (test)
const at = (date: string, hhmm: string) => new Date(`${date}T${hhmm}:00+05:30`);
const bar = (date: string, hhmm: string) => at(date, hhmm).toISOString().replace(/\.\d{3}Z$/, "Z");

/** M2's calendar with two declared test holidays inside the covered range. */
const CAL = new McxCalendar({
  extraHolidays: [
    { date: EVENING_ONLY, name: "test: evening only", morning: "closed", evening: "open", verified: true, source: "test" },
    { date: MCX_CLOSED, name: "test: MCX closed", morning: "closed", evening: "closed", verified: true, source: "test" },
  ],
});
/** The NSE calendar of the tests: weekdays minus the evening-only day (an NSE holiday). */
const nseTradingDay = (d: string) => {
  const wd = new Date(`${d}T00:00:00Z`).getUTCDay();
  return wd !== 0 && wd !== 6 && d !== EVENING_ONLY;
};

const ROWS = [...NFO_ROWS, ...(loadMcxExcerpt() as unknown as ScripMasterRow[])];
const RESOLVER = buildResolver(ROWS, ["NSE", "NFO", "MCX"]);
const CRUDE_DEC = "MCX:576264"; // CRUDEOIL18DEC26FUT (M3a's roll: from its expiry day, 18 Dec, the next month)
const CRUDE_JAN = "MCX:580377"; // CRUDEOIL19JAN27FUT

const MCX_SYM: SymbolConfig = {
  symbol: "MCX:CRUDEOIL1!", enabled: true, product: "MIS", qty: 0, slPct: 1, targetPct: 2, bandLowerPct: 1, bandUpperPct: 1,
  allowShort: true, kind: "FUT", underlying: "CRUDEOIL", lots: 1, exitMode: "pct", bandRef: "traded",
};
const RELIANCE: SymbolConfig = {
  symbol: "RELIANCE", enabled: true, product: "MIS", qty: 10, slPct: 1, targetPct: 2, bandLowerPct: 0, bandUpperPct: 50,
};

let db: Database;
let broker: MockBroker;
let clock: Date;
let mcxSettings: McxSettings;
let readiness: string[];
let ready: boolean;
const apps: ReturnType<typeof createApp>[] = [];

function seed(d: Database, date: string): void {
  settingsRepo.ensureDefault(d);
  settingsRepo.update(d, { killSwitch: true, webhookSecret: SECRET, totalCapital: 1_000_000, paperTotalCapital: 1_000_000, maxDailyLoss: 100_000, globalPaperMode: false, tradingStart: "09:15", tradingEnd: "15:15" });
  futuresSettingsRepo.update(d, { futLeverageCap: 5, maxRiskPerTrade: 60_000, riskBudgetMode: "daily", futLastEntry: "15:00", futExpiryCutoff: "14:30", futMarginMaxAgeS: 600 });
  dayStateRepo.ensureToday(d, date);
  dayStateRepo.update(d, date, { capitalConfirmed: true });
  angelSessionRepo.set(d, { jwtToken: "j", feedToken: "f", generatedAt: clock.toISOString() });
}

function app(over: Partial<AppDeps> = {}) {
  const a = createApp({
    broker,
    db,
    now: () => clock,
    auth: { password: "pw", sessionSecret: "x".repeat(32) },
    isTradingDay: nseTradingDay,
    instruments: RESOLVER,
    mcx: { calendar: () => CAL, settings: () => mcxSettings },
    ensureLiveEntriesReady: async (label?: string) => {
      readiness.push(label ?? "");
      return ready ? { ready: true as const } : { ready: false as const, reason: "test_not_ready" };
    },
    ...over,
  });
  apps.push(a);
  return { a, fetch: settledFetch(a, db) };
}

type Out = { decision: string | null; reason: string | null; id: number; inbox: string; held?: string };
async function alert(fetch: (r: Request) => Promise<Response>, body: Record<string, unknown>): Promise<Out> {
  const res = await fetch(new Request("http://localhost/webhook", { method: "POST", body: JSON.stringify({ secret: SECRET, price: 5_500, action: "BUY", strategyId: "kk-v9", ...body }) }));
  expect(res.status).toBe(200);
  return (await res.json()) as Out;
}
const entries = () => broker.getOrders().filter((o) => o.purpose === "entry");
const positions = () => db.query<{ id: number; symbol: string; status: string }, []>("SELECT id, symbol, status FROM positions ORDER BY id").all();

beforeEach(() => {
  clock = at(DATE, "20:00");
  db = openDb(":memory:");
  seed(db, DATE);
  symbolsRepo.upsert(db, MCX_SYM);
  symbolsRepo.upsert(db, RELIANCE);
  broker = new MockBroker();
  broker.setLtp("RELIANCE", 2_500);
  broker.setLtp(CRUDE_DEC, 5_500);
  broker.setLtp(CRUDE_JAN, 5_520);
  mcxSettings = {};
  readiness = [];
  ready = false;
});
afterEach(async () => {
  for (const a of apps.splice(0)) await a.worker.stop(1000);
  db.close();
});

describe("MCX M5 — routing by exchange, gates shut", () => {
  it("an MCX alert reaches MCX:CRUDEOIL1! and SKIPs segment_disabled (mcxEnabled off): no error, no order, no position — evening and day", async () => {
    const { fetch } = app();
    const r = await alert(fetch, { symbol: "CRUDEOIL1!", exchange: "MCX", barTime: bar(DATE, "19:55") });
    expect(r).toMatchObject({ decision: "SKIP", reason: "segment_disabled", inbox: "done" });
    expect(inboxRepo.get(db, r.id)).toMatchObject({ symbol: "MCX:CRUDEOIL1!", exchange: "MCX" });
    clock = at(DATE, "10:00");
    expect(await alert(fetch, { symbol: "CRUDEOIL1!", exchange: "MCX", barTime: bar(DATE, "09:55"), action: "SELL" })).toMatchObject({ decision: "SKIP", reason: "segment_disabled" });
    expect(entries()).toHaveLength(0);
    expect(positions()).toHaveLength(0);
    // Production's resolver has no MCX (TRADED_EXCHANGES = NSE + NFO): the same clean SKIP.
    const { fetch: prodLike } = app({ instruments: buildResolver(ROWS, ["NSE", "NFO"]) });
    expect(await alert(prodLike, { symbol: "CRUDEOIL1!", exchange: "MCX", barTime: bar(DATE, "09:50") })).toMatchObject({ decision: "SKIP", reason: "segment_disabled" });
    expect(auditRepo.getAll(db).filter((x) => x.type === "error")).toHaveLength(0);
  });

  it("an MCX alert never reaches a bare row: MCX GOLDM1! with only a bare GOLDM1! row SKIPs symbol_not_allowed", async () => {
    symbolsRepo.upsert(db, { ...MCX_SYM, symbol: "GOLDM1!", underlying: "GOLDM" });
    const { fetch } = app();
    expect(await alert(fetch, { symbol: "GOLDM1!", exchange: "MCX", barTime: bar(DATE, "19:55") })).toMatchObject({ decision: "SKIP", reason: "symbol_not_allowed" });
  });

  it("a bare or NSE alert never reaches an MCX row — not even with the ticker spelled MCX:CRUDEOIL1!", async () => {
    clock = at(DATE, "10:00");
    const { fetch } = app();
    // No bare CRUDEOIL1! row: the bare alert has nothing to reach.
    expect(await alert(fetch, { symbol: "CRUDEOIL1!", barTime: bar(DATE, "09:55") })).toMatchObject({ decision: "SKIP", reason: "symbol_not_allowed" });
    expect(await alert(fetch, { symbol: "CRUDEOIL1!", exchange: "NSE", barTime: bar(DATE, "09:50") })).toMatchObject({ decision: "SKIP", reason: "symbol_not_allowed" });
    // The literal MCX key without an MCX exchange: the webhook refuses it (400 invalid_symbol, review 3;
    // tests/integration/mcx.m5.webhook.test.ts) — it never reaches the worker.
    for (const exchange of [undefined, "NSE", "BSE_DLY"]) {
      const res = await fetch(new Request("http://localhost/webhook", { method: "POST", body: JSON.stringify({ secret: SECRET, symbol: "MCX:CRUDEOIL1!", price: 5_500, action: "BUY", barTime: bar(DATE, "09:45"), ...(exchange ? { exchange } : {}) }) }));
      expect(res.status).toBe(400);
    }
    expect(entries()).toHaveLength(0);
  });

  it("the worker's backstop: inbox rows whose key and exchange disagree (written before M5, replayed on boot) SKIP symbol_not_allowed", async () => {
    clock = at(DATE, "10:00");
    const { a } = app();
    const row = (symbol: string, exchange: string | null, barTime: string) =>
      inboxRepo.insert(db, { traceId: `t-${barTime}`, idemKey: `${symbol}:BUY:${barTime}`, receivedAt: clock, receivedUs: null, sourceIp: null, body: "{}", symbol, action: "BUY", barTime, price: 5_500, strategyId: "kk-v9", firedAt: null, exchange }).id;
    const bareKeyMcxAlert = row("CRUDEOIL1!", "MCX", bar(DATE, "09:55")); // pre-M5: an MCX alert keyed bare
    const mcxKeyBareAlert = row("MCX:CRUDEOIL1!", null, bar(DATE, "09:50")); // pre-M5: a bare alert whose ticker is the MCX key
    a.worker.notify();
    await a.worker.idle();
    for (const id of [bareKeyMcxAlert, mcxKeyBareAlert]) expect(inboxRepo.get(db, id)).toMatchObject({ state: "done", decision: "SKIP", reason: "symbol_not_allowed" });
    expect(entries()).toHaveLength(0);
  });

  it("exchange NSE and an absent exchange are decided exactly as today: the same row, key, order and position", async () => {
    const run = async (exchange: string | undefined) => {
      clock = at(DATE, "10:00");
      db.close();
      db = openDb(":memory:");
      seed(db, DATE);
      symbolsRepo.upsert(db, RELIANCE);
      broker = new MockBroker();
      broker.setLtp("RELIANCE", 2_500);
      const { fetch } = app({ ensureLiveEntriesReady: undefined });
      const r = await alert(fetch, { symbol: "RELIANCE", price: 2_500, barTime: bar(DATE, "09:55"), ...(exchange ? { exchange } : {}) });
      const key = db.query<{ key: string }, []>("SELECT key FROM idempotency").get()!.key;
      const pos = db.query<Record<string, unknown>, []>("SELECT symbol, qty, side, product, status, inst_exchange, inst_token FROM positions").all();
      const orders = entries().map((o) => ({ symbol: o.symbol, side: o.side, qty: o.qty, type: o.type, limitPrice: o.limitPrice ?? null, product: o.product }));
      return { decision: r.decision, reason: r.reason, symbol: inboxRepo.get(db, r.id)!.symbol, key, pos, orders };
    };
    const nse = await run("NSE");
    const bare = await run(undefined);
    expect(nse.decision).toBe("PLACE");
    expect(nse.key).toBe(`RELIANCE:BUY:${bar(DATE, "09:55")}`);
    expect(nse.symbol).toBe("RELIANCE");
    expect(nse.orders).toHaveLength(1);
    expect(bare).toEqual(nse);
  });
});

describe("MCX M5 review 2 — the symbol row is read once per decision", () => {
  it("the calendar gate's row is reused by the first decide: ONE symbolsRepo.get per alert", async () => {
    clock = at(DATE, "10:00");
    settingsRepo.update(db, { killSwitch: false }); // decided SKIP kill_switch_off: no order path involved
    const { a, fetch } = app();
    await a.worker.idle();
    const spy = spyOn(symbolsRepo, "get");
    try {
      expect(await alert(fetch, { symbol: "RELIANCE", exchange: "NSE", price: 2_500, barTime: bar(DATE, "09:55") })).toMatchObject({ decision: "SKIP", reason: "kill_switch_off" });
      expect(spy.mock.calls.filter((c) => c[1] === "RELIANCE")).toHaveLength(1);
    } finally {
      spy.mockRestore();
    }
  });

  it("…but a decision made AGAIN after the readiness wait re-reads it (a symbol disabled meanwhile is not traded)", async () => {
    clock = at(DATE, "10:00");
    const { fetch } = app({
      ensureLiveEntriesReady: async () => {
        symbolsRepo.upsert(db, { ...RELIANCE, enabled: false });
        return { ready: true as const };
      },
    });
    expect(await alert(fetch, { symbol: "RELIANCE", exchange: "NSE", price: 2_500, barTime: bar(DATE, "09:55") })).toMatchObject({ decision: "SKIP", reason: "symbol_not_allowed" });
    expect(entries()).toHaveLength(0);
  });
});

describe("MCX M5 — the calendar gate is the symbol's segment (after the config lookup)", () => {
  it("an evening-only MCX day (an NSE holiday): the MCX alert is accepted and decided (segment_disabled); the NSE alert is outside_hours", async () => {
    clock = at(EVENING_ONLY, "18:00");
    dayStateRepo.ensureToday(db, EVENING_ONLY);
    const { fetch } = app();
    expect(await alert(fetch, { symbol: "CRUDEOIL1!", exchange: "MCX", barTime: bar(EVENING_ONLY, "17:55") })).toMatchObject({ decision: "SKIP", reason: "segment_disabled" });
    expect(await alert(fetch, { symbol: "RELIANCE", exchange: "NSE", price: 2_500, barTime: bar(EVENING_ONLY, "17:55") })).toMatchObject({ decision: "SKIP", reason: "outside_hours" });
  });

  it("an MCX holiday on an NSE trading day: the MCX alert SKIPs outside_hours, the NSE alert trades as usual", async () => {
    clock = at(MCX_CLOSED, "10:00");
    dayStateRepo.ensureToday(db, MCX_CLOSED);
    dayStateRepo.update(db, MCX_CLOSED, { capitalConfirmed: true });
    ready = true;
    const { fetch } = app();
    const m = await alert(fetch, { symbol: "CRUDEOIL1!", exchange: "MCX", barTime: bar(MCX_CLOSED, "09:55") });
    expect(m).toMatchObject({ decision: "SKIP", reason: "outside_hours" });
    expect(await alert(fetch, { symbol: "RELIANCE", exchange: "NSE", price: 2_500, barTime: bar(MCX_CLOSED, "09:55") })).toMatchObject({ decision: "PLACE" });
    // Even with MCX switched on, the holiday refuses it (the gate runs before decide()).
    mcxSettings = { mcxEnabled: true, mcxMarginBudget: 500_000 };
    expect(await alert(fetch, { symbol: "CRUDEOIL1!", exchange: "MCX", barTime: bar(MCX_CLOSED, "09:50") })).toMatchObject({ decision: "SKIP", reason: "outside_hours" });
    expect(entries().map((o) => o.symbol)).toEqual(["RELIANCE"]);
  });
});

describe("MCX M5 — with the gate opened (the worker's MCX settings seam), the MCX contract is decided", () => {
  async function margins(...labels: string[]): Promise<MarginCache> {
    const contracts = labels.map((l) => snapshotOf(RESOLVER.byKey({ exchange: "MCX", token: l.slice(4) })));
    const m = new MarginCache({ source: { marginForOneLot: async () => 80_000 }, now: () => clock.getTime(), contracts: () => contracts, alert: () => {}, refreshMs: 0, fallbackPct: null });
    await m.refresh();
    return m;
  }

  it("9 Dec 20:00: PLACE on CRUDEOIL Dec (MCX:576264) — the readiness check is asked for that contract label (held: not ready, nothing sent)", async () => {
    mcxSettings = { mcxEnabled: true, mcxMarginBudget: 500_000 };
    const { fetch } = app({ futures: { margins: await margins(CRUDE_DEC, CRUDE_JAN) } });
    const r = await alert(fetch, { symbol: "CRUDEOIL1!", exchange: "MCX", barTime: bar(DATE, "19:55") });
    expect(r).toMatchObject({ inbox: "received", held: "test_not_ready" });
    expect(readiness).toEqual([CRUDE_DEC]);
    expect(entries()).toHaveLength(0);
  });

  it("18 Dec (CRUDEOIL Dec's expiry day = its roll window; an evening-only day): the entry trades CRUDEOIL Jan (MCX:580377)", async () => {
    clock = at(EVENING_ONLY, "18:00");
    dayStateRepo.ensureToday(db, EVENING_ONLY);
    dayStateRepo.update(db, EVENING_ONLY, { capitalConfirmed: true });
    mcxSettings = { mcxEnabled: true, mcxMarginBudget: 500_000 };
    const { fetch } = app({ futures: { margins: await margins(CRUDE_DEC, CRUDE_JAN) } });
    broker.setLtp(CRUDE_JAN, 5_500);
    expect(await alert(fetch, { symbol: "CRUDEOIL1!", exchange: "MCX", barTime: bar(EVENING_ONLY, "17:55") })).toMatchObject({ inbox: "received", held: "test_not_ready" });
    expect(readiness).toEqual([CRUDE_JAN]);
  });

  it("the MCX entry window comes from the MCX day: at 22:45 (after the 22:30 last entry) outside_hours; before 09:15 outside_hours", async () => {
    mcxSettings = { mcxEnabled: true, mcxMarginBudget: 500_000 };
    const { fetch } = app({ futures: { margins: await margins(CRUDE_DEC) } });
    clock = at(DATE, "22:45");
    expect(await alert(fetch, { symbol: "CRUDEOIL1!", exchange: "MCX", barTime: bar(DATE, "22:40") })).toMatchObject({ decision: "SKIP", reason: "outside_hours" });
    clock = at(DATE, "09:05");
    expect(await alert(fetch, { symbol: "CRUDEOIL1!", exchange: "MCX", barTime: bar(DATE, "09:00") })).toMatchObject({ decision: "SKIP", reason: "outside_hours" });
  });

  it("a ticker whose root is not the row's underlying never resolves a contract (contract_unresolved)", async () => {
    symbolsRepo.upsert(db, { ...MCX_SYM, symbol: "MCX:CRUDEOILM1!", underlying: "CRUDEOIL" });
    mcxSettings = { mcxEnabled: true, mcxMarginBudget: 500_000 };
    const { fetch } = app({ futures: { margins: await margins(CRUDE_DEC) } });
    expect(await alert(fetch, { symbol: "CRUDEOILM1!", exchange: "MCX", barTime: bar(DATE, "19:55") })).toMatchObject({ decision: "SKIP", reason: "contract_unresolved" });
  });
});

describe("MCX M5 — v3 EXIT / reversal on an MCX symbol is routed by exchange", () => {
  const V3 = { signalMode: "v3_long_short_exit" as const, targetMode: "none" as const };
  /** An open MCX CRUDEOIL Dec long (1 lot = 100 bbl) of kk-v9, filled at 19:01 (no inbox row: its fill time is its bar). */
  function openMcxLong(): number {
    const id = insertMcxRow(db, {
      symbol: "MCX:CRUDEOIL1!",
      snapshot: { kind: "FUT", underlying: "CRUDEOIL", exchange: "MCX", token: "576264", tradingsymbol: "CRUDEOIL18DEC26FUT", expiry: "2026-12-18", lotSize: 100, tickSize: 1, qtyUnit: "units", pointValue: 1 },
      qty: 100, entryPrice: 5_480, slPrice: 5_450, targetPrice: 5_600, capitalCharge: 80_000, riskAtStop: 3_000, openedAt: at(DATE, "19:01").toISOString(),
    });
    db.query("UPDATE positions SET strategy_id = 'kk-v9' WHERE id = ?").run(id);
    return id;
  }
  const closeStarts = () => auditRepo.getAll(db).filter((x) => x.reason === "exit_close_start" || x.reason === "reverse_close_start").map((x) => ({ reason: x.reason, positionId: (JSON.parse(x.payload ?? "{}") as { positionId?: number }).positionId }));

  beforeEach(() => {
    symbolsRepo.upsert(db, { ...MCX_SYM, ...V3 });
  });

  it("an MCX EXIT at 20:00 (NSE closed, MCX gate shut) closes the MCX position: the close starts for that row", async () => {
    const id = openMcxLong();
    const { fetch } = app();
    const r = await alert(fetch, { symbol: "CRUDEOIL1!", exchange: "MCX", action: "EXIT", barTime: bar(DATE, "19:55") });
    // Routed: the close round runs for the MCX row. What it then finds is the close machinery's (M6's MCX
    // order policy, v3's broker-held check): the row was written straight into the store, so the mock
    // broker holds nothing and the round ends exit_broker_flat (nothing sent) — never an entry-side SKIP.
    expect(closeStarts()).toEqual([{ reason: "exit_close_start", positionId: id }]);
    expect(r.decision === "EXIT" || (r.decision === "SKIP" && r.reason === "exit_broker_flat")).toBe(true);
  });

  it("a delayed MCX chart's EXIT (MCX_DLY) still closes the MCX position (+ P2)", async () => {
    const id = openMcxLong();
    const { fetch } = app();
    await alert(fetch, { symbol: "CRUDEOIL1!", exchange: "MCX_DLY", action: "EXIT", barTime: bar(DATE, "19:55") });
    expect(closeStarts()).toEqual([{ reason: "exit_close_start", positionId: id }]);
    expect(auditRepo.getAll(db).filter((x) => x.reason === "alert:P2:delayed_data_exit")).toHaveLength(1);
  });

  it("an MCX EXIT after M2's latestSquareOff (23:38 on 9 Dec) is outside_hours: Angel's RMS owns the position from its cut-off", async () => {
    openMcxLong();
    clock = at(DATE, "23:45");
    const { fetch } = app();
    expect(await alert(fetch, { symbol: "CRUDEOIL1!", exchange: "MCX", action: "EXIT", barTime: bar(DATE, "23:40") })).toMatchObject({ decision: "SKIP", reason: "outside_hours" });
    expect(closeStarts()).toEqual([]);
  });

  it("a bare v3 EXIT of the same underlying never closes the MCX position (its row is another exchange's)", async () => {
    openMcxLong();
    // A bare FUT row on the same underlying (an NSE-side symbol): its EXIT must not match the MCX row.
    symbolsRepo.upsert(db, { ...MCX_SYM, ...V3, symbol: "CRUDEOIL1!" });
    const { fetch } = app();
    expect(await alert(fetch, { symbol: "CRUDEOIL1!", action: "EXIT", barTime: bar(DATE, "19:55") })).toMatchObject({ decision: "SKIP", reason: "exit_no_position" });
    expect(await alert(fetch, { symbol: "CRUDEOIL1!", exchange: "NSE", action: "EXIT", barTime: bar(DATE, "19:56") })).toMatchObject({ decision: "SKIP", reason: "exit_no_position" });
    expect(closeStarts()).toEqual([]);
    expect(positions().map((p) => p.status)).toEqual(["open"]);
  });

  it("one underlying, two tickers: a GO SHORT / EXIT on MCX:CRUDEOIL2! never reverses or closes MCX:CRUDEOIL1!'s position", async () => {
    openMcxLong();
    symbolsRepo.upsert(db, { ...MCX_SYM, ...V3, symbol: "MCX:CRUDEOIL2!" });
    const { fetch } = app();
    // Gate shut: the opposite signal is an ENTRY on the other ticker (not a close) → segment_disabled.
    expect(await alert(fetch, { symbol: "CRUDEOIL2!", exchange: "MCX", action: "SELL", barTime: bar(DATE, "19:55") })).toMatchObject({ decision: "SKIP", reason: "segment_disabled" });
    expect(await alert(fetch, { symbol: "CRUDEOIL2!", exchange: "MCX", action: "EXIT", barTime: bar(DATE, "19:56") })).toMatchObject({ decision: "SKIP", reason: "exit_no_position" });
    // Gate open: the entry on the held underlying is position_exists.
    mcxSettings = { mcxEnabled: true, mcxMarginBudget: 500_000 };
    expect(await alert(fetch, { symbol: "CRUDEOIL2!", exchange: "MCX", action: "SELL", barTime: bar(DATE, "19:57") })).toMatchObject({ decision: "SKIP", reason: "position_exists" });
    expect(closeStarts()).toEqual([]);
    expect(positions().map((p) => p.status)).toEqual(["open"]);
    expect(entries()).toHaveLength(0);
  });

  it("an MCX GO SHORT against the open MCX long is a REVERSE: its close starts for the MCX row (no entry gate needed)", async () => {
    const id = openMcxLong();
    const { fetch } = app();
    await alert(fetch, { symbol: "CRUDEOIL1!", exchange: "MCX", action: "SELL", barTime: bar(DATE, "19:55") });
    expect(closeStarts()).toEqual([{ reason: "reverse_close_start", positionId: id }]);
    expect(entries()).toHaveLength(0);
  });
});
