// Test-infra — the SKIP-IDLE mode of the simulated clock (`sim-run --clock skip`, the default for
// the golden days): the same deterministic wall → sim mapping as src/sim/clock.ts, plus a shared
// "virtual wall" OFFSET that JUMPS forward whenever both processes are provably idle.
//
//   sim time = min(spec.simAt(real wall + offset), lease)      sim time only ever moves forward
//
// WHO: the driver (sim-run: angel-sim + tv-emulate + the scenarios) and the REAL core (a child process
// on the clock preload) share one small memory-mapped file (<run dir>/simclock.shm). The driver's
// SkipCoordinator is the ONLY writer of the offset. Every SimClock reads it on each now(), so both
// processes switch to the new time at the same instant (one aligned 8-byte store).
//
// WHEN IT JUMPS — only when nothing it can SEE is in flight, and only up to the EARLIEST pending timer
// of either process, so no timer ever fires early and none is skipped (each fires at its due sim
// time). "Nothing in flight" is what the instrumented operations below report; an async operation
// they do not cover (an untracked native callback) is caught only by the two settle turns:
//   • the driver: no tracked request in flight (its dashboard/webhook fetches, response bodies read
//     inside), no hold (boot, a core (re)start or stop), and its activity counter stable across two
//     event-loop turns;
//   • the core (src/sim/clockPreload.ts → installSkipAgent): no fetch / response body / inbound HTTP
//     request / WebSocket handshake / child process / fs-promise / Bun.write in flight, and it has
//     published "idle at activity N" (after two setImmediate turns with no new activity) with N still
//     current — checked as a seqlock (seq read before and after);
//   • the sockets: every WebSocket message angel-sim sent has been received by the core and vice
//     versa (counted at both ends). A message the fault proxy dropped is forgiven after LOSS_WALL_MS
//     of wall time (time flows at the spec speed meanwhile, exactly as in the old mode).
// While anything is in flight the offset is frozen, so time flows at the spec speed. The world builds
// the skip clock's spec at ONE speed (the focus speed, 10× by default) all day: idle stretches are
// jumped anyway, so the warp speed would only ever apply while something is in flight, where a
// slower clock gives every sim-scaled timeout more wall time (a 5 s REST read = 500 ms, not 50 ms).
//
// STALLS FREEZE TIME (the LEASE). A process the OS does not schedule for a while (a loaded VM, GC)
// must not see sim time race ahead without it: a 150 ms stall at 100× was 15 s of sim time — no
// ticks → ltp_no_ticks, or a REST read past its 5 s timeout. So every clock is clamped to a LEASE
// (sim = min(mapping, lease)) that only the driver extends, ~LEASE_AHEAD_WALL_MS of wall time ahead,
// on a 2 ms tick, and ONLY while the core's heartbeat (every 5 ms) is fresh. If the driver stalls,
// its tick stops; if the core stalls, its heartbeat goes stale: either way time freezes within
// ~LEASE_AHEAD_WALL_MS, and resumes FROM where it froze (the offset is re-based, no catch-up jump).
//
// HOW THE PROCESSES TALK: the shared file (state) and SIGUSR2 (wake-ups: the core → the driver
// "I am idle", the driver → the core "the offset jumped: re-arm your timers"). A jump re-arms every
// pending SimClock timer in both processes (SimClock.rearmAll); a timer now due fires on setImmediate.
//
// SAFETY: as for the whole sim clock — the preload's guard (src/sim/guard.ts) has already proven the
// core points at a loopback angel-sim before this runs. Production never loads this file.

import { existsSync, statSync, writeFileSync } from "node:fs";
import { createRequire } from "node:module";
import type { SimClock } from "./clock.ts";

/** Float64 slots of the shared file. Each has ONE writer (noted). */
export const SLOT = {
  /** Virtual-wall offset, ms (driver). */
  OFFSET: 0,
  /** Jumps so far (driver). */
  JUMPS: 1,
  /** Core activity counter (core). */
  CORE_SEQ: 2,
  /** The activity counter at the core's last idle confirmation (core). */
  CORE_IDLE_SEQ: 3,
  /** Operations in flight in the core (core). */
  CORE_BUSY: 4,
  /** Sim ms of the core's earliest pending timer, Infinity if none (core). */
  CORE_NEXT_DUE: 5,
  /** WebSocket messages angel-sim sent to the core (driver) / the core received (core). */
  WS_TO_CORE_SENT: 6,
  WS_TO_CORE_RECV: 7,
  /** WebSocket messages the core sent (core) / angel-sim received (driver). */
  WS_FROM_CORE_SENT: 8,
  WS_FROM_CORE_RECV: 9,
  /** The core's pid once its SIGUSR2 handler is installed, 0 otherwise (core; the driver zeroes it on exit). */
  CORE_PID: 10,
  /** The driver's pid (driver). */
  DRIVER_PID: 11,
  /** Sim ms skipped by jumps (driver). */
  SKIPPED_MS: 12,
  /** The highest sim time any clock may report (driver); Infinity = no lease yet. */
  LEASE: 13,
  /** The core's heartbeat: real wall epoch ms of its last sign of life, 0 before it starts (core). */
  CORE_BEAT: 14,
} as const;
export const SLOTS = 16;
const BYTES = SLOTS * 8;

