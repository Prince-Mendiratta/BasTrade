// MCX M5 — the pieces the worker routes an MCX alert with (unit level; the integration test is
// tests/integration/mcx.m5.worker.test.ts):
//   • resolveMcxEntry: the contract a new entry trades (M3b / M3a), M4's noEntryFrom and the chart's contract;
//   • symbolsRepo: an "MCX:" key IS exchange MCX (no column), every other row reads back as before;
//   • positionsRepo: an active row carries its snapshot's exchange (OpenPosition.exchange);
//   • v3's positionFor: the underlying match never crosses MCX ↔ non-MCX (a close is routed by exchange).

import { afterEach, beforeEach, describe, expect, it } from "bun:test";
import type { Database } from "bun:sqlite";
import { buildResolver, type ScripMasterRow } from "../../src/broker/instruments.ts";
import { enabledMcxFutures, mcxFutureOf, resolveMcxEntry } from "../../src/broker/mcxInstruments.ts";
import { positionFor } from "../../src/engine/signals.ts";
import type { OpenPosition, SymbolConfig } from "../../src/engine/types.ts";
import { openDb } from "../../src/store/db.ts";
import { positionsRepo, symbolsRepo } from "../../src/store/repositories.ts";
import { NFO_ROWS, NIFTY_DEC } from "../helpers/nfo.ts";
import { insertMcxRow, loadMcxExcerpt, mcxTestCalendar } from "../helpers/mcx.ts";

const ROWS = [...NFO_ROWS, ...(loadMcxExcerpt() as unknown as ScripMasterRow[])];
const MCX = buildResolver(ROWS, ["NSE", "NFO", "MCX"]);
const NO_MCX = buildResolver(ROWS, ["NSE", "NFO"]);
const cfg = (symbol: string, over: Partial<SymbolConfig> = {}): SymbolConfig => ({
  symbol, enabled: true, product: "MIS", qty: 0, slPct: 1, targetPct: 2, bandLowerPct: 1, bandUpperPct: 1, kind: "FUT", ...over,
});

