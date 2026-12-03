// Wave 2 T1 — the SIMULATED CLOCK for off-hours practice sessions.
//
// One deterministic wall → sim mapping that EVERY sim process computes independently from the same
// spec (env SIM_CLOCK, JSON): the angel-sim exchange, the sim-run driver, and the real core (through
// src/sim/clockPreload.ts). No clock server and no IPC: two processes on one machine agree to within
// the OS clock's jitter, and a core RESTARTED mid-run picks the day up exactly where it is.
//
//   spec = { wallEpochMs, segments: [{ at: simMs, speed }, …] }
//   At wall time `wallEpochMs` the sim time is segments[0].at. Segment i runs at `speed` (sim ms per
//   wall ms) until sim time segments[i+1].at. Before the epoch the first speed extrapolates.
//
// Piecewise speeds let a "full day" take minutes: focus windows (where alerts, fills and faults
// happen) run at the base speed (10× by default) and the idle stretches between them at a warp
// speed. Time never JUMPS, so every rate-based check in the core (feed staleness, watchdogs,
// supervisor cadence, alert age) keeps working; a timer armed in one segment that fires in another
// is placed exactly by inverting the mapping.
//
// SKIP-IDLE MODE (src/sim/skipClock.ts, `sim-run --clock skip`): an optional shared OFFSET is added
// to the wall clock before the mapping, and the result is clamped to a shared LEASE
// (sim = min(simAt(wall + offset), lease)). The driver JUMPS the offset forward, only when both
// processes are idle and only up to the earliest pending timer, then every pending timer is re-armed
// (rearmAll). The lease freezes the time while a process stalls. Without a skip source there is no
// offset and no lease, and nothing above changes.
//
// installSimClock() makes the CURRENT PROCESS live in sim time — Date, performance.now/timeOrigin,
// setTimeout/setInterval (+ clear*), Bun.sleep and AbortSignal.timeout — so the production core runs
// UNMODIFIED. It is only ever called by the preload, after src/sim/guard.ts has proven the process
// is pointed at a loopback angel-sim (never Angel, never production).

export interface ClockSegment {
  /** Sim epoch ms at which this segment starts. */
  at: number;
  /** Sim ms per wall ms (> 0). */
  speed: number;
}

export interface ClockSpec {
  /** Wall epoch ms at which the sim time is segments[0].at. */
  wallEpochMs: number;
  segments: ClockSegment[];
}

/** The host's real time sources (a fake in unit tests). `now` is wall epoch ms (fractional ok). */
export interface RealTime {
  now: () => number;
  setTimeout: (fn: () => void, ms: number) => ReturnType<typeof setTimeout>;
  clearTimeout: (h: ReturnType<typeof setTimeout>) => void;
  /** Skip mode only: fire a timer that is already due on the next turn (setTimeout(0) costs ~1 ms in Bun). */
  setImmediate?: (fn: () => void) => unknown;
  clearImmediate?: (h: unknown) => void;
}

/** Skip-idle mode: where the shared virtual-wall offset and lease come from (src/sim/skipClock.ts). */
export interface SkipSource {
  /** Wall ms added before the mapping (jumps forward; re-based after a stall). */
  offset: () => number;
  /** The highest sim time this clock may report (time freezes there while a process stalls). */
  lease?: () => number;
}

const MAX_TIMER_MS = 2_147_483_647;

/** Parse + validate a SIM_CLOCK value. Throws with a reason on anything malformed. */
export function parseClockSpec(raw: string): ClockSpec {
  let v: unknown;
  try {
    v = JSON.parse(raw);
  } catch {
    throw new Error("SIM_CLOCK is not valid JSON");
  }
  const o = v as Partial<ClockSpec> | null;
  if (!o || typeof o !== "object" || !Number.isFinite(o.wallEpochMs)) throw new Error("SIM_CLOCK.wallEpochMs must be a number");
  if (!Array.isArray(o.segments) || o.segments.length === 0) throw new Error("SIM_CLOCK.segments must be a non-empty array");
  let prev = -Infinity;
  const segments: ClockSegment[] = [];
  for (const s of o.segments as unknown[]) {
    const seg = s as Partial<ClockSegment> | null;
    if (!seg || !Number.isFinite(seg.at) || !Number.isFinite(seg.speed) || (seg.speed as number) <= 0) {
      throw new Error("SIM_CLOCK segment needs a finite `at` and a speed > 0");
    }
    if ((seg.at as number) <= prev) throw new Error("SIM_CLOCK segments must be in increasing `at` order");
    prev = seg.at as number;
    segments.push({ at: seg.at as number, speed: seg.speed as number });
  }
  return { wallEpochMs: o.wallEpochMs as number, segments };
}

