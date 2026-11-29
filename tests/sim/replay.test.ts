// T1 — replay sources for angel-sim: scripted paths, recorded ticks (the T0 recorder's format), and
// 1-minute candles expanded intrabar along an OHLC / adaptive / pessimistic path (seeded).

import { describe, it, expect, beforeAll, afterAll } from "bun:test";
import { mkdtempSync, mkdirSync, rmSync, writeFileSync } from "node:fs";
import { gzipSync } from "node:zlib";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  CandlePaths,
  ScriptedPaths,
  TickReplay,
  CompositeSource,
  loadCandleFile,
  loadRecordedTicks,
  type PricePoint,
} from "../../src/sim/replay.ts";
import type { Candle } from "../../src/broker/candles.ts";

const D = "2026-11-30";
const at = (hms: string): number => Date.parse(`${D}T${hms}+05:30`);

describe("ScriptedPaths", () => {
  const s = new ScriptedPaths({
    RELIANCE: { tick: 0.05, points: [["09:00:00", 1000], ["09:17:00", 1000], ["09:19:00", 1025]] },
  }, D);

  it("holds before the first / after the last vertex and interpolates linearly to the tick", () => {
    expect(s.priceAt("RELIANCE", at("08:00:00"))).toBe(1000);
    expect(s.priceAt("RELIANCE", at("09:18:00"))).toBe(1012.5);
    expect(s.priceAt("RELIANCE", at("09:18:01"))).toBe(1012.7); // 1012.708 → nearest tick
    expect(s.priceAt("RELIANCE", at("10:00:00"))).toBe(1025);
    expect(s.priceAt("NOPE", at("10:00:00"))).toBeNull();
    expect(s.symbols()).toEqual(["RELIANCE"]);
  });

  it("pointsBetween returns every vertex in (from, to] plus the price at `to`", () => {
    const pts = s.pointsBetween("RELIANCE", at("09:16:00"), at("09:18:00"));
    expect(pts).toEqual([
      { t: at("09:17:00"), price: 1000 },
      { t: at("09:18:00"), price: 1012.5 },
    ]);
    expect(s.pointsBetween("RELIANCE", at("09:18:00"), at("09:18:00"))).toEqual([]);
  });

  it("can be extended at runtime (a scenario reshapes a path)", () => {
    const x = new ScriptedPaths({ TCS: { tick: 0.05, points: [["09:00:00", 2000]] } }, D);
    x.addPoints("TCS", [["09:30:00", 2000], ["09:31:00", 1980]]);
    expect(x.priceAt("TCS", at("09:30:30"))).toBe(1990);
  });
});

describe("TickReplay (RECORDER_DIR ticks.ndjson[.gz])", () => {
  let dir: string;
  beforeAll(() => {
    dir = mkdtempSync(join(tmpdir(), "sim-ticks-"));
    const day = "2026-11-27";
    mkdirSync(join(dir, day));
    const us = (hms: string) => Date.parse(`${day}T${hms}+05:30`) * 1000;
    const lines = [
      { recv_ts_us: us("09:15:00"), ex: 1, token: "2885", ltp: 1000, mode: 3 },
      { recv_ts_us: us("09:15:01"), ex: 1, token: "2885", ltp: 1000.5, mode: 3 },
      { recv_ts_us: us("09:15:00.5"), ex: 1, token: "11536", ltp: 2000, mode: 3 },
      { recv_ts_us: us("09:15:02"), ex: 2, token: "2885", ltp: 1, mode: 3 }, // NFO token 2885: a different stream
    ];
    writeFileSync(join(dir, day, "ticks.ndjson"), lines.slice(0, 2).map((l) => JSON.stringify(l)).join("\n") + "\nnot json\n");
    writeFileSync(join(dir, day, "ticks.ndjson.gz"), gzipSync(lines.slice(2).map((l) => JSON.stringify(l)).join("\n") + "\n"));
  });
  afterAll(() => rmSync(dir, { recursive: true, force: true }));

  it("loads both the live file and the compressed one, skipping junk lines", () => {
    const ticks = loadRecordedTicks(dir, "2026-11-27");
    expect(ticks.length).toBe(4);
  });

  it("maps exchangeType:token → symbol and shifts the recorded day onto the sim day", () => {
    const r = new TickReplay(loadRecordedTicks(dir, "2026-11-27"), { "1:2885": "RELIANCE", "1:11536": "TCS" }, { fromDay: "2026-11-27", toDay: D });
    expect(r.symbols().sort()).toEqual(["RELIANCE", "TCS"]);
    expect(r.priceAt("RELIANCE", at("09:14:59"))).toBeNull();
    expect(r.priceAt("RELIANCE", at("09:15:00.5"))).toBe(1000); // step: the last tick
    expect(r.pointsBetween("RELIANCE", at("09:14:00"), at("09:16:00"))).toEqual([
      { t: at("09:15:00"), price: 1000 },
      { t: at("09:15:01"), price: 1000.5 },
      { t: at("09:16:00"), price: 1000.5 }, // the price in force at `to` (a heartbeat re-tick)
    ]);
  });
});

