// Batch B3.3 / B3.4 — One-off backtest runner CLI (NOT wired into the production server).
//
// Replays the KK-strategy confirmed-BUY (Condition 3) and — since Batch B — confirmed-SELL
// (Condition 4, opens a SHORT) signals through the SAME pure decide()
// engine the live system uses, simulates BasTrade's locked 1% SL / 2% target exits (+ EOD
// square-off) over the REAL 1-minute Angel candles, and prints a system-vs-strategy report to
// the console + a markdown/JSON artifact.
//
// B3.4 — DATE RANGE: pass --from / --to (or --date for a single day) and the runner replays each
// in-window trading day that has >= 1 entry signal with FRESH day-state (capital re-confirmed,
// daily-loss-halt off, lockout cleared, no overnight positions) — exactly like live MIS EOD
// square-off — then aggregates across days (cross-day equity-curve drawdown, per-day-tagged
// trade rows). Days with no signals fetch no candles; a day's candle-fetch failure is logged +
// counted, never aborting the whole run. See src/backtest/multiday.ts.
//
// ⚠️ READ-ONLY: this tool mints a session and fetches historical candles. It NEVER places an
// order, never touches the order manager, the webhook, or the DB. It is a validation harness.
//
// ── Pipeline ──────────────────────────────────────────────────────────────────────────────
//   1. Parse CLI args (symbol(s), date, timeframe, trade-list path, per-symbol qty/SL/TP/band).
//   2. Mint an Angel session: totp(secret) → generateSession(rest, clientCode, mpin, totp) →
//      hold the jwt in-memory and feed it to SmartApiRest.getJwt (same auth the server uses).
//   3. Load the InstrumentResolver from the cached/published scrip master (B1 dependency).
//   4. For each symbol, fetch the day's 1-minute candles via fetchDayCandles (B1). On failure,
//      print a clear, actionable error (the likely culprit is the unconfirmed CANDLE_DATA_PATH
//      / interval-token constant in src/broker/candles.ts).
//   5. Parse the trade-list export (B3.1) → BUY/SELL entry signals (per --sides) + the strategy baseline.
//   6. Run the replay (B2) with the trader-confirmed config (1% SL / 2% TP, the per-symbol qty).
//   7. Build + render the report (B3.2) to the console and write artifacts under ./data/backtest/.
//
// ── Usage ───────────────────────────────────────────────────────────────────────────────
//   bun run scripts/backtest-run.ts \
//     --symbols RELIANCE \
//     --from 2026-05-13 --to 2026-06-12 \      # or: --date 2026-06-12 (single day; from=to)
//     --trades ./data/backtest/reliance-trades.csv \
//     [--timeframe ONE_MINUTE] [--qty 1] [--sl 1] [--target 2] [--band 0.5] \
//     [--capital 1000000] [--max-open 5] [--max-daily-loss 10000] [--out ./data/backtest] \
//     [--square-off 15:00] [--last-entry 14:55] \  # R3b: the LIVE defaults (June 2026 runs used 15:15)
//     [--sides both|long|short] \ # which directions to replay (default both; each symbol gets
//                                  #   allowLong/allowShort to match, MIS)
//     [--order-policy limit_sll|market_slm] \  # equity order types modelled (default limit_sll, the live
//     [--eq-entry-buffer 0.2 --eq-exit-buffer 0.2 --eq-stop-gap 0.5 --eq-entry-ttl 30] \  # default; the
//                                  #   report states them — the trader-results rule)
//     [--fetch-delay-ms 1500]   # pace per-day candle fetches under SmartAPI's rate limit
//
//   Multiple symbols: --symbols "RELIANCE,INFY" with --trades "reliance.csv,infy.csv" (one
//   trade-list per symbol, same order). One --trades file with one --symbols entry is the
//   common case.
//
// ── Futures (Wave 2 F5): --kind fut ─────────────────────────────────────────────────────
//   bun run scripts/backtest-run.ts --kind fut \
//     --symbols NIFTY1! --trades ./nifty1-trades.csv --qty-unit lots|units \   # qty unit REQUIRED
//     --from 2026-11-02 --to 2026-11-27 \
//     [--underlying NIFTY] [--lots 1] [--holding mis|nrml] \
//     [--exit pct --sl 1 --target 2 | --exit points --sl-points 60 --target-points 120] \
//     [--signal-chart contract|spot] [--band-ref traded|chart_contract|spot] [--band 0.5] \
//     [--roll-days 3] [--rollover close-at-cutoff] [--roll-cutoff 14:30] [--square-off 15:10] \
//     [--margin-pct 11.3] [--margin-as-of "<label>"] [--basis linear:4.1 | constant:90] \
//     [--recorded-dir ./data/recorded-candles] [--holidays 2026-12-25,...] [--lot-size 65 --tick 0.1] \
//     --fut-config ./fut-risk.json   # FuturesRiskSettings JSON (or the flags below); NO defaults:
//     [--leverage-cap 2 --max-risk-per-trade 20000 --margin-budget 500000 --last-entry 15:00 \
//      --expiry-cutoff 14:30 --carry-buffer-pct 10 --gap-pct 1 --risk-budget daily|off \
//      --max-basis-pct 2 --margin-max-age-s 600]
//   Without the futures risk settings every signal SKIPs futures_not_configured (said in the report).
//   Holidays: the built-in NSE calendar (src/backtest/futuresCalendar.ts) unless --holidays replaces it.
//   Candles: Angel getCandleData on NFO per (contract, day) → <recorded-dir>/<TRADINGSYMBOL>/<date>.json
//   (a Candle[] array) → spot index (NSE) + the basis model, labelled APPROXIMATE (spot + basis).
//   See src/backtest/futuresRun.ts and futuresReplay.ts.
//
// ── MCX commodity futures (MCX M9a): --exchange MCX ─────────────────────────────────────
//   bun run scripts/backtest-run.ts --exchange MCX \
//     --symbols CRUDEOIL1! --trades ./crude-trades.csv --qty-unit lots|units \   # one CSV per symbol
//     --from 2026-12-01 --to 2026-12-31 \
//     --fut-config ./fut-risk.json | [--leverage-cap 2 --max-risk-per-trade 20000 --margin-budget 500000 \
//                                      --risk-budget daily|off --max-basis-pct 2 --margin-max-age-s 600] \
//     [--lots 1 | --lots 1,2] [--sides both|long|short] [--band 0.5] \   # the band compares with the traded contract
//     [--exit pct --sl 1 --target 2 | --exit points --sl-points 40 --target-points 80] \
//     [--entry-start-after-open 15] [--last-entry-before-cutoff 70] [--square-off-before-cutoff 40] \
//     [--mcx-holidays 2027-01-26,2027-03-22:E] [--mcx-close-switches 2027-03-15=23:30] [--devolvement-days 2026-12-16] \   # override M2's calendar
//     [--roll-days 1] [--block-days-before-tender 5] [--margin-pct 11] \
//     [--recorded-dir ./data/recorded-candles] [--contracts ./mcx-contracts.json] \   # [{underlying,tradingsymbol,expiry}]
//     [--max-rows-per-request 8000] [--fetch-delay-ms 1500] [--capital ...] [--max-open 5] [--max-daily-loss 10000]
//   Intraday (MIS) only. Times: M2's MCX calendar + mcxDayTimes (flags above override its data).
//   Fills: the traded contract's candle open, never the alert price (TradingView's 1! rolls early).
//   Contracts, ₹ per point and the roll/tender rule come from M3a (src/market/mcx):
//   a commodity outside its spec table is refused. Candles: Angel getCandleData on MCX, the full session per date, chunked under
//   the 8,000-row ONE_MINUTE cap, paced; expired contracts (no Angel history) → <recorded-dir>/<SYMBOL>/<date>.json.
//   See src/backtest/mcxRun.ts, mcxReplay.ts, mcxCandles.ts.
//
// Required env (same .env the server reads, via src/config.ts): ANGEL_API_KEY,
// ANGEL_CLIENT_CODE, ANGEL_MPIN, ANGEL_TOTP_SECRET. WEBHOOK_SECRET stamps the signals so the
// engine's secret gate passes (a backtest is single-tenant; we use the configured secret).

import { mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { config } from "../src/config.ts";
import { SmartApiRest } from "../src/broker/smartApiRest.ts";
import { generateSession } from "../src/broker/session.ts";
import { totp } from "../src/broker/totp.ts";
import { loadInstrumentResolver } from "../src/broker/instrumentMaster.ts";
import { fetchDayCandles, CANDLE_DATA_PATH, type Candle, type CandleInterval } from "../src/broker/candles.ts";
import { parseTradeList, type DroppedShort, type SideFilter, type StrategyTrade } from "../src/backtest/ingest.ts";
import { type BacktestSignal } from "../src/backtest/replay.ts";
import { istDateOf, replayMultiDay, type DayCandleFetch } from "../src/backtest/multiday.ts";
import {
  buildReport,
  renderReportConsole,
  renderReportMarkdown,
  type BacktestReport,
  type OrderModel,
} from "../src/backtest/report.ts";
import { DEFAULT_EQUITY_ORDER_POLICY, DEFAULT_EQUITY_ORDER_SETTINGS, isEquityOrderPolicyName, validateEquityOrderSettings } from "../src/execution/orderPolicy.ts";
import { DEFAULT_EQ_ENTRY_TTL_S } from "../src/execution/exitWatchdog.ts";
import { tradeCost } from "../src/backtest/costs.ts";
import type { ReplayResult } from "../src/backtest/replay.ts";
import type { Settings, SymbolConfig } from "../src/engine/types.ts";
import { existsSync } from "node:fs";
import { getCandleData } from "../src/broker/candles.ts";
import { extractFuturesRows } from "../src/broker/futuresContracts.ts";
import type { ScripMasterRow } from "../src/broker/instruments.ts";
import { argMap, futuresRunWarnings, futuresSetupLines, parseFuturesArgs } from "../src/backtest/futuresRun.ts";
import { parseFuturesTradeList } from "../src/backtest/futuresIngest.ts";
import { eqEodFlags, type EqEodFlags } from "../src/backtest/eodFlags.ts";
import { contractsFromMaster, resolveContract, syntheticContracts, type BacktestContract } from "../src/backtest/contractResolver.ts";
import { makeContractCandleSource, replayFutures } from "../src/backtest/futuresReplay.ts";
import { buildFuturesReport, renderFuturesReportConsole, renderFuturesReportMarkdown } from "../src/backtest/futuresReport.ts";
import type { FuturesRiskSettings } from "../src/engine/types.ts";
import { parseMcxArgs } from "../src/backtest/mcxRun.ts";
import { parseMcxContractsJson, type McxBacktestContract } from "../src/backtest/mcxContracts.ts";
import { runMcxBacktest } from "../src/backtest/mcxPipeline.ts";
import { renderMcxReportConsole, renderMcxReportMarkdown } from "../src/backtest/mcxReport.ts";

/**
 * One day's gross AND net realized P&L from its replay outcomes. Net applies the SAME realistic
 * Angel One intraday cost overlay the report uses (reporting-only — never fed back into decide()).
 * A null day result (every symbol's candle fetch failed) contributes 0/0.
 */
function dayPnls(result: ReplayResult | null): { trades: number; gross: number; net: number } {
  if (!result) return { trades: 0, gross: 0, net: 0 };
  let trades = 0;
  let gross = 0;
  let net = 0;
  for (const o of result.outcomes) {
    if (o.kind !== "trade") continue;
    trades += 1;
    gross += o.pnl;
    // Side-aware legs: a short's STT is on its entry sell, its stamp duty on the buy-back.
    const cost = tradeCost(o.side ?? "LONG", o.entryPrice, o.exitPrice, o.qty).total;
    net += o.pnl - cost;
  }
  return { trades, gross, net };
}

// ── Arg parsing ─────────────────────────────────────────────────────────────────────────
interface Args {
  symbols: string[];
  /** Inclusive date window (IST), "YYYY-MM-DD". `from === to` for a single day. */
  from: string;
  to: string;
  trades: string[];
  timeframe: CandleInterval;
  qty: number;
  sl: number;
  target: number;
  band: number;
  capital: number;
  maxOpen: number;
  maxDailyLoss: number;
  out: string;
  /** Pause (ms) before each candle fetch to stay under SmartAPI's historical rate limit. */
  fetchDelayMs: number;
  /** Batch B — which directions to replay. */
  sides: SideFilter;
  /** R3b — the live square-off / last-entry times (--square-off / --last-entry). */
  eod: EqEodFlags;
  /** Equity order-type swap — the order types modelled, with their settings (stated in the report). */
  orderModel: OrderModel;
}

function parseArgs(argv: readonly string[]): Args {
  const m = new Map<string, string>();
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i]!;
    if (a.startsWith("--")) {
      const key = a.slice(2);
      const val = argv[i + 1] && !argv[i + 1]!.startsWith("--") ? argv[++i]! : "true";
      m.set(key, val);
    }
  }
  const symbols = splitList(m.get("symbols") ?? "");
  const trades = splitList(m.get("trades") ?? "");
  // --date is back-compat for a single day (from === to); --from/--to define a range.
  const date = m.get("date") ?? "";
  const from = m.get("from") ?? date;
  const to = m.get("to") ?? date;

  if (symbols.length === 0 || from === "" || to === "" || trades.length === 0) {
    fail(
      "Missing required args. Need --symbols, a date (--date OR --from/--to, YYYY-MM-DD), and --trades (path).\n" +
        "  single day:  bun run scripts/backtest-run.ts --symbols RELIANCE --date 2026-06-12 --trades ./reliance.csv\n" +
        "  date range:  bun run scripts/backtest-run.ts --symbols RELIANCE --from 2026-05-13 --to 2026-06-12 --trades ./reliance.csv",
    );
  }
  if (from > to) {
    fail(`--from (${from}) must be on or before --to (${to}).`);
  }
  const sidesRaw = (m.get("sides") ?? "both").toLowerCase();
  if (sidesRaw !== "both" && sidesRaw !== "long" && sidesRaw !== "short") {
    fail(`--sides must be one of both | long | short (got "${sidesRaw}").`);
  }
  if (trades.length !== symbols.length) {
    fail(
      `--trades count (${trades.length}) must match --symbols count (${symbols.length}); ` +
        `provide one trade-list file per symbol in the same order.`,
    );
  }
  return {
    symbols,
    from,
    to,
    trades,
    timeframe: (m.get("timeframe") ?? "ONE_MINUTE") as CandleInterval,
    qty: num(m.get("qty"), 1),
    sl: num(m.get("sl"), 1),
    target: num(m.get("target"), 2),
    band: num(m.get("band"), 0.5),
    capital: num(m.get("capital"), 1_000_000),
    maxOpen: num(m.get("max-open"), 5),
    // Daily max-loss halt is a LOCKED v1 rule; default ₹10,000 so the backtest exercises it
    // honestly (pass --max-daily-loss 0 to disable). Fix #4.
    maxDailyLoss: num(m.get("max-daily-loss"), 10_000),
    out: m.get("out") ?? "./data/backtest",
    // SmartAPI's historical-candle API rate-limits rapid sequential calls (observed: a burst of
    // ~3 fast requests then HTTP 403). Pace the per-day fetches; default 1500ms keeps a multi-day
    // run under the limit. Set 0 to disable (e.g. a single-day run).
    fetchDelayMs: num(m.get("fetch-delay-ms"), 1500),
    sides: sidesRaw as SideFilter,
    eod: (() => {
      try {
        return eqEodFlags(m);
      } catch (e) {
        return fail(msgOf(e));
      }
    })(),
    orderModel: (() => {
      const name = (m.get("order-policy") ?? DEFAULT_EQUITY_ORDER_POLICY).toLowerCase();
      if (!isEquityOrderPolicyName(name)) return fail(`--order-policy must be limit_sll or market_slm (got "${name}").`);
      if (name === "market_slm") return { name } as OrderModel;
      const d = DEFAULT_EQUITY_ORDER_SETTINGS;
      const eq = { entryBufferPct: num(m.get("eq-entry-buffer"), d.entryBufferPct), exitBufferPct: num(m.get("eq-exit-buffer"), d.exitBufferPct), stopLimitGapPct: num(m.get("eq-stop-gap"), d.stopLimitGapPct) };
      const bad = validateEquityOrderSettings(eq);
      if (bad) return fail(`equity order settings: ${bad}`);
      return { name, ...eq, entryTtlS: num(m.get("eq-entry-ttl"), DEFAULT_EQ_ENTRY_TTL_S) } as OrderModel;
    })(),
  };
}

