// R5 — building a SELF-CONTAINED release, and its pre-flight.
//
// Self-contained means nothing outside the release folder is needed to run it, so a cleanup that
// deletes node_modules elsewhere, an `fnm` / bun upgrade, or a pruned worktree cannot break it:
//   • runtime/bun and runtime/node are COPIES of the pinned binaries (the unit files exec them);
//   • the core's node_modules: `bun install --frozen-lockfile --backend copyfile` (real copies, not
//     hardlinks into ~/.bun's cache — the release is made read-only afterwards, and a hardlink would
//     make the cache read-only too);
//   • the web's node_modules: `npm ci` run BY the pinned node (npm-cli.js beside it), then a load
//     check of better-sqlite3's native addon with that same node (the prebuilt binary must match its
//     ABI), then `npm run build` → web/dist;
//   • versions, the node ABI and the lockfile hashes go into RELEASE.json;
//   • the systemd units, rendered from the release's OWN deploy/systemd templates for the deploy's
//     root and user, into <release>/units/ (units.ts) — FIRST, so a bad user or root fails in a
//     second, before any install. RELEASE.json records the user and root they were rendered for.
// Pre-flight runs in the release BEFORE any shared state is linked in (no .env, no data/), with a
// minimal env: the core's `bun test` + typecheck, optionally both sim days and the web unit tests.

import { chmodSync, copyFileSync, existsSync, mkdirSync, readFileSync, realpathSync } from "node:fs";
import { createHash } from "node:crypto";
import { dirname, join } from "node:path";
import type { BuildInfo, Log } from "./deployer.ts";
import { START } from "./services.ts";
import { renderReleaseUnits } from "./units.ts";

export interface RunOptions {
  cwd: string;
  env: Record<string, string>;
  timeoutMs: number;
  name: string;
  log: Log;
}

/** Run a command; on failure throw with the tail of its output. Returns stdout+stderr. */
export async function runStep(argv: string[], o: RunOptions): Promise<{ out: string; ms: number }> {
  const t0 = performance.now();
  o.log("step_start", { step: o.name, argv: argv.map((a) => (a.length > 120 ? `${a.slice(0, 117)}...` : a)) });
  const proc = Bun.spawn(argv, { cwd: o.cwd, env: o.env, stdin: "ignore", stdout: "pipe", stderr: "pipe" });
  const timer = setTimeout(() => proc.kill("SIGKILL"), o.timeoutMs);
  const [stdout, stderr, code] = await Promise.all([new Response(proc.stdout).text(), new Response(proc.stderr).text(), proc.exited]);
  clearTimeout(timer);
  const ms = Math.round(performance.now() - t0);
  const out = `${stdout}${stderr ? `\n${stderr}` : ""}`;
  if (code !== 0) {
    const lines = out.trim().split("\n");
    // The failing tests and their assertion lines, from ANYWHERE in the output (bun prints the
    // details next to the failing test, far above the tail), then the tail.
    const keyRe = /^\s*(\(fail\)|error:|Expected|Received|✗)/;
    const key = lines.filter((l) => keyRe.test(l)).slice(0, 40);
    const tail = `${key.length ? `${key.join("\n")}\n…\n` : ""}${lines.slice(-40).join("\n")}`;
    o.log("step_failed", { step: o.name, code, ms });
    throw new Error(`${o.name} failed (exit ${code}${proc.signalCode ? `, ${proc.signalCode}` : ""}, ${ms} ms):\n${tail}`);
  }
  o.log("step_ok", { step: o.name, ms });
  return { out, ms };
}

const sha256File = (p: string): string | null => (existsSync(p) ? createHash("sha256").update(readFileSync(p)).digest("hex") : null);

export interface BuilderOptions {
  /** The bun to pin (default: the bun running the deploy). */
  bunBin: string;
  /** The node to pin for the dashboard. */
  nodeBin: string;
  /** npm's CLI script (default: ../lib/node_modules/npm/bin/npm-cli.js beside the node binary). */
  npmCli?: string;
  timeoutMs?: number;
  /** Render the release's systemd units for this release root and Linux user (into <release>/units/). */
  units: { user: string; root: string };
}

export function defaultNpmCli(nodeBin: string): string {
  return join(dirname(realpathSync(nodeBin)), "..", "lib", "node_modules", "npm", "bin", "npm-cli.js");
}

function releaseEnv(releaseDir: string, extra: Record<string, string> = {}): Record<string, string> {
  const rt = join(releaseDir, "runtime");
  return {
    PATH: `${rt}:/usr/local/bin:/usr/bin:/bin`,
    HOME: process.env.HOME ?? "/tmp",
    TMPDIR: process.env.TMPDIR ?? "/tmp",
    LANG: "C.UTF-8",
    CI: "1",
    BUN_RUNTIME_TRANSPILER_CACHE_PATH: "0",
    npm_config_update_notifier: "false",
    npm_config_fund: "false",
    npm_config_audit: "false",
    ...extra,
  };
}

const SQLITE_CHECK = `
const D = require("better-sqlite3");
const db = new D(":memory:");
const ok = db.prepare("select 1 as x").get().x === 1;
db.close();
const path = require.resolve("better-sqlite3");
console.log(JSON.stringify({ ok, abi: process.versions.modules, node: process.version, addon: require("fs").existsSync(require("path").join(path, "..", "..", "build", "Release", "better_sqlite3.node")) }));
if (!ok) process.exit(1);
`;

