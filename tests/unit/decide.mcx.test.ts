// MCX M4 — the decision engine for MCX commodity futures (pure). Written BEFORE the code (TDD).
// docs/research/2026-12-03-mcx/03-mcx-code-impact.md §2.2, §3.4, §3.5, §3.9, §4 "M4".
//
// An MCX symbol is a FUT symbol whose config names `exchange: "MCX"`. Its gauntlet differs from NFO's in:
//   4s  segment_disabled       MCX is off (mcxEnabled absent / false) — before every config check
//   4c  futures_not_configured MCX needs the SHARED futures dials + mcxMarginBudget > 0 (default 0 =
//                              refused), never NFO's futMarginBudget / futLastEntry / futExpiryCutoff
//   4c' fut_carry_disabled     MCX NRML is refused whatever futCarryEnabled says (no MCX carry)
//   4d' band_ref_invalid       bandRef "spot" (a commodity has no spot)
//   4x  exchange_mismatch      the snapshot's exchange is not the symbol's
//   4e  contract_unresolved    MCX needs mcxEnabled + an explicit, usable qtyUnit / pointValue pair +
//                              noEntryFrom (M3a's roll / tender window), and today < noEntryFrom
//   5   lockout                FUT:MCX:<underlying> (and the legacy FUT:<underlying>, the safe side)
//   8   outside_hours          the MCX window of the date (market.mcxDay = M2's mcxDayTimes), never
//                              NSE's tradingStart / tradingEnd / futLastEntry
//   12  basis                  mcxMaxBasisPct (default 2), never futMaxBasisPct
//   13  insufficient_margin    the MCX budget against MCX positions' charges; NFO's against NFO's
// …and every ₹ gate is × the contract's pointValue.

import { describe, it, expect } from "bun:test";
import { decide } from "../../src/engine/decide.ts";
import { contractResolved, lockoutKeyFor } from "../../src/engine/futures.ts";
import { MCX_MIN_LAST_ENTRY_BEFORE_CUTOFF_MIN, DEFAULT_MCX_ENTRY_START, DEFAULT_MCX_LAST_ENTRY, mcxCloseWindowOpen } from "../../src/engine/mcx.ts";
import type { Decision, EngineSettings, InstrumentContext, McxDayContext, SymbolConfig } from "../../src/engine/types.ts";
import { DEFAULT_SQUAREOFF_DEADLINE_MARGIN_S } from "../../src/execution/eodTimes.ts";
import { DEFAULT_MCX_EOD_OFFSETS, MCX_UNDETECTED_DEVOLVEMENT_MIN, mcxDayTimes, validateSegmentEod } from "../../src/util/segmentTimes.ts";
import { addDays, nseCalendar } from "../../src/util/calendar.ts";
import { GOLDM_JAN, GOLD_FEB, ZINC_DEC } from "../helpers/mcx.ts";
import { NOW, SECRET, futSettings, openFut, reason, runFut } from "../helpers/futures.ts";
import {
  CRUDE_JAN,
  CRUDE_JAN_SNAPSHOT,
  HOLIDAY_CAL,
  MCX_CAL,
  MCX_DATE,
  MCX_NOW,
  SUMMER_CAL,
  istAt,
  mcxConfig,
  mcxDayOf,
  mcxSettings,
  openMcx,
  runMcx,
} from "../helpers/mcxEngine.ts";

function placed(d: Decision) {
  if (d.type !== "PLACE") throw new Error(`expected PLACE, got ${JSON.stringify(d)}`);
  return d.order;
}

describe("MCX happy path", () => {
  it("PLACEs 1 lot of CRUDEOIL (100 bbl) with the MCX snapshot (qtyUnit / pointValue kept, no noEntryFrom)", () => {
    expect(runMcx()).toStrictEqual({
      type: "PLACE",
      order: {
        symbol: "MCX:CRUDEOIL1!",
        side: "BUY",
        qty: 100,
        product: "MIS",
        slPct: 1,
        targetPct: 2,
        strategyId: null,
        mode: "live",
        instrument: CRUDE_JAN_SNAPSHOT,
        lots: 1,
        lotSize: 100,
        capitalCharge: 80_000,
        riskAtStop: 5_500,
        exit: { mode: "pct", sl: 1, target: 2 },
      },
    });
  });

  it("a short places too (MIS), and paper mode is stamped as for NFO", () => {
    expect(placed(runMcx({ signal: { action: "SELL" } })).side).toBe("SELL");
    expect(placed(runMcx({ settings: { globalPaperMode: true } })).mode).toBe("paper");
  });

  it("does NOT need NFO's futMarginBudget / futLastEntry / futExpiryCutoff", () => {
    const d = runMcx({ settings: { futMarginBudget: undefined, futLastEntry: undefined, futExpiryCutoff: undefined } });
    expect(d.type).toBe("PLACE");
  });

  it("2 lots: qty 200, ₹ figures doubled", () => {
    const o = placed(runMcx({ config: { lots: 2 }, settings: { mcxMarginBudget: 160_000 } }));
    expect([o.qty, o.lots, o.riskAtStop, o.capitalCharge]).toEqual([200, 2, 11_000, 160_000]);
  });

  it("points exits size the risk × pointValue", () => {
    const o = placed(runMcx({ config: { exitMode: "points", slPoints: 50, targetPoints: 100 } }));
    expect(o.exit).toStrictEqual({ mode: "points", sl: 50, target: 100 });
    expect(o.riskAtStop).toBe(5_000); // 100 × 50 × 1
  });
});