describe("resolveMcxEntry — what a new MCX entry trades", () => {
  it("CRUDEOIL1! on 9 Dec: the Dec contract; no entry from its expiry day (18 Dec, M3a's 1-day roll); the chart shows Dec", () => {
    const e = resolveMcxEntry(MCX, cfg("MCX:CRUDEOIL1!", { underlying: "CRUDEOIL" }), "2026-12-09", mcxTestCalendar);
    expect([e.contract.tradingsymbol, e.contract.symboltoken, e.contract.exchange]).toEqual(["CRUDEOIL18DEC26FUT", "576264", "MCX"]);
    expect(e.contract.qtyUnit).toBe("units");
    expect(e.contract.pointValue).toBe(1);
    expect(e.noEntryFrom).toBe("2026-12-18");
    expect(e.chart?.symboltoken).toBe("576264");
  });

  it("CRUDEOIL1! on 18 Dec (Dec's expiry = its roll window): the entry trades Jan, while the chart still shows Dec", () => {
    const e = resolveMcxEntry(MCX, cfg("MCX:CRUDEOIL1!", { underlying: "CRUDEOIL" }), "2026-12-18", mcxTestCalendar);
    expect(e.contract.tradingsymbol).toBe("CRUDEOIL19JAN27FUT");
    expect(e.noEntryFrom).toBe("2027-01-19");
    expect(e.chart?.tradingsymbol).toBe("CRUDEOIL18DEC26FUT");
  });

  it("CRUDEOIL2! (the next contract) and an explicit contract ticker (CRUDEOILF2027 = Jan): the chart is that contract", () => {
    const n2 = resolveMcxEntry(MCX, cfg("MCX:CRUDEOIL2!", { underlying: "CRUDEOIL" }), "2026-12-09", mcxTestCalendar);
    expect([n2.contract.tradingsymbol, n2.chart?.tradingsymbol]).toEqual(["CRUDEOIL19JAN27FUT", "CRUDEOIL19JAN27FUT"]);
    const ex = resolveMcxEntry(MCX, cfg("MCX:CRUDEOILF2027"), "2026-12-09", mcxTestCalendar);
    expect([ex.contract.tradingsymbol, ex.chart?.tradingsymbol]).toEqual(["CRUDEOIL19JAN27FUT", "CRUDEOIL19JAN27FUT"]);
  });

  it("GOLDM1! (delivery): no entry from the day before Angel's pre-tender block (tender 1 Jan → block from 24 Dec → roll from 23 Dec)", () => {
    const e = resolveMcxEntry(MCX, cfg("MCX:GOLDM1!", { underlying: "GOLDM" }), "2026-12-09", mcxTestCalendar);
    expect(e.contract.tradingsymbol).toBe("GOLDM05JAN27FUT");
    expect(e.contract.pointValue).toBe(0.1);
    expect(e.noEntryFrom).toBe("2026-12-23");
  });

  it("the symbol's roll days are the rule's (rollDaysBeforeExpiry 3 → CRUDEOIL Dec is left from 16 Dec)", () => {
    const e = resolveMcxEntry(MCX, cfg("MCX:CRUDEOIL1!", { underlying: "CRUDEOIL", rollDaysBeforeExpiry: 3 }), "2026-12-09", mcxTestCalendar);
    expect(e.noEntryFrom).toBe("2026-12-16");
    expect(resolveMcxEntry(MCX, cfg("MCX:CRUDEOIL1!", { underlying: "CRUDEOIL", rollDaysBeforeExpiry: 3 }), "2026-12-16", mcxTestCalendar).contract.tradingsymbol).toBe("CRUDEOIL19JAN27FUT");
  });

  it("THROWS (→ no snapshot → contract_unresolved): no MCX in the resolver (production today), a bare key, a non-FUT row, an underlying that is not the ticker's root, an unknown commodity", () => {
    expect(() => resolveMcxEntry(NO_MCX, cfg("MCX:CRUDEOIL1!", { underlying: "CRUDEOIL" }), "2026-12-09", mcxTestCalendar)).toThrow();
    expect(() => resolveMcxEntry(MCX, cfg("CRUDEOIL1!", { underlying: "CRUDEOIL" }), "2026-12-09", mcxTestCalendar)).toThrow();
    expect(() => resolveMcxEntry(MCX, cfg("MCX:CRUDEOIL1!", { kind: "EQ" }), "2026-12-09", mcxTestCalendar)).toThrow();
    expect(() => resolveMcxEntry(MCX, cfg("MCX:CRUDEOILM1!", { underlying: "CRUDEOIL" }), "2026-12-09", mcxTestCalendar)).toThrow();
    expect(() => resolveMcxEntry(MCX, cfg("MCX:COTTON1!"), "2026-12-09", mcxTestCalendar)).toThrow();
  });

  it("mcxFutureOf is what enabledMcxFutures keeps resolvable (one parser for both)", () => {
    const rows = [cfg("MCX:CRUDEOIL1!", { rollDaysBeforeExpiry: 2 }), cfg("MCX:GOLDMF2027"), cfg("NIFTY1!"), cfg("MCX:BAD")];
    expect(enabledMcxFutures(rows)).toEqual(rows.map(mcxFutureOf).filter((x) => x !== null));
    expect(mcxFutureOf(rows[0]!)).toEqual({ symbol: "MCX:CRUDEOIL1!", underlying: "CRUDEOIL", rule: { nth: 1, rollDays: 2 } });
  });
});

