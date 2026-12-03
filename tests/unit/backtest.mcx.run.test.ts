// MCX M9a — the MCX backtest CLI's pure parts (--exchange MCX): argument parsing, the per-date MCX
// times (M2's MCX calendar and mcxDayTimes, with flags as overrides), the "Exact test setup" listing,
// and the report (costs from the MCX schedule; the config, the calendar coverage and the data
// source always stated).

import { describe, it, expect } from "bun:test";
import { argMap } from "../../src/backtest/futuresRun.ts";
import { mcxDayTimesFor, mcxRunWarnings, mcxSetupLines, parseMcxArgs, type McxRunConfig } from "../../src/backtest/mcxRun.ts";
import { buildMcxReport, renderMcxReportConsole, renderMcxReportMarkdown } from "../../src/backtest/mcxReport.ts";
import { replayMcx } from "../../src/backtest/mcxReplay.ts";
import { costsMcx } from "../../src/backtest/mcxCosts.ts";
import { mcxDayTimes } from "../../src/util/segmentTimes.ts";
import { WINTER_TIMES, at, bar, mcxFlatDay, mcxInput, mcxStore, sig, withBars } from "../helpers/mcxBacktest.ts";

const BASE = [
  "--exchange", "MCX",
  "--symbols", "CRUDEOIL1!",
  "--trades", "./crude.csv",
  "--qty-unit", "lots",
  "--from", "2026-12-01", "--to", "2026-12-31",
  "--leverage-cap", "2", "--max-risk-per-trade", "20000", "--margin-budget", "500000",
];
const parse = (extra: string[] = [], base = BASE) => parseMcxArgs(argMap([...base, ...extra]));
const without = (flag: string, takesValue = true) => {
  const i = BASE.indexOf(flag);
  return [...BASE.slice(0, i), ...BASE.slice(i + (takesValue ? 2 : 1))];
};

