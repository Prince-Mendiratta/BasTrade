// Wave 2 T1 — run the golden day and build the pass/fail report (scripts/sim-run.ts is the CLI).
//
// Pass criteria: every scenario's checks, the §6 invariants I1–I8 (+ the inbox I3) on the final state,
// and a core that never crashed on its own (only S14's deliberate SIGKILL). P1 alerts and core error
// log lines are REPORTED (several are the expected consequence of an injected fault), not failed on.

import { readFileSync, existsSync } from "node:fs";
import { SimWorld, IST_DATE } from "./world.ts";
import { goldenScenarios, resetShared, GOLDEN_DATE, GOLDEN_SETTINGS, GOLDEN_CAPITAL, type P1Allowance, type Scenario, type ScenarioCtx } from "./golden.ts";
import type { Settings } from "../engine/types.ts";
import type { FuturesSettingsUpdate } from "../store/repositories.ts";

/**
 * Wave 2 F4 — one simulated trading day: its date, seeded settings, the morning's capital (and the
 * futures margin budget) and its scenarios. The equity golden day (T1) is the default; the futures
 * day is src/sim/goldenFutures.ts (`sim-run --day futures`).
 */
export interface SimDay {
  name: string;
  date: string;
  settings: Partial<Settings>;
  capital: number;
  /** The futures margin budget confirmed with the capital (₹). */
  futMarginBudget?: number;
  /** The stored futures settings to seed. */
  futuresSettings?: FuturesSettingsUpdate;
  scenarios: () => Scenario[];
  /** Default 15:05:00. */
  endAt?: string;
  reset?: () => void;
  /** MCX M7 Part B — IST "HH:MM" the core boots (default 08:40; an evening-only day boots later). */
  start?: string;
  /**
   * MCX M7 Part B — the morning (or evening) clicks: when the session must be minted by, when the trader
   * confirms the capital, and when every enabled symbol must hold a fresh tick. Default 09:00 / 09:05 /
   * 09:16:00 (an NSE day: auto-mint 08:45, the open 09:15).
   */
  morning?: { mintedBy: string; capitalAt: string; freshTickBy: string };
  /** MCX M7 Part B — angel-sim's NSE session (null = an NSE holiday). Default 09:15–15:30. */
  nseSession?: { open: string; close: string } | null;
  /** MCX M7 Part B — angel-sim's MCX session (absent / null = MCX does not trade that day). */
  mcxSession?: { open: string; close: string } | null;
  /** MCX M7 Part B — Angel's MCX cut-off (its RMS square-off of MCX intraday), IST "HH:MM". */
  mcxRmsAt?: string;
  /** MCX M7 Part B — angel-sim's NSE/NFO post-close tick window (a day that runs past 15:30). */
  postClose?: { from: string; to: string };
  /** MCX M7 Part B — the stored MCX settings (mcxEnabled, mcxMarginBudget, …), seeded where the build stores them. */
  mcxSettings?: Record<string, unknown>;
  /** MCX M7 Part B — the day's own core env (e.g. MCX_HOLIDAYS for a configured MCX holiday); --poller etc. still apply. */
  coreEnv?: Record<string, string>;
  /** MCX M7 Part B — P1s the DAY itself explains (e.g. calendar_coverage_low at boot on a December date). */
  allowsP1?: P1Allowance[];
}

/** MCX M7 Part B — the default morning of an NSE trading day. */
const NSE_MORNING = { mintedBy: "09:00:00", capitalAt: "09:05:00", freshTickBy: "09:16:00" } as const;

export const EQUITY_GOLDEN_DAY: SimDay = {
  name: "equity",
  date: GOLDEN_DATE,
  settings: GOLDEN_SETTINGS,
  capital: GOLDEN_CAPITAL,
  scenarios: goldenScenarios,
  reset: resetShared,
};
import { checkInbox, checkInvariants } from "./invariants.ts";
import type { FillModel } from "./matching.ts";
import { percentileSorted } from "../util/percentile.ts";