/** A dropped WebSocket message is forgiven after this much wall time. */
export const LOSS_WALL_MS = 50;
/** The core's heartbeat period (wall ms). */
export const BEAT_MS = 5;
/** A core heartbeat older than this (wall ms) means the core is stalled: the lease stops growing. */
export const BEAT_STALE_MS = 25;
/** The driver re-grants the lease this often (wall ms)… */
export const LEASE_TICK_MS = 2;
/** …this far ahead (wall ms at the speed in force). */
export const LEASE_AHEAD_WALL_MS = 20;
/**
 * A core whose heartbeat stays stale this long (wall ms) is not "slow", it is STALLED (a deadlock,
 * an endless loop): the run fails with "core stalled" instead of freezing the sim time forever.
 */
export const STALL_FAIL_WALL_MS = 10_000;
/** Jump to just past the due time, so float rounding can never leave the due timer "early". */
const EPS_SIM_MS = 0.001;

/** The shared state file, memory-mapped (MAP_SHARED). */
export class SkipShm {
  readonly f: Float64Array;
  constructor(
    readonly path: string,
    create: boolean,
  ) {
    if (create) writeFileSync(path, Buffer.alloc(BYTES), { mode: 0o600 });
    else if (!existsSync(path) || statSync(path).size !== BYTES) throw new Error(`sim clock: ${path} is not a skip-clock state file`);
    const buf = Bun.mmap(path, { shared: true });
    this.f = new Float64Array(buf.buffer, buf.byteOffset, SLOTS);
    if (create) {
      this.f[SLOT.CORE_NEXT_DUE] = Infinity;
      this.f[SLOT.DRIVER_PID] = process.pid;
      this.f[SLOT.LEASE] = Infinity;
    }
  }
  offset(): number {
    return this.f[SLOT.OFFSET]!;
  }
  lease(): number {
    return this.f[SLOT.LEASE]!;
  }
  /** The SimClock skip source: the shared offset and lease. */
  source(): { offset: () => number; lease: () => number } {
    return { offset: () => this.offset(), lease: () => this.lease() };
  }
}

/** True if `pid` names a live process we may signal. */
function signal(pid: number): boolean {
  if (!(pid > 0)) return false;
  try {
    process.kill(pid, "SIGUSR2");
    return true;
  } catch {
    return false;
  }
}

type AnyFn = (...a: never[]) => unknown;

// ── the core side ───────────────────────────────────────────────────────────────────────────

/**
 * Track the core's in-flight work and idleness in the shared file (the clock preload calls this,
 * after installSimClock). Wraps fetch, Response/Request body reads, Bun.serve's handler, the `ws`
 * client (handshakes, sends, received messages), Bun.spawn, Bun.write and node:fs/promises.
 */
