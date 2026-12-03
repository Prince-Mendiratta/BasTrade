// R5 — release-folder deploys with a market-hours guard, a health gate and rollback (audit 05 §4.9,
// R15). The sequence, and what a failure at each step leaves behind:
//
//   1. lock            <root>/.deploy.lock (one deploy/rollback at a time; a dead holder is stale)
//   2. guard           refused 08:40–15:40 IST on trading days unless --emergency --reason (logged)
//   3. source          a commit/tag that exists on origin (git.ts) → releases/.build-<name>/
//   4. build           its own node_modules (core + web), web build, runtime binaries, its systemd
//                      units rendered for this root and user into units/ (build.ts, units.ts)
//   5. pre-flight      the release's tests (+ sims) with NO shared state linked in yet
//   6. finalize        shared links (.env, data/, web/.env, web/data/), RELEASE.json, read-only,
//                      rename to releases/<name>            ── any failure so far: build dir removed,
//                                                              nothing else touched
//   7. guard again     the build may have taken minutes
//   8. DB              pre-deploy snapshot of both DBs, then the NEW code migrates a COPY
//                                                           ── failure: release kept, not switched
//   9. switch          `current` flipped atomically; history line
//  10. restart         core, then web
//  11. health gate     core READY + dashboard login page ── failure: release marked FAILED, `current`
//                                                           flipped back, both restarted, re-checked
//  12. prune           keep the newest N releases (never current or the rollback target)
//
// rollback(): flip `current` to the previous healthy release (or --to), optionally restoring the
// pre-deploy DB snapshot first (with a safety snapshot of the live DB), after an explicit confirmation.

import { appendFileSync, closeSync, existsSync, mkdirSync, openSync, readFileSync, readlinkSync, realpathSync, renameSync, rmSync, symlinkSync, unlinkSync, writeFileSync, writeSync } from "node:fs";
import { hostname, userInfo } from "node:os";
import { join } from "node:path";
import type { TradingCalendar } from "../../../src/util/calendar.ts";
import type { AlertSink } from "./alert.ts";
import { migrateOnCopy, predeployBackup, predeployDir, prunePredeploy, swapDbFile } from "./dbstep.ts";
import type { HealthResult } from "./health.ts";
import { deployWindow, guardDecision } from "./marketGuard.ts";
import type { OpsSchedule } from "./schedule.ts";
import { holdMaintenance, maintenancePath } from "./maintenance.ts";
import {
  MANIFEST,
  FAILED_MARKER,
  ROLLED_BACK_MARKER,
  deployPaths,
  flipCurrent,
  listReleases,
  makeReadOnly,
  makeWritable,
  markRelease,
  readCurrent,
  releaseName,
  removeRelease,
  selectPrunable,
  selectRollbackTarget,
} from "./releases.ts";
import { START, type ServiceController, type ServiceIdentity, type Unit } from "./services.ts";
import type { ReleaseUnits } from "./units.ts";
import { snapshotSqlite } from "./snapshot.ts";

export type Log = (event: string, data?: Record<string, unknown>) => void;

export interface Source {
  resolve(): Promise<{ sha: string; ref: string; kind: string; warnings: string[] }>;
  export(sha: string, dest: string): Promise<void>;
}

export interface BuildInfo {
  runtimes: Record<string, unknown>;
  lockfiles?: Record<string, string>;
  /** The systemd units rendered into the release (units.ts); null when the tree has no templates. */
  units?: ReleaseUnits | null;
  steps: { name: string; ms: number }[];
}

export interface DeployDeps {
  root: string;
  now: () => Date;
  calendar: TradingCalendar;
  log: Log;
  source: Source;
  builder: { build(releaseDir: string, log: Log): Promise<BuildInfo> };
  /** null = tests skipped (needs DeployOptions.skipTestsReason). */
  preflight: { run(releaseDir: string, log: Log): Promise<{ steps: { name: string; ms: number }[] }> } | null;
  services: ServiceController;
  /** wait(): poll until healthy or the deadline. once(): a single check (the stability window). */
  health: { wait(): Promise<HealthResult>; once?(): Promise<HealthResult> };
  /**
   * After the health gate passes, keep watching this long (default 30 s): every check must stay
   * healthy (when health.once exists) and both units must keep the SAME pid and restart count — a
   * release that crashes and is restarted by systemd right after the gate is caught (review MED-5).
   */
  stabilityMs?: number;
  /** The SHARED database paths (what the running core and dashboard use). */
  db: { coreDb: string; authDb: string | null };
  /** Releases to keep (≥ 2). */
  keep: number;
  alert?: AlertSink;
  /** Pre-deploy DB snapshots to keep (default 10). */
  keepPredeploy?: number;
  /** The quiet windows (deploy/ops-schedule.json + OPS_* env); default: the NSE rule. */
  schedule?: OpsSchedule;
  /** The maintenance flag R4's watchdog honours (default <root>/shared/MAINTENANCE). */
  maintenanceFile?: string;
}