export interface RunOptions {
  speed: number;
  warpSpeed: number;
  seed: number;
  orderUpdateShape: "nested" | "flat";
  fill?: Partial<FillModel>;
  /** Run only these scenario ids (their dependencies are NOT pulled in automatically). */
  only?: string[];
  keepDir?: boolean;
  /** IST "HH:MM:SS" the day is checked and ended at. Default 15:05:00 (after the square-off). */
  endAt?: string;
  /** Extra core env (e.g. ANGEL_USE_ORDER_POLLER=1). */
  coreEnv?: Record<string, string>;
  log?: (line: string) => void;
  /** Wave 2 F4 — which day to run. Default the equity golden day. */
  day?: SimDay;
  /**
   * The sim clock: "skip" jumps over idle time (only to the next pending timer of either process,
   * src/sim/skipClock.ts); "warp" is the plain fast-forward. Default "warp" here; sim-run defaults to skip.
   */
  clock?: "warp" | "skip";
}

export interface Check {
  label: string;
  ok: boolean;
  detail?: unknown;
}

export interface ScenarioResult {
  id: string;
  golden: string;
  title: string;
  ok: boolean;
  checks: Check[];
  notes: string[];
  error?: string;
}

export interface StageStats {
  stage: string;
  n: number;
  p50Ms: number | null;
  p95Ms: number | null;
  maxMs: number | null;
}

export interface RunReport {
  ok: boolean;
  config: Record<string, unknown>;
  scenarios: ScenarioResult[];
  /** MCX M7 Part B — selected scenarios that did not run (their `pending` note). */
  pending?: { id: string; title: string; note: string }[];
  invariants: string[];
  morning: Check[];
  p1s: Record<string, number>;
  coreErrors: Record<string, number>;
  crashes: string[];
  latencies: { note: string; stages: StageStats[]; webhookClientMs: StageStats };
  p1Verdict: { unexplained: string[]; missingRequired: string[] };
  warnings: string[];
  counts: { alerts: number; orders: number; trades: number; lostPushes: number; logins: number; coreStarts: number };
  wallMs: number;
  dir: string;
}

const END = "15:05:00";
/** LIVE_FRESH_TICK_MS (the core's default). */
const FRESH_TICK_MS = 10_000;

/** The REST timeouts the core uses (src/broker/smartApiRest.ts defaults), sim ms. */
const REST_ORDER_TIMEOUT_MS = 3000;
const REST_READ_TIMEOUT_MS = 5000;
/** Below this many WALL ms a sim-scaled REST timeout risks firing on a merely busy machine. */
export const MIN_WALL_TIMEOUT_MS = 50;

export interface P1Row {
  kind: string;
  /** Sim epoch ms. */
  at: number;
}

const istHms = (ms: number): string => new Date(ms + 5.5 * 3_600_000).toISOString().slice(11, 19);
const hmsMs = (hms: string): number => {
  const [h, m, sec] = hms.split(":").map(Number);
  return ((h ?? 0) * 3600 + (m ?? 0) * 60 + (sec ?? 0)) * 1000;
};
const msOfDay = (ms: number): number => (ms + 5.5 * 3_600_000) % 86_400_000;
const inWindow = (at: number, w: { from: string; to: string }): boolean => msOfDay(at) >= hmsMs(w.from) && msOfDay(at) <= hmsMs(w.to) + 999;

/**
 * Review — every P1 must be explained by a fault some running scenario injected (its `allowsP1` /
 * `requiresP1`, kind AND time window), and every `requiresP1` must have fired in its window. There is
 * no market-open allowance any more (F-1 was fixed in R3, f65936d): a P1 at 09:15 fails the run. Pure.
 */
