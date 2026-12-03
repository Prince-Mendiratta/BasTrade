// R5 — restarting the core and the dashboard.
//
//   • SystemdServices (production): `sudo -n systemctl restart bastrade` / `bastrade-web`. `-n` never
//     prompts: run `sudo -v` first. A restart is proven by a NEW MainPID and ActiveState=active.
//     Before a deploy it checks that the units really run from <root>/current (so a deploy into a
//     test root can never restart the production services).
//   • ProcessServices (dry runs, tests): starts each service as a child process exactly the way the
//     systemd unit does — cwd and executable resolved through <root>/current at start time, env from
//     the shared env files — and stops it with SIGTERM (then SIGKILL after the drain bound).
// Both start the release with START (also written into every RELEASE.json, and mirrored by the
// unit templates in deploy/systemd/ — tests/unit/ops.templates.test.ts keeps them in step).

import { existsSync, mkdirSync, openSync, readFileSync, realpathSync, closeSync } from "node:fs";
import { join } from "node:path";
import { defaultCliRunner, type CliRunner } from "./targets.ts";

export type Unit = "core" | "web";

/** How a release is started (relative to the release root). */
export const START = {
  core: { cwd: ".", exec: "runtime/bun", args: ["src/index.ts"] },
  web: { cwd: "web", exec: "runtime/node", args: ["server.mjs"] },
} as const;

/** Where each service reads its env (systemd EnvironmentFile=), relative to <root>/shared. */
export const ENV_FILES: Record<Unit, string> = { core: ".env", web: "web.env" };

/** Who is running a unit now: a changed pid or restart count means it crashed (and came back). */
export interface ServiceIdentity {
  pid: number | null;
  restarts: number | null;
}

export interface ServiceController {
  describe(): string;
  restart(unit: Unit): Promise<void>;
  stop(unit: Unit): Promise<void>;
  /** MainPID + NRestarts (systemd), or the child's pid + our restart count (dry runs, tests). */
  identity(unit: Unit): Promise<ServiceIdentity>;
}

/** Parse a systemd-style EnvironmentFile / dotenv file (KEY=VALUE, # comments, optional quotes). */
export function parseEnvFile(text: string): Record<string, string> {
  const out: Record<string, string> = {};
  for (const raw of text.split("\n")) {
    const line = raw.trim();
    if (!line || line.startsWith("#")) continue;
    const m = /^(?:export\s+)?([A-Za-z_][A-Za-z0-9_]*)\s*=\s*(.*)$/.exec(line);
    if (!m) continue;
    let v = m[2]!;
    if ((v.startsWith('"') && v.endsWith('"') && v.length >= 2) || (v.startsWith("'") && v.endsWith("'") && v.length >= 2)) v = v.slice(1, -1);
    out[m[1]!] = v;
  }
  return out;
}

export function readEnvFile(path: string): Record<string, string> {
  return existsSync(path) ? parseEnvFile(readFileSync(path, "utf8")) : {};
}

// ── systemd ─────────────────────────────────────────────────────────────────────────────────

export interface SystemdOptions {
  units?: Record<Unit, string>;
  /** Prefix systemctl with `sudo -n` (default true). */
  sudo?: boolean;
  run?: CliRunner;
}

export class SystemdServices implements ServiceController {
  private readonly units: Record<Unit, string>;
  private readonly run: CliRunner;
  private readonly sudo: boolean;

  constructor(o: SystemdOptions = {}) {
    this.units = o.units ?? { core: "bastrade", web: "bastrade-web" };
    this.run = o.run ?? defaultCliRunner;
    this.sudo = o.sudo ?? true;
  }

  describe(): string {
    return `systemd:${this.units.core},${this.units.web}`;
  }

  private env(): Record<string, string> {
    return { PATH: process.env.PATH ?? "/usr/bin:/bin", HOME: process.env.HOME ?? "/tmp" };
  }

  private async show(unit: Unit, props: string[]): Promise<Record<string, string>> {
    const r = await this.run(["systemctl", "show", this.units[unit], ...props.map((p) => `--property=${p}`)], this.env());
    if (r.code !== 0) throw new Error(`systemctl show ${this.units[unit]} failed: ${r.stderr.trim()}`);
    return parseEnvFile(r.stdout);
  }

  private async ctl(verb: string, unit: Unit): Promise<void> {
    const argv = [...(this.sudo ? ["sudo", "-n"] : []), "systemctl", verb, this.units[unit]];
    const r = await this.run(argv, this.env());
    if (r.code !== 0) throw new Error(`${argv.join(" ")} failed (${r.code}): ${r.stderr.trim() || r.stdout.trim()}${this.sudo ? " — run `sudo -v` first" : ""}`);
  }