export interface DeployOptions {
  emergency: boolean;
  reason?: string;
  skipTestsReason?: string;
  /** Build, pre-flight and finalize the release, then stop: no DB step, no switch, no restart. */
  buildOnly?: boolean;
}

export interface DeployOutcome {
  status: "deployed" | "built" | "rolled_back" | "refused" | "failed";
  release?: string;
  previous?: string | null;
  message: string;
  health?: HealthResult;
}

interface HistoryLine {
  at: string;
  action: "deploy" | "auto-rollback" | "rollback" | "recovered";
  from: string | null;
  to: string;
  sha?: string;
  ok: boolean;
  user: string;
  emergency?: boolean;
  reason?: string;
  detail?: string;
}

const errText = (e: unknown): string => (e instanceof Error ? e.message : String(e));

/** What failed in a health result ("core: …; web: …"), for messages and the history. */
export function healthProblem(h: HealthResult): string {
  const parts: string[] = [];
  if (!h.core.ok) parts.push(`core: ${h.core.detail}`);
  if (h.web && !h.web.ok) parts.push(`web: ${h.web.detail}`);
  return parts.join("; ") || "ok";
}
const whoami = (): string => {
  try {
    return userInfo().username;
  } catch {
    return "unknown";
  }
};

function appendHistory(root: string, h: HistoryLine): void {
  const logs = deployPaths(root).logs;
  mkdirSync(logs, { recursive: true });
  appendFileSync(join(logs, "history.jsonl"), `${JSON.stringify(h)}\n`);
}

function lastHistory(root: string): HistoryLine | null {
  const p = join(deployPaths(root).logs, "history.jsonl");
  if (!existsSync(p)) return null;
  const lines = readFileSync(p, "utf8").trim().split("\n").filter(Boolean);
  try {
    return lines.length ? (JSON.parse(lines[lines.length - 1]!) as HistoryLine) : null;
  } catch {
    return null;
  }
}

// ── the in-flight marker: an interrupted deploy / rollback is finished next time ───────────────

/**
 * Written just before `current` flips, removed once the outcome is settled (deployed, rolled back,
 * failed). A Ctrl-C, an SSH drop (SIGHUP), a kill -9 or an OOM kill between the switch and the end of
 * the health gate leaves it behind, naming an UNVERIFIED release. The next deploy / rollback (or
 * `deploy.ts --recover`) finds it and finishes the job: it re-runs the gate on `current` and keeps it
 * if healthy, else marks it FAILED and rolls back to the release that ran before.
 */
export const INFLIGHT_FILE = "logs/inflight.json";

interface Inflight {
  action: "deploy" | "rollback";
  release: string;
  previous: string | null;
  pid: number;
  startedAt: string;
}

function writeInflight(root: string, f: Omit<Inflight, "pid" | "startedAt">): void {
  mkdirSync(deployPaths(root).logs, { recursive: true });
  writeFileSync(join(root, INFLIGHT_FILE), JSON.stringify({ ...f, pid: process.pid, startedAt: new Date().toISOString() }));
}

function clearInflight(root: string): void {
  rmSync(join(root, INFLIGHT_FILE), { force: true });
}

const pidAlive = (pid: number): boolean => {
  try {
    process.kill(pid, 0);
    return true;
  } catch (e) {
    return (e as NodeJS.ErrnoException).code === "EPERM";
  }
};

export interface RecoverOutcome {
  status: "completed" | "rolled_back" | "failed" | "busy" | "blocked";
  release: string;
  message: string;
}

/**
 * Recover an interrupted deploy / rollback (takes the deploy lock). null when there is nothing to do.
 * It restarts services (and may roll back), so it obeys the quiet windows like a deploy: inside one,
 * only with --emergency + a reason; otherwise it reports `blocked` and touches nothing.
 */
export async function recoverInflight(deps: DeployDeps, o: { emergency: boolean; reason?: string }): Promise<RecoverOutcome | null> {
  let unlock: (() => void) | null = null;
  try {
    unlock = acquireLock(deps.root);
  } catch (e) {
    return { status: "busy", release: "", message: errText(e) };
  }
  try {
    return await recoverLocked(deps, mayAct(deps, o));
  } finally {
    unlock();
  }
}

/** May recovery switch / restart now? (the quiet-window rule, with --emergency + a reason as the override) */
function mayAct(deps: DeployDeps, o: { emergency: boolean; reason?: string | undefined }): boolean {
  const d = guardDecision(deployWindow(deps.now(), deps.calendar, deps.schedule ? { schedule: deps.schedule } : {}), { emergency: o.emergency, reason: o.reason });
  if (d.emergencyUsed) deps.log("emergency_override", { stage: "recovery", reason: o.reason?.trim(), user: whoami() });
  return d.allow;
}