describe("segment_disabled — MCX is OFF until mcxEnabled is true (default off: live is unchanged)", () => {
  for (const [name, v] of [["absent", undefined], ["false", false], ['the string "true"', "true"], ["1", 1]] as const) {
    it(`mcxEnabled ${name} → segment_disabled, both sides, both lanes`, () => {
      for (const action of ["BUY", "SELL"] as const) {
        for (const paper of [false, true]) {
          const d = runMcx({ signal: { action }, config: { paperMode: paper }, settings: { mcxEnabled: v as never } });
          expect(reason(d)).toBe("segment_disabled");
        }
      }
    });
  }

  it("runs right after the symbol gate: before every config / contract / hours check", () => {
    const off = { mcxEnabled: false, mcxMarginBudget: undefined, futLeverageCap: undefined };
    expect(reason(runMcx({ settings: off, config: { lots: 0 }, instrument: null }))).toBe("segment_disabled");
    expect(reason(runMcx({ settings: off, market: { mcxDay: null } }))).toBe("segment_disabled");
    expect(reason(runMcx({ settings: off, config: { enabled: false } }))).toBe("symbol_not_allowed");
    expect(reason(runMcx({ settings: off, signal: { secret: "nope" } }))).toBe("bad_secret");
  });

  it("an NFO or equity symbol never reads mcxEnabled", () => {
    expect(runFut({ settings: { mcxEnabled: false } })).toStrictEqual(runFut());
    expect(runFut({ settings: { mcxEnabled: true } })).toStrictEqual(runFut());
  });
});

describe("futures_not_configured — the MCX settings fail closed", () => {
  const cases: Array<[string, Parameters<typeof runMcx>[0]]> = [
    ["no MCX margin budget (the default: 0 = refused until the trader sets it)", { settings: { mcxMarginBudget: undefined } }],
    ["MCX margin budget 0", { settings: { mcxMarginBudget: 0 } }],
    ["negative MCX margin budget", { settings: { mcxMarginBudget: -1 } }],
    ["NaN MCX margin budget", { settings: { mcxMarginBudget: NaN } }],
    ["infinite MCX margin budget", { settings: { mcxMarginBudget: Infinity } }],
    ["malformed mcxEntryStart", { settings: { mcxEntryStart: "9:15" } }],
    ["out-of-range mcxEntryStart", { settings: { mcxEntryStart: "25:00" } }],
    ["malformed mcxLastEntry", { settings: { mcxLastEntry: "22.30" } }],
    ["zero mcxMaxBasisPct", { settings: { mcxMaxBasisPct: 0 } }],
    ["NaN mcxMaxBasisPct", { settings: { mcxMaxBasisPct: NaN } }],
    ["no leverage cap (shared with NFO)", { settings: { futLeverageCap: undefined } }],
    ["no max risk per trade (shared with NFO)", { settings: { maxRiskPerTrade: undefined } }],
    ["risk budget on but no daily loss limit", { settings: { maxDailyLoss: 0 } }],
    ["negative margin max age", { settings: { futMarginMaxAgeS: -5 } }],
    ["zero lots", { config: { lots: 0 } }],
    ["no band reference", { config: { bandRef: undefined } }],
    ["CNC product", { config: { product: "CNC" } }],
    ["an MCX symbol that is not a future (kind EQ)", { config: { kind: "EQ" } }],
    ["an MCX symbol with no kind", { config: { kind: undefined } }],
  ];
  for (const [name, over] of cases) {
    it(name, () => {
      expect(reason(runMcx(over))).toBe("futures_not_configured");
    });
  }

  it("a symbol exchange the engine does not know, or one that does not fit the kind, is refused", () => {
    expect(reason(runMcx({ config: { exchange: "LSE" as never } }))).toBe("futures_not_configured");
    expect(reason(runFut({ config: { exchange: "NSE" } }))).toBe("futures_not_configured"); // a future on NSE cash
    expect(reason(runFut({ config: { exchange: "BSE" } }))).toBe("futures_not_configured");
    const eq: SymbolConfig = { symbol: "RELIANCE", enabled: true, product: "MIS", qty: 10, slPct: 1, targetPct: 2, bandLowerPct: 1, bandUpperPct: 1 };
    const eqRun = (c: Partial<SymbolConfig>) =>
      decide({ secret: SECRET, symbol: "RELIANCE", price: 2500, barTime: "1", action: "BUY" }, { ltp: 2500, now: NOW }, { ...eq, ...c }, futSettings, [], {
        date: "2026-12-01", realizedPnl: 0, deployedCapital: 0, tradesCount: 0, halted: false, capitalConfirmed: true, stoppedOutToday: [],
        paperRealizedPnl: 0, paperDeployedCapital: 0, paperTradesCount: 0, paperHalted: false,
      });
    expect(reason(eqRun({ exchange: "NFO" }))).toBe("futures_not_configured");
    expect(eqRun({ exchange: "NSE" })).toStrictEqual(eqRun({}));
    expect(eqRun({ exchange: "BSE" })).toStrictEqual(eqRun({}));
    expect(eqRun({}).type).toBe("PLACE");
    // An equity symbol on MCX is an MCX symbol: off → segment_disabled; on → not a future → refused.
    expect(reason(eqRun({ exchange: "MCX" }))).toBe("segment_disabled");
  });

  it("an explicit exchange NFO decides exactly as an absent one", () => {
    expect(runFut({ config: { exchange: "NFO" } })).toStrictEqual(runFut());
  });

  it("a null exchange (a NULL column mapped as-is) is an absent one: NFO unchanged, never MCX", () => {
    expect(runFut({ config: { exchange: null as never } })).toStrictEqual(runFut());
    expect(reason(runFut({ config: { exchange: null as never }, instrument: { exchange: "MCX" } }))).toBe("contract_unresolved");
  });
});

