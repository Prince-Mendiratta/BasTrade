// MCX M9a — the --exchange MCX backtest pipeline with every I/O injected, so the whole flow is
// testable without Angel or files. scripts/backtest-run.ts (mainMcx) adds only the session login,
// the scrip-master download, file reads and the report writes around it.
//
//   parsed config (mcxRun.ts)
//   → contracts: M3a's parseMcxMaster over the scrip master (validated against the spec table; a bad
//     row poisons the commodity and stops the run), plus expired ones for recorded data (--contracts,
//     built from M3a's parser too). The multiplier is read from mcxSpec (pointValuePerQtyUnit).
//   → trade lists → signals + the TradingView baseline, windowed to [from, to]
//   → the (contract, date) candles needed: the traded contract (M3a's resolveMcxFuture) of each
//     signal date (the fill and the band both use it: review HIGH-1)
//   → Angel MCX candles per contract, chunked under the row cap and paced (mcxCandles.ts); expired
//     contracts are refused without a request and served from recorded candles
//   → replayMcx → buildMcxReport (exact setup + data sources).

import type { Candle, CandleDataRequest } from "../broker/candles.ts";
import { parseMcxMaster, type McxMasterRow } from "../market/mcx/index.ts";
import { parseFuturesTradeList } from "./futuresIngest.ts";
import type { BacktestSignal } from "./replay.ts";
import type { DayCandleFetch } from "./multiday.ts";
import { MCX_EXPIRED_HISTORY, fetchMcxCandles, makeMcxCandleSource, type McxSession } from "./mcxCandles.ts";
import { makeMcxPicker, mcxContractsFromMaster, rupeesPerPointPerLot, type McxBacktestContract } from "./mcxContracts.ts";
import { replayMcx, type McxReplayResult, type McxSymbolSetup } from "./mcxReplay.ts";
import { buildMcxReport, type McxReport, type McxStrategyBaseline } from "./mcxReport.ts";
import { mcxCalendarFor, mcxDayTimesFor, mcxRunWarnings, mcxSetupLines, type McxRunConfig } from "./mcxRun.ts";

export interface McxPipelineDeps {
  /** Scrip-master rows (any exchange; M3a's parseMcxMaster keeps the MCX FUTCOM rows). */
  masterRows: readonly McxMasterRow[];
  /** Contracts the live master no longer lists (expired), for recorded candles (--contracts). */
  extraContracts?: readonly McxBacktestContract[];
  /** The TradingView List of Trades CSV at a path. */
  readTrades: (path: string) => string;
  /** The webhook secret stamped on the signals (decide()'s secret gate). */
  secret: string;
  /** One Angel getCandleData call. */
  fetchWindow: (req: CandleDataRequest) => Promise<Candle[]>;
  /** Our recorded candles for a (contract, date), if any. */
  readRecorded?: (c: McxBacktestContract, date: string) => DayCandleFetch;
  /** Today's IST date: a contract that expired before it has no Angel history. */
  asOf: string;
  sleep?: (ms: number) => Promise<void>;
  log?: (line: string) => void;
}

export interface McxPipelineResult {
  report: McxReport;
  result: McxReplayResult;
  contracts: McxBacktestContract[];
  /** getCandleData requests made. */
  requests: number;
}

const istDateOf = (ts: string): string => {
  const IST_MS = 330 * 60_000;
  let ms: number;
  if (/^\d+$/.test(ts)) ms = Number(ts) * 1000;
  else if (/[zZ]$|[+-]\d{2}:?\d{2}$|[+-]\d{2}$/.test(ts.trim())) ms = Date.parse(ts);
  else {
    const m = ts.trim().match(/^(\d{4})-(\d{2})-(\d{2})[ T](\d{2}):(\d{2})(?::(\d{2}))?/);
    ms = m ? Date.UTC(Number(m[1]), Number(m[2]) - 1, Number(m[3]), Number(m[4]), Number(m[5]), m[6] ? Number(m[6]) : 0) - IST_MS : Date.parse(ts);
  }
  return new Date(ms + IST_MS).toISOString().slice(0, 10);
};