/** True if `date` ("YYYY-MM-DD") is inside the inclusive window [from, to]. */
function inWindow(date: string, from: string, to: string): boolean {
  return date >= from && date <= to;
}

const sleep = (ms: number): Promise<void> => new Promise((r) => setTimeout(r, ms));

function splitList(s: string): string[] {
  return s.split(",").map((x) => x.trim()).filter((x) => x.length > 0);
}
function num(s: string | undefined, dflt: number): number {
  const n = s === undefined ? NaN : Number(s);
  return Number.isFinite(n) ? n : dflt;
}
function fail(msg: string): never {
  console.error(`\n[backtest] ERROR: ${msg}\n`);
  process.exit(1);
}

// ── Main ────────────────────────────────────────────────────────────────────────────────
async function main(): Promise<void> {
  if ((argMap(Bun.argv.slice(2)).get("exchange") ?? "").toUpperCase() === "MCX") return mainMcx();
  if ((argMap(Bun.argv.slice(2)).get("kind") ?? "eq").toLowerCase() === "fut") return mainFutures();
  const args = parseArgs(Bun.argv.slice(2));

  // Validate creds up-front so we fail loud before any network work.
  const { apiKey, clientCode, mpin, totpSecret } = config.angel;
  if (!apiKey || !clientCode || !mpin || !totpSecret) {
    fail(
      "Angel credentials not configured. Set ANGEL_API_KEY, ANGEL_CLIENT_CODE, ANGEL_MPIN, " +
        "ANGEL_TOTP_SECRET in .env (the same vars the server uses).",
    );
  }

  const rangeLabel = args.from === args.to ? args.from : `${args.from}..${args.to}`;
  console.log(`[backtest] symbols=${args.symbols.join(",")} range=${rangeLabel} timeframe=${args.timeframe}`);

  // 1. Mint a session and hold the JWT in-memory (same auth path as src/bootstrap.ts, minus the DB).
  let jwt = "";
  const rest = new SmartApiRest({
    baseUrl: config.angel.restBaseUrl,
    apiKey,
    getJwt: () => jwt,
  });
  console.log("[backtest] minting Angel session (TOTP login)…");
  try {
    const session = await generateSession(rest, clientCode, mpin, totp(totpSecret));
    jwt = session.jwtToken;
    console.log(`[backtest] session minted at ${session.generatedAt}`);
  } catch (e) {
    fail(`session login failed: ${msgOf(e)}. Check ANGEL_* creds and that this host's IP is registered in the SmartAPI portal.`);
  }

  // 2. Load the instrument resolver (cached daily on disk; falls back to the published scrip master).
  console.log("[backtest] loading instrument master (scrip master)…");
  const resolver = await loadInstrumentResolver({
    url: config.angel.instrumentMasterUrl,
    cachePath: config.angel.instrumentMasterCachePath,
  }).catch((e) => fail(`could not load instrument master: ${msgOf(e)}`));

  // 3. Per symbol: parse its trade list (candles are fetched per-day inside the day loop). We
  //    window the strategy baseline + dropped-shorts to [from, to] so they line up with the
  //    BasTrade replay (which only replays in-window days).
  const configsBySymbol: Record<string, SymbolConfig> = {};
  let allSignals: BacktestSignal[] = [];
  const strategyTrades: StrategyTrade[] = [];
  const droppedShorts: DroppedShort[] = [];

  for (let i = 0; i < args.symbols.length; i++) {
    const symbol = args.symbols[i]!;
    const tradesPath = args.trades[i]!;

    // Per-symbol config: trader-confirmed 1% SL / 2% target, MIS, with the supplied qty + band.
    // Batch B — the side switches follow --sides (shorts require MIS, which this config is).
    configsBySymbol[symbol] = {
      symbol,
      enabled: true,
      product: "MIS",
      qty: args.qty,
      slPct: args.sl,
      targetPct: args.target,
      bandLowerPct: args.band,
      bandUpperPct: args.band,
      paperMode: false,
      allowLong: args.sides !== "short",
      allowShort: args.sides !== "long",
    };

    // Parse this symbol's trade list (B3.1).
    let csv: string;
    try {
      csv = readFileSync(tradesPath, "utf-8");
    } catch (e) {
      fail(`could not read trade-list file "${tradesPath}": ${msgOf(e)}`);
    }
    let parsed;
    try {
      parsed = parseTradeList(csv, { secret: config.webhookSecret, symbol, sides: args.sides });
    } catch (e) {
      fail(`trade-list parse failed for ${symbol} ("${tradesPath}"): ${msgOf(e)}`);
    }

    // Window everything to [from, to]: entry signals by their entry day, strategy baseline by its
    // entry day, dropped shorts by their entry day.
    const winSignals = parsed.signals.filter((s) => inWindow(istDateOf(s.barTime), args.from, args.to));
    const winStrat = parsed.strategyTrades.filter((t) => inWindow(istDateOf(t.entryTime), args.from, args.to));
    const winShorts = parsed.droppedShorts.filter((d) => d.entryTime !== "" && inWindow(istDateOf(d.entryTime), args.from, args.to));
    const winBuys = winSignals.filter((s) => s.action === "BUY").length;
    const winSells = winSignals.length - winBuys;
    console.log(
      `[backtest] ${symbol}: ${parsed.longCount} long + ${parsed.shortCount} short entries kept ` +
        `(sides=${args.sides}; dropped: ${parsed.longsDropped} long, ${parsed.shortsDropped} short); ` +
        `in window [${rangeLabel}]: ${winBuys} BUY, ${winSells} SELL signal(s)` +
        (winShorts.length > 0 ? `, ${winShorts.length} short(s) excluded.` : "."),
    );
    allSignals = allSignals.concat(winSignals);
    strategyTrades.push(...winStrat);
    droppedShorts.push(...winShorts);
  }

  // 4. Trader-confirmed settings (single-lane LIVE replay; globalPaperMode MUST be false — see replay.ts).
  const settings: Settings = {
    killSwitch: true,
    maxOpenPositions: args.maxOpen,
    maxDailyLoss: args.maxDailyLoss, // locked v1 daily max-loss halt (fix #4); default ₹10,000
    totalCapital: args.capital,
    tradingStart: "09:15",
    tradingEnd: "15:15",
    // R3b — square off / stop entries when LIVE would (defaults 15:00 / 14:55; the June 2026 runs
    // used 15:15 — pass --square-off 15:15 to reproduce them).
    squareOffTime: args.eod.squareOffTime,
    lastEntryTime: args.eod.lastEntryTime,
    webhookSecret: config.webhookSecret,
    globalPaperMode: false,
    paperTotalCapital: 0,
  };
  console.log(
    `[backtest] settings: capital=${args.capital} max-open=${args.maxOpen} ` +
      `max-daily-loss=${args.maxDailyLoss} (${args.maxDailyLoss > 0 ? "halt armed" : "disabled"}) ` +
      `sides=${args.sides} square-off=${args.eod.squareOffTime} last-entry=${args.eod.lastEntryTime} ` +
      `order-policy=${args.orderModel.name}` +
      (args.orderModel.name === "limit_sll" ? ` (entry buffer ${args.orderModel.entryBufferPct}%, SL-L gap ${args.orderModel.stopLimitGapPct}%, entry TTL ${args.orderModel.entryTtlS}s)` : ""),
  );
  for (const w of args.eod.warnings) console.warn(`[backtest] WARNING: ${w}`);

  // 5. Run the date-range replay (B3.4): one fresh-state single-day replay() per in-window day
  //    with >= 1 entry signal. Candles are fetched per (symbol, day) on demand and cached; a fetch
  //    failure is logged + counted and that day's symbol is skipped (the run never aborts).
  console.log(
    `[backtest] replaying through decide() across in-window trading days (fetch pacing ${args.fetchDelayMs}ms)`,
  );
  const candleCache = new Map<string, Candle[]>();
  // One in-process fetch on the broker, with the configured pacing delay applied beforehand.
  const fetchOnce = async (symbol: string, date: string): Promise<Candle[]> => {
    if (args.fetchDelayMs > 0) await sleep(args.fetchDelayMs);
    return fetchDayCandles({ rest, resolver, symbol, date, interval: args.timeframe });
  };
  const getDayCandles = async (symbol: string, date: string): Promise<DayCandleFetch> => {
    const key = `${symbol}_${date}`;
    const cached = candleCache.get(key);
    if (cached) return { ok: true, candles: cached };
    console.log(`[backtest] fetching ${args.timeframe} candles for ${symbol} on ${date}`);
    let candles: Candle[];
    try {
      candles = await fetchOnce(symbol, date);
    } catch (e) {
      // Transient rate-limit (observed as HTTP 403/429) -> one retry after a longer pause before
      // we count it as a failure. Still read-only; just paces the historical API.
      const first = msgOf(e);
      console.warn(`[backtest] candle fetch for ${symbol} on ${date} failed (${first}); retrying after a pause`);
      try {
        await sleep(Math.max(args.fetchDelayMs, 2000));
        candles = await fetchOnce(symbol, date);
      } catch (e2) {
        const error = msgOf(e2);
        console.warn(
          `[backtest] WARNING: candle fetch failed for ${symbol} on ${date}: ${error} - skipping that day's signals, continuing.\n` +
            `  (If EVERY day fails, verify CANDLE_DATA_PATH "${CANDLE_DATA_PATH}" + interval "${args.timeframe}" in src/broker/candles.ts.)`,
        );
        return { ok: false, error };
      }
    }
    candleCache.set(key, candles);
    if (candles.length === 0) {
      console.warn(`[backtest] WARNING: 0 candles for ${symbol} on ${date} - holiday/half-day? Treating as fetch failure for that day.`);
      return { ok: false, error: "0 candles returned (likely a non-trading day)" };
    }
    console.log(`[backtest] ${symbol} ${date}: ${candles.length} candles (${candles[0]!.timestamp} .. ${candles.at(-1)!.timestamp})`);
    return { ok: true, candles };
  };

  const multi = await replayMultiDay({
    from: args.from,
    to: args.to,
    signals: allSignals,
    configsBySymbol,
    settings,
    capitalConfirmed: true,
    getDayCandles,
    orderPolicy: args.orderModel.name,
    ...(args.orderModel.name === "limit_sll" ? { entryBufferPct: args.orderModel.entryBufferPct } : {}),
  });
  console.log(
    `[backtest] replayed ${multi.tradingDays} trading day(s); ` +
      `candle-fetch failures: ${multi.candleFetchFailures.length}` +
      (multi.candleFetchFailures.length > 0
        ? ` (${multi.candleFetchFailures.map((f) => `${f.symbol}@${f.date}`).join(", ")})`
        : ""),
  );

  const report: BacktestReport = buildReport({
    replay: multi.merged,
    strategyTrades,
    shortsDropped: droppedShorts.length,
    date: rangeLabel,
    symbols: args.symbols,
    maxDailyLoss: args.maxDailyLoss,
    sides: args.sides,
    squareOffTime: args.eod.squareOffTime,
    lastEntryTime: args.eod.lastEntryTime,
    orderModel: args.orderModel,
  });

  // 6. Console output + artifacts.
  const console_ = renderReportConsole(report);
  console.log("\n" + console_ + "\n");

  // Per-day breakdown line so a multi-day run is auditable at a glance.
  if (multi.days.length > 0) {
    console.log("[backtest] per-day breakdown (gross / net after costs):");
    for (const d of multi.days) {
      const { trades: taken, gross, net } = dayPnls(d.result);
      console.log(
        `  ${d.date}: signals=${d.signalCount} trades=${taken} ` +
          `dayPnl=₹${gross.toFixed(2)} (gross) / ₹${net.toFixed(2)} (net)` +
          (d.failedSymbols.length > 0 ? ` failed=[${d.failedSymbols.join(",")}]` : ""),
      );
    }
  }

  mkdirSync(args.out, { recursive: true });
  const stamp = `${args.from}_${args.to}_${args.symbols.join("-")}`;
  const mdPath = join(args.out, `report_${stamp}.md`);
  const jsonPath = join(args.out, `report_${stamp}.json`);
  // Persist the per-day breakdown + fetch failures alongside the aggregate report in JSON.
  const jsonArtifact = {
    ...report,
    range: { from: args.from, to: args.to },
    tradingDays: multi.tradingDays,
    candleFetchFailures: multi.candleFetchFailures,
    perDay: multi.days.map((d) => {
      const { trades, gross, net } = dayPnls(d.result);
      return {
        date: d.date,
        symbols: d.symbols,
        signalCount: d.signalCount,
        failedSymbols: d.failedSymbols,
        trades,
        // `grossPnl` is the idealised pre-cost day P&L (was `netPnl` before the cost overlay);
        // `netPnl` is now after the realistic Angel One intraday cost overlay.
        grossPnl: gross,
        netPnl: net,
      };
    }),
  };
  writeFileSync(mdPath, renderReportMarkdown(report));
  writeFileSync(jsonPath, JSON.stringify(jsonArtifact, null, 2));
  console.log(`[backtest] wrote ${mdPath}`);
  console.log(`[backtest] wrote ${jsonPath}`);
}

