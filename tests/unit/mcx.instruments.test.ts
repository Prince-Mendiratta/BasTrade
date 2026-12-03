// MCX M3b — the live instrument resolver loads MCX futures (03 §2.4, §3.2, §3.8, §3.9; §4 "M3").
// Written BEFORE the code.
//
// Facts pinned, from a verbatim excerpt of Angel's 3 Dec 2026 scrip master
// (tests/fixtures/mcx/scripmaster-mcx-excerpt.json):
//   • MCX commodity futures are exch_seg "MCX" + instrumenttype "FUTCOM". The same master has NCO
//     (NSE commodity) rows with the SAME names (CRUDEOIL, GOLD, GOLDM, ZINC, …): they never load as MCX,
//     and an MCX name never merges into the NFO name-only futures list (index by exchange:underlying).
//   • CRUDEOIL is monthly and cash-settled; GOLD is bi-monthly (Dec → Feb → Apr) with a delivery tender
//     period and Angel's pre-tender block; resolution is M3a's resolveMcxFuture on M2's McxCalendar.
//   • The rupee multiplier is NOT in the master: the snapshot carries the spec table's
//     qtyUnit / pointValue PER QTY UNIT (GOLDM 0.1, GOLD 100, ZINC 1000, CRUDEOIL 1).
//   • A lotsize that disagrees with the spec table fails closed for THAT underlying only — the build
//     never throws (a P1 is raised from the issue report, not a boot-stopping throw).
//   • THE GATE STAYS SHUT: the production resolver is built from TRADED_EXCHANGES (NSE + NFO), which
//     keeps no MCX contract. NSE / NFO resolution is byte-identical with or without MCX loaded.

import { describe, it, expect, afterEach } from "bun:test";
import { buildResolver, snapshotOf, type ScripMasterRow } from "../../src/broker/instruments.ts";
import { DeferredResolver } from "../../src/broker/deferredResolver.ts";
import {
  countMcxFutcom,
  enabledMcxFutures,
  mcxMasterIssue,
  mcxResolverCalendar,
  refreshMcxDevolvement,
} from "../../src/broker/mcxInstruments.ts";
import { TRADED_EXCHANGES } from "../../src/market/segment.ts";
import { McxError } from "../../src/market/mcx/index.ts";
import {
  McxCalendar,
  mcxCalendar,
  mcxDevolvementFromMaster,
  setMcxCalendarForTests,
  setMcxDevolvementFromMaster,
} from "../../src/util/mcxCalendar.ts";
import type { SymbolConfig } from "../../src/engine/types.ts";
import { NFO_ROWS } from "../helpers/nfo.ts";
import { loadMcxExcerpt, mcxTestCalendar } from "../helpers/mcx.ts";

const EXCERPT = loadMcxExcerpt() as unknown as ScripMasterRow[];
const ROWS: ScripMasterRow[] = [...NFO_ROWS, ...EXCERPT];
const ALL = ["NSE", "NFO", "MCX"] as const;
const mcx = () => buildResolver(ROWS, ALL);

function codeOf(fn: () => unknown): string | undefined {
  try {
    fn();
  } catch (e) {
    return e instanceof McxError ? e.code : `not an McxError: ${String(e)}`;
  }
  return undefined;
}

afterEach(() => {
  setMcxCalendarForTests(null);
  setMcxDevolvementFromMaster(null);
});