describe("the store: an MCX: key is an MCX symbol; a position carries its exchange", () => {
  let db: Database;
  beforeEach(() => {
    db = openDb(":memory:");
  });
  afterEach(() => db.close());

  it("symbolsRepo reads exchange MCX from an MCX: key — and no exchange key on any other row (read back as before)", () => {
    symbolsRepo.upsert(db, cfg("MCX:CRUDEOIL1!", { underlying: "CRUDEOIL", lots: 1 }));
    symbolsRepo.upsert(db, cfg("NIFTY1!", { underlying: "NIFTY", lots: 1 }));
    symbolsRepo.upsert(db, { symbol: "RELIANCE", enabled: true, product: "MIS", qty: 1, slPct: 1, targetPct: 2, bandLowerPct: 1, bandUpperPct: 1 });
    expect(symbolsRepo.get(db, "MCX:CRUDEOIL1!")!.exchange).toBe("MCX");
    expect("exchange" in symbolsRepo.get(db, "NIFTY1!")!).toBe(false);
    expect("exchange" in symbolsRepo.get(db, "RELIANCE")!).toBe(false);
    expect(symbolsRepo.list(db).filter((s) => s.exchange === "MCX").map((s) => s.symbol)).toEqual(["MCX:CRUDEOIL1!"]);
  });

  it("positionsRepo.getActive: the MCX row says MCX, an NFO row NFO, a snapshot-less legacy row nothing", () => {
    insertMcxRow(db);
    const nfo = positionsRepo.insertPending(db, { symbol: "NIFTY1!", qty: 65, product: "MIS", entryOrderId: null, slPct: 1, targetPct: 2, mode: "paper", instrument: NIFTY_DEC, capitalCharge: 190_000 });
    positionsRepo.insertOpen(db, { symbol: "RELIANCE", qty: 10, product: "MIS", entryPrice: 2500, slPrice: 2475, targetPrice: 2550, entryOrderId: "E", slOrderId: "S", targetOrderId: "T", openedAt: new Date("2026-12-04T04:30:00Z") });
    const active = positionsRepo.getActive(db);
    expect(active.find((p) => p.symbol === "MCX:GOLDM1!")!.exchange).toBe("MCX");
    expect(active.find((p) => p.id === nfo)!.exchange).toBe("NFO");
    expect("exchange" in active.find((p) => p.symbol === "RELIANCE")!).toBe(false);
  });
});

describe("v3 positionFor — a close is routed by exchange", () => {
  const pos = (over: Partial<OpenPosition>): OpenPosition => ({
    id: 1, symbol: "X", qty: 1, entryPrice: 1, slPrice: 1, targetPrice: 1, product: "MIS", openedAt: new Date(0), side: "LONG", kind: "FUT", ...over,
  });
  const mcxPos = pos({ id: 7, symbol: "MCX:CRUDEOIL1!", underlying: "CRUDEOIL", exchange: "MCX" });

  it("an MCX symbol finds its own row only — never another MCX ticker's row of the same underlying (lead's guard)", () => {
    const mcxCfg = cfg("MCX:CRUDEOIL1!", { underlying: "CRUDEOIL", exchange: "MCX" });
    expect(positionFor([mcxPos], mcxCfg)?.id).toBe(7);
    expect(positionFor([{ ...mcxPos, symbol: "MCX:CRUDEOIL2!" }], mcxCfg)).toBeUndefined();
  });

  it("a non-MCX symbol of the same underlying never matches the MCX row; an MCX symbol never matches a non-MCX row", () => {
    expect(positionFor([mcxPos], cfg("CRUDEOIL1!", { underlying: "CRUDEOIL" }))).toBeUndefined();
    const nfoPos = pos({ id: 3, symbol: "CRUDEOIL1!", underlying: "CRUDEOIL", exchange: "NFO" });
    expect(positionFor([nfoPos], cfg("MCX:CRUDEOIL2!", { underlying: "CRUDEOIL", exchange: "MCX" }))).toBeUndefined();
  });

  it("NFO is unchanged: by symbol, or by underlying for an NFO / legacy (exchange-less) row", () => {
    const nifty = cfg("NIFTY1!", { underlying: "NIFTY" });
    expect(positionFor([pos({ id: 4, symbol: "NIFTY2!", underlying: "NIFTY", exchange: "NFO" })], nifty)?.id).toBe(4);
    expect(positionFor([pos({ id: 5, symbol: "NIFTY2!", underlying: "NIFTY" })], nifty)?.id).toBe(5);
    expect(positionFor([pos({ id: 6, symbol: "RELIANCE", kind: "EQ" })], { ...nifty, symbol: "RELIANCE", kind: undefined })?.id).toBe(6);
  });
});
