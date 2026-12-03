// Wave 2 T1 — the SIM WORLD: one practice session's moving parts, wired together.
//
//   SimClock (shared spec) ─┬─ AngelSim (in this process: REST, both sockets, matching, faults)
//                           ├─ the REAL core (child process: src/index.ts + the clock preload)
//                           └─ the driver: tv-emulate (in-process, its clock = sim time), the
//                              dashboard API (login, capital, traces) and read-only DB / sim views.
//
// Everything lives in a fresh temp dir (DB, scrip-master cache, core.log), on OS-picked loopback
// ports, with BASTRADE_INSTANCE=test. Nothing here can reach Angel or production: the guard
// (src/sim/guard.ts) checks the core's env before the child is spawned AND inside it (preload).

import { Database } from "bun:sqlite";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { randomBytes } from "node:crypto";
import { createServer } from "node:net";
import { AngelSim } from "./angelSim.ts";
import { SimClock, buildDaySchedule } from "./clock.ts";
import { SkipCoordinator, SkipShm } from "./skipClock.ts";
import { CoreProcess } from "./coreProcess.ts";
import { ScriptedPaths, CompositeSource, type PriceSource, type Waypoint } from "./replay.ts";
import type { FillModel } from "./matching.ts";
import type { ScripMasterRow } from "../broker/instruments.ts";
import type { Settings, SymbolConfig } from "../engine/types.ts";
import { openDb } from "../store/db.ts";
import { FUTURES_SETTINGS_COLUMNS, futuresSettingsRepo, settingsRepo, symbolsRepo, type FuturesSettingsUpdate } from "../store/repositories.ts";
import { runEmulator, type EmulatorOptions, type SendResult } from "../../scripts/tv-emulate.ts";
import { mcxSpec } from "../market/mcx/specs.ts";
import { configKeyOf, MCX_KEY_PREFIX } from "../market/alertExchange.ts";
import { MCX_DEVOLVEMENT_DAY_LIST } from "../util/mcxCalendar.ts";

export interface SimSymbol {
  symbol: string;
  token: string;
  /** Flat price from 09:00 unless `path` says otherwise. */
  price: number;
  tick?: number;
  path?: readonly Waypoint[];
  config?: Partial<SymbolConfig>;
  /**
   * Wave 2 F4 — an NFO index future. `symbol` is then the contract's TRADINGSYMBOL (the sim's price
   * key, e.g. "NIFTY29DEC26FUT"); the trader's symbol config is seeded under `alertSymbol` (e.g.
   * "NIFTY1!") — plus any `alsoAlertAs` configs on the same contract.
   */
  nfo?: {
    underlying: string;
    /** Scrip-master expiry "DDMMMYYYY". */
    expiry: string;
    lotSize: number;
    freezeQty: number;
    alertSymbol: string;
    alsoAlertAs?: string[];
    /** angel-sim's margin/v1/batch answer, ₹ per unit. Absent → angel-sim NEVER quotes this contract. */
    marginPerUnit?: number;
  };
  /**
   * MCX M7 Part B — an MCX commodity future (FUTCOM). `symbol` is the contract's TRADINGSYMBOL (the sim's
   * price key, e.g. "CRUDEOIL18DEC26FUT"); its lot, tick and freeze come from the spec table
   * (src/market/mcx/specs.ts), as Angel's master carries them. With an `alertSymbol` (TradingView's
   * ticker, e.g. "CRUDEOIL1!") the trader's config is seeded under "MCX:<alertSymbol>"; without one the
   * contract is a master row only (the next month, the chart's front contract).
   */
  /** MCX M7 Part B — the core is not expected to price it (e.g. an explicit contract in its tender block). */
  noFreshTick?: boolean;
  mcx?: {
    underlying: string;
    /** Scrip-master expiry "DDMMMYYYY". */
    expiry: string;
    alertSymbol?: string;
    alsoAlertAs?: string[];
    /** angel-sim's margin/v1/batch answer, ₹ per unit of quantity. Absent → never quoted. */
    marginPerUnit?: number;
  };
}