describe("the scrip master loads MCX FUTCOM rows (exch_seg MCX only), keyed MCX:<underlying>", () => {
  it("byKey finds an MCX future by MCX:<token> with its tick, lot, freeze, qtyUnit and pointValue", () => {
    const c = mcx().byKey({ exchange: "MCX", token: "576264" });
    expect(c).toEqual({
      tradingsymbol: "CRUDEOIL18DEC26FUT",
      symboltoken: "576264",
      tickSize: 1,
      exchange: "MCX",
      kind: "FUT",
      underlying: "CRUDEOIL",
      expiry: "2026-12-18",
      lotSize: 100,
      instrumentType: "FUTCOM",
      freezeQty: 10000,
      qtyUnit: "units",
      pointValue: 1,
    });
  });

  it("the NCO rows that share a name never load: their tokens are unknown on MCX and on every key", () => {
    const r = mcx();
    // NCO CRUDEOIL26DECFUT (135332) and GOLDM26DECFUT (121613): never an MCX contract.
    expect(() => r.byKey({ exchange: "MCX", token: "135332" })).toThrow();
    expect(() => r.byKey({ exchange: "MCX", token: "121613" })).toThrow();
    // and never an "NCO" key either: NCO is not a traded exchange
    expect(() => r.byKey({ exchange: "NCO" as never, token: "135332" })).toThrow();
  });

  it("a name present on two exchanges (CRUDEOIL on MCX and NCO) resolves to the MCX contract only", () => {
    const c = mcx().resolveMcxFuture("CRUDEOIL", "2026-12-03");
    expect(c.symboltoken).toBe("576264"); // MCX, not NCO's 135332
    expect(c.exchange).toBe("MCX");
  });

  it("an MCX name never merges into the NFO name-only futures list", () => {
    const r = mcx();
    expect(() => r.resolveFuture("CRUDEOIL", "2026-12-03", 0)).toThrow();
    expect(() => r.resolveFuture("GOLDM", "2026-12-03", 0)).toThrow();
    expect(() => r.resolveFuture("MCX:CRUDEOIL", "2026-12-03", 0)).toThrow();
  });

  it("out-of-scope FUTCOM rows (agri, GOLDTEN), MCX options, COMDTY and the MCX index future never load", () => {
    const r = mcx();
    expect(codeOf(() => r.resolveMcxFuture("COTTON", "2026-12-03"))).toBe("unknown_commodity");
    expect(codeOf(() => r.resolveMcxFuture("GOLDTEN", "2026-12-03"))).toBe("unknown_commodity");
    expect(() => r.byKey({ exchange: "MCX", token: "585916" })).toThrow(); // CRUDEOIL OPTFUT
    expect(() => r.byKey({ exchange: "MCX", token: "114" })).toThrow(); // GOLD COMDTY
    expect(() => r.byKey({ exchange: "MCX", token: "585860" })).toThrow(); // MCXBULLDEX FUTIDX
    expect(r.mcxMaster()!.ignoredUnderlyings).toEqual(["COTTON", "GOLDTEN", "MENTHAOIL"]);
  });

  it("countMcxFutcom counts MCX FUTCOM rows only (not NCO, not options, not FUTIDX)", () => {
    expect(countMcxFutcom(ROWS)).toBe(39);
    expect(countMcxFutcom(NFO_ROWS)).toBe(0);
  });

  it("an exchange test row is dropped like NSE's", () => {
    const test: ScripMasterRow = { token: "999001", symbol: "011NSETEST", name: "011NSETEST", exch_seg: "MCX", tick_size: "100.000000", expiry: "18DEC2026", lotsize: "100", instrumenttype: "FUTCOM", strike: "0.000000", freeze_qty: "10000" };
    expect(countMcxFutcom([...ROWS, test])).toBe(39);
    expect(() => buildResolver([...ROWS, test], ALL).byKey({ exchange: "MCX", token: "999001" })).toThrow();
  });
});

