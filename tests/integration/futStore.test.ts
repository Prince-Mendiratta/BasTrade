// Wave 2 F4 B1 — futures config is STORED (07 §3.1; plan "F4 hard requirements"). Written BEFORE the code.
//
//   • symbols: kind, underlying, lots, exit_mode, sl_points, target_points, band_ref,
//     roll_days_before_expiry — all NULLABLE; an equity row reads back byte-identically (no new keys).
//   • settings: the futures risk settings, the futures order-policy settings and the exit-watchdog
//     settings, in NULLABLE columns (NULL = not configured, never 0), behind futuresSettingsRepo.
//   • day_state: the morning FUTURES MARGIN BUDGET, confirmed with the capital (POST /api/capital).
//   • positions: risk_at_stop, entry_estimate and the exit spec (exit_mode / sl_points / target_points)
//     on the pending row, so getActive feeds F2's gates real numbers before the fill.
//   • the API validates all of it; the dashboard UI is F6.

import { describe, it, expect } from "bun:test";
import type { Database } from "bun:sqlite";
import { openDb } from "../../src/store/db.ts";
import { MockBroker } from "../../src/broker/mock.ts";
import { createApp } from "../../src/server/webhook.ts";
import { dayStateRepo, futuresSettingsRepo, positionsRepo, settingsRepo, symbolsRepo } from "../../src/store/repositories.ts";
import type { SymbolConfig } from "../../src/engine/types.ts";
import { NIFTY_DEC } from "../helpers/nfo.ts";

const NOW = new Date("2026-12-01T04:30:00.000Z"); // 10:00 IST
const eq: SymbolConfig = { symbol: "RELIANCE", enabled: true, product: "MIS", qty: 10, slPct: 1, targetPct: 2, bandLowerPct: 1, bandUpperPct: 1 };
const fut: SymbolConfig = {
  symbol: "NIFTY1!", enabled: true, product: "MIS", qty: 0, slPct: 1, targetPct: 2, bandLowerPct: 1, bandUpperPct: 1, allowShort: true,
  kind: "FUT", underlying: "NIFTY", lots: 2, exitMode: "points", slPoints: 100, targetPoints: 200, bandRef: "chart_contract", rollDaysBeforeExpiry: 3,
};

function db(): Database {
  const d = openDb(":memory:");
  settingsRepo.ensureDefault(d);
  return d;
}

describe("B1 — symbols store the futures fields", () => {
  it("a FUT symbol round-trips every field", () => {
    const d = db();
    symbolsRepo.upsert(d, fut);
    expect(symbolsRepo.get(d, "NIFTY1!")).toEqual({ ...fut, paperMode: false, paperSlippageTicks: 1, allowLong: true });
  });
  it("an equity symbol reads back byte-identically (no futures keys at all)", () => {
    const d = db();
    symbolsRepo.upsert(d, eq);
    expect(symbolsRepo.get(d, "RELIANCE")).toEqual({ ...eq, paperMode: false, paperSlippageTicks: 1, allowLong: true, allowShort: false });
  });
  it("re-saving a FUT symbol as equity clears the futures fields", () => {
    const d = db();
    symbolsRepo.upsert(d, fut);
    symbolsRepo.upsert(d, { ...eq, symbol: "NIFTY1!" });
    expect(symbolsRepo.get(d, "NIFTY1!")!.kind).toBeUndefined();
    expect(symbolsRepo.get(d, "NIFTY1!")!.lots).toBeUndefined();
  });
});

