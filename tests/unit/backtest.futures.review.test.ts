// F5 review round 1 (TDD: written BEFORE the fixes).
//
// F1 — on an APPROXIMATE (spot + basis) day a contract-chart fill must not mix the REAL NIFTY1!
//      price with SYNTHETIC exits. (b) The basis is calibrated from the signal (signal price − spot
//      at that minute), so fill, exits and the band share one series; (a) with no calibration point
//      (a spot-chart signal) the fill comes from the synthetic candle.
// N1 — a built-in NSE holiday calendar (2026 full; 2027 only what is evidenced), used by default.
// N2 — a warning when synthetic (expired) months use today's master lot size.
// N4 — the console row shows entry → exit sources.
// N5 — the report notes that a next-month entry before the roll cut-off SKIPs position_exists.

import { describe, it, expect } from "bun:test";
import { makeContractCandleSource, replayFutures } from "../../src/backtest/futuresReplay.ts";
import { buildFuturesReport, renderFuturesReportConsole, renderFuturesReportMarkdown } from "../../src/backtest/futuresReport.ts";
import { argMap, futuresRunWarnings, futuresSetupLines, parseFuturesArgs } from "../../src/backtest/futuresRun.ts";
import { NSE_TRADING_HOLIDAYS, isTradingDay, monthlyExpiry } from "../../src/backtest/futuresCalendar.ts";
import type { BacktestContract } from "../../src/backtest/contractResolver.ts";
import type { ContractDayFetch } from "../../src/backtest/futuresReplay.ts";
import { DEC, at, baseInput, flatDay, futCfg, futSettings, sig } from "../helpers/futuresBacktest.ts";

const D = "2026-11-10";
const NOV: BacktestContract = { ...DEC, token: "synthetic:NIFTY24NOV26FUT", tradingsymbol: "NIFTY24NOV26FUT", expiry: "2026-11-24", synthetic: true };

/** Spot flat at 25,600; real NIFTY1! at 25,720; the model's basis is 40 → model error of 80 points. */
const approxSource = makeContractCandleSource({
  fetchLive: () => ({ ok: false, error: "no history" }),
  fetchSpot: (_u, date) => ({ ok: true, candles: flatDay(date, 25_600) }),
  basis: { mode: "constant", points: 40 },
});

const run = (cfgOver: Parameters<typeof futCfg>[0], signalChart: "contract" | "spot", price: number) =>
  replayFutures(
    baseInput({
      from: D,
      to: D,
      contracts: [NOV, DEC],
      signals: [sig(at(D, "10:00"), price)],
      symbols: { "NIFTY1!": { config: futCfg(cfgOver), signalChart } },
      getContractCandles: approxSource,
      getSpotCandles: (_u, date) => ({ ok: true, candles: flatDay(date, 25_600) }),
    }),
  );

describe("F1 — spot + basis days: one price series for fill, exits and band", () => {
  it("(b) a contract-chart signal calibrates the basis: a flat day is flat (P&L 0), not −₹5,200 of model error", async () => {
    const r = await run({}, "contract", 25_720);
    expect(r.trades).toHaveLength(1);
    expect(r.trades[0]).toMatchObject({ entryPrice: 25_720, exitReason: "eod", exitPrice: 25_720, pnl: 0, fillFrom: "contract_candle" });
  });
  it("(b) the band compares the signal with the calibrated series: no spurious outside_price_band", async () => {
    const r = await run({ bandLowerPct: 0.2, bandUpperPct: 0.2 }, "contract", 25_720);
    expect(r.outcomes.map((o) => (o.kind === "skip" && o.decision.type === "SKIP" ? o.decision.reason : o.kind))).toEqual(["trade"]);
  });
  it("(b) the day's APPROXIMATE note says the basis was calibrated, and from what", async () => {
    const r = await run({}, "contract", 25_720);
    const note = r.days[0]!.sources[0]!.note ?? "";
    expect(note).toContain("APPROXIMATE (spot + basis)");
    expect(note).toContain("calibrated");
    expect(note).toContain("120");
  });
  it("(a) a spot-chart signal has no calibration point: fill and exits both come from the modelled series", async () => {
    const r = await run({ bandRef: "spot" }, "spot", 25_600);
    expect(r.trades[0]).toMatchObject({ entryPrice: 25_640, exitPrice: 25_640, pnl: 0, fillFrom: "contract_candle" });
    expect(r.days[0]!.sources[0]!.note).toContain("modelled");
  });
  it("the report's Fill row states the rule", () => {
    const c = parseFuturesArgs(argMap(["--kind", "fut", "--symbols", "NIFTY1!", "--trades", "t", "--date", D, "--qty-unit", "lots"]));
    const fill = futuresSetupLines(c).find(([k]) => k === "Fill")![1];
    expect(fill).toContain("calibrated");
    expect(fill).toContain("spot + basis");
  });
});