describe("CandlePaths (1-minute candles → intrabar path)", () => {
  const c: Candle = { timestamp: `${D}T09:15:00+05:30`, open: 100, high: 104, low: 99, close: 101, volume: 10 };
  const c2: Candle = { timestamp: `${D}T09:16:00+05:30`, open: 101, high: 102, low: 95, close: 96, volume: 10 };
  const vertices = (p: CandlePaths, sym = "X"): PricePoint[] => p.pointsBetween(sym, at("09:14:59"), at("09:15:59.999")).filter((x) => [100, 104, 99, 101].includes(x.price));

  it("ohlc visits O → H → L → C", () => {
    const p = new CandlePaths({ X: [c] }, { path: "ohlc", seed: 1, tick: 0.05 });
    expect(vertices(p).map((v) => v.price)).toEqual([100, 104, 99, 101]);
  });

  it("adaptive visits the extreme nearest the open first", () => {
    const p = new CandlePaths({ X: [c] }, { path: "adaptive", seed: 1, tick: 0.05 });
    expect(vertices(p).map((v) => v.price)).toEqual([100, 99, 104, 101]);
  });

  it("pessimistic visits the extreme ADVERSE to the open position first (stop-loss wins the tie)", () => {
    let bias: "long" | "short" | null = "long";
    const p = new CandlePaths({ X: [c] }, { path: "pessimistic", seed: 1, tick: 0.05, bias: () => bias });
    expect(vertices(p).map((v) => v.price)).toEqual([100, 99, 104, 101]);
    bias = "short";
    const q = new CandlePaths({ X: [c] }, { path: "pessimistic", seed: 1, tick: 0.05, bias: () => bias });
    expect(vertices(q).map((v) => v.price)).toEqual([100, 104, 99, 101]);
  });

  it("interpolates between the vertices, stays inside [low, high], and is deterministic per seed", () => {
    const run = (seed: number) => {
      const p = new CandlePaths({ X: [c, c2] }, { path: "ohlc", seed, tick: 0.05 });
      return p.pointsBetween("X", at("09:14:00"), at("09:17:00"));
    };
    const a = run(5);
    expect(run(5)).toEqual(a);
    expect(run(6)).not.toEqual(a); // the extremes' timing within the bar is seeded
    const p = new CandlePaths({ X: [c, c2] }, { path: "ohlc", seed: 5, tick: 0.05 });
    for (let s = 0; s < 120; s += 1) {
      const t = at("09:15:00") + s * 1000;
      const px = p.priceAt("X", t)!;
      const bar = s < 60 ? c : c2;
      expect(px >= bar.low - 1e-9 && px <= bar.high + 1e-9).toBe(true);
    }
    expect(p.priceAt("X", at("09:20:00"))).toBe(96); // holds the last close
  });
});

describe("loadCandleFile", () => {
  let dir: string;
  beforeAll(() => {
    dir = mkdtempSync(join(tmpdir(), "sim-candles-"));
  });
  afterAll(() => rmSync(dir, { recursive: true, force: true }));

  it("reads the backtest's Candle[] JSON, Angel's raw tuples, and CSV", () => {
    const objs: Candle[] = [{ timestamp: `${D}T09:15:00+05:30`, open: 1, high: 2, low: 0.5, close: 1.5, volume: 3 }];
    writeFileSync(join(dir, "a.json"), JSON.stringify(objs));
    writeFileSync(join(dir, "b.json"), JSON.stringify({ data: [[`${D}T09:15:00+05:30`, 1, 2, 0.5, 1.5, 3]] }));
    writeFileSync(join(dir, "c.csv"), `timestamp,open,high,low,close,volume\n${D}T09:15:00+05:30,1,2,0.5,1.5,3\n`);
    for (const f of ["a.json", "b.json", "c.csv"]) expect(loadCandleFile(join(dir, f))).toEqual(objs);
  });
});

describe("CompositeSource", () => {
  it("routes each symbol to the source that has it (first wins)", () => {
    const a = new ScriptedPaths({ A: { tick: 0.05, points: [["09:00:00", 10]] } }, D);
    const b = new ScriptedPaths({ A: { tick: 0.05, points: [["09:00:00", 99]] }, B: { tick: 0.05, points: [["09:00:00", 20]] } }, D);
    const c = new CompositeSource([a, b]);
    expect(c.priceAt("A", at("10:00:00"))).toBe(10);
    expect(c.priceAt("B", at("10:00:00"))).toBe(20);
    expect(c.symbols().sort()).toEqual(["A", "B"]);
  });
});
