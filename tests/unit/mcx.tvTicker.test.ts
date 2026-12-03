// MCX M3a — TradingView ticker → MCX underlying / contract (src/market/mcx/tvTicker.ts).
//
// Formats (docs/research/2026-12-03-mcx/02 §8.1): continuous `MCX:<ROOT>1!` / `2!`; single contracts
// `MCX:<ROOT><month code><YYYY>` (F Jan … Z Dec), e.g. CRUDEOILZ2026 = CRUDEOIL18DEC26FUT. The root is
// Angel's `name` for every in-scope commodity. Pine's `syminfo.current_contract` names the contract
// behind a `1!` chart; whether it carries the `MCX:` prefix is UNVERIFIED, so both are accepted.

import { describe, it, expect } from "bun:test";
import {
  McxError,
  parseMcxMaster,
  parseMcxTvTicker,
  resolveMcxTvTicker,
  tvContractTicker,
} from "../../src/market/mcx/index.ts";
import { loadMcxExcerpt, mcxTestTradingDay } from "../helpers/mcx.ts";

const master = parseMcxMaster(loadMcxExcerpt());
const opts = { master, isTradingDay: mcxTestTradingDay };

function codeOf(fn: () => unknown): string | undefined {
  try {
    fn();
  } catch (e) {
    return e instanceof McxError ? e.code : `not an McxError: ${String(e)}`;
  }
  return undefined;
}

describe("parseMcxTvTicker — continuous", () => {
  it("CRUDEOIL1! → CRUDEOIL, front", () => {
    expect(parseMcxTvTicker("CRUDEOIL1!")).toEqual({ form: "continuous", underlying: "CRUDEOIL", nth: 1, ticker: "CRUDEOIL1!" });
  });

  it("MCX:CRUDEOIL2! → CRUDEOIL, next (prefix stripped)", () => {
    expect(parseMcxTvTicker("MCX:CRUDEOIL2!")).toEqual({ form: "continuous", underlying: "CRUDEOIL", nth: 2, ticker: "CRUDEOIL2!" });
  });

  it("roots that end like other roots resolve to the longest name", () => {
    expect(parseMcxTvTicker("CRUDEOILM1!").underlying).toBe("CRUDEOILM");
    expect(parseMcxTvTicker("SILVERMIC1!").underlying).toBe("SILVERMIC");
    expect(parseMcxTvTicker("NATGASMINI1!").underlying).toBe("NATGASMINI");
    expect(parseMcxTvTicker("GOLDPETAL1!").underlying).toBe("GOLDPETAL");
  });
});

describe("parseMcxTvTicker — single contracts", () => {
  it("CRUDEOILZ2026 → CRUDEOIL Dec 2026", () => {
    expect(parseMcxTvTicker("CRUDEOILZ2026")).toEqual({
      form: "contract", underlying: "CRUDEOIL", year: 2026, month: 12, ticker: "CRUDEOILZ2026",
    });
  });

  it("MCX:GOLDMF2027 → GOLDM Jan 2027", () => {
    expect(parseMcxTvTicker("MCX:GOLDMF2027")).toEqual({
      form: "contract", underlying: "GOLDM", year: 2027, month: 1, ticker: "GOLDMF2027",
    });
  });

  it("the month code is the letter before the year: GOLDM2027 is GOLD June 2027", () => {
    const t = parseMcxTvTicker("GOLDM2027");
    expect(t).toEqual({ form: "contract", underlying: "GOLD", year: 2027, month: 6, ticker: "GOLDM2027" });
  });

  it("every month code maps", () => {
    const codes = "FGHJKMNQUVXZ";
    for (let i = 0; i < 12; i++) {
      const t = parseMcxTvTicker(`ZINC${codes[i]}2027`);
      expect(t.form === "contract" && t.month).toBe(i + 1);
    }
  });
});