  /** Refuse unless both units run from <root>/current (WorkingDirectory) — never restart prod from a test root. */
  async verifyUnitsUse(root: string): Promise<void> {
    for (const unit of ["core", "web"] as const) {
      const p = await this.show(unit, ["WorkingDirectory", "LoadState"]);
      if (p.LoadState !== "loaded") throw new Error(`unit ${this.units[unit]} is not loaded`);
      const want = unit === "core" ? join(root, "current") : join(root, "current", START.web.cwd);
      if (p.WorkingDirectory !== want) {
        throw new Error(`unit ${this.units[unit]} runs from ${p.WorkingDirectory || "(unset)"}, not ${want}: install the release-layout units first (docs/runbooks/first-migration.md)`);
      }
    }
  }

  async restart(unit: Unit): Promise<void> {
    const before = (await this.show(unit, ["MainPID"])).MainPID ?? "0";
    await this.ctl("restart", unit);
    const after = await this.show(unit, ["MainPID", "ActiveState"]);
    if (after.ActiveState !== "active") throw new Error(`${this.units[unit]} is ${after.ActiveState} after the restart`);
    if (before !== "0" && after.MainPID === before) throw new Error(`${this.units[unit]} kept MainPID ${before}: it did not restart`);
  }

  async identity(unit: Unit): Promise<ServiceIdentity> {
    const p = await this.show(unit, ["MainPID", "NRestarts"]);
    const pid = Number(p.MainPID ?? 0);
    const n = Number(p.NRestarts);
    return { pid: pid > 0 ? pid : null, restarts: Number.isFinite(n) ? n : null };
  }

  async stop(unit: Unit): Promise<void> {
    await this.ctl("stop", unit);
    const after = await this.show(unit, ["ActiveState"]);
    if (after.ActiveState === "active" || after.ActiveState === "deactivating") throw new Error(`${this.units[unit]} is still ${after.ActiveState}`);
  }
}

// ── child processes (dry runs and tests) ────────────────────────────────────────────────────

export interface ProcessServicesOptions {
  root: string;
  logDir: string;
  /** Extra env merged over the env file (e.g. a dry run's overrides). */
  extraEnv?: Partial<Record<Unit, Record<string, string>>>;
  /** SIGTERM → SIGKILL bound (ms); default 30 s, like TimeoutStopSec. */
  stopTimeoutMs?: number;
}

export class ProcessServices implements ServiceController {
  private readonly procs = new Map<Unit, ReturnType<typeof Bun.spawn>>();
  private readonly starts = new Map<Unit, number>();

  constructor(private readonly o: ProcessServicesOptions) {}

  describe(): string {
    return `process:${this.o.root}`;
  }

  pid(unit: Unit): number | null {
    const p = this.procs.get(unit);
    return p && p.exitCode === null && p.signalCode === null ? p.pid : null;
  }

  async identity(unit: Unit): Promise<ServiceIdentity> {
    return { pid: this.pid(unit), restarts: this.starts.get(unit) ?? 0 };
  }

  async stop(unit: Unit): Promise<void> {
    const p = this.procs.get(unit);
    if (!p) return;
    this.procs.delete(unit);
    if (p.exitCode !== null || p.signalCode !== null) return;
    p.kill("SIGTERM");
    const t = setTimeout(() => p.kill("SIGKILL"), this.o.stopTimeoutMs ?? 30_000);
    await p.exited;
    clearTimeout(t);
  }

  async stopAll(): Promise<void> {
    await this.stop("web");
    await this.stop("core");
  }

  async restart(unit: Unit): Promise<void> {
    await this.stop(unit);
    // Resolve `current` NOW, as systemd resolves WorkingDirectory at exec time.
    const rel = realpathSync(join(this.o.root, "current"));
    const spec = START[unit];
    const cwd = join(rel, spec.cwd);
    const exec = join(rel, spec.exec);
    if (!existsSync(exec)) throw new Error(`${unit}: ${exec} is missing from the release`);
    const env: Record<string, string> = {
      PATH: process.env.PATH ?? "/usr/bin:/bin",
      HOME: process.env.HOME ?? "/tmp",
      TMPDIR: process.env.TMPDIR ?? "/tmp",
      BUN_RUNTIME_TRANSPILER_CACHE_PATH: "0",
      ...readEnvFile(join(this.o.root, "shared", ENV_FILES[unit])),
      ...(this.o.extraEnv?.[unit] ?? {}),
    };
    mkdirSync(this.o.logDir, { recursive: true });
    const fd = openSync(join(this.o.logDir, `${unit}.log`), "a");
    try {
      const proc = Bun.spawn([exec, ...spec.args], { cwd, env, stdin: "ignore", stdout: fd, stderr: fd });
      this.procs.set(unit, proc);
      this.starts.set(unit, (this.starts.get(unit) ?? 0) + 1);
    } finally {
      closeSync(fd);
    }
  }
}