describe("parseMcxArgs (--exchange MCX)", () => {
  it("derives the underlying from the TradingView ticker (CRUDEOIL1! → CRUDEOIL; MCX: prefix allowed)", () => {
    expect(parse().symbols).toEqual([{ symbol: "CRUDEOIL1!", underlying: "CRUDEOIL", tradesPath: "./crude.csv", lots: 1 }]);
    const c = parse(["--symbols", "MCX:GOLDM1!"]);
    expect(c.symbols[0]).toMatchObject({ symbol: "MCX:GOLDM1!", underlying: "GOLDM" });
  });

  it("takes several symbols with one trade list each, and lots per symbol", () => {
    const c = parse(["--symbols", "CRUDEOILM1!,GOLDM1!", "--trades", "a.csv,b.csv", "--lots", "2,1"]);
    expect(c.symbols.map((s) => [s.symbol, s.underlying, s.tradesPath, s.lots])).toEqual([
      ["CRUDEOILM1!", "CRUDEOILM", "a.csv", 2],
      ["GOLDM1!", "GOLDM", "b.csv", 1],
    ]);
    expect(c.configs["GOLDM1!"]).toMatchObject({ kind: "FUT", underlying: "GOLDM", lots: 1, product: "MIS", bandRef: "traded" });
  });

  it("requires --qty-unit (TradingView's qty column: lots or units)", () => {
    expect(() => parse([], without("--qty-unit"))).toThrow(/--qty-unit/);
  });

  it("refuses a commodity outside M3a's spec table (fail closed: never traded, never guessed)", () => {
    expect(() => parse(["--symbols", "GOLDTEN1!"])).toThrow(/GOLDTEN.*mcxSpec/);
    expect(() => parse(["--symbols", "COTTON1!"])).toThrow(/COTTON/);
  });

  it("has no multiplier flag: ₹ per point comes only from M3a's mcxSpec", () => {
    expect(() => parse(["--point-value-per-lot", "CRUDEOIL=100"])).toThrow(/mcxSpec/);
  });

  it("is intraday only: --holding nrml is refused", () => {
    expect(() => parse(["--holding", "nrml"])).toThrow(/intraday \(MIS\) only/);
  });

  it("the band reference is the traded contract: spot and chart_contract are refused (review HIGH-1)", () => {
    expect(() => parse(["--band-ref", "spot"])).toThrow(/spot/);
    expect(() => parse(["--band-ref", "chart_contract"])).toThrow(/volume/);
    expect(parse(["--band-ref", "traded"]).configs["CRUDEOIL1!"]!.bandRef).toBe("traded");
  });

  it("refuses clock-time --last-entry / --square-off / --expiry-cutoff: MCX times are offsets from Angel's cut-off", () => {
    expect(() => parse(["--last-entry", "22:30"])).toThrow(/--last-entry-before-cutoff/);
    expect(() => parse(["--square-off", "23:00"])).toThrow(/--square-off-before-cutoff/);
    expect(() => parse(["--expiry-cutoff", "15:00"])).toThrow(/expiry/);
  });

  it("defaults: M2's offsets (15 / 70 / 40 min), M3a's roll (1 day) and tender block (5 days), 8,000 rows per request, 1,500 ms pacing", () => {
    const c = parse();
    expect(c.times.offsets).toEqual({ entryStartAfterOpenMin: 15, lastEntryBeforeCutoffMin: 70, squareOffBeforeCutoffMin: 40 });
    expect(c).toMatchObject({ rollDays: 1, blockDaysBeforeTender: 5, maxRowsPerRequest: 8000, fetchDelayMs: 1500, timeframe: "ONE_MINUTE" });
  });

  it("validates the offsets with M2's validator (square-off before the cut-off, last entry before it, whole minutes)", () => {
    expect(() => parse(["--square-off-before-cutoff", "1"])).toThrow(/squareOffBeforeCutoffMin/);
    expect(() => parse(["--last-entry-before-cutoff", "40"])).toThrow(/lastEntryBeforeCutoffMin/);
    expect(() => parse(["--square-off-before-cutoff", "2.5"])).toThrow(/whole/);
  });

  it("--margin-pct must be in [5, 100] (the engine's margin plausibility floor is 5% of a lot)", () => {
    expect(() => parse(["--margin-pct", "4.9"])).toThrow(/margin-pct/);
    expect(() => parse(["--margin-pct", "101"])).toThrow(/margin-pct/);
    expect(parse(["--margin-pct", "5"]).marginPct).toBe(5);
  });

  it("--roll-days 0 is refused for delivery commodities (bullion, base metals): M3a's resolver would skip every signal", () => {
    expect(() => parse(["--symbols", "GOLDM1!", "--roll-days", "0"])).toThrow(/--roll-days 0.*GOLDM.*delivery/);
    expect(() => parse(["--symbols", "CRUDEOIL1!,ZINC1!", "--trades", "a.csv,b.csv", "--roll-days", "0"])).toThrow(/ZINC/);
    expect(parse(["--roll-days", "0"]).rollDays).toBe(0); // CRUDEOIL is cash-settled: allowed
  });

  it("--block-days-before-tender below Angel's five days is refused", () => {
    expect(() => parse(["--block-days-before-tender", "4"])).toThrow(/block-days-before-tender/);
  });

  it("malformed calendar overrides are refused, never ignored", () => {
    expect(() => parse(["--mcx-holidays", "2026-12-07:X"])).toThrow(/--mcx-holidays/);
    expect(() => parse(["--mcx-close-switches", "2026-12-07=25:00"])).toThrow(/--mcx-close-switches/);
    expect(() => parse(["--devolvement-days", "2026-13-01"])).toThrow(/--devolvement-days/);
  });
});

