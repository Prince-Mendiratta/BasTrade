// MCX M7 (Part A) — the wiring behind `mcxEnabled` (03 §4 M7 items 1–3). Written BEFORE the code.
// Hermetic: the production wiring (wireApp) on an in-memory DB, a dead REST port, a fixture resolver.
//
//   • bootstrap fills M5's worker seams from the STORED settings: `mcx.settings` (M4's keys, MCX M8's
//     columns) and `mcx.offsets` (the trader's offsets). MCX off (the default) → every MCX alert SKIPs
//     segment_disabled; on → the stored MCX settings reach decide() (no budget → futures_not_configured);
//   • the feed, the margin cache and the feed-health labels plan an enabled MCX:<ticker> symbol ONLY when
//     MCX is on. Off → nothing planned and nothing paged (no P2 "MCX futures are not loaded" every boot);
//   • McxDailyChecks reads the stored switch (M7a's `enabled` hand-off), not gate 1's constant;
//   • src/index.ts builds the resolver and the scrip refresher from tradedExchanges(the stored switch).

import { describe, it, expect, afterEach } from "bun:test";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { enabledSymbolLabels, feedSubscriptions, futuresContractsToday, mcxWorkerDeps, wireApp } from "../../src/bootstrap.ts";
import { buildResolver, type InstrumentResolver, type ScripMasterRow } from "../../src/broker/instruments.ts";
import { angelSessionRepo, auditRepo, dayStateRepo, futuresSettingsRepo, settingsRepo, symbolsRepo } from "../../src/store/repositories.ts";
import type { SymbolConfig } from "../../src/engine/types.ts";
import { DEFAULT_MCX_EOD_OFFSETS } from "../../src/util/segmentTimes.ts";
import { McxCalendar, setMcxCalendarForTests } from "../../src/util/mcxCalendar.ts";
import { settledFetch } from "../helpers/settle.ts";
import { NFO_ROWS } from "../helpers/nfo.ts";
import { loadMcxExcerpt } from "../helpers/mcx.ts";

const ROOT = join(import.meta.dir, "..", "..");
const SECRET = "m7-gates";
const DATE = "2026-12-09"; // Wed: NSE trading day; MCX US-winter (close 23:55)
const at = (date: string, hhmm: string) => new Date(`${date}T${hhmm}:00+05:30`);
const bar = (date: string, hhmm: string) => at(date, hhmm).toISOString().replace(/\.\d{3}Z$/, "Z");

const ROWS = [...NFO_ROWS, ...(loadMcxExcerpt() as unknown as ScripMasterRow[])];
const MCX_RESOLVER = buildResolver(ROWS, ["NSE", "NFO", "MCX"]);
const PROD_RESOLVER = buildResolver(ROWS, ["NSE", "NFO"]);
const CRUDE_DEC = "MCX:576264";

const MCX_SYM: SymbolConfig = {
  symbol: "MCX:CRUDEOIL1!", enabled: true, product: "MIS", qty: 0, slPct: 1, targetPct: 2, bandLowerPct: 1, bandUpperPct: 1,
  allowShort: true, kind: "FUT", underlying: "CRUDEOIL", lots: 1, exitMode: "pct", bandRef: "traded",
};

const wired: ReturnType<typeof wireApp>[] = [];
function wire(clock: Date, resolver: InstrumentResolver = MCX_RESOLVER) {
  const w = wireApp({
    dbPath: ":memory:",
    auth: { password: "pw", sessionSecret: "s".repeat(32) },
    angel: { apiKey: "k", clientCode: "c", mpin: "1", totpSecret: "JBSWY3DPEHPK3PXP", restBaseUrl: "http://127.0.0.1:9", wsUrl: "ws://127.0.0.1:9" },
    resolver,
    now: () => clock,
    inbox: { autoStart: true },
  });
  wired.push(w);
  const db = w.db;
  settingsRepo.update(db, { killSwitch: true, webhookSecret: SECRET, totalCapital: 1_000_000, paperTotalCapital: 1_000_000, maxDailyLoss: 100_000, globalPaperMode: true });
  futuresSettingsRepo.update(db, { futLeverageCap: 5, maxRiskPerTrade: 60_000, riskBudgetMode: "daily", futMarginMaxAgeS: 600 });
  dayStateRepo.ensureToday(db, DATE);
  dayStateRepo.update(db, DATE, { capitalConfirmed: true });
  angelSessionRepo.set(db, { jwtToken: "j", feedToken: "f", generatedAt: clock.toISOString() });
  symbolsRepo.upsert(db, MCX_SYM);
  return w;
}
afterEach(async () => {
  for (const w of wired.splice(0)) {
    await w.app.worker.stop(1000);
    w.tracer.stop();
    w.db.close();
  }
  setMcxCalendarForTests(null);
});

const audits = (w: ReturnType<typeof wire>, like: string) => auditRepo.getAll(w.db).filter((a) => (a.reason ?? "").includes(like));
async function mcxAlert(w: ReturnType<typeof wire>, barTime: string) {
  const fetch = settledFetch(w.app, w.db);
  const res = await fetch(new Request("http://localhost/webhook", { method: "POST", body: JSON.stringify({ secret: SECRET, symbol: "CRUDEOIL1!", exchange: "MCX", price: 5_500, action: "BUY", barTime, strategyId: "kk-v9" }) }));
  expect(res.status).toBe(200);
  return (await res.json()) as { decision: string | null; reason: string | null };
}

