#!/usr/bin/env bun
// R5 — deploy a pushed commit or tag as a new release folder, switch to it, health-check it, and roll
// back automatically if it fails. Runbook: docs/runbooks/deploy.md.
//
//   bun scripts/ops/deploy.ts --ref v2.3.0                       # a tag on origin (recommended)
//   bun scripts/ops/deploy.ts --ref 86da032                      # or a commit contained in an origin branch
//   bun scripts/ops/deploy.ts --ref v2.3.1 --with-sims           # + both simulated days in pre-flight
//   bun scripts/ops/deploy.ts --ref v2.3.1 --emergency --reason "naked stop hotfix"   # inside 08:40–15:40 IST
//
// Flags:
//   --ref <tag|sha|branch>   required. Must exist on origin; the checkout must be clean.
//   --repo <path>            the git checkout to build from (default: the current directory's repo)
//   --root <path>            release root (default $BASTRADE_ROOT, else ~/bastrade)
//   --unit-user <login>      the Linux user the release's rendered units run as (<release>/units/,
//                            User=); default $BASTRADE_USER, else the user running the deploy.
//                            The root must lie under that user's home (getent passwd) …
//   --allow-foreign-root     … unless this is given (a deliberate root elsewhere)
//   --emergency --reason "…" override the no-deploy window (08:40–15:40 IST, trading days); logged
//   --skip-tests --tests-reason "…"   skip the pre-flight tests (logged; not recommended)
//   --with-sims              also run both simulated trading days in pre-flight
//   --with-web-tests         also run the dashboard's unit tests in pre-flight
//   --keep <n>               releases to keep (default 5, min 2)
//   --bun <path> --node <path> --npm-cli <path>   runtimes to pin (default: this bun, `which node`)
//   --health-timeout <s>     health gate deadline (default 120)
//   --stability-s <s>        after the gate passes, keep watching this long: still healthy, same pid,
//                            same restart count (default 30; 0 = off)
//   --no-fetch               do not `git fetch` before checking origin (offline; still checks)
//   --build-only             build + pre-flight + finalize the release, then stop (no DB step, no switch,
//                            no restart; the first migration uses this before the units exist)
//   --recover                only finish an INTERRUPTED deploy / rollback (logs/inflight.json): re-run the
//                            health gate on `current`, keep it if healthy, else roll back. (Every deploy
//                            and rollback also does this first.) --ref is not needed. Inside a quiet
//                            window it needs --emergency --reason (else exit 3, nothing changed).
// Exit: 0 deployed / built · 1 failed · 2 usage · 3 refused · 4 failed the health gate and rolled back.

import { existsSync, realpathSync } from "node:fs";
import { join } from "node:path";
import { userInfo } from "node:os";
import { calendarFromEnv } from "./lib/marketGuard.ts";
import { loadScheduleSafe } from "./lib/schedule.ts";
import { maintenanceFileFor, releaseOnSignals } from "./lib/maintenance.ts";
import { deploy, recoverInflight } from "./lib/deployer.ts";
import { exportTree, resolveDeploySource } from "./lib/git.ts";
import { realBuilder, realPreflight, defaultNpmCli } from "./lib/build.ts";
import { SystemdServices } from "./lib/services.ts";
import { waitHealthy } from "./lib/health.ts";
import { DEFAULT_STABILITY_MS } from "./lib/deployer.ts";
import { UsageError, bool, fileLog, int, opsAlert, parseArgs, rejectUnknown, rootFrom, sharedEnv, str } from "./lib/cli.ts";
import { checkRootForUser, validateUnitRoot, validateUnitUser } from "./lib/units.ts";

const BOOLEANS = ["emergency", "skip-tests", "with-sims", "with-web-tests", "no-fetch", "build-only", "recover", "allow-foreign-root", "help"];
const VALUES = ["ref", "repo", "root", "unit-user", "reason", "tests-reason", "keep", "bun", "node", "npm-cli", "health-timeout", "stability-s"];

/** --unit-user, else $BASTRADE_USER, else the user running the deploy (the release root's owner). */
function unitUser(a: ReturnType<typeof parseArgs>): string {
  return str(a, "unit-user") ?? (process.env.BASTRADE_USER?.trim() || userInfo().username);
}

async function gitTop(cwd: string): Promise<string> {
  const p = Bun.spawnSync(["git", "-C", cwd, "rev-parse", "--show-toplevel"], { stdout: "pipe", stderr: "pipe" });
  if (p.exitCode !== 0) throw new UsageError(`not inside a git checkout (${cwd}); pass --repo`);
  return p.stdout.toString().trim();
}

// A ^C, SIGTERM or an SSH drop (SIGHUP) mid-run must not leave R4's watchdog muted. Run deploys in
// tmux anyway (docs/runbooks/deploy.md): a dropped SSH session then does not kill the deploy at all.
releaseOnSignals();