describe("N1 — built-in NSE holiday calendar", () => {
  it("2026 has the 15 weekday holidays of NSE's 2026 circular + 15 Jan (declared later; R3b, NSE holiday master)", () => {
    const y2026 = NSE_TRADING_HOLIDAYS.filter((d) => d.startsWith("2026-"));
    expect(y2026).toHaveLength(16);
    expect(y2026).toContain("2026-01-15"); // Municipal Corporation Election - Maharashtra
    expect(y2026).toContain("2026-11-24"); // Guru Nanak Jayanti
    expect(y2026).toContain("2026-12-25");
  });
  it("is used by default: the November 2026 expiry moves to Mon 23 Nov", () => {
    expect(isTradingDay("2026-11-24")).toBe(false);
    expect(monthlyExpiry(2026, 11)).toBe("2026-11-23");
    expect(monthlyExpiry(2027, 1)).toBe("2027-01-25"); // 26 Jan 2027, evidenced by the scrip master
  });
  it("the CLI uses it unless --holidays overrides it", () => {
    const base = ["--kind", "fut", "--symbols", "NIFTY1!", "--trades", "t", "--date", D, "--qty-unit", "lots"];
    expect(parseFuturesArgs(argMap(base)).holidays).toEqual([...NSE_TRADING_HOLIDAYS]);
    expect(parseFuturesArgs(argMap([...base, "--holidays", "2026-12-25"])).holidays).toEqual(["2026-12-25"]);
  });
});

describe("N1 / N2 — run warnings", () => {
  const args = (...extra: string[]) =>
    parseFuturesArgs(argMap(["--kind", "fut", "--symbols", "NIFTY1!", "--trades", "t", "--qty-unit", "lots", ...extra]));
  it("warns when synthetic months use today's master lot size", () => {
    const w = futuresRunWarnings(args("--from", "2026-11-02", "--to", "2026-11-27"), [NOV, DEC]);
    expect(w.join("\n")).toMatch(/lot size/i);
    expect(w.join("\n")).toContain("--lot-size");
  });
  it("names the known lot revision when the window predates it", () => {
    const w = futuresRunWarnings(args("--from", "2025-12-01", "--to", "2025-12-20"), [{ ...NOV, expiry: "2025-12-30", tradingsymbol: "NIFTY30DEC25FUT" }]);
    expect(w.join("\n")).toContain("NSE/FAOP/70616");
  });
  it("no lot warning once --lot-size is given, or with no synthetic contract", () => {
    expect(futuresRunWarnings(args("--from", "2026-11-02", "--to", "2026-11-27", "--lot-size", "65"), [NOV, DEC]).join("\n")).not.toMatch(/lot size/i);
    expect(futuresRunWarnings(args("--from", "2026-12-01", "--to", "2026-12-20"), [DEC]).join("\n")).not.toMatch(/lot size/i);
  });
  it("warns that the 2027 holiday list is incomplete when the window reaches 2027", () => {
    expect(futuresRunWarnings(args("--from", "2026-12-20", "--to", "2027-01-15"), [DEC]).join("\n")).toMatch(/2027/);
    expect(futuresRunWarnings(args("--from", "2026-12-01", "--to", "2026-12-20"), [DEC])).toEqual([]);
  });
  it("the report shows run warnings as banners", async () => {
    const r = await run({}, "contract", 25_720);
    const rep = buildFuturesReport({ replay: r, setup: [], title: "x", config: futCfg(), settings: futSettings, warnings: ["CHECK THE LOT SIZE"] });
    expect(renderFuturesReportMarkdown(rep)).toContain("CHECK THE LOT SIZE");
    expect(renderFuturesReportConsole(rep)).toContain("CHECK THE LOT SIZE");
  });
});

describe("N4 / N5 — console sources and the roll-day note", async () => {
  // A carried NRML position entered on an APPROXIMATE day and closed on a live-contract day.
  const D1 = "2026-12-01";
  const D2 = "2026-12-02";
  const get = (c: BacktestContract, date: string): ContractDayFetch =>
    c.tradingsymbol !== "NIFTY29DEC26FUT"
      ? { ok: false, error: "none" }
      : date === D1
        ? { ok: true, candles: flatDay(D1, 25_700), source: "spot_basis" }
        : { ok: true, candles: flatDay(D2, 25_710), source: "live_contract" };
  const r = await replayFutures(
    baseInput({
      from: D1,
      to: D2,
      signals: [sig(at(D1, "10:00"), 25_700)],
      symbols: { "NIFTY1!": { config: futCfg({ product: "NRML" }), signalChart: "contract" } },
      getContractCandles: get,
    }),
  );
  const rep = buildFuturesReport({ replay: r, setup: [], title: "x", config: futCfg({ product: "NRML" }), settings: futSettings });
  it("the console trade row shows entry → exit sources", () => {
    expect(renderFuturesReportConsole(rep)).toContain("APPROXIMATE (spot + basis) → live contract");
  });
  it("the notes say a next-month entry before the roll cut-off SKIPs position_exists", () => {
    expect(renderFuturesReportMarkdown(rep)).toMatch(/before the cut-off.*position_exists/);
  });
});