describe("B1 — futures settings are stored, NULL = not configured", () => {
  it("a fresh DB has none (futures stay off); update / clear round-trip", () => {
    const d = db();
    expect(futuresSettingsRepo.get(d)).toEqual({});
    futuresSettingsRepo.update(d, { futLeverageCap: 2, maxRiskPerTrade: 20_000, riskBudgetMode: "daily", futLastEntry: "15:00", futExpiryCutoff: "14:30", futMarginMaxAgeS: 600, futEntryLimitBufferPct: 0.1, stopFlattenAttempts: 2, futEntryTtlS: 45 });
    expect(futuresSettingsRepo.get(d)).toEqual({ futLeverageCap: 2, maxRiskPerTrade: 20_000, riskBudgetMode: "daily", futLastEntry: "15:00", futExpiryCutoff: "14:30", futMarginMaxAgeS: 600, futEntryLimitBufferPct: 0.1, stopFlattenAttempts: 2, futEntryTtlS: 45 });
    futuresSettingsRepo.update(d, { futLeverageCap: null });
    expect(futuresSettingsRepo.get(d).futLeverageCap).toBeUndefined();
    expect(settingsRepo.get(d)).toEqual(settingsRepo.get(db())); // the equity Settings are untouched
  });
  it("the morning futures margin budget lives on today's day_state", () => {
    const d = db();
    dayStateRepo.ensureToday(d, "2026-12-01");
    expect(dayStateRepo.futMarginBudget(d, "2026-12-01")).toBeNull();
    dayStateRepo.setFutMarginBudget(d, "2026-12-01", 500_000);
    expect(dayStateRepo.futMarginBudget(d, "2026-12-01")).toBe(500_000);
    expect(dayStateRepo.futMarginBudget(d, "2026-12-02")).toBeNull(); // re-confirmed each morning
    expect("futMarginBudget" in dayStateRepo.get(d, "2026-12-01")!).toBe(false); // DayState unchanged
  });
});

describe("B1 — the pending FUT row carries its risk, entry estimate and exit spec", () => {
  it("getActive reports riskAtStop, the entry estimate as entryPrice, and the capital charge", () => {
    const d = db();
    positionsRepo.insertPending(d, {
      symbol: "NIFTY1!", qty: 130, product: "MIS", entryOrderId: null, slPct: 1, targetPct: 2, mode: "paper", instrument: NIFTY_DEC,
      capitalCharge: 380_000, riskAtStop: 13_000, entryEstimate: 25_700, exit: { mode: "points", sl: 100, target: 200 },
    });
    const [p] = positionsRepo.getActive(d);
    expect(p).toMatchObject({ symbol: "NIFTY1!", qty: 130, entryPrice: 25_700, kind: "FUT", underlying: "NIFTY", lotSize: 65, capitalCharge: 380_000, riskAtStop: 13_000 });
    expect(positionsRepo.exitSpecOf(d, 1)).toEqual({ mode: "points", sl: 100, target: 200 });
  });
  it("an equity pending row is unchanged (no riskAtStop key, entryPrice 0 before the fill)", () => {
    const d = db();
    positionsRepo.insertPending(d, { symbol: "RELIANCE", qty: 10, product: "MIS", entryOrderId: null, slPct: 1, targetPct: 2 });
    const [p] = positionsRepo.getActive(d);
    expect(p!.entryPrice).toBe(0);
    expect("riskAtStop" in p!).toBe(false);
  });
});