async function main(): Promise<number> {
  const a = parseArgs(process.argv.slice(2), BOOLEANS);
  rejectUnknown(a, [...BOOLEANS, ...VALUES]);
  if (bool(a, "help")) {
    console.log("usage: bun scripts/ops/deploy.ts --ref <tag|sha> [--emergency --reason …] [--with-sims] (see the header)");
    return 0;
  }
  const ref = str(a, "ref") ?? (bool(a, "recover") ? "(recover)" : undefined);
  if (!ref) throw new UsageError("--ref is required (a tag or commit that exists on origin)");
  if (bool(a, "emergency") && !str(a, "reason")?.trim()) throw new UsageError("--emergency needs --reason \"<why>\"");
  if (bool(a, "skip-tests") && !str(a, "tests-reason")?.trim()) throw new UsageError("--skip-tests needs --tests-reason \"<why>\"");
  const root = rootFrom(a);
  if (!existsSync(join(root, "shared"))) throw new UsageError(`${root}/shared does not exist — is this the release root? (first time: docs/runbooks/first-migration.md)`);
  // Each release renders its own systemd units for this root and user: refuse a bad one now, not mid-build.
  const units = { user: unitUser(a), root };
  try {
    validateUnitUser(units.user);
    validateUnitRoot(units.root);
    checkRootForUser(units.user, units.root, { allowForeignRoot: bool(a, "allow-foreign-root") });
  } catch (e) {
    throw new UsageError(`${(e as Error).message} (the release's units are rendered for it)`);
  }
  const repo = str(a, "repo") ?? (await gitTop(process.cwd()));
  const env = sharedEnv(root);
  const corePort = Number(env.core.PORT ?? 8080);
  const webPort = Number(env.web.PORT ?? 3000);
  const nodeBin = str(a, "node") ?? Bun.which("node");
  if (!nodeBin) throw new UsageError("no node on PATH; pass --node <path> (the dashboard's runtime)");
  const npmCli = str(a, "npm-cli") ?? defaultNpmCli(nodeBin);
  const log = fileLog(root, "deploy.log");
  const coreDb = env.core.DB_PATH ? (env.core.DB_PATH.startsWith("/") ? env.core.DB_PATH : join(root, "current", env.core.DB_PATH)) : join(root, "shared", "data", "bastrade.db");
  const authDb = env.web.AUTH_DB_PATH?.startsWith("/") ? env.web.AUTH_DB_PATH : join(root, "shared", "web-data", "auth.db");

  const services = new SystemdServices();
  if (!bool(a, "build-only")) await services.verifyUnitsUse(root); // never restart units that do not run from this root

  const deps = (): Parameters<typeof deploy>[0] => ({
      root,
      now: () => new Date(),
      calendar: calendarFromEnv(env.core),
      schedule: loadScheduleSafe({ env: { ...env.ops, ...process.env } }),
      maintenanceFile: maintenanceFileFor(root),
      log,
      source: {
        resolve: () => resolveDeploySource({ repo, ref, fetch: !bool(a, "no-fetch") }),
        export: (sha, dest) => exportTree(repo, sha, dest),
      },
      builder: realBuilder({ bunBin: str(a, "bun") ?? process.execPath, nodeBin: realpathSync(nodeBin), npmCli, units }),
      preflight: bool(a, "skip-tests") ? null : realPreflight({ withSims: bool(a, "with-sims"), withWebTests: bool(a, "with-web-tests"), npmCli }),
      services,
      health: {
        wait: () =>
          waitHealthy(
            { coreUrl: `http://127.0.0.1:${corePort}`, webUrl: `http://127.0.0.1:${webPort}` },
            { timeoutMs: int(a, "health-timeout", 120, 10) * 1000, intervalMs: 1000 },
          ),
        once: () => waitHealthy({ coreUrl: `http://127.0.0.1:${corePort}`, webUrl: `http://127.0.0.1:${webPort}` }, { timeoutMs: 0 }),
      },
      stabilityMs: int(a, "stability-s", DEFAULT_STABILITY_MS / 1000, 0) * 1000,
      db: { coreDb: existsSync(coreDb) ? realpathSync(coreDb) : coreDb, authDb },
      keep: int(a, "keep", 5, 2),
      alert: opsAlert(coreDb, "deploy"),
  });
  if (bool(a, "recover")) {
    const r = await recoverInflight(deps(), { emergency: bool(a, "emergency"), ...(str(a, "reason") ? { reason: str(a, "reason")! } : {}) });
    console.log(r ? `${r.status.toUpperCase()}: ${r.message}` : "nothing to recover (no interrupted deploy / rollback)");
    return r === null || r.status === "completed" || r.status === "rolled_back" ? 0 : r.status === "blocked" ? 3 : 1;
  }
  const out = await deploy(
    deps(),
    {
      emergency: bool(a, "emergency"),
      ...(str(a, "reason") ? { reason: str(a, "reason")! } : {}),
      ...(bool(a, "skip-tests") ? { skipTestsReason: str(a, "tests-reason")! } : {}),
      buildOnly: bool(a, "build-only"),
    },
  );
  console.log(`\n${out.status.toUpperCase()}: ${out.message}`);
  return { deployed: 0, built: 0, failed: 1, refused: 3, rolled_back: 4 }[out.status];
}

main().then(
  (code) => process.exit(code),
  (e) => {
    console.error(e instanceof UsageError ? `usage: ${e.message}` : `deploy: ${e instanceof Error ? e.message : String(e)}`);
    process.exit(e instanceof UsageError ? 2 : 1);
  },
);