const defaultReal = (): RealTime => {
  const perf = performance;
  const origin = perf.timeOrigin;
  const now = perf.now.bind(perf);
  const st = globalThis.setTimeout;
  const ct = globalThis.clearTimeout;
  const si = globalThis.setImmediate;
  const ci = globalThis.clearImmediate;
  return {
    now: () => origin + now(),
    setTimeout: (fn, ms) => st(fn, ms),
    clearTimeout: (h) => ct(h),
    setImmediate: (fn) => si(fn),
    clearImmediate: (h) => ci(h as ReturnType<typeof setImmediate>),
  };
};

/**
 * A sim-time timer handle (setTimeout and setInterval both return one; clearTimeout / clearInterval
 * both accept it). It re-arms itself when the OS timer wakes a hair early, so a sim timer NEVER fires
 * before its sim due time (at 50× one wall ms early would be 50 sim ms early).
 */
export class SimTimer {
  inner: ReturnType<typeof setTimeout> | null = null;
  /** Skip mode: the inner handle is an Immediate (an already-due timer), not a timeout. */
  private immediate = false;
  cleared = false;
  private refed = true;
  /** Re-arm (refresh()); set by the clock. */
  rearm: (() => void) | null = null;
  constructor(
    private readonly clearInner: (h: ReturnType<typeof setTimeout>) => void,
    private readonly clearImmediateInner?: (h: unknown) => void,
  ) {}
  setInner(h: ReturnType<typeof setTimeout>, immediate = false): void {
    this.inner = h;
    this.immediate = immediate;
    if (!this.refed) (h as { unref?: () => void }).unref?.();
  }
  /** Cancel the pending OS timer only (the sim timer stays live: the clock re-arms it). */
  dropInner(): void {
    if (this.inner !== null) {
      if (this.immediate) this.clearImmediateInner?.(this.inner);
      else this.clearInner(this.inner);
    }
    this.inner = null;
  }
  clear(): void {
    this.cleared = true;
    this.dropInner();
  }
  unref(): this {
    this.refed = false;
    (this.inner as { unref?: () => void } | null)?.unref?.();
    return this;
  }
  ref(): this {
    this.refed = true;
    (this.inner as { ref?: () => void } | null)?.ref?.();
    return this;
  }
  hasRef(): boolean {
    return this.refed;
  }
  refresh(): this {
    if (!this.cleared && this.rearm) {
      this.dropInner();
      this.rearm();
    }
    return this;
  }
  close(): this {
    this.clear();
    return this;
  }
  [Symbol.toPrimitive](): number {
    return Number((this.inner as unknown as { [Symbol.toPrimitive]?: () => number })?.[Symbol.toPrimitive]?.() ?? 0);
  }
}

/** @deprecated alias kept for readability at call sites that only use intervals. */
export const SimInterval = SimTimer;
export type SimInterval = SimTimer;

export class SimClock {
  readonly spec: ClockSpec;
  private readonly wallStarts: number[] = [];
  private readonly real: RealTime;
  private readonly skip: SkipSource | null;
  /** Every pending sim timer, by handle, with its due time and how to (re-)arm it. */
  private readonly live = new Map<SimTimer, { due: () => number; arm: () => void }>();
  /** Called just before any sim timer's callback runs (skip mode: activity accounting). */
  onFire: (() => void) | null = null;
  /** Called when a timer is armed (skip mode: a fresh timer is activity, so no jump can pass it unseen). */
  onArm: (() => void) | null = null;

  constructor(spec: ClockSpec, real?: RealTime, skip?: SkipSource) {
    this.spec = parseClockSpec(JSON.stringify(spec));
    this.real = real ?? defaultReal();
    this.skip = skip ?? null;
    let w = 0;
    this.spec.segments.forEach((s, i) => {
      this.wallStarts.push(w);
      const next = this.spec.segments[i + 1];
      if (next) w += (next.at - s.at) / s.speed;
    });
  }