/**
 * MCX M7 Part B — one MCX FUTCOM scrip-master row as Angel's real master carries it (02 §1.3): tick in
 * paise, lotsize in the commodity's own unit, freeze_qty = MCX's maximum order size, strike "0.000000".
 * The numbers come from the spec table, so a commodity outside it throws (fail closed).
 */
export function mcxMasterRow(c: { symbol: string; token: string; underlying: string; expiry: string }): ScripMasterRow {
  const spec = mcxSpec(c.underlying);
  return {
    token: c.token,
    symbol: c.symbol,
    name: spec.underlying,
    exch_seg: "MCX",
    tick_size: spec.tickPaise.toFixed(6),
    lotsize: String(spec.lotsizeExpected),
    instrumenttype: "FUTCOM",
    expiry: c.expiry,
    strike: "0.000000",
    freeze_qty: String(spec.freezeQtyExpected),
  };
}

const MONTHS = ["JAN", "FEB", "MAR", "APR", "MAY", "JUN", "JUL", "AUG", "SEP", "OCT", "NOV", "DEC"];

/**
 * MCX M7 Part B — MCX option rows (one per underlying per option expiry of MCX_DEVOLVEMENT_DAY_LIST, the
 * dates Angel's real 3 Dec 2026 master lists). Angel's master always carries them, and the core derives
 * the option-devolvement days (Angel's 45-minute-early MCX square-off) from them: without them every
 * expected underlying is "missing", every day is ASSUMED a devolvement day and, with MCX on, P1
 * mcx_devolvement_expected_missing fires. Inert: options are never resolved or traded.
 */
export function mcxOptionRows(): ScripMasterRow[] {
  const out: ScripMasterRow[] = [];
  let n = 0;
  for (const d of MCX_DEVOLVEMENT_DAY_LIST) {
    const [y, m, dd] = d.date.split("-");
    const expiry = `${dd}${MONTHS[Number(m) - 1]}${y}`;
    for (const u of d.underlyings) {
      n += 1;
      out.push({
        token: String(99_980_000 + n),
        symbol: `${u}${dd}${MONTHS[Number(m) - 1]}${y!.slice(2)}1000CE`,
        name: u,
        exch_seg: "MCX",
        tick_size: "10.000000",
        lotsize: "1",
        instrumenttype: u === "MCXBULLDEX" ? "OPTIDX" : "OPTFUT",
        expiry,
        strike: "100000.000000",
        freeze_qty: "100",
      });
    }
  }
  return out;
}

export interface WorldOptions {
  date: string;
  /** IST time the sim day starts (the core boots then). */
  start: string;
  speed: number;
  warpSpeed: number;
  focus: readonly (readonly [string, string])[];
  seed: number;
  symbols: readonly SimSymbol[];
  settings: Partial<Settings>;
  fill?: Partial<FillModel>;
  orderUpdateShape?: "nested" | "flat";
  /** Extra price sources (recorded ticks / candles); scripted symbols win. */
  sources?: readonly PriceSource[];
  /** Extra / overriding core env (e.g. ANGEL_USE_ORDER_POLLER=1). */
  coreEnv?: Record<string, string>;
  /** Keep the temp dir after shutdown (for forensics). */
  keepDir?: boolean;
  /** Wall ms from now until the sim clock's epoch (time to set up). Default 300. */
  epochDelayMs?: number;
  /** Wave 2 F4 — the stored futures settings to seed (futuresSettingsRepo). */
  futuresSettings?: FuturesSettingsUpdate;
  /**
   * "skip" (src/sim/skipClock.ts): jump over idle time, only up to the next pending timer of either
   * process. "warp" (default here): the plain piecewise fast-forward.
   */
  clock?: "warp" | "skip";
  /** Skip clock: wall ms a stalled core may freeze the time before the run fails (default 10 s; tests shorten it). */
  skipStallFailMs?: number;
  /** MCX M7 Part B — angel-sim's NSE session (null = an NSE holiday). Default 09:15–15:30. */
  nseSession?: { open: string; close: string } | null;
  /** MCX M7 Part B — angel-sim's MCX session (null / absent = MCX does not trade today). */
  mcxSession?: { open: string; close: string } | null;
  /** MCX M7 Part B — IST "HH:MM" Angel's RMS squares off MCX intraday (its cut-off); absent = never. */
  mcxRmsAt?: string;
  /** MCX M7 Part B — angel-sim's NSE/NFO post-close tick window (absent = silent at the close). */
  postClose?: { from: string; to: string };
  /**
   * MCX M7 Part B — the stored MCX settings to seed (`mcxEnabled`, `mcxMarginBudget`, …). Only a build
   * that stores the MCX switch (Part A) can take them; on one that does not they are NOT seeded, MCX
   * stays off (the gates shut: every MCX entry SKIPs segment_disabled) and `mcxOn` is false.
   */
  mcxSettings?: Record<string, unknown>;
}