describe("fut_carry_disabled / band_ref_invalid — MCX is intraday, and a commodity has no spot", () => {
  it("MCX NRML is refused even with futCarryEnabled", () => {
    expect(reason(runMcx({ config: { product: "NRML" }, settings: { futCarryEnabled: true } }))).toBe("fut_carry_disabled");
  });

  it("bandRef spot is refused for MCX (band_ref_invalid), before the contract checks", () => {
    expect(reason(runMcx({ config: { bandRef: "spot" }, instrument: { underlyingLtp: 5_500 } }))).toBe("band_ref_invalid");
    expect(reason(runMcx({ config: { bandRef: "spot" }, instrument: null }))).toBe("band_ref_invalid");
    expect(runFut({ config: { bandRef: "spot" } }).type).toBe("PLACE"); // NFO keeps spot
  });

  it("chart_contract is accepted for MCX", () => {
    expect(runMcx({ config: { bandRef: "chart_contract" }, instrument: { chartContractLtp: 5_480 } }).type).toBe("PLACE");
  });
});

describe("exchange_mismatch — the snapshot's exchange is not the symbol's", () => {
  it("an MCX symbol handed an NFO or NSE snapshot", () => {
    expect(reason(runMcx({ instrument: { exchange: "NFO" } }))).toBe("exchange_mismatch");
    expect(reason(runMcx({ instrument: { exchange: "NSE" } }))).toBe("exchange_mismatch");
  });

  it("an NFO symbol that names its exchange, handed an MCX snapshot", () => {
    expect(reason(runFut({ config: { exchange: "NFO" }, instrument: { exchange: "MCX" } }))).toBe("exchange_mismatch");
  });

  it("a legacy NFO symbol (no exchange) keeps today's contract_unresolved for a non-NFO snapshot (M1 gate 2)", () => {
    expect(reason(runFut({ instrument: { exchange: "MCX" } }))).toBe("contract_unresolved");
    expect(reason(runFut({ instrument: { exchange: "NSE" } }))).toBe("contract_unresolved");
  });

  it("runs after invalid_exit_config and before contract_unresolved", () => {
    expect(reason(runMcx({ config: { slPct: 0 }, instrument: { exchange: "NFO" } }))).toBe("invalid_exit_config");
    expect(reason(runMcx({ instrument: { exchange: "NFO", lotSize: 0 } }))).toBe("exchange_mismatch");
  });
});

describe("contract_unresolved — MCX needs a confirmed qtyUnit / pointValue and a contract outside its roll window", () => {
  const cases: Array<[string, Partial<InstrumentContext> | null]> = [
    ["no instrument", null],
    ["no qtyUnit", { qtyUnit: undefined }],
    ["qtyUnit marked unusable (null)", { qtyUnit: null }],
    ["an unknown qtyUnit", { qtyUnit: "kg" as never }],
    ["no pointValue", { pointValue: undefined }],
    ["pointValue marked unusable (null)", { pointValue: null }],
    ["zero pointValue", { pointValue: 0 }],
    ["negative pointValue", { pointValue: -1 }],
    ["NaN pointValue", { pointValue: NaN }],
    ["infinite pointValue", { pointValue: Infinity }],
    ["no noEntryFrom (the roll / tender window is unknown)", { noEntryFrom: undefined }],
    ["malformed noEntryFrom", { noEntryFrom: "2027-13-01" }],
    ["noEntryFrom after the expiry", { noEntryFrom: "2027-01-20" }],
    ["inside the roll window (today = noEntryFrom)", { noEntryFrom: MCX_DATE }],
    ["inside the roll window (today after noEntryFrom)", { noEntryFrom: "2026-12-08" }],
    ["the expiry day", { expiry: MCX_DATE, noEntryFrom: MCX_DATE }],
    ["an expired contract", { expiry: "2026-12-08", noEntryFrom: "2026-12-07" }],
    ["zero lot size", { lotSize: 0 }],
    ["zero tick", { tickSize: 0 }],
    ["another underlying", { underlying: "CRUDEOILM" }],
    ["an equity snapshot", { kind: "EQ" }],
    ["no token", { token: "" }],
    ["no expiry", { expiry: undefined }],
    // Review — defence in depth: the snapshot must agree with the reviewed spec table (src/market/mcx/specs.ts).
    ["pointValue 10× too low (understates every ₹ gate)", { pointValue: 0.1 }],
    ["pointValue 10× too high", { pointValue: 10 }],
    ["the per-LOT point value fed as per unit (100)", { pointValue: 100 }],
    ["lot size ≠ the spec's lotsize (100 bbl)", { lotSize: 10 }],
    ["qtyUnit 'lots' (the spec table says units)", { qtyUnit: "lots", pointValue: 100 }],
  ];
  for (const [name, inst] of cases) {
    it(name, () => {
      expect(reason(runMcx({ instrument: inst }))).toBe("contract_unresolved");
    });
  }

  it("an underlying outside the reviewed table (MCX_UNDERLYINGS) is refused, however consistent the snapshot", () => {
    const d = runMcx({ config: { symbol: "MCX:MENTHAOIL1!", underlying: "MENTHAOIL" }, instrument: { underlying: "MENTHAOIL" } });
    expect(reason(d)).toBe("contract_unresolved");
  });

  it("the day before noEntryFrom is the last day a new entry opens in the contract", () => {
    expect(runMcx({ instrument: { noEntryFrom: "2026-12-10" } }).type).toBe("PLACE");
  });

  it("contractResolved: MCX only with the segment enabled; the 3-argument (pre-M4) call stays shut", () => {
    expect(contractResolved(CRUDE_JAN, mcxConfig, MCX_DATE)).toBe(false);
    expect(contractResolved(CRUDE_JAN, mcxConfig, MCX_DATE, mcxSettings)).toBe(true);
    expect(contractResolved(CRUDE_JAN, mcxConfig, MCX_DATE, { ...mcxSettings, mcxEnabled: false })).toBe(false);
    // A legacy (exchange-less) config is NFO: an MCX snapshot is never resolved for it, enabled or not.
    const legacy = { ...mcxConfig, exchange: undefined };
    expect(contractResolved(CRUDE_JAN, legacy, MCX_DATE, mcxSettings)).toBe(false);
  });
});