describe("parseMcxTvTicker — refusals", () => {
  it("another exchange, or a delayed-data exchange, is refused", () => {
    expect(codeOf(() => parseMcxTvTicker("NSE:NIFTY1!"))).toBe("bad_ticker");
    expect(codeOf(() => parseMcxTvTicker("MCX_DL:CRUDEOIL1!"))).toBe("bad_ticker");
    expect(codeOf(() => parseMcxTvTicker("NCO:CRUDEOIL1!"))).toBe("bad_ticker");
  });

  it("forms TradingView does not use for MCX are refused", () => {
    for (const t of ["CRUDEOIL3!", "CRUDEOIL0!", "crudeoil1!", "CRUDEOILA2026", "CRUDEOILZ26", "CRUDEOIL", "", "1!", " CRUDEOIL1!", "CRUDEOIL18DEC26FUT"]) {
      expect(codeOf(() => parseMcxTvTicker(t))).toBe("bad_ticker");
    }
  });

  it("a root outside the spec table is unknown_commodity", () => {
    expect(codeOf(() => parseMcxTvTicker("COTTON1!"))).toBe("unknown_commodity");
    expect(codeOf(() => parseMcxTvTicker("GOLDTENZ2026"))).toBe("unknown_commodity");
    expect(codeOf(() => parseMcxTvTicker("MCXBULLDEX1!"))).toBe("unknown_commodity");
  });
});

describe("tvContractTicker — Angel contract → TradingView contract ticker", () => {
  it("GOLDM05JAN27FUT → GOLDMF2027; CRUDEOIL18DEC26FUT → CRUDEOILZ2026", () => {
    expect(tvContractTicker({ underlying: "GOLDM", expiry: "2027-01-05" })).toBe("GOLDMF2027");
    expect(tvContractTicker(master.contracts("CRUDEOIL")[0]!)).toBe("CRUDEOILZ2026");
  });

  it("round-trips for every held contract", () => {
    for (const u of master.heldUnderlyings) {
      for (const c of master.contracts(u)) {
        const t = parseMcxTvTicker(tvContractTicker(c));
        expect(t.form).toBe("contract");
        if (t.form !== "contract") continue;
        expect([t.underlying, t.year, t.month]).toEqual([c.underlying, Number(c.expiry.slice(0, 4)), Number(c.expiry.slice(5, 7))]);
      }
    }
  });

  it("refuses a malformed expiry", () => {
    expect(codeOf(() => tvContractTicker({ underlying: "GOLDM", expiry: "05JAN2027" }))).toBe("bad_input");
  });
});

describe("resolveMcxTvTicker — the ticker an alert carries → the contract to trade", () => {
  it("continuous 1! follows the resolver (GOLDM on 3 Dec 2026 → January)", () => {
    expect(resolveMcxTvTicker("GOLDM1!", "2026-12-03", opts).tradingsymbol).toBe("GOLDM05JAN27FUT");
    expect(resolveMcxTvTicker("MCX:CRUDEOIL1!", "2026-12-03", opts).tradingsymbol).toBe("CRUDEOIL18DEC26FUT");
  });

  it("continuous 2! is the contract after it", () => {
    expect(resolveMcxTvTicker("GOLDM2!", "2026-12-03", opts).tradingsymbol).toBe("GOLDM05FEB27FUT");
    expect(resolveMcxTvTicker("CRUDEOIL2!", "2026-12-03", opts).tradingsymbol).toBe("CRUDEOIL19JAN27FUT");
  });

  it("a single-contract ticker is explicit: exactly that contract, refused if restricted", () => {
    expect(resolveMcxTvTicker("MCX:GOLDMF2027", "2026-12-03", opts).symboltoken).toBe("578779");
    expect(codeOf(() => resolveMcxTvTicker("GOLDMZ2026", "2026-12-03", opts))).toBe("restricted");
    expect(codeOf(() => resolveMcxTvTicker("GOLDMZ2027", "2026-12-03", opts))).toBe("unknown_contract");
  });

  it("passes the roll and block options through", () => {
    expect(resolveMcxTvTicker("CRUDEOIL1!", "2026-12-18", opts).tradingsymbol).toBe("CRUDEOIL19JAN27FUT");
    expect(resolveMcxTvTicker("CRUDEOIL1!", "2026-12-18", { ...opts, rollDays: 0 }).tradingsymbol).toBe("CRUDEOIL18DEC26FUT");
  });

  it("bad tickers and unknown commodities are refused", () => {
    expect(codeOf(() => resolveMcxTvTicker("NSE:NIFTY1!", "2026-12-03", opts))).toBe("bad_ticker");
    expect(codeOf(() => resolveMcxTvTicker("COTTON1!", "2026-12-03", opts))).toBe("unknown_commodity");
  });
});