/** MCX M7 Part B — does this build store the MCX master switch (M7 Part A)? */
export const MCX_SWITCH_STORED = "mcxEnabled" in FUTURES_SETTINGS_COLUMNS;

export interface AlertOptions {
  symbol: string;
  /** v3 — EXIT closes (a v3 symbol); BUY / SELL open, or reverse a v3 symbol's opposite position. */
  action: "BUY" | "SELL" | "EXIT";
  /** v3 — `{{exchange}}` (default "NSE"; "NSE_DLY" = a delayed chart). */
  exchange?: string;
  /** v3 — another indicator's alert (the template's strategyId swapped). */
  strategyId?: string;
  /** Default: the sim's current LTP. */
  price?: number;
  /** Default: the sim minute, floored. */
  barTime?: Date;
  /** `{{timenow}}` this many sim ms in the past (a stale alert). */
  firedAgoMs?: number;
  mode?: "one" | "duplicate" | "bad-secret";
}

export interface AlertResult {
  label: string;
  sends: SendResult[];
  traceId: string | null;
  /** The worker's decision (from the trace's inbox.done), once known. */
  decision: { decision: string | null; reason: string | null; state: string | null } | null;
  sentAt: number;
}

export interface TraceTimeline {
  traceId: string;
  events: { stage: string; tsUs: number; durUs: number | null; attrs: Record<string, unknown> | null }[];
  audit: Record<string, unknown>[];
  position: Record<string, unknown> | null;
}

/** Written into every sim temp dir: who made it (a stray dir in /tmp can be traced to its checkout). */
export const OWNER_FILE = "OWNER.json";

/** Every world not yet shut down (the CLI's SIGINT / SIGTERM handler tears them all down). */
const liveWorlds = new Set<SimWorld>();

/** Shut down every live world (best effort; errors are swallowed — this runs on the way out). */
export async function shutdownAllWorlds(): Promise<void> {
  await Promise.all([...liveWorlds].map((w) => w.shutdown().catch(() => {})));
}

/** CoreProcess hooks for the skip-idle clock: no jumps while the core boots or drains. */
function skipHooks(skip: SkipCoordinator): NonNullable<ConstructorParameters<typeof CoreProcess>[0]["hooks"]> {
  return {
    starting: () => skip.coreStarting(),
    ready: () => skip.coreReady(),
    stopping: () => skip.hold("core-stop"),
    exited: () => {
      skip.coreExited();
      skip.release("core-stop");
    },
  };
}

export const IST_DATE = (ms: number): string => new Date(ms + 5.5 * 3_600_000).toISOString().slice(0, 10);

/** An OS-picked free loopback port. */
export async function freePort(): Promise<number> {
  return new Promise((resolve, reject) => {
    const s = createServer();
    s.once("error", reject);
    s.listen(0, "127.0.0.1", () => {
      const a = s.address();
      const port = typeof a === "object" && a ? a.port : 0;
      s.close(() => resolve(port));
    });
  });
}