describe("the day lockout — FUT:MCX:<underlying>; NFO keeps FUT:<underlying>", () => {
  it("lockoutKeyFor", () => {
    expect(lockoutKeyFor("CRUDEOIL", "MCX")).toBe("FUT:MCX:CRUDEOIL");
    expect(lockoutKeyFor("NIFTY")).toBe("FUT:NIFTY");
    expect(lockoutKeyFor("NIFTY", "NFO")).toBe("FUT:NIFTY");
    expect(lockoutKeyFor("NIFTY", null)).toBe("FUT:NIFTY");
  });

  it("an MCX symbol is locked by its MCX key, by its symbol, and (safe side) by a legacy FUT:<underlying> key", () => {
    for (const key of ["FUT:MCX:CRUDEOIL", "MCX:CRUDEOIL1!", "FUT:CRUDEOIL"]) {
      expect(reason(runMcx({ day: { stoppedOutToday: [key] } }))).toBe("stopped_out_today");
    }
    expect(runMcx({ day: { stoppedOutToday: ["FUT:MCX:CRUDEOILM", "CRUDEOIL"] } }).type).toBe("PLACE");
  });

  it("an NFO symbol is NOT locked by an MCX key of the same name", () => {
    expect(runFut({ day: { stoppedOutToday: ["FUT:MCX:NIFTY"] } }).type).toBe("PLACE");
    expect(reason(runFut({ day: { stoppedOutToday: ["FUT:NIFTY"] } }))).toBe("stopped_out_today");
  });
});

// ── Hours ─────────────────────────────────────────────────────────────────────────────────────────

interface HoursRow {
  name: string;
  date: string;
  cal: typeof MCX_CAL;
  close: string;
  cutoff: string;
  squareOff: string;
  entryStart: string;
  /** The engine's last entry with the default settings (22:30, and M2's cut-off − 70 min). */
  lastEntry: string;
}

const hhmmPlus = (hhmm: string, d: number) => {
  const m = Number(hhmm.slice(0, 2)) * 60 + Number(hhmm.slice(3)) + d;
  return `${String(Math.floor(m / 60)).padStart(2, "0")}:${String(m % 60).padStart(2, "0")}`;
};

const HOURS: HoursRow[] = [
  { name: "US winter, normal day (Wed 9 Dec 2026)", date: "2026-12-09", cal: MCX_CAL, close: "23:55", cutoff: "23:40", squareOff: "23:00", entryStart: "09:15", lastEntry: "22:30" },
  { name: "US winter, devolvement day (Wed 16 Dec 2026)", date: "2026-12-16", cal: MCX_CAL, close: "23:55", cutoff: "23:10", squareOff: "22:30", entryStart: "09:15", lastEntry: "22:00" },
  { name: "US summer, normal day (Wed 10 Jun 2026)", date: "2026-06-10", cal: SUMMER_CAL, close: "23:30", cutoff: "23:15", squareOff: "22:35", entryStart: "09:15", lastEntry: "22:05" },
  { name: "US summer, devolvement day (Wed 24 Jun 2026)", date: "2026-06-24", cal: SUMMER_CAL, close: "23:30", cutoff: "22:45", squareOff: "22:05", entryStart: "09:15", lastEntry: "21:35" },
  { name: "evening-only day (17:00 open; Thu 17 Dec 2026, a declared test holiday)", date: "2026-12-17", cal: HOLIDAY_CAL, close: "23:55", cutoff: "23:40", squareOff: "23:00", entryStart: "17:15", lastEntry: "22:30" },
  { name: "morning-only day (17:00 close; Fri 18 Dec 2026, a declared test holiday)", date: "2026-12-18", cal: HOLIDAY_CAL, close: "17:00", cutoff: "16:45", squareOff: "16:05", entryStart: "09:15", lastEntry: "15:35" },
];

