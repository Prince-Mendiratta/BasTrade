// Wave 2 T1 — REPLAY SOURCES: the price paths angel-sim replays on the simulated clock.
//
//   ScriptedPaths  piecewise-linear waypoints per symbol (the golden scenarios' price scripts).
//   TickReplay     ticks recorded by the T0 TickRecorder (<RECORDER_DIR>/<IST day>/ticks.ndjson[.gz]),
//                  keyed exchangeType:token → symbol, optionally shifted from the recorded day onto the
//                  sim day. Prices step (the last tick holds).
//   CandlePaths    1-minute candles (the backtest's Candle[] JSON, Angel's raw tuples, or CSV) expanded
//                  into an intrabar path. Each bar is O → e1 → e2 → C with linear moves between:
//                    ohlc         e1 = high, e2 = low (Nautilus' default);
//                    adaptive     the extreme nearest the open first;
//                    pessimistic  the extreme ADVERSE to the open position first (low for a long, high
//                                 for a short; adaptive when flat) — the backtest's "stop-loss wins the
//                                 tie" rule. The bias is read when the bar is first reached.
//                  The extremes' timing inside the bar is SEEDED (deterministic per seed). This is a
//                  heuristic, not a reconstruction of the real intrabar tape.
//   CompositeSource the first source that knows a symbol answers for it.
//
// Every source is pure over (symbol, sim time): pointsBetween(symbol, from, to) returns every path
// vertex in (from, to] plus the price at `to`; angel-sim matches resting orders against each point
// in order, so a trigger crossed between two emissions is still seen at the right price.

import { readdirSync, readFileSync, existsSync } from "node:fs";
import { gunzipSync } from "node:zlib";
import { join } from "node:path";
import type { Candle } from "../broker/candles.ts";
import { roundToTick } from "./matching.ts";
import { mulberry32, subSeed } from "./rng.ts";

export interface PricePoint {
  /** Sim epoch ms. */
  t: number;
  price: number;
}

export interface PriceSource {
  readonly label: string;
  symbols(): string[];
  /** The price in force at `t`, or null before the symbol's first point. */
  priceAt(symbol: string, t: number): number | null;
  /** Every vertex with from < t ≤ to, ascending, plus the price at `to` when it is not a vertex. */
  pointsBetween(symbol: string, from: number, to: number): PricePoint[];
}

type Interp = "linear" | "step";

/** A sorted vertex list with linear or step interpolation (tick-rounded). */
class Series {
  constructor(
    readonly points: PricePoint[],
    readonly interp: Interp,
    readonly tick: number,
  ) {}

  /** Index of the last vertex with t ≤ `t`, or -1. */
  private idx(t: number): number {
    let lo = 0;
    let hi = this.points.length - 1;
    let ans = -1;
    while (lo <= hi) {
      const mid = (lo + hi) >> 1;
      if (this.points[mid]!.t <= t) {
        ans = mid;
        lo = mid + 1;
      } else hi = mid - 1;
    }
    return ans;
  }

  priceAt(t: number, holdBefore: boolean): number | null {
    if (this.points.length === 0) return null;
    const i = this.idx(t);
    if (i < 0) return holdBefore ? this.points[0]!.price : null;
    const a = this.points[i]!;
    const b = this.points[i + 1];
    if (!b || this.interp === "step" || b.t === a.t) return a.price;
    const f = (t - a.t) / (b.t - a.t);
    return roundToTick(a.price + (b.price - a.price) * f, this.tick, "nearest");
  }

  pointsBetween(from: number, to: number, holdBefore: boolean): PricePoint[] {
    if (to <= from) return [];
    const out: PricePoint[] = [];
    let i = this.idx(from) + 1;
    while (i < this.points.length && this.points[i]!.t <= to) out.push(this.points[i++]!);
    const last = out[out.length - 1];
    if (!last || last.t !== to) {
      const p = this.priceAt(to, holdBefore);
      if (p !== null) out.push({ t: to, price: p });
    }
    return out;
  }
}

// ── Scripted ──────────────────────────────────────────────────────────────────────────────

/** [IST "HH:MM:SS" (or sim epoch ms), price]. */
export type Waypoint = readonly [string | number, number];

export interface ScriptedSymbol {
  tick: number;
  points: readonly Waypoint[];
}

export class ScriptedPaths implements PriceSource {
  readonly label = "scripted";
  private readonly series = new Map<string, Series>();

  constructor(
    paths: Record<string, ScriptedSymbol>,
    private readonly date: string,
  ) {
    for (const [sym, p] of Object.entries(paths)) this.series.set(sym, new Series(this.toPoints(p.points), "linear", p.tick));
  }

  private toPoints(w: readonly Waypoint[]): PricePoint[] {
    return w
      .map(([t, price]) => ({ t: typeof t === "number" ? t : Date.parse(`${this.date}T${t}+05:30`), price }))
      .sort((a, b) => a.t - b.t);
  }

