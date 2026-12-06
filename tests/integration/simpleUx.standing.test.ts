// Simple-UX (Dec 2026) — paper trading needs no daily paperwork. Written BEFORE the code.
//
//   • a STANDING futures margin budget (PUT /api/futures-settings futMarginBudgetStanding): today's
//     budget falls back to it when none was confirmed for the day (the worker and /api/status);
//   • the PAPER lane's capital is confirmed automatically from the saved paper capital (> 0): a paper
//     alert never SKIPs capital_not_confirmed for want of the morning click;
//   • the LIVE lane keeps the trader's rule: no live entry until today's capital is confirmed;
//   • PUT /api/settings takes the saved paper / live capital (positive amounts only).
// Through the real webhook + worker (createApp, settledFetch), MockBroker, in-memory sqlite.

import { describe, it, expect, beforeEach } from "bun:test";
import type { Database } from "bun:sqlite";
import { openDb } from "../../src/store/db.ts";
import { MockBroker } from "../../src/broker/mock.ts";
import { MarginCache, type MarginSource } from "../../src/broker/marginCache.ts";
import { createApp } from "../../src/server/webhook.ts";
import { angelSessionRepo, dayStateRepo, futuresSettingsRepo, settingsRepo, symbolsRepo } from "../../src/store/repositories.ts";
import type { SymbolConfig } from "../../src/engine/types.ts";
import { settledFetch } from "../helpers/settle.ts";
import { nfoResolver } from "../helpers/nfo.ts";

const SECRET = "s3cret";
const PASSWORD = "pw";
const DEC = "NFO:58875";
const TODAY = "2026-12-01";
const FUT: SymbolConfig = {
  symbol: "NIFTY1!", enabled: true, product: "MIS", qty: 0, slPct: 1, targetPct: 2, bandLowerPct: 1, bandUpperPct: 1, allowShort: true, paperMode: true,
  kind: "FUT", underlying: "NIFTY", lots: 1, bandRef: "traded",
};
const EQ: SymbolConfig = { symbol: "RELIANCE", enabled: true, product: "MIS", qty: 10, slPct: 1, targetPct: 2, bandLowerPct: 0, bandUpperPct: 50, paperMode: true };

let db: Database;
let broker: MockBroker;
let clock: Date;
let margins: MarginCache;

function app() {
  const a = createApp({
    broker, db, now: () => clock,
    auth: { password: PASSWORD, sessionSecret: "x".repeat(32) },
    instruments: nfoResolver(),
    futures: { margins },
  });
  return { a, fetch: settledFetch(a, db) };
}

async function login(fetch: (r: Request) => Promise<Response>): Promise<string> {
  const res = await fetch(new Request("http://localhost/api/login", { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ password: PASSWORD }) }));
  const set = res.headers.get("set-cookie") ?? "";
  return set.split(";")[0]!;
}

async function api(fetch: (r: Request) => Promise<Response>, cookie: string, method: string, path: string, body?: unknown) {
  const res = await fetch(new Request(`http://localhost${path}`, { method, headers: { cookie, "content-type": "application/json" }, ...(body !== undefined ? { body: JSON.stringify(body) } : {}) }));
  return { status: res.status, json: (await res.json()) as Record<string, unknown> };
}

async function alert(f: (r: Request) => Promise<Response>, body: Record<string, unknown> = {}) {
  const res = await f(new Request("http://localhost/webhook", { method: "POST", body: JSON.stringify({ secret: SECRET, symbol: "NIFTY1!", price: 25_700, barTime: String(Math.random()), action: "BUY", ...body }) }));
  return (await res.json()) as { decision: string; reason: string | null };
}

beforeEach(async () => {
  clock = new Date("2026-12-01T04:30:00.000Z"); // Tue 1 Dec 2026, 10:00 IST
  db = openDb(":memory:");
  settingsRepo.ensureDefault(db);
  // Paper everywhere, a saved paper capital, NOTHING confirmed for today.
  settingsRepo.update(db, { killSwitch: true, webhookSecret: SECRET, totalCapital: 1_000_000, paperTotalCapital: 1_000_000, maxDailyLoss: 100_000, globalPaperMode: true });
  futuresSettingsRepo.update(db, { futLeverageCap: 5, maxRiskPerTrade: 60_000, riskBudgetMode: "daily", futLastEntry: "15:00", futExpiryCutoff: "14:30", futMarginMaxAgeS: 600 });
  symbolsRepo.upsert(db, FUT);
  angelSessionRepo.set(db, { jwtToken: "j", feedToken: "f", generatedAt: clock.toISOString() });
  broker = new MockBroker();
  broker.setLtp(DEC, 25_700);
  broker.setLtp("RELIANCE", 2500);
  const source: MarginSource = { marginForOneLot: async () => 190_000 };
  margins = new MarginCache({ source, now: () => clock.getTime(), contracts: () => [nfoResolver().byKey({ exchange: "NFO", token: "58875" })].map((c) => ({ kind: "FUT" as const, underlying: c.underlying, exchange: c.exchange, token: c.symboltoken, tradingsymbol: c.tradingsymbol, expiry: c.expiry!, lotSize: c.lotSize, tickSize: c.tickSize })), alert: () => {}, refreshMs: 0, fallbackPct: null });
  await margins.refresh();
});

