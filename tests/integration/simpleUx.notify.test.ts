// Simple-UX (Dec 2026) — paper needs no morning capital click, so nothing nags about it:
//   • the 09:05 capital page stays silent when only the paper lane trades and a paper capital is saved;
//   • the digest has no "Capital was NOT confirmed" line then, and its checklist points to Start the day;
//   • the live lane still pages / reports exactly as before. Written BEFORE the code.

import { describe, it, expect, afterEach } from "bun:test";
import { openDb } from "../../src/store/db.ts";
import { settingsRepo, symbolsRepo } from "../../src/store/repositories.ts";
import { HealthModel } from "../../src/notify/health.ts";
import { HealthMonitor } from "../../src/notify/monitor.ts";
import { buildDigest } from "../../src/notify/digest.ts";
import { TradingCalendar } from "../../src/util/calendar.ts";
import { liveLaneInUse, paperCapitalStanding } from "../../src/execution/standingCapital.ts";

type Db = ReturnType<typeof openDb>;
const dbs: Db[] = [];
afterEach(() => {
  while (dbs.length) dbs.pop()!.close();
});

const DATE = "2026-12-03";
const cal = new TradingCalendar({ holidays: [], completeUntil: "2026-12-31" });

function db(opts: { globalPaper: boolean; paperCapital: number; symbolPaper?: boolean }): Db {
  const d = openDb(":memory:");
  dbs.push(d);
  settingsRepo.ensureDefault(d);
  settingsRepo.update(d, { globalPaperMode: opts.globalPaper, paperTotalCapital: opts.paperCapital });
  symbolsRepo.upsert(d, { symbol: "TCS", enabled: true, product: "MIS", qty: 1, slPct: 1, targetPct: 2, bandLowerPct: 0, bandUpperPct: 50, paperMode: opts.symbolPaper ?? false });
  return d;
}

function monitorAt905(d: Db) {
  const now = new Date("2026-12-03T03:35:00.000Z"); // 09:05 IST
  const health = new HealthModel({
    db: d,
    now: () => now,
    worker: { isStarted: () => true, inFlight: () => 0 },
    inMarketHours: () => false,
    session: () => ({ validToday: true, state: "valid" }),
    startedAt: now.getTime() - 3_600_000,
    thresholds: { backlogAlertMs: 120_000, processingAlertMs: 300_000, feedFreshMs: 60_000 },
  });
  const p1s: string[] = [];
  const mon = new HealthMonitor({ health, db: d, now: () => now, alert: (kind) => p1s.push(kind), notify: () => {}, isTradingDay: () => true, capitalAlertAt: "09:05", realertMs: 600_000 });
  mon.tick();
  return p1s;
}

describe("helpers", () => {
  it("paperCapitalStanding: a positive saved paper capital", () => {
    expect(paperCapitalStanding({ paperTotalCapital: 500_000 })).toBe(true);
    expect(paperCapitalStanding({ paperTotalCapital: 0 })).toBe(false);
    expect(paperCapitalStanding({ paperTotalCapital: Number.NaN })).toBe(false);
  });

  it("liveLaneInUse: global live AND an enabled symbol not flagged paper", () => {
    expect(liveLaneInUse(db({ globalPaper: true, paperCapital: 1 }))).toBe(false);
    expect(liveLaneInUse(db({ globalPaper: false, paperCapital: 1, symbolPaper: true }))).toBe(false);
    expect(liveLaneInUse(db({ globalPaper: false, paperCapital: 1 }))).toBe(true);
    const none = openDb(":memory:");
    dbs.push(none);
    expect(liveLaneInUse(none)).toBe(false); // no settings row: nothing trades live
  });
});

describe("the 09:05 capital page", () => {
  it("silent when only paper trades and a paper capital is saved", () => {
    expect(monitorAt905(db({ globalPaper: true, paperCapital: 500_000 }))).toEqual([]);
  });

  it("still pages for paper with no saved paper capital", () => {
    expect(monitorAt905(db({ globalPaper: true, paperCapital: 0 }))).toEqual(["capital_not_confirmed"]);
  });

  it("still pages when a symbol trades live", () => {
    expect(monitorAt905(db({ globalPaper: false, paperCapital: 500_000 }))).toEqual(["capital_not_confirmed"]);
  });
});

describe("the digest", () => {
  it("paper only with a saved paper capital: no 'NOT confirmed' line; the checklist says capital is automatic", () => {
    const html = buildDigest(db({ globalPaper: true, paperCapital: 500_000 }), { date: DATE, calendar: cal, autoMint: false, instance: "prod" });
    expect(html).not.toMatch(/Capital was NOT confirmed/);
    expect(html).not.toMatch(/Confirm the capital/);
    expect(html).toMatch(/Paper capital is confirmed automatically/);
    expect(html).toMatch(/Start the day before 09:10/);
  });

  it("live: the 'NOT confirmed' line and the capital step stay", () => {
    const html = buildDigest(db({ globalPaper: false, paperCapital: 500_000 }), { date: DATE, calendar: cal, autoMint: false, instance: "prod" });
    expect(html).toMatch(/Capital was NOT confirmed today/);
    expect(html).toMatch(/Confirm the capital before 09:10/);
  });
});
