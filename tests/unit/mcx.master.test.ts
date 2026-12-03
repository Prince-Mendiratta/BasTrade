// MCX M3a — parsing MCX futures out of Angel's scrip master (src/market/mcx/master.ts).
//
// Facts pinned (docs/research/2026-12-03-mcx/02 §1): MCX futures are exch_seg "MCX" +
// instrumenttype "FUTCOM"; NCO (NSE commodity) rows share 18 underlying names and must never be
// picked; the expiry weekday varies, so it is READ from the master; strike is "0.000000"; lotsize is
// the exchange trading unit, not the rupee multiplier. Every held row is validated against the spec
// table and a mismatch fails closed for that commodity.

import { describe, it, expect } from "bun:test";
import { McxError, mcxKey, parseMcxMaster, type McxMasterRow } from "../../src/market/mcx/index.ts";
import { loadMcxExcerpt } from "../helpers/mcx.ts";

function codeOf(fn: () => unknown): string | undefined {
  try {
    fn();
  } catch (e) {
    return e instanceof McxError ? e.code : `not an McxError: ${String(e)}`;
  }
  return undefined;
}

function messageOf(fn: () => unknown): string {
  try {
    fn();
  } catch (e) {
    return (e as Error).message;
  }
  return "";
}

/** The excerpt with `edit` applied to the rows matching `match`. */
function edited(match: (r: McxMasterRow) => boolean, edit: (r: McxMasterRow) => void): McxMasterRow[] {
  const rows = loadMcxExcerpt();
  for (const r of rows) if (match(r)) edit(r);
  return rows;
}

const mcx = (name: string) => (r: McxMasterRow) => r.exch_seg === "MCX" && r.instrumenttype === "FUTCOM" && r.name === name;

describe("parseMcxMaster — the real excerpt", () => {
  const master = parseMcxMaster(loadMcxExcerpt());

  it("validates with no problems", () => {
    expect(master.problems).toEqual([]);
  });

  it("holds every in-scope commodity present in the excerpt", () => {
    expect(([...master.heldUnderlyings] as string[]).sort()).toEqual(
      ["ALUMINI", "ALUMINIUM", "COPPER", "CRUDEOIL", "CRUDEOILM", "GOLD", "GOLDM", "GOLDPETAL", "LEAD", "LEADMINI",
        "NATGASMINI", "NATURALGAS", "NICKEL", "SILVER", "SILVERM", "SILVERMIC", "ZINC", "ZINCMINI"].sort(),
    );
  });

  it("ignores MCX futures outside the spec table (agri, GOLDTEN) without failing", () => {
    expect([...master.ignoredUnderlyings].sort()).toEqual(["COTTON", "GOLDTEN", "MENTHAOIL"]);
    expect(codeOf(() => master.contracts("COTTON"))).toBe("unknown_commodity");
  });

  it("never holds MCX index futures (FUTIDX)", () => {
    expect(codeOf(() => master.contracts("MCXBULLDEX"))).toBe("unknown_commodity");
    expect(master.byToken("585860")).toBeUndefined();
  });

  it("filters exch_seg MCX first: NCO rows with the same names are never held", () => {
    // NCO GOLDM26DECFUT (token 121613) expires 29 Dec 2026, BEFORE MCX's Jan contract.
    expect(master.contracts("GOLDM").map((c) => c.symboltoken)).toEqual(["575011", "578779", "581880"]);
    // NCO GOLD27JANFUT (05 Jan 2027): MCX gold is bi-monthly and has no January contract.
    expect(master.contracts("GOLD").map((c) => c.symboltoken)).toEqual(["495213", "559933", "569424"]);
    for (const nco of ["121613", "128936", "122418", "122754", "130070", "135332"]) {
      expect(master.byToken(nco)).toBeUndefined();
    }
  });

  it("never holds MCX spot (COMDTY) or option (OPTFUT) rows that share an in-scope name", () => {
    expect(master.byToken("114")).toBeUndefined(); // GOLDCOM, name GOLD
    expect(master.byToken("585916")).toBeUndefined(); // CRUDEOIL option
    expect(master.byToken("587328")).toBeUndefined(); // GOLDM option
  });

  it("sorts each commodity's contracts by the expiry READ from the master", () => {
    expect(master.contracts("CRUDEOIL").map((c) => c.expiry)).toEqual(["2026-12-18", "2027-01-19", "2027-02-19"]);
    expect(master.contracts("GOLD").map((c) => c.expiry)).toEqual(["2026-12-04", "2027-02-05", "2027-04-05"]);
    expect(master.contracts("SILVERM").map((c) => c.expiry)).toEqual(["2027-02-26", "2027-04-30"]);
    expect(master.contracts("NICKEL").map((c) => c.expiry)).toEqual(["2026-12-16", "2027-01-20"]);
  });

  it("builds the full contract from the row plus the spec table", () => {
    expect(master.contracts("GOLDM")[1]).toEqual({
      exchange: "MCX",
      kind: "FUT",
      instrumentType: "FUTCOM",
      key: "MCX:GOLDM",
      underlying: "GOLDM",
      tradingsymbol: "GOLDM05JAN27FUT",
      symboltoken: "578779",
      expiry: "2027-01-05",
      lotSize: 100,
      tickSize: 1,
      freezeQty: 10000,
      qtyUnit: "units",
      pointValue: 10,
      pointValuePerQtyUnit: 0.1,
      settlement: "delivery",
    });
    const ng = master.contracts("NATURALGAS")[0]!;
    expect([ng.tradingsymbol, ng.tickSize, ng.lotSize, ng.pointValue, ng.settlement]).toEqual([
      "NATURALGAS28DEC26FUT", 0.1, 1250, 1250, "cash",
    ]);
    const zinc = master.contracts("ZINC")[0]!;
    expect([zinc.tickSize, zinc.lotSize, zinc.pointValue, zinc.pointValuePerQtyUnit]).toEqual([0.05, 5, 5000, 1000]);
  });

  it("byToken finds a held contract", () => {
    expect(master.byToken("576264")?.tradingsymbol).toBe("CRUDEOIL18DEC26FUT");
  });

  it("returned lists are frozen copies (callers cannot corrupt the index)", () => {
    const list = master.contracts("CRUDEOIL");
    expect(Object.isFrozen(list)).toBe(true);
    expect(Object.isFrozen(list[0])).toBe(true);
  });
});

