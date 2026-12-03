// Test-infra — the skip-idle sim clock (src/sim/skipClock.ts + the offset in src/sim/clock.ts).
// The full two-process protocol runs in tests/sim/simRun.e2e.test.ts (the real core on the preload);
// these pin the pieces: the offset mapping, nextDue / rearmAll, and the coordinator's rules (jump only
// to the earliest timer; never while anything is in flight; a dropped socket message is forgiven).

import { describe, it, expect, afterEach } from "bun:test";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { SimClock, type RealTime } from "../../src/sim/clock.ts";
import { BEAT_STALE_MS, LEASE_AHEAD_WALL_MS, LOSS_WALL_MS, SLOT, SkipCoordinator, SkipShm } from "../../src/sim/skipClock.ts";
import { SimWorld } from "../../src/sim/world.ts";

const T0 = Date.parse("2026-11-30T09:00:00+05:30");

/** A fake wall clock: timers fire only when advanced. */
function fakeReal(): RealTime & { advance: (ms: number) => void; t: number } {
  let id = 0;
  const timers = new Map<number, { at: number; fn: () => void }>();
  const r = {
    t: 1_000_000,
    now: () => r.t,
    setTimeout: (fn: () => void, ms: number) => {
      timers.set(++id, { at: r.t + ms, fn });
      return id as unknown as ReturnType<typeof setTimeout>;
    },
    clearTimeout: (h: ReturnType<typeof setTimeout>) => void timers.delete(h as unknown as number),
    advance: (ms: number) => {
      const end = r.t + ms;
      for (;;) {
        const next = [...timers.entries()].filter(([, x]) => x.at <= end).sort((a, b) => a[1].at - b[1].at)[0];
        if (!next) break;
        timers.delete(next[0]);
        r.t = Math.max(r.t, next[1].at);
        next[1].fn();
      }
      r.t = end;
    },
  };
  return r;
}

describe("SimClock offset (skip source)", () => {
  it("now() = the spec mapping at wall + offset; timers are placed and re-armed against it", () => {
    const real = fakeReal();
    let offset = 0;
    const c = new SimClock({ wallEpochMs: real.t, segments: [{ at: T0, speed: 10 }] }, real, { offset: () => offset });
    expect(c.skipping).toBe(true);
    expect(c.now()).toBe(T0);
    const fired: number[] = [];
    c.setTimeout(() => fired.push(c.now()), 60_000); // 1 sim minute = 6 wall s at 10×
    c.setTimeout(() => fired.push(c.now()), 120_000);
    expect(c.nextDue()).toBe(T0 + 60_000);
    // jump the offset to the first timer's due time, re-arm: it is due NOW
    offset = c.specWallAt(T0 + 60_000) - real.now();
    expect(c.now()).toBe(T0 + 60_000);
    c.rearmAll();
    real.advance(0);
    expect(fired).toEqual([T0 + 60_000]);
    expect(c.nextDue()).toBe(T0 + 120_000);
    real.advance(5_999);
    expect(fired).toHaveLength(1); // not early
    real.advance(1);
    expect(fired).toEqual([T0 + 60_000, T0 + 120_000]);
    expect(c.nextDue()).toBe(Infinity);
  });

  it("the lease clamps the time: a clock never reports past it (a stalled process freezes the day)", () => {
    const real = fakeReal();
    let lease = T0 + 5_000;
    const c = new SimClock({ wallEpochMs: real.t, segments: [{ at: T0, speed: 10 }] }, real, { offset: () => 0, lease: () => lease });
    real.advance(100); // 1 sim s
    expect(c.now()).toBe(T0 + 1_000);
    real.advance(10_000); // 100 sim s of wall-mapped time…
    expect(c.now()).toBe(T0 + 5_000); // …but frozen at the lease
    const fired: number[] = [];
    c.setTimeout(() => fired.push(c.now()), 1_000); // due T0 + 6 s, past the lease: never early
    real.advance(5_000);
    expect(fired).toEqual([]);
    lease = Infinity;
    real.advance(1);
    expect(fired).toHaveLength(1);
    expect(fired[0]!).toBeGreaterThanOrEqual(T0 + 6_000);
  });

  it("without a skip source nothing changes (offset 0, the old mode)", () => {
    const real = fakeReal();
    const c = new SimClock({ wallEpochMs: real.t, segments: [{ at: T0, speed: 10 }] }, real);
    expect(c.skipping).toBe(false);
    expect(c.offset()).toBe(0);
    expect(c.wallAt(T0 + 1000)).toBe(c.specWallAt(T0 + 1000));
  });

  it("an interval re-armed by rearmAll keeps one live entry (no double fire)", () => {
    const real = fakeReal();
    const c = new SimClock({ wallEpochMs: real.t, segments: [{ at: T0, speed: 10 }] }, real, { offset: () => 0 });
    let n = 0;
    const h = c.setInterval(() => n++, 1000);
    c.rearmAll();
    c.rearmAll();
    real.advance(100); // 1 sim s
    expect(n).toBe(1);
    h.refresh();
    c.rearmAll();
    real.advance(100);
    expect(n).toBe(2);
    c.clearInterval(h);
    expect(c.nextDue()).toBe(Infinity);
  });
});

