// Wave 2 R2 — the listen-first boot and the bounded SIGTERM drain (src/server/lifecycle.ts), plus
// the small seams they rely on (ReconcilerLoop.idle / a stopped loop ignores kicks, the deferred
// instrument resolver).

import { describe, it, expect } from "bun:test";
import { FatalBootError, listenFirstBoot, makeShutdown, type DrainSteps } from "../../src/server/lifecycle.ts";
import { Logger } from "../../src/observability/logger.ts";
import { ReconcilerLoop } from "../../src/execution/reconcilerLoop.ts";
import { DeferredResolver } from "../../src/broker/deferredResolver.ts";
import { buildResolver } from "../../src/broker/instruments.ts";

const quiet = new Logger({ sink: { write: () => {} } });

describe("listenFirstBoot", () => {
  it("listens FIRST, recovers, and only then starts the worker", async () => {
    const steps: string[] = [];
    let release!: () => void;
    const gate = new Promise<void>((r) => (release = r));
    const boot = listenFirstBoot({
      listen: () => steps.push("listen"),
      recover: async () => {
        steps.push("recover:start");
        await gate;
        steps.push("recover:end");
      },
      startWorker: () => steps.push("worker"),
      log: quiet,
    });
    await Bun.sleep(5);
    // While recovery runs, the listener is up and the worker is not.
    expect(steps).toEqual(["listen", "recover:start"]);
    release();
    expect(await boot).toBe("ready");
    expect(steps).toEqual(["listen", "recover:start", "recover:end", "worker"]);
  });

  it("a non-fatal recovery error is logged and survived: the worker still starts", async () => {
    const steps: string[] = [];
    const out = await listenFirstBoot({
      listen: () => steps.push("listen"),
      recover: async () => {
        throw new Error("reconcile failed");
      },
      startWorker: () => steps.push("worker"),
      log: quiet,
    });
    expect(out).toBe("ready");
    expect(steps).toEqual(["listen", "worker"]);
  });

  it("a FATAL recovery error never starts the worker and hands over to onFatal (drain + exit 1)", async () => {
    const steps: string[] = [];
    const out = await listenFirstBoot({
      listen: () => steps.push("listen"),
      recover: async () => {
        throw new FatalBootError("instrument master: HTTP 503");
      },
      startWorker: () => steps.push("worker"),
      onFatal: (e) => void steps.push(`fatal:${e.message}`),
      log: quiet,
    });
    expect(out).toBe("fatal");
    expect(steps).toEqual(["listen", "fatal:instrument master: HTTP 503"]);
  });
});

describe("makeShutdown (the SIGTERM drain)", () => {
  function fakes(over: Partial<DrainSteps> = {}) {
    const steps: string[] = [];
    const exits: number[] = [];
    const d: DrainSteps = {
      worker: {
        stop: async () => {
          steps.push("worker.stop");
          await Bun.sleep(5);
          steps.push("worker.drained");
          return true;
        },
      },
      stopBackground: () => void steps.push("stopBackground"),
      backgroundIdle: async () => void steps.push("backgroundIdle"),
      stopFeeds: () => void steps.push("stopFeeds"),
      stopServer: async () => void steps.push("stopServer"),
      flush: async () => void steps.push("flush"),
      closeDb: () => void steps.push("closeDb"),
      exit: (c) => void exits.push(c),
      timeoutMs: 1000,
      log: quiet,
      ...over,
    };
    return { d, steps, exits };
  }

  it("drains in order — worker, background, feeds, server, flush, checkpoint+close — then exits 0", async () => {
    const { d, steps, exits } = fakes();
    await makeShutdown(d)("SIGTERM");
    expect(steps).toEqual(["worker.stop", "worker.drained", "stopBackground", "backgroundIdle", "stopFeeds", "stopServer", "flush", "closeDb"]);
    expect(exits).toEqual([0]);
  });

  it("is bounded: a worker that never drains is cut off at the deadline, the DB is still closed, exit 1", async () => {
    const { d, steps, exits } = fakes({ worker: { stop: () => new Promise<boolean>(() => {}) }, timeoutMs: 50 });
    const t0 = performance.now();
    await makeShutdown(d)("SIGTERM");
    expect(performance.now() - t0).toBeLessThan(1000);
    expect(steps).toContain("closeDb");
    expect(exits).toEqual([1]);
  });

  it("a second signal during the drain does not start a second drain", async () => {
    const { d, steps, exits } = fakes();
    const sd = makeShutdown(d);
    const a = sd("SIGTERM");
    const b = sd("SIGINT");
    await Promise.all([a, b]);
    expect(steps.filter((s) => s === "closeDb")).toHaveLength(1);
    expect(exits).toEqual([0]);
  });

  it("a failing step is logged, the rest still run, and the exit code says so; a fatal boot exits 1", async () => {
    const { d, steps, exits } = fakes({
      stopFeeds: () => {
        throw new Error("socket already closed");
      },
    });
    await makeShutdown(d)("SIGTERM");
    expect(steps).toContain("closeDb");
    expect(exits).toEqual([1]);
    const f = fakes();
    await makeShutdown(f.d)("boot_fatal", { failed: true });
    expect(f.exits).toEqual([1]);
  });
});

describe("ReconcilerLoop drain seams", () => {
  it("idle() waits for the pass in flight; a stopped loop ignores kicks", async () => {
    let runs = 0;
    let release!: () => void;
    const loop = new ReconcilerLoop({
      reconcileOnce: async () => {
        runs += 1;
        await new Promise<void>((r) => (release = r));
        return "ok";
      },
      intervalMs: 60_000,
      onError: () => {},
    });
    loop.kick();
    await Bun.sleep(1);
    let idle = false;
    const p = loop.idle().then(() => (idle = true));
    await Bun.sleep(5);
    expect(idle).toBe(false);
    release();
    await p;
    expect(idle).toBe(true);
    loop.stop();
    loop.kick();
    await Bun.sleep(5);
    expect(runs).toBe(1);
  });
});

describe("DeferredResolver", () => {
  it("throws until the master is supplied, then delegates every lookup", () => {
    const d = new DeferredResolver();
    expect(d.isReady()).toBe(false);
    expect(() => d.resolve("RELIANCE")).toThrow(/not loaded/);
    d.set(buildResolver([{ token: "2885", symbol: "RELIANCE-EQ", name: "RELIANCE", exch_seg: "NSE", tick_size: "5.000000" }]));
    expect(d.isReady()).toBe(true);
    expect(d.resolve("RELIANCE").symboltoken).toBe("2885");
    expect(d.byKey({ exchange: "NSE", token: "2885" }).underlying).toBe("RELIANCE");
  });
});