export function p1Verdict(rows: readonly P1Row[], scenarios: readonly Scenario[]): { unexplained: string[]; missingRequired: string[] } {
  const allow = scenarios.flatMap((s) => [...(s.allowsP1 ?? []), ...(s.requiresP1 ?? [])]);
  const unexplained: string[] = [];
  for (const r of rows) {
    if (allow.some((a) => a.kind === r.kind && inWindow(r.at, a))) continue;
    unexplained.push(`${r.kind} @ ${istHms(r.at)}`);
  }
  const missingRequired = [
    ...new Set(scenarios.flatMap((s) => s.requiresP1 ?? []).filter((q) => !rows.some((r) => r.kind === q.kind && inWindow(r.at, q))).map((q) => q.kind)),
  ].sort();
  return { unexplained, missingRequired };
}

function stats(stage: string, xs: number[]): StageStats {
  const s = [...xs].sort((a, b) => a - b);
  const r = (v: number | undefined) => (v === undefined ? null : Math.round(v * 1000) / 1000);
  return { stage, n: s.length, p50Ms: s.length ? r(percentileSorted(s, 0.5)) : null, p95Ms: s.length ? r(percentileSorted(s, 0.95)) : null, maxMs: s.length ? r(s[s.length - 1]) : null };
}

export async function runGoldenDay(o: RunOptions): Promise<RunReport> {
  const log = o.log ?? ((l: string) => console.log(l));
  const wall0 = performance.now();
  const day = o.day ?? EQUITY_GOLDEN_DAY;
  day.reset?.();
  const all = day.scenarios();
  const selected = o.only && o.only.length > 0 ? all.filter((s) => o.only!.includes(s.id)) : all;
  // MCX M7 Part B — a pending scenario is reported, never run, and its symbols are not seeded.
  const scenarios = selected.filter((s) => s.pending === undefined);
  const pending = selected.filter((s) => s.pending !== undefined).map((s) => ({ id: s.id, title: s.title, note: s.pending! }));
  if (scenarios.length === 0) return nothingRan(o, day, pending, wall0);
  const morningAt = day.morning ?? NSE_MORNING;
  const freshBy = morningAt.freshTickBy;
  const focus = [[hmsShift(freshBy, -120), freshBy.slice(0, 5)] as [string, string], ...scenarios.flatMap((s) => s.focus)];
  /** The fastest speed sim time FLOWS at (skip clock: idle time is jumped, so only the focus speed). */
  const flowSpeed = o.clock === "skip" ? o.speed : Math.max(o.speed, o.warpSpeed);
  const coreEnv = day.coreEnv || o.coreEnv ? { ...(day.coreEnv ?? {}), ...(o.coreEnv ?? {}) } : undefined;
  const w = new SimWorld({
    date: day.date,
    start: day.start ?? "08:40",
    speed: o.speed,
    warpSpeed: o.warpSpeed,
    focus,
    seed: o.seed,
    symbols: all.filter((s) => s.pending === undefined).flatMap((s) => s.symbols), // every runnable symbol exists, even when a subset runs
    settings: day.settings,
    ...(day.futuresSettings ? { futuresSettings: day.futuresSettings } : {}),
    ...(day.nseSession !== undefined ? { nseSession: day.nseSession } : {}),
    ...(day.mcxSession ? { mcxSession: day.mcxSession } : {}),
    ...(day.mcxRmsAt ? { mcxRmsAt: day.mcxRmsAt } : {}),
    ...(day.postClose ? { postClose: day.postClose } : {}),
    ...(day.mcxSettings ? { mcxSettings: day.mcxSettings } : {}),
    ...(o.fill ? { fill: o.fill } : {}),
    orderUpdateShape: o.orderUpdateShape,
    ...(coreEnv ? { coreEnv } : {}),
    ...(o.keepDir ? { keepDir: true } : {}),
    ...(o.clock === "skip" ? { clock: "skip" as const } : {}),
  });
  const results: ScenarioResult[] = [];
  const morning: Check[] = [];
  const config = {
    day: day.name,
    date: day.date,
    clock: w.clock.spec,
    clockMode: o.clock ?? "warp",
    speed: o.speed,
    warpSpeed: o.warpSpeed,
    seed: o.seed,
    fillModel: w.sim.engine.model,
    orderUpdateShape: o.orderUpdateShape,
    exchangeLatencyMs: w.sim.opts.exchangeLatencyMs,
    priceSource: "scripted golden paths",
    settings: day.settings,
    ...(day.futuresSettings ? { futuresSettings: day.futuresSettings, futMarginBudget: day.futMarginBudget ?? null } : {}),
    // The sim-scaled REST timeouts in WALL ms at the fastest speed time FLOWS at (N1: a sim timeout is
    // STRICTER in wall time). Skip clock: one flow speed (the focus speed); the warp stretches are jumped.
    minWallRestTimeoutMs: { order: REST_ORDER_TIMEOUT_MS / flowSpeed, read: REST_READ_TIMEOUT_MS / flowSpeed },
    timerResolutionSimMs: o.clock === "skip" ? { flow: o.speed } : { focus: o.speed, warp: o.warpSpeed },
    capitalConfirmed: day.capital,
    coreEnv: { ORDERTAG_ECHO_VERIFIED: "1", AUTO_MINT_SESSION: "1", ...(coreEnv ?? {}) },
    scenarios: scenarios.map((s) => s.id),
    ...(day.mcxSession !== undefined || day.mcxSettings ? { mcx: { session: day.mcxSession ?? null, rmsAt: day.mcxRmsAt ?? null, nseSession: day.nseSession === undefined ? "09:15-15:30" : day.nseSession, settings: day.mcxSettings ?? null, switchOn: w.mcxOn } } : {}),
    ...(pending.length ? { pending: pending.map((p) => p.id) } : {}),
  };
  let invariants: string[] = [];
  const warnings: string[] = [];
  if (REST_READ_TIMEOUT_MS / flowSpeed < MIN_WALL_TIMEOUT_MS) {
    warnings.push(`at ${flowSpeed}× the core's 5 s REST read timeout is ${(REST_READ_TIMEOUT_MS / flowSpeed).toFixed(1)} ms of wall time: a busy machine can make it fire`);
  }
  let p1s: Record<string, number> = {};
  let p1Rows: P1Row[] = [];
  const crashes: string[] = [];
  let latencies: RunReport["latencies"] = { note: "", stages: [], webhookClientMs: stats("webhook (client, wall)", []) };
  // Skip clock: a core that stalls past the cap rejects w.fatal — the day is aborted (FAIL), not hung.
  const guarded = <T>(p: Promise<T>): Promise<T> => Promise.race([p, w.fatal]);
  try {
    await guarded(runDay());
  } catch (e) {
    crashes.push(`run aborted: ${e instanceof Error ? e.message : String(e)}`);
  } finally {
    // The core must still be up (only S14 kills it, and restarts it).
    if (w.core && !w.core.running && w.core.starts > 0) crashes.push(`the core is not running at the end (exits: ${JSON.stringify(w.core.exits)})`);
    try {
      const stopCode = w.core?.running ? await w.core.stop(15_000) : null;
      if (stopCode !== null && stopCode !== 0 && w.skip?.fatal == null) crashes.push(`the core's SIGTERM drain exited ${stopCode}`);
    } catch (e) {
      crashes.push(`stopping the core: ${e instanceof Error ? e.message : String(e)}`);
    }
  }

  async function runDay(): Promise<void> {
    log(`[sim-run] booting angel-sim + the core in ${w.dir} (${day.name} day, sim ${day.date} ${day.start ?? "08:40"} IST, ${o.speed}× focus / ${o.warpSpeed}× warp, seed ${o.seed})`);
    await w.boot();
    log(`[sim-run] core ready at ${w.hhmmss()} IST (wall +${((performance.now() - wall0) / 1000).toFixed(1)} s)`);
    if (config.mcx) (config.mcx as Record<string, unknown>).switchOn = w.mcxOn;

    // ── the morning: auto-mint (08:45 on an NSE day), the trader's one click (capital) at 09:05 ──
    await w.sleepUntil(morningAt.mintedBy);
    morning.push({
      label: morningAt === NSE_MORNING ? "auto-mint at 08:45 minted today's session" : `auto-mint minted today's session by ${morningAt.mintedBy.slice(0, 5)}`,
      ok: w.sim.logins === 1,
      detail: { logins: w.sim.logins },
    });
    await w.sleepUntil(morningAt.capitalAt);
    await w.confirmCapital(day.capital, day.futMarginBudget);
    const capAt = morningAt.capitalAt.slice(0, 5);
    morning.push({
      label: day === EQUITY_GOLDEN_DAY ? "capital confirmed (₹5 L) at 09:05" : `capital confirmed (₹${day.capital.toLocaleString("en-IN")}${day.futMarginBudget !== undefined ? `, futures margin budget ₹${day.futMarginBudget.toLocaleString("en-IN")}` : ""}) at ${capAt}`,
      ok: true,
    });
    log(`[sim-run] ${w.hhmmss()} session minted, capital confirmed; ${scenarios.length} scenarios armed`);

    // ── the open (reviewer hardening): by 09:16 the core holds a FRESH tick for every enabled symbol ──
    const openCheck = (async () => {
      await w.sleepUntil(freshBy);
      type Tick = { tickAgeMs: number | null; stale: boolean };
      const m = (await (await w.api("/api/metrics")).json()) as { health?: { feeds?: { ltp?: { symbols?: Record<string, Tick>; bySymbol?: Record<string, Tick & { label: string | null }> } } } };
      // F4 — by the trader's ENABLED symbols: the core's `bySymbol` resolves a FUT symbol ("NIFTY1!") to
      // its active contract's feed label; equity falls back to the per-label map (the same key).
      const seen = { ...(m.health?.feeds?.ltp?.symbols ?? {}), ...(m.health?.feeds?.ltp?.bySymbol ?? {}) };
      // MCX M7 Part B — an MCX symbol ("MCX:CRUDEOIL1!") only while the MCX switch is on: with it off the
      // core plans no MCX feed at all (nothing to be fresh). An NSE symbol not on an NSE trading day.
      const nseTrades = day.nseSession !== null;
      const enabled = w.opts.symbols.filter((s) => !s.noFreshTick).flatMap((s) =>
        s.mcx
          ? w.mcxOn && day.mcxSession && s.mcx.alertSymbol && s.config?.enabled !== false
            ? [s.mcx.alertSymbol, ...(s.mcx.alsoAlertAs ?? [])].map((a) => `MCX:${a}`)
            : []
          : !nseTrades
            ? []
            : s.nfo
              ? [s.nfo.alertSymbol, ...(s.nfo.alsoAlertAs ?? [])]
              : s.config?.enabled === false
                ? []
                : [s.symbol],
      );
      const notFresh = enabled.filter((sym) => {
        const x = seen[sym];
        return !x || x.tickAgeMs === null || x.tickAgeMs > FRESH_TICK_MS || x.stale;
      });
      morning.push({ label: `a fresh tick (≤ ${FRESH_TICK_MS / 1000} s) for every enabled symbol by ${freshBy}`, ok: notFresh.length === 0, detail: { notFresh, seen } });
    })();

    // ── the scenarios, concurrently, each on its own script ──
    await Promise.all([
      openCheck,
      ...scenarios.map(async (s) => {
        const r: ScenarioResult = { id: s.id, golden: s.golden, title: s.title, ok: true, checks: [], notes: [] };
        results.push(r);
        const ctx: ScenarioCtx = {
          w,
          expect: (label, ok, detail) => {
            r.checks.push({ label, ok, ...(ok ? {} : { detail }) });
            if (!ok) r.ok = false;
            log(`  [${w.hhmmss()}] ${ok ? "ok  " : "FAIL"} ${label}${ok ? "" : ` — ${JSON.stringify(detail)}`}`);
          },
          note: (line) => {
            r.notes.push(line);
            log(`  [${w.hhmmss()}] note ${s.id}: ${line}`);
          },
        };
        try {
          await s.run(ctx);
        } catch (e) {
          r.ok = false;
          r.error = e instanceof Error ? e.message : String(e);
          log(`  [${w.hhmmss()}] ERROR ${s.id}: ${r.error}`);
        }
      }),
    ]);

    await w.sleepUntil(o.endAt ?? day.endAt ?? END);
    log(`[sim-run] ${w.hhmmss()} end of day: checking invariants`);
    const today = IST_DATE(w.now());
    invariants = w.readDb((db) => [...checkInvariants(db, w.sim, today), ...checkInbox(db, new Date(w.now()), 60)]);
    p1s = w.readDb((db) => {
      const out: Record<string, number> = {};
      for (const r of db.query<{ reason: string; n: number }, []>("SELECT reason, COUNT(*) AS n FROM audit_log WHERE decision = 'P1' GROUP BY reason ORDER BY reason").all()) out[r.reason] = r.n;
      return out;
    });
    p1Rows = w.readDb((db) => db.query<{ ts: string; reason: string }, []>("SELECT ts, reason FROM audit_log WHERE decision = 'P1' ORDER BY id").all().map((r) => ({ kind: r.reason, at: Date.parse(r.ts) })));
    const eff = w.readDb((db) => db.query<Record<string, unknown>, []>("SELECT max_open_positions, max_daily_loss, total_capital, trading_start, trading_end, last_entry_time, square_off_time, global_paper_mode, kill_switch FROM settings WHERE id = 1").get());
    (config as Record<string, unknown>).effectiveSettings = eff;

    // ── per-stage latencies (trace µs are SIM µs: ÷ the speed at the time = wall) ──
    const tr = await w.api("/api/traces?limit=500");
    const recent = ((await tr.json()) as { traces: { receivedAt: string; outcome: { decision: string | null } | null; durationsUs: Record<string, number | null> }[] }).traces;
    const keys = ["handler", "decide", "broker", "toFill", "fillToProtected"] as const;
    const per: Record<string, number[]> = Object.fromEntries(keys.map((k) => [k, []]));
    for (const t of recent) {
      const speed = w.clock.speedAt(Date.parse(t.receivedAt));
      for (const k of keys) {
        const v = t.durationsUs[k];
        if (typeof v === "number") per[k]!.push(v / 1000 / speed);
      }
    }
    latencies = {
      note:
        "trace stage durations converted to wall ms (sim µs ÷ the clock speed in force); toFill includes angel-sim's exchange latency" +
        (o.clock === "skip" ? "; skip clock: an idle wait inside a stage (the exchange latency) is jumped over but still counted at the spec speed" : ""),
      stages: keys.map((k) => stats(k, per[k]!)),
      webhookClientMs: stats("webhook POST → 200 (tv-emulate, wall)", w.alerts.flatMap((a) => a.sends.map((s) => s.latencyMs))),
    };
  }
  const coreErrors: Record<string, number> = {};
  try {
    if (w.core && existsSync(w.core.logFile)) {
      for (const line of readFileSync(w.core.logFile, "utf8").split("\n")) {
        if (/uncaught|unhandled/i.test(line) && !line.startsWith("{")) crashes.push(`core: ${line.slice(0, 200)}`);
        if (!line.startsWith("{")) continue;
        try {
          const j = JSON.parse(line) as { level?: string; event?: string };
          if (j.level === "error") coreErrors[j.event ?? "?"] = (coreErrors[j.event ?? "?"] ?? 0) + 1;
        } catch {
          /* not JSON */
        }
      }
    }
  } catch (e) {
    crashes.push(`reading core.log: ${e instanceof Error ? e.message : String(e)}`);
  }
  const counts = {
    alerts: w.alerts.length,
    orders: w.sim.orders.length,
    trades: w.sim.trades.length,
    lostPushes: w.sim.lostPushes,
    logins: w.sim.logins,
    coreStarts: w.core?.starts ?? 0,
  };
  if (w.skip) (config as Record<string, unknown>).skip = w.skip.stats();
  await w.shutdown().catch((e) => crashes.push(`teardown: ${e instanceof Error ? e.message : String(e)}`));
  results.sort((a, b) => scenarios.findIndex((s) => s.id === a.id) - scenarios.findIndex((s) => s.id === b.id));
  const dayAllows: Scenario[] = day.allowsP1?.length ? [{ id: "(day)", title: "", golden: "", symbols: [], focus: [], allowsP1: day.allowsP1, run: async () => {} }] : [];
  const verdict = p1Verdict(p1Rows, [...scenarios, ...dayAllows]);
  const ok =
    results.every((r) => r.ok) &&
    morning.every((c) => c.ok) &&
    invariants.length === 0 &&
    crashes.length === 0 &&
    results.length === scenarios.length &&
    verdict.unexplained.length === 0 &&
    verdict.missingRequired.length === 0;
  return {
    ok,
    config,
    scenarios: results,
    ...(pending.length ? { pending } : {}),
    invariants,
    morning,
    p1s,
    p1Verdict: verdict,
    warnings,
    coreErrors,
    crashes,
    latencies,
    counts,
    wallMs: performance.now() - wall0,
    dir: w.dir,
  };
}