describe("SkipCoordinator (the driver's half)", () => {
  let dir = "";
  let coord: SkipCoordinator | null = null;
  afterEach(() => {
    coord?.stop();
    coord = null;
    if (dir) rmSync(dir, { recursive: true, force: true });
  });
  const setup = (opts: { stallFailMs?: number } = {}) => {
    dir = mkdtempSync(join(tmpdir(), "bastrade-skip-"));
    const shm = new SkipShm(join(dir, "simclock.shm"), true);
    const clock = new SimClock({ wallEpochMs: Date.now(), segments: [{ at: T0, speed: 10 }] }, undefined, shm.source());
    coord = new SkipCoordinator(shm, clock, opts);
    return { shm, clock, coord };
  };

  it("with the core down and nothing in flight, it jumps straight to the next timer — exactly, never early", async () => {
    const { clock, coord, shm } = setup();
    coord.start();
    const due = clock.now() + 3_600_000; // an hour of sim time = 6 wall minutes at 10×
    const at = await new Promise<number>((resolve) => clock.setTimeout(() => resolve(clock.now()), 3_600_000));
    expect(at).toBeGreaterThanOrEqual(due);
    expect(at - due).toBeLessThan(2_000); // fired at its due time (+ scheduling noise at 10×), not later
    expect(coord.stats().jumps).toBeGreaterThanOrEqual(1);
    expect(shm.f[SLOT.OFFSET]).toBeGreaterThan(0);
  }, 10_000);

  it("never jumps while a hold is set or a tracked request is in flight", async () => {
    const { clock, coord } = setup();
    coord.start();
    coord.hold("test");
    clock.setTimeout(() => {}, 3_600_000);
    await Bun.sleep(30);
    expect(coord.stats().jumps).toBe(0);
    coord.release("test");
    let resolveReq!: () => void;
    void coord.track(new Promise<void>((r) => (resolveReq = r)));
    await Bun.sleep(30);
    expect(coord.stats().jumps).toBe(0); // in flight: time flows at the spec speed
    resolveReq();
    await Bun.sleep(30);
    expect(coord.stats().jumps).toBeGreaterThanOrEqual(1);
  });

  it("waits for a socket message in transit, and forgives a dropped one after LOSS_WALL_MS", async () => {
    const { clock, coord } = setup();
    coord.start();
    clock.setTimeout(() => {}, 3_600_000);
    coord.hold("x");
    coord.ws.sentToCore(); // never received: the core is down, i.e. it was dropped
    coord.release("x");
    await Bun.sleep(LOSS_WALL_MS / 3);
    expect(coord.stats().jumps).toBe(0);
    await Bun.sleep(LOSS_WALL_MS * 2);
    expect(coord.stats().jumps).toBeGreaterThanOrEqual(1);
    expect(coord.stats().forgivenFrames).toBe(1);
  });

  it("with a core registered, jumps only when it has published idle with an unchanged activity counter", async () => {
    const { clock, coord, shm } = setup();
    const f = shm.f;
    coord.start();
    coord.coreStarting();
    f[SLOT.CORE_PID] = process.pid; // a stand-in core (signals land on this process: a no-op wake)
    f[SLOT.CORE_SEQ] = 5;
    f[SLOT.CORE_IDLE_SEQ] = 4; // not idle yet
    f[SLOT.CORE_NEXT_DUE] = clock.now() + 1_000_000;
    coord.coreReady();
    clock.setTimeout(() => {}, 3_600_000);
    await Bun.sleep(30);
    expect(coord.stats().jumps).toBe(0);
    f[SLOT.CORE_IDLE_SEQ] = 5; // idle now
    coord.wake();
    await Bun.sleep(30);
    expect(coord.stats().jumps).toBe(1); // to the core's timer (earlier than the driver's), then it waits for the core
    expect(clock.now()).toBeGreaterThanOrEqual(f[SLOT.CORE_NEXT_DUE]!);
    expect(clock.now()).toBeLessThan(f[SLOT.CORE_NEXT_DUE]! + 5_000);
  });

  it("a stalled CORE (stale heartbeat) freezes the time; a fresh beat resumes it from there, with no catch-up", async () => {
    const { clock, coord, shm } = setup();
    const f = shm.f;
    coord.start();
    coord.coreStarting();
    f[SLOT.CORE_PID] = process.pid;
    f[SLOT.CORE_BUSY] = 1; // busy: no jumps, time only flows (at 10×)
    f[SLOT.CORE_BEAT] = clock.wallNow();
    coord.coreReady();
    await Bun.sleep(20);
    f[SLOT.CORE_BEAT] = clock.wallNow() - BEAT_STALE_MS - 50; // the core stops beating
    await Bun.sleep(10);
    const frozenAt = clock.now();
    const STALL_MS = 400; // 4 sim s if the time still flowed
    await Bun.sleep(STALL_MS);
    expect(clock.now() - frozenAt).toBeLessThanOrEqual(LEASE_AHEAD_WALL_MS * 10 + 1);
    const beatAgain = setInterval(() => (f[SLOT.CORE_BEAT] = clock.wallNow()), 2);
    try {
      const t = performance.now();
      await Bun.sleep(50);
      const resumed = clock.now() - frozenAt;
      // the stall was NOT caught up: only the resume window flowed (generous: even a 300 ms late
      // wake-up on a loaded machine stays well under the 4 s a catch-up would add)
      expect(resumed).toBeLessThanOrEqual((performance.now() - t) * 10 + LEASE_AHEAD_WALL_MS * 10 + 50);
      expect(resumed).toBeLessThan(STALL_MS * 10);
      expect(resumed).toBeGreaterThan(0); // and the time flows again
      expect(coord.stats().freezes).toBeGreaterThanOrEqual(1);
    } finally {
      clearInterval(beatAgain);
    }
  });

  it("a stalled DRIVER (its event loop blocked) cannot let time race ahead either", () => {
    const { clock, coord } = setup();
    coord.hold("flow only"); // no jumps: just the flowing time and the lease
    coord.start();
    const before = clock.now();
    const end = performance.now() + 120;
    while (performance.now() < end) {
      /* block this process's event loop: no lease tick can run */
    }
    // 120 ms at 10× would be 1.2 sim s; the lease capped it at ~LEASE_AHEAD_WALL_MS of wall time
    expect(clock.now() - before).toBeLessThanOrEqual(LEASE_AHEAD_WALL_MS * 10 + 1);
  });

  it("after a freeze the time RESUMES and keeps flowing (the re-base tick must not leave the lease stuck)", async () => {
    const { clock, coord } = setup();
    coord.hold("flow only");
    coord.start();
    const end = performance.now() + 120;
    while (performance.now() < end) {
      /* a driver stall: the lease freezes the time */
    }
    const frozen = clock.now();
    await Bun.sleep(100); // ~1 sim s of flow at 10× once the lease moves again
    const resumed = clock.now() - frozen;
    expect(resumed).toBeGreaterThan(300); // flowing again (not stuck at the frozen instant)
    expect(resumed).toBeLessThan(1_200 + 1_000); // and no catch-up of the 1.2 s stall
    expect(coord.stats().freezes).toBeGreaterThanOrEqual(1);
  });

  it("a core stalled past the cap FAILS the run (\"core stalled\") instead of freezing the time forever", async () => {
    const { clock, coord, shm } = setup({ stallFailMs: 150 });
    const f = shm.f;
    const reasons: string[] = [];
    coord.onFatal = (r) => reasons.push(r);
    coord.start();
    coord.coreStarting();
    f[SLOT.CORE_PID] = process.pid;
    f[SLOT.CORE_BEAT] = clock.wallNow() - BEAT_STALE_MS - 10; // stalled from now on
    coord.coreReady();
    await Bun.sleep(60);
    expect(coord.fatal).toBeNull(); // frozen, not failed: a slow core may still come back
    await Bun.sleep(400);
    expect(coord.fatal).toMatch(/^core stalled: no heartbeat for [\d.]+ s/);
    expect(reasons).toHaveLength(1); // reported once
  });

  it("a world on the skip clock rejects its `fatal` promise (runGoldenDay races the day against it)", async () => {
    const w = new SimWorld({
      date: "2026-11-30",
      start: "08:40",
      speed: 10,
      warpSpeed: 100,
      focus: [],
      seed: 1,
      symbols: [{ symbol: "RELIANCE", token: "2885", price: 1000 }],
      settings: {},
      clock: "skip",
      skipStallFailMs: 150,
    });
    try {
      const skip = w.skip!;
      skip.start();
      skip.coreStarting();
      skip.f[SLOT.CORE_PID] = process.pid;
      skip.f[SLOT.CORE_BEAT] = w.clock.wallNow() - BEAT_STALE_MS - 10;
      skip.coreReady();
      skip.release("boot");
      await expect(w.fatal).rejects.toThrow(/core stalled/);
    } finally {
      await w.shutdown();
    }
  });
});
