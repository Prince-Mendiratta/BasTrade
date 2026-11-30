// Wave 2 F4 B4 — the alert worker builds the futures snapshot (07 §3.2; 08 §7). Written BEFORE the code.
// Through the real webhook + worker (createApp, settledFetch), MockBroker, in-memory sqlite.
//
//   • the active contract by resolveFuture (the symbol's roll days, the NSE calendar);
//   • the traded LTP by the contract's feed label ("NFO:<token>"), the band reference by label
//     (spot → "NSE:99926000", chart_contract → the nearest contract);
//   • the margin per lot from the MarginCache (a memory read), with its asOf;
//   • the stored futures risk settings + today's confirmed futures margin budget;
//   • the pending row: inst_* = the contract, capital_charge = the margin, risk_at_stop, entry estimate;
//   • SKIPs fail closed: futures_not_configured (no settings / no budget), margin_unavailable (no or a
//     stale quote; P1 fut_margin_unavailable), band_ref_unavailable, expiry_cutoff;
//   • a LIVE entry's readiness is checked on the CONTRACT's label.

import { describe, it, expect, beforeEach } from "bun:test";
import type { Database } from "bun:sqlite";
import { openDb } from "../../src/store/db.ts";
import { MockBroker } from "../../src/broker/mock.ts";
import { MarginCache, type MarginSource } from "../../src/broker/marginCache.ts";
import { createApp } from "../../src/server/webhook.ts";
import { angelSessionRepo, dayStateRepo, futuresSettingsRepo, positionsRepo, settingsRepo, symbolsRepo } from "../../src/store/repositories.ts";
import type { SymbolConfig } from "../../src/engine/types.ts";
import { settledFetch } from "../helpers/settle.ts";
import { nfoResolver } from "../helpers/nfo.ts";

const SECRET = "s3cret";
const DEC = "NFO:58875";
const FUT: SymbolConfig = {
  symbol: "NIFTY1!", enabled: true, product: "MIS", qty: 0, slPct: 1, targetPct: 2, bandLowerPct: 1, bandUpperPct: 1, allowShort: true, paperMode: true,
  kind: "FUT", underlying: "NIFTY", lots: 2, bandRef: "traded",
};

let db: Database;
let broker: MockBroker;
let clock: Date;
let marginPerLot: number | null;
let margins: MarginCache;
let readiness: string[];

function app(opts: { live?: boolean } = {}) {
  const a = createApp({
    broker, db, now: () => clock,
    auth: { password: "pw", sessionSecret: "x".repeat(32) },
    instruments: nfoResolver(),
    futures: { margins },
    ...(opts.live ? { ensureLiveEntriesReady: async (label?: string) => (readiness.push(label ?? ""), { ready: true as const }) } : {}),
  });
  return { a, fetch: settledFetch(a, db) };
}
async function alert(f: (r: Request) => Promise<Response>, body: Record<string, unknown> = {}) {
  const res = await f(new Request("http://localhost/webhook", { method: "POST", body: JSON.stringify({ secret: SECRET, symbol: "NIFTY1!", price: 25_700, barTime: String(Math.random()), action: "BUY", ...body }) }));
  return (await res.json()) as { decision: string; reason: string | null };
}