/** IST "HH:MM[:SS]" shifted by `s` seconds → "HH:MM". */
function hmsShift(hms: string, s: number): string {
  const t = hmsMs(hms.length === 5 ? `${hms}:00` : hms) / 1000 + s;
  return `${String(Math.floor(t / 3600)).padStart(2, "0")}:${String(Math.floor((t % 3600) / 60)).padStart(2, "0")}`;
}

/**
 * MCX M7 Part B — every selected scenario is pending: nothing is booted. The verdict is PASS (nothing
 * failed) with a loud warning that NOTHING RAN, and every pending scenario is listed with its note.
 */
function nothingRan(o: RunOptions, day: SimDay, pending: NonNullable<RunReport["pending"]>, wall0: number): RunReport {
  const empty = stats("—", []);
  return {
    ok: true,
    config: { day: day.name, date: day.date, clockMode: o.clock ?? "warp", speed: o.speed, warpSpeed: o.warpSpeed, seed: o.seed, settings: day.settings, scenarios: [], pending: pending.map((p) => p.id) },
    scenarios: [],
    pending,
    invariants: [],
    morning: [],
    p1s: {},
    p1Verdict: { unexplained: [], missingRequired: [] },
    warnings: [`NOTHING RAN: every selected scenario of the ${day.name} day is pending (${pending.map((p) => p.id).join(", ")}); the core was not booted`],
    coreErrors: {},
    crashes: [],
    latencies: { note: "nothing ran", stages: [], webhookClientMs: empty },
    counts: { alerts: 0, orders: 0, trades: 0, lostPushes: 0, logins: 0, coreStarts: 0 },
    wallMs: performance.now() - wall0,
    dir: "",
  };
}

