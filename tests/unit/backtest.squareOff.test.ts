// Wave 2 R3b fix round — backtest parity with the live square-off.
//
// Live squares MIS off at settings.squareOffTime (equity, default 15:00) / futSquareOffTime
// (futures, default 15:10) and refuses equity entries after lastEntryTime (14:55). The equity and
// futures replays must do the same; the CLIs expose the times as flags defaulting to the live
// defaults, and every report states the square-off time it used. (The June 2026 equity results
// were produced before this and squared off at 15:15.)

import { describe, it, expect } from "bun:test";
import { replay } from "../../src/backtest/replay.ts";
import { buildReport, renderReportConsole, renderReportMarkdown } from "../../src/backtest/report.ts";
import { replayFutures } from "../../src/backtest/futuresReplay.ts";
import { argMap, futuresSetupLines, parseFuturesArgs } from "../../src/backtest/futuresRun.ts";
import { eqEodFlags } from "../../src/backtest/eodFlags.ts";
import type { Candle } from "../../src/broker/candles.ts";
import type { Settings, SymbolConfig } from "../../src/engine/types.ts";
import { at as fAt, baseInput, candleStore, flatDay, sig as fSig } from "../helpers/futuresBacktest.ts";
import { runFut } from "../helpers/futures.ts";

const D = "2026-06-15"; // a Monday
const at = (hhmm: string) => `${D}T${hhmm}:00+05:30`;
const bar = (hhmm: string, px: number): Candle => ({ timestamp: at(hhmm), open: px, high: px + 0.5, low: px - 0.5, close: px, volume: 10 });
/** A quiet day: no level is ever touched; the close moves so the exit minute is visible. */
const QUIET: Candle[] = [bar("09:15", 1000), bar("10:00", 1000), bar("14:58", 1001), bar("15:00", 1002), bar("15:09", 1003), bar("15:15", 1004), bar("15:20", 1005)];
const SECRET = "s";
const CFG: SymbolConfig = { symbol: "EQX", enabled: true, product: "MIS", qty: 10, slPct: 1, targetPct: 2, bandLowerPct: 1, bandUpperPct: 1, allowLong: true, allowShort: true };
const BASE: Settings = {
  killSwitch: true, maxOpenPositions: 5, maxDailyLoss: 0, totalCapital: 1_000_000, tradingStart: "09:15", tradingEnd: "15:15",
  webhookSecret: SECRET, globalPaperMode: false, paperTotalCapital: 0,
};
const run = (settings: Settings, signalAt = "10:00") =>
  replay({
    date: D,
    signals: [{ secret: SECRET, symbol: "EQX", price: 1000, barTime: at(signalAt), action: "BUY" }],
    candlesBySymbol: { EQX: QUIET },
    configsBySymbol: { EQX: CFG },
    settings,
  }).outcomes;

describe("equity replay — squares off at squareOffTime", () => {
  it("squareOffTime 15:00 → the 15:00 candle's close (not tradingEnd's 15:15)", () => {
    const o = run({ ...BASE, squareOffTime: "15:00" })[0]!;
    expect(o).toMatchObject({ kind: "trade", exitReason: "eod", exitPrice: 1002 });
  });
  it("squareOffTime 15:15 passed explicitly reproduces the old (pre-R3b, June 2026) behaviour", () => {
    expect(run({ ...BASE, squareOffTime: "15:15" })[0]).toMatchObject({ exitReason: "eod", exitPrice: 1004 });
    expect(run(BASE)[0]).toMatchObject({ exitReason: "eod", exitPrice: 1004 }); // absent → tradingEnd
  });
  it("lastEntryTime 14:55 refuses a 14:58 entry, as live does", () => {
    expect(run({ ...BASE, squareOffTime: "15:00", lastEntryTime: "14:55" }, "14:58")[0]).toMatchObject({ kind: "skip", decision: { type: "SKIP", reason: "outside_hours" } });
  });
});