describe("outside_hours — the MCX entry window of the date (table: winter 23:55, summer 23:30, devolvement)", () => {
  for (const row of HOURS) {
    describe(row.name, () => {
      const at = (hhmm: string) => reason(runMcx({ at: { date: row.date, hhmm, cal: row.cal } }));

      it("M2 resolves the day as the table says (the engine's input)", () => {
        const t = mcxDayOf(row.date, row.cal)!;
        expect({ close: t.close, cutoff: t.brokerCutoff, squareOff: t.squareOffAt, entryStart: t.entryStart }).toEqual({
          close: row.close, cutoff: row.cutoff, squareOff: row.squareOff, entryStart: row.entryStart,
        });
      });

      it(`entries from ${row.entryStart} to ${row.lastEntry} inclusive`, () => {
        expect(at(hhmmPlus(row.entryStart, -1))).toBe("outside_hours");
        expect(at(row.entryStart)).toBe("PLACE");
        expect(at(row.lastEntry)).toBe("PLACE");
        expect(at(hhmmPlus(row.lastEntry, 1))).toBe("outside_hours");
      });

      it("nothing at our square-off, Angel's cut-off, the close, or after midnight", () => {
        for (const t of [row.squareOff, hhmmPlus(row.squareOff, -1), row.cutoff, row.close, "23:59", "00:30", "08:59"]) {
          expect(at(t)).toBe("outside_hours");
        }
      });
    });
  }

  it("the last entry is never later than the day's cut-off − 70 min by default (= M2's lastEntry), nor 22:30", () => {
    for (const row of HOURS) {
      const t = mcxDayOf(row.date, row.cal)!;
      const expected = t.lastEntry < DEFAULT_MCX_LAST_ENTRY ? t.lastEntry : DEFAULT_MCX_LAST_ENTRY;
      expect(row.lastEntry).toBe(expected);
    }
  });

  it("every day from 3 Dec 2026 to 31 Jan 2027: the window ends at min(22:30, M2's lastEntry); closed days skip", () => {
    let traded = 0;
    for (let d = "2026-12-03"; d <= "2027-01-31"; d = addDays(d, 1)) {
      const t = mcxDayOf(d);
      const run = (hhmm: string) =>
        reason(runMcx({ at: { date: d, hhmm }, instrument: { expiry: "2027-03-19", noEntryFrom: "2027-03-18" } }));
      if (t === null || !t.covered) {
        // Closed, or not covered (from 1 Jan 2027 MCX's holiday list is unpublished): no new entry.
        expect(run("12:00")).toBe("outside_hours");
        expect(run("20:00")).toBe("outside_hours");
        continue;
      }
      traded++;
      const last = t.lastEntry < "22:30" ? t.lastEntry : "22:30";
      expect(run(last)).toBe("PLACE");
      expect(run(hhmmPlus(last, 1))).toBe("outside_hours");
    }
    expect(traded).toBeGreaterThan(15);
  });

  it("an UNCOVERED day (M2 covered false) takes no new entry at any minute: never trade on a guessed calendar", () => {
    // 24 Nov 2026 and New Year 2026: devolvement status unknown ("assumed"); 4 Jan 2027: MCX's 2027
    // holiday list is not published yet.
    for (const date of ["2026-11-24", "2026-01-01", "2027-01-04"]) {
      const t = mcxDayOf(date)!;
      expect(t.covered).toBe(false);
      for (const hhmm of [t.entryStart, "12:00", "17:30", "20:00", t.lastEntry]) {
        expect([date, hhmm, reason(runMcx({ at: { date, hhmm } }))]).toEqual([date, hhmm, "outside_hours"]);
      }
    }
  });

  it("closed days: a full MCX holiday (25 Dec 2026) and a Saturday", () => {
    for (const date of ["2026-12-25", "2026-12-05"]) {
      expect(mcxDayOf(date)).toBeNull();
      for (const hhmm of ["10:00", "20:00"]) expect(reason(runMcx({ at: { date, hhmm } }))).toBe("outside_hours");
    }
  });

  it("the trader's mcxLastEntry binds when earlier than the day's cap", () => {
    const s = { mcxLastEntry: "21:00" };
    expect(reason(runMcx({ settings: s, at: { date: MCX_DATE, hhmm: "21:00" } }))).toBe("PLACE");
    expect(reason(runMcx({ settings: s, at: { date: MCX_DATE, hhmm: "21:01" } }))).toBe("outside_hours");
  });

  it("the default mcxLastEntry (22:30) binds when the caller's offsets resolve later", () => {
    const late = mcxDayTimes(MCX_DATE, { entryStartAfterOpenMin: 15, lastEntryBeforeCutoffMin: 41, squareOffBeforeCutoffMin: 40 }, undefined, { nse: nseCalendar(), mcx: MCX_CAL })!;
    expect(late.lastEntry).toBe("22:59");
    const at = (hhmm: string, s: Partial<EngineSettings> = {}) => reason(runMcx({ market: { now: istAt(MCX_DATE, hhmm), mcxDay: late }, settings: s }));
    expect(at("22:30")).toBe("PLACE");
    expect(at("22:31")).toBe("outside_hours");
    expect(at("22:59", { mcxLastEntry: "23:30" })).toBe("PLACE");
    expect(at("23:00", { mcxLastEntry: "23:30" })).toBe("outside_hours");
  });

  it(`a caller's lastEntry past the cut-off − ${MCX_MIN_LAST_ENTRY_BEFORE_CUTOFF_MIN} min is capped there`, () => {
    const day: McxDayContext = { date: MCX_DATE, sessions: [{ open: "09:00", close: "23:55" }], brokerCutoff: "23:40", latestSquareOff: "23:38", entryStart: "09:15", lastEntry: "23:39", covered: true };
    const at = (hhmm: string) => reason(runMcx({ market: { now: istAt(MCX_DATE, hhmm), mcxDay: day }, settings: { mcxLastEntry: "23:50" } }));
    expect(at("23:07")).toBe("PLACE");
    expect(at("23:08")).toBe("outside_hours");
  });

  it(`the hard cap matches M2's validator: the latest legal last entry is cut-off − ${MCX_MIN_LAST_ENTRY_BEFORE_CUTOFF_MIN} min`, () => {
    const minSq = MCX_UNDETECTED_DEVOLVEMENT_MIN + Math.ceil((DEFAULT_SQUAREOFF_DEADLINE_MARGIN_S + 1) / 60);
    expect(MCX_MIN_LAST_ENTRY_BEFORE_CUTOFF_MIN).toBe(minSq + 1);
    expect(validateSegmentEod({ segment: "MCX_FUT", squareOffBeforeCutoffMin: minSq, lastEntryBeforeCutoffMin: minSq + 1 })).toBeNull();
    expect(validateSegmentEod({ segment: "MCX_FUT", squareOffBeforeCutoffMin: minSq, lastEntryBeforeCutoffMin: minSq })).not.toBeNull();
    expect(DEFAULT_MCX_EOD_OFFSETS.entryStartAfterOpenMin).toBe(15); // 09:00 + 15 = DEFAULT_MCX_ENTRY_START
    expect(DEFAULT_MCX_ENTRY_START).toBe("09:15");
  });

  it("the trader's mcxEntryStart, and the later of it and the session's start on an evening-only day", () => {
    const at = (date: string, hhmm: string, start = "10:00") => reason(runMcx({ settings: { mcxEntryStart: start }, at: { date, hhmm, cal: HOLIDAY_CAL } }));
    expect(at(MCX_DATE, "09:59")).toBe("outside_hours");
    expect(at(MCX_DATE, "10:00")).toBe("PLACE");
    expect(at("2026-12-17", "17:14")).toBe("outside_hours");
    expect(at("2026-12-17", "17:15")).toBe("PLACE");
    expect(at("2026-12-17", "17:59", "18:00")).toBe("outside_hours");
    expect(at("2026-12-17", "18:00", "18:00")).toBe("PLACE");
  });

  it("NSE's tradingStart / tradingEnd / futLastEntry never bound an MCX entry", () => {
    const s = { tradingStart: "11:00", tradingEnd: "15:15", futLastEntry: "15:00" };
    expect(reason(runMcx({ settings: s, at: { date: MCX_DATE, hhmm: "09:15" } }))).toBe("PLACE");
    expect(reason(runMcx({ settings: s, at: { date: MCX_DATE, hhmm: "20:00" } }))).toBe("PLACE");
  });

  it("fails closed on missing or unusable MCX day data", () => {
    const base = mcxDayOf(MCX_DATE)!;
    const bad: Array<[string, McxDayContext | null | undefined]> = [
      ["no MCX day (the caller resolved none)", undefined],
      ["MCX closed (null)", null],
      ["yesterday's day", mcxDayOf("2026-12-08")],
      ["a malformed cut-off", { ...base, brokerCutoff: "23.40" }],
      ["a cut-off after the close", { ...base, brokerCutoff: "23:58" }],
      ["no sessions", { ...base, sessions: [] }],
      ["a malformed session", { ...base, sessions: [{ open: "9", close: "23:55" }] }],
      ["a malformed entry start", { ...base, entryStart: "" }],
      ["a malformed last entry", { ...base, lastEntry: "late" }],
      ["a malformed latest square-off", { ...base, latestSquareOff: "23:3" }],
      ["a latest square-off AT the cut-off", { ...base, latestSquareOff: "23:40" }],
      ["not covered", { ...base, covered: false }],
      ["no covered flag", { ...base, covered: undefined as never }],
    ];
    for (const [name, mcxDay] of bad) {
      expect([name, reason(runMcx({ market: { mcxDay } }))]).toEqual([name, "outside_hours"]);
    }
  });

  it("outside a session even inside [entry start, last entry] → outside_hours (a split day's gap)", () => {
    const day: McxDayContext = { date: MCX_DATE, sessions: [{ open: "09:00", close: "13:00" }, { open: "17:00", close: "23:55" }], brokerCutoff: "23:40", latestSquareOff: "23:38", entryStart: "09:15", lastEntry: "22:30", covered: true };
    const at = (hhmm: string) => reason(runMcx({ market: { now: istAt(MCX_DATE, hhmm), mcxDay: day } }));
    expect(at("13:00")).toBe("PLACE");
    expect(at("13:01")).toBe("outside_hours");
    expect(at("16:59")).toBe("outside_hours");
    expect(at("17:00")).toBe("PLACE");
  });
});