async function recoverLocked(deps: DeployDeps, act: boolean): Promise<RecoverOutcome | null> {
  const path = join(deps.root, INFLIGHT_FILE);
  if (!existsSync(path)) return null;
  let inf: Inflight;
  try {
    inf = JSON.parse(readFileSync(path, "utf8")) as Inflight;
  } catch {
    deps.log("inflight_unreadable", { path });
    clearInflight(deps.root);
    return null;
  }
  if (inf.pid !== process.pid && pidAlive(inf.pid)) return { status: "busy", release: inf.release, message: `pid ${inf.pid} is still running` };
  const user = whoami();
  const current = readCurrent(deps.root);
  deps.log("inflight_detected", { ...inf, current });
  if (!act) {
    // Review-r5 final MED (a): recovery switches / restarts, so never inside a quiet window unasked.
    deps.log("inflight_blocked", { release: inf.release, current });
    return {
      status: "blocked",
      release: inf.release,
      message: `refused: an interrupted ${inf.action} of ${inf.release} must be recovered first (current ${current ?? "(none)"} is UNVERIFIED), and this is inside a quiet window. Run \`deploy.ts --recover --emergency --reason "<why>"\` now, or \`deploy.ts --recover\` after the window. Nothing was changed.`,
    };
  }
  const maint = holdMaintenance(deps.maintenanceFile ?? maintenancePath(deps.root, {}), `recover an interrupted ${inf.action} of ${inf.release}`);
  try {
    // Review-r5 final MED (b): the killed run may have died after the flip but before the restart, so
    // the processes may still run the OLD code. Restart both units first: the gate then checks the
    // code that will actually run.
    let h: HealthResult;
    try {
      await restartAll(deps.services);
      deps.log("inflight_restarted", { current });
      h = await deps.health.wait();
    } catch (e) {
      h = { ok: false, core: { ok: false, via: null, detail: `restart failed: ${errText(e)}` }, web: null, ms: 0 };
    }
    const unstable = h.ok ? await stabilityProblem(deps) : null;
    if (h.ok && !unstable) {
      deps.log("inflight_completed", { release: current });
      appendHistory(deps.root, { at: deps.now().toISOString(), action: "recovered", from: inf.previous, to: current ?? inf.release, ok: true, user, detail: `interrupted ${inf.action} finished: health gate passed` });
      clearInflight(deps.root);
      return { status: "completed", release: current ?? inf.release, message: `the interrupted ${inf.action} of ${inf.release} is complete: ${current} passed the health gate` };
    }
    const problem = unstable ?? healthProblem(h);
    // Only an interrupted DEPLOY is rolled back automatically, and only if `current` is still its release.
    if (inf.action === "deploy" && current === inf.release && inf.previous && listReleases(deps.root).some((r) => r.name === inf.previous && r.complete)) {
      markRelease(deps.root, inf.release, FAILED_MARKER, { reason: "interrupted deploy failed its health gate on recovery", detail: problem });
      deps.log("inflight_rolling_back", { from: inf.release, to: inf.previous, problem });
      const back = await switchAndCheck(deps, inf.previous);
      appendHistory(deps.root, { at: deps.now().toISOString(), action: "auto-rollback", from: inf.release, to: inf.previous, ok: back.ok, user, detail: `interrupted deploy: ${problem}` });
      await deps.alert?.(back.ok ? "deploy_failed" : "rollback_failed", {
        why: `an interrupted deploy of ${inf.release} failed its health gate on recovery (${problem}); ${back.ok ? `rolled back to ${inf.previous}` : `the rollback to ${inf.previous} ALSO failed (${healthProblem(back)})`}`,
        fix: back.ok ? "The old version is back. See logs/deploy.log." : "ACT NOW: check the positions in the Angel app; `rollback.ts --list` / `--to` (docs/runbooks/deploy.md §5).",
        release: inf.release,
      });
      deps.log(back.ok ? "inflight_rolled_back" : "inflight_rollback_failed", { from: inf.release, to: inf.previous });
      clearInflight(deps.root);
      return { status: back.ok ? "rolled_back" : "failed", release: inf.release, message: `interrupted deploy of ${inf.release} failed health (${problem}); ${back.ok ? "rolled back" : "rollback failed"} to ${inf.previous}` };
    }
    await deps.alert?.("rollback_failed", {
      why: `an interrupted ${inf.action} of ${inf.release} left ${current ?? "(no current)"} unhealthy (${problem}); nothing safe to roll back to automatically`,
      fix: "ACT NOW: check the positions in the Angel app; `rollback.ts --list` / `--to` (docs/runbooks/deploy.md §5).",
      release: inf.release,
    });
    clearInflight(deps.root);
    return { status: "failed", release: inf.release, message: `interrupted ${inf.action}: ${current} is unhealthy (${problem}); not rolled back automatically` };
  } finally {
    maint.release();
  }
}