export function installSkipAgent(clock: SimClock, shm: SkipShm, real: { setInterval: typeof setInterval }): void {
  const f = shm.f;
  const realSetImmediate = globalThis.setImmediate;
  let seq = f[SLOT.CORE_SEQ]!; // a restarted core continues the counters
  let busy = 0;
  let checkQueued = false;
  let idleSaid = false;
  f[SLOT.CORE_BUSY] = 0;

  const beat = (): void => {
    f[SLOT.CORE_BEAT] = clock.wallNow();
  };
  const activity = (): void => {
    seq += 1;
    f[SLOT.CORE_SEQ] = seq;
    idleSaid = false;
    beat();
    queueCheck();
  };
  const begin = (): void => {
    busy += 1;
    f[SLOT.CORE_BUSY] = busy;
    activity();
  };
  const end = (): void => {
    busy = Math.max(0, busy - 1);
    f[SLOT.CORE_BUSY] = busy;
    activity();
  };
  // Idle = no new activity across TWO setImmediate turns with nothing in flight: every microtask and
  // every immediate the last activity queued has run by then.
  function queueCheck(): void {
    if (checkQueued) return;
    checkQueued = true;
    const at = seq;
    realSetImmediate(() =>
      realSetImmediate(() => {
        checkQueued = false;
        if (seq !== at) return queueCheck();
        if (busy !== 0) return;
        f[SLOT.CORE_NEXT_DUE] = clock.nextDue();
        f[SLOT.CORE_IDLE_SEQ] = seq;
        if (!idleSaid) {
          idleSaid = true;
          signal(f[SLOT.DRIVER_PID]!);
        }
      }),
    );
  }
  const track = <T>(run: () => T): T => {
    begin();
    let r: T;
    try {
      r = run();
    } catch (e) {
      end();
      throw e;
    }
    if (r && typeof (r as { then?: unknown }).then === "function") {
      return (r as unknown as Promise<unknown>).then(
        (v) => {
          end();
          return v;
        },
        (e) => {
          end();
          throw e;
        },
      ) as T;
    }
    end();
    return r;
  };
  const wrapMethod = (obj: Record<string, unknown>, name: string): void => {
    const orig = obj[name];
    if (typeof orig !== "function") return;
    const wrapped = function (this: unknown, ...a: unknown[]) {
      return track(() => (orig as (...x: unknown[]) => unknown).apply(this, a));
    };
    try {
      obj[name] = wrapped;
    } catch {
      try {
        Object.defineProperty(obj, name, { value: wrapped, configurable: true, writable: true });
      } catch {
        /* not patchable: the settle turns still cover it */
      }
    }
  };

  // timers: a fire is activity (before its callback runs), and so is arming one — the idle
  // publication (with its nextDue) is then redone before any jump can be decided on it
  clock.onFire = activity;
  clock.onArm = activity;

  // outbound HTTP (angel-sim REST, the scrip master) and every body read
  const realFetch = globalThis.fetch;
  globalThis.fetch = Object.assign(function (this: unknown, ...a: Parameters<typeof fetch>) {
    return track(() => realFetch.apply(this, a));
  }, realFetch) as typeof fetch;
  for (const proto of [Response.prototype, Request.prototype] as unknown as Record<string, unknown>[]) {
    for (const m of ["text", "json", "arrayBuffer", "bytes", "blob", "formData"]) wrapMethod(proto, m);
  }

  // inbound HTTP (the dashboard API, webhooks)
  const bun = Bun as unknown as Record<string, unknown>;
  const realServe = bun.serve as (o: Record<string, unknown>) => unknown;
  bun.serve = function (this: unknown, o: Record<string, unknown>) {
    const h = o?.fetch as AnyFn | undefined;
    if (typeof h !== "function") return realServe.call(Bun, o);
    return realServe.call(Bun, {
      ...o,
      fetch(this: unknown, ...a: unknown[]) {
        return track(() => (h as (...x: unknown[]) => unknown).apply(this, a));
      },
    });
  };

  // child processes (in flight until they exit), async file I/O
  const realSpawn = bun.spawn as (...a: unknown[]) => { exited: Promise<number> };
  bun.spawn = function (this: unknown, ...a: unknown[]) {
    begin();
    let p: { exited: Promise<number> };
    try {
      p = realSpawn.apply(Bun, a);
    } catch (e) {
      end();
      throw e;
    }
    p.exited.then(end, end);
    return p;
  };
  wrapMethod(bun, "write");
  const req = createRequire(import.meta.url);
  const fsp = req("node:fs/promises") as Record<string, unknown>;
  for (const k of Object.keys(fsp)) if (typeof fsp[k] === "function" && k !== "constants") wrapMethod(fsp, k);

  // the `ws` client: a handshake is in flight from construction to open / error / close; every data
  // message received and sent is counted for the driver's in-transit check.
  const WS = req("ws") as { prototype: Record<string, unknown> };
  const connecting = new WeakSet<object>();
  Object.defineProperty(WS.prototype, "_readyState", {
    configurable: true,
    get() {
      return undefined;
    },
    set(this: object, v: unknown) {
      Object.defineProperty(this, "_readyState", { value: v, writable: true, configurable: true, enumerable: true });
      if (v === 0) {
        connecting.add(this);
        begin();
      }
    },
  });
  const realEmit = WS.prototype.emit as (this: unknown, ev: string, ...a: unknown[]) => boolean;
  WS.prototype.emit = function (this: object, ev: string, ...a: unknown[]) {
    if (connecting.has(this) && (ev === "open" || ev === "error" || ev === "close" || ev === "unexpected-response")) {
      connecting.delete(this);
      end();
    }
    if (ev !== "message") return realEmit.call(this, ev, ...a);
    try {
      return realEmit.call(this, ev, ...a);
    } finally {
      f[SLOT.WS_TO_CORE_RECV] = f[SLOT.WS_TO_CORE_RECV]! + 1;
      activity();
    }
  };
  const realSend = WS.prototype.send as (this: { readyState?: number }, ...a: unknown[]) => unknown;
  WS.prototype.send = function (this: { readyState?: number }, ...a: unknown[]) {
    if (this.readyState === 1) {
      f[SLOT.WS_FROM_CORE_SENT] = f[SLOT.WS_FROM_CORE_SENT]! + 1;
      activity();
    }
    return realSend.apply(this, a);
  };

  // the driver's "the offset jumped": re-arm every timer against the new mapping
  process.on("SIGUSR2", () => {
    clock.rearmAll();
    queueCheck();
  });
  // the heartbeat (a REAL interval: the sim clock's would freeze with the time it guards)
  const hb = real.setInterval(beat, BEAT_MS);
  (hb as { unref?: () => void }).unref?.();
  f[SLOT.CORE_PID] = process.pid;
  activity();
}