describe("live resolution: M3a's resolveMcxFuture on M2's McxCalendar", () => {
  it("CRUDEOIL (monthly, cash): the front contract; from its expiry day (rollDays 1) the next month", () => {
    const r = mcx();
    expect(r.resolveMcxFuture("CRUDEOIL", "2026-12-03").tradingsymbol).toBe("CRUDEOIL18DEC26FUT");
    expect(r.resolveMcxFuture("CRUDEOIL", "2026-12-17").tradingsymbol).toBe("CRUDEOIL18DEC26FUT");
    expect(r.resolveMcxFuture("CRUDEOIL", "2026-12-18").tradingsymbol).toBe("CRUDEOIL19JAN27FUT");
    expect(r.resolveMcxFuture("CRUDEOIL", "2026-12-03", { nth: 2 }).tradingsymbol).toBe("CRUDEOIL19JAN27FUT");
    // the key form works too
    expect(r.resolveMcxFuture("MCX:CRUDEOIL", "2026-12-03").symboltoken).toBe("576264");
  });

  it("GOLD (bi-monthly, delivery): Dec is blocked on 3 Dec → Feb; 'next' is two months out (Apr)", () => {
    const r = mcx();
    expect(r.resolveMcxFuture("GOLD", "2026-12-03").tradingsymbol).toBe("GOLD05FEB27FUT");
    expect(r.resolveMcxFuture("GOLD", "2026-12-03", { nth: 2 }).tradingsymbol).toBe("GOLD05APR27FUT");
  });

  it("a tender-window date: GOLDM on 4 Jan 2027 (tender from 1 Jan) skips Jan for Feb; naming Jan is refused", () => {
    const r = mcx();
    expect(r.resolveMcxFuture("GOLDM", "2027-01-04").tradingsymbol).toBe("GOLDM05FEB27FUT");
    expect(codeOf(() => r.resolveMcxFuture("GOLDM", "2027-01-04", { contract: "GOLDM05JAN27FUT" }))).toBe("restricted");
    // Angel's pre-tender block (5 trading days before the 3-day tender) already covers 23 Dec
    expect(r.resolveMcxFuture("GOLDM", "2026-12-23").tradingsymbol).toBe("GOLDM05FEB27FUT");
    expect(r.resolveMcxFuture("GOLDM", "2026-12-21").tradingsymbol).toBe("GOLDM05JAN27FUT");
  });

  it("the default calendar is the process McxCalendar (mcxCalendar()): an extra holiday moves the window", () => {
    const r = mcx();
    // With the built-in calendar, 21 Dec is before GOLDM Jan's roll window (from 22 Dec).
    expect(r.resolveMcxFuture("GOLDM", "2026-12-21").tradingsymbol).toBe("GOLDM05JAN27FUT");
    // Close 28–31 Dec: counting back from the 5 Jan expiry reaches 21 Dec sooner → Jan is refused then.
    setMcxCalendarForTests(
      new McxCalendar({
        extraHolidays: ["2026-12-28", "2026-12-29", "2026-12-30", "2026-12-31"].map((date) => ({ date, name: "test", morning: "closed" as const, evening: "closed" as const, verified: true, source: "test" })),
      }),
    );
    expect(r.resolveMcxFuture("GOLDM", "2026-12-21").tradingsymbol).toBe("GOLDM05FEB27FUT");
  });

  it("a calendar passed in the rule wins over the process calendar", () => {
    const r = mcx();
    expect(r.resolveMcxFuture("CRUDEOIL", "2026-12-18", { calendar: mcxTestCalendar, rollDays: 0 }).tradingsymbol).toBe("CRUDEOIL18DEC26FUT");
  });

  it("mcxResolverCalendar counts on the McxCalendar's trading days, complete only as far as its holidays and data", () => {
    const cal = mcxCalendar();
    const rc = mcxResolverCalendar(cal);
    expect(rc.isTradingDay("2026-12-25")).toBe(false); // Christmas: MCX closed
    expect(rc.isTradingDay("2026-11-24")).toBe(true); // Guru Nanak: evening session
    expect(rc.completeUntil).toBe(cal.holidaysCompleteUntil);
  });

  it("refusals are McxErrors with M3a's codes; an unknown underlying never falls back to anything", () => {
    const r = mcx();
    expect(codeOf(() => r.resolveMcxFuture("NIFTY", "2026-12-03"))).toBe("unknown_commodity");
    expect(codeOf(() => r.resolveMcxFuture("NFO:CRUDEOIL", "2026-12-03"))).toBe("unknown_commodity");
    expect(codeOf(() => r.resolveMcxFuture("CRUDEOIL", "2026-12-03", { contract: "GOLDM05JAN27FUT" }))).toBe("underlying_mismatch");
  });
});

