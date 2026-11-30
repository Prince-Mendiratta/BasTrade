// T1 — the practice-session CLIs: argument parsing and their refusals.

import { describe, it, expect } from "bun:test";
import { parseSimRunArgs } from "../../scripts/sim-run.ts";
import { parseAngelSimArgs, buildSource } from "../../scripts/angel-sim.ts";
import { goldenScenarios } from "../../src/sim/golden.ts";

describe("sim-run args", () => {
  it("defaults to the golden day at 10× / 100× warp, seed 1, nested order updates", () => {
    expect(parseSimRunArgs([])).toMatchObject({ speed: 10, warpSpeed: 100, seed: 1, orderUpdateShape: "nested" });
  });

  it("parses the knobs and refuses junk", () => {
    const o = parseSimRunArgs(["--speed", "20", "--warp", "400", "--seed", "7", "--only", "s01,S02", "--flat", "--poller", "--fill", '{"slippageJitterTicks":2}', "--keep", "--report", "/tmp/x.json"]);
    expect(o).toMatchObject({ speed: 20, warpSpeed: 400, seed: 7, only: ["S01", "S02"], orderUpdateShape: "flat", keepDir: true, report: "/tmp/x.json", fill: { slippageJitterTicks: 2 } });
    expect(o.coreEnv).toEqual({ ANGEL_USE_ORDER_POLLER: "1" });
    expect(() => parseSimRunArgs(["--speed", "0"])).toThrow();
    expect(() => parseSimRunArgs(["--only", "S99"])).toThrow(/unknown scenario/);
    expect(() => parseSimRunArgs(["--fill", "{"])).toThrow();
    expect(() => parseSimRunArgs(["--bogus"])).toThrow();
  });
});

describe("the golden day", () => {
  it("covers the 15 golden scenarios of the plan (+ the bad-secret and last-entry probes), each with a focus window", () => {
    const s = goldenScenarios();
    expect(s.length).toBe(17);
    expect(new Set(s.map((x) => x.id)).size).toBe(17);
    for (const x of s) expect(x.focus.length).toBeGreaterThan(0);
    // every symbol is owned by exactly one scenario
    const syms = s.flatMap((x) => x.symbols.map((y) => y.symbol));
    expect(new Set(syms).size).toBe(syms.length);
  });
});

describe("angel-sim args", () => {
  it("parses symbols and refuses production ports", () => {
    const a = parseAngelSimArgs(["--symbols", "RELIANCE:2885:1000,tcs:11536", "--date", "2026-11-30", "--speed", "10", "--path", "pessimistic"]);
    expect(a.symbols).toEqual([
      { symbol: "RELIANCE", token: "2885", price: 1000 },
      { symbol: "TCS", token: "11536", price: 100 },
    ]);
    expect(a.path).toBe("pessimistic");
    for (const p of ["8080", "3000", "8787", "08080", "0x1F90", "8080.0", "0443", "1023"]) {
      expect(() => parseAngelSimArgs(["--symbols", "A:1", "--port-rest", p])).toThrow(/port/);
    }
    expect(parseAngelSimArgs(["--symbols", "A:1", "--port-rest", "41001"]).ports.rest).toBe(41001);
    expect(() => parseAngelSimArgs([])).toThrow(/--symbols/);
    expect(() => parseAngelSimArgs(["--symbols", "A:1", "--ticks", "/tmp"])).toThrow(/--ticks-day/);
  });

  it("falls back to flat --symbols prices", () => {
    const a = parseAngelSimArgs(["--symbols", "RELIANCE:2885:1000", "--date", "2026-11-30"]);
    expect(buildSource(a).priceAt("RELIANCE", Date.parse("2026-11-30T10:00:00+05:30"))).toBe(1000);
  });
});

describe("P1 verdict (review: an unexplained P1 fails the run; a scenario can REQUIRE one)", () => {
  it("allows only the P1s the scenarios declare, and reports required ones that never fired", async () => {
    const { p1Verdict } = await import("../../src/sim/runner.ts");
    const scenarios = goldenScenarios();
    const s15 = scenarios.find((s) => s.id === "S15")!;
    expect(s15.requiresP1).toContain("alert:P1:squareoff_cancel_unproven");
    const ok = p1Verdict({ "alert:P1:squareoff_cancel_unproven": 2, "alert:P1:feed_handshake_rejected": 1 }, scenarios);
    expect(ok).toEqual({ unexplained: [], missingRequired: [] });
    const bad = p1Verdict({ "alert:P1:naked_position": 1 }, scenarios);
    expect(bad.unexplained).toEqual(["alert:P1:naked_position"]);
    expect(bad.missingRequired).toEqual(["alert:P1:squareoff_cancel_unproven"]);
    // a subset run only allows (and requires) what ITS scenarios declare
    expect(p1Verdict({ "alert:P1:feed_handshake_rejected": 1 }, scenarios.filter((s) => s.id === "S01")).unexplained).toEqual(["alert:P1:feed_handshake_rejected"]);
  });
});