// ── the lock ────────────────────────────────────────────────────────────────────────────────

function acquireLock(root: string): () => void {
  const path = join(root, ".deploy.lock");
  for (let attempt = 0; attempt < 2; attempt++) {
    try {
      const fd = openSync(path, "wx");
      writeSync(fd, JSON.stringify({ pid: process.pid, at: new Date().toISOString(), user: whoami() }));
      closeSync(fd);
      return () => rmSync(path, { force: true });
    } catch (e) {
      if ((e as NodeJS.ErrnoException).code !== "EEXIST") throw e;
      let pid = 0;
      try {
        pid = (JSON.parse(readFileSync(path, "utf8")) as { pid: number }).pid;
      } catch {
        /* unreadable lock: treat as stale */
      }
      let alive = false;
      if (pid > 0) {
        try {
          process.kill(pid, 0);
          alive = true;
        } catch (k) {
          alive = (k as NodeJS.ErrnoException).code === "EPERM";
        }
      }
      if (alive) throw new Error(`another deploy/rollback is running (pid ${pid}; lock ${path})`);
      unlinkSync(path);
    }
  }
  throw new Error(`could not take the deploy lock ${path}`);
}

// ── shared links ────────────────────────────────────────────────────────────────────────────

/** release-relative link → shared-relative target. Relative links keep the root relocatable. */
export const SHARED_LINKS: readonly { link: string; target: string; dir: boolean }[] = [
  { link: ".env", target: ".env", dir: false },
  { link: "data", target: "data", dir: true },
  { link: "web/.env", target: "web.env", dir: false },
  { link: "web/data", target: "web-data", dir: true },
];

function linkShared(releaseDir: string, sharedDir: string): void {
  for (const d of ["data", "web-data", "backups"]) mkdirSync(join(sharedDir, d), { recursive: true });
  for (const l of SHARED_LINKS) {
    const at = join(releaseDir, l.link);
    if (existsSync(at)) throw new Error(`the release already contains ${l.link}; shared state must never be in git`);
    mkdirSync(join(at, ".."), { recursive: true });
    const depth = l.link.split("/").length; // releases/<name>/<link…>
    symlinkSync(`${"../".repeat(depth + 1)}shared/${l.target}`, at);
  }
}

// ── health-gated switch ─────────────────────────────────────────────────────────────────────

async function restartAll(services: ServiceController): Promise<void> {
  await services.restart("core");
  await services.restart("web");
}

async function switchAndCheck(deps: DeployDeps, to: string): Promise<HealthResult> {
  flipCurrent(deps.root, to);
  deps.log("switched", { current: to });
  try {
    await restartAll(deps.services);
  } catch (e) {
    deps.log("restart_failed", { error: errText(e) });
    return { ok: false, core: { ok: false, via: null, detail: `restart failed: ${errText(e)}` }, web: null, ms: 0 };
  }
  const h = await deps.health.wait();
  deps.log(h.ok ? "health_ok" : "health_failed", { release: to, core: h.core, web: h.web, ms: h.ms });
  if (!h.ok) return h;
  const unstable = await stabilityProblem(deps);
  if (unstable) {
    deps.log("stability_failed", { release: to, problem: unstable });
    return { ok: false, core: { ok: false, via: null, detail: `unstable after the health gate: ${unstable}` }, web: h.web, ms: h.ms };
  }
  deps.log("stability_ok", { release: to, ms: deps.stabilityMs ?? DEFAULT_STABILITY_MS });
  return h;
}

export const DEFAULT_STABILITY_MS = 30_000;

/** null when both units kept their pid / restart count and stayed healthy for stabilityMs. */
async function stabilityProblem(deps: DeployDeps): Promise<string | null> {
  const total = deps.stabilityMs ?? DEFAULT_STABILITY_MS;
  if (total <= 0) return null;
  const units: Unit[] = ["core", "web"];
  const fmt = (i: ServiceIdentity): string => `pid ${i.pid ?? "(none)"}, restarts ${i.restarts ?? "?"}`;
  const base = new Map<Unit, ServiceIdentity>();
  for (const u of units) base.set(u, await deps.services.identity(u));
  for (const u of units) if (base.get(u)!.pid === null) return `${u} is not running`;
  const step = Math.max(100, Math.min(2000, Math.floor(total / 5)));
  const t0 = performance.now();
  while (performance.now() - t0 < total) {
    await new Promise((r) => setTimeout(r, Math.min(step, Math.max(0, total - (performance.now() - t0)))));
    for (const u of units) {
      const now = await deps.services.identity(u);
      const was = base.get(u)!;
      if (now.pid !== was.pid || (was.restarts !== null && now.restarts !== was.restarts)) {
        return `${u} changed from ${fmt(was)} to ${fmt(now)} within ${Math.round((performance.now() - t0) / 1000)} s (it crashed)`;
      }
    }
    if (deps.health.once) {
      const h = await deps.health.once();
      if (!h.ok) return healthProblem(h);
    }
  }
  return null;
}