describe("B1 — the API validates and stores futures config", () => {
  async function app() {
    const d = db();
    settingsRepo.update(d, { webhookSecret: "s" });
    const a = createApp({ broker: new MockBroker(), db: d, now: () => NOW, auth: { password: "pw", sessionSecret: "x".repeat(32) } });
    const login = await a.fetch(new Request("http://localhost/api/login", { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ password: "pw" }) }));
    const cookie = login.headers.get("set-cookie")!.split(";")[0]!;
    const call = (path: string, method: string, body?: unknown) =>
      a.fetch(new Request(`http://localhost${path}`, { method, headers: { "content-type": "application/json", cookie }, ...(body !== undefined ? { body: JSON.stringify(body) } : {}) }));
    return { d, a, call };
  }
  const body = { ...fut } as Record<string, unknown>;

  it("POST /api/symbols stores a valid FUT symbol (qty may be omitted)", async () => {
    const { d, a, call } = await app();
    const { qty: _q, ...noQty } = body;
    const r = await call("/api/symbols", "POST", noQty);
    expect(r.status).toBe(200);
    expect(symbolsRepo.get(d, "NIFTY1!")).toMatchObject({ kind: "FUT", underlying: "NIFTY", lots: 2, exitMode: "points", slPoints: 100, bandRef: "chart_contract", rollDaysBeforeExpiry: 3 });
    await a.worker.stop(1000);
  });

  it("refuses bad FUT configs, and futures fields on an equity symbol", async () => {
    const { d, a, call } = await app();
    const bad: [Record<string, unknown>, RegExp][] = [
      [{ ...body, lots: 0 }, /lots/],
      [{ ...body, underlying: "" }, /underlying/],
      [{ ...body, bandRef: undefined }, /bandRef/],
      [{ ...body, bandRef: "sideways" }, /bandRef/],
      [{ ...body, exitMode: "points", slPoints: 0 }, /slPoints/],
      [{ ...body, rollDaysBeforeExpiry: -1 }, /rollDaysBeforeExpiry/],
      [{ ...body, product: "CNC" }, /product/],
      [{ ...eq, lots: 2 }, /futures/],
      [{ ...eq, exitMode: "points", slPoints: 5, targetPoints: 10 }, /points/],
    ];
    for (const [b, msg] of bad) {
      const r = await call("/api/symbols", "POST", b);
      expect(r.status).toBe(400);
      expect(JSON.stringify(await r.json())).toMatch(msg);
    }
    expect(symbolsRepo.list(d)).toEqual([]);
    await a.worker.stop(1000);
  });

  it("GET / PUT /api/futures-settings validates (ranges, HH:MM, futLastEntry ≤ futSquareOffTime, the policy + watchdog bounds)", async () => {
    const { d, a, call } = await app();
    expect(await (await call("/api/futures-settings", "GET")).json()).toEqual({ settings: {} });
    const ok = await call("/api/futures-settings", "PUT", { futLeverageCap: 2, maxRiskPerTrade: 20_000, futLastEntry: "15:00", futExpiryCutoff: "14:30", futStopLimitGapPct: 0.5, futEntryTtlS: 30 });
    expect(ok.status).toBe(200);
    expect(futuresSettingsRepo.get(d)).toMatchObject({ futLeverageCap: 2, futLastEntry: "15:00" });
    for (const [b, msg] of [
      [{ futLeverageCap: 0 }, /futLeverageCap/],
      [{ futLastEntry: "25:00" }, /futLastEntry/],
      [{ futLastEntry: "15:12" }, /futLastEntry.*futSquareOffTime/], // default futSquareOffTime 15:10
      [{ futStopLimitGapPct: 2.5 }, /stopLimitGapPct/],
      [{ futEntryLimitBufferPct: 3 }, /entryLimitBufferPct/],
      [{ stopFlattenAttempts: 0 }, /stopFlattenAttempts/],
      [{ riskBudgetMode: "weekly" }, /riskBudgetMode/],
      [{ futCarryEnabled: true }, /futCarryEnabled/], // only F7 may turn carry on
    ] as [Record<string, unknown>, RegExp][]) {
      const r = await call("/api/futures-settings", "PUT", b);
      expect(r.status).toBe(400);
      expect(JSON.stringify(await r.json())).toMatch(msg);
    }
    expect((await call("/api/futures-settings", "PUT", { futLeverageCap: null })).status).toBe(200);
    expect(futuresSettingsRepo.get(d).futLeverageCap).toBeUndefined();
    await a.worker.stop(1000);
  });

  it("POST /api/capital confirms the futures margin budget with the capital (optional; positive)", async () => {
    const { d, a, call } = await app();
    expect((await call("/api/capital", "POST", { amount: 1_000_000, futMarginBudget: 400_000 })).status).toBe(200);
    expect(dayStateRepo.get(d, "2026-12-01")).toMatchObject({ capitalConfirmed: true });
    expect(dayStateRepo.futMarginBudget(d, "2026-12-01")).toBe(400_000);
    expect((await call("/api/capital", "POST", { amount: 1_000_000, futMarginBudget: -1 })).status).toBe(400);
    expect((await call("/api/capital", "POST", { amount: 1_000_000 })).status).toBe(200);
    expect(dayStateRepo.futMarginBudget(d, "2026-12-01")).toBe(400_000); // omitted → unchanged
    await a.worker.stop(1000);
  });
});
