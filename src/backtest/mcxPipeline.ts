// MCX M9a — the --exchange MCX backtest pipeline with every I/O injected, so the whole flow is
// testable without Angel or files. scripts/backtest-run.ts (mainMcx) adds only the session login,
// the scrip-master download, file reads and the report writes around it.
//
//   parsed config (mcxRun.ts)
//   → contracts: the master's MCX FUTCOM rows of each underlying, plus expired ones (--contracts)
//   → the ₹ multiplier per underlying: M3a's mcxSpec (lookupSpec) and/or --point-value-per-lot,
//     cross-checked; a disagreement or an unusable value stops the run (never guessed)
//   → trade lists → signals + the TradingView baseline, windowed to [from, to]
//   → the (contract, date) candles needed (the traded and the front contract of each signal date)
//   → Angel MCX candles per contract, chunked under the row cap and paced (mcxCandles.ts); expired
//     contracts are refused without a request and served from recorded candles
//   → replayMcx → buildMcxReport (exact setup + data sources).

import type { Candle, CandleDataRequest } from "../broker/candles.ts";
import type { ScripMasterRow } from "../broker/instruments.ts";
import { parseFuturesTradeList } from "./futuresIngest.ts";
import type { BacktestSignal } from "./replay.ts";
import type { DayCandleFetch } from "./multiday.ts";
import { MCX_EXPIRED_HISTORY, fetchMcxCandles, makeMcxCandleSource, type McxSession } from "./mcxCandles.ts";
import { mcxContractsFromRows, pickMcxContract, type McxBacktestContract } from "./mcxContracts.ts";
import { replayMcx, type McxReplayResult, type McxSymbolSetup } from "./mcxReplay.ts";
import { buildMcxReport, type McxReport, type McxStrategyBaseline } from "./mcxReport.ts";
import { mcxDayTimesFromFlags, mcxRunWarnings, mcxSetupLines, type McxRunConfig } from "./mcxRun.ts";
import { lookupMcxSpec, rupeesPerPointPerLot, specFromPointValuePerLot, type McxSpecLike } from "./mcxSpec.ts";

export interface McxPipelineDeps {
  /** Scrip-master rows (any exchange; the MCX FUTCOM rows of the run's underlyings are used). */
  masterRows: readonly ScripMasterRow[];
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
  /** Absent = lookupMcxSpec (M3a's mcxSpec once merged). */
  lookupSpec?: (underlying: string) => McxSpecLike | undefined;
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
  const lookupSpec = deps.lookupSpec ?? lookupMcxSpec;
  const underlyings = [...new Set(c.symbols.map((s) => s.underlying))];

  // Contracts: the live master first; --contracts adds the months it no longer lists.
  const live = underlyings.flatMap((u) => mcxContractsFromRows(deps.masterRows, u));
  const known = new Set(live.map((k) => k.tradingsymbol));
  const contracts = [...(deps.extraContracts ?? []).filter((k) => !known.has(k.tradingsymbol)), ...live].sort((a, b) =>
    a.expiry < b.expiry ? -1 : a.expiry > b.expiry ? 1 : 0,
  );
  for (const u of underlyings) {
    if (!contracts.some((k) => k.underlying === u)) throw new Error(`no MCX FUTCOM contracts for ${u} in the scrip master (or --contracts)`);
  }

  // The ₹ multiplier: the reviewed spec and/or the flag, cross-checked on every lotsize in play.
  const specs: Record<string, McxSpecLike> = {};
  for (const u of underlyings) {
    const lotSizes = [...new Set(contracts.filter((k) => k.underlying === u).map((k) => k.lotSize))];
    const flag = c.pointValuePerLot[u];
    const spec = lookupSpec(u);
    if (spec) {
      for (const ls of lotSizes) {
        const perLot = rupeesPerPointPerLot(spec, ls);
        if (perLot === null) throw new Error(`${u}: mcxSpec gives no usable ₹ per point for lotsize ${ls}`);
        if (flag !== undefined && flag !== perLot) throw new Error(`${u}: --point-value-per-lot ${flag} disagrees with mcxSpec (₹${perLot} per point per lot)`);
      }
      specs[u] = spec;
    } else {
      if (flag === undefined) throw new Error(`${u}: no mcxSpec and no --point-value-per-lot`);
      if (lotSizes.length !== 1) throw new Error(`${u}: contracts carry different lotsizes (${lotSizes.join(", ")}); --point-value-per-lot cannot cover them`);
      specs[u] = specFromPointValuePerLot(u, flag, lotSizes[0]!, "--point-value-per-lot");
    }
  }

  const dayTimes = (d: string) => mcxDayTimesFromFlags(d, c.times);
  const sessionOf = (d: string): McxSession | null => {
    const t = dayTimes(d);
    return t ? { open: t.open, close: t.close } : null;
  };
  const pick = (cs: readonly McxBacktestContract[], date: string) =>
    pickMcxContract(cs, { date, rollDays: c.rollDays, holidays: c.times.holidays });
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
        lotSizeFor: (entryTime) => pick(own, istDateOf(entryTime))?.traded.lotSize ?? own[0]!.lotSize,
      });
    } catch (e) {
      throw new Error(`trade-list parse failed for ${s.symbol} ("${s.tradesPath}"): ${e instanceof Error ? e.message : String(e)}`);
    }
    const win = ingest.signals.filter((sg) => inWin(sg.barTime));
    const winTrades = ingest.futuresTrades.filter((t) => inWin(t.entryTime));
    strategy.push({ symbol: s.symbol, trades: winTrades.length, netPnl: winTrades.reduce((a, t) => a + t.pnl, 0) });
    log(`[backtest:mcx] ${s.symbol}: ${win.length} signal(s) in window; qty unit ${c.qtyUnit} (the column reads like: ${ingest.unitHint})`);
    signals = signals.concat(win);
    symbols[s.symbol] = { config: c.configs[s.symbol]!, spec: specs[s.underlying]! };
  }

  // The (contract, date) candles needed: the traded and the front contract of every signal date.
  const need = new Map<string, { contract: McxBacktestContract; dates: Set<string> }>();
  for (const sg of signals) {
    const date = istDateOf(sg.barTime);
    if (!sessionOf(date)) continue;
    const u = symbols[sg.symbol]?.config.underlying;
    const r = u ? pick(contracts.filter((k) => k.underlying === u), date) : null;
    if (!r) continue;
    for (const k of [r.traded, r.front]) {
      const row = need.get(k.tradingsymbol) ?? need.set(k.tradingsymbol, { contract: k, dates: new Set() }).get(k.tradingsymbol)!;
      row.dates.add(date);
    }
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
    contracts,
    rollDays: c.rollDays,
    holidays: c.times.holidays,
    pick,
    marginPct: c.marginPct,
    capitalConfirmed: true,
    getContractCandles: source,
  });
  const setup = mcxSetupLines(c);
  setup.push([
    "Contracts considered",
    contracts.map((k) => `${k.tradingsymbol} (exp ${k.expiry}, lotsize ${k.lotSize}, tick ₹${k.tickSize}${k.synthetic ? ", no Angel history" : ""})`).join("; "),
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