describe("mcxCloseWindowOpen — when our own order may CLOSE an MCX position (v3 EXIT / reversal)", () => {
  const open = (date: string, hhmm: string, cal = MCX_CAL) => mcxCloseWindowOpen(istAt(date, hhmm), mcxDayOf(date, cal));

  it("from the session open to M2's latestSquareOff (cut-off − the 60 s margin, rounded down): never AT Angel's cut-off", () => {
    expect(mcxDayOf(MCX_DATE)!.latestSquareOff).toBe("23:38");
    expect(open(MCX_DATE, "08:59")).toBe(false);
    expect(open(MCX_DATE, "09:00")).toBe(true); // before the 09:15 entry start: a close needs no entry setting
    expect(open(MCX_DATE, "23:38")).toBe(true);
    expect(open(MCX_DATE, "23:39")).toBe(false);
    expect(open(MCX_DATE, "23:40")).toBe(false); // Angel's cut-off: Angel refuses
    expect(open(MCX_DATE, "23:55")).toBe(false);
  });

  it("a devolvement day (cut-off 23:10 → 23:08), a summer day (23:15 → 23:13), a morning-only day (16:45 → 16:43)", () => {
    expect([open("2026-12-16", "23:08"), open("2026-12-16", "23:09")]).toEqual([true, false]);
    expect([open("2026-06-10", "23:13", SUMMER_CAL), open("2026-06-10", "23:14", SUMMER_CAL)]).toEqual([true, false]);
    expect([open("2026-12-18", "16:43", HOLIDAY_CAL), open("2026-12-18", "16:44", HOLIDAY_CAL)]).toEqual([true, false]);
    expect([open("2026-12-17", "16:59", HOLIDAY_CAL), open("2026-12-17", "17:00", HOLIDAY_CAL)]).toEqual([false, true]);
  });

  it("an uncovered day still allows a close (closing reduces risk); a closed day, no day or another day's does not", () => {
    expect(mcxDayOf("2026-11-24")!.covered).toBe(false);
    expect(open("2026-11-24", "20:00")).toBe(true);
    expect(open("2026-12-25", "12:00")).toBe(false);
    expect(mcxCloseWindowOpen(MCX_NOW, undefined)).toBe(false);
    expect(mcxCloseWindowOpen(MCX_NOW, null)).toBe(false);
    expect(mcxCloseWindowOpen(MCX_NOW, mcxDayOf("2026-12-08"))).toBe(false);
  });
});

