// MCX M7a — the reviewedThroughExpiry warning (carried from the M3a review): a commodity stops
// trading SILENTLY once the contract the resolver would pick expires after the spec table's
// reviewedThroughExpiry (the resolver calls it "unreviewed" and never picks it). The pure check
// below finds the first trading day that happens, within N = 10 trading days:
//   • on the stop day (or after it) → P1 mcx_review_expired;
//   • 1..N trading days ahead       → P2 mcx_review_expiring;
// both name the commodity, the contract and the remedy (re-review src/market/mcx/specs.ts).
//
// NICKEL (delivery, tender 3 trading days, Angel's block 5, roll 1) is reviewed through 2027-04-21.
// Its APR contract (expiry Wed 21 Apr 2027) is blocked from Mon 12 Apr and in the roll window from
// Fri 9 Apr: from 9 Apr the resolver would pick MAY (expiry 19 May 2027, after the review) → stop day.

import { describe, it, expect } from "bun:test";
import { mcxSpec, type McxFutureContract, type McxMaster, type McxUnderlying } from "../../src/market/mcx/index.ts";
import { MCX_REVIEW_HORIZON_TRADING_DAYS, mcxReviewFindings, mcxWatchedUnderlyings, type McxWatchedUnderlying } from "../../src/market/mcx/reviewWatch.ts";
import { mcxTestCalendar } from "../helpers/mcx.ts";

function contract(underlying: McxUnderlying, expiry: string, token: string): McxFutureContract {
  const s = mcxSpec(underlying);
  const mon = ["JAN", "FEB", "MAR", "APR", "MAY", "JUN", "JUL", "AUG", "SEP", "OCT", "NOV", "DEC"][Number(expiry.slice(5, 7)) - 1];
  return Object.freeze({
    exchange: "MCX", kind: "FUT", instrumentType: "FUTCOM", key: `MCX:${underlying}`, underlying,
    tradingsymbol: `${underlying}${expiry.slice(8, 10)}${mon}${expiry.slice(2, 4)}FUT`, symboltoken: token, expiry,
    lotSize: s.lotsizeExpected, tickSize: s.tick, freezeQty: s.freezeQtyExpected, qtyUnit: "units",
    pointValue: s.pointValuePerQtyUnit, pointValuePerLot: s.pointValuePerLot, settlement: s.settlement,
  } as McxFutureContract);
}

function masterOf(byUnderlying: Partial<Record<McxUnderlying, McxFutureContract[]>>): McxMaster {
  return {
    contracts: (u: string) => {
      const list = byUnderlying[u as McxUnderlying];
      if (!list) throw new Error(`no contracts for ${u}`);
      return list;
    },
    byToken: () => undefined,
    problems: [],
    warnings: [],
    heldUnderlyings: Object.keys(byUnderlying) as McxUnderlying[],
    ignoredUnderlyings: [],
  };
}

const NICKEL = [contract("NICKEL", "2027-03-17", "1"), contract("NICKEL", "2027-04-21", "2"), contract("NICKEL", "2027-05-19", "3"), contract("NICKEL", "2027-06-16", "4")];
const CRUDE = [contract("CRUDEOIL", "2027-03-19", "11"), contract("CRUDEOIL", "2027-04-20", "12"), contract("CRUDEOIL", "2027-05-19", "13")];
const MASTER = masterOf({ NICKEL, CRUDEOIL: CRUDE });

const run = (today: string, watched: McxWatchedUnderlying[] = [{ underlying: "NICKEL", nth: 1 }]) =>
  mcxReviewFindings({ watched, master: MASTER, today, calendar: mcxTestCalendar });