// ── deploy ──────────────────────────────────────────────────────────────────────────────────

export async function deploy(deps: DeployDeps, opts: DeployOptions): Promise<DeployOutcome> {
  const paths = deployPaths(deps.root);
  mkdirSync(paths.releases, { recursive: true });
  mkdirSync(paths.logs, { recursive: true });
  let release: (() => void) | null = null;
  try {
    release = acquireLock(deps.root);
  } catch (e) {
    return { status: "refused", message: errText(e) };
  }
  const user = whoami();
  let buildDir: string | null = null;
  try {
    // An interrupted deploy / rollback is finished (or rolled back) BEFORE anything new happens — but
    // only where a deploy itself would be allowed (the quiet window, or --emergency).
    const recovered = await recoverLocked(deps, mayAct(deps, opts));
    if (recovered?.status === "blocked") return { status: "refused", message: recovered.message };
    if (recovered) deps.log("inflight_recovered", { ...recovered });
    const guard = (stage: string): DeployOutcome | null => {
      const d = guardDecision(deployWindow(deps.now(), deps.calendar, deps.schedule ? { schedule: deps.schedule } : {}), { emergency: opts.emergency, reason: opts.reason });
      if (!d.allow) {
        deps.log("refused_market_hours", { stage, message: d.message, schedule: deps.schedule?.source ?? "built-in default" });
        return { status: "refused", message: d.message };
      }
      if (d.emergencyUsed) deps.log("emergency_override", { stage, reason: opts.reason?.trim(), user, message: d.message });
      return null;
    };
    const g1 = guard("start");
    if (g1) return g1;
    if (!deps.preflight && !opts.skipTestsReason?.trim()) {
      return { status: "refused", message: "refused: skipping the tests needs a reason (--skip-tests --tests-reason \"<why>\")" };
    }
    // Review MED-6: a release already runs, so the core DB must exist. A missing file means a wrong
    // DB_PATH (a typo), and the new core would start on an EMPTY DB (no positions, no lockouts).
    const running = readCurrent(deps.root);
    if (!opts.buildOnly && running && !existsSync(deps.db.coreDb)) {
      deps.log("refused_db_missing", { coreDb: deps.db.coreDb, current: running });
      return { status: "refused", message: `refused: the core DB ${deps.db.coreDb} does not exist, but ${running} is running — check DB_PATH in shared/.env (a new core would start on an empty DB)` };
    }

    const src = await deps.source.resolve();
    for (const w of src.warnings) deps.log("source_warning", { warning: w });
    const name = releaseName(deps.now(), src.sha);
    const previous = readCurrent(deps.root);
    deps.log("deploy_start", { release: name, sha: src.sha, ref: src.ref, kind: src.kind, previous, user, host: hostname() });
    buildDir = join(paths.releases, `.build-${name}`);
    rmSync(buildDir, { recursive: true, force: true });
    mkdirSync(buildDir, { recursive: true });
    await deps.source.export(src.sha, buildDir);
    const build = await deps.builder.build(buildDir, deps.log);
    let preflight: { steps: { name: string; ms: number }[] } | { skipped: string };
    if (deps.preflight) {
      try {
        preflight = await deps.preflight.run(buildDir, deps.log);
      } catch (e) {
        throw new Error(`pre-flight failed: ${errText(e)}`);
      }
      deps.log("preflight_ok", { steps: preflight.steps });
    } else {
      preflight = { skipped: opts.skipTestsReason!.trim() };
      deps.log("preflight_skipped", { reason: opts.skipTestsReason!.trim(), user });
    }
    linkShared(buildDir, paths.shared);
    const manifest = {
      name,
      sha: src.sha,
      ref: src.ref,
      kind: src.kind,
      builtAt: deps.now().toISOString(),
      builtBy: user,
      host: hostname(),
      warnings: src.warnings,
      build,
      preflight,
      start: START,
      shared: SHARED_LINKS,
      ...(opts.emergency ? { emergency: { reason: opts.reason?.trim() ?? "" } } : {}),
    };
    writeFileSync(join(buildDir, MANIFEST), `${JSON.stringify(manifest, null, 2)}\n`);
    const finalDir = join(paths.releases, name);
    renameSync(buildDir, finalDir);
    buildDir = null;
    // Immutable from here: an accidental `rm -rf …/node_modules` by this user now fails (EACCES).
    makeReadOnly(finalDir);
    deps.log("release_built", { release: name });
    if (opts.buildOnly) return { status: "built", release: name, previous, message: `built ${name} (not switched; build-only)` };

    const g2 = guard("switch");
    if (g2) return { ...g2, release: name, previous };

    // DB: snapshot before the switch, then the new code migrates a COPY.
    const pre = predeployBackup(paths.shared, name, deps.db);
    deps.log("predeploy_backup", { dir: pre.dir, core: pre.core !== null, auth: pre.auth !== null });
    if (pre.core) {
      const m = await migrateOnCopy(finalDir, pre.core, pre.dir);
      if (!m.ok) {
        deps.log("migrate_copy_failed", { release: name, error: m.error });
        await deps.alert?.("deploy_failed", {
          why: `deploy of ${name} stopped: the migration failed on a copy of the DB (nothing was switched)`,
          fix: "Nothing to undo; the old version is still running. See logs/deploy.log and docs/runbooks/deploy.md.",
          release: name,
          stage: "migration on a copy",
          error: m.error,
        });
        return { status: "failed", release: name, previous, message: `the migration failed on a copy of the DB (nothing switched): ${m.error}` };
      }
      deps.log("migrate_copy_ok", { release: name, ms: m.ms, tables: m.tables });
    } else {
      deps.log("migrate_copy_skipped", { reason: "no core DB yet" });
    }

    // R4 watchdog: hands off while we stop / restart (removed in finally, by the exit hook and by the CLI's signal handlers).
    const maint = holdMaintenance(deps.maintenanceFile ?? maintenancePath(deps.root, {}), `deploy ${name} (${src.ref})`);
    deps.log("maintenance_flag", { path: maint.path, created: maint.created });
    try {
      const emergencyFields = opts.emergency && opts.reason?.trim() ? { emergency: true, reason: opts.reason.trim() } : {};
      writeInflight(deps.root, { action: "deploy", release: name, previous });
      const h = await switchAndCheck(deps, name);
      appendHistory(deps.root, { at: deps.now().toISOString(), action: "deploy", from: previous, to: name, sha: src.sha, ok: h.ok, user, ...emergencyFields });
      if (h.ok) {
        clearInflight(deps.root);
        await pruneReleases(deps, name, previous);
        return { status: "deployed", release: name, previous, message: `deployed ${name} (health ${h.ms} ms)`, health: h };
      }

      // ── auto-rollback ──
      markRelease(deps.root, name, FAILED_MARKER, { reason: "health gate", core: h.core, web: h.web });
      await deps.alert?.("deploy_failed", {
        why: `deploy of ${name} failed the health gate (${healthProblem(h)})${previous ? `; rolling back to ${previous}` : "; no previous release"}`,
        fix: previous ? "Watch for a rollback_failed alert; if none comes, the old version is back. See docs/runbooks/deploy.md." : "First deploy: follow docs/runbooks/first-migration.md (rollback).",
        release: name,
        stage: "health gate",
        core: h.core.detail,
        web: h.web?.detail ?? null,
        rollbackTo: previous,
      });
      if (!previous) {
        clearInflight(deps.root);
        return {
          status: "failed",
          release: name,
          previous,
          message: `the health gate failed (${healthProblem(h)}) and there is no previous release to roll back to (first deploy): follow the first-migration runbook's rollback`,
          health: h,
        };
      }
      deps.log("auto_rollback", { from: name, to: previous });
      const back = await switchAndCheck(deps, previous);
      appendHistory(deps.root, { at: deps.now().toISOString(), action: "auto-rollback", from: name, to: previous, ok: back.ok, user, detail: healthProblem(h) });
      clearInflight(deps.root);
      if (!back.ok) {
        await deps.alert?.("rollback_failed", {
          why: `automatic rollback from ${name} to ${previous} ALSO failed its health check (${healthProblem(back)})`,
          fix: "ACT NOW: check the positions in the Angel app; then `rollback.ts --list` / `--to` (docs/runbooks/deploy.md §5).",
          from: name,
          to: previous,
          core: back.core.detail,
          web: back.web?.detail ?? null,
        });
        return { status: "failed", release: name, previous, message: `health failed for ${name} AND for the rollback to ${previous} (${healthProblem(back)}). ACT NOW.`, health: back };
      }
      return { status: "rolled_back", release: name, previous, message: `${name} failed the health gate (${healthProblem(h)}); rolled back to ${previous}`, health: h };
    } finally {
      maint.release();
    }
  } catch (e) {
    deps.log("deploy_failed", { error: errText(e) });
    await deps.alert?.("deploy_failed", {
      why: `deploy stopped before the switch: ${errText(e).split("\n")[0]}`,
      fix: "Nothing to undo; the old version is still running. See logs/deploy.log.",
      stage: "build",
      error: errText(e),
    });
    return { status: "failed", message: errText(e) };
  } finally {
    if (buildDir && existsSync(buildDir)) {
      makeWritable(buildDir);
      rmSync(buildDir, { recursive: true, force: true });
    }
    release?.();
  }
}