describe("parseMcxMaster — keys", () => {
  const master = parseMcxMaster(loadMcxExcerpt());

  it("keys commodities as MCX:<underlying>", () => {
    expect(mcxKey("CRUDEOIL")).toBe("MCX:CRUDEOIL");
    expect(master.contracts("CRUDEOIL")[0]!.key).toBe("MCX:CRUDEOIL");
  });

  it("accepts the MCX key or the bare underlying", () => {
    expect(master.contracts("MCX:CRUDEOIL")).toEqual(master.contracts("CRUDEOIL"));
  });

  it("refuses another exchange's key", () => {
    expect(codeOf(() => master.contracts("NCO:CRUDEOIL"))).toBe("bad_input");
    expect(codeOf(() => master.contracts("NFO:NIFTY"))).toBe("bad_input");
  });
});

describe("parseMcxMaster — validation fails closed per commodity", () => {
  it("a lotsize mismatch (e.g. Angel switching GOLDM to lots) poisons GOLDM only", () => {
    const master = parseMcxMaster(edited(mcx("GOLDM"), (r) => (r.lotsize = "1")));
    expect(codeOf(() => master.contracts("GOLDM"))).toBe("master_invalid");
    expect(messageOf(() => master.contracts("GOLDM"))).toMatch(/lotsize/);
    expect(master.problems.length).toBe(3);
    expect(master.problems.every((p) => p.underlying === "GOLDM" && /lotsize "1"/.test(p.reason))).toBe(true);
    expect(master.byToken("578779")).toBeUndefined();
    expect(master.heldUnderlyings).not.toContain("GOLDM");
    // Every other commodity still resolves.
    expect(master.contracts("CRUDEOIL").length).toBe(3);
    expect(master.contracts("GOLD").length).toBe(3);
  });

  it("ONE bad row poisons the whole commodity (never trade a partly-validated list)", () => {
    const master = parseMcxMaster(edited((r) => mcx("CRUDEOIL")(r) && r.expiry === "19FEB2027", (r) => (r.lotsize = "10")));
    expect(codeOf(() => master.contracts("CRUDEOIL"))).toBe("master_invalid");
    expect(master.byToken("576264")).toBeUndefined();
  });

  it("a tick mismatch fails closed", () => {
    const master = parseMcxMaster(edited(mcx("CRUDEOIL"), (r) => (r.tick_size = "5.000000")));
    expect(codeOf(() => master.contracts("CRUDEOIL"))).toBe("master_invalid");
    expect(messageOf(() => master.contracts("CRUDEOIL"))).toMatch(/tick/);
  });

  it("a freeze_qty mismatch fails closed (e.g. an NFO-style exchange limit + 1)", () => {
    const master = parseMcxMaster(edited(mcx("GOLD"), (r) => (r.freeze_qty = "11")));
    expect(codeOf(() => master.contracts("GOLD"))).toBe("master_invalid");
    expect(messageOf(() => master.contracts("GOLD"))).toMatch(/freeze_qty/);
  });

  it("a missing freeze_qty fails closed", () => {
    const master = parseMcxMaster(edited(mcx("GOLD"), (r) => delete r.freeze_qty));
    expect(codeOf(() => master.contracts("GOLD"))).toBe("master_invalid");
  });

  it("a symbol that disagrees with the expiry fails closed", () => {
    const master = parseMcxMaster(
      edited((r) => mcx("GOLDM")(r) && r.symbol === "GOLDM05JAN27FUT", (r) => (r.expiry = "05FEB2027")),
    );
    expect(codeOf(() => master.contracts("GOLDM"))).toBe("master_invalid");
    expect(messageOf(() => master.contracts("GOLDM"))).toMatch(/symbol/);
  });

  it("a malformed expiry fails closed", () => {
    const master = parseMcxMaster(edited((r) => mcx("SILVERM")(r) && r.expiry === "26FEB2027", (r) => (r.expiry = "2027-02-26")));
    expect(codeOf(() => master.contracts("SILVERM"))).toBe("master_invalid");
  });

  it("a non-numeric token fails closed", () => {
    const master = parseMcxMaster(edited((r) => mcx("ZINC")(r) && r.expiry === "31DEC2026", (r) => (r.token = "")));
    expect(codeOf(() => master.contracts("ZINC"))).toBe("master_invalid");
  });

  it("two contracts with the same expiry fail closed (ambiguous)", () => {
    const rows = loadMcxExcerpt();
    const dup = { ...rows.find((r) => mcx("NICKEL")(r) && r.expiry === "16DEC2026")!, token: "999999" };
    const master = parseMcxMaster([...rows, dup]);
    expect(codeOf(() => master.contracts("NICKEL"))).toBe("master_invalid");
  });

  it("a duplicated token fails closed", () => {
    const rows = loadMcxExcerpt();
    const a = rows.find((r) => mcx("LEAD")(r) && r.expiry === "31DEC2026")!;
    const master = parseMcxMaster([...rows, { ...a }]);
    expect(codeOf(() => master.contracts("LEAD"))).toBe("master_invalid");
  });

  it("an in-scope commodity with no rows: no_contracts", () => {
    const master = parseMcxMaster(loadMcxExcerpt().filter((r) => !mcx("SILVER")(r)));
    expect(codeOf(() => master.contracts("SILVER"))).toBe("no_contracts");
    expect(master.heldUnderlyings).not.toContain("SILVER");
  });

  it("an unknown commodity: unknown_commodity", () => {
    const master = parseMcxMaster(loadMcxExcerpt());
    expect(codeOf(() => master.contracts("WHEAT"))).toBe("unknown_commodity");
  });

  it("an empty master holds nothing and fails closed on every lookup", () => {
    const master = parseMcxMaster([]);
    expect(master.heldUnderlyings).toEqual([]);
    expect(codeOf(() => master.contracts("CRUDEOIL"))).toBe("no_contracts");
  });
});