describe("MCX M7a — mcxReviewFindings (pure)", () => {
  it("the horizon is 10 trading days", () => {
    expect(MCX_REVIEW_HORIZON_TRADING_DAYS).toBe(10);
  });

  it("nothing while the pick stays reviewed for the next 10 trading days (25 Mar: the 10th is 8 Apr)", () => {
    expect(run("2027-03-25")).toEqual({ findings: [], errors: [] });
  });

  it("P2 mcx_review_expiring once the stop day is within 10 trading days (26 Mar → 9 Apr), naming the commodity, contract and remedy", () => {
    const { findings, errors } = run("2027-03-26");
    expect(errors).toEqual([]);
    expect(findings).toHaveLength(1);
    const f = findings[0]!;
    expect(f).toMatchObject({
      kind: "mcx_review_expiring",
      level: "P2",
      underlying: "NICKEL",
      contract: "NICKEL19MAY27FUT",
      expiry: "2027-05-19",
      reviewedThroughExpiry: "2027-04-21",
      date: "2027-04-09",
      tradingDaysLeft: 10,
    });
    expect(f.fix).toContain("src/market/mcx/specs.ts");
    expect(f.why).toContain("NICKEL");
    expect(f.fix.length).toBeLessThanOrEqual(160); // the Telegram detail line is cut at 160
    expect(f.why.length).toBeLessThanOrEqual(160);
  });

  it("the day before the stop: P2 with 1 trading day left", () => {
    expect(run("2027-04-08").findings[0]).toMatchObject({ kind: "mcx_review_expiring", level: "P2", date: "2027-04-09", tradingDaysLeft: 1 });
  });

  it("P1 mcx_review_expired on the day trading would stop (9 Apr), and on every day after it", () => {
    for (const today of ["2027-04-09", "2027-04-12", "2027-04-21"]) {
      const { findings } = run(today);
      expect(findings).toHaveLength(1);
      expect(findings[0]).toMatchObject({ kind: "mcx_review_expired", level: "P1", underlying: "NICKEL", contract: "NICKEL19MAY27FUT", reviewedThroughExpiry: "2027-04-21" });
      expect(findings[0]!.fix).toContain("src/market/mcx/specs.ts");
    }
    expect(run("2027-04-09").findings[0]!.date).toBe("2027-04-09");
  });

  it("a weekend counts as the next trading day (as the resolver does): Sat 10 Apr → P1 (stopped)", () => {
    expect(run("2027-04-10").findings[0]).toMatchObject({ kind: "mcx_review_expired", level: "P1" });
  });

  it("the resolver itself agrees: on the stop day the commodity has no tradable contract", async () => {
    const { resolveMcxFuture } = await import("../../src/market/mcx/index.ts");
    expect(resolveMcxFuture("NICKEL", "2027-04-08", { master: MASTER, calendar: mcxTestCalendar }).expiry).toBe("2027-04-21");
    expect(() => resolveMcxFuture("NICKEL", "2027-04-09", { master: MASTER, calendar: mcxTestCalendar })).toThrow(/no tradable NICKEL contract/);
  });

  it("a 2! symbol watches the SECOND pick: NICKEL2! stops as soon as MAY would be its contract", () => {
    const { findings } = run("2027-03-25", [{ underlying: "NICKEL", nth: 2 }]);
    expect(findings[0]).toMatchObject({ kind: "mcx_review_expired", level: "P1", contract: "NICKEL19MAY27FUT" });
  });

  it("a commodity reviewed far ahead (CRUDEOIL, to 2028-03-20) is silent", () => {
    expect(run("2027-04-09", [{ underlying: "CRUDEOIL", nth: 1 }])).toEqual({ findings: [], errors: [] });
  });

  it("one commodity's failure is reported, never thrown, and never hides another's finding", () => {
    const { findings, errors } = run("2027-04-09", [
      { underlying: "GOLDM", nth: 1 }, // not in this master → throws inside
      { underlying: "NICKEL", nth: 1 },
    ]);
    expect(errors).toHaveLength(1);
    expect(errors[0]!.underlying).toBe("GOLDM");
    expect(findings.map((f) => f.underlying)).toEqual(["NICKEL"]);
  });
});

describe("MCX M7a — mcxWatchedUnderlyings: the ENABLED MCX underlyings of the symbol configs", () => {
  it("continuous tickers give the underlying and nth; NFO futures and equity are not MCX; disabled symbols are ignored; the largest nth wins", () => {
    const w = mcxWatchedUnderlyings([
      { symbol: "MCX:NICKEL1!", enabled: true, kind: "FUT", underlying: "NICKEL" },
      { symbol: "NICKEL2!", enabled: true, kind: "FUT" },
      { symbol: "CRUDEOIL1!", enabled: true, kind: "FUT" },
      { symbol: "GOLDM1!", enabled: false, kind: "FUT" },
      { symbol: "NIFTY1!", enabled: true, kind: "FUT", underlying: "NIFTY" },
      { symbol: "RELIANCE", enabled: true },
      { symbol: "ZINC-FUT", enabled: true, kind: "FUT", underlying: "ZINC" }, // no TradingView form: its underlying, nth 1
    ]);
    expect(w).toEqual([
      { underlying: "CRUDEOIL", nth: 1 },
      { underlying: "NICKEL", nth: 2 },
      { underlying: "ZINC", nth: 1 },
    ]);
  });
});