/** The releases the running core / web processes were started from (their cwd), best effort. */
export async function releasesInUse(deps: DeployDeps): Promise<string[]> {
  const dir = `${realpathSync(deployPaths(deps.root).releases)}/`;
  const out = new Set<string>();
  for (const u of ["core", "web"] as const) {
    try {
      const { pid } = await deps.services.identity(u);
      if (!pid) continue;
      const cwd = readlinkSync(`/proc/${pid}/cwd`);
      if (cwd.startsWith(dir)) out.add(cwd.slice(dir.length).split("/")[0]!);
    } catch {
      /* unreadable: protect nothing extra for this unit */
    }
  }
  return [...out].sort();
}

/** Keep the newest N releases + current, previous, the rollback target and any release still RUNNING. */
export async function pruneReleases(deps: DeployDeps, current: string, previous: string | null): Promise<string[]> {
  const pruned: string[] = [];
  try {
    const releases = listReleases(deps.root);
    const target = selectRollbackTarget({ releases, current });
    const inUse = await releasesInUse(deps);
    const protect = [current, ...(previous ? [previous] : []), ...(target.ok ? [target.name] : []), ...inUse];
    for (const n of selectPrunable(releases, { keep: deps.keep, protect })) {
      removeRelease(deps.root, n);
      pruned.push(n);
      deps.log("release_pruned", { release: n });
    }
    const keptReleases = listReleases(deps.root).map((r) => r.name);
    prunePredeploy(deployPaths(deps.root).shared, deps.keepPredeploy ?? 10, keptReleases);
  } catch (e) {
    deps.log("prune_failed", { error: errText(e) });
  }
  return pruned;
}

