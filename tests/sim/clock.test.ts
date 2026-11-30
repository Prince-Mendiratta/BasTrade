// T1 — the simulated clock: a piecewise-linear wall → sim mapping shared by every sim process,
// sim-scaled timers, and the process-wide install used by the core's preload.

import { describe, it, expect } from "bun:test";
import { join } from "node:path";
import { SimClock, buildDaySchedule, parseClockSpec, type ClockSpec } from "../../src/sim/clock.ts";

const IST = (d: string, hms: string): number => Date.parse(`${d}T${hms}+05:30`);
const D = "2026-11-30";

/** A fake wall clock + timer queue (deterministic). */
function fakeReal(startWall: number) {
  let wall = startWall;
  const timers: { at: number; fn: () => void; id: number }[] = [];
  let seq = 0;
  return {
    get wall() {
      return wall;
    },
    advance(ms: number) {
      const end = wall + ms;
      for (;;) {
        timers.sort((a, b) => a.at - b.at);
        const t = timers[0];
        if (!t || t.at > end) break;
        timers.shift();
        wall = t.at;
        t.fn();
      }
      wall = end;
    },
    real: {
      now: () => wall,
      setTimeout: (fn: () => void, ms: number) => {
        const id = ++seq;
        timers.push({ at: wall + Math.max(0, ms), fn, id });
        return id as unknown as ReturnType<typeof setTimeout>;
      },
      clearTimeout: (h: unknown) => {
        const i = timers.findIndex((t) => t.id === (h as number));
        if (i >= 0) timers.splice(i, 1);
      },
    },
  };
}

describe("SimClock mapping", () => {
  const spec: ClockSpec = {
    wallEpochMs: 1_000_000,
    segments: [
      { at: IST(D, "09:00:00"), speed: 10 },
      { at: IST(D, "09:10:00"), speed: 100 },
      { at: IST(D, "10:00:00"), speed: 10 },
    ],
  };

  it("maps wall → sim piecewise and back exactly", () => {
    const c = new SimClock(spec);
    expect(c.simAt(1_000_000)).toBe(IST(D, "09:00:00"));
    // 10 min of sim at 10× = 60 s of wall
    expect(c.simAt(1_000_000 + 60_000)).toBe(IST(D, "09:10:00"));
    // then 50 min at 100× = 30 s of wall
    expect(c.simAt(1_000_000 + 90_000)).toBe(IST(D, "10:00:00"));
    expect(c.simAt(1_000_000 + 91_000)).toBe(IST(D, "10:00:10"));
    for (const t of ["09:00:00", "09:05:00", "09:10:00", "09:33:20", "10:00:00", "11:00:00"]) {
      expect(c.simAt(c.wallAt(IST(D, t)))).toBeCloseTo(IST(D, t), 3);
    }
    expect(c.speedAt(IST(D, "09:05:00"))).toBe(10);
    expect(c.speedAt(IST(D, "09:30:00"))).toBe(100);
  });

  it("extrapolates before the epoch at the first speed (monotonic)", () => {
    const c = new SimClock(spec);
    expect(c.simAt(1_000_000 - 1000)).toBe(IST(D, "09:00:00") - 10_000);
  });

  it("serialises through the env and refuses a malformed spec", () => {
    const c = new SimClock(spec);
    expect(parseClockSpec(c.toEnv())).toEqual(spec);
    expect(() => parseClockSpec("{")).toThrow();
    expect(() => parseClockSpec(JSON.stringify({ wallEpochMs: 1, segments: [] }))).toThrow();
    expect(() => parseClockSpec(JSON.stringify({ wallEpochMs: 1, segments: [{ at: 5, speed: 0 }] }))).toThrow();
    expect(() => parseClockSpec(JSON.stringify({ wallEpochMs: 1, segments: [{ at: 5, speed: 2 }, { at: 4, speed: 2 }] }))).toThrow();
  });
});

describe("SimClock timers (scaled)", () => {
  it("a sim-ms timeout fires after sim-ms / speed of wall, across a speed change", () => {
    const f = fakeReal(1_000_000);
    const c = new SimClock(
      { wallEpochMs: 1_000_000, segments: [{ at: 0, speed: 10 }, { at: 10_000, speed: 100 }] },
      f.real,
    );
    const fired: number[] = [];
    c.setTimeout(() => fired.push(c.now()), 5_000); // 0.5 s wall
    c.setTimeout(() => fired.push(c.now()), 20_000); // 1 s wall (10 s @10×) + 0.1 s (10 s @100×)
    f.advance(499);
    expect(fired).toEqual([]);
    f.advance(1);
    expect(fired).toEqual([5_000]);
    f.advance(600);
    expect(fired.length).toBe(2);
    expect(fired[1]).toBeCloseTo(20_000, 6);
  });

  it("setInterval re-arms on sim time; clearInterval stops it", () => {
    const f = fakeReal(0);
    const c = new SimClock({ wallEpochMs: 0, segments: [{ at: 0, speed: 10 }] }, f.real);
    let n = 0;
    const h = c.setInterval(() => (n += 1), 1_000); // every 100 ms wall
    f.advance(1_000);
    expect(n).toBe(10);
    c.clearInterval(h);
    f.advance(1_000);
    expect(n).toBe(10);
  });

  it("sleepUntil resolves at the sim instant", async () => {
    const c = new SimClock({ wallEpochMs: Date.now(), segments: [{ at: 0, speed: 100 }] });
    const t0 = performance.now();
    await c.sleepUntil(2_000); // 20 ms of wall
    expect(c.now()).toBeGreaterThanOrEqual(2_000);
    // 2 000 sim ms at 100× is ~20 wall ms; unscaled it would be 2 000. The bound proves the scaling with
    // room for a loaded VM.
    expect(performance.now() - t0).toBeLessThan(1500);
  }, 30_000);
});