describe("standing futures margin budget", () => {
  it("PUT /api/futures-settings stores it (GET returns it); a non-positive or absurd value is refused; null clears it", async () => {
    const { a, fetch } = app();
    const cookie = await login(fetch);
    expect((await api(fetch, cookie, "PUT", "/api/futures-settings", { futMarginBudgetStanding: 400_000 })).status).toBe(200);
    expect((await api(fetch, cookie, "GET", "/api/futures-settings")).json.settings).toMatchObject({ futMarginBudgetStanding: 400_000 });
    for (const bad of [0, -1, 1e12, "400000"]) {
      expect((await api(fetch, cookie, "PUT", "/api/futures-settings", { futMarginBudgetStanding: bad })).status).toBe(400);
    }
    expect((await api(fetch, cookie, "PUT", "/api/futures-settings", { futMarginBudgetStanding: null })).status).toBe(200);
    expect(futuresSettingsRepo.get(db).futMarginBudgetStanding).toBeUndefined();
    await a.worker.stop(1000);
  });

  it("no budget confirmed today: a paper futures alert PLACEs on the standing budget (no morning form)", async () => {
    futuresSettingsRepo.update(db, { futMarginBudgetStanding: 400_000 });
    const { a, fetch } = app();
    expect(await alert(fetch)).toMatchObject({ decision: "PLACE" });
    await a.worker.stop(1000);
  });

  it("without a standing budget and none confirmed today it still SKIPs futures_not_configured (unchanged)", async () => {
    const { a, fetch } = app();
    expect(await alert(fetch)).toMatchObject({ decision: "SKIP", reason: "futures_not_configured" });
    await a.worker.stop(1000);
  });

  it("a budget confirmed for today wins over the standing one (a smaller day budget refuses the lot)", async () => {
    futuresSettingsRepo.update(db, { futMarginBudgetStanding: 400_000 });
    dayStateRepo.ensureToday(db, TODAY);
    dayStateRepo.setFutMarginBudget(db, TODAY, 100_000); // < one lot's 190,000 margin
    const { a, fetch } = app();
    expect(await alert(fetch)).toMatchObject({ decision: "SKIP", reason: "insufficient_margin" });
    await a.worker.stop(1000);
  });

  it("/api/status: futMarginBudget is the budget in force (today's, else the standing one), with both parts", async () => {
    const { a, fetch } = app();
    const cookie = await login(fetch);
    let s = (await api(fetch, cookie, "GET", "/api/status")).json;
    expect(s).toMatchObject({ futMarginBudget: null, futMarginBudgetToday: null, futMarginBudgetStanding: null });
    futuresSettingsRepo.update(db, { futMarginBudgetStanding: 400_000 });
    s = (await api(fetch, cookie, "GET", "/api/status")).json;
    expect(s).toMatchObject({ futMarginBudget: 400_000, futMarginBudgetToday: null, futMarginBudgetStanding: 400_000 });
    dayStateRepo.setFutMarginBudget(db, TODAY, 250_000);
    s = (await api(fetch, cookie, "GET", "/api/status")).json;
    expect(s).toMatchObject({ futMarginBudget: 250_000, futMarginBudgetToday: 250_000, futMarginBudgetStanding: 400_000 });
    await a.worker.stop(1000);
  });
});

