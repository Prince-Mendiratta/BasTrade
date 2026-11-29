// F5 — futures runner arguments, the "Exact test setup" listing and the futures report
// (TDD: written BEFORE impl). Hermetic: fixture replays only; the runner's I/O is not exercised.

import { describe, it, expect } from "bun:test";
import { argMap, parseFuturesArgs, futuresSetupLines } from "../../src/backtest/futuresRun.ts";
import {
  buildFuturesReport,
  missingFuturesSettings,
  renderFuturesReportConsole,
  renderFuturesReportMarkdown,
} from "../../src/backtest/futuresReport.ts";
import { replayFutures } from "../../src/backtest/futuresReplay.ts";
import { parseFuturesTradeList } from "../../src/backtest/futuresIngest.ts";
import { tradeCost } from "../../src/backtest/costs.ts";
import type { BacktestContract } from "../../src/backtest/contractResolver.ts";
import { DEC, JAN, at, bar, baseInput, candleStore, flatDay, futCfg, futSettings, sig, withBars } from "../helpers/futuresBacktest.ts";

const BASE = ["--kind", "fut", "--symbols", "NIFTY1!", "--trades", "t.csv", "--from", "2026-12-01", "--to", "2026-12-31"];
const parse = (...extra: string[]) => parseFuturesArgs(argMap([...BASE, ...extra]));

describe("parseFuturesArgs", () => {
  it("requires an explicit --qty-unit (the TradingView qty column is ambiguous for NIFTY1!)", () => {
    expect(() => parse()).toThrow(/--qty-unit/);
    expect(() => parse("--qty-unit", "contracts")).toThrow(/--qty-unit/);
    expect(parse("--qty-unit", "lots").qtyUnit).toBe("lots");
  });
  it("defaults: NIFTY underlying, 1 lot, MIS, pct 1/2, contract chart → chart_contract band, roll 3 days, close-at-cutoff", () => {
    const c = parse("--qty-unit", "lots");
    expect(c.underlying).toBe("NIFTY");
    expect(c.config).toMatchObject({ kind: "FUT", underlying: "NIFTY", lots: 1, product: "MIS", exitMode: "pct", slPct: 1, targetPct: 2, bandRef: "chart_contract" });
    expect(c.signalChart).toBe("contract");
    expect(c.rollDays).toBe(3);
    expect(c.rollPolicy).toBe("close-at-cutoff");
    expect(c.basis).toEqual({ mode: "linear", annualPct: 4.1 });
  });
  it("NRML + points exits + a spot chart", () => {
    const c = parse("--qty-unit", "units", "--holding", "nrml", "--exit", "points", "--sl-points", "60", "--target-points", "120", "--signal-chart", "spot", "--lots", "2");
    expect(c.config).toMatchObject({ product: "NRML", exitMode: "points", slPoints: 60, targetPoints: 120, bandRef: "spot", lots: 2 });
  });
  it("points exits need both point values", () => {
    expect(() => parse("--qty-unit", "lots", "--exit", "points", "--sl-points", "60")).toThrow(/--target-points/);
  });
  it("auto-roll is refused: trader decision pending", () => {
    expect(() => parse("--qty-unit", "lots", "--rollover", "auto-roll")).toThrow(/decision pending/);
  });
  it("futures risk settings are NOT defaulted (absent → the engine skips futures_not_configured)", () => {
    const c = parse("--qty-unit", "lots");
    expect(c.settings.futLeverageCap).toBeUndefined();
    expect(c.settings.maxRiskPerTrade).toBeUndefined();
    expect(c.settings.futMarginBudget).toBeUndefined();
  });
  it("a JSON config supplies them; flags override it", () => {
    const json = { futLeverageCap: 2, maxRiskPerTrade: 20_000, futMarginBudget: 500_000, futLastEntry: "15:00", futExpiryCutoff: "14:30" };
    const c = parseFuturesArgs(argMap([...BASE, "--qty-unit", "lots", "--max-risk-per-trade", "15000"]), json);
    expect(c.settings).toMatchObject({ futLeverageCap: 2, maxRiskPerTrade: 15_000, futMarginBudget: 500_000, futLastEntry: "15:00" });
    expect(c.rollCutoff).toBe("14:30"); // defaults to the expiry cut-off
  });
  it("basis flag forms", () => {
    expect(parse("--qty-unit", "lots", "--basis", "constant:90").basis).toEqual({ mode: "constant", points: 90 });
    expect(() => parse("--qty-unit", "lots", "--basis", "magic")).toThrow(/--basis/);
  });
});