// ── the driver side ─────────────────────────────────────────────────────────────────────────

/**
 * The driver's SIGUSR2 listener is installed ONCE and never removed: SIGUSR2's default action
 * terminates the process, and a core draining after its coordinator stopped may still signal.
 */
const activeCoordinators = new Set<SkipCoordinator>();
let driverSignalInstalled = false;
function ensureDriverSignal(): void {
  if (driverSignalInstalled) return;
  driverSignalInstalled = true;
  process.on("SIGUSR2", () => {
    for (const c of activeCoordinators) c.wake();
  });
}

export interface SkipStats {
  jumps: number;
  skippedSimMs: number;
  forgivenFrames: number;
  /** Stalls during which the lease froze the time, and the sim time they would have lost. */
  freezes: number;
  frozenSimMs: number;
}

/**
 * The driver's half: tracks the driver's own in-flight work, decides when both processes are idle,
 * and jumps the shared offset to the earliest pending timer. One per SimWorld.
 */
export class SkipCoordinator {
  private readonly holds = new Set<string>();
  private busy = 0;
  private seq = 0;
  private seenSeq = -1;
  private queued = false;
  private stopped = true;
  private coreDown = true;
  private base = { to: 0, from: 0 };
  private transitSince: number | null = null;
  private recheck: ReturnType<typeof setTimeout> | null = null;
  private poll: ReturnType<typeof setInterval> | null = null;
  private forgiven = 0;
  private freezes = 0;
  private frozenSimMs = 0;
  private lastGrantReal: number | null = null;
  private lastExtendReal: number | null = null;
  private rebasedLastTick = false;
  /** Set once the core has been stalled past the cap: the run must fail with this reason. */
  fatal: string | null = null;
  /** Called once with `fatal` (SimWorld rejects its `fatal` promise: the runner aborts the day). */
  onFatal: ((reason: string) => void) | null = null;
  private readonly stallFailMs: number;

  constructor(
    readonly shm: SkipShm,
    readonly clock: SimClock,
    opts: { stallFailMs?: number } = {},
  ) {
    this.stallFailMs = opts.stallFailMs ?? STALL_FAIL_WALL_MS;
  }

  get f(): Float64Array {
    return this.shm.f;
  }

  start(): void {
    if (!this.stopped) return;
    this.stopped = false;
    this.clock.onFire = () => this.activity();
    this.clock.onArm = () => this.activity();
    ensureDriverSignal();
    activeCoordinators.add(this);
    this.grantLease();
    // The lease tick; also a safety net for evaluations (every state change already queues one).
    this.poll = setInterval(() => {
      this.grantLease();
      this.queue();
    }, LEASE_TICK_MS);
    (this.poll as { unref?: () => void }).unref?.();
  }

  stop(): void {
    this.stopped = true;
    this.clock.onFire = null;
    this.clock.onArm = null;
    activeCoordinators.delete(this);
    if (this.poll) clearInterval(this.poll);
    if (this.recheck) clearTimeout(this.recheck);
    this.poll = this.recheck = null;
  }