describe("equity CLI flags + report", () => {
  it("--square-off / --last-entry default to the live defaults (15:00 / 14:55)", () => {
    expect(eqEodFlags(argMap([]))).toEqual({ squareOffTime: "15:00", lastEntryTime: "14:55", warnings: [] });
    expect(eqEodFlags(argMap(["--square-off", "15:15", "--last-entry", "15:15"]))).toMatchObject({ squareOffTime: "15:15", lastEntryTime: "15:15" });
    expect(eqEodFlags(argMap(["--square-off", "15:15"])).warnings.join(" ")).toContain("15:10");
  });
  it("rejects malformed times and a last entry after the square-off", () => {
    expect(() => eqEodFlags(argMap(["--square-off", "3pm"]))).toThrow();
    expect(() => eqEodFlags(argMap(["--square-off", "15:00", "--last-entry", "15:05"]))).toThrow();
  });
  it("the report states the square-off time it used (console + markdown + JSON)", () => {
    const r = buildReport({
      replay: replay({ date: D, signals: [], candlesBySymbol: {}, configsBySymbol: {}, settings: BASE }),
      strategyTrades: [], shortsDropped: 0, date: D, symbols: ["EQX"], squareOffTime: "15:00", lastEntryTime: "14:55",
    });
    expect(renderReportConsole(r)).toContain("EOD square-off at 15:00 IST");
    expect(renderReportMarkdown(r)).toContain("EOD square-off at 15:00 IST");
    expect(renderReportMarkdown(r)).toContain("last entry 14:55");
    expect(JSON.parse(JSON.stringify(r)).squareOffTime).toBe("15:00");
  });
});

describe("futures replay — MIS squares off at futSquareOffTime", () => {
  const D1 = "2026-12-01";
  it("futSquareOffTime 15:10 → the last in-session candle at/before 15:10 (15:00 in a 15-min series)", async () => {
    const store = candleStore({ [`NIFTY29DEC26FUT|${D1}`]: flatDay(D1, 25_700) });
    const r = await replayFutures(
      baseInput({ signals: [fSig(fAt(D1, "10:00"), 25_700)], getContractCandles: store.get, settings: { ...baseInput({}).settings, futSquareOffTime: "15:10" } }),
    );
    expect(r.trades[0]).toMatchObject({ exitReason: "eod", exitTime: fAt(D1, "15:00") });
  });
  it("--square-off defaults to 15:10 and the Exact test setup states it", () => {
    const base = ["--kind", "fut", "--symbols", "NIFTY1!", "--trades", "t", "--date", D1, "--qty-unit", "lots"];
    const c = parseFuturesArgs(argMap(base));
    expect(c.settings.futSquareOffTime).toBe("15:10");
    expect(futuresSetupLines(c).find(([k]) => k === "Holding")![1]).toContain("squared off at 15:10");
    expect(parseFuturesArgs(argMap([...base, "--square-off", "15:05"])).settings.futSquareOffTime).toBe("15:05");
    expect(() => parseFuturesArgs(argMap([...base, "--square-off", "nope"]))).toThrow();
  });
});

describe("engine — lastEntryTime is the EQUITY cut-off; futures keep futLastEntry", () => {
  it("a FUT entry at 14:58 with futLastEntry 15:00 is not refused by an equity lastEntryTime of 14:55", () => {
    const now = new Date("2026-12-01T14:58:00+05:30");
    const over = { market: { now }, instrument: { marginAsOf: now.getTime() - 60_000 } };
    const d = runFut({ ...over, settings: { lastEntryTime: "14:55", futLastEntry: "15:00" } });
    expect(d.type).toBe("PLACE");
    // … and futLastEntry still bounds the futures window.
    expect(runFut({ ...over, settings: { lastEntryTime: "15:00", futLastEntry: "14:55" } })).toEqual({ type: "SKIP", reason: "outside_hours" });
  });
});

describe("R3b review — L3: the backtest uses the SAME merged calendar as live (built-in + NSE_HOLIDAYS)", () => {
  it("the futures CLI's default holidays include NSE_HOLIDAYS", async () => {
    const { setNseCalendarForTests } = await import("../../src/util/calendar.ts");
    const before = process.env.NSE_HOLIDAYS;
    process.env.NSE_HOLIDAYS = "2027-03-22";
    setNseCalendarForTests(null);
    try {
      const c = parseFuturesArgs(argMap(["--kind", "fut", "--symbols", "NIFTY1!", "--trades", "t", "--date", "2026-12-01", "--qty-unit", "lots"]));
      expect(c.holidays).toContain("2027-03-22");
      expect(c.holidays).toContain("2026-12-25");
    } finally {
      if (before === undefined) delete process.env.NSE_HOLIDAYS;
      else process.env.NSE_HOLIDAYS = before;
      setNseCalendarForTests(null);
    }
  });
});

describe("R3b review — L5: the futures CLI refuses a last entry after the square-off", () => {
  it("--last-entry 15:12 with --square-off 15:10 → error", () => {
    const base = ["--kind", "fut", "--symbols", "NIFTY1!", "--trades", "t", "--date", "2026-12-01", "--qty-unit", "lots"];
    expect(() => parseFuturesArgs(argMap([...base, "--last-entry", "15:12", "--square-off", "15:10"]))).toThrow();
    expect(parseFuturesArgs(argMap([...base, "--last-entry", "15:00", "--square-off", "15:10"])).settings.futLastEntry).toBe("15:00");
  });
});

