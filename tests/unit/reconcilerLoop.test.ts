// Task G.3 — Periodic reconciler timer.
//
// Hermetic unit test against a small fake reconcileOnce (Promise-returning counter).
// Covers:
//   • The loop fires roughly on the configured interval (calls accumulate over time).
//   • A SLOW tick does not stack — a second tick is skipped until the prior one settles.
//   • stop() halts: subsequent ticks do not run.
//   • An exception inside reconcileOnce does not crash the loop; the next tick still
//     runs and the error reaches the onError hook.

import { describe, it, expect } from "bun:test";
import { ReconcilerLoop } from "../../src/execution/reconcilerLoop.ts";

describe("ReconcilerLoop", () => {
  it("runs ~3 times in ~70ms with intervalMs: 20", async () => {
    let calls = 0;
    const loop = new ReconcilerLoop({
      intervalMs: 20,
      reconcileOnce: async () => {
        calls += 1;
      },
    });
    loop.start();
    await new Promise((r) => setTimeout(r, 75));
    loop.stop();
    // Allow some fuzz on Bun's setInterval cadence (2..5 is the comfortable band).
    expect(calls).toBeGreaterThanOrEqual(2);
    expect(calls).toBeLessThanOrEqual(5);
  });

  it("a slow tick (200ms) does not stack a second tick on top — overlapping ticks are skipped", async () => {
    let started = 0;
    let finished = 0;
    const loop = new ReconcilerLoop({
      intervalMs: 20,
      reconcileOnce: async () => {
        started += 1;
        await new Promise((r) => setTimeout(r, 200));
        finished += 1;
      },
    });
    loop.start();
    // Within ~100ms of starting, the slow first tick is still running; the next ~4 timer
    // ticks must NOT have stacked starts on top.
    await new Promise((r) => setTimeout(r, 110));
    expect(started).toBe(1);
    expect(finished).toBe(0);
    // Wait for the slow tick to complete.
    await new Promise((r) => setTimeout(r, 150));
    loop.stop();
    expect(finished).toBeGreaterThanOrEqual(1);
  });

  it("stop() halts the loop — no ticks run after stop", async () => {
    let calls = 0;
    const loop = new ReconcilerLoop({
      intervalMs: 10,
      reconcileOnce: async () => {
        calls += 1;
      },
    });
    loop.start();
    await new Promise((r) => setTimeout(r, 35)); // ~3 ticks
    loop.stop();
    const after = calls;
    await new Promise((r) => setTimeout(r, 50));
    expect(calls).toBe(after); // no further ticks
  });

  it("an error inside reconcileOnce is delivered to onError and the loop keeps going", async () => {
    let calls = 0;
    const errors: unknown[] = [];
    const loop = new ReconcilerLoop({
      intervalMs: 20,
      reconcileOnce: async () => {
        calls += 1;
        if (calls === 1) throw new Error("boom");
      },
      onError: (e) => {
        errors.push(e);
      },
    });
    loop.start();
    await new Promise((r) => setTimeout(r, 75));
    loop.stop();
    expect(errors.length).toBeGreaterThanOrEqual(1);
    expect((errors[0] as Error).message).toBe("boom");
    // After the error tick (calls === 1), at least one more tick must have run.
    expect(calls).toBeGreaterThanOrEqual(2);
  });

  it("runOnce() executes one tick out-of-band; multiple runOnce calls do not stack", async () => {
    let running = 0;
    let maxRunning = 0;
    let calls = 0;
    const loop = new ReconcilerLoop({
      intervalMs: 60_000, // long interval — won't fire during this test
      reconcileOnce: async () => {
        running += 1;
        maxRunning = Math.max(maxRunning, running);
        calls += 1;
        await new Promise((r) => setTimeout(r, 30));
        running -= 1;
      },
    });
    // Two parallel runOnce calls — the second must be skipped because the first is still in flight.
    const a = loop.runOnce();
    const b = loop.runOnce();
    await Promise.all([a, b]);
    expect(calls).toBe(1);
    expect(maxRunning).toBe(1);
  });
});