  /** Add waypoints to a symbol (a scenario reshaping its path at runtime). */
  addPoints(symbol: string, w: readonly Waypoint[], tick?: number): void {
    const cur = this.series.get(symbol);
    const pts = [...(cur?.points ?? []), ...this.toPoints(w)].sort((a, b) => a.t - b.t);
    this.series.set(symbol, new Series(pts, "linear", tick ?? cur?.tick ?? 0.05));
  }

  symbols(): string[] {
    return [...this.series.keys()];
  }
  priceAt(symbol: string, t: number): number | null {
    return this.series.get(symbol)?.priceAt(t, true) ?? null;
  }
  pointsBetween(symbol: string, from: number, to: number): PricePoint[] {
    return this.series.get(symbol)?.pointsBetween(from, to, true) ?? [];
  }
}

// ── Recorded ticks ────────────────────────────────────────────────────────────────────────

export interface RecordedTick {
  recv_ts_us: number;
  ex: number;
  token: string;
  ltp: number;
}

/** Read <dir>/<day>/ticks.ndjson and ticks.ndjson.gz (either or both). Junk lines are skipped. */
export function loadRecordedTicks(dir: string, day: string): RecordedTick[] {
  const out: RecordedTick[] = [];
  const base = join(dir, day);
  const files = existsSync(base) ? readdirSync(base).filter((f) => f === "ticks.ndjson" || f === "ticks.ndjson.gz") : [];
  if (files.length === 0) throw new Error(`no recorded ticks in ${base} (want ticks.ndjson or ticks.ndjson.gz)`);
  for (const f of files) {
    const raw = readFileSync(join(base, f));
    const text = f.endsWith(".gz") ? gunzipSync(raw).toString("utf8") : raw.toString("utf8");
    for (const line of text.split("\n")) {
      if (!line.trim()) continue;
      try {
        const r = JSON.parse(line) as Partial<RecordedTick>;
        if (typeof r.recv_ts_us === "number" && typeof r.ltp === "number" && r.ltp > 0 && r.token !== undefined) {
          out.push({ recv_ts_us: r.recv_ts_us, ex: Number(r.ex ?? 1), token: String(r.token), ltp: r.ltp });
        }
      } catch {
        /* a torn / junk line */
      }
    }
  }
  return out.sort((a, b) => a.recv_ts_us - b.recv_ts_us);
}

export class TickReplay implements PriceSource {
  readonly label = "recorded-ticks";
  private readonly series = new Map<string, Series>();

  /**
   * @param streams "exchangeType:token" → symbol (unmapped streams are ignored).
   * @param shift   replay the recorded IST day `fromDay` onto `toDay` (same wall-clock times).
   */
  constructor(ticks: readonly RecordedTick[], streams: Record<string, string>, shift?: { fromDay: string; toDay: string }, tick = 0.05) {
    const offset = shift ? Date.parse(`${shift.toDay}T00:00:00+05:30`) - Date.parse(`${shift.fromDay}T00:00:00+05:30`) : 0;
    const by = new Map<string, PricePoint[]>();
    for (const k of ticks) {
      const sym = streams[`${k.ex}:${k.token}`];
      if (!sym) continue;
      const list = by.get(sym) ?? [];
      list.push({ t: k.recv_ts_us / 1000 + offset, price: k.ltp });
      by.set(sym, list);
    }
    for (const [sym, pts] of by) this.series.set(sym, new Series(pts.sort((a, b) => a.t - b.t), "step", tick));
  }

  symbols(): string[] {
    return [...this.series.keys()];
  }
  priceAt(symbol: string, t: number): number | null {
    return this.series.get(symbol)?.priceAt(t, false) ?? null;
  }
  pointsBetween(symbol: string, from: number, to: number): PricePoint[] {
    return this.series.get(symbol)?.pointsBetween(from, to, false) ?? [];
  }
}

// ── Candles ───────────────────────────────────────────────────────────────────────────────

export type IntrabarPath = "ohlc" | "adaptive" | "pessimistic";

export interface CandlePathOptions {
  path: IntrabarPath;
  seed: number;
  tick: number;
  /** pessimistic: the open position's side on `symbol` at sim time `t` (null = flat). */
  bias?: (symbol: string, t: number) => "long" | "short" | null;
  /** Bar length (ms). Default 60 000 (1-minute candles). */
  barMs?: number;
}

const BAR_MS = 60_000;

export class CandlePaths implements PriceSource {
  readonly label: string;
  private readonly bars = new Map<string, { t0: number; c: Candle }[]>();
  /** Per symbol: the bars expanded so far (in order) and their vertices. */
  private readonly expanded = new Map<string, { upto: number; points: PricePoint[] }>();
  private readonly barMs: number;

  constructor(
    candles: Record<string, readonly Candle[]>,
    private readonly opts: CandlePathOptions,
  ) {
    this.label = `candles:${opts.path}:seed=${opts.seed}`;
    this.barMs = opts.barMs ?? BAR_MS;
    for (const [sym, list] of Object.entries(candles)) {
      const bars = list.map((c) => ({ t0: Date.parse(c.timestamp), c })).filter((b) => Number.isFinite(b.t0));
      bars.sort((a, b) => a.t0 - b.t0);
      this.bars.set(sym, bars);
    }
  }

