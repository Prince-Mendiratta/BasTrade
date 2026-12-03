// MCX M7a — the daily MCX supervision checks (src/execution/mcxChecks.ts), run on every supervisor
// tick (so at boot too), each page at most once per IST day (an audit marker survives restarts):
//   • reviewedThroughExpiry: P2 mcx_review_expiring 10 trading days ahead, P1 mcx_review_expired on
//     the day — over the ENABLED MCX underlyings; SILENT when MCX is disabled;
//   • M2 carry-over (b): devolvementFromMaster's `missing` → P1 mcx_devolvement_expected_missing
//     naming the underlyings, with the remedy — never a silent stall at asOf − 1;
//   • M2 carry-over (c): mcxCalendar().configIssues → P1 while MCX is enabled, P2 while it is not.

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
  const codes = () => alerts.map((a) => `${a.level}:${a.code}`);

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
    expect(alerts).toEqual([]);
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

  it("M2 (c): mcxCalendar().configIssues → P1 while MCX is enabled, listing the issues; once a day", () => {
    calendar = cal(['MCX_CLOSE_SWITCHES: ignored "2027-03-15=25:00" (expected …)', 'MCX_HOLIDAYS: "2026-12-25" reopens the morning and evening that MCX\'s list closes (Christmas); applied, check it']);
    clock = at("2027-01-04");
    checks().tick();
    checks().tick();
    const pages = alerts.filter((a) => a.code === "mcx_calendar_config_issue");
    expect(pages).toHaveLength(1);
    expect(pages[0]!.level).toBe("P1");
    expect(pages[0]!.payload.issues).toHaveLength(2);
    expect(String(pages[0]!.payload.fix)).toMatch(/MCX_/);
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

  it("every kind it raises has a trader label", () => {
    for (const k of ["mcx_review_expiring", "mcx_review_expired", "mcx_review_check_failed", "mcx_devolvement_expected_missing", "mcx_calendar_config_issue", "mcx_checks_error"]) {
      expect(ALERT_LABELS[k]).toBeDefined();
    }
  });
});