describe("the worker seams are filled from the stored settings", () => {
  it("MCX off (a fresh DB): an MCX alert SKIPs segment_disabled", async () => {
    setMcxCalendarForTests(new McxCalendar());
    const w = wire(at(DATE, "20:00"));
    expect(await mcxAlert(w, bar(DATE, "19:55"))).toMatchObject({ decision: "SKIP", reason: "segment_disabled" });
  });

  it("MCX on (stored), no MCX margin budget: the stored MCX settings reach decide() → futures_not_configured", async () => {
    setMcxCalendarForTests(new McxCalendar());
    const w = wire(at(DATE, "20:00"));
    futuresSettingsRepo.update(w.db, { mcxEnabled: true });
    expect(await mcxAlert(w, bar(DATE, "19:50"))).toMatchObject({ decision: "SKIP", reason: "futures_not_configured" });
    // Switched off again (no restart): segment_disabled at once — the seam is re-read per alert.
    futuresSettingsRepo.update(w.db, { mcxEnabled: false });
    expect(await mcxAlert(w, bar(DATE, "19:45"))).toMatchObject({ decision: "SKIP", reason: "segment_disabled" });
  });

  it("mcxWorkerDeps(db): settings = the stored McxSettings keys only; offsets = the trader's (defaults when unset)", () => {
    const w = wire(at(DATE, "20:00"));
    const deps = mcxWorkerDeps(w.db);
    expect(deps.settings!()).toEqual({});
    expect(deps.offsets!()).toEqual({ ...DEFAULT_MCX_EOD_OFFSETS });
    futuresSettingsRepo.update(w.db, { mcxEnabled: true, mcxMarginBudget: 200_000, mcxLastEntry: "22:00", mcxSquareOffBeforeCutoffMin: 50, mcxEntryTtlS: 20 });
    expect(deps.settings!()).toEqual({ mcxEnabled: true, mcxMarginBudget: 200_000, mcxLastEntry: "22:00" });
    expect(deps.offsets!()).toEqual({ ...DEFAULT_MCX_EOD_OFFSETS, squareOffBeforeCutoffMin: 50 });
  });
});

describe("feed / margin cache / feed health plan MCX symbols only while MCX is on", () => {
  it("off: no MCX contract planned, and nothing paged", () => {
    const now = at(DATE, "10:00");
    const w = wire(now);
    const subs = feedSubscriptions(w.db, MCX_RESOLVER, now);
    expect(subs.filter((s) => s.symbol.startsWith("MCX:"))).toEqual([]);
    expect(futuresContractsToday(w.db, MCX_RESOLVER, now).filter((c) => c.exchange === "MCX")).toEqual([]);
    expect(enabledSymbolLabels(w.db, MCX_RESOLVER, now).map((l) => l.symbol)).not.toContain("MCX:CRUDEOIL1!");
    // Production's resolver (no MCX loaded) and MCX off: no P2 "MCX futures are not loaded" either.
    feedSubscriptions(w.db, PROD_RESOLVER, now);
    expect(audits(w, "feed_subscription_problem")).toEqual([]);
  });

  it("on: the active contract (and the next one) is subscribed, priced by the margin cache, and labelled", () => {
    const now = at(DATE, "10:00");
    const w = wire(now);
    futuresSettingsRepo.update(w.db, { mcxEnabled: true });
    const labels = feedSubscriptions(w.db, MCX_RESOLVER, now).map((s) => s.symbol);
    expect(labels).toContain(CRUDE_DEC);
    expect(futuresContractsToday(w.db, MCX_RESOLVER, now).map((c) => `${c.exchange}:${c.token}`)).toContain(CRUDE_DEC);
    expect(enabledSymbolLabels(w.db, MCX_RESOLVER, now)).toContainEqual({ symbol: "MCX:CRUDEOIL1!", label: CRUDE_DEC });
  });

  it("on, but the resolver has no MCX (enabled after boot): a P2 says so (the next refresh or a restart loads it)", () => {
    const now = at(DATE, "10:00");
    const w = wire(now, PROD_RESOLVER);
    futuresSettingsRepo.update(w.db, { mcxEnabled: true });
    feedSubscriptions(w.db, PROD_RESOLVER, now);
    expect(audits(w, "feed_subscription_problem").map((a) => a.payload)).toEqual([expect.stringMatching(/MCX:CRUDEOIL1!.*not loaded/)]);
  });
});

describe("McxDailyChecks reads the stored switch", () => {
  it("off: silent; on with no MCX master loaded: P2 mcx_review_check_failed", async () => {
    setMcxCalendarForTests(new McxCalendar());
    const w = wire(at(DATE, "10:00"), PROD_RESOLVER);
    await w.supervisorTick().catch(() => {});
    expect(audits(w, "mcx_review_check_failed")).toEqual([]);
    const w2 = wire(at(DATE, "10:00"), PROD_RESOLVER);
    futuresSettingsRepo.update(w2.db, { mcxEnabled: true });
    await w2.supervisorTick().catch(() => {});
    expect(audits(w2, "alert:P2:mcx_review_check_failed")).toHaveLength(1);
  });
});

describe("src/index.ts — gate 1 from the stored switch", () => {
  const index = readFileSync(join(ROOT, "src/index.ts"), "utf8");
  it("the resolver is built from tradedExchanges(mcxEnabledIn(db)), never a hard-coded MCX", () => {
    expect(index).toMatch(/exchanges: tradedExchanges\(mcxEnabledIn\(wired\.db\)\)/);
    expect(index).not.toMatch(/"MCX"/);
  });
  it("the scrip refresher re-reads it on every refresh (enabling MCX takes effect at the next refresh)", () => {
    expect(index).toMatch(/exchanges: \(\) => tradedExchanges\(mcxEnabledIn\(wired\.db\)\)/);
  });
});