  stats(): SkipStats {
    return {
      jumps: this.f[SLOT.JUMPS]!,
      skippedSimMs: Math.round(this.f[SLOT.SKIPPED_MS]!),
      forgivenFrames: this.forgiven,
      freezes: this.freezes,
      frozenSimMs: Math.round(this.frozenSimMs),
    };
  }

  /**
   * Extend the lease — unless the core is stalled (stale heartbeat). If the time was frozen at the
   * lease (this driver or the core stalled), first re-base the offset so the mapping resumes FROM
   * the lease: a stall never turns into a burst of sim time.
   */
  grantLease(): void {
    if (this.stopped) return;
    const f = this.f;
    const real = this.clock.wallNow();
    const sinceLast = this.lastGrantReal === null ? 0 : real - this.lastGrantReal;
    this.lastGrantReal = real;
    this.lastExtendReal ??= real;
    const beat = f[SLOT.CORE_BEAT]!;
    if (!this.coreDown && beat > 0 && real - beat > BEAT_STALE_MS) {
      // the core is stalled: freeze — but not forever (checkFrozen fails the run past the cap)
      this.checkFrozen(real, `core stalled: no heartbeat for ${((real - beat) / 1000).toFixed(1)} s of wall time`);
      return;
    }
    const lease = f[SLOT.LEASE]!;
    const mapped = this.clock.simAt(real + f[SLOT.OFFSET]!);
    if (mapped > lease) {
      if (this.rebasedLastTick && sinceLast <= LEASE_AHEAD_WALL_MS) {
        // the normal flow since the re-base tick (one on-time tick): extend below, a small step FORWARD
      } else {
        // the time was frozen at the lease (this driver or the core stalled): re-base the offset so the
        // mapping resumes FROM the lease — never a catch-up burst. NOT extended on this tick: a reader
        // holding the OLD offset with a NEW lease would see time ahead of the re-based mapping, then
        // step back. The next on-time tick extends it.
        this.freezes += 1;
        this.frozenSimMs += mapped - lease;
        f[SLOT.OFFSET] = this.clock.specWallAt(lease) - real;
        this.rebasedLastTick = true;
        this.checkFrozen(real, "the sim clock froze: the lease was not extended");
        return;
      }
    }
    this.rebasedLastTick = false;
    this.lastExtendReal = real;
    const now = this.clock.simAt(real + f[SLOT.OFFSET]!);
    f[SLOT.LEASE] = now + LEASE_AHEAD_WALL_MS * this.clock.speedAt(now);
  }

  /** Fail the run once the lease has gone unextended past the cap (a stalled core, or a bug: never a hang). */
  private checkFrozen(real: number, why: string): void {
    if (this.fatal !== null || this.lastExtendReal === null || real - this.lastExtendReal <= this.stallFailMs) return;
    const ist = new Date(this.clock.now() + 5.5 * 3_600_000).toISOString().slice(11, 19);
    this.fatal = `${why} (frozen ${((real - this.lastExtendReal) / 1000).toFixed(1)} s, sim ${ist} IST)`;
    this.onFatal?.(this.fatal);
  }

  /** No jumps while any hold is set (boot, a core start / stop). */
  hold(reason: string): void {
    this.holds.add(reason);
  }

  release(reason: string): void {
    this.holds.delete(reason);
    this.activity();
  }

  /** The core is (re)starting: its old state is void until the new one registers. */
  coreStarting(): void {
    this.hold("core-start");
    this.markCoreDown();
    this.coreDown = false;
  }

  coreReady(): void {
    this.release("core-start");
  }

  /** The core exited (killed, stopped, crashed): ignore its stale state; re-baseline the sockets. */
  coreExited(): void {
    this.markCoreDown();
    this.activity();
  }

  private markCoreDown(): void {
    const f = this.f;
    this.coreDown = true;
    f[SLOT.CORE_PID] = 0;
    f[SLOT.CORE_BEAT] = 0; // a starting core is not "stalled" until its agent has beaten once
    f[SLOT.CORE_BUSY] = 0;
    f[SLOT.CORE_NEXT_DUE] = Infinity;
    this.base = { to: f[SLOT.WS_TO_CORE_SENT]! - f[SLOT.WS_TO_CORE_RECV]!, from: f[SLOT.WS_FROM_CORE_SENT]! - f[SLOT.WS_FROM_CORE_RECV]! };
  }

  activity(): void {
    this.seq += 1;
    this.queue();
  }

  /** The core said "idle" (SIGUSR2): re-evaluate. */
  wake(): void {
    this.queue();
  }