/** Run an MCX backtest. Configuration problems throw before any Angel request. */
export async function runMcxBacktest(c: McxRunConfig, deps: McxPipelineDeps): Promise<McxPipelineResult> {
  const log = deps.log ?? (() => {});
  const underlyings = [...new Set(c.symbols.map((s) => s.underlying))];

  // Contracts: M3a's validated master first (a poisoned commodity throws master_invalid: the run
  // stops); --contracts adds the months it no longer lists.
  const master = parseMcxMaster(deps.masterRows);
  for (const p of master.problems) log(`[backtest:mcx] master problem: ${p.symbol} (${p.token}): ${p.reason}`);
  const live = underlyings.flatMap((u) => mcxContractsFromMaster(master, u));
  const known = new Set(live.map((k) => k.tradingsymbol));
  const contracts = [...(deps.extraContracts ?? []).filter((k) => !known.has(k.tradingsymbol)), ...live].sort((a, b) =>
    a.expiry < b.expiry ? -1 : a.expiry > b.expiry ? 1 : 0,
  );
  for (const u of underlyings) {
    if (!contracts.some((k) => k.underlying === u)) throw new Error(`no MCX FUTCOM contracts for ${u} in the scrip master (or --contracts)`);
  }

  const calendar = mcxCalendarFor(c.times); // M2's McxCalendar + the run's overrides
  const dayTimes = mcxDayTimesFor(c, calendar);
  const sessionOf = (d: string): McxSession | null => {
    const t = dayTimes(d);
    return t ? { open: t.open, close: t.close } : null;
  };
  const pick = makeMcxPicker({ contracts, calendar, rollDays: c.rollDays, blockDaysBeforeTender: c.blockDaysBeforeTender });
  const inWin = (ts: string) => {
    const d = istDateOf(ts);
    return d >= c.from && d <= c.to;
  };

  // Trade lists → signals + the TradingView baseline, windowed.
  let signals: BacktestSignal[] = [];
  const strategy: McxStrategyBaseline[] = [];
  const symbols: Record<string, McxSymbolSetup> = {};
  for (const s of c.symbols) {
    const own = contracts.filter((k) => k.underlying === s.underlying);
    let ingest: ReturnType<typeof parseFuturesTradeList>;
    try {
      ingest = parseFuturesTradeList(deps.readTrades(s.tradesPath), {
        secret: deps.secret,
        symbol: s.symbol,
        sides: c.sides,
        qtyUnit: c.qtyUnit,
        lotSizeFor: () => own[0]!.lotSize, // M3a validates every contract of a commodity to one lotsize
      });
    } catch (e) {
      throw new Error(`trade-list parse failed for ${s.symbol} ("${s.tradesPath}"): ${e instanceof Error ? e.message : String(e)}`);
    }
    const win = ingest.signals.filter((sg) => inWin(sg.barTime));
    const winTrades = ingest.futuresTrades.filter((t) => inWin(t.entryTime));
    strategy.push({ symbol: s.symbol, trades: winTrades.length, netPnl: winTrades.reduce((a, t) => a + t.pnl, 0) });
    log(`[backtest:mcx] ${s.symbol}: ${win.length} signal(s) in window; qty unit ${c.qtyUnit} (the column reads like: ${ingest.unitHint})`);
    signals = signals.concat(win);
    symbols[s.symbol] = { config: c.configs[s.symbol]! };
  }

  // The (contract, date) candles needed: the traded and the front contract of every signal date.
  const need = new Map<string, { contract: McxBacktestContract; dates: Set<string> }>();
  for (const sg of signals) {
    const date = istDateOf(sg.barTime);
    if (!sessionOf(date)) continue;
    const u = symbols[sg.symbol]?.config.underlying;
    const r = u ? pick(u, date) : null;
    if (!r || "error" in r) continue;
    const k = r.traded;
    const row = need.get(k.tradingsymbol) ?? need.set(k.tradingsymbol, { contract: k, dates: new Set() }).get(k.tradingsymbol)!;
    row.dates.add(date);
  }

  // Angel MCX candles per contract: chunked under the row cap, paced; expired ones refused.
  const fetched = new Map<string, DayCandleFetch>();
  let requests = 0;
  for (const { contract, dates } of need.values()) {
    const got = await fetchMcxCandles({
      contract,
      dates: [...dates],
      sessionOf,
      asOf: deps.asOf,
      fetchWindow: deps.fetchWindow,
      interval: c.timeframe,
      maxRows: c.maxRowsPerRequest,
      delayMs: c.fetchDelayMs,
      ...(deps.sleep ? { sleep: deps.sleep } : {}),
      onWindow: (w, res) => {
        requests += 1;
        log(`[backtest:mcx] ${contract.tradingsymbol} ${w.fromdate} → ${w.todate}: ${"rows" in res ? `${res.rows} rows (planned ≤ ${w.plannedRows})` : res.error}`);
      },
    });
    for (const [d, f] of got) {
      fetched.set(`${contract.tradingsymbol}|${d}`, f);
      if (!f.ok && f.error.includes(MCX_EXPIRED_HISTORY)) log(`[backtest:mcx] ${d}: ${f.error}`);
    }
  }
  const source = makeMcxCandleSource({
    sessionOf,
    live: (k, date) => fetched.get(`${k.tradingsymbol}|${date}`),
    ...(deps.readRecorded ? { fetchRecorded: deps.readRecorded } : {}),
  });

  const result = await replayMcx({
    from: c.from,
    to: c.to,
    signals,
    symbols,
    settings: { ...c.settings, webhookSecret: deps.secret },
    dayTimes,
    calendar,
    contracts,
    rollDays: c.rollDays,
    blockDaysBeforeTender: c.blockDaysBeforeTender,
    pick,
    marginPct: c.marginPct,
    capitalConfirmed: true,
    getContractCandles: source,
  });
  const setup = mcxSetupLines(c);
  setup.push([
    "Contracts considered",
    contracts
      .map((k) => `${k.tradingsymbol} (exp ${k.expiry}, lotsize ${k.lotSize}, ₹${rupeesPerPointPerLot(k) ?? "?"}/pt/lot, tick ₹${k.tickSize}${k.synthetic ? ", no Angel history" : ""})`)
      .join("; "),
  ]);
  setup.push(["Angel requests", `${requests} getCandleData request(s) as of ${deps.asOf} (IST)`]);
  const report = buildMcxReport({
    replay: result,
    setup,
    title: `${c.symbols.map((s) => s.symbol).join(", ")} ${c.from}..${c.to} (MCX, intraday)`,
    warnings: mcxRunWarnings(c),
    strategy,
  });
  return { report, result, contracts, requests };
}
