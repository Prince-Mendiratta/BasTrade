#!/usr/bin/env bun
// angel-sim — a standalone fake Angel One SmartAPI on loopback (Wave 2 T1). Point a dev/test core
// at it by hand, or let scripts/sim-run.ts drive the whole practice day. Runbook:
// docs/runbooks/practice-session.md.
//
//   bun scripts/angel-sim.ts --symbols RELIANCE:2885:1000,TCS:11536:2000 [--date 2026-11-30]
//        [--start 09:10] [--speed 10] [--seed 1] [--flat]
//        [--candles <dir> --path ohlc|adaptive|pessimistic]     <dir>/<SYMBOL>.json|.csv (1-minute)
//        [--ticks <RECORDER_DIR> --ticks-day 2026-11-27]        replay a recorded day onto --date
//        [--fill '{"marketSlippageTicks":2}'] [--port-rest N --port-ws N --port-ou N]
//
// It prints the env to give the core (ANGEL_* URLs + SIM_CLOCK). Faults at runtime:
//   curl -s -XPOST localhost:<rest>/sim/fault -d '{"kind":"session_expiry"}'
//   kinds: session_expiry, ag8001 {n}, rate_limit {n}, book_down {ms}, book_up, ltp_drop, ltp_refuse {ms},
//          ltp_half_open {ms}, ltp_heal, ou_drop, ou_refuse {ms}, ou_half_open {ms}, ou_heal, cancel_latency {symbol, ms},
//          cancel_latency_off        (every ms is SIM time)
//   curl -s localhost:<rest>/sim/clock · /sim/state
//
// It only ever binds 127.0.0.1, never a production port (8080 / 80 / 443 / 3000 / 8787).

import { readdirSync } from "node:fs";
import { join } from "node:path";
import { AngelSim } from "../src/sim/angelSim.ts";
import { SimClock } from "../src/sim/clock.ts";
import { CandlePaths, CompositeSource, ScriptedPaths, TickReplay, loadCandleFile, loadRecordedTicks, type IntrabarPath, type PriceSource } from "../src/sim/replay.ts";
import { PRODUCTION_PORTS, parseSafePort } from "../src/sim/guard.ts";
import type { ScripMasterRow } from "../src/broker/instruments.ts";
import type { Candle } from "../src/broker/candles.ts";

class UsageError extends Error {}

interface Args {
  symbols: { symbol: string; token: string; price: number }[];
  date: string;
  start: string;
  speed: number;
  seed: number;
  flat: boolean;
  candles?: string;
  path: IntrabarPath;
  ticks?: string;
  ticksDay?: string;
  fill?: Record<string, unknown>;
  ports: { rest?: number; ws?: number; orderUpdates?: number };
}

const nextWeekday = (): string => {
  const d = new Date(Date.now() + 5.5 * 3_600_000);
  do d.setUTCDate(d.getUTCDate() + 1);
  while (d.getUTCDay() === 0 || d.getUTCDay() === 6);
  return d.toISOString().slice(0, 10);
};

export function parseAngelSimArgs(argv: readonly string[]): Args {
  const a: Args = { symbols: [], date: nextWeekday(), start: "09:10", speed: 1, seed: 1, flat: false, path: "adaptive", ports: {} };
  const val = (i: number, f: string): string => {
    const v = argv[i + 1];
    if (v === undefined || v.startsWith("--")) throw new UsageError(`${f} needs a value`);
    return v;
  };
  const port = (s: string, f: string): number => {
    const n = parseSafePort(s);
    if (n === null) throw new UsageError(`${f} ${JSON.stringify(s)} must be a port 1024–65535 that is not a production port (${[...PRODUCTION_PORTS].join(" / ")}, in any spelling)`);
    return n;
  };
  for (let i = 0; i < argv.length; i++) {
    const f = argv[i]!;
    switch (f) {
      case "--symbols":
        a.symbols = val(i++, f).split(",").map((s) => {
          const [symbol, token, price] = s.split(":");
          if (!symbol || !token) throw new UsageError(`--symbols wants SYMBOL:TOKEN[:PRICE], got ${s}`);
          return { symbol: symbol.toUpperCase(), token, price: Number(price ?? 100) };
        });
        break;
      case "--date":
        a.date = val(i++, f);
        if (!/^\d{4}-\d{2}-\d{2}$/.test(a.date)) throw new UsageError("--date wants YYYY-MM-DD");
        break;
      case "--start":
        a.start = val(i++, f);
        break;
      case "--speed":
        a.speed = Number(val(i++, f));
        if (!(a.speed > 0)) throw new UsageError("--speed must be > 0");
        break;
      case "--seed":
        a.seed = Math.trunc(Number(val(i++, f)));
        break;
      case "--flat":
        a.flat = true;
        break;
      case "--candles":
        a.candles = val(i++, f);
        break;
      case "--path": {
        const p = val(i++, f);
        if (p !== "ohlc" && p !== "adaptive" && p !== "pessimistic") throw new UsageError("--path is ohlc | adaptive | pessimistic");
        a.path = p;
        break;
      }
      case "--ticks":
        a.ticks = val(i++, f);
        break;
      case "--ticks-day":
        a.ticksDay = val(i++, f);
        break;
      case "--fill":
        try {
          a.fill = JSON.parse(val(i++, f)) as Record<string, unknown>;
        } catch {
          throw new UsageError("--fill must be JSON");
        }
        break;
      case "--port-rest":
        a.ports.rest = port(val(i++, f), f);
        break;
      case "--port-ws":
        a.ports.ws = port(val(i++, f), f);
        break;
      case "--port-ou":
        a.ports.orderUpdates = port(val(i++, f), f);
        break;
      default:
        throw new UsageError(`unknown flag ${f}`);
    }
  }
  if (a.symbols.length === 0) throw new UsageError("--symbols is required (SYMBOL:TOKEN[:PRICE],…)");
  if (a.ticks && !a.ticksDay) throw new UsageError("--ticks needs --ticks-day");
  return a;
}

