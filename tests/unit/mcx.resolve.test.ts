// MCX M3a — which contract a NEW MCX entry trades (src/market/mcx/resolve.ts).
//
// Facts pinned (docs/research/2026-12-03-mcx/02 §1.5, 09 §4.2):
//   • Compulsory-delivery contracts have a staggered tender period = the last 3 trading days
//     (expiry included). Angel blocks fresh positions from the tender day and "five days prior to the
//     staggered period", so the restricted window is the last 3 + 5 = 8 trading days (N configurable).
//   • On 3 Dec 2026 GOLDM's Dec contract expires the next day: it must be refused and Jan picked.
//   • Crude oil and natural gas are cash-settled: no tender block, only the roll-days option.
//   • Expiries are READ from the master; the trading-day rule is injected (M2 brings the MCX calendar).

import { describe, it, expect } from "bun:test";
import {
  MCX_DEFAULT_BLOCK_DAYS_BEFORE_TENDER,
  MCX_DEFAULT_ROLL_DAYS,
  McxError,
  firstBlockedDayOf,
  mcxContractStatus,
  parseMcxMaster,
  resolveMcxFuture,
  tenderStartOf,
  type ResolveMcxOptions,
} from "../../src/market/mcx/index.ts";
import { loadMcxExcerpt, mcxTestTradingDay } from "../helpers/mcx.ts";

const master = parseMcxMaster(loadMcxExcerpt());
const base: ResolveMcxOptions = { master, isTradingDay: mcxTestTradingDay };

function codeOf(fn: () => unknown): string | undefined {
  try {
    fn();
  } catch (e) {
    return e instanceof McxError ? e.code : `not an McxError: ${String(e)}`;
  }
  return undefined;
}

function errorOf(fn: () => unknown): McxError {
  try {
    fn();
  } catch (e) {
    if (e instanceof McxError) return e;
    throw new Error(`expected an McxError, got ${String(e)}`);
  }
  throw new Error("expected a throw");
}

const pick = (u: string, date: string, opts: Partial<ResolveMcxOptions> = {}) =>
  resolveMcxFuture(u, date, { ...base, ...opts }).tradingsymbol;

describe("defaults", () => {
  it("roll 1 trading day; Angel's pre-tender block 5 trading days", () => {
    expect(MCX_DEFAULT_ROLL_DAYS).toBe(1);
    expect(MCX_DEFAULT_BLOCK_DAYS_BEFORE_TENDER).toBe(5);
  });
});

describe("resolveMcxFuture — energy (cash-settled, monthly)", () => {
  it("CRUDEOIL on 3 Dec 2026 trades the December contract", () => {
    const c = resolveMcxFuture("CRUDEOIL", "2026-12-03", base);
    expect([c.tradingsymbol, c.symboltoken, c.expiry]).toEqual(["CRUDEOIL18DEC26FUT", "576264", "2026-12-18"]);
  });

  it("stays on December until the roll window (default: never open on expiry day)", () => {
    expect(pick("CRUDEOIL", "2026-12-17")).toBe("CRUDEOIL18DEC26FUT");
    expect(pick("CRUDEOIL", "2026-12-18")).toBe("CRUDEOIL19JAN27FUT");
  });

  it("rollDays is configurable (0 = trade through expiry day; 2 = leave a day earlier)", () => {
    expect(pick("CRUDEOIL", "2026-12-18", { rollDays: 0 })).toBe("CRUDEOIL18DEC26FUT");
    expect(pick("CRUDEOIL", "2026-12-17", { rollDays: 2 })).toBe("CRUDEOIL19JAN27FUT");
    expect(pick("CRUDEOIL", "2026-12-16", { rollDays: 2 })).toBe("CRUDEOIL18DEC26FUT");
  });

  it("an expired contract is never picked", () => {
    expect(pick("CRUDEOIL", "2026-12-19")).toBe("CRUDEOIL19JAN27FUT");
    expect(pick("CRUDEOIL", "2026-12-21", { rollDays: 0 })).toBe("CRUDEOIL19JAN27FUT");
  });

  it("cash-settled contracts ignore Angel's pre-tender block", () => {
    // NATURALGAS28DEC26 expires Mon 28 Dec: Thu 24 Dec is only 2 trading days out (25 Dec closed).
    expect(pick("NATURALGAS", "2026-12-24")).toBe("NATURALGAS28DEC26FUT");
    expect(pick("NATURALGAS", "2026-12-24", { blockDaysBeforeTender: 20 })).toBe("NATURALGAS28DEC26FUT");
    expect(pick("NATURALGAS", "2026-12-28")).toBe("NATURALGAS25JAN27FUT");
  });

  it("a non-trading date counts from the next trading day (Sun 27 Dec → Mon 28 Dec, expiry day)", () => {
    expect(pick("NATURALGAS", "2026-12-27")).toBe("NATURALGAS25JAN27FUT");
    expect(pick("NATURALGAS", "2026-12-27", { rollDays: 0 })).toBe("NATURALGAS28DEC26FUT");
  });

  it("never picks the NCO crude row with the same name and expiry", () => {
    expect(resolveMcxFuture("CRUDEOIL", "2026-12-03", base).symboltoken).not.toBe("135332");
  });
});