beforeEach(async () => {
  clock = new Date("2026-12-01T04:30:00.000Z"); // Tue 1 Dec 2026, 10:00 IST
  db = openDb(":memory:");
  settingsRepo.ensureDefault(db);
  settingsRepo.update(db, { killSwitch: true, webhookSecret: SECRET, totalCapital: 1_000_000, paperTotalCapital: 1_000_000, maxDailyLoss: 100_000, globalPaperMode: false });
  futuresSettingsRepo.update(db, { futLeverageCap: 5, maxRiskPerTrade: 60_000, riskBudgetMode: "daily", futLastEntry: "15:00", futExpiryCutoff: "14:30", futMarginMaxAgeS: 600 });
  symbolsRepo.upsert(db, FUT);
  dayStateRepo.ensureToday(db, "2026-12-01");
  dayStateRepo.update(db, "2026-12-01", { capitalConfirmed: true });
  dayStateRepo.setFutMarginBudget(db, "2026-12-01", 1_000_000);
  angelSessionRepo.set(db, { jwtToken: "j", feedToken: "f", generatedAt: clock.toISOString() });
  broker = new MockBroker();
  broker.setLtp(DEC, 25_700);
  marginPerLot = 190_000;
  const source: MarginSource = { marginForOneLot: async () => { if (marginPerLot === null) throw new Error("down"); return marginPerLot; } };
  margins = new MarginCache({ source, now: () => clock.getTime(), contracts: () => [nfoResolver().byKey({ exchange: "NFO", token: "58875" })].map((c) => ({ kind: "FUT" as const, underlying: c.underlying, exchange: c.exchange, token: c.symboltoken, tradingsymbol: c.tradingsymbol, expiry: c.expiry!, lotSize: c.lotSize, tickSize: c.tickSize })), alert: () => {}, refreshMs: 0, fallbackPct: null });
  await margins.refresh();
  readiness = [];
});

const pending = () =>
  // (mode is not asserted: with MockBroker the lane is re-derived from its order ids, as for equity)
  db.query<{ symbol: string; qty: number; inst_token: string; inst_tradingsymbol: string; capital_charge: number; risk_at_stop: number; entry_estimate: number }, []>(
    "SELECT symbol, qty, inst_token, inst_tradingsymbol, capital_charge, risk_at_stop, entry_estimate FROM positions",
  ).all();

describe("B4 — the worker's futures snapshot", () => {
  it("PLACE: the Dec contract, 2 lots = 130 units, the margin charge, the risk at stop, the entry estimate (paper)", async () => {
    const { a, fetch } = app();
    expect(await alert(fetch)).toMatchObject({ decision: "PLACE" });
    expect(pending()).toEqual([{ symbol: "NIFTY1!", qty: 130, inst_token: "58875", inst_tradingsymbol: "NIFTY29DEC26FUT", capital_charge: 380_000, risk_at_stop: 130 * 257, entry_estimate: 25_700 }]);
    await a.worker.stop(1000);
  });

  it("not configured → futures_not_configured: no stored risk settings, or no margin budget confirmed today", async () => {
    futuresSettingsRepo.update(db, { futLeverageCap: null });
    let { a, fetch } = app();
    expect(await alert(fetch)).toMatchObject({ decision: "SKIP", reason: "futures_not_configured" });
    await a.worker.stop(1000);
    futuresSettingsRepo.update(db, { futLeverageCap: 5 });
    clock = new Date("2026-12-02T04:30:00.000Z"); // a new day: the budget is re-confirmed each morning
    dayStateRepo.ensureToday(db, "2026-12-02");
    dayStateRepo.update(db, "2026-12-02", { capitalConfirmed: true });
    angelSessionRepo.set(db, { jwtToken: "j", feedToken: "f", generatedAt: clock.toISOString() });
    await margins.refresh();
    ({ a, fetch } = app());
    expect(await alert(fetch)).toMatchObject({ decision: "SKIP", reason: "futures_not_configured" });
    await a.worker.stop(1000);
  });

  it("no margin quote (live) or a stale one → margin_unavailable, with one P1 fut_margin_unavailable", async () => {
    symbolsRepo.upsert(db, { ...FUT, paperMode: false });
    clock = new Date(clock.getTime() + 601_000); // the 10:00 quote is now > 600 s old
    const { a, fetch } = app({ live: true });
    expect(await alert(fetch)).toMatchObject({ decision: "SKIP", reason: "margin_unavailable" });
    expect(await alert(fetch)).toMatchObject({ decision: "SKIP", reason: "margin_unavailable" });
    const p1 = db.query<{ n: number }, []>("SELECT COUNT(*) AS n FROM audit_log WHERE reason = 'alert:P1:fut_margin_unavailable'").get()!.n;
    expect(p1).toBe(1);
    await a.worker.stop(1000);
  });

  it("bandRef spot reads NSE:99926000; missing → band_ref_unavailable; present → PLACE", async () => {
    symbolsRepo.upsert(db, { ...FUT, bandRef: "spot" });
    let { a, fetch } = app();
    expect(await alert(fetch, { price: 25_600 })).toMatchObject({ decision: "SKIP", reason: "band_ref_unavailable" });
    await a.worker.stop(1000);
    broker.setLtp("NSE:99926000", 25_610);
    ({ a, fetch } = app());
    expect(await alert(fetch, { price: 25_600 })).toMatchObject({ decision: "PLACE" });
    await a.worker.stop(1000);
  });

  it("expiry day (29 Dec) after the 14:30 cut-off: the expiring contract SKIPs expiry_cutoff; with roll days the next contract trades", async () => {
    clock = new Date("2026-12-29T09:30:00.000Z"); // 15:00 IST
    dayStateRepo.ensureToday(db, "2026-12-29");
    dayStateRepo.update(db, "2026-12-29", { capitalConfirmed: true });
    dayStateRepo.setFutMarginBudget(db, "2026-12-29", 1_000_000);
    angelSessionRepo.set(db, { jwtToken: "j", feedToken: "f", generatedAt: clock.toISOString() });
    futuresSettingsRepo.update(db, { futLastEntry: "15:05" });
    await margins.refresh();
    let { a, fetch } = app();
    expect(await alert(fetch)).toMatchObject({ decision: "SKIP", reason: "expiry_cutoff" });
    await a.worker.stop(1000);
    symbolsRepo.upsert(db, { ...FUT, rollDaysBeforeExpiry: 3 });
    broker.setLtp("NFO:54749", 25_700);
    margins = new MarginCache({ source: { marginForOneLot: async () => 190_000 }, now: () => clock.getTime(), contracts: () => [{ kind: "FUT", underlying: "NIFTY", exchange: "NFO", token: "54749", tradingsymbol: "NIFTY25JAN27FUT", expiry: "2027-01-25", lotSize: 65, tickSize: 0.1 }], alert: () => {}, refreshMs: 0, fallbackPct: null });
    await margins.refresh();
    ({ a, fetch } = app());
    expect(await alert(fetch)).toMatchObject({ decision: "PLACE" });
    expect(pending()[0]!.inst_tradingsymbol).toBe("NIFTY25JAN27FUT");
    await a.worker.stop(1000);
  });

  it("a live FUT entry's readiness is checked on the contract's label", async () => {
    symbolsRepo.upsert(db, { ...FUT, paperMode: false });
    const { a, fetch } = app({ live: true });
    expect(await alert(fetch)).toMatchObject({ decision: "PLACE" });
    expect(readiness).toEqual([DEC]);
    await a.worker.stop(1000);
  });
});