export class SimWorld {
  readonly dir: string;
  readonly dbPath: string;
  readonly clock: SimClock;
  /** The skip-idle coordinator (clock "skip"), else null. */
  readonly skip: SkipCoordinator | null = null;
  /** The focus / warp schedule (pure mapping): the speed the OLD mode ran at, at a sim time. */
  readonly cadence: SimClock;
  /**
   * Rejects with "core stalled: …" if the skip clock gave up waiting for a stalled core (it never
   * resolves otherwise, and never in warp mode). runGoldenDay races the day against it.
   */
  readonly fatal: Promise<never>;
  readonly paths: ScriptedPaths;
  readonly sim: AngelSim;
  readonly secret = `sim-${randomBytes(12).toString("hex")}`;
  readonly password = `sim-${randomBytes(12).toString("hex")}`;
  core!: CoreProcess;
  private cookie: string | null = null;
  readonly alerts: AlertResult[] = [];
  readonly rows: ScripMasterRow[];
  /**
   * F4 — config key → the sim's price key (an NFO alias "NIFTY1!" → "NIFTY29DEC26FUT"; MCX M7 Part B:
   * "MCX:CRUDEOIL1!" → "CRUDEOIL18DEC26FUT").
   */
  readonly priceKeys = new Map<string, string>();
  /** MCX M7 Part B — the MCX switch was seeded on (a build that stores it); false = the gates are shut. */
  mcxOn = false;