describe("resolveMcxFuture — bullion and metals (compulsory delivery)", () => {
  it("GOLDM on 3 Dec 2026: Dec (expires 4 Dec) is refused, Jan is picked, NCO never", () => {
    const c = resolveMcxFuture("GOLDM", "2026-12-03", base);
    expect([c.tradingsymbol, c.symboltoken, c.expiry]).toEqual(["GOLDM05JAN27FUT", "578779", "2027-01-05"]);
    expect(c.symboltoken).not.toBe("121613"); // NCO GOLDM26DECFUT (29 Dec 2026)
  });

  it("GOLD is bi-monthly: on 3 Dec 2026 the next contract is February, never NCO's January", () => {
    const c = resolveMcxFuture("GOLD", "2026-12-03", base);
    expect([c.tradingsymbol, c.symboltoken]).toEqual(["GOLD05FEB27FUT", "559933"]);
  });

  it("SILVER on 3 Dec 2026 skips the 4 Dec contract to March", () => {
    expect(pick("SILVER", "2026-12-03")).toBe("SILVER05MAR27FUT");
  });

  it("SILVERM on 3 Dec 2026 trades February 2027 (not NCO's 31 Dec contract)", () => {
    const c = resolveMcxFuture("SILVERM", "2026-12-03", base);
    expect([c.tradingsymbol, c.symboltoken]).toEqual(["SILVERM26FEB27FUT", "564620"]);
    expect(c.symboltoken).not.toBe("122754");
  });

  it("SILVERM rolls to April 9 trading days before the 26 Feb 2027 expiry (8 blocked + 1 roll)", () => {
    expect(pick("SILVERM", "2027-02-15")).toBe("SILVERM26FEB27FUT");
    expect(pick("SILVERM", "2027-02-16")).toBe("SILVERM30APR27FUT");
  });

  it("base metals: ZINC on 3 Dec 2026 trades December (31 Dec is far away)", () => {
    expect(pick("ZINC", "2026-12-03")).toBe("ZINC31DEC26FUT");
    expect(resolveMcxFuture("ZINC", "2026-12-03", base).symboltoken).not.toBe("122418");
  });

  it("nth 2 is the tradable contract after the front (TradingView 2!)", () => {
    expect(pick("CRUDEOIL", "2026-12-03", { nth: 2 })).toBe("CRUDEOIL19JAN27FUT");
    expect(pick("GOLDM", "2026-12-03", { nth: 2 })).toBe("GOLDM05FEB27FUT");
    expect(pick("GOLDM", "2026-12-03", { nth: 1 })).toBe("GOLDM05JAN27FUT");
  });
});