describe("mcxDayTimesFor — M2's MCX calendar and mcxDayTimes, flags as overrides (review MED-3, M2 seam)", () => {
  it("with no overrides it IS M2's mcxDayTimes (default offsets)", () => {
    const times = mcxDayTimesFor(parse());
    for (const d of ["2026-12-07", "2026-12-16", "2026-11-24", "2026-01-01", "2026-06-15", "2026-12-25", "2028-06-01"]) {
      const m2 = mcxDayTimes(d);
      expect(times(d)).toEqual(m2 === null ? null : expect.objectContaining({ open: m2.open, close: m2.close, brokerCutoff: m2.brokerCutoff, squareOffAt: m2.squareOffAt, lastEntry: m2.lastEntry, entryStart: m2.entryStart }));
    }
  });

  it("a winter day: 09:00–23:55, cut-off 23:40, entries 09:15–22:30, square-off 23:00; covered and close verified", () => {
    expect(mcxDayTimesFor(parse())("2026-12-07")).toMatchObject({
      open: "09:00", close: "23:55", brokerCutoff: "23:40", entryStart: "09:15", lastEntry: "22:30", squareOffAt: "23:00",
      covered: true, closeVerified: true, devolvement: "no",
    });
  });

  it("1 Jan 2026 (MCX's morning-only day, 09:00–17:00): the square-off comes before that day's cut-off", () => {
    const t = mcxDayTimesFor(parse())("2026-01-01")!;
    expect(t).toMatchObject({ open: "09:00", close: "17:00", brokerCutoff: "16:15", squareOffAt: "15:35", lastEntry: "15:05" });
  });

  it("an option-devolvement day (M2's list): cut-off 23:10 → square-off 22:30, last entry 22:00", () => {
    expect(mcxDayTimesFor(parse())("2026-12-16")).toMatchObject({ brokerCutoff: "23:10", squareOffAt: "22:30", lastEntry: "22:00", devolvement: "yes" });
  });

  it("an evening-only holiday (M2's list) opens at 17:00 (entries from 17:15)", () => {
    expect(mcxDayTimesFor(parse())("2026-11-24")).toMatchObject({ open: "17:00", entryStart: "17:15" });
  });

  it("flags override M2's data: --mcx-holidays (M2's MCX_HOLIDAYS format), --devolvement-days, --mcx-close-switches", () => {
    const times = mcxDayTimesFor(
      parse(["--mcx-holidays", "2026-12-07:M,2026-12-08", "--devolvement-days", "2026-12-09", "--mcx-close-switches", "2026-12-10=23:30"]),
    );
    expect(times("2026-12-07")).toMatchObject({ close: "17:00", brokerCutoff: "16:45", squareOffAt: "16:05" });
    expect(times("2026-12-08")).toBeNull();
    expect(times("2026-12-09")).toMatchObject({ brokerCutoff: "23:10", devolvement: "yes" });
    expect(times("2026-12-10")).toMatchObject({ close: "23:30" });
  });

  it("weekends, MCX holidays and dates past M2's data horizon have no session", () => {
    const times = mcxDayTimesFor(parse());
    expect(times("2026-12-05")).toBeNull();
    expect(times("2026-12-25")).toBeNull();
    expect(times("2028-06-01")).toBeNull();
  });
});

describe("mcxSetupLines — the exact configuration and the data source", () => {
  const c: McxRunConfig = parse(["--recorded-dir", "./data/recorded-candles", "--margin-pct", "11"]);
  const lines = new Map(mcxSetupLines(c));

  it("names the exchange, segment and symbols", () => {
    expect(lines.get("Exchange")).toContain("MCX");
    expect(lines.get("Symbols")).toContain("CRUDEOIL1! → CRUDEOIL");
  });
  it("states the session model (M2's calendar, its coverage, the overrides) and the offsets", () => {
    const s = lines.get("MCX session")!;
    expect(s).toContain("M2");
    expect(s).toContain("complete until");
    expect(s).toContain("overrides: none");
    expect(lines.get("Square-off")).toContain("40 min before Angel's MCX cut-off");
  });
  it("states the fill and band rules (HIGH-1): the traded contract's candle, never the alert price", () => {
    expect(lines.get("Fill")).toContain("candle open");
    expect(lines.get("Fill")).toContain("volume");
    expect(lines.get("Band")).toContain("traded");
  });
  it("states the exit conventions: a candle touching both levels counts as a stop; % levels are not snapped to the tick", () => {
    const e = lines.get("Exit")!;
    expect(e).toContain("touching both levels");
    expect(e).toContain("not snapped to the tick");
  });
  it("states the contract rule, including delivery commodities' block window", () => {
    expect(lines.get("Contract choice")).toContain("resolveMcxFuture");
  });
  it("states the data source chain and the request cap", () => {
    const ds = lines.get("Data source")!;
    expect(ds).toContain("getCandleData");
    expect(ds).toContain("MCX");
    expect(ds).toContain("8000 rows per request");
    expect(ds).toContain("./data/recorded-candles");
  });
  it("states the multiplier per underlying and its provenance", () => {
    expect(lines.get("₹ per point per lot")).toContain("CRUDEOIL 100");
    expect(lines.get("₹ per point per lot")).toContain("mcxSpec");
  });
  it("states the MCX cost schedule with its source", () => {
    expect(lines.get("Cost schedule")).toContain("CTT 0.01%");
    expect(lines.get("Cost schedule")).toContain("09-mcx.md §7");
  });
  it("says how the engine sees the contract until M1/M4", () => {
    expect(lines.get("Engine")).toContain("decide()");
  });
});

