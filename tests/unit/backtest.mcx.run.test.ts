// MCX M9a — the MCX backtest CLI's pure parts (--exchange MCX): argument parsing, the per-date MCX
// session times (taken as parameters until M2's calendar merges), the "Exact test setup" listing,
// and the report (costs from the MCX schedule; the config and the data source always stated).

import { describe, it, expect } from "bun:test";
import { argMap } from "../../src/backtest/futuresRun.ts";
import { mcxDayTimesFromFlags, mcxRunWarnings, mcxSetupLines, parseMcxArgs, type McxRunConfig } from "../../src/backtest/mcxRun.ts";
import { buildMcxReport, renderMcxReportConsole, renderMcxReportMarkdown } from "../../src/backtest/mcxReport.ts";
import { replayMcx } from "../../src/backtest/mcxReplay.ts";
import { costsMcx } from "../../src/backtest/mcxCosts.ts";
import { at, bar, mcxFlatDay, mcxInput, mcxStore, sig, withBars } from "../helpers/mcxBacktest.ts";

const BASE = [
  "--exchange", "MCX",
  "--symbols", "CRUDEOIL1!",
  "--trades", "./crude.csv",
  "--qty-unit", "lots",
  "--from", "2026-12-01", "--to", "2026-12-31",
  "--mcx-close", "23:55",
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
    expect(c.configs["GOLDM1!"]).toMatchObject({ kind: "FUT", underlying: "GOLDM", lots: 1, product: "MIS", bandRef: "chart_contract" });
  });

  it("requires --qty-unit (TradingView's qty column: lots or units)", () => {
    expect(() => parse([], without("--qty-unit"))).toThrow(/--qty-unit/);
  });

  it("requires the MCX close (until M2's calendar): --mcx-close or --mcx-close-switches", () => {
    expect(() => parse([], without("--mcx-close"))).toThrow(/--mcx-close/);
    const c = parse(["--mcx-close-switches", "2026-11-02=23:55"], without("--mcx-close"));
    expect(c.times.closeSwitches).toEqual([{ from: "2026-11-02", close: "23:55" }]);
  });

  it("refuses a window with a weekday no close covers", () => {
    expect(() => parse(["--from", "2026-10-30", "--mcx-close-switches", "2026-11-02=23:55"], without("--mcx-close"))).toThrow(/2026-10-30/);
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

  it("refuses bandRef spot (commodities have no spot series)", () => {
    expect(() => parse(["--band-ref", "spot"])).toThrow(/spot/);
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

  it("validates the offsets: square-off ≥ 2 min before the cut-off, last entry before the square-off, whole minutes", () => {
    expect(() => parse(["--square-off-before-cutoff", "1"])).toThrow(/square-off-before-cutoff/);
    expect(() => parse(["--last-entry-before-cutoff", "40"])).toThrow(/last-entry-before-cutoff/);
    expect(() => parse(["--square-off-before-cutoff", "2.5"])).toThrow(/whole/);
  });
});

describe("mcxDayTimesFromFlags — the per-date session (matches M2's mcxDayTimes for the same facts)", () => {
  const times = parse([
    "--mcx-close-switches", "2026-03-09=23:30,2026-11-02=23:55",
    "--devolvement-days", "2026-12-16",
    "--evening-only-days", "2026-11-24",
    "--holidays", "2026-12-25",
  ], without("--mcx-close")).times;

  it("a winter day: 09:00–23:55, cut-off 23:40, entries 09:15–22:30, square-off 23:00", () => {
    expect(mcxDayTimesFromFlags("2026-12-07", times)).toEqual({
      open: "09:00", close: "23:55", brokerCutoff: "23:40", entryStart: "09:15", lastEntry: "22:30", squareOffAt: "23:00",
    });
  });
  it("a summer day (close 23:30): cut-off 23:15, last entry 22:05, square-off 22:35", () => {
    expect(mcxDayTimesFromFlags("2026-06-15", times)).toMatchObject({ close: "23:30", brokerCutoff: "23:15", lastEntry: "22:05", squareOffAt: "22:35" });
  });
  it("an option-devolvement day: Angel squares off 45 min before the close (23:10) → square-off 22:30, last entry 22:00", () => {
    expect(mcxDayTimesFromFlags("2026-12-16", times)).toMatchObject({ brokerCutoff: "23:10", squareOffAt: "22:30", lastEntry: "22:00" });
  });
  it("an evening-only holiday opens at 17:00 (entries from 17:15)", () => {
    expect(mcxDayTimesFromFlags("2026-11-24", times)).toMatchObject({ open: "17:00", entryStart: "17:15", close: "23:55" });
  });
  it("weekends and full holidays have no session", () => {
    expect(mcxDayTimesFromFlags("2026-12-05", times)).toBeNull();
    expect(mcxDayTimesFromFlags("2026-12-25", times)).toBeNull();
  });
});

describe("mcxSetupLines — the exact configuration and the data source", () => {
  const c: McxRunConfig = parse(["--recorded-dir", "./data/recorded-candles", "--margin-pct", "11"]);
  const lines = new Map(mcxSetupLines(c));

  it("names the exchange, segment and contract rule", () => {
    expect(lines.get("Exchange")).toContain("MCX");
    expect(lines.get("Symbols")).toContain("CRUDEOIL1! → CRUDEOIL");
  });
  it("states the session model and its offsets", () => {
    expect(lines.get("MCX session")).toContain("23:55");
    expect(lines.get("Square-off")).toContain("40 min before Angel's MCX cut-off");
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
  it("warns when no devolvement days are given", () => {
    expect(mcxRunWarnings(c).join(" ")).toContain("devolvement");
  });
});

describe("buildMcxReport — costs from the MCX schedule, config always included", async () => {
  const D1 = "2026-12-01";
  const store = mcxStore({
    [`CRUDEOIL18DEC26FUT|${D1}`]: withBars(mcxFlatDay(D1, 8000), bar(D1, "21:05", 8100, 8165, 8090, 8150)),
  });
  const replay = await replayMcx(mcxInput({ signals: [sig("CRUDEOIL1!", at(D1, "19:30"), 8000)], getContractCandles: store.get }));
  const report = buildMcxReport({ replay, setup: [["Exchange", "MCX (test)"]], title: "CRUDEOIL1! test", warnings: ["a warning"] });
  const t = report.trades[0]!;

  it("prices each trade with costsMcx on its own dates and ₹ per point", () => {
    const expected = costsMcx({ side: "LONG", entryPrice: 8000, exitPrice: 8160, rupeesPerPoint: 100, dates: { entry: D1, exit: D1 } });
    expect(t.cost).toBeCloseTo(expected.total, 9);
    expect(t.netPnl).toBeCloseTo(16_000 - expected.total, 9);
    expect(report.totals).toMatchObject({ trades: 1, wins: 1, grossPnl: 16_000 });
  });

  it("the markdown ends with the exact setup and lists the per-day session times and sources", () => {
    const md = renderMcxReportMarkdown(report);
    expect(md).toContain("## Exact test setup");
    expect(md).toContain("MCX (test)");
    expect(md).toContain("23:40"); // the day's Angel cut-off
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