describe("Angel's restricted window", () => {
  const goldmJan = master.contracts("GOLDM")[1]!;
  const goldmDec = master.contracts("GOLDM")[0]!;

  it("tender start = the 3rd trading day back from expiry, expiry included", () => {
    // Expiry Tue 5 Jan 2027: 5 Jan, 4 Jan, Fri 1 Jan (MCX trades its morning) → tender from 1 Jan.
    expect(tenderStartOf(goldmJan, mcxTestTradingDay)).toBe("2027-01-01");
    expect(tenderStartOf(goldmDec, mcxTestTradingDay)).toBe("2026-12-02");
  });

  it("first blocked day = 5 trading days before the tender start (25 Dec closed)", () => {
    expect(firstBlockedDayOf(goldmJan, mcxTestTradingDay)).toBe("2026-12-24");
    expect(firstBlockedDayOf(goldmJan, mcxTestTradingDay, 0)).toBe("2027-01-01");
    expect(firstBlockedDayOf(goldmDec, mcxTestTradingDay)).toBe("2026-11-25");
  });

  it("cash-settled contracts have neither", () => {
    const crude = master.contracts("CRUDEOIL")[0]!;
    expect(tenderStartOf(crude, mcxTestTradingDay)).toBeNull();
    expect(firstBlockedDayOf(crude, mcxTestTradingDay)).toBeNull();
  });

  it("GOLDM January: tradable to 22 Dec, roll window 23 Dec, blocked from 24 Dec", () => {
    expect(pick("GOLDM", "2026-12-22")).toBe("GOLDM05JAN27FUT");
    expect(pick("GOLDM", "2026-12-23")).toBe("GOLDM05FEB27FUT");
    expect(pick("GOLDM", "2026-12-23", { rollDays: 0 })).toBe("GOLDM05JAN27FUT");
    expect(pick("GOLDM", "2026-12-24", { rollDays: 0 })).toBe("GOLDM05FEB27FUT");
  });

  it("the block length is configurable (0 = tender period only)", () => {
    expect(pick("GOLDM", "2026-12-01", { blockDaysBeforeTender: 0, rollDays: 0 })).toBe("GOLDM04DEC26FUT");
    expect(pick("GOLDM", "2026-12-02", { blockDaysBeforeTender: 0, rollDays: 0 })).toBe("GOLDM05JAN27FUT");
    expect(pick("GOLDM", "2026-12-01")).toBe("GOLDM05JAN27FUT");
  });

  it("mcxContractStatus reports the state and the window's dates", () => {
    expect(mcxContractStatus(goldmDec, "2026-12-03", { isTradingDay: mcxTestTradingDay })).toEqual({
      contract: goldmDec,
      state: "blocked",
      tenderStart: "2026-12-02",
      firstBlockedDay: "2026-11-25",
      firstRollDay: "2026-11-24",
    });
    expect(mcxContractStatus(goldmJan, "2026-12-03", { isTradingDay: mcxTestTradingDay }).state).toBe("tradable");
    expect(mcxContractStatus(goldmJan, "2026-12-23", { isTradingDay: mcxTestTradingDay }).state).toBe("roll_window");
    expect(mcxContractStatus(goldmDec, "2026-12-07", { isTradingDay: mcxTestTradingDay }).state).toBe("expired");
    const crude = master.contracts("CRUDEOIL")[0]!;
    expect(mcxContractStatus(crude, "2026-12-03", { isTradingDay: mcxTestTradingDay })).toEqual({
      contract: crude,
      state: "tradable",
      tenderStart: null,
      firstBlockedDay: null,
      firstRollDay: "2026-12-18",
    });
    expect(mcxContractStatus(crude, "2026-12-18", { isTradingDay: mcxTestTradingDay, rollDays: 0 }).firstRollDay).toBeNull();
  });
});

describe("explicit-contract mode (the alert names the contract)", () => {
  it("resolves a TradingView contract ticker (syminfo.current_contract), with or without MCX:", () => {
    expect(pick("GOLDM", "2026-12-03", { contract: "GOLDMF2027" })).toBe("GOLDM05JAN27FUT");
    expect(pick("GOLDM", "2026-12-03", { contract: "MCX:GOLDMF2027" })).toBe("GOLDM05JAN27FUT");
    expect(pick("CRUDEOIL", "2026-12-03", { contract: "CRUDEOILZ2026" })).toBe("CRUDEOIL18DEC26FUT");
  });

  it("resolves Angel's exact tradingsymbol", () => {
    expect(pick("GOLDM", "2026-12-03", { contract: "GOLDM05JAN27FUT" })).toBe("GOLDM05JAN27FUT");
    expect(pick("GOLDM", "2026-12-03", { contract: "GOLDM05FEB27FUT" })).toBe("GOLDM05FEB27FUT");
  });

  it("refuses a restricted contract instead of substituting another", () => {
    const e = errorOf(() => resolveMcxFuture("GOLDM", "2026-12-03", { ...base, contract: "GOLDMZ2026" }));
    expect(e.code).toBe("restricted");
    expect(e.message).toMatch(/GOLDM04DEC26FUT/);
    expect(e.details?.state).toBe("blocked");
    expect(codeOf(() => pick("GOLDM", "2026-12-03", { contract: "GOLDM04DEC26FUT" }))).toBe("restricted");
  });

  it("refuses a contract in the roll window, and an expired one", () => {
    expect(codeOf(() => pick("CRUDEOIL", "2026-12-18", { contract: "CRUDEOILZ2026" }))).toBe("restricted");
    expect(pick("CRUDEOIL", "2026-12-18", { contract: "CRUDEOILZ2026", rollDays: 0 })).toBe("CRUDEOIL18DEC26FUT");
    const e = errorOf(() => pick("CRUDEOIL", "2026-12-21", { contract: "CRUDEOIL18DEC26FUT", rollDays: 0 }));
    expect([e.code, e.details?.state]).toEqual(["restricted", "expired"]);
  });

  it("refuses an unknown contract", () => {
    expect(codeOf(() => pick("GOLDM", "2026-12-03", { contract: "GOLDMZ2027" }))).toBe("unknown_contract");
    expect(codeOf(() => pick("GOLDM", "2026-12-03", { contract: "GOLDM05MAR27FUT" }))).toBe("unknown_contract");
    expect(codeOf(() => pick("GOLDM", "2026-12-03", { contract: "GOLDM26DECFUT" }))).toBe("unknown_contract"); // NCO format
    expect(codeOf(() => pick("GOLDM", "2026-12-03", { contract: "121613" }))).toBe("unknown_contract");
    expect(codeOf(() => pick("GOLDM", "2026-12-03", { contract: "" }))).toBe("unknown_contract");
  });

  it("refuses a contract of another commodity", () => {
    expect(codeOf(() => pick("GOLDM", "2026-12-03", { contract: "GOLDG2027" }))).toBe("underlying_mismatch");
    expect(codeOf(() => pick("GOLDM", "2026-12-03", { contract: "GOLD05FEB27FUT" }))).toBe("underlying_mismatch");
    expect(codeOf(() => pick("CRUDEOILM", "2026-12-03", { contract: "CRUDEOILZ2026" }))).toBe("underlying_mismatch");
  });

  it("refuses another exchange's prefix", () => {
    expect(codeOf(() => pick("GOLDM", "2026-12-03", { contract: "NCO:GOLDMF2027" }))).toBe("unknown_contract");
  });

  it("cannot be combined with nth", () => {
    expect(codeOf(() => pick("GOLDM", "2026-12-03", { contract: "GOLDMF2027", nth: 2 }))).toBe("bad_input");
  });
});

