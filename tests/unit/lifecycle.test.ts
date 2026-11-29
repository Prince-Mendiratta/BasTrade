// Wave 2 R2 — the listen-first boot and the bounded SIGTERM drain (src/server/lifecycle.ts), plus
// the small seams they rely on (ReconcilerLoop.idle / a stopped loop ignores kicks, the deferred
// instrument resolver).

import { describe, it, expect } from "bun:test";
import { FatalBootError, listenFirstBoot, makeShutdown, runRecovery, coreServeOptions, type DrainSteps, type RecoverySteps } from "../../src/server/lifecycle.ts";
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

  it("review L1 — an UNEXPECTED throw out of recovery is fatal: the worker never starts with the safety steps skipped", async () => {
    const steps: string[] = [];
    const out = await listenFirstBoot({
      listen: () => steps.push("listen"),
      recover: async () => {
        throw new Error("reconcile failed");
      },
      startWorker: () => steps.push("worker"),
      onFatal: () => void steps.push("fatal"),
      log: quiet,
    });
    expect(out).toBe("fatal");
    expect(steps).toEqual(["listen", "fatal"]);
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

// ── Wave 2 R2 review: M2 (a silent hung boot), L1 + L2 (recovery safety), L3 (body cap at the socket) ──


describe("listenFirstBoot — readiness watchdog + shutdown during boot (review M2, L2)", () => {
  it("raises onNotReady once when the worker has not started N ms after the listener", async () => {
    const notReady: number[] = [];
    let release!: () => void;
    const gate = new Promise<void>((r) => (release = r));
    const boot = listenFirstBoot({
      listen: () => {},
      recover: () => gate,
      startWorker: () => {},
      notReadyAfterMs: 30,
      onNotReady: (ms) => void notReady.push(ms),
      log: quiet,
    });
    await Bun.sleep(80);
    expect(notReady).toHaveLength(1);
    release();
    await boot;
    expect(notReady).toHaveLength(1);
  });

  it("a fast boot never raises it", async () => {
    const notReady: number[] = [];
    await listenFirstBoot({ listen: () => {}, recover: async () => {}, startWorker: () => {}, notReadyAfterMs: 30, onNotReady: (ms) => void notReady.push(ms), log: quiet });
    await Bun.sleep(60);
    expect(notReady).toEqual([]);
  });

  it("a shutdown that began during recovery: the worker is NOT started", async () => {
    let shutting = false;
    const steps: string[] = [];
    const out = await listenFirstBoot({
      listen: () => {},
      recover: async () => {
        shutting = true;
      },
      startWorker: () => void steps.push("worker"),
      shuttingDown: () => shutting,
      log: quiet,
    });
    expect(out).toBe("aborted");
    expect(steps).toEqual([]);
  });
});

describe("runRecovery (review L1, L2)", () => {
  function steps(over: Partial<RecoverySteps> = {}) {
    const ran: string[] = [];
    const s: RecoverySteps = {
      loadInstruments: async () => void ran.push("instruments"),
      optional: [
        { name: "recorders", run: () => void ran.push("recorders") },
        { name: "maintenance", run: () => void ran.push("maintenance") },
      ],
      bootPass: async () => void ran.push("bootPass"),
      feeds: [{ name: "ltpFeed", run: () => void ran.push("ltpFeed") }],
      mandatory: [
        { name: "poller", run: () => void ran.push("poller") },
        { name: "reconcilerLoop", run: () => void ran.push("loop") },
      ],
      shuttingDown: () => false,
      log: quiet,
      ...over,
    };
    return { s, ran };
  }

  it("runs instruments → optional → boot supervisor pass → feeds → poller + supervisor loop", async () => {
    const { s, ran } = steps();
    expect(await runRecovery(s)).toBe("done");
    expect(ran).toEqual(["instruments", "recorders", "maintenance", "bootPass", "ltpFeed", "poller", "loop"]);
  });

  it("an optional step that throws is logged and skipped — the safety steps still run (L1)", async () => {
    const { s, ran } = steps({
      optional: [
        {
          name: "recorders",
          run: () => {
            throw new Error("disk full");
          },
        },
      ],
      feeds: [
        {
          name: "ltpFeed",
          run: () => {
            throw new Error("ws refused");
          },
        },
      ],
    });
    expect(await runRecovery(s)).toBe("done");
    expect(ran).toEqual(["instruments", "bootPass", "poller", "loop"]);
  });

  it("a safety step that throws is FATAL (the worker must not start unsupervised)", async () => {
    for (const bad of ["bootPass", "poller", "reconcilerLoop"] as const) {
      const { s } = steps(
        bad === "bootPass"
          ? { bootPass: async () => { throw new Error("boom"); } }
          : {
              mandatory: [
                {
                  name: bad,
                  run: () => {
                    throw new Error("boom");
                  },
                },
              ],
            },
      );
      await expect(runRecovery(s)).rejects.toBeInstanceOf(FatalBootError);
    }
    const { s } = steps({ loadInstruments: async () => { throw new Error("no master"); } });
    await expect(runRecovery(s)).rejects.toBeInstanceOf(FatalBootError);
  });

  it("a shutdown that begins during the boot pass skips the feeds, the poller and the loop (L2)", async () => {
    let shutting = false;
    const { s, ran } = steps({
      bootPass: async () => {
        ran.push("bootPass");
        shutting = true;
      },
      shuttingDown: () => shutting,
    });
    expect(await runRecovery(s)).toBe("aborted");
    expect(ran).toEqual(["instruments", "recorders", "maintenance", "bootPass"]);
  });
});

describe("ReconcilerLoop after stop() (review L2)", () => {
  it("start() and runOnce() are refused once the drain has stopped the loop", async () => {
    let runs = 0;
    const loop = new ReconcilerLoop({ reconcileOnce: async () => void (runs += 1), intervalMs: 5, onError: () => {} });
    loop.stop();
    loop.start();
    await loop.runOnce();
    await Bun.sleep(30);
    expect(runs).toBe(0);
  });
});

describe("coreServeOptions (review L3)", () => {
  it("the socket refuses a huge streamed body without buffering it (413), small bodies pass", async () => {
    let handled = 0;
    const server = Bun.serve({
      port: 0,
      hostname: "127.0.0.1",
      ...coreServeOptions(16 * 1024),
      fetch: async (req) => {
        handled += 1;
        await req.text();
        return new Response("ok");
      },
    });
    try {
      const url = `http://127.0.0.1:${server.port}/webhook`;
      const stream = new ReadableStream<Uint8Array>({
        start(c) {
          for (let i = 0; i < 64; i += 1) c.enqueue(new Uint8Array(64 * 1024));
          c.close();
        },
      });
      const big = await fetch(url, { method: "POST", body: stream });
      expect(big.status).toBe(413);
      const small = await fetch(url, { method: "POST", body: "{}" });
      expect(small.status).toBe(200);
      expect(coreServeOptions(16 * 1024).maxRequestBodySize).toBeGreaterThanOrEqual(16 * 1024);
      expect(handled).toBeGreaterThanOrEqual(1);
    } finally {
      server.stop(true);
    }
  });
});