// ── Futures runner (Wave 2 F5) ─────────────────────────────────────────────────────────────
// READ-ONLY like the equity path: mints a session, reads the scrip master, fetches candles.
async function mainFutures(): Promise<void> {
  const m = argMap(Bun.argv.slice(2));
  let futJson: Partial<FuturesRiskSettings> = {};
  const futPath = m.get("fut-config");
  if (futPath) {
    try {
      futJson = JSON.parse(readFileSync(futPath, "utf-8")) as Partial<FuturesRiskSettings>;
    } catch (e) {
      fail(`could not read --fut-config "${futPath}": ${msgOf(e)}`);
    }
  }
  let c: ReturnType<typeof parseFuturesArgs>;
  try {
    c = parseFuturesArgs(m, futJson);
  } catch (e) {
    fail(msgOf(e));
  }
  c.settings.webhookSecret = config.webhookSecret;
  const { apiKey, clientCode, mpin, totpSecret } = config.angel;
  if (!apiKey || !clientCode || !mpin || !totpSecret) {
    fail("Angel credentials not configured. Set ANGEL_API_KEY, ANGEL_CLIENT_CODE, ANGEL_MPIN, ANGEL_TOTP_SECRET in .env.");
  }
  console.log(`[backtest:fut] ${c.symbol} (${c.underlying}) ${c.from}..${c.to} holding=${c.config.product} lots=${c.config.lots}`);

  let jwt = "";
  const rest = new SmartApiRest({ baseUrl: config.angel.restBaseUrl, apiKey, getJwt: () => jwt });
  try {
    jwt = (await generateSession(rest, clientCode, mpin, totp(totpSecret))).jwtToken;
  } catch (e) {
    fail(`session login failed: ${msgOf(e)}. Check ANGEL_* creds and that this host's IP is registered in the SmartAPI portal.`);
  }

  // Contracts: the live master's FUTIDX rows, plus rule-derived months it no longer lists.
  let futRows: ScripMasterRow[] = [];
  await loadInstrumentResolver({
    url: config.angel.instrumentMasterUrl,
    cachePath: config.angel.instrumentMasterCachePath,
    onRows: (rows) => {
      futRows = extractFuturesRows(rows, [c.underlying]);
    },
  }).catch((e) => fail(`could not load instrument master: ${msgOf(e)}`));
  const live = contractsFromMaster(futRows, c.underlying);
  if (live.length === 0) fail(`no ${c.underlying} FUTIDX contracts in the scrip master`);
  const synth = syntheticContracts({
    underlying: c.underlying,
    from: c.from,
    to: c.to,
    lotSize: c.syntheticLotSize ?? live[0]!.lotSize,
    tickSize: c.syntheticTick ?? live[0]!.tickSize,
    holidays: c.holidays,
    existing: live,
  });
  const contracts: BacktestContract[] = [...synth, ...live];
  console.log(`[backtest:fut] contracts: ${contracts.map((k) => `${k.tradingsymbol}${k.synthetic ? "(synthetic)" : ""}`).join(", ")}`);

  // Trade list → signals + baseline; the lot size of each trade is its date's traded contract's.
  let ingest: ReturnType<typeof parseFuturesTradeList>;
  try {
    ingest = parseFuturesTradeList(readFileSync(c.tradesPath, "utf-8"), {
      secret: config.webhookSecret,
      symbol: c.symbol,
      sides: c.sides,
      qtyUnit: c.qtyUnit,
      lotSizeFor: (entryTime) =>
        resolveContract(contracts, { date: istDateOf(entryTime), rollDays: c.rollDays, holidays: c.holidays })?.traded.lotSize ??
        live[0]!.lotSize, // out-of-window rows only (they are dropped below)
    });
  } catch (e) {
    fail(`trade-list parse failed ("${c.tradesPath}"): ${msgOf(e)}`);
  }
  const inWin = (ts: string) => inWindow(istDateOf(ts), c.from, c.to);
  const signals = ingest.signals.filter((sg) => inWin(sg.barTime));
  const windowed = { ...ingest, futuresTrades: ingest.futuresTrades.filter((t) => inWin(t.entryTime)) };
  console.log(`[backtest:fut] ${signals.length} signal(s) in window; qty unit ${c.qtyUnit} (the column reads like: ${ingest.unitHint})`);

  // Candle sources: Angel NFO (live contract) → recorded file → spot + basis.
  const fetchWindow = (exchange: string, token: string, date: string) =>
    getCandleData(rest, { exchange, symboltoken: token, interval: c.timeframe as CandleInterval, fromdate: `${date} 09:15`, todate: `${date} 15:30` });
  const paced = async (label: string, f: () => Promise<Candle[]>): Promise<DayCandleFetch> => {
    for (let attempt = 0; attempt < 2; attempt++) {
      if (c.fetchDelayMs > 0) await sleep(attempt === 0 ? c.fetchDelayMs : Math.max(c.fetchDelayMs, 2000));
      try {
        const candles = await f();
        console.log(`[backtest:fut] ${label}: ${candles.length} candles`);
        return { ok: true, candles };
      } catch (e) {
        if (attempt === 1) return { ok: false, error: msgOf(e) };
        console.warn(`[backtest:fut] ${label} failed (${msgOf(e)}); retrying after a pause`);
      }
    }
    return { ok: false, error: "unreachable" };
  };
  const spotCache = new Map<string, DayCandleFetch>();
  const fetchSpot = async (_u: string, date: string): Promise<DayCandleFetch> => {
    if (!c.spotToken) return { ok: false, error: "no spot token for this underlying (--spot-token)" };
    const hit = spotCache.get(date);
    if (hit) return hit;
    const f = await paced(`spot ${c.underlying} ${date}`, () => fetchWindow("NSE", c.spotToken!, date));
    spotCache.set(date, f);
    return f;
  };
  const source = makeContractCandleSource({
    fetchLive: (k, date) => paced(`${k.tradingsymbol} ${date}`, () => fetchWindow("NFO", k.token, date)),
    fetchRecorded: (k, date) => {
      if (!c.recordedDir) return { ok: false, error: "no --recorded-dir" };
      const path = join(c.recordedDir, k.tradingsymbol, `${date}.json`);
      if (!existsSync(path)) return { ok: false, error: `no ${path}` };
      try {
        return { ok: true, candles: JSON.parse(readFileSync(path, "utf-8")) as Candle[] };
      } catch (e) {
        return { ok: false, error: `${path}: ${msgOf(e)}` };
      }
    },
    fetchSpot,
    basis: c.basis,
  });

  const replayResult = await replayFutures({
    from: c.from,
    to: c.to,
    holidays: c.holidays,
    signals,
    symbols: { [c.symbol]: { config: c.config, signalChart: c.signalChart } },
    settings: c.settings,
    contracts,
    rollDays: c.rollDays,
    rollPolicy: c.rollPolicy,
    rollCutoff: c.rollCutoff,
    marginPct: c.marginPct,
    capitalConfirmed: true,
    getContractCandles: source,
    getSpotCandles: fetchSpot,
  });
  const setup = futuresSetupLines(c);
  setup.push(["Contracts considered", contracts.map((k) => `${k.tradingsymbol} (exp ${k.expiry}, lot ${k.lotSize}${k.synthetic ? ", synthetic" : ""})`).join("; ")]);
  const report = buildFuturesReport({
    replay: replayResult,
    ingest: windowed,
    setup,
    title: `${c.symbol} ${c.from}..${c.to} (${c.config.product})`,
    config: c.config,
    settings: c.settings,
    warnings: futuresRunWarnings(c, contracts),
  });
  console.log("\n" + renderFuturesReportConsole(report) + "\n");
  mkdirSync(c.out, { recursive: true });
  const stamp = `fut_${c.from}_${c.to}_${c.symbol.replace(/[^A-Za-z0-9]/g, "")}_${c.config.product}`;
  const mdPath = join(c.out, `report_${stamp}.md`);
  const jsonPath = join(c.out, `report_${stamp}.json`);
  writeFileSync(mdPath, renderFuturesReportMarkdown(report));
  writeFileSync(jsonPath, JSON.stringify({ ...report, trades: report.trades.map(({ decision: _d, ...t }) => t) }, null, 2));
  console.log(`[backtest:fut] wrote ${mdPath}`);
  console.log(`[backtest:fut] wrote ${jsonPath}`);
}