/** Build the price source: recorded ticks / candles first, the flat --symbols prices as the fallback. */
export function buildSource(a: Args, bias?: (symbol: string, t: number) => "long" | "short" | null): PriceSource {
  const sources: PriceSource[] = [];
  if (a.ticks) {
    const streams = Object.fromEntries(a.symbols.map((s) => [`1:${s.token}`, s.symbol]));
    sources.push(new TickReplay(loadRecordedTicks(a.ticks, a.ticksDay!), streams, { fromDay: a.ticksDay!, toDay: a.date }));
  }
  if (a.candles) {
    const files = readdirSync(a.candles);
    const candles: Record<string, Candle[]> = {};
    for (const s of a.symbols) {
      const f = files.find((x) => x.toUpperCase() === `${s.symbol}.JSON` || x.toUpperCase() === `${s.symbol}.CSV`);
      if (f) candles[s.symbol] = loadCandleFile(join(a.candles, f));
    }
    sources.push(new CandlePaths(candles, { path: a.path, seed: a.seed, tick: 0.05, ...(bias ? { bias } : {}) }));
  }
  sources.push(new ScriptedPaths(Object.fromEntries(a.symbols.map((s) => [s.symbol, { tick: 0.05, points: [["09:00:00", s.price] as const] }])), a.date));
  return sources.length === 1 ? sources[0]! : new CompositeSource(sources);
}

if (import.meta.main) {
  try {
    const a = parseAngelSimArgs(process.argv.slice(2));
    const clock = new SimClock({ wallEpochMs: Date.now(), segments: [{ at: Date.parse(`${a.date}T${a.start.length === 5 ? `${a.start}:00` : a.start}+05:30`), speed: a.speed }] });
    const rows: ScripMasterRow[] = a.symbols.map((s) => ({ token: s.token, symbol: `${s.symbol}-EQ`, name: s.symbol, exch_seg: "NSE", tick_size: "5.000000", lotsize: "1", instrumenttype: "", expiry: "", strike: "-1.000000" }));
    let sim: AngelSim | null = null;
    const bias = (symbol: string): "long" | "short" | null => {
      const n = sim ? [...sim.net().values()].find((x) => x.symbol === symbol)?.qty ?? 0 : 0;
      return n > 0 ? "long" : n < 0 ? "short" : null;
    };
    sim = new AngelSim({ clock, instruments: rows, source: buildSource(a, bias), date: a.date, fill: { seed: a.seed, ...(a.fill ?? {}) }, orderUpdateShape: a.flat ? "flat" : "nested" });
    const urls = await sim.serve(a.ports);
    console.log(`[angel-sim] ${a.date} from ${a.start} IST at ${a.speed}× · seed ${a.seed} · source ${sim.opts.source.label} · order updates ${a.flat ? "flat" : "nested"}`);
    console.log(`[angel-sim] fill model ${JSON.stringify(sim.engine.model)}`);
    console.log("[angel-sim] give the core (with BASTRADE_INSTANCE=test, its own DB_PATH / cache / PORT, and --preload src/sim/clockPreload.ts):");
    console.log(`  ANGEL_REST_BASE_URL=${urls.rest}`);
    console.log(`  ANGEL_WS_URL=${urls.ws}`);
    console.log(`  ANGEL_ORDER_UPDATE_URL=${urls.orderUpdates}`);
    console.log(`  ANGEL_INSTRUMENT_MASTER_URL=${urls.scripMaster}`);
    console.log(`  SIM_CLOCK='${clock.toEnv()}'`);
    console.log(`[angel-sim] faults: POST ${urls.rest}/sim/fault · state: GET ${urls.rest}/sim/state · Ctrl-C stops`);
    const stop = async () => {
      await sim?.stop();
      process.exit(0);
    };
    process.on("SIGINT", () => void stop());
    process.on("SIGTERM", () => void stop());
  } catch (e) {
    console.error(`angel-sim: ${e instanceof Error ? e.message : String(e)}`);
    process.exit(e instanceof UsageError ? 2 : 1);
  }
}