describe("buildDaySchedule", () => {
  it("focus windows run at the base speed, gaps at the warp speed", () => {
    const spec = buildDaySchedule({
      date: D,
      start: "08:40",
      speed: 10,
      warpSpeed: 200,
      focus: [
        ["09:14", "09:30"],
        ["09:25", "09:40"], // overlaps → merged
        ["14:57", "15:05"],
      ],
      wallEpochMs: 5,
    });
    expect(spec.wallEpochMs).toBe(5);
    expect(spec.segments).toEqual([
      { at: IST(D, "08:40:00"), speed: 200 },
      { at: IST(D, "09:14:00"), speed: 10 },
      { at: IST(D, "09:40:00"), speed: 200 },
      { at: IST(D, "14:57:00"), speed: 10 },
      { at: IST(D, "15:05:00"), speed: 200 },
    ]);
  });

  it("no focus windows → one constant speed", () => {
    const spec = buildDaySchedule({ date: D, start: "09:00", speed: 10, warpSpeed: 10, focus: [], wallEpochMs: 0 });
    expect(spec.segments).toEqual([{ at: IST(D, "09:00:00"), speed: 10 }]);
  });
});

describe("installSimClock (the core's preload) — in a child process", () => {
  it("Date, performance, timers, Bun.sleep and AbortSignal.timeout all follow sim time", async () => {
    const epoch = Date.now() + 200;
    const spec: ClockSpec = { wallEpochMs: epoch, segments: [{ at: IST(D, "09:00:00"), speed: 50 }] };
    const script = join(import.meta.dir, "fixtures", "clockProbe.ts");
    const proc = Bun.spawn(["bun", script], {
      env: { ...process.env, SIM_CLOCK: JSON.stringify(spec) },
      stdout: "pipe",
      stderr: "pipe",
    });
    const out = await new Response(proc.stdout).text();
    const err = await new Response(proc.stderr).text();
    expect(await proc.exited).toBe(0);
    const r = JSON.parse(out.trim().split("\n").pop()!) as Record<string, number | string | boolean>;
    if (err.trim()) console.error(err);
    // The probe ran ~in the 09:00 IST sim minute.
    expect(String(r.iso).slice(0, 16)).toBe("2026-11-30T03:30");
    expect(Math.abs((r.dateNow as number) - (r.perfEpoch as number))).toBeLessThan(50);
    // 1000 sim ms of setTimeout took ≈ 20 ms of wall at 50× (unscaled: 1000). Loose bound for a loaded VM.
    expect(r.timeoutWallMs as number).toBeLessThan(700);
    expect(r.timeoutSimMs as number).toBeGreaterThanOrEqual(999);
    expect(r.intervalTicks).toBe(3);
    expect(r.sleepSimMs as number).toBeGreaterThanOrEqual(999);
    expect(r.abortName).toBe("TimeoutError");
    expect(r.abortSimMs as number).toBeGreaterThanOrEqual(999);
    expect(r.dateIsDate).toBe(true);
    expect(r.parseUnchanged).toBe(true);
  }, 30_000);

  it("the preload refuses to start against production settings", async () => {
    const spec: ClockSpec = { wallEpochMs: Date.now(), segments: [{ at: IST(D, "09:00:00"), speed: 10 }] };
    const preload = join(import.meta.dir, "..", "..", "src", "sim", "clockPreload.ts");
    const proc = Bun.spawn(["bun", "--preload", preload, "-e", "console.log('STARTED')"], {
      env: { PATH: process.env.PATH ?? "", HOME: process.env.HOME ?? "", SIM_CLOCK: JSON.stringify(spec) },
      stdout: "pipe",
      stderr: "pipe",
      cwd: import.meta.dir,
    });
    const out = await new Response(proc.stdout).text();
    const err = await new Response(proc.stderr).text();
    expect(await proc.exited).not.toBe(0);
    expect(out).not.toContain("STARTED");
    expect(err).toContain("sim clock refused");
  }, 30_000);
});