describe("quantity semantics reach the snapshot through snapshotOf (03 §3.9)", () => {
  it("GOLDM 0.1 and ZINC 1000 per qty unit, qtyUnit units; GOLD 100; CRUDEOIL 1", () => {
    const r = mcx();
    expect(snapshotOf(r.resolveMcxFuture("GOLDM", "2026-12-03"))).toEqual({
      kind: "FUT", underlying: "GOLDM", exchange: "MCX", token: "578779", tradingsymbol: "GOLDM05JAN27FUT", lotSize: 100, tickSize: 1,
      expiry: "2027-01-05", qtyUnit: "units", pointValue: 0.1,
    });
    expect(snapshotOf(r.resolveMcxFuture("ZINC", "2026-12-03"))).toMatchObject({ exchange: "MCX", lotSize: 5, tickSize: 0.05, qtyUnit: "units", pointValue: 1000 });
    expect(snapshotOf(r.resolveMcxFuture("GOLD", "2026-12-03"))).toMatchObject({ lotSize: 1, qtyUnit: "units", pointValue: 100 });
    expect(snapshotOf(r.resolveMcxFuture("CRUDEOIL", "2026-12-03"))).toMatchObject({ lotSize: 100, qtyUnit: "units", pointValue: 1 });
  });

  it("freezeQty passes through as the master/spec maximum order size (M1 caps orders at freezeQty − 1)", () => {
    const r = mcx();
    expect(r.resolveMcxFuture("CRUDEOIL", "2026-12-03").freezeQty).toBe(10000);
    expect(r.resolveMcxFuture("GOLD", "2026-12-03").freezeQty).toBe(10);
    expect(r.resolveMcxFuture("ZINC", "2026-12-03").freezeQty).toBe(100);
  });
});

describe("the spec table is cross-checked against the master's lotsize: a mismatch fails closed for that underlying", () => {
  const bad = (): ScripMasterRow[] => ROWS.map((r) => (r.exch_seg === "MCX" && r.name === "GOLDM" && r.instrumenttype === "FUTCOM" && r.symbol === "GOLDM05FEB27FUT" ? { ...r, lotsize: "10" } : r));

  it("the build never throws; GOLDM refuses (master_invalid) and none of its tokens load; other commodities trade", () => {
    const r = buildResolver(bad(), ALL);
    expect(codeOf(() => r.resolveMcxFuture("GOLDM", "2026-12-03"))).toBe("master_invalid");
    expect(() => r.byKey({ exchange: "MCX", token: "578779" })).toThrow(); // GOLDM Jan: the whole commodity is poisoned
    expect(r.resolveMcxFuture("CRUDEOIL", "2026-12-03").tradingsymbol).toBe("CRUDEOIL18DEC26FUT");
    expect(r.resolveMcxFuture("GOLD", "2026-12-03").tradingsymbol).toBe("GOLD05FEB27FUT");
  });

  it("mcxMasterIssue reports the poisoned underlying and the reason (the P1 payload); null for a healthy master", () => {
    const issue = mcxMasterIssue(buildResolver(bad(), ALL).mcxMaster());
    expect(issue).not.toBeNull();
    expect(issue!.underlyings).toEqual(["GOLDM"]);
    expect(issue!.problems).toHaveLength(1);
    expect(issue!.problems[0]).toMatchObject({ underlying: "GOLDM", symbol: "GOLDM05FEB27FUT" });
    expect(String(issue!.problems[0]!.reason)).toMatch(/lotsize "10"/);
    expect(mcxMasterIssue(mcx().mcxMaster())).toBeNull();
    expect(mcxMasterIssue(null)).toBeNull();
  });
});

