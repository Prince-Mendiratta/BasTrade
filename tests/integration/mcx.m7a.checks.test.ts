// MCX M7a — the daily MCX supervision checks (src/execution/mcxChecks.ts), run on every supervisor
// tick (so at boot too), each page at most once per IST day (an audit marker survives restarts):
//   • reviewedThroughExpiry: P2 mcx_review_expiring 10 trading days ahead, P1 mcx_review_expired on
//     the day — over the ENABLED MCX underlyings; SILENT when MCX is disabled;
//   • M2 carry-over (b): devolvementFromMaster's `missing` → P1 mcx_devolvement_expected_missing
//     naming the underlyings, with the remedy — never a silent stall at asOf − 1;
//   • M2 carry-over (c): mcxCalendar().configIssues → P1 while MCX is enabled, P2 while it is not;
//   • 2027 calendar batch: the calendar's coverage (holidays, verified closes, and the devolvement
//     range while MCX is on) ends within 15 days → P2 mcx_calendar_coverage_low, every day, enabled
//     or not (docs/research/2026-12-03-mcx/04-calendar-2027.md).

import { describe, it, expect, beforeEach, afterEach } from "bun:test";
import type { Database } from "bun:sqlite";
import { openDb } from "../../src/store/db.ts";
import { McxDailyChecks } from "../../src/execution/mcxChecks.ts";
import type { SupervisorAlert } from "../../src/execution/supervisor.ts";
import { McxCalendar, devolvementFromMaster, type McxDevolvementData } from "../../src/util/mcxCalendar.ts";
import { mcxSpec, type McxFutureContract, type McxMaster, type McxUnderlying } from "../../src/market/mcx/index.ts";
import type { SymbolConfig } from "../../src/engine/types.ts";
import { ALERT_LABELS } from "../../src/notify/labels.ts";

function contract(underlying: McxUnderlying, expiry: string, token: string): McxFutureContract {
  const s = mcxSpec(underlying);
  return Object.freeze({
    exchange: "MCX", kind: "FUT", instrumentType: "FUTCOM", key: `MCX:${underlying}`, underlying,
    tradingsymbol: `${underlying}-${expiry}`, symboltoken: token, expiry,
    lotSize: s.lotsizeExpected, tickSize: s.tick, freezeQty: s.freezeQtyExpected, qtyUnit: "units",
    pointValue: s.pointValuePerQtyUnit, pointValuePerLot: s.pointValuePerLot, settlement: s.settlement,
  } as McxFutureContract);
}
const NICKEL = [contract("NICKEL", "2027-04-21", "2"), contract("NICKEL", "2027-05-19", "3")];
const MASTER: McxMaster = {
  contracts: (u: string) => {
    if (u !== "NICKEL") throw new Error(`no ${u}`);
    return NICKEL;
  },
  byToken: () => undefined,
  problems: [],
  warnings: [],
  heldUnderlyings: ["NICKEL"],
  ignoredUnderlyings: [],
};

const SYMBOLS: SymbolConfig[] = [
  { symbol: "MCX:NICKEL1!", enabled: true, product: "MIS", qty: 1, slPct: 1, targetPct: 2, bandLowerPct: 5, bandUpperPct: 5, kind: "FUT", underlying: "NICKEL", lots: 1 },
  { symbol: "RELIANCE", enabled: true, product: "MIS", qty: 1, slPct: 1, targetPct: 2, bandLowerPct: 5, bandUpperPct: 5 },
];

/** 09:00 IST on `date`. */
const at = (date: string, hhmm = "09:00") => new Date(`${date}T${hhmm}:00.000+05:30`);

// The calendar the checks see: the built-in MCX data (no env), optionally with config issues.
const cal = (issues: string[] = []) => new McxCalendar({ configIssues: issues });