// ── rollback ────────────────────────────────────────────────────────────────────────────────

export interface RollbackOptions {
  to?: string;
  allowFailed?: boolean;
  /**
   * Put back a pre-deploy DB snapshot. Default: the one taken before the CURRENT release went live —
   * or, right after an AUTO-rollback, the one taken before the FAILED release went live (the DB just
   * before the failed deploy touched it).
   */
  restoreDb: boolean;
  /** Restore predeploy/<release>/core.db instead (implies restoreDb). */
  restoreFrom?: string;
  emergency: boolean;
  reason?: string;
  /** Shown the summary; resolves true to proceed. */
  confirm: (summary: string) => Promise<boolean>;
}

export interface RollbackOutcome {
  status: "rolled_back" | "aborted" | "refused" | "failed";
  from?: string | null;
  to?: string;
  restoredFrom?: string;
  message: string;
}

export async function rollback(deps: DeployDeps, opts: RollbackOptions): Promise<RollbackOutcome> {
  let unlock: (() => void) | null = null;
  try {
    unlock = acquireLock(deps.root);
  } catch (e) {
    return { status: "refused", message: errText(e) };
  }
  const user = whoami();
  try {
    const d = guardDecision(deployWindow(deps.now(), deps.calendar, deps.schedule ? { schedule: deps.schedule } : {}), { emergency: opts.emergency, reason: opts.reason });
    const recovered = await recoverLocked(deps, d.allow);
    if (recovered?.status === "blocked") return { status: "refused", message: recovered.message };
    if (recovered) deps.log("inflight_recovered", { ...recovered });
    if (!d.allow) return { status: "refused", message: d.message };
    if (d.emergencyUsed) deps.log("emergency_override", { stage: "rollback", reason: opts.reason?.trim(), user });
    const current = readCurrent(deps.root);
    const sel = selectRollbackTarget({ releases: listReleases(deps.root), current, to: opts.to, allowFailed: opts.allowFailed ?? false });
    if (!sel.ok) return { status: "refused", from: current, message: sel.error };
    const shared = deployPaths(deps.root).shared;
    const restoreDb = opts.restoreDb || opts.restoreFrom !== undefined;
    // Which snapshot: --restore-from; else, right after an AUTO-rollback, the FAILED release's (the DB
    // just before that deploy touched it); else the current release's (review-r5 LOW).
    const last = lastHistory(deps.root);
    let snapOf = current;
    let snapWhy = `taken just before ${current} went live`;
    if (opts.restoreFrom !== undefined) {
      snapOf = opts.restoreFrom;
      snapWhy = `taken just before ${opts.restoreFrom} went live (--restore-from)`;
    } else if (last?.action === "auto-rollback" && last.to === current && last.from) {
      snapOf = last.from;
      snapWhy = `taken just before ${last.from} went live — the release the last auto-rollback undid, i.e. the DB right before that failed deploy`;
    }
    const snap = snapOf ? join(predeployDir(shared, snapOf), "core.db") : null;
    if (restoreDb && (!snap || !existsSync(snap))) {
      return { status: "refused", from: current, to: sel.name, message: `no pre-deploy DB snapshot for ${snapOf ?? "(none)"}: cannot restore the DB` };
    }
    const lines = [
      `ROLLBACK ${current ?? "(no current)"}  →  ${sel.name}`,
      restoreDb
        ? `AND RESTORE the core DB from ${snap} — ${snapWhy}. EVERYTHING written since then (trades, fills, P&L, capital confirms) is REMOVED from the live DB. A safety copy of the live DB is kept in shared/backups/prerestore/.`
        : "The live DB is kept as it is (migrations are additive; older code ignores new columns).",
      "Both services restart.",
    ];
    const summary = lines.join("\n");
    if (!(await opts.confirm(summary))) return { status: "aborted", from: current, to: sel.name, message: "not confirmed" };

    const maint = holdMaintenance(deps.maintenanceFile ?? maintenancePath(deps.root, {}), `rollback ${current ?? "(none)"} -> ${sel.name}`);
    deps.log("maintenance_flag", { path: maint.path, created: maint.created });
    try {
      let restoredFrom: string | undefined;
      // Review HIGH: once the services are stopped, ANY failure before the switch restarts them (from
      // whatever `current` is) and raises rollback_failed — never leave production silently down.
      let stopped = false;
      let switched = false;
      try {
        if (restoreDb && snap) {
          stopped = true;
          await deps.services.stop("web");
          await deps.services.stop("core");
          const stamp = deps.now().toISOString().replace(/[-:.]/g, "");
          const safetyDir = join(shared, "backups", "prerestore", stamp);
          mkdirSync(safetyDir, { recursive: true, mode: 0o700 });
          if (existsSync(deps.db.coreDb)) snapshotSqlite(deps.db.coreDb, join(safetyDir, "core.db"));
          swapDbFile(deps.db.coreDb, snap);
          restoredFrom = snap;
          deps.log("db_restored", { from: snap, safety: safetyDir });
        }
        if (current) markRelease(deps.root, current, ROLLED_BACK_MARKER, { to: sel.name, user, restoreDb });
        switched = true;
        writeInflight(deps.root, { action: "rollback", release: sel.name, previous: current });
        const h = await switchAndCheck(deps, sel.name);
        appendHistory(deps.root, { at: deps.now().toISOString(), action: "rollback", from: current, to: sel.name, ok: h.ok, user, ...(restoredFrom ? { detail: `db restored from ${restoredFrom}` } : {}) });
        clearInflight(deps.root);
        if (!h.ok) {
          await deps.alert?.("rollback_failed", {
            why: `rollback to ${sel.name} failed its health check (${healthProblem(h)})`,
            fix: "ACT NOW: check the positions in the Angel app; `rollback.ts --list` and try another release (docs/runbooks/deploy.md §5).",
            from: current,
            to: sel.name,
            core: h.core.detail,
            web: h.web?.detail ?? null,
          });
          return { status: "failed", from: current, to: sel.name, ...(restoredFrom ? { restoredFrom } : {}), message: `rolled back to ${sel.name} but the health gate failed (${healthProblem(h)})` };
        }
        return { status: "rolled_back", from: current, to: sel.name, ...(restoredFrom ? { restoredFrom } : {}), message: `rolled back to ${sel.name}` };
      } catch (e) {
        if (!stopped || switched) throw e;
        // Stopped, then failed before the switch: bring the services back on the release that was running.
        deps.log("rollback_aborted_restarting", { error: errText(e), current: readCurrent(deps.root) });
        let back: HealthResult | null = null;
        let restartError: string | null = null;
        try {
          await restartAll(deps.services);
          back = await deps.health.wait();
        } catch (r) {
          restartError = errText(r);
        }
        await deps.alert?.("rollback_failed", {
          why: `rollback --restore-db failed after stopping the services (${errText(e)}); restarted ${readCurrent(deps.root) ?? "(no current)"}: ${restartError ?? (back?.ok ? "healthy" : healthProblem(back!))}`,
          fix: back?.ok
            ? "The DB was NOT restored and the old release runs again. Check logs/deploy.log before retrying (docs/runbooks/deploy.md §5)."
            : "ACT NOW: the services may be down. `systemctl status bastrade bastrade-web`, then check the positions in the Angel app.",
          from: current,
          to: sel.name,
          error: errText(e),
        });
        return { status: "failed", from: current, to: sel.name, message: `rollback --restore-db failed (${errText(e)}); the services were restarted on ${readCurrent(deps.root) ?? "(no current)"} (${restartError ?? (back?.ok ? "healthy" : healthProblem(back!))})` };
      }
    } finally {
      maint.release();
    }
  } catch (e) {
    return { status: "failed", message: errText(e) };
  } finally {
    unlock?.();
  }
}
