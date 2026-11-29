// R3a + R3b merge — the supervisor loop stays NON-overlapping: FeedManager reconnect kicks (both
// sockets) and the periodic tick all go through ReconcilerLoop, whose pass is R3b's supervisorTick
// (the supervisor pass, then the square-off). A storm of kicks during a pass never starts a second
// concurrent pass; it coalesces into ONE re-run.

import { describe, it, expect } from "bun:test";
import { ReconcilerLoop } from "../../src/execution/reconcilerLoop.ts";

describe("supervisor loop — reconnect kicks never overlap a pass", () => {
  it("20 kicks while a slow pass runs → max concurrency 1, and exactly one coalesced re-run", async () => {
    let running = 0;
    let maxRunning = 0;
    let passes = 0;
    const loop = new ReconcilerLoop({
      reconcileOnce: async () => {
        running += 1;
        passes += 1;
        maxRunning = Math.max(maxRunning, running);
        await Bun.sleep(40); // a slow pass (order book + square-off)
        running -= 1;
        return "ok";
      },
      intervalMs: 60_000,
      onError: () => {},
    });
    loop.start();
    loop.kick(); // the first reconnect starts a pass
    for (let i = 0; i < 20; i++) {
      loop.kick(); // LTP + order-update reconnects while it runs
      await Bun.sleep(1);
    }
    await Bun.sleep(150);
    await loop.idle();
    loop.stop();
    expect(maxRunning).toBe(1);
    expect(passes).toBe(2);
  });
});