  constructor(readonly opts: WorldOptions) {
    this.dir = mkdtempSync(join(tmpdir(), "bastrade-sim-"));
    writeFileSync(
      join(this.dir, OWNER_FILE),
      JSON.stringify({ pid: process.pid, repoRoot: resolve(import.meta.dir, "..", ".."), argv: process.argv, keep: opts.keepDir === true, createdAt: new Date().toISOString() }, null, 2),
    );
    liveWorlds.add(this);
    this.dbPath = join(this.dir, "bastrade.db");
    const sched = { date: opts.date, start: opts.start, speed: opts.speed, warpSpeed: opts.warpSpeed, focus: opts.focus, wallEpochMs: Date.now() + (opts.epochDelayMs ?? 300) };
    const spec = buildDaySchedule(sched);
    this.cadence = new SimClock(spec);
    if (opts.clock === "skip") {
      // ONE flow speed (the focus speed): idle stretches are jumped, so the warp speed would only
      // ever apply while something is in flight — where a slower clock is safer under load. The
      // focus / warp schedule still sets the price loop's cadence and the poll pauses (this.cadence).
      const shm = new SkipShm(join(this.dir, "simclock.shm"), true);
      this.clock = new SimClock(buildDaySchedule({ ...sched, warpSpeed: opts.speed }), undefined, shm.source());
      this.skip = new SkipCoordinator(shm, this.clock, opts.skipStallFailMs !== undefined ? { stallFailMs: opts.skipStallFailMs } : {});
      this.skip.hold("boot");
    } else this.clock = new SimClock(spec);
    const skip = this.skip;
    this.fatal = new Promise<never>((_, reject) => {
      if (skip) skip.onFatal = (reason) => reject(new Error(reason));
    });
    this.fatal.catch(() => {}); // observed by runGoldenDay's race; never an unhandled rejection
    const scripted: Record<string, { tick: number; points: readonly Waypoint[] }> = {};
    for (const s of opts.symbols) scripted[s.symbol] = { tick: s.mcx ? mcxSpec(s.mcx.underlying).tick : (s.tick ?? 0.05), points: s.path ?? [["09:00:00", s.price]] };
    this.paths = new ScriptedPaths(scripted, opts.date);
    this.rows = opts.symbols.map((s) =>
      s.mcx
        ? mcxMasterRow({ symbol: s.symbol, token: s.token, underlying: s.mcx.underlying, expiry: s.mcx.expiry })
        : s.nfo
        ? {
            token: s.token,
            symbol: s.symbol,
            name: s.nfo.underlying,
            exch_seg: "NFO",
            tick_size: String(Math.round((s.tick ?? 0.05) * 100 * 1e6) / 1e6),
            lotsize: String(s.nfo.lotSize),
            instrumenttype: "FUTIDX",
            expiry: s.nfo.expiry,
            strike: "-1.000000",
            freeze_qty: String(s.nfo.freezeQty),
          }
        : {
            token: s.token,
            symbol: `${s.symbol}-EQ`,
            name: s.symbol,
            exch_seg: "NSE",
            tick_size: String(Math.round((s.tick ?? 0.05) * 100 * 1e6) / 1e6),
            lotsize: "1",
            instrumenttype: "",
            expiry: "",
            strike: "-1.000000",
          },
    );
    // Angel's real scrip master ALWAYS carries NFO index futures, and since F4 the core (traded
    // exchanges NSE+NFO) refuses a refreshed master with none (P1 scrip_master_refresh_failed). An
    // equity-only day therefore gets one inert FUTIDX row: an unused token, expiring a year after
    // the sim day, never subscribed or configured.
    if (!this.rows.some((r) => r.exch_seg === "NFO" && r.instrumenttype === "FUTIDX")) {
      const exp = new Date(Date.parse(`${opts.date}T00:00:00Z`) + 365 * 86_400_000);
      const mon = ["JAN", "FEB", "MAR", "APR", "MAY", "JUN", "JUL", "AUG", "SEP", "OCT", "NOV", "DEC"][exp.getUTCMonth()]!;
      const dd = String(exp.getUTCDate()).padStart(2, "0");
      const yyyy = String(exp.getUTCFullYear());
      this.rows.push({
        token: "99990001",
        symbol: `SIMIDX${dd}${mon}${yyyy.slice(2)}FUT`,
        name: "SIMIDX",
        exch_seg: "NFO",
        tick_size: "10.000000",
        lotsize: "1",
        instrumenttype: "FUTIDX",
        expiry: `${dd}${mon}${yyyy}`,
        strike: "-1.000000",
        freeze_qty: "1801",
      });
    }
    // MCX M3b — the same for MCX: once MCX is enabled (M7) the refresh refuses a master with no MCX
    // FUTCOM rows, and Angel's real master always carries them. A day with none gets ONE inert row,
    // named outside the MCX spec table (so it never resolves or trades) and never configured.
    if (!this.rows.some((r) => r.exch_seg === "MCX" && r.instrumenttype === "FUTCOM")) {
      const exp = new Date(Date.parse(`${opts.date}T00:00:00Z`) + 365 * 86_400_000);
      const mon = ["JAN", "FEB", "MAR", "APR", "MAY", "JUN", "JUL", "AUG", "SEP", "OCT", "NOV", "DEC"][exp.getUTCMonth()]!;
      const dd = String(exp.getUTCDate()).padStart(2, "0");
      const yyyy = String(exp.getUTCFullYear());
      this.rows.push({
        token: "99990002",
        symbol: `SIMCOM${dd}${mon}${yyyy.slice(2)}FUT`,
        name: "SIMCOM",
        exch_seg: "MCX",
        tick_size: "100.000000",
        lotsize: "1",
        instrumenttype: "FUTCOM",
        expiry: `${dd}${mon}${yyyy}`,
        strike: "0.000000",
        freeze_qty: "100",
      });
    }
    // MCX M7 Part B — the same for NSE equity: Angel's master always carries equity rows and the refresh
    // refuses a download with none ("no equity rows"). An MCX-only day gets ONE inert, unconfigured row.
    if (!this.rows.some((r) => r.exch_seg === "NSE")) {
      this.rows.push({ token: "99990003", symbol: "SIMEQ-EQ", name: "SIMEQ", exch_seg: "NSE", tick_size: "5.000000", lotsize: "1", instrumenttype: "", expiry: "", strike: "-1.000000" });
    }
    // MCX M7 Part B — a day trading MCX carries the option rows Angel's master has (the devolvement days).
    if (opts.symbols.some((s) => s.mcx)) this.rows.push(...mcxOptionRows());
    for (const s of opts.symbols) if (s.nfo) for (const a of [s.nfo.alertSymbol, ...(s.nfo.alsoAlertAs ?? [])]) this.priceKeys.set(a, s.symbol);
    for (const s of opts.symbols) if (s.mcx?.alertSymbol) for (const a of [s.mcx.alertSymbol, ...(s.mcx.alsoAlertAs ?? [])]) this.priceKeys.set(MCX_KEY_PREFIX + a, s.symbol);
    const source = opts.sources && opts.sources.length > 0 ? new CompositeSource([this.paths, ...opts.sources]) : this.paths;
    this.sim = new AngelSim({
      clock: this.clock,
      instruments: this.rows,
      source,
      date: opts.date,
      fill: { seed: opts.seed, ...(opts.fill ?? {}) },
      orderUpdateShape: opts.orderUpdateShape ?? "nested",
      ...(opts.nseSession !== undefined ? { session: opts.nseSession } : {}),
      ...(opts.mcxSession ? { mcxSession: opts.mcxSession } : {}),
      ...(opts.mcxRmsAt ? { mcxRmsAt: opts.mcxRmsAt } : {}),
      ...(opts.postClose ? { postClose: opts.postClose } : {}),
      ...(this.skip ? { tickOnSimClock: true, wsCounters: this.skip.ws, cadenceSpeedAt: (t: number) => this.cadence.speedAt(t) } : {}),
    });
  }

