// MCX M9a — the whole --exchange MCX pipeline with injected I/O (no Angel, no files): the parsed
// config → MCX contracts from master rows (+ expired ones for recorded data) → the ₹ multiplier →
// chunked Angel MCX fetches (fake transport) with the recorded fallback → the replay → the report
// stating its config and data sources. scripts/backtest-run.ts only adds the session, the master
// download and the file writes around runMcxBacktest().

import { describe, it, expect } from "bun:test";
import type { Candle, CandleDataRequest } from "../../src/broker/candles.ts";
import type { ScripMasterRow } from "../../src/broker/instruments.ts";
import { argMap } from "../../src/backtest/futuresRun.ts";
import { parseMcxArgs } from "../../src/backtest/mcxRun.ts";
import { runMcxBacktest, type McxPipelineDeps } from "../../src/backtest/mcxPipeline.ts";
import { renderMcxReportMarkdown } from "../../src/backtest/mcxReport.ts";
import type { McxBacktestContract } from "../../src/backtest/mcxContracts.ts";
import { MCX_EXPIRED_HISTORY } from "../../src/backtest/mcxCandles.ts";
import { at, bar, mcxFlatDay, mcxMasterRow, withBars } from "../helpers/mcxBacktest.ts";
import { expiredMcxContract } from "../../src/backtest/mcxContracts.ts";

const SECRET = "mcx-secret";
const ARGS = [
  "--exchange", "MCX",
  "--symbols", "CRUDEOIL1!",
  "--trades", "crude.csv",
  "--qty-unit", "lots",
  "--from", "2026-11-16", "--to", "2026-12-02",
  "--recorded-dir", "./rec",
  "--contracts", "./expired.json",
  "--leverage-cap", "2", "--max-risk-per-trade", "20000", "--margin-budget", "500000",
  "--max-daily-loss", "50000",
];

/** Live master rows (02 §1.3 shapes): two crude contracts, plus rows that must be ignored. */
const MASTER: ScripMasterRow[] = [
  mcxMasterRow("CRUDEOIL", "2026-12-18", "576264"),
  mcxMasterRow("CRUDEOIL", "2027-01-19", "580377"),
  { ...mcxMasterRow("CRUDEOIL", "2026-12-16", "999001"), symbol: "CRUDEOIL16DEC268000CE", instrumenttype: "OPTFUT" },
  { ...mcxMasterRow("CRUDEOIL", "2026-12-18", "999002"), exch_seg: "NCO" },
  { token: "58875", symbol: "NIFTY29DEC26FUT", name: "NIFTY", exch_seg: "NFO", tick_size: "10.000000", expiry: "29DEC2026", lotsize: "65", instrumenttype: "FUTIDX" },
];
/** The November contract expired on 18 Nov: the live master no longer lists it (--contracts). */
const CRUDE_NOV = expiredMcxContract({ underlying: "CRUDEOIL", tradingsymbol: "CRUDEOIL18NOV26FUT", expiry: "2026-11-18" });

const CSV = [
  "﻿Trade number,Type,Date and time,Signal,Price INR,Size (qty),Net PnL INR,Net PnL %",
  "1,Exit long,2026-11-16 11:00,Close,7850.0,1,5000.00,0.64",
  "1,Entry long,2026-11-16 10:00,Long,7800.0,1,,",
  "2,Exit long,2026-12-01 21:05,Close,8160.0,1,16000.00,2.00",
  "2,Entry long,2026-12-01 19:30,Long,8000.0,1,,",
  "3,Exit short,2026-12-02 23:00,Close,8000.0,1,0.00,0.00",
  "3,Entry short,2026-12-02 22:00,Short,8000.0,1,,",
].join("\n");

function deps(over: Partial<McxPipelineDeps> = {}) {
  const calls: CandleDataRequest[] = [];
  const logs: string[] = [];
  const live: Record<string, Candle[]> = {
    "2026-12-01": withBars(mcxFlatDay("2026-12-01", 8000), bar("2026-12-01", "21:05", 8100, 8165, 8090, 8150)),
    "2026-12-02": mcxFlatDay("2026-12-02", 8000),
  };
  const recorded: Record<string, Candle[]> = { "CRUDEOIL18NOV26FUT|2026-11-16": mcxFlatDay("2026-11-16", 7800) };
  const d: McxPipelineDeps = {
    masterRows: MASTER,
    extraContracts: [CRUDE_NOV],
    readTrades: (p) => {
      if (p !== "crude.csv") throw new Error(`unexpected trade list ${p}`);
      return CSV;
    },
    secret: SECRET,
    fetchWindow: async (req) => {
      calls.push(req);
      const [fd] = req.fromdate.split(" ");
      const [td] = req.todate.split(" ");
      return Object.entries(live).filter(([k]) => k >= fd! && k <= td!).flatMap(([, c]) => c);
    },
    readRecorded: (k, date) => {
      const c = recorded[`${k.tradingsymbol}|${date}`];
      return c ? { ok: true, candles: c } : { ok: false, error: `no ./rec/${k.tradingsymbol}/${date}.json` };
    },
    asOf: "2026-12-03",
    sleep: async () => {},
    log: (l) => logs.push(l),
    ...over,
  };
  return { d, calls, logs };
}