describe("mcxRunWarnings", () => {
  it("lists window dates M2 does not fully cover (here 1–2 Dec: devolvement status assumed before 3 Dec)", () => {
    expect(mcxRunWarnings(parse()).join(" ")).toMatch(/not fully covered.*2026-12-01/);
  });
  it("natural gas: a roll-day month spread beyond the band skips (outside_price_band)", () => {
    const w = mcxRunWarnings(parse(["--symbols", "NATURALGAS1!"])).join(" ");
    expect(w).toContain("NATURALGAS");
    expect(w).toContain("spread");
  });
  it("delivery commodities: says which ones and the block window", () => {
    const w = mcxRunWarnings(parse(["--symbols", "ZINC1!,GOLDM1!", "--trades", "a.csv,b.csv"])).join(" ");
    expect(w).toContain("ZINC");
    expect(w).toContain("GOLDM");
    expect(w).toContain("delivery");
  });
});

describe("buildMcxReport — costs from the MCX schedule, config always included", async () => {
  const D1 = "2026-12-01";
  const store = mcxStore({
    [`CRUDEOIL18DEC26FUT|${D1}`]: withBars(mcxFlatDay(D1, 8000), bar(D1, "21:05", 8100, 8165, 8090, 8150)),
  });
  const replay = await replayMcx(
    mcxInput({
      dayTimes: () => ({ ...WINTER_TIMES, covered: false, closeVerified: true, devolvement: "assumed" }),
      signals: [sig("CRUDEOIL1!", at(D1, "19:30"), 8000)],
      getContractCandles: store.get,
    }),
  );
  const report = buildMcxReport({ replay, setup: [["Exchange", "MCX (test)"]], title: "CRUDEOIL1! test", warnings: ["a warning"] });
  const t = report.trades[0]!;

  it("prices each trade with costsMcx on its own dates and ₹ per point", () => {
    const expected = costsMcx({ side: "LONG", entryPrice: 8000, exitPrice: 8160, rupeesPerPoint: 100, dates: { entry: D1, exit: D1 } });
    expect(t.cost).toBeCloseTo(expected.total, 9);
    expect(t.netPnl).toBeCloseTo(16_000 - expected.total, 9);
    expect(report.totals).toMatchObject({ trades: 1, wins: 1, grossPnl: 16_000 });
  });

  it("the markdown ends with the exact setup; the Days table shows times, coverage, close verification, devolvement and sources", () => {
    const md = renderMcxReportMarkdown(report);
    expect(md).toContain("## Exact test setup");
    expect(md).toContain("MCX (test)");
    expect(md).toContain("| Covered | Close verified | Devolvement |");
    expect(md).toMatch(/\| 2026-12-01 \| 09:00–23:55 \| 23:40 \|.*\| no \| yes \| assumed \|/);
    expect(md).toContain("live contract");
    expect(md).toContain("a warning");
    expect(md.indexOf("## Exact test setup")).toBeGreaterThan(md.indexOf("## Trades"));
  });

  it("the console rendering carries the totals and the setup", () => {
    const txt = renderMcxReportConsole(report);
    expect(txt).toContain("CRUDEOIL1! test");
    expect(txt).toContain("Exact test setup");
  });
});