describe("THE GATE STAYS SHUT: the production resolver (TRADED_EXCHANGES) keeps no MCX contract", () => {
  it("built from TRADED_EXCHANGES: no MCX key, no MCX resolution, no MCX master", () => {
    const r = buildResolver(ROWS, TRADED_EXCHANGES);
    expect(() => r.byKey({ exchange: "MCX", token: "576264" })).toThrow();
    expect(() => r.resolveMcxFuture("CRUDEOIL", "2026-12-03")).toThrow(/MCX/);
    expect(r.mcxMaster()).toBeNull();
  });

  it("NSE / NFO resolution is identical with or without MCX loaded", () => {
    const a = buildResolver(ROWS, ["NSE", "NFO"]);
    const b = mcx();
    expect(b.resolve("RELIANCE")).toEqual(a.resolve("RELIANCE"));
    for (const [u, d, n] of [["NIFTY", "2026-12-03", 0], ["NIFTY", "2026-12-28", 3], ["BANKNIFTY", "2026-12-03", 0]] as const) {
      expect(b.resolveFuture(u, d, n)).toEqual(a.resolveFuture(u, d, n));
    }
    expect(b.byKey({ exchange: "NFO", token: "58875" })).toEqual(a.byKey({ exchange: "NFO", token: "58875" }));
    expect(b.byKey({ exchange: "NSE", token: "2885" })).toEqual(a.byKey({ exchange: "NSE", token: "2885" }));
  });

  it("the DeferredResolver forwards the MCX lookups", () => {
    const d = new DeferredResolver();
    expect(() => d.resolveMcxFuture("CRUDEOIL", "2026-12-03")).toThrow(/not loaded/);
    d.set(mcx());
    expect(d.resolveMcxFuture("CRUDEOIL", "2026-12-03").symboltoken).toBe("576264");
    expect(d.mcxMaster()!.heldUnderlyings).toContain("CRUDEOIL");
    d.set(buildResolver(NFO_ROWS, ["NSE", "NFO"]));
    expect(d.mcxMaster()).toBeNull();
  });
});

describe("devolvement days from each master (the M2 carry-over)", () => {
  it("refreshMcxDevolvement derives the master's MCX option expiries and feeds the process calendar", () => {
    const d = refreshMcxDevolvement(EXCERPT, "2026-12-03");
    expect(d.days.map((x) => x.date)).toEqual(["2026-12-16", "2026-12-29"]); // CRUDEOIL and GOLDM OPTFUT rows
    expect(mcxDevolvementFromMaster()).toBe(d);
    expect(mcxCalendar().devolvement("2026-12-16")).toBe("yes");
  });

  it("passes the previous derivation along (its expected set carries over)", () => {
    const first = refreshMcxDevolvement(EXCERPT, "2026-12-03");
    const second = refreshMcxDevolvement(EXCERPT, "2026-12-04");
    expect(second.expected).toEqual(first.expected);
    expect(second.knownFrom).toBe("2026-12-04");
  });

  it("a master with no MCX rows at all never throws (every expected underlying is missing: the safe side)", () => {
    const d = refreshMcxDevolvement(NFO_ROWS, "2026-12-03");
    expect(d.days).toEqual([]);
    expect(d.missing.length).toBeGreaterThan(0);
    expect(d.knownUntil).toBe("2026-12-02");
  });
});

describe("enabledMcxFutures — the enabled MCX symbols the refresh must keep resolvable", () => {
  const base: SymbolConfig = { symbol: "X", enabled: true, product: "MIS", qty: 0, slPct: 1, targetPct: 2, bandLowerPct: 1, bandUpperPct: 1, kind: "FUT", lots: 1, bandRef: "chart_contract" };
  it("picks FUT symbols named MCX:<ROOT>1!/2! or MCX:<ROOT><M><YYYY>; ignores NFO, equity and bad tickers", () => {
    const got = enabledMcxFutures([
      { ...base, symbol: "MCX:CRUDEOIL1!", underlying: "CRUDEOIL" },
      { ...base, symbol: "MCX:GOLD2!", underlying: "GOLD", rollDaysBeforeExpiry: 2 },
      { ...base, symbol: "MCX:GOLDMF2027", underlying: "GOLDM" },
      { ...base, symbol: "NIFTY1!", underlying: "NIFTY" },
      { ...base, symbol: "RELIANCE", kind: "EQ" },
      { ...base, symbol: "MCX:???", underlying: "X" },
    ]);
    expect(got).toEqual([
      { symbol: "MCX:CRUDEOIL1!", underlying: "CRUDEOIL", rule: { nth: 1 } },
      { symbol: "MCX:GOLD2!", underlying: "GOLD", rule: { nth: 2, rollDays: 2 } },
      { symbol: "MCX:GOLDMF2027", underlying: "GOLDM", rule: { contract: "GOLDMF2027" } },
    ]);
  });
});