describe("MCX M7a — McxDailyChecks", () => {
  let db: Database;
  let alerts: SupervisorAlert[];
  let clock: Date;
  let enabled: boolean;
  let devolvement: McxDevolvementData | null;
  let calendar: McxCalendar;
  let master: McxMaster | null;

  const checks = () =>
    new McxDailyChecks({
      db,
      now: () => clock,
      enabled: () => enabled,
      master: () => master,
      calendar: () => calendar,
      devolvement: () => devolvement,
      symbols: () => SYMBOLS,
      alert: (a) => void alerts.push(a),
    });
  // The real calendar's coverage ends 31 Dec 2026, so every 2027 tick also raises the P2
  // mcx_calendar_coverage_low (tested in its own describe below): the other tests leave it out.
  const COVERAGE = "mcx_calendar_coverage_low";
  const codes = () => alerts.filter((a) => a.code !== COVERAGE).map((a) => `${a.level}:${a.code}`);

  beforeEach(() => {
    db = openDb(":memory:");
    alerts = [];
    clock = at("2027-04-09");
    enabled = true;
    devolvement = null;
    calendar = cal();
    master = MASTER;
  });
  afterEach(() => db.close());

  it("enabled: P1 mcx_review_expired on the stop day naming NICKEL, the contract and the remedy — once per day, across ticks and restarts", () => {
    checks().tick();
    clock = new Date(clock.getTime() + 15_000);
    checks().tick(); // a new instance = a restart: the audit marker holds
    expect(codes()).toEqual(["P1:mcx_review_expired"]);
    const p = alerts[0]!.payload;
    expect(p).toMatchObject({ symbol: "NICKEL", underlying: "NICKEL", contract: "NICKEL-2027-05-19", reviewedThroughExpiry: "2027-04-21", date: "2027-04-09" });
    expect(String(p.fix)).toContain("src/market/mcx/specs.ts");
    // the next IST day pages again (it is still stopped)
    clock = at("2027-04-12");
    checks().tick();
    expect(codes()).toEqual(["P1:mcx_review_expired", "P1:mcx_review_expired"]);
  });

  // The REAL MCX calendar's holiday list ends 31 Dec 2026, so M3a's resolver adds its buffer day to a
  // 2027 contract's windows: NICKEL APR is in its roll window from 8 Apr (not 9 Apr as on the
  // complete test calendar of tests/unit/mcx.m7a.review.test.ts) — the warning follows the resolver.
  it("enabled: P2 mcx_review_expiring 10 trading days ahead (25 Mar 2027 → stops 8 Apr on the real calendar)", () => {
    clock = at("2027-03-25");
    checks().tick();
    expect(codes()).toEqual(["P2:mcx_review_expiring"]);
    expect(alerts[0]!.payload).toMatchObject({ underlying: "NICKEL", date: "2027-04-08", tradingDaysLeft: 10 });
  });

  it("SILENT when MCX is disabled: no review page, no devolvement page (only the config issues, as P2)", () => {
    enabled = false;
    devolvement = { ...devolvementFromMaster([], "2027-04-09"), missing: ["GOLDM"] };
    checks().tick();
    expect(codes()).toEqual([]);
    calendar = cal(['MCX_HOLIDAYS: ignored "2027-13-01" (expected YYYY-MM-DD, …)']);
    clock = at("2027-04-12");
    checks().tick();
    expect(codes()).toEqual(["P2:mcx_calendar_config_issue"]);
  });

  it("enabled with no MCX master loaded: P2 mcx_review_check_failed (never a silent skip)", () => {
    master = null;
    checks().tick();
    expect(codes()).toEqual(["P2:mcx_review_check_failed"]);
    expect(String(alerts[0]!.payload.why)).toMatch(/master/);
  });

  it("M2 (b): a stalled devolvement expected set → P1 mcx_devolvement_expected_missing naming the underlyings, with the remedy; once a day", () => {
    clock = at("2027-01-04");
    // A partial master: option rows only for CRUDEOIL → every other expected underlying is missing.
    devolvement = devolvementFromMaster([{ exch_seg: "MCX", instrumenttype: "OPTFUT", name: "CRUDEOIL", expiry: "15JAN2027" }], "2027-01-04");
    expect(devolvement.missing.length).toBeGreaterThan(0);
    checks().tick();
    checks().tick();
    const pages = alerts.filter((a) => a.code === "mcx_devolvement_expected_missing");
    expect(pages).toHaveLength(1);
    expect(pages[0]!.level).toBe("P1");
    expect(pages[0]!.payload.underlyings).toEqual(devolvement.missing);
    expect(String(pages[0]!.payload.why)).toContain("GOLDM");
    expect(String(pages[0]!.payload.fix)).toMatch(/expected/);
  });

  it("M2 (b): nothing when no underlying is missing, or no master derivation has run yet", () => {
    clock = at("2027-01-04");
    devolvement = null;
    checks().tick();
    devolvement = { ...devolvementFromMaster([], "2027-01-04"), missing: [] };
    checks().tick();
    expect(alerts.filter((a) => a.code === "mcx_devolvement_expected_missing")).toEqual([]);
  });

  // Review nit 1 — an IGNORED entry is a P1 while MCX is enabled (the calendar MCX trades on is not
  // what was configured); an entry APPLIED with a warning ("applied, check it": a deliberate override)
  // is a P2, so it never pages P1 every day for as long as the override stands.
  const IGNORED = 'MCX_CLOSE_SWITCHES: ignored "2027-03-15=25:00" (expected …)';
  const APPLIED = 'MCX_HOLIDAYS: "2026-12-25" reopens the morning and evening that MCX\'s list closes (Christmas); applied, check it';

  it("M2 (c): configIssues while MCX is enabled → P1 mcx_calendar_config_ignored for the IGNORED entries, P2 mcx_calendar_config_issue for the APPLIED ones; once a day each", () => {
    calendar = cal([IGNORED, APPLIED]);
    clock = at("2027-01-04");
    checks().tick();
    checks().tick();
    const config = alerts.filter((a) => a.code.startsWith("mcx_calendar_config"));
    expect(config.map((a) => `${a.level}:${a.code}`)).toEqual(["P1:mcx_calendar_config_ignored", "P2:mcx_calendar_config_issue"]);
    expect(config[0]!.payload.issues).toEqual([IGNORED]);
    expect(config[1]!.payload.issues).toEqual([APPLIED]);
    for (const a of config) expect(String(a.payload.fix)).toMatch(/MCX_/);
  });

  it("M2 (c): only applied overrides while enabled → a P2 only, never a P1", () => {
    calendar = cal([APPLIED]);
    clock = at("2027-01-04");
    checks().tick();
    expect(alerts.filter((a) => a.code.startsWith("mcx_calendar_config")).map((a) => `${a.level}:${a.code}`)).toEqual(["P2:mcx_calendar_config_issue"]);
  });

  it("M2 (c): MCX disabled → every issue (ignored or applied) is one P2 mcx_calendar_config_issue", () => {
    enabled = false;
    calendar = cal([IGNORED, APPLIED]);
    clock = at("2027-01-04");
    checks().tick();
    expect(codes()).toEqual(["P2:mcx_calendar_config_issue"]);
    expect(alerts[0]!.payload.issues).toEqual([IGNORED, APPLIED]);
  });

  it("review nit 2 — mcx_checks_error is P2 only: a failing step pages it and the other steps still run; a failure before the steps never throws out of tick()", () => {
    calendar = cal([IGNORED]);
    const c = new McxDailyChecks({
      db, now: () => clock, enabled: () => true, master: () => master, calendar: () => calendar, devolvement: () => devolvement,
      symbols: () => {
        throw new Error("symbols store unreadable");
      },
      alert: (a) => void alerts.push(a),
    });
    c.tick();
    expect(codes()).toEqual(["P1:mcx_calendar_config_ignored", "P2:mcx_checks_error"]);
    expect(alerts[1]!.payload).toMatchObject({ step: "review" });
    alerts = [];
    const broken = new McxDailyChecks({
      db, now: () => at("2027-01-05"), enabled: () => true,
      calendar: () => {
        throw new Error("calendar build failed");
      },
      alert: (a) => void alerts.push(a),
    });
    expect(() => broken.tick()).not.toThrow();
    expect(codes()).toEqual(["P2:mcx_checks_error"]);
  });

  it("review nit 2 — bootstrap does not re-page mcx_checks_error as a P1 through tickAlert", async () => {
    const src = await Bun.file(new URL("../../src/bootstrap.ts", import.meta.url)).text();
    expect(src).toContain("mcxChecks.tick()");
    expect(src).not.toContain('tickAlert("mcx_checks_error"');
  });

  it("is throttled: a second tick within 5 minutes does not re-read the master", () => {
    let reads = 0;
    master = { ...MASTER, contracts: (u: string) => (reads++, MASTER.contracts(u)) };
    clock = at("2027-03-01");
    const c = checks();
    c.tick();
    const after = reads;
    expect(after).toBeGreaterThan(0);
    clock = new Date(clock.getTime() + 60_000);
    c.tick();
    expect(reads).toBe(after);
    clock = new Date(clock.getTime() + 5 * 60_000);
    c.tick();
    expect(reads).toBeGreaterThan(after);
  });

  it("every kind it raises has a trader label, and ONE level per kind with a matching tone (P1 → urgent, P2 → warn)", async () => {
    const LEVEL: Record<string, "P1" | "P2"> = {
      mcx_review_expired: "P1",
      mcx_devolvement_expected_missing: "P1",
      mcx_calendar_config_ignored: "P1",
      mcx_review_expiring: "P2",
      mcx_review_check_failed: "P2",
      mcx_calendar_config_issue: "P2",
      mcx_calendar_coverage_low: "P2",
      mcx_checks_error: "P2",
    };
    for (const [k, level] of Object.entries(LEVEL)) {
      expect(ALERT_LABELS[k]).toBeDefined();
      expect(`${k}:${ALERT_LABELS[k]!.tone}`).toBe(`${k}:${level === "P1" ? "urgent" : "warn"}`);
    }
    // Every emit site in the class uses exactly that level (no `cond ? "P1" : "P2"` left).
    const src = await Bun.file(new URL("../../src/execution/mcxChecks.ts", import.meta.url)).text();
    expect(src).not.toMatch(/\?\s*"P1"\s*:\s*"P2"/);
    const sites = [...src.matchAll(/alertOnce\([^,]+,\s*"(P[12])",\s*"([a-z0-9_]+)"/g)].map((m) => [m[2]!, m[1]!] as const);
    expect(sites.length).toBeGreaterThanOrEqual(8);
    for (const [k, level] of sites) expect(`${k}:${level}`).toBe(`${k}:${LEVEL[k]}`);
  });

  // ── 2027 calendar batch: P2 mcx_calendar_coverage_low, from 15 days before the calendar runs out ──
  // The engine refuses MCX entries on a date the calendar does not cover (mcxDayTimes().covered), so
  // without the 2027 holiday list MCX stops on 1 Jan 2027. The page is P2 (a list to add, not an
  // emergency yet), raised enabled or not (production has MCX off, and the list must be in before it
  // is turned on). The devolvement range counts only while MCX is on: with MCX off the master hook
  // that extends it never runs, so it would page every day with nothing a person can add.
  const coverage = () => alerts.filter((a) => a.code === COVERAGE);

  it("coverage: silent 16 days before the last covered day; P2 from 15 days before (16 Dec 2026), naming the date, the days left and the fix — once a day, across ticks and restarts", () => {
    enabled = false; // production today
    clock = at("2026-12-15");
    checks().tick();
    expect(coverage()).toEqual([]);
    clock = at("2026-12-16");
    checks().tick();
    clock = new Date(clock.getTime() + 15_000);
    checks().tick(); // a restart the same day: the audit marker holds
    expect(coverage().map((a) => a.level)).toEqual(["P2"]);
    const p = coverage()[0]!.payload;
    expect(p).toMatchObject({ date: "2026-12-16", completeUntil: "2026-12-31", daysLeft: 15, limitedBy: "holidays", mcxEnabled: false });
    expect(String(p.why)).toContain("15 days");
    expect(String(p.why)).toContain("2026-12-31");
    expect(String(p.fix)).toContain("MCX_HOLIDAYS");
    expect(String(p.fix)).toContain("MCX_CALENDAR_COMPLETE_UNTIL=2027-12-31");
    expect(String(p.fix)).toContain("04-calendar-2027.md");
    clock = at("2026-12-17");
    checks().tick();
    expect(coverage().map((a) => a.payload.daysLeft)).toEqual([15, 14]);
  });

  it("coverage: past the last covered day it says so (still P2, every day)", () => {
    clock = at("2027-01-04");
    checks().tick();
    expect(coverage()).toHaveLength(1);
    expect(coverage()[0]!).toMatchObject({ level: "P2", payload: { completeUntil: "2026-12-31", daysLeft: -4, limitedBy: "holidays", mcxEnabled: true } });
    expect(String(coverage()[0]!.payload.why)).toMatch(/ended/);
  });

  it("coverage: the devolvement range counts only while MCX is enabled", () => {
    calendar = new McxCalendar({ completeUntil: "2027-12-31" }); // the 2027 holidays declared; devolvement known to 29 Jan
    clock = at("2027-01-20");
    enabled = false;
    checks().tick();
    expect(coverage()).toEqual([]); // the next dataset, the close, is verified to 14 Mar: 53 days
    enabled = true;
    clock = at("2027-01-21");
    checks().tick();
    expect(coverage()).toHaveLength(1);
    const p = coverage()[0]!.payload;
    expect(p).toMatchObject({ completeUntil: "2027-01-29", daysLeft: 8, limitedBy: "devolvement_days", mcxEnabled: true });
    expect(String(p.fix)).toMatch(/scrip/);
  });

  it("coverage: the close switches name the inferred switch to confirm from MCX's circular", () => {
    calendar = new McxCalendar({ completeUntil: "2027-12-31", devolvementKnown: { from: "2026-12-03", until: "2027-04-30" } });
    clock = at("2027-03-01");
    checks().tick();
    expect(coverage()).toHaveLength(1);
    const p = coverage()[0]!.payload;
    expect(p).toMatchObject({ completeUntil: "2027-03-14", daysLeft: 13, limitedBy: "close_switches" });
    expect(String(p.fix)).toContain("MCX_CLOSE_SWITCHES=2027-03-15=23:30");
  });

  it("coverage: nothing while every dataset is covered more than 15 days ahead (3 Dec 2026: 28 days)", () => {
    clock = at("2026-12-03");
    checks().tick();
    expect(coverage()).toEqual([]);
  });
});