  symbols(): string[] {
    return [...this.bars.keys()];
  }

  /** Expand bars of `symbol` whose start is ≤ `t` (lazily, in order: a pessimistic bias is read now). */
  private seriesUpTo(symbol: string, t: number): Series | null {
    const bars = this.bars.get(symbol);
    if (!bars || bars.length === 0) return null;
    let st = this.expanded.get(symbol);
    if (!st) this.expanded.set(symbol, (st = { upto: 0, points: [] }));
    // Expand one bar beyond `t` too, so the in-bar interpolation toward the next vertex is right.
    while (st.upto < bars.length && bars[st.upto]!.t0 <= t + this.barMs) {
      st.points.push(...this.expandBar(symbol, bars[st.upto]!.t0, bars[st.upto]!.c, st.upto));
      st.upto += 1;
    }
    return new Series(st.points, "linear", this.opts.tick);
  }

  private expandBar(symbol: string, t0: number, c: Candle, index: number): PricePoint[] {
    const rng = mulberry32(subSeed(this.opts.seed, `${symbol}#${index}`));
    const a = 0.15 + rng() * 0.3;
    const b = 0.55 + rng() * 0.3;
    let first: "high" | "low";
    const nearestFirst = (): "high" | "low" => (Math.abs(c.open - c.high) <= Math.abs(c.open - c.low) ? "high" : "low");
    if (this.opts.path === "ohlc") first = "high";
    else if (this.opts.path === "adaptive") first = nearestFirst();
    else {
      const side = this.opts.bias?.(symbol, t0) ?? null;
      first = side === "long" ? "low" : side === "short" ? "high" : nearestFirst();
    }
    const e1 = first === "high" ? c.high : c.low;
    const e2 = first === "high" ? c.low : c.high;
    return [
      { t: t0, price: c.open },
      { t: t0 + Math.round(a * this.barMs), price: e1 },
      { t: t0 + Math.round(b * this.barMs), price: e2 },
      { t: t0 + this.barMs - 1, price: c.close },
    ];
  }

  priceAt(symbol: string, t: number): number | null {
    return this.seriesUpTo(symbol, t)?.priceAt(t, false) ?? null;
  }
  pointsBetween(symbol: string, from: number, to: number): PricePoint[] {
    return this.seriesUpTo(symbol, to)?.pointsBetween(from, to, false) ?? [];
  }
}

/** Load one symbol's candles: Candle[] JSON, {data: [[ts,o,h,l,c,v],…]} / raw tuples, or CSV. */
export function loadCandleFile(path: string): Candle[] {
  const text = readFileSync(path, "utf8");
  if (path.toLowerCase().endsWith(".csv")) {
    const [header, ...rows] = text.split(/\r?\n/).filter((l) => l.trim() !== "");
    const cols = (header ?? "").split(",").map((h) => h.trim().toLowerCase());
    const ix = (n: string): number => cols.indexOf(n);
    for (const n of ["timestamp", "open", "high", "low", "close"]) if (ix(n) < 0) throw new Error(`${path}: CSV needs a ${n} column`);
    return rows.map((r) => {
      const f = r.split(",").map((x) => x.trim());
      return {
        timestamp: f[ix("timestamp")]!,
        open: Number(f[ix("open")]),
        high: Number(f[ix("high")]),
        low: Number(f[ix("low")]),
        close: Number(f[ix("close")]),
        volume: ix("volume") >= 0 ? Number(f[ix("volume")]) : 0,
      };
    });
  }
  const v = JSON.parse(text) as unknown;
  const arr = Array.isArray(v) ? v : Array.isArray((v as { data?: unknown })?.data) ? (v as { data: unknown[] }).data : null;
  if (!arr) throw new Error(`${path}: expected a Candle[] array, raw tuples, or {data: [...]}`);
  return arr.map((x) => {
    if (Array.isArray(x)) {
      return { timestamp: String(x[0]), open: Number(x[1]), high: Number(x[2]), low: Number(x[3]), close: Number(x[4]), volume: Number(x[5] ?? 0) };
    }
    const c = x as Candle;
    return { timestamp: String(c.timestamp), open: Number(c.open), high: Number(c.high), low: Number(c.low), close: Number(c.close), volume: Number(c.volume ?? 0) };
  });
}

// ── Composite ─────────────────────────────────────────────────────────────────────────────

export class CompositeSource implements PriceSource {
  readonly label: string;
  constructor(private readonly sources: readonly PriceSource[]) {
    this.label = sources.map((s) => s.label).join("+");
  }
  private pick(symbol: string): PriceSource | undefined {
    return this.sources.find((s) => s.symbols().includes(symbol));
  }
  symbols(): string[] {
    return [...new Set(this.sources.flatMap((s) => s.symbols()))];
  }
  priceAt(symbol: string, t: number): number | null {
    return this.pick(symbol)?.priceAt(symbol, t) ?? null;
  }
  pointsBetween(symbol: string, from: number, to: number): PricePoint[] {
    return this.pick(symbol)?.pointsBetween(symbol, from, to) ?? [];
  }
}