describe("futuresSetupLines — every setting used", () => {
  const c = parse("--qty-unit", "lots", "--holidays", "2026-12-25");
  const lines = futuresSetupLines(c);
  const keys = lines.map(([k]) => k);
  it("lists the symbol, holding, lots, exits, chart, band, roll, margin, basis, qty unit, holidays and costs", () => {
    for (const k of ["Symbol", "Holding", "Lots", "Exit", "Signal chart", "Band reference", "Roll days", "Rollover policy", "Roll / expiry cut-off", "Margin", "Basis model", "TradingView qty unit", "Holidays", "Cost schedule"]) {
      expect(keys).toContain(k);
    }
  });
  it("lists every futures risk setting, saying 'not set' for absent ones", () => {
    const risk = lines.filter(([k]) => k.startsWith("fut") || k === "maxRiskPerTrade" || k === "riskBudgetMode");
    expect(risk.length).toBeGreaterThanOrEqual(10);
    expect(lines.find(([k]) => k === "futLeverageCap")![1]).toContain("not set");
  });
});

describe("futures report — from a fixture replay", async () => {
  const NOV: BacktestContract = { ...DEC, token: "synthetic:NIFTY24NOV26FUT", tradingsymbol: "NIFTY24NOV26FUT", expiry: "2026-11-24", synthetic: true };
  const store = candleStore({
    "NIFTY29DEC26FUT|2026-12-22": flatDay("2026-12-22", 25_700),
    "NIFTY29DEC26FUT|2026-12-23": flatDay("2026-12-23", 25_710),
    "NIFTY29DEC26FUT|2026-12-24": flatDay("2026-12-24", 25_720),
    "NIFTY25JAN27FUT|2026-12-24": flatDay("2026-12-24", 25_870),
  });
  // The short on the (expired, synthetic) November contract hits its 2% target the same day.
  const approx = candleStore(
    { "NIFTY24NOV26FUT|2026-11-10": withBars(flatDay("2026-11-10", 25_690), bar("2026-11-10", "11:00", 25_690, 25_700, 25_100, 25_200)) },
    "spot_basis",
  );
  const get = (c: BacktestContract, d: string) => (c.synthetic ? approx.get(c, d) : store.get(c, d));
  const cfgNrml = futCfg({ product: "NRML" });
  const replay = await replayFutures(
    baseInput({
      from: "2026-11-10",
      to: "2026-12-24",
      contracts: [NOV, DEC, JAN],
      signals: [
        sig(at("2026-11-10", "10:00"), 25_690, "SELL"),
        sig(at("2026-12-22", "10:00"), 25_700),
        sig(at("2026-12-24", "14:45"), 25_720),
      ],
      symbols: { "NIFTY1!": { config: cfgNrml, signalChart: "contract" } },
      getContractCandles: get,
    }),
  );
  const csv = [
    "Trade number,Type,Date and time,Signal,Price INR,Size (qty),Net PnL INR",
    "1,Exit long,2026-12-23 11:00,x,25750,1,3250",
    "1,Entry long,2026-12-22 10:00,x,25700,1,",
  ].join("\n");
  const ingest = parseFuturesTradeList(csv, { secret: "s", symbol: "NIFTY1!", qtyUnit: "lots", lotSizeFor: () => 65 });
  const c = parse("--qty-unit", "lots", "--holding", "nrml");
  const report = buildFuturesReport({ replay, ingest, setup: futuresSetupLines(c), title: "NIFTY1! 2026-11-10..2026-12-24", config: cfgNrml, settings: futSettings });
  const md = renderFuturesReportMarkdown(report);
  const con = renderFuturesReportConsole(report);

  it("costs every trade with the futures schedule on its own dates", () => {
    const t = report.trades[1]!;
    const expected = tradeCost("FUT", t.side, t.entryPrice, t.exitPrice, t.units, { entry: "2026-12-22", exit: "2026-12-24" }).total;
    expect(t.cost).toBeCloseTo(expected, 9);
    expect(t.netPnl).toBeCloseTo(t.pnl - expected, 9);
  });
  it("splits long / short with gross, costs and net", () => {
    expect(report.bySide.short.trades).toBe(1);
    expect(report.bySide.long.trades).toBe(2);
    expect(report.bySide.total.netPnl).toBeCloseTo(report.bySide.total.grossPnl - report.bySide.total.costs, 9);
  });
  it("reports margin, risk at stop, nights carried and closes by reason", () => {
    expect(report.peakMargin).toBeGreaterThan(0);
    expect(report.maxRiskAtStop).toBeGreaterThan(0);
    expect(report.nightsCarried).toBe(2);
    expect(report.exitReasonCounts.target).toBe(1);
    expect(report.exitReasonCounts.roll_close).toBe(1);
    expect(report.exitReasonCounts.end_of_window).toBe(1);
  });
  it("labels the data source per day, APPROXIMATE for spot + basis", () => {
    expect(report.days.find((d) => d.date === "2026-11-10")!.label).toContain("APPROXIMATE (spot + basis)");
    expect(report.days.find((d) => d.date === "2026-12-22")!.label).toContain("live contract");
    expect(report.approximateDays).toBe(1);
    expect(md).toContain("APPROXIMATE (spot + basis)");
  });
  it("the markdown has the trade columns and an Exact test setup section", () => {
    for (const col of ["Lots", "Lot size", "Units", "Points", "₹/pt", "Margin", "Risk at stop", "Days held", "Source"]) expect(md).toContain(col);
    expect(md).toContain("## Exact test setup");
    expect(md).toContain("| Rollover policy | close-at-cutoff");
    expect(con).toContain("Exact test setup");
  });
  it("shows the strategy baseline as TradingView reports it, with its qty unit", () => {
    expect(report.strategy.trades).toBe(1);
    expect(report.strategy.netPnl).toBe(3250);
    expect(md).toContain("qty unit: lots");
  });
});