describe("runMcxBacktest — Angel MCX (live contracts) + recorded (expired) → replay → report", async () => {
  const c = parseMcxArgs(argMap(ARGS));
  const { d, calls, logs } = deps();
  const out = await runMcxBacktest(c, d);

  it("keeps only the MCX FUTCOM rows of the underlying, plus the expired contract for recorded data", () => {
    expect(out.contracts.map((k) => k.tradingsymbol)).toEqual(["CRUDEOIL18NOV26FUT", "CRUDEOIL18DEC26FUT", "CRUDEOIL19JAN27FUT"]);
    expect(out.contracts.find((k) => k.tradingsymbol === "CRUDEOIL18DEC26FUT")).toMatchObject({ symboltoken: "576264", lotSize: 100, tickSize: 1, synthetic: false });
    expect(CRUDE_NOV).toMatchObject({ symboltoken: "synthetic:CRUDEOIL18NOV26FUT", lotSize: 100, tickSize: 1, synthetic: true });
  });

  it("asks Angel once, for exchange MCX, the live contract and the full sessions of both its dates", () => {
    expect(calls).toEqual([
      { exchange: "MCX", symboltoken: "576264", interval: "ONE_MINUTE", fromdate: "2026-12-01 09:00", todate: "2026-12-02 23:55" },
    ]);
    expect(out.requests).toBe(1);
  });

  it("never asks Angel for the expired contract: it says so and uses the recorded candles", () => {
    expect(logs.join("\n")).toContain(MCX_EXPIRED_HISTORY);
    expect(out.result.days.find((x) => x.date === "2026-11-16")!.sources).toEqual([{ contract: "CRUDEOIL18NOV26FUT", source: "recorded" }]);
  });

  it("replays all three trades at ₹100 per point, on M2's day times (1–2 Dec and 16 Nov: devolvement assumed → square-off 22:30)", () => {
    expect(out.result.trades.map((t) => [t.contract, t.side, t.exitReason, t.pnl, t.source])).toEqual([
      ["CRUDEOIL18NOV26FUT", "LONG", "eod", 0, "recorded"],
      ["CRUDEOIL18DEC26FUT", "LONG", "target", 16_000, "live_contract"],
      ["CRUDEOIL18DEC26FUT", "SHORT", "eod", 0, "live_contract"],
    ]);
    expect(out.result.trades[2]!.exitTime).toBe(at("2026-12-02", "22:30"));
    expect(out.result.trades.every((t) => t.fillFrom === "contract_candle")).toBe(true);
  });

  it("the report carries the TradingView baseline, the exact setup and every data source", () => {
    expect(out.report.strategy).toEqual([{ symbol: "CRUDEOIL1!", trades: 3, netPnl: 21_000 }]);
    const md = renderMcxReportMarkdown(out.report);
    expect(md).toContain("## Exact test setup");
    expect(md).toContain("Contracts considered");
    expect(md).toContain("CRUDEOIL18NOV26FUT: recorded");
    expect(md).toContain("CRUDEOIL18DEC26FUT: live contract");
    expect(md).toContain("1 getCandleData request");
  });
});

describe("runMcxBacktest — configuration errors fail before any request", () => {
  it("no contract for the underlying", async () => {
    const c = parseMcxArgs(argMap(ARGS));
    const { d, calls } = deps({ masterRows: [], extraContracts: [] });
    await expect(runMcxBacktest(c, d)).rejects.toThrow(/no MCX FUTCOM contracts for CRUDEOIL/);
    expect(calls).toHaveLength(0);
  });

  it("a master row that fails M3a's validation poisons the commodity: the run stops (master_invalid)", async () => {
    const c = parseMcxArgs(argMap(ARGS));
    const bad = { ...MASTER[0]!, lotsize: "10" }; // CRUDEOIL lotsize is 100: semantics changed → never traded
    const { d, calls } = deps({ masterRows: [bad, ...MASTER.slice(1)] });
    await expect(runMcxBacktest(c, d)).rejects.toThrow(/lotsize/);
    expect(calls).toHaveLength(0);
  });
});

describe("runMcxBacktest — the window", () => {
  it("signals outside [from, to] are dropped; the evening ones inside it trade (CSV times are IST)", async () => {
    const { d } = deps();
    const out = await runMcxBacktest(parseMcxArgs(argMap([...ARGS, "--from", "2026-12-01"])), d);
    expect(out.result.trades.map((t) => t.entryTime)).toEqual([at("2026-12-01", "19:30"), at("2026-12-02", "22:00")]);
    expect(out.report.strategy[0]!.trades).toBe(2);
  });
});