  /** fetch for the driver's own requests (skip clock: tracked, body read inside). */
  private get http(): (input: string | URL | Request, init?: RequestInit) => Promise<Response> {
    return this.skip ? this.skip.fetch : fetch;
  }

  /**
   * Pause a poll loop for `wallMs` of the old mode's wall time. Skip clock: the same SIM time at the
   * speed in force, as a sim timer — so the clock cannot jump past the next poll.
   */
  pollPause(wallMs = 50): Promise<void> {
    if (!this.skip) return new Promise((r) => setTimeout(r, wallMs));
    return this.clock.sleep(wallMs * this.cadence.speedAt(this.clock.now()));
  }

  /** Sim epoch ms of IST "HH:MM[:SS]" on the sim date. */
  at(hms: string): number {
    const t = hms.length === 5 ? `${hms}:00` : hms;
    return Date.parse(`${this.opts.date}T${t}+05:30`);
  }

  now(): number {
    return this.clock.now();
  }

  hhmmss(ms = this.now()): string {
    return new Date(ms + 5.5 * 3_600_000).toISOString().slice(11, 19);
  }

  sleepUntil(hms: string | number): Promise<void> {
    return this.clock.sleepUntil(typeof hms === "number" ? hms : this.at(hms));
  }

  /** Start angel-sim, seed the temp DB (settings + symbols), wait for the epoch, boot the core. */
  async boot(): Promise<void> {
    this.skip?.start();
    const urls = await this.sim.serve();
    const db = openDb(this.dbPath);
    settingsRepo.ensureDefault(db);
    settingsRepo.update(db, { ...this.opts.settings, webhookSecret: this.secret });
    if (this.opts.futuresSettings) futuresSettingsRepo.update(db, this.opts.futuresSettings);
    // MCX M7 Part B — the MCX master switch, where this build stores one (Part A). Otherwise MCX stays
    // off: every MCX entry SKIPs segment_disabled (the gates shut), and mcxOn says so.
    if (this.opts.mcxSettings && MCX_SWITCH_STORED) {
      futuresSettingsRepo.update(db, this.opts.mcxSettings as FuturesSettingsUpdate);
      this.mcxOn = this.opts.mcxSettings.mcxEnabled === true;
    }
    for (const s of this.opts.symbols) {
      if (s.mcx) {
        if (s.mcx.marginPerUnit !== undefined) this.sim.marginPerUnit.set(s.token, s.mcx.marginPerUnit);
        for (const alertSymbol of s.mcx.alertSymbol ? [s.mcx.alertSymbol, ...(s.mcx.alsoAlertAs ?? [])] : []) {
          symbolsRepo.upsert(db, {
            symbol: MCX_KEY_PREFIX + alertSymbol,
            enabled: true,
            product: "MIS",
            qty: 0,
            slPct: 1,
            targetPct: 2,
            bandLowerPct: 1,
            bandUpperPct: 1,
            paperMode: false,
            allowLong: true,
            allowShort: true,
            kind: "FUT",
            underlying: s.mcx.underlying,
            lots: 1,
            bandRef: "traded",
            ...(s.config ?? {}),
          });
        }
        continue;
      }
      if (s.nfo) {
        if (s.nfo.marginPerUnit !== undefined) this.sim.marginPerUnit.set(s.token, s.nfo.marginPerUnit);
        for (const alertSymbol of [s.nfo.alertSymbol, ...(s.nfo.alsoAlertAs ?? [])]) {
          symbolsRepo.upsert(db, {
            symbol: alertSymbol,
            enabled: true,
            product: "MIS",
            qty: 0,
            slPct: 1,
            targetPct: 2,
            bandLowerPct: 1,
            bandUpperPct: 1,
            paperMode: false,
            allowLong: true,
            allowShort: true,
            kind: "FUT",
            underlying: s.nfo.underlying,
            lots: 1,
            bandRef: "traded",
            ...(s.config ?? {}),
          });
        }
        continue;
      }
      symbolsRepo.upsert(db, {
        symbol: s.symbol,
        enabled: true,
        product: "MIS",
        qty: 10,
        slPct: 1,
        targetPct: 2,
        bandLowerPct: 1,
        bandUpperPct: 1,
        paperMode: false,
        allowLong: true,
        allowShort: false,
        ...(s.config ?? {}),
      });
    }
    db.close();
    const port = await freePort();
    this.core = new CoreProcess({
      workDir: this.dir,
      env: {
        BASTRADE_INSTANCE: "test",
        PORT: String(port),
        BIND_HOST: "127.0.0.1",
        DB_PATH: this.dbPath,
        DASHBOARD_PASSWORD: this.password,
        SESSION_SECRET: randomBytes(32).toString("hex"),
        ANGEL_API_KEY: "sim-api-key",
        ANGEL_CLIENT_CODE: "SIM001",
        ANGEL_MPIN: "0000",
        ANGEL_TOTP_SECRET: "JBSWY3DPEHPK3PXP",
        ANGEL_REST_BASE_URL: urls.rest,
        ANGEL_WS_URL: urls.ws,
        ANGEL_ORDER_UPDATE_URL: urls.orderUpdates,
        ANGEL_INSTRUMENT_MASTER_URL: urls.scripMaster,
        ANGEL_INSTRUMENT_MASTER_CACHE_PATH: join(this.dir, "scripmaster.json"),
        // angel-sim echoes ordertag in the book and the pushes (what the live canary must PROVE for Angel).
        ORDERTAG_ECHO_VERIFIED: "1",
        AUTO_MINT_SESSION: "1",
        RECORDER_ENABLED: "0",
        SIM_CLOCK: this.clock.toEnv(),
        ...(this.skip ? { SIM_CLOCK_SKIP_SHM: this.skip.shm.path } : {}),
        ...(this.opts.coreEnv ?? {}),
      },
      ...(this.skip ? { hooks: skipHooks(this.skip) } : {}),
    });
    await this.clock.sleepUntil(this.clock.spec.segments[0]!.at);
    await this.core.start();
    this.skip?.release("boot");
  }

