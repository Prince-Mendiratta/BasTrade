#!/usr/bin/env bun
// R5 — a FULL dry-run deploy, entirely under /tmp: the real deployer, the real build (bun install,
// npm ci, the better-sqlite3 check, the web build, pinned runtimes), the real pre-flight, real child
// processes for the core and the dashboard started from `current` on OS-picked ports, the real health
// gate — then a deliberately broken release that must be rolled back automatically.
//
//   bun scripts/ops/dry-run-deploy.ts                 # pre-flight tests on the good release
//   bun scripts/ops/dry-run-deploy.ts --skip-tests    # faster: no pre-flight (logged as skipped)
//   bun scripts/ops/dry-run-deploy.ts --keep          # keep /tmp/bastrade-dryrun-*/ for inspection
//
// SAFETY: the root, the git "origin", the shared dir and every DB are fresh dirs under the OS temp dir;
// the services are child processes (never systemctl); the core runs as BASTRADE_INSTANCE=test with
// every Angel URL pointing at a closed loopback port and no session; ports are picked by the OS and
// can never be 8080 / 3000. The repo running this script is only READ (`git push` to the temp origin).
// Exit: 0 both scenarios behaved · 1 otherwise.

import { randomBytes } from "node:crypto";
import { mkdirSync, mkdtempSync, readdirSync, readFileSync, readlinkSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir, userInfo } from "node:os";
import { join, resolve } from "node:path";
import { openDb, closeDb } from "../../src/store/db.ts";
import { nseCalendar } from "../../src/util/calendar.ts";
import { deploy, type DeployDeps, type DeployOutcome } from "./lib/deployer.ts";
import { exportTree, resolveDeploySource } from "./lib/git.ts";
import { defaultNpmCli, realBuilder, realPreflight } from "./lib/build.ts";
import { ProcessServices } from "./lib/services.ts";
import { waitHealthy } from "./lib/health.ts";
import { makeWritable, readCurrent } from "./lib/releases.ts";
import { auditAlertSink, composeSinks, stderrAlertSink } from "./lib/alert.ts";
import { fileLog, parseArgs, bool } from "./lib/cli.ts";
import { LEGACY_HOME } from "./lib/units.ts";

const REPO = resolve(import.meta.dir, "..", "..");
const FORBIDDEN_PORTS = new Set([80, 443, 3000, 8080, 8787]);

function sh(cwd: string, argv: string[]): string {
  const p = Bun.spawnSync(argv, {
    cwd,
    stdout: "pipe",
    stderr: "pipe",
    env: { PATH: process.env.PATH ?? "/usr/bin:/bin", HOME: process.env.HOME ?? cwd, GIT_TERMINAL_PROMPT: "0" },
  });
  if (p.exitCode !== 0) throw new Error(`${argv.join(" ")} (in ${cwd}) failed: ${p.stderr.toString()}`);
  return p.stdout.toString().trim();
}
const git = (cwd: string, ...args: string[]): string =>
  sh(cwd, ["git", "-c", "user.email=dryrun@example.invalid", "-c", "user.name=dry-run", "-c", "commit.gpgsign=false", "-c", "tag.gpgsign=false", ...args]);

function freePort(): number {
  for (;;) {
    const s = Bun.listen({ hostname: "127.0.0.1", port: 0, socket: { data() {} } });
    const p = s.port;
    s.stop(true);
    if (!FORBIDDEN_PORTS.has(p)) return p;
  }
}

/** Which release directory a running process has as its cwd (what systemd's WorkingDirectory gives). */
function cwdOf(pid: number | null): string {
  if (!pid) return "(not running)";
  try {
    return readlinkSync(`/proc/${pid}/cwd`);
  } catch {
    return "(unknown)";
  }
}

/** current/units/: rendered for this root and user — User=, BASTRADE_ROOT, paths under the root, nothing of another home. */
function checkReleaseUnits(root: string, user: string): { ok: boolean; detail: string } {
  const dir = join(root, "current", "units");
  try {
    const names = readdirSync(dir).filter((f) => f.endsWith(".service"));
    const bad: string[] = [];
    for (const n of names) {
      const t = readFileSync(join(dir, n), "utf8");
      const lines = t.split("\n");
      if (!lines.includes(`User=${user}`)) bad.push(`${n}: User=`);
      if (!lines.includes(`Environment=BASTRADE_ROOT=${root}`)) bad.push(`${n}: BASTRADE_ROOT`);
      if (!lines.some((l) => l.startsWith(`ExecStart=${root}/current/runtime/`))) bad.push(`${n}: ExecStart`);
      if (/@[A-Z][A-Z0-9_]*@/.test(t) || (!`${root}/`.startsWith(LEGACY_HOME) && t.includes(LEGACY_HOME))) bad.push(`${n}: leftover`);
    }
    const ok = names.length === 5 && bad.length === 0;
    return { ok, detail: `${names.length} services in ${dir} for user ${user}${bad.length ? ` — BAD: ${bad.join(", ")}` : " — User=, BASTRADE_ROOT and ExecStart all under the root"}` };
  } catch (e) {
    return { ok: false, detail: `${dir}: ${e instanceof Error ? e.message : String(e)}` };
  }
}