// ── MCX runner (MCX M9a) ────────────────────────────────────────────────────────────────────
// READ-ONLY like the other paths: mints a session, reads the scrip master, fetches candles.
async function mainMcx(): Promise<void> {
  const m = argMap(Bun.argv.slice(2));
  let futJson: Partial<FuturesRiskSettings> = {};
  const futPath = m.get("fut-config");
  if (futPath) {
    try {
      futJson = JSON.parse(readFileSync(futPath, "utf-8")) as Partial<FuturesRiskSettings>;
    } catch (e) {
      fail(`could not read --fut-config "${futPath}": ${msgOf(e)}`);
    }
  }
  let c: ReturnType<typeof parseMcxArgs>;
  try {
    c = parseMcxArgs(m, futJson);
  } catch (e) {
    fail(msgOf(e));
  }
  c.settings.webhookSecret = config.webhookSecret;
  const { apiKey, clientCode, mpin, totpSecret } = config.angel;
  if (!apiKey || !clientCode || !mpin || !totpSecret) {
    fail("Angel credentials not configured. Set ANGEL_API_KEY, ANGEL_CLIENT_CODE, ANGEL_MPIN, ANGEL_TOTP_SECRET in .env.");
  }
  const underlyings = [...new Set(c.symbols.map((s) => s.underlying))];
  console.log(`[backtest:mcx] ${c.symbols.map((s) => s.symbol).join(",")} (${underlyings.join(",")}) ${c.from}..${c.to} intraday`);

  let jwt = "";
  const rest = new SmartApiRest({ baseUrl: config.angel.restBaseUrl, apiKey, getJwt: () => jwt });
  try {
    jwt = (await generateSession(rest, clientCode, mpin, totp(totpSecret))).jwtToken;
  } catch (e) {
    fail(`session login failed: ${msgOf(e)}. Check ANGEL_* creds and that this host's IP is registered in the SmartAPI portal.`);
  }

  // Master rows: only the MCX ones are kept (the pipeline picks each underlying's FUTCOM rows).
  let mcxRows: ScripMasterRow[] = [];
  await loadInstrumentResolver({
    url: config.angel.instrumentMasterUrl,
    cachePath: config.angel.instrumentMasterCachePath,
    onRows: (rows) => {
      mcxRows = rows.filter((r) => r.exch_seg === "MCX");
    },
  }).catch((e) => fail(`could not load instrument master: ${msgOf(e)}`));
  let extraContracts: McxBacktestContract[] = [];
  if (c.contractsPath) {
    try {
      extraContracts = parseMcxContractsJson(JSON.parse(readFileSync(c.contractsPath, "utf-8")));
    } catch (e) {
      fail(`could not read --contracts "${c.contractsPath}": ${msgOf(e)}`);
    }
  }
  const recordedDir = c.recordedDir;
  let out: Awaited<ReturnType<typeof runMcxBacktest>>;
  try {
    out = await runMcxBacktest(c, {
      masterRows: mcxRows,
      extraContracts,
      readTrades: (path) => readFileSync(path, "utf-8"),
      secret: config.webhookSecret,
      fetchWindow: (req) => getCandleData(rest, req),
      ...(recordedDir
        ? {
            readRecorded: (k: McxBacktestContract, date: string): DayCandleFetch => {
              const path = join(recordedDir, k.tradingsymbol, `${date}.json`);
              if (!existsSync(path)) return { ok: false, error: `no ${path}` };
              try {
                return { ok: true, candles: JSON.parse(readFileSync(path, "utf-8")) as Candle[] };
              } catch (e) {
                return { ok: false, error: `${path}: ${msgOf(e)}` };
              }
            },
          }
        : {}),
      asOf: new Date(Date.now() + 330 * 60_000).toISOString().slice(0, 10), // today, IST
      log: (line) => console.log(line),
    });
  } catch (e) {
    fail(msgOf(e));
  }
  const report = out.report;
  console.log(`[backtest:mcx] contracts: ${out.contracts.map((k) => `${k.tradingsymbol}${k.synthetic ? "(no Angel history)" : ""}`).join(", ")}`);
  console.log("\n" + renderMcxReportConsole(report) + "\n");
  mkdirSync(c.out, { recursive: true });
  const stamp = `mcx_${c.from}_${c.to}_${c.symbols.map((s) => s.symbol.replace(/[^A-Za-z0-9]/g, "")).join("-")}`;
  const mdPath = join(c.out, `report_${stamp}.md`);
  const jsonPath = join(c.out, `report_${stamp}.json`);
  writeFileSync(mdPath, renderMcxReportMarkdown(report));
  writeFileSync(jsonPath, JSON.stringify({ ...report, trades: report.trades.map(({ decision: _d, ...t }) => t) }, null, 2));
  console.log(`[backtest:mcx] wrote ${mdPath}`);
  console.log(`[backtest:mcx] wrote ${jsonPath}`);
}

function msgOf(e: unknown): string {
  return e instanceof Error ? e.message : String(e);
}

main().catch((e) => fail(`unexpected failure: ${msgOf(e)}`));