describe("NFO decides byte-identically with every MCX setting and an MCX day present", () => {
  const mcxOnly: Partial<EngineSettings> = { mcxEnabled: true, mcxMarginBudget: 1, mcxEntryStart: "09:00", mcxLastEntry: "23:00", mcxMaxBasisPct: 50 };
  const grid: Array<Parameters<typeof runFut>[0]> = [
    {},
    { signal: { action: "SELL" } },
    { market: { now: new Date("2026-12-01T03:44:00Z") } }, // 09:14
    { market: { now: new Date("2026-12-01T09:30:00Z") } }, // 15:00
    { market: { now: new Date("2026-12-01T09:31:00Z") } }, // 15:01
    { market: { now: new Date("2026-12-01T14:30:00Z") } }, // 20:00
    { config: { bandRef: "chart_contract" }, market: { ltp: 26_300 } },
    { settings: { futMarginBudget: 100_000 } },
    { open: [openFut({ symbol: "BANKNIFTY1!", underlying: "BANKNIFTY" })] },
    { day: { stoppedOutToday: ["FUT:NIFTY"] } },
    { instrument: { expiry: "2026-12-01" }, market: { now: new Date("2026-12-01T09:20:00Z") } },
  ];
  for (const [i, over] of grid.entries()) {
    it(`grid #${i}`, () => {
      const plain = runFut(over);
      const withMcx = runFut({ ...over, settings: { ...over?.settings, ...mcxOnly }, market: { ...over?.market, mcxDay: mcxDayOf("2026-12-01") } });
      expect(JSON.stringify(withMcx)).toBe(JSON.stringify(plain));
    });
  }
});

describe("the basis bound per segment", () => {
  // chart_contract band: the alert price matches the chart contract; the TRADED LTP sits 3% above it.
  const mcxBasis = (s: Partial<EngineSettings>) =>
    reason(runMcx({ config: { bandRef: "chart_contract" }, instrument: { chartContractLtp: 5_500 }, market: { ltp: 5_665 }, settings: s }));
  const nfoBasis = (s: Partial<EngineSettings>) =>
    reason(runFut({ config: { bandRef: "chart_contract" }, instrument: { chartContractLtp: 25_700 }, market: { ltp: 26_471 }, settings: s }));

  it("MCX reads mcxMaxBasisPct (default 2), never futMaxBasisPct", () => {
    expect(mcxBasis({})).toBe("outside_price_band");
    expect(mcxBasis({ futMaxBasisPct: 5 })).toBe("outside_price_band");
    expect(mcxBasis({ mcxMaxBasisPct: 5 })).toBe("PLACE");
    expect(mcxBasis({ mcxMaxBasisPct: 2.99 })).toBe("outside_price_band");
  });

  it("NFO reads futMaxBasisPct, never mcxMaxBasisPct", () => {
    expect(nfoBasis({})).toBe("outside_price_band");
    expect(nfoBasis({ mcxMaxBasisPct: 5 })).toBe("outside_price_band");
    expect(nfoBasis({ futMaxBasisPct: 5 })).toBe("PLACE");
  });
});

describe("the margin budget per segment", () => {
  const wide = { futLeverageCap: 5 }; // keep the shared notional cap out of the way

  it("an MCX entry is charged against the MCX budget and MCX positions' charges", () => {
    // 220k + 80k = 300k fits the 300k budget; 220,001 does not.
    expect(reason(runMcx({ settings: wide, open: [openMcx({ capitalCharge: 220_000 })] }))).toBe("PLACE");
    expect(reason(runMcx({ settings: wide, open: [openMcx({ capitalCharge: 220_001 })] }))).toBe("insufficient_margin");
    expect(reason(runMcx({ settings: { ...wide, mcxMarginBudget: 79_999 } }))).toBe("insufficient_margin");
  });

  it("an NFO position's charge never uses the MCX budget (when its exchange is known)", () => {
    expect(reason(runMcx({ settings: wide, open: [openFut({ exchange: "NFO", capitalCharge: 450_000 })] }))).toBe("PLACE");
  });

  it("a position of UNKNOWN exchange counts against both budgets (the safe side)", () => {
    expect(reason(runMcx({ settings: wide, open: [openFut({ exchange: undefined, capitalCharge: 220_001 })] }))).toBe("insufficient_margin");
    expect(reason(runFut({ settings: wide, open: [openMcx({ exchange: undefined, underlying: "CRUDEOIL", capitalCharge: 310_001 })] }))).toBe("insufficient_margin");
  });

  it("an NFO entry is charged against futMarginBudget, never the MCX budget or MCX positions' charges", () => {
    // NFO budget 500k: NIFTY 190k + an MCX position's 400k would be 590k if it counted.
    expect(reason(runFut({ settings: wide, open: [openMcx({ capitalCharge: 400_000 })] }))).toBe("PLACE");
    expect(reason(runFut({ settings: { ...wide, mcxMarginBudget: 0 } }))).toBe("PLACE");
  });

  it("an open MCX future with no usable charge blocks MCX entries (margin_unavailable), not NFO ones", () => {
    expect(reason(runMcx({ settings: wide, open: [openMcx({ capitalCharge: undefined })] }))).toBe("margin_unavailable");
    expect(reason(runFut({ settings: wide, open: [openMcx({ capitalCharge: undefined })] }))).toBe("PLACE");
  });

  it("the notional cap, the risk budget and the confirmed capital stay SHARED across segments", () => {
    // Open NIFTY notional 65 × 25,600 = 16.64L; + CRUDEOIL 5.5L = 22.14L > 2 × 10L.
    expect(reason(runMcx({ open: [openFut({ exchange: "NFO" })] }))).toBe("notional_cap");
    // Open risk 45,000 + 5,500 > 50,000.
    expect(reason(runMcx({ settings: wide, open: [openFut({ exchange: "NFO", riskAtStop: 45_000 })] }))).toBe("risk_budget");
    expect(reason(runMcx({ day: { deployedCapital: 920_001 } }))).toBe("insufficient_capital");
  });
});