async function main(): Promise<number> {
  const a = parseArgs(process.argv.slice(2), ["keep", "skip-tests", "with-sims"]);
  const t0 = performance.now();
  const tmp = mkdtempSync(join(tmpdir(), "bastrade-dryrun-"));
  if (!realpathSync(tmp).startsWith(realpathSync(tmpdir()))) throw new Error("refusing: the dry-run root is not under the temp dir");
  const root = join(tmp, "root");
  const shared = join(root, "shared");
  const origin = join(tmp, "origin.git");
  const clone = join(tmp, "clone");
  console.log(`dry-run root: ${root}`);

  // ── a throwaway "origin" holding this commit, a good tag, and a broken one ──
  const sha = git(REPO, "rev-parse", "HEAD");
  git(tmp, "init", "--quiet", "--bare", "-b", "main", origin);
  git(REPO, "push", "--quiet", origin, `${sha}:refs/heads/main`);
  git(tmp, "clone", "--quiet", origin, clone);
  git(clone, "tag", "-a", "dryrun-good", "-m", "dry run: the current commit");
  git(clone, "push", "--quiet", "origin", "dryrun-good");
  const serverMjs = join(clone, "web", "server.mjs");
  writeFileSync(serverMjs, `console.error("dry run: a deliberately broken dashboard"); process.exit(3);\n${readFileSync(serverMjs, "utf8")}`);
  git(clone, "commit", "--quiet", "-am", "dry run: break the dashboard (must fail the health gate)");
  git(clone, "push", "--quiet", "origin", "HEAD:main");
  git(clone, "tag", "-a", "dryrun-broken", "-m", "dry run: broken dashboard");
  git(clone, "push", "--quiet", "origin", "dryrun-broken");
  git(clone, "checkout", "--quiet", "dryrun-good");

  // ── shared state, as the first migration would leave it ──
  const corePort = freePort();
  const webPort = freePort();
  mkdirSync(join(shared, "data"), { recursive: true });
  mkdirSync(join(shared, "web-data"), { recursive: true });
  const dashPassword = randomBytes(16).toString("hex");
  const dead = "127.0.0.1:9"; // discard port: connection refused
  writeFileSync(
    join(shared, ".env"),
    [
      "# dry run — NOT production",
      "BASTRADE_INSTANCE=test",
      `PORT=${corePort}`,
      "BIND_HOST=127.0.0.1",
      `DASHBOARD_PASSWORD=${dashPassword}`,
      `SESSION_SECRET=${randomBytes(32).toString("hex")}`,
      `WEBHOOK_SECRET=${randomBytes(16).toString("hex")}`,
      `ANGEL_REST_BASE_URL=http://${dead}`,
      `ANGEL_WS_URL=ws://${dead}`,
      `ANGEL_ORDER_UPDATE_URL=ws://${dead}`,
      `ANGEL_INSTRUMENT_MASTER_URL=http://${dead}/scripmaster.json`,
      "SCRIP_REFRESH_ENABLED=0",
      "AUTO_MINT_SESSION=0",
      "RECORDER_ENABLED=0",
      "",
    ].join("\n"),
  );
  writeFileSync(
    join(shared, "web.env"),
    [
      "NODE_ENV=production",
      `PORT=${webPort}`,
      "HOST=127.0.0.1",
      `BETTER_AUTH_SECRET=${randomBytes(32).toString("base64")}`,
      `BETTER_AUTH_URL=http://127.0.0.1:${webPort}`,
      "AUTH_DB_PATH=data/auth.db",
      `CORE_BASE_URL=http://127.0.0.1:${corePort}`,
      `CORE_DASHBOARD_PASSWORD=${dashPassword}`,
      "",
    ].join("\n"),
  );
  writeFileSync(
    join(shared, "data", "scripmaster.json"),
    JSON.stringify([{ token: "2885", symbol: "RELIANCE-EQ", name: "RELIANCE", exch_seg: "NSE", tick_size: "10.000000", lotsize: "1", instrumenttype: "", expiry: "", strike: "-1.000000" }]),
  );
  const db = openDb(join(shared, "data", "bastrade.db"));
  db.exec("INSERT INTO symbols (symbol, qty) VALUES ('RELIANCE', 1)");
  closeDb(db);

  const log = fileLog(root, "deploy.log");
  const services = new ProcessServices({ root, logDir: join(root, "logs") });
  const nodeBin = realpathSync(Bun.which("node") ?? "/usr/bin/node");
  const npmCli = defaultNpmCli(nodeBin);
  const coreDb = join(shared, "data", "bastrade.db");
  const me = userInfo().username;
  const deps = (ref: string, preflight: DeployDeps["preflight"]): DeployDeps => ({
    root,
    now: () => new Date(),
    calendar: nseCalendar(),
    log,
    source: { resolve: () => resolveDeploySource({ repo: clone, ref }), export: (s, dest) => exportTree(clone, s, dest) },
    builder: realBuilder({ bunBin: process.execPath, nodeBin, npmCli, units: { user: me, root } }),
    preflight,
    services,
    health: {
      wait: () =>
        waitHealthy(
          { coreUrl: `http://127.0.0.1:${corePort}`, webUrl: `http://127.0.0.1:${webPort}` },
          { timeoutMs: 90_000, intervalMs: 500, expectInstance: "test", alive: () => (services.pid("core") === null ? "core" : services.pid("web") === null ? "web" : true) },
        ),
      once: () => waitHealthy({ coreUrl: `http://127.0.0.1:${corePort}`, webUrl: `http://127.0.0.1:${webPort}` }, { timeoutMs: 0, expectInstance: "test" }),
    },
    stabilityMs: 30_000,
    db: { coreDb, authDb: join(shared, "web-data", "auth.db") },
    keep: 5,
    alert: composeSinks(stderrAlertSink, auditAlertSink(coreDb, "dry-run")),
  });

  const results: { scenario: string; out: DeployOutcome; ms: number; coreCwd: string; webCwd: string }[] = [];
  let ok = true;
  try {
    // 1. A good release: built, pre-flighted, switched, healthy from the release folder.
    let t = performance.now();
    const pre = bool(a, "skip-tests") ? null : realPreflight({ withSims: bool(a, "with-sims"), withWebTests: false, npmCli });
    const one = await deploy(deps("dryrun-good", pre), bool(a, "skip-tests") ? { emergency: false, skipTestsReason: "dry run --skip-tests" } : { emergency: false });
    results.push({ scenario: "1. deploy the current commit", out: one, ms: Math.round(performance.now() - t), coreCwd: cwdOf(services.pid("core")), webCwd: cwdOf(services.pid("web")) });
    ok &&= one.status === "deployed";
    // The release carries its systemd units, rendered for THIS root and user (never installed here).
    const unitsCheck = checkReleaseUnits(root, me);
    ok &&= unitsCheck.ok;

    // 2. A broken dashboard: must fail the health gate and roll back to release 1 on its own.
    t = performance.now();
    const two = await deploy(deps("dryrun-broken", null), { emergency: false, skipTestsReason: "dry run: same tree as release 1 except web/server.mjs; this scenario exercises the health gate" });
    results.push({ scenario: "2. deploy a broken dashboard", out: two, ms: Math.round(performance.now() - t), coreCwd: cwdOf(services.pid("core")), webCwd: cwdOf(services.pid("web")) });
    ok &&= two.status === "rolled_back" && readCurrent(root) === one.release;

    // 3. After the rollback both services answer from release 1.
    const final = await waitHealthy({ coreUrl: `http://127.0.0.1:${corePort}`, webUrl: `http://127.0.0.1:${webPort}` }, { timeoutMs: 30_000, expectInstance: "test" });
    ok &&= final.ok;

    console.log("\n================ DRY-RUN DEPLOY REPORT ================");
    console.log(`pre-flight: ${bool(a, "skip-tests") ? "SKIPPED (--skip-tests)" : `bun test + typecheck${bool(a, "with-sims") ? " + both sim days" : ""}`}`);
    for (const r of results) {
      console.log(`${r.scenario}: ${r.out.status.toUpperCase()} in ${(r.ms / 1000).toFixed(1)} s`);
      console.log(`   ${r.out.message}`);
      console.log(`   core cwd: ${r.coreCwd}`);
      console.log(`   web  cwd: ${r.webCwd}`);
      if (r.out.health) console.log(`   health: core ${r.out.health.core.detail} via ${r.out.health.core.via}; web ${r.out.health.web?.detail}`);
    }
    console.log(`current → ${readCurrent(root)}`);
    console.log(`units: ${unitsCheck.detail}`);
    console.log(`final health: core ${final.core.detail}, web ${final.web?.detail}`);
    console.log(`ports: core ${corePort}, web ${webPort}; root ${root}`);
    console.log(`history:\n${readFileSync(join(root, "logs", "history.jsonl"), "utf8").trim()}`);
    console.log(`total ${((performance.now() - t0) / 1000).toFixed(1)} s — ${ok ? "PASS" : "FAIL"}`);
  } finally {
    await services.stopAll();
    if (!bool(a, "keep")) {
      makeWritable(tmp);
      rmSync(tmp, { recursive: true, force: true });
    } else console.log(`kept: ${tmp}`);
  }
  return ok ? 0 : 1;
}

main().then(
  (code) => process.exit(code),
  (e) => {
    console.error(`dry-run: ${e instanceof Error ? e.stack ?? e.message : String(e)}`);
    process.exit(1);
  },
);