describe("F4 review — defence in depth: a fallback margin can never reserve a LIVE entry", () => {
  it("a (forced) fallback quote on a live alert → SKIP margin_unavailable + P1 fut_margin_fallback_live_blocked; nothing reserved", async () => {
    symbolsRepo.upsert(db, { ...FUT, paperMode: false });
    // A broken cache that hands the live lane a fallback quote (the real one never does: quoteFor).
    const broken = { quoteFor: () => ({ perLot: 190_000, asOf: clock.getTime(), source: "fallback" as const }), fallbackPct: 15 } as unknown as MarginCache;
    const a = createApp({ broker, db, now: () => clock, auth: { password: "pw", sessionSecret: "x".repeat(32) }, instruments: nfoResolver(), futures: { margins: broken }, ensureLiveEntriesReady: async () => ({ ready: true as const }) });
    expect(await alert(settledFetch(a, db))).toMatchObject({ decision: "SKIP", reason: "margin_unavailable" });
    expect(db.query<{ n: number }, []>("SELECT COUNT(*) AS n FROM positions").get()!.n).toBe(0);
    expect(db.query<{ n: number }, []>("SELECT COUNT(*) AS n FROM audit_log WHERE reason = 'alert:P1:fut_margin_fallback_live_blocked'").get()!.n).toBe(1);
    expect(db.query<{ n: number }, []>("SELECT COUNT(*) AS n FROM audit_log WHERE reason = 'fut_margin_fallback'").get()!.n).toBe(0);
    await a.worker.stop(1000);
  });
});