  static fromEnv(env: Record<string, string | undefined>, real?: RealTime, skip?: SkipSource): SimClock {
    const raw = env.SIM_CLOCK;
    if (!raw) throw new Error("SIM_CLOCK is not set");
    return new SimClock(parseClockSpec(raw), real, skip);
  }

  /** True in skip-idle mode. */
  get skipping(): boolean {
    return this.skip !== null;
  }

  /** The skip-idle offset (wall ms added before the mapping); 0 without a skip source. */
  offset(): number {
    return this.skip ? this.skip.offset() : 0;
  }

  toEnv(): string {
    return JSON.stringify(this.spec);
  }

  /** Real wall epoch ms (fractional). */
  wallNow(): number {
    return this.real.now();
  }

  /** Sim epoch ms at wall epoch ms `wall`. */
  simAt(wall: number): number {
    const segs = this.spec.segments;
    const w = wall - this.spec.wallEpochMs;
    let i = 0;
    while (i + 1 < segs.length && this.wallStarts[i + 1]! <= w) i++;
    if (w < 0) i = 0;
    return segs[i]!.at + (w - this.wallStarts[i]!) * segs[i]!.speed;
  }

  /** The pure spec mapping's wall epoch ms for sim time `sim` (no skip offset). */
  specWallAt(sim: number): number {
    const segs = this.spec.segments;
    let i = 0;
    while (i + 1 < segs.length && segs[i + 1]!.at <= sim) i++;
    return this.spec.wallEpochMs + this.wallStarts[i]! + (sim - segs[i]!.at) / segs[i]!.speed;
  }

  /** Wall epoch ms at which the sim time reaches `sim` (at the current skip offset). */
  wallAt(sim: number): number {
    return this.specWallAt(sim) - this.offset();
  }

  /** The speed in force at sim time `sim`. */
  speedAt(sim: number): number {
    const segs = this.spec.segments;
    let i = 0;
    while (i + 1 < segs.length && segs[i + 1]!.at <= sim) i++;
    return segs[i]!.speed;
  }

  /** Current sim epoch ms (fractional). */
  now(): number {
    const t = this.simAt(this.real.now() + this.offset());
    const lease = this.skip?.lease?.();
    return lease !== undefined && lease < t ? lease : t;
  }

  /** Current sim time as a Date (constructed from the REAL Date, safe inside a patched process). */
  date(): Date {
    return new RealDateCtor(this.now());
  }

  /** Wall ms until sim time `sim` (≥ 0), rounded UP so the OS timer is not early. */
  wallDelayUntil(sim: number): number {
    return Math.min(MAX_TIMER_MS, Math.max(0, Math.ceil(this.wallAt(sim) - this.real.now())));
  }

  /** Arm `handle` to call `onDue` at sim time `due()` — never early (re-arms on an early wake). */
  private armAt(handle: SimTimer, due: () => number, onDue: () => void): void {
    const wake = (): void => {
      if (handle.cleared) {
        this.live.delete(handle);
        return;
      }
      if (this.now() < due()) {
        handle.setInner(this.real.setTimeout(wake, Math.max(1, this.wallDelayUntil(due()))));
        return;
      }
      this.live.delete(handle);
      this.onFire?.();
      onDue();
    };
    const arm = (): void => {
      const ms = this.wallDelayUntil(due());
      if (ms === 0 && this.skip && this.real.setImmediate) handle.setInner(this.real.setImmediate(wake) as ReturnType<typeof setTimeout>, true);
      else handle.setInner(this.real.setTimeout(wake, ms));
    };
    this.live.set(handle, { due, arm });
    arm();
    this.onArm?.();
  }

  /** Sim ms of the earliest pending timer (Infinity if none). */
  nextDue(): number {
    let min = Infinity;
    for (const [h, t] of this.live) {
      if (h.cleared) {
        this.live.delete(h);
        continue;
      }
      const d = t.due();
      if (d < min) min = d;
    }
    return min;
  }

  /** Re-arm every pending timer against the current mapping (after a skip-offset jump). */
  rearmAll(): void {
    for (const [h, t] of [...this.live]) {
      if (h.cleared) {
        this.live.delete(h);
        continue;
      }
      h.dropInner();
      t.arm();
    }
  }

  private newHandle(): SimTimer {
    return new SimTimer(
      (h) => this.real.clearTimeout(h),
      (h) => this.real.clearImmediate?.(h),
    );
  }