describe("paper capital is confirmed automatically; live keeps the morning confirmation", () => {
  it("paper: a saved paper capital confirms the paper lane (no capital_not_confirmed); status says so", async () => {
    symbolsRepo.upsert(db, EQ);
    const { a, fetch } = app();
    expect(await alert(fetch, { symbol: "RELIANCE", price: 2500 })).toMatchObject({ decision: "PLACE" });
    const cookie = await login(fetch);
    const s = (await api(fetch, cookie, "GET", "/api/status")).json;
    expect(s).toMatchObject({ capitalConfirmed: false, paperCapitalConfirmed: true, paperRealizedPnl: 0, paperTradesCount: 0, paperHalted: false });
    await a.worker.stop(1000);
  });

  it("paper with NO saved paper capital still SKIPs capital_not_confirmed", async () => {
    settingsRepo.update(db, { paperTotalCapital: 0 });
    symbolsRepo.upsert(db, EQ);
    const { a, fetch } = app();
    expect(await alert(fetch, { symbol: "RELIANCE", price: 2500 })).toMatchObject({ decision: "SKIP", reason: "capital_not_confirmed" });
    const cookie = await login(fetch);
    expect((await api(fetch, cookie, "GET", "/api/status")).json).toMatchObject({ paperCapitalConfirmed: false });
    await a.worker.stop(1000);
  });

  it("live: the saved paper capital does NOT confirm the live lane — capital_not_confirmed until POST /api/capital", async () => {
    settingsRepo.update(db, { globalPaperMode: false });
    symbolsRepo.upsert(db, { ...EQ, paperMode: false });
    const { a, fetch } = app();
    expect(await alert(fetch, { symbol: "RELIANCE", price: 2500 })).toMatchObject({ decision: "SKIP", reason: "capital_not_confirmed" });
    const cookie = await login(fetch);
    expect((await api(fetch, cookie, "POST", "/api/capital", { amount: 1_000_000, mode: "live" })).status).toBe(200);
    expect(await alert(fetch, { symbol: "RELIANCE", price: 2500 })).toMatchObject({ decision: "PLACE" });
    await a.worker.stop(1000);
  });

  it("auto-confirming paper never sets the shared day flag (a later switch to live still needs the morning click)", async () => {
    symbolsRepo.upsert(db, EQ);
    const { a, fetch } = app();
    expect(await alert(fetch, { symbol: "RELIANCE", price: 2500 })).toMatchObject({ decision: "PLACE" });
    expect(dayStateRepo.get(db, TODAY)?.capitalConfirmed).toBe(false);
    await a.worker.stop(1000);
  });
});

describe("PUT /api/settings — the saved capital", () => {
  it("sets paperTotalCapital and totalCapital (positive numbers) without confirming the day", async () => {
    const { a, fetch } = app();
    const cookie = await login(fetch);
    const r = await api(fetch, cookie, "PUT", "/api/settings", { paperTotalCapital: 750_000, totalCapital: 300_000 });
    expect(r.status).toBe(200);
    expect(settingsRepo.get(db)).toMatchObject({ paperTotalCapital: 750_000, totalCapital: 300_000 });
    expect(dayStateRepo.get(db, TODAY)?.capitalConfirmed ?? false).toBe(false);
    for (const bad of [0, -5, "1000", Number.NaN]) {
      expect((await api(fetch, cookie, "PUT", "/api/settings", { paperTotalCapital: bad })).status).toBe(400);
      expect((await api(fetch, cookie, "PUT", "/api/settings", { totalCapital: bad })).status).toBe(400);
    }
    await a.worker.stop(1000);
  });
});

describe("the NIFTY futures preset (POST /api/symbols with create + the side switches)", () => {
  it("creates NIFTY1! on paper with long AND short on, v3, a 100-point stop, no target", async () => {
    symbolsRepo.remove(db, "NIFTY1!");
    const { a, fetch } = app();
    const cookie = await login(fetch);
    const r = await api(fetch, cookie, "POST", "/api/symbols", {
      symbol: "NIFTY1!", enabled: true, product: "MIS", qty: 0, slPct: 1, targetPct: 2, bandLowerPct: 1, bandUpperPct: 1,
      kind: "FUT", underlying: "NIFTY", lots: 1, bandRef: "chart_contract", exitMode: "pct", rollDaysBeforeExpiry: 0,
      signalMode: "v3_long_short_exit", slPoints: 100, targetMode: "none", create: true, allowLong: true, allowShort: true,
    });
    expect(r.status).toBe(200);
    expect(r.json).toMatchObject({ created: true, mode: "paper" });
    expect(symbolsRepo.get(db, "NIFTY1!")).toMatchObject({ paperMode: true, allowLong: true, allowShort: true, signalMode: "v3_long_short_exit", slPoints: 100, targetMode: "none", bandRef: "chart_contract" });
    await a.worker.stop(1000);
  });
});

describe("/api/status sessionToday", () => {
  it("true for a session minted today, false for yesterday's (sessionValid stays as before)", async () => {
    const { a, fetch } = app();
    const cookie = await login(fetch);
    expect((await api(fetch, cookie, "GET", "/api/status")).json).toMatchObject({ sessionValid: true, sessionToday: true });
    angelSessionRepo.set(db, { jwtToken: "j", feedToken: "f", generatedAt: "2026-11-30T04:00:00.000Z" });
    expect((await api(fetch, cookie, "GET", "/api/status")).json).toMatchObject({ sessionValid: true, sessionToday: false });
    await a.worker.stop(1000);
  });
});