describe("futures report — futures not configured", async () => {
  const plain = {
    killSwitch: true,
    maxOpenPositions: 5,
    maxDailyLoss: 10_000,
    totalCapital: 1_000_000,
    tradingStart: "09:15",
    tradingEnd: "15:15",
    webhookSecret: "fut-secret",
    globalPaperMode: false,
    paperTotalCapital: 0,
  };
  const store = candleStore({ "NIFTY29DEC26FUT|2026-12-01": flatDay("2026-12-01", 25_700) });
  const replay = await replayFutures(
    baseInput({ settings: plain, signals: [sig(at("2026-12-01", "10:00"), 25_700)], getContractCandles: store.get }),
  );
  const cfg = futCfg();
  const report = buildFuturesReport({ replay, setup: [], title: "x", config: cfg, settings: plain });
  it("names the missing settings", () => {
    expect(missingFuturesSettings(cfg, plain)).toEqual(
      expect.arrayContaining(["futLeverageCap", "maxRiskPerTrade", "futMarginBudget", "futLastEntry", "futExpiryCutoff"]),
    );
  });
  it("says clearly that every signal was skipped and why", () => {
    expect(report.notConfigured).toBe(true);
    const md = renderFuturesReportMarkdown(report);
    expect(md).toMatch(/ALL 1 signal\(s\) SKIPPED: futures_not_configured/);
    expect(md).toContain("futLeverageCap");
  });
});