  /** Count a driver operation in flight for the life of `p`. */
  track<T>(p: Promise<T>): Promise<T> {
    this.busy += 1;
    this.activity();
    const done = (): void => {
      this.busy -= 1;
      this.activity();
    };
    p.then(done, done);
    return p;
  }

  /** A fetch whose response body is read INSIDE the tracked region (so no read is ever in flight untracked). */
  fetch = (input: string | URL | Request, init?: RequestInit): Promise<Response> =>
    this.track(
      (async () => {
        const r = await fetch(input, init);
        const body = await r.arrayBuffer();
        const empty = r.status === 204 || r.status === 205 || r.status === 304;
        return new Response(empty ? null : body, { status: r.status, statusText: r.statusText, headers: r.headers });
      })(),
    );

  /** angel-sim's socket counters. */
  readonly ws = {
    sentToCore: (): void => {
      this.f[SLOT.WS_TO_CORE_SENT] = this.f[SLOT.WS_TO_CORE_SENT]! + 1;
      this.activity();
    },
    receivedFromCore: (): void => {
      this.f[SLOT.WS_FROM_CORE_RECV] = this.f[SLOT.WS_FROM_CORE_RECV]! + 1;
      this.activity();
    },
  };

  private queue(): void {
    if (this.queued || this.stopped) return;
    this.queued = true;
    setImmediate(() => {
      this.queued = false;
      this.evaluate();
    });
  }

  /** True while a socket message is in flight (a dropped one is forgiven after LOSS_WALL_MS). */
  private inTransit(): boolean {
    const f = this.f;
    let to = f[SLOT.WS_TO_CORE_SENT]! - f[SLOT.WS_TO_CORE_RECV]! - this.base.to;
    let from = f[SLOT.WS_FROM_CORE_SENT]! - f[SLOT.WS_FROM_CORE_RECV]! - this.base.from;
    if (to < 0) {
      this.base.to += to;
      to = 0;
    }
    if (from < 0) {
      this.base.from += from;
      from = 0;
    }
    if (to === 0 && from === 0) {
      this.transitSince = null;
      return false;
    }
    const now = performance.now();
    this.transitSince ??= now;
    if (now - this.transitSince < LOSS_WALL_MS) {
      if (!this.recheck) {
        this.recheck = setTimeout(() => {
          this.recheck = null;
          this.queue();
        }, LOSS_WALL_MS);
        (this.recheck as { unref?: () => void }).unref?.();
      }
      return true;
    }
    this.base.to += to;
    this.base.from += from;
    this.forgiven += to + from;
    this.transitSince = null;
    return false;
  }

  private evaluate(): void {
    if (this.stopped || this.holds.size > 0 || this.busy > 0) return;
    // the driver's own activity must be stable across one more turn (its immediates have run)
    if (this.seq !== this.seenSeq) {
      this.seenSeq = this.seq;
      this.queue();
      return;
    }
    const f = this.f;
    let coreNext = Infinity;
    if (!this.coreDown) {
      const s1 = f[SLOT.CORE_SEQ]!;
      const busy = f[SLOT.CORE_BUSY]!;
      const idle = f[SLOT.CORE_IDLE_SEQ]!;
      const next = f[SLOT.CORE_NEXT_DUE]!;
      const pid = f[SLOT.CORE_PID]!;
      if (f[SLOT.CORE_SEQ]! !== s1 || idle !== s1 || busy !== 0 || !(pid > 0)) return; // the core signals when idle
      coreNext = next;
    }
    if (this.inTransit()) return;
    const now = this.clock.now();
    const target = Math.min(coreNext, this.clock.nextDue());
    if (!Number.isFinite(target) || target <= now) return; // nothing pending, or due already (it fires on its own)
    this.jump(target + EPS_SIM_MS, now);
  }

  private jump(to: number, now: number): void {
    const f = this.f;
    if (!(to > now)) return;
    // the lease first, then the offset: a reader in between still sees time move forward only
    f[SLOT.LEASE] = to + LEASE_AHEAD_WALL_MS * this.clock.speedAt(to);
    f[SLOT.OFFSET] = this.clock.specWallAt(to) - this.clock.wallNow();
    f[SLOT.JUMPS] = f[SLOT.JUMPS]! + 1;
    f[SLOT.SKIPPED_MS] = f[SLOT.SKIPPED_MS]! + (to - now);
    this.clock.rearmAll();
    if (!this.coreDown) signal(f[SLOT.CORE_PID]!);
  }
}