  /** Run `fn` after `ms` of SIM time. */
  setTimeout(fn: () => void, ms: number): SimTimer {
    const d = Number.isFinite(ms) && ms > 0 ? ms : 0;
    const handle = this.newHandle();
    let due = this.now() + d;
    const arm = (): void =>
      this.armAt(handle, () => due, () => {
        handle.cleared = true;
        handle.inner = null;
        fn();
      });
    handle.rearm = () => {
      handle.cleared = false;
      due = this.now() + d;
      arm();
    };
    arm();
    return handle;
  }

  clearTimeout(h: SimTimer | ReturnType<typeof setTimeout> | null | undefined): void {
    if (h === null || h === undefined) return;
    if (h instanceof SimTimer) h.clear();
    else this.real.clearTimeout(h);
  }

  /** Run `fn` every `ms` of SIM time (re-armed from sim time; a late wake does not burst). */
  setInterval(fn: () => void, ms: number): SimTimer {
    const period = Number.isFinite(ms) && ms > 0 ? ms : 1;
    const handle = this.newHandle();
    let due = this.now() + period;
    const arm = (): void =>
      this.armAt(handle, () => due, () => {
        const now = this.now();
        due = due + period > now ? due + period : now + period;
        arm();
        fn();
      });
    handle.rearm = () => {
      due = this.now() + period;
      arm();
    };
    arm();
    return handle;
  }

  clearInterval(h: SimTimer | ReturnType<typeof setTimeout> | null | undefined): void {
    this.clearTimeout(h);
  }

  sleep(ms: number): Promise<void> {
    return new Promise((r) => this.setTimeout(r, ms));
  }

  sleepUntil(sim: number): Promise<void> {
    return new Promise((r) => {
      const handle = this.newHandle();
      this.armAt(handle, () => sim, () => r());
    });
  }
}

// The REAL Date constructor, captured at module load (before any install).
const RealDateCtor: DateConstructor = globalThis.Date;

const IST_OFFSET = "+05:30";
const hhmmToSim = (date: string, hhmm: string): number => {
  const t = hhmm.length === 5 ? `${hhmm}:00` : hhmm;
  const v = RealDateCtor.parse(`${date}T${t}${IST_OFFSET}`);
  if (!Number.isFinite(v)) throw new Error(`bad IST time ${date} ${hhmm}`);
  return v;
};

export interface DayScheduleOptions {
  /** IST trading date YYYY-MM-DD. */
  date: string;
  /** IST "HH:MM[:SS]" the sim day starts at. */
  start: string;
  /** The base speed (focus windows). */
  speed: number;
  /** The speed between focus windows. */
  warpSpeed: number;
  /** IST [from, to] windows that run at `speed` (overlaps are merged). */
  focus: readonly (readonly [string, string])[];
  wallEpochMs: number;
}

/** Build a one-day spec: `speed` inside the focus windows, `warpSpeed` everywhere else. */
export function buildDaySchedule(o: DayScheduleOptions): ClockSpec {
  const start = hhmmToSim(o.date, o.start);
  const windows = o.focus
    .map(([a, b]) => [hhmmToSim(o.date, a), hhmmToSim(o.date, b)] as [number, number])
    .filter(([a, b]) => b > a)
    .sort((x, y) => x[0] - y[0]);
  const merged: [number, number][] = [];
  for (const w of windows) {
    const last = merged[merged.length - 1];
    if (last && w[0] <= last[1]) last[1] = Math.max(last[1], w[1]);
    else merged.push([w[0], w[1]]);
  }
  const segments: ClockSegment[] = [];
  const push = (at: number, speed: number): void => {
    const last = segments[segments.length - 1];
    if (last && last.speed === speed) return;
    if (last && last.at === at) {
      last.speed = speed;
      return;
    }
    segments.push({ at, speed });
  };
  push(start, merged.length > 0 && merged[0]![0] <= start ? o.speed : o.warpSpeed);
  for (const [a, b] of merged) {
    if (b <= start) continue;
    push(Math.max(a, start), o.speed);
    push(b, o.warpSpeed);
  }
  if (segments.length === 0) segments.push({ at: start, speed: o.speed });
  return { wallEpochMs: o.wallEpochMs, segments };
}

// ── Process-wide install (the core's preload) ─────────────────────────────────────────────────

const INSTALLED = Symbol.for("bastrade.simClock");