export function realBuilder(o: BuilderOptions): { build(releaseDir: string, log: Log): Promise<BuildInfo> } {
  return {
    async build(releaseDir, log) {
      const timeoutMs = o.timeoutMs ?? 20 * 60_000;
      const steps: { name: string; ms: number }[] = [];
      const units = renderReleaseUnits(releaseDir, o.units, log);
      const rt = join(releaseDir, "runtime");
      mkdirSync(rt, { recursive: true });
      const bunSrc = realpathSync(o.bunBin);
      const nodeSrc = realpathSync(o.nodeBin);
      const npmCli = o.npmCli ?? defaultNpmCli(nodeSrc);
      if (!existsSync(npmCli)) throw new Error(`npm-cli.js not found at ${npmCli} (pass --npm-cli)`);
      for (const [src, dest] of [[bunSrc, START.core.exec], [nodeSrc, START.web.exec]] as const) {
        copyFileSync(src, join(releaseDir, dest));
        chmodSync(join(releaseDir, dest), 0o755);
      }
      const env = releaseEnv(releaseDir);
      const bun = join(releaseDir, START.core.exec);
      const node = join(releaseDir, START.web.exec);
      const step = async (name: string, argv: string[], cwd: string): Promise<string> => {
        const r = await runStep(argv, { cwd, env, timeoutMs, name, log });
        steps.push({ name, ms: r.ms });
        return r.out;
      };
      const bunVersion = (await step("bun --version", [bun, "--version"], releaseDir)).trim();
      const nodeVersion = (await step("node --version", [node, "--version"], releaseDir)).trim();
      await step("core: bun install --frozen-lockfile", [bun, "install", "--frozen-lockfile", "--backend", "copyfile"], releaseDir);
      const web = join(releaseDir, "web");
      await step("web: npm ci", [node, npmCli, "ci", "--no-audit", "--no-fund"], web);
      const check = JSON.parse((await step("web: better-sqlite3 load check", [node, "-e", SQLITE_CHECK], web)).trim().split("\n").pop() ?? "{}") as {
        ok: boolean;
        abi: string;
        addon: boolean;
      };
      if (!check.ok || !check.addon) throw new Error(`better-sqlite3 failed its load check under ${nodeVersion}: ${JSON.stringify(check)}`);
      await step("web: npm run build", [node, npmCli, "run", "build"], web);
      for (const p of ["node_modules/ws", "web/dist/server/server.js", "web/dist/client", "web/node_modules/better-sqlite3"]) {
        if (!existsSync(join(releaseDir, p))) throw new Error(`build output missing: ${p}`);
      }
      return {
        runtimes: {
          bun: { version: bunVersion, pinnedFrom: bunSrc },
          node: { version: nodeVersion, abi: check.abi, pinnedFrom: nodeSrc, npmCli },
        },
        lockfiles: {
          "bun.lock": sha256File(join(releaseDir, "bun.lock")) ?? "missing",
          "web/package-lock.json": sha256File(join(web, "package-lock.json")) ?? "missing",
        },
        units,
        steps,
      };
    },
  };
}

/**
 * `bun test` args for the pre-flight: a 20 s per-test timeout. Serial `bun test` on a loaded shared VM
 * timed out at Bun's default 5 s (review-r5 final LOW); the tests themselves are unchanged.
 */
export const PREFLIGHT_TEST_ARGS = ["test", "--timeout", "20000"] as const;

export interface PreflightOptions {
  withSims: boolean;
  withWebTests: boolean;
  npmCli?: string;
  timeoutMs?: number;
}

export function realPreflight(o: PreflightOptions): { run(releaseDir: string, log: Log): Promise<{ steps: { name: string; ms: number }[] }> } {
  return {
    async run(releaseDir, log) {
      const timeoutMs = o.timeoutMs ?? 30 * 60_000;
      const env = releaseEnv(releaseDir);
      const bun = join(releaseDir, START.core.exec);
      const node = join(releaseDir, START.web.exec);
      const steps: { name: string; ms: number }[] = [];
      const step = async (name: string, argv: string[], cwd = releaseDir): Promise<void> => {
        const r = await runStep(argv, { cwd, env, timeoutMs, name, log });
        steps.push({ name, ms: r.ms });
      };
      await step("core: bun test", [bun, ...PREFLIGHT_TEST_ARGS]);
      await step("core: typecheck", [bun, "run", "typecheck"]);
      if (o.withSims) {
        await step("sim: equity golden day", [bun, "scripts/sim-run.ts"]);
        await step("sim: futures day", [bun, "scripts/sim-run.ts", "--day", "futures"]);
      }
      if (o.withWebTests) {
        // The release's runtime/node is a copy: npm-cli.js lives beside the ORIGINAL node binary.
        if (!o.npmCli) throw new Error("web tests need the npm CLI path (the builder's npmCli)");
        await step("web: vitest", [node, o.npmCli, "test"], join(releaseDir, "web"));
      }
      return { steps };
    },
  };
}
