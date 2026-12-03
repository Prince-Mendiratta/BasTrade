// T1 — the practice-session CLIs: argument parsing and their refusals.

import { describe, it, expect } from "bun:test";
import { parseSimRunArgs, simRunMain, type SimRunDeps } from "../../scripts/sim-run.ts";
import type { RunReport } from "../../src/sim/runner.ts";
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
  it("covers the 15 golden scenarios of the plan (+ the bad-secret and last-entry probes, + the equity order-type swap's S18 entry TTL and S19 SL-L gap-through), each with a focus window", () => {
    const s = goldenScenarios();
    expect(s.length).toBe(19);
    expect(new Set(s.map((x) => x.id)).size).toBe(19);
    expect(s.map((x) => x.id)).toEqual(expect.arrayContaining(["S18", "S19"]));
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
  const at = (hms: string) => Date.parse(`2026-11-30T${hms}+05:30`);
  it("allows only the P1s the scenarios declare, inside their windows, and reports required ones that never fired", async () => {
    const { p1Verdict } = await import("../../src/sim/runner.ts");
    const scenarios = goldenScenarios();
    const s15 = scenarios.find((s) => s.id === "S15")!;
    expect(s15.requiresP1?.map((x) => x.kind)).toContain("alert:P1:squareoff_cancel_unproven");
    // hygiene — S10 keeps the sockets up across the expiry: no handshake is ever refused, so the P1 is FORBIDDEN
    const s10 = scenarios.find((s) => s.id === "S10")!;
    expect([...(s10.allowsP1 ?? []), ...(s10.requiresP1 ?? [])]).toEqual([]);
    expect(p1Verdict([{ kind: "alert:P1:feed_handshake_rejected", at: at("09:23:10") }], scenarios).unexplained).toEqual(["alert:P1:feed_handshake_rejected @ 09:23:10"]);
    // N-a — S12's socket outage outlasts ORDER_UPDATES_DOWN_ALERT_MS, so its P1 is REQUIRED (deterministic)
    expect(scenarios.find((s) => s.id === "S12")!.requiresP1?.map((x) => x.kind)).toContain("alert:P1:order_updates_down");
    const ok = p1Verdict(
      [
        { kind: "alert:P1:squareoff_cancel_unproven", at: at("15:00:07") },
        { kind: "alert:P1:order_updates_down", at: at("09:21:45") },
      ],
      scenarios,
    );
    expect(ok).toEqual({ unexplained: [], missingRequired: [] });
    // a P1 no scenario declares, and the required one missing
    const bad = p1Verdict([{ kind: "alert:P1:naked_position", at: at("10:00:00") }], scenarios);
    expect(bad.unexplained).toEqual(["alert:P1:naked_position @ 10:00:00"]);
    expect(bad.missingRequired).toEqual(["alert:P1:order_updates_down", "alert:P1:squareoff_cancel_unproven"]);
    // a declared kind OUTSIDE its scenario's window is unexplained
    expect(p1Verdict([{ kind: "alert:P1:order_updates_down", at: at("11:00:00") }], scenarios).unexplained).toEqual(["alert:P1:order_updates_down @ 11:00:00"]);
    // a subset run only allows (and requires) what ITS scenarios declare
    expect(p1Verdict([{ kind: "alert:P1:order_updates_down", at: at("09:21:45") }], scenarios.filter((s) => s.id === "S01")).unexplained).toHaveLength(1);
    // F-1 is fixed in R3 (f65936d): a P1 at the open is no longer allowed — it fails the run
    const open = p1Verdict([{ kind: "alert:P1:ltp_no_ticks", at: at("09:15:00.2") }, { kind: "alert:P1:ltp_symbol_stale", at: at("09:15:00.3") }], scenarios);
    expect(open.unexplained).toEqual(["alert:P1:ltp_no_ticks @ 09:15:00", "alert:P1:ltp_symbol_stale @ 09:15:00"]);
  });
});

// review-ot saw `sim-run --day futures` print PASS and exit 1 (on another branch, under a wrapper).
// Whatever the wrapper did, sim-run's own rule is pinned here: exit 0 if and only if it printed PASS.
describe("sim-run exit code ⇔ printed verdict", () => {
  const report = (ok: boolean): RunReport => ({
    ok,
    config: { date: "2026-11-30", speed: 10, warpSpeed: 100, seed: 1, orderUpdateShape: "nested", clockMode: "skip" },
    scenarios: [],
    invariants: [],
    morning: [],
    p1s: {},
    coreErrors: {},
    crashes: ok ? [] : ["the core is not running at the end"],
    latencies: { note: "", stages: [], webhookClientMs: { stage: "webhook", n: 0, p50Ms: null, p95Ms: null, maxMs: null } },
    p1Verdict: { unexplained: [], missingRequired: [] },
    warnings: [],
    counts: { alerts: 0, orders: 0, trades: 0, lostPushes: 0, logins: 0, coreStarts: 1 },
    wallMs: 1000,
    dir: "/tmp/x",
  });
  const run = async (argv: string[], over: Partial<SimRunDeps> & { ok?: boolean } = {}) => {
    const out: string[] = [];
    const events: string[] = [];
    const code = await simRunMain(argv, {
      runGoldenDay: async () => report(over.ok ?? true),
      writeFile: (path) => void events.push(`write ${path}`),
      out: (l) => {
        out.push(l);
        if (/practice session/.test(l)) events.push("verdict");
      },
      err: (l) => void out.push(l),
      ...over,
    });
    const text = out.join("\n");
    return { code, text, events, pass: /══ BasTrade practice session \(angel-sim\) — PASS ══/.test(text), fail: /— FAIL ══/.test(text) };
  };

  it("a PASS report exits 0; a FAIL report exits 1", async () => {
    const a = await run(["--day", "futures"]);
    expect({ code: a.code, pass: a.pass, fail: a.fail }).toEqual({ code: 0, pass: true, fail: false });
    const b = await run(["--day", "futures"], { ok: false });
    expect({ code: b.code, pass: b.pass, fail: b.fail }).toEqual({ code: 1, pass: false, fail: true });
  });

  it("the --report JSON is written BEFORE the verdict is printed; a failed write is a FAIL, never 'PASS then exit 1'", async () => {
    const a = await run(["--day", "futures", "--report", "/tmp/r.json"]);
    expect(a.events).toEqual(["write /tmp/r.json", "verdict"]);
    expect(a.code).toBe(0);
    const b = await run(["--day", "futures", "--report", "/nonexistent-dir/r.json"], {
      writeFile: () => {
        throw new Error("ENOENT: no such file or directory");
      },
    });
    expect({ code: b.code, pass: b.pass, fail: b.fail }).toEqual({ code: 1, pass: false, fail: true });
    expect(b.text).toContain("could not write the --report file /nonexistent-dir/r.json");
  });

  it("a run that throws prints no verdict and exits 1; a usage error exits 2; --list exits 0", async () => {
    const a = await run(["--day", "futures"], {
      runGoldenDay: async () => {
        throw new Error("boom");
      },
    });
    expect({ code: a.code, pass: a.pass }).toEqual({ code: 1, pass: false });
    expect((await run(["--bogus"])).code).toBe(2);
    expect((await run(["--day", "futures", "--list"])).code).toBe(0);
  });
});