/** True once installSimClock() has run in this process. */
export function simClockInstalled(): boolean {
  return (globalThis as unknown as Record<symbol, unknown>)[INSTALLED] !== undefined;
}

/**
 * Make THIS PROCESS live in sim time. Patches Date (now / no-arg construction / Date()),
 * performance.now + timeOrigin (so trace µs stamps are sim time too), setTimeout / setInterval /
 * clearTimeout / clearInterval, Bun.sleep and AbortSignal.timeout. Returns an uninstall function.
 * Must run BEFORE the core's modules load (they capture performance.timeOrigin at import).
 */
export function installSimClock(clock: SimClock): () => void {
  const g = globalThis as unknown as Record<string | symbol, unknown>;
  if (g[INSTALLED]) throw new Error("installSimClock: already installed");
  const realDate = globalThis.Date;
  const realPerfNow = performance.now.bind(performance);
  const realSetTimeout = globalThis.setTimeout;
  const realClearTimeout = globalThis.clearTimeout;
  const realSetInterval = globalThis.setInterval;
  const realClearInterval = globalThis.clearInterval;
  const bun = globalThis.Bun as unknown as Record<string, unknown>;
  const realSleep = bun.sleep;
  const realAbortTimeout = AbortSignal.timeout.bind(AbortSignal);
  const hadOwnTimeOrigin = Object.getOwnPropertyDescriptor(performance, "timeOrigin");
  const hadOwnNow = Object.getOwnPropertyDescriptor(performance, "now");

  // The sim instant this process "started" (performance's origin), fixed at install.
  const simOrigin = clock.now() - realPerfNow();

  const SimDate = new Proxy(realDate, {
    construct(target, args, newTarget) {
      if (args.length === 0) return Reflect.construct(target, [Math.floor(clock.now())], newTarget);
      return Reflect.construct(target, args, newTarget);
    },
    apply() {
      return new realDate(Math.floor(clock.now())).toString();
    },
    get(target, prop, receiver) {
      if (prop === "now") return () => Math.floor(clock.now());
      return Reflect.get(target, prop, receiver);
    },
  });
  g.Date = SimDate;

  Object.defineProperty(performance, "now", { value: () => clock.now() - simOrigin, configurable: true, writable: true });
  Object.defineProperty(performance, "timeOrigin", { get: () => simOrigin, configurable: true });

  type TimerArgs = [handler: (...a: unknown[]) => void, ms?: number, ...args: unknown[]];
  g.setTimeout = ((...[fn, ms, ...args]: TimerArgs) => clock.setTimeout(() => fn(...args), ms ?? 0)) as unknown;
  g.setInterval = ((...[fn, ms, ...args]: TimerArgs) => clock.setInterval(() => fn(...args), ms ?? 0)) as unknown;
  g.clearTimeout = ((h: unknown) => {
    if (h instanceof SimTimer) h.clear();
    else realClearTimeout(h as ReturnType<typeof setTimeout>);
  }) as unknown;
  g.clearInterval = ((h: unknown) => {
    if (h instanceof SimTimer) h.clear();
    else realClearInterval(h as ReturnType<typeof setInterval>);
  }) as unknown;
  bun.sleep = (x: number | Date): Promise<void> => {
    const ms = typeof x === "number" ? x : x.getTime() - clock.now();
    return new Promise((r) => clock.setTimeout(r, ms));
  };
  (AbortSignal as unknown as Record<string, unknown>).timeout = (ms: number): AbortSignal => {
    const c = new AbortController();
    clock.setTimeout(() => c.abort(new DOMException("The operation timed out.", "TimeoutError")), ms).unref();
    return c.signal;
  };
  g[INSTALLED] = clock;

  return () => {
    g.Date = realDate;
    if (hadOwnNow) Object.defineProperty(performance, "now", hadOwnNow);
    else delete (performance as unknown as Record<string, unknown>).now;
    if (hadOwnTimeOrigin) Object.defineProperty(performance, "timeOrigin", hadOwnTimeOrigin);
    else delete (performance as unknown as Record<string, unknown>).timeOrigin;
    g.setTimeout = realSetTimeout;
    g.clearTimeout = realClearTimeout;
    g.setInterval = realSetInterval;
    g.clearInterval = realClearInterval;
    bun.sleep = realSleep;
    (AbortSignal as unknown as Record<string, unknown>).timeout = realAbortTimeout;
    delete g[INSTALLED];
  };
}