/** The human report. */
export function formatReport(r: RunReport, scenarios: Scenario[] = goldenScenarios()): string {
  const L: string[] = [];
  L.push("");
  L.push(`══ BasTrade practice session (angel-sim) — ${r.ok ? "PASS" : "FAIL"} ══`);
  L.push(
    `config: date ${String(r.config.date)} · clock ${String(r.config.clockMode ?? "warp")} · ${String(r.config.speed)}× focus / ${String(r.config.warpSpeed)}× warp · seed ${String(r.config.seed)} · order updates ${String(r.config.orderUpdateShape)}`,
  );
  if (r.config.skip)
    L.push(
      `skip-idle clock: ${JSON.stringify(r.config.skip)} (jumps only to the next pending timer of either process, when nothing is in flight; flows at ${String(r.config.speed)}× otherwise; a stall freezes the time)`,
    );
  L.push(`fill model: ${JSON.stringify(r.config.fillModel)} · exchange latency ${String(r.config.exchangeLatencyMs)} ms (sim)`);
  L.push(`settings (seeded): ${JSON.stringify(r.config.settings)} · capital confirmed ₹${String(r.config.capitalConfirmed)}`);
  L.push(`settings (in force, from the DB): ${JSON.stringify(r.config.effectiveSettings ?? null)}`);
  L.push(`timing: REST timeouts at the fastest speed = ${JSON.stringify(r.config.minWallRestTimeoutMs)} wall ms · timer resolution ≈ 1 wall ms = ${JSON.stringify(r.config.timerResolutionSimMs)} sim ms`);
  L.push(`core env (sim): ${JSON.stringify(r.config.coreEnv)}`);
  L.push("");
  for (const c of r.morning) L.push(`  ${c.ok ? "PASS" : "FAIL"}  morning  ${c.label}`);
  for (const s of r.scenarios) {
    const t = scenarios.find((x) => x.id === s.id);
    const failed = s.checks.filter((c) => !c.ok);
    L.push(`  ${s.ok ? "PASS" : "FAIL"}  ${s.id.padEnd(4)} [golden ${s.golden}] ${t?.title ?? s.title}  (${s.checks.length - failed.length}/${s.checks.length} checks)`);
    for (const c of failed) L.push(`          ✗ ${c.label} — ${JSON.stringify(c.detail)}`);
    if (s.error) L.push(`          ✗ error: ${s.error}`);
  }
  for (const p of r.pending ?? []) L.push(`  PEND  ${p.id.padEnd(4)} ${p.title}  (${p.note})`);
  L.push("");
  L.push(`invariants I1–I8 + inbox I3: ${r.invariants.length === 0 ? "hold" : "VIOLATED"}`);
  for (const v of r.invariants) L.push(`  ✗ ${v}`);
  if (r.crashes.length) for (const c of r.crashes) L.push(`  ✗ ${c}`);
  L.push("");
  L.push("per-stage latency (wall ms)     n     p50      p95      max");
  for (const s of [...r.latencies.stages, r.latencies.webhookClientMs]) {
    const f = (v: number | null) => (v === null ? "—" : v.toFixed(2)).padStart(8);
    L.push(`  ${s.stage.padEnd(28)} ${String(s.n).padStart(3)} ${f(s.p50Ms)} ${f(s.p95Ms)} ${f(s.maxMs)}`);
  }
  L.push(`  (${r.latencies.note})`);
  L.push("");
  const p1 = (keys: [string, number][]) => (keys.length === 0 ? "none" : keys.map(([k, n]) => `${k.replace(/^alert:P1:/, "")} ×${n}`).join(", "));
  L.push(`P1 alerts raised (all): ${p1(Object.entries(r.p1s))}`);
  L.push(`P1 alerts NOT explained by a scenario's fault + window: ${r.p1Verdict.unexplained.length ? `${r.p1Verdict.unexplained.join(", ")}  ✗ FAIL` : "none"}`);
  L.push(`required P1 alerts that never fired: ${r.p1Verdict.missingRequired.length ? `${r.p1Verdict.missingRequired.join(", ")}  ✗ FAIL` : "none"}`);
  for (const x of r.warnings) L.push(`warning: ${x}`);
  L.push(`core error log lines: ${Object.keys(r.coreErrors).length === 0 ? "none" : Object.entries(r.coreErrors).map(([k, n]) => `${k} ×${n}`).join(", ")}`);
  L.push(`counts: ${JSON.stringify(r.counts)}`);
  L.push(`wall time: ${(r.wallMs / 1000).toFixed(1)} s${r.config.keepDir ? ` · kept ${r.dir}` : ""}`);
  return L.join("\n");
}