describe("failure modes (fail closed)", () => {
  it("an unknown commodity throws, even one the master lists (agri)", () => {
    expect(codeOf(() => pick("WHEAT", "2026-12-03"))).toBe("unknown_commodity");
    expect(codeOf(() => pick("COTTON", "2026-12-03"))).toBe("unknown_commodity");
    expect(codeOf(() => pick("MCXBULLDEX", "2026-12-03"))).toBe("unknown_commodity");
  });

  it("no tradable contract throws", () => {
    const onlyDec = parseMcxMaster(
      loadMcxExcerpt().filter((r) => !(r.exch_seg === "MCX" && r.name === "GOLDM" && r.expiry !== "04DEC2026")),
    );
    expect(codeOf(() => resolveMcxFuture("GOLDM", "2026-12-03", { ...base, master: onlyDec }))).toBe("no_tradable_contract");
    expect(codeOf(() => resolveMcxFuture("SILVERM", "2026-12-03", { ...base, nth: 2, master: onlyDec }))).toBe(
      undefined,
    );
    expect(codeOf(() => resolveMcxFuture("SILVER", "2026-12-03", { ...base, nth: 2 }))).toBe("no_tradable_contract");
  });

  it("a master that failed validation for the commodity throws master_invalid", () => {
    const bad = parseMcxMaster(
      loadMcxExcerpt().map((r) => (r.exch_seg === "MCX" && r.name === "GOLDM" ? { ...r, lotsize: "1" } : r)),
    );
    expect(codeOf(() => resolveMcxFuture("GOLDM", "2026-12-03", { ...base, master: bad }))).toBe("master_invalid");
    expect(codeOf(() => resolveMcxFuture("GOLDM", "2026-12-03", { ...base, master: bad, contract: "GOLDMF2027" }))).toBe(
      "master_invalid",
    );
    expect(resolveMcxFuture("CRUDEOIL", "2026-12-03", { ...base, master: bad }).tradingsymbol).toBe("CRUDEOIL18DEC26FUT");
  });

  it("bad inputs throw bad_input", () => {
    expect(codeOf(() => pick("GOLDM", "2026-13-01"))).toBe("bad_input");
    expect(codeOf(() => pick("GOLDM", "3 Dec 2026"))).toBe("bad_input");
    expect(codeOf(() => pick("GOLDM", "2026-02-30"))).toBe("bad_input");
    expect(codeOf(() => pick("GOLDM", "2026-12-03", { rollDays: -1 }))).toBe("bad_input");
    expect(codeOf(() => pick("GOLDM", "2026-12-03", { rollDays: 1.5 }))).toBe("bad_input");
    expect(codeOf(() => pick("GOLDM", "2026-12-03", { blockDaysBeforeTender: -1 }))).toBe("bad_input");
    expect(codeOf(() => pick("GOLDM", "2026-12-03", { nth: 3 as never }))).toBe("bad_input");
    expect(codeOf(() => pick("GOLDM", "2026-12-03", { isTradingDay: undefined as never }))).toBe("bad_input");
    expect(codeOf(() => pick("GOLDM", "2026-12-03", { master: undefined as never }))).toBe("bad_input");
  });

  it("a calendar with no trading days throws instead of looping forever", () => {
    expect(codeOf(() => pick("GOLDM", "2026-12-03", { isTradingDay: () => false }))).toBe("bad_input");
  });
});