describe("pointValue in every ₹ gate (risk, notional cap, margin plausibility)", () => {
  const ctxOf = (snap: typeof GOLDM_JAN, margin: number, now = MCX_NOW): Partial<InstrumentContext> => ({
    ...snap, noEntryFrom: "2026-12-21", marginPerLot: margin, marginAsOf: now.getTime() - 60_000, chartContractLtp: undefined,
  });
  const goldm = (over: { margin?: number; settings?: Partial<EngineSettings> } = {}) =>
    runMcx({
      signal: { symbol: "MCX:GOLDM1!", price: 130_000 },
      market: { ltp: 130_000 },
      config: { symbol: "MCX:GOLDM1!", underlying: "GOLDM" },
      instrument: ctxOf(GOLDM_JAN, over.margin ?? 90_000),
      settings: over.settings,
    });

  it("GOLDM (0.1 per unit): risk = 100 × 1,300 × 0.1 = ₹13,000; notional ₹13L; margin plausible from ₹65,000", () => {
    const o = placed(goldm());
    expect([o.qty, o.lots, o.capitalCharge, o.riskAtStop]).toEqual([100, 1, 90_000, 13_000]);
    expect(reason(goldm({ settings: { maxRiskPerTrade: 12_999 } }))).toBe("risk_per_trade");
    expect(reason(goldm({ settings: { maxRiskPerTrade: 13_000 } }))).toBe("PLACE");
    expect(reason(goldm({ settings: { futLeverageCap: 1.29 } }))).toBe("notional_cap");
    expect(reason(goldm({ settings: { futLeverageCap: 1.31 } }))).toBe("PLACE");
    // Without × 0.1 one lot would read ₹1.3 Cr and a correct ₹90k margin would be "implausible".
    expect(reason(goldm({ margin: 64_999 }))).toBe("margin_unavailable");
    expect(reason(goldm({ margin: 65_000 }))).toBe("PLACE");
    expect(reason(goldm({ margin: 1_300_001, settings: { mcxMarginBudget: 5_000_000, totalCapital: 5_000_000 } }))).toBe("margin_unavailable");
  });

  it("GOLD (100 per unit, 1 kg lot): qty 1, risk = 1 × 1,300 × 100 = ₹1.3L", () => {
    const run = (s: Partial<EngineSettings>) =>
      runMcx({
        signal: { symbol: "MCX:GOLD1!", price: 130_000 },
        market: { ltp: 130_000 },
        config: { symbol: "MCX:GOLD1!", underlying: "GOLD" },
        instrument: ctxOf(GOLD_FEB, 1_040_000),
        settings: { mcxMarginBudget: 2_000_000, totalCapital: 5_000_000, futLeverageCap: 3, maxDailyLoss: 200_000, maxRiskPerTrade: 130_000, ...s },
      });
    const o = placed(run({}));
    expect([o.qty, o.capitalCharge, o.riskAtStop]).toEqual([1, 1_040_000, 130_000]);
    expect(reason(run({ maxRiskPerTrade: 129_999 }))).toBe("risk_per_trade");
    expect(reason(run({ futLeverageCap: 2.59 }))).toBe("notional_cap"); // ₹1.3 Cr > 2.59 × ₹50L
  });

  it("ZINC (1000 per unit, 5 t lot): qty 5, risk = 5 × 3 × 1000 = ₹15,000", () => {
    const run = (s: Partial<EngineSettings>) =>
      runMcx({
        signal: { symbol: "MCX:ZINC1!", price: 300 },
        market: { ltp: 300 },
        config: { symbol: "MCX:ZINC1!", underlying: "ZINC" },
        instrument: ctxOf(ZINC_DEC, 150_000),
        settings: s,
      });
    const o = placed(run({}));
    expect([o.qty, o.capitalCharge, o.riskAtStop]).toEqual([5, 150_000, 15_000]);
    expect(reason(run({ maxRiskPerTrade: 14_999 }))).toBe("risk_per_trade");
  });

  it("an open MCX future's notional and risk are × its pointValue (GOLDM 0.1)", () => {
    // Open GOLDM: 100 × 130,000 × 0.1 = ₹13L notional; risk 100 × 1,300 × 0.1 = ₹13,000.
    const goldmOpen = openMcx({ symbol: "MCX:GOLDM1!", underlying: "GOLDM", qty: 100, entryPrice: 130_000, slPrice: 128_700, pointValue: 0.1, riskAtStop: undefined, capitalCharge: 90_000 });
    // CRUDEOIL 5.5L + GOLDM 13L = 18.5L ≤ 20L → PLACE; at a 1.84× cap it is not.
    expect(reason(runMcx({ open: [goldmOpen] }))).toBe("PLACE");
    expect(reason(runMcx({ open: [goldmOpen], settings: { futLeverageCap: 1.84 } }))).toBe("notional_cap");
    // Risk budget: 13,000 + 5,500 = 18,500.
    expect(reason(runMcx({ open: [goldmOpen], settings: { maxDailyLoss: 18_500 } }))).toBe("PLACE");
    expect(reason(runMcx({ open: [goldmOpen], settings: { maxDailyLoss: 18_499 } }))).toBe("risk_budget");
  });
});

describe("the hours an MCX snapshot's date is judged on", () => {
  it("noEntryFrom and the expiry are compared with the decision's IST date (not UTC)", () => {
    // 00:30 IST on 10 Dec is still 9 Dec in UTC; MCX is closed then anyway → outside_hours, never a PLACE.
    expect(reason(runMcx({ market: { now: istAt("2026-12-10", "00:30"), mcxDay: mcxDayOf("2026-12-10") }, instrument: { noEntryFrom: "2026-12-10" } }))).toBe(
      "contract_unresolved",
    );
  });
});

// Keep the shared NOW import honest (the NFO fixtures are pinned to 1 Dec 2026, MCX to 9 Dec 2026).
it("fixture dates", () => {
  expect(NOW.toISOString()).toBe("2026-12-01T04:30:00.000Z");
  expect(MCX_NOW.toISOString()).toBe("2026-12-09T14:30:00.000Z");
});