  /**
   * Stop the core and angel-sim, then remove the temp dir (unless keepDir). The dir is removed even if
   * a stop throws; the first error is re-thrown after the cleanup. Idempotent.
   */
  async shutdown(): Promise<void> {
    liveWorlds.delete(this);
    this.skip?.hold("shutdown");
    let failure: unknown = null;
    try {
      if (this.core?.running) await this.core.stop(15_000);
    } catch (e) {
      failure = e;
    }
    try {
      await this.sim.stop();
    } catch (e) {
      failure ??= e;
    }
    this.skip?.stop();
    if (!this.opts.keepDir) rmSync(this.dir, { recursive: true, force: true });
    if (failure !== null) throw failure;
  }

  // ── the dashboard API (as the trader / the operator) ─────────────────────────────────────

  async api(path: string, init: RequestInit = {}): Promise<Response> {
    if (!this.cookie) {
      const r = await this.http(`${this.core.url}/api/login`, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ password: this.password }), redirect: "manual" });
      const set = r.headers.get("set-cookie");
      if (r.status !== 200 || !set) throw new Error(`dashboard login failed: HTTP ${r.status}`);
      this.cookie = set.split(";")[0]!;
    }
    const res = await this.http(`${this.core.url}${path}`, { ...init, headers: { ...(init.headers ?? {}), cookie: this.cookie }, redirect: "manual" });
    if (res.status === 401) {
      this.cookie = null; // a restarted core: log in again once
      return this.api(path, init);
    }
    return res;
  }

  async confirmCapital(amount: number, futMarginBudget?: number): Promise<void> {
    const body = futMarginBudget !== undefined ? { amount, futMarginBudget } : { amount };
    const r = await this.api("/api/capital", { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify(body) });
    if (r.status !== 200) throw new Error(`capital confirm failed: HTTP ${r.status} ${await r.text()}`);
  }

  async trace(traceId: string): Promise<TraceTimeline | null> {
    const r = await this.api(`/api/traces/${encodeURIComponent(traceId)}`);
    if (r.status !== 200) return null;
    return (await r.json()) as TraceTimeline;
  }

  // ── alerts (tv-emulate, in-process; its clock is the sim clock) ──────────────────────────

  async alert(label: string, o: AlertOptions): Promise<AlertResult> {
    const now = this.now();
    const key = configKeyOf(o.symbol, o.exchange);
    const price = o.price ?? this.sim.ltp(this.priceKeys.get(key) ?? o.symbol) ?? 0;
    const bar = o.barTime ?? new Date(Math.floor(now / 60_000) * 60_000);
    const opts: EmulatorOptions = {
      mode: o.mode ?? "one",
      url: `${this.core.url}/webhook`,
      symbol: o.symbol,
      action: o.action,
      price: Math.round(price * 100) / 100,
      barTime: bar.toISOString(),
      ...(o.exchange ? { exchange: o.exchange } : {}),
      ...(o.strategyId ? { strategyId: o.strategyId } : {}),
      interval: "5",
      speed: 1,
      sides: "both",
      dryRun: false,
      follow: o.mode !== "bad-secret",
      iKnowThisIsProd: false,
    };
    const lines: string[] = [];
    const report = await runEmulator(opts, {
      env: { TV_EMULATE_SECRET: this.secret, CORE_DASHBOARD_PASSWORD: this.password },
      now: () => new Date(this.now() - (o.firedAgoMs ?? 0)),
      log: (l) => lines.push(l),
      ...(this.skip ? { fetch: this.http as typeof fetch, sleep: (ms: number) => this.pollPause(ms) } : {}),
    });
    const last = report.sends[report.sends.length - 1];
    const res: AlertResult = {
      label,
      sends: report.sends,
      traceId: report.sends[0]?.traceId ?? null,
      decision: last?.outcome ?? null,
      sentAt: now,
    };
    if (!report.ok && o.mode !== "bad-secret") res.decision ??= { decision: null, reason: `emulator: ${report.failures.join("; ")}`, state: null };
    this.alerts.push(res);
    return res;
  }

  /** Poll an alert's trace until the worker has decided (inbox.done) or `untilSim` passes. */
  async decision(a: AlertResult, untilSimMs: number): Promise<AlertResult["decision"]> {
    if (!a.traceId) return a.decision;
    for (;;) {
      const t = await this.trace(a.traceId);
      const done = t?.events.find((e) => e.stage === "inbox.done");
      if (done) {
        const x = done.attrs ?? {};
        a.decision = {
          decision: typeof x.decision === "string" ? x.decision : null,
          reason: typeof x.reason === "string" ? x.reason : null,
          state: typeof x.state === "string" ? x.state : null,
        };
        return a.decision;
      }
      if (this.now() > untilSimMs) return a.decision;
      await this.pollPause();
    }
  }

  /** The position the alert's trace opened (exit reason, P&L, legs), re-read now. */
  async position(a: AlertResult): Promise<Record<string, unknown> | null> {
    if (!a.traceId) return null;
    return (await this.trace(a.traceId))?.position ?? null;
  }

  // ── read-only DB views (the temp DB; never the production one) ───────────────────────────

  /**
   * MCX M7 Part B — a write to the temp DB (a drill changing the world, e.g. the trader disabling a
   * symbol while the core is down). Never the production DB.
   */
  writeDb<T>(fn: (db: Database) => T): T {
    const db = new Database(this.dbPath);
    try {
      db.exec("PRAGMA busy_timeout = 2000");
      return fn(db);
    } finally {
      db.close();
    }
  }

  readDb<T>(fn: (db: Database) => T): T {
    const db = new Database(this.dbPath, { readonly: true });
    try {
      db.exec("PRAGMA busy_timeout = 2000");
      return fn(db);
    } finally {
      db.close();
    }
  }
}
