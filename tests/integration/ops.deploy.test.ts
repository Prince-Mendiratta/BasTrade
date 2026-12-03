// R5 — the release-folder deployer end to end under /tmp: build → pre-flight → pre-deploy DB backup
// → migration on a COPY → atomic `current` flip → restart (real child processes started from
// `current`, as systemd would) → health gate → auto-rollback on failure; plus the guard, pruning and
// the manual rollback. A stand-in app (tests/helpers/fakeRelease.ts) replaces the real build so this
// runs in seconds; scripts/ops/dry-run-deploy.ts does the same with the REAL build.
import { afterEach, describe, expect, setDefaultTimeout, test } from "bun:test";
import { Database } from "bun:sqlite";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, statSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { openDb, closeDb } from "../../src/store/db.ts";
import { TradingCalendar } from "../../src/util/calendar.ts";
import { deploy, pruneReleases, recoverInflight, releasesInUse, rollback, INFLIGHT_FILE, type DeployDeps, type Source } from "../../scripts/ops/lib/deployer.ts";
import { ProcessServices } from "../../scripts/ops/lib/services.ts";
import { waitHealthy } from "../../scripts/ops/lib/health.ts";
import { flipCurrent, listReleases, makeWritable, readCurrent, FAILED_MARKER, ROLLED_BACK_MARKER } from "../../scripts/ops/lib/releases.ts";
import { freePort, linkFakeRuntimes, writeFakeApp, type FakeAppOptions } from "../helpers/fakeRelease.ts";
import { loadSchedule } from "../../scripts/ops/lib/schedule.ts";

const ist = (date: string, time: string): Date => new Date(`${date}T${time}+05:30`);
// Real child processes and a real health-gate wait (a broken release waits out its 4 s deadline).
setDefaultTimeout(60_000);

interface Rig {
  root: string;
  corePort: number;
  webPort: number;
  services: ProcessServices;
  events: { event: string; data?: Record<string, unknown> }[];
  apps: Map<string, FakeAppOptions>;
  deps(over?: Partial<DeployDeps> & { sha?: string }): DeployDeps;
  coreHealth(): Promise<Record<string, unknown>>;
}

const rigs: Rig[] = [];
afterEach(async () => {
  for (const r of rigs.splice(0)) {
    await r.services.stopAll();
    makeWritable(r.root);
    rmSync(r.root, { recursive: true, force: true });
  }
});

let clock = ist("2026-12-03", "18:00:00").getTime();
const tick = (): Date => new Date((clock += 1000));

function rig(): Rig {
  const root = mkdtempSync(join(tmpdir(), "r5-deploy-"));
  const corePort = freePort();
  const webPort = freePort();
  const shared = join(root, "shared");
  mkdirSync(join(shared, "data"), { recursive: true });
  mkdirSync(join(shared, "web-data"), { recursive: true });
  writeFileSync(join(shared, ".env"), `PORT=${corePort}\nBASTRADE_INSTANCE=test\n`);
  writeFileSync(join(shared, "web.env"), `PORT=${webPort}\nHOST=127.0.0.1\n`);
  const db = openDb(join(shared, "data", "bastrade.db"));
  db.exec("INSERT INTO symbols (symbol, qty) VALUES ('RELIANCE', 5)");
  closeDb(db);
  const auth = new Database(join(shared, "web-data", "auth.db"));
  auth.exec("CREATE TABLE user (id TEXT); INSERT INTO user VALUES ('u1');");
  auth.close();
  const services = new ProcessServices({ root, logDir: join(root, "logs") });
  const events: Rig["events"] = [];
  const apps = new Map<string, FakeAppOptions>();
  const r: Rig = {
    root,
    corePort,
    webPort,
    services,
    events,
    apps,
    deps: (over = {}) => {
      const sha = over.sha ?? "a".repeat(40);
      const source: Source = {
        resolve: async () => ({ sha, ref: sha, kind: "commit", warnings: [] }),
        export: async (s, dest) => writeFakeApp(dest, apps.get(s) ?? { label: s.slice(0, 4) }),
      };
      return {
        root,
        now: tick,
        calendar: new TradingCalendar(),
        log: (event, data) => events.push({ event, ...(data ? { data } : {}) }),
        source,
        builder: { build: async (dir) => (linkFakeRuntimes(dir), { runtimes: { bun: Bun.version }, steps: [] }) },
        preflight: { run: async () => ({ steps: [{ name: "fake tests", ms: 1 }] }) },
        services,
        // A generous deadline (slow starts on a loaded shared VM), and a liveness probe so a release
        // whose process exited fails at once instead of waiting it out.
        health: {
          wait: () =>
            waitHealthy(
              { coreUrl: `http://127.0.0.1:${corePort}`, webUrl: `http://127.0.0.1:${webPort}` },
              { timeoutMs: 20_000, intervalMs: 50, alive: () => (services.pid("core") === null ? "core" : services.pid("web") === null ? "web" : true) },
            ),
        },
        db: { coreDb: join(shared, "data", "bastrade.db"), authDb: join(shared, "web-data", "auth.db") },
        keep: 5,
        stabilityMs: 300,
        ...over,
      };
    },
    coreHealth: async () => (await (await fetch(`http://127.0.0.1:${corePort}/health`)).json()) as Record<string, unknown>,
  };
  rigs.push(r);
  return r;
}

const A = "a".repeat(40);
const B = "b".repeat(40);
const C = "c".repeat(40);

describe("deploy", () => {
  test("happy path: release built, shared state linked, current flipped, both services healthy from the release", async () => {
    const r = rig();
    r.apps.set(A, { label: "relA" });
    const out = await deploy(r.deps({ sha: A }), { emergency: false });
    expect(out.status).toBe("deployed");
    const cur = readCurrent(r.root)!;
    expect(cur).toBe(out.release!);
    expect(cur.endsWith(A.slice(0, 12))).toBe(true);
    expect((await r.coreHealth()).release).toBe("relA");
    const rel = join(r.root, "releases", cur);
    // Shared state is symlinked in (relative links), never copied.
    expect(readFileSync(join(rel, ".env"), "utf8")).toContain(`PORT=${r.corePort}`);
    expect(existsSync(join(rel, "data", "bastrade.db"))).toBe(true);
    expect(existsSync(join(rel, "web", "data", "auth.db"))).toBe(true);
    // Immutable: the release is read-only.
    expect(() => writeFileSync(join(rel, "src", "hack.ts"), "x")).toThrow();
    // The manifest records what was deployed and how to start it.
    const m = JSON.parse(readFileSync(join(rel, "RELEASE.json"), "utf8"));
    expect(m.sha).toBe(A);
    expect(m.start.core).toEqual({ cwd: ".", exec: "runtime/bun", args: ["src/index.ts"] });
    // A pre-deploy snapshot of both DBs, and the migration ran on a copy.
    const pre = join(r.root, "shared", "backups", "predeploy", cur);
    expect(existsSync(join(pre, "core.db"))).toBe(true);
    expect(existsSync(join(pre, "auth.db"))).toBe(true);
    expect(r.events.map((e) => e.event)).toContain("migrate_copy_ok");
    // History.
    const hist = readFileSync(join(r.root, "logs", "history.jsonl"), "utf8").trim().split("\n").map((l) => JSON.parse(l));
    expect(hist).toHaveLength(1);
    expect(hist[0]).toMatchObject({ action: "deploy", from: null, to: cur, ok: true });
  });

  test("a release that fails the health gate is rolled back automatically and marked FAILED", async () => {
    const r = rig();
    r.apps.set(A, { label: "relA" });
    r.apps.set(B, { label: "relB", brokenCore: true });
    const first = await deploy(r.deps({ sha: A }), { emergency: false });
    const alerts: { kind: string; payload: Record<string, unknown> }[] = [];
    const out = await deploy(r.deps({ sha: B, alert: async (kind, payload) => void alerts.push({ kind, payload }) }), { emergency: false });
    expect(out.status).toBe("rolled_back");
    expect(alerts.map((a) => a.kind)).toEqual(["deploy_failed"]);
    expect(String(alerts[0]!.payload.why)).toContain("health gate");
    expect(String(alerts[0]!.payload.fix)).toContain("deploy.md");
    expect(readCurrent(r.root)).toBe(first.release!);
    expect((await r.coreHealth()).release).toBe("relA");
    const relB = listReleases(r.root).find((x) => x.sha === B.slice(0, 12))!;
    expect(relB.failed).toBe(true);
    expect(existsSync(join(r.root, "releases", relB.name, FAILED_MARKER))).toBe(true);
    const hist = readFileSync(join(r.root, "logs", "history.jsonl"), "utf8").trim().split("\n").map((l) => JSON.parse(l));
    expect(hist.map((h) => h.action)).toEqual(["deploy", "deploy", "auto-rollback"]);
    expect(hist[2]).toMatchObject({ from: relB.name, to: first.release, ok: true });
  });

  test("the market-hours guard refuses before building; --emergency with a reason proceeds and is logged", async () => {
    const r = rig();
    r.apps.set(A, { label: "relA" });
    const inHours = () => ist("2026-12-03", "11:00:00");
    const refused = await deploy(r.deps({ sha: A, now: inHours }), { emergency: false });
    expect(refused.status).toBe("refused");
    expect(refused.message).toContain("08:40");
    expect(existsSync(join(r.root, "releases")) ? readdirSync(join(r.root, "releases")) : []).toEqual([]);
    const noReason = await deploy(r.deps({ sha: A, now: inHours }), { emergency: true });
    expect(noReason.status).toBe("refused");
    const ok = await deploy(r.deps({ sha: A, now: inHours }), { emergency: true, reason: "hotfix: naked stop" });
    expect(ok.status).toBe("deployed");
    const override = r.events.find((e) => e.event === "emergency_override");
    expect(override?.data?.reason).toBe("hotfix: naked stop");
    const hist = readFileSync(join(r.root, "logs", "history.jsonl"), "utf8").trim().split("\n").map((l) => JSON.parse(l));
    expect(hist[0]).toMatchObject({ emergency: true, reason: "hotfix: naked stop" });
  });

  test("the quiet windows come from the ops schedule: an MCX evening window refuses a 20:00 deploy and a rollback", async () => {
    const r = rig();
    r.apps.set(A, { label: "relA" });
    const mcx = loadSchedule({ env: { OPS_QUIET_WINDOWS: "nse-trading@08:40-15:40,weekdays@08:40-24:00" } });
    const evening = () => ist("2026-12-03", "20:00:00");
    const out = await deploy(r.deps({ sha: A, now: evening, schedule: mcx }), { emergency: false });
    expect(out.status).toBe("refused");
    expect(out.message).toContain("24:00");
    // The default (NSE) schedule leaves 20:00 open.
    expect((await deploy(r.deps({ sha: A, now: evening }), { emergency: false })).status).toBe("deployed");
    const rb = await rollback(r.deps({ now: evening, schedule: mcx }), { emergency: false, restoreDb: false, confirm: async () => true });
    expect(rb.status).toBe("refused");
  });

  test("MED-5: a release that passes the first health check but crashes within the stability window is rolled back", async () => {
    const r = rig();
    r.apps.set(A, { label: "relA" });
    r.apps.set(B, { label: "relB", crashAfterMs: 700 });
    const first = await deploy(r.deps({ sha: A }), { emergency: false });
    const out = await deploy(r.deps({ sha: B, stabilityMs: 2500 }), { emergency: false });
    expect(out.status).toBe("rolled_back");
    expect(out.message).toMatch(/stab|pid|unreachable/i);
    expect(readCurrent(r.root)).toBe(first.release!);
    expect((await r.coreHealth()).release).toBe("relA");
  });

  test("MED-6: with a previous release, a missing core DB (a DB_PATH typo) refuses the deploy before anything is built", async () => {
    const r = rig();
    r.apps.set(A, { label: "relA" });
    r.apps.set(B, { label: "relB" });
    const first = await deploy(r.deps({ sha: A }), { emergency: false });
    const typo = join(r.root, "shared", "data", "bastrade-typo.db");
    const out = await deploy(r.deps({ sha: B, db: { coreDb: typo, authDb: null } }), { emergency: false });
    expect(out.status).toBe("refused");
    expect(out.message).toContain("bastrade-typo.db");
    expect(readCurrent(r.root)).toBe(first.release!);
    expect(listReleases(r.root)).toHaveLength(1);
  });

  test("MED-6: a FIRST deploy (no previous release) may start on a fresh, empty DB", async () => {
    const r = rig();
    r.apps.set(A, { label: "relA" });
    rmSync(join(r.root, "shared", "data", "bastrade.db"));
    expect((await deploy(r.deps({ sha: A }), { emergency: false })).status).toBe("deployed");
  });

  test("a pre-flight failure leaves current and the services alone; the build dir is removed", async () => {
    const r = rig();
    r.apps.set(A, { label: "relA" });
    const first = await deploy(r.deps({ sha: A }), { emergency: false });
    const out = await deploy(
      r.deps({ sha: B, preflight: { run: async () => Promise.reject(new Error("3 tests failed")) } }),
      { emergency: false },
    );
    expect(out.status).toBe("failed");
    expect(out.message).toContain("3 tests failed");
    expect(readCurrent(r.root)).toBe(first.release!);
    expect(readdirSync(join(r.root, "releases")).filter((n) => n.startsWith(".build-"))).toEqual([]);
    expect(listReleases(r.root)).toHaveLength(1);
    expect((await r.coreHealth()).release).toBe("relA");
  });

  test("a migration that fails on the COPY stops the deploy before the switch", async () => {
    const r = rig();
    r.apps.set(A, { label: "relA" });
    r.apps.set(B, { label: "relB", brokenMigration: true });
    const first = await deploy(r.deps({ sha: A }), { emergency: false });
    const out = await deploy(r.deps({ sha: B }), { emergency: false });
    expect(out.status).toBe("failed");
    expect(out.message).toContain("migration");
    expect(readCurrent(r.root)).toBe(first.release!);
    // The live DB was never opened by the new code.
    const live = new Database(join(r.root, "shared", "data", "bastrade.db"), { readonly: true });
    expect(live.query<{ n: number }, []>("SELECT count(*) AS n FROM symbols").get()?.n).toBe(1);
    live.close();
  });

  test("skipping the tests needs a reason and is logged", async () => {
    const r = rig();
    r.apps.set(A, { label: "relA" });
    const out = await deploy(r.deps({ sha: A, preflight: null }), { emergency: false });
    expect(out.status).toBe("refused");
    const ok = await deploy(r.deps({ sha: A, preflight: null }), { emergency: false, skipTestsReason: "suite flaky under load; ran in CI" });
    expect(ok.status).toBe("deployed");
    expect(r.events.find((e) => e.event === "preflight_skipped")?.data?.reason).toBe("suite flaky under load; ran in CI");
  });

  test("--build-only builds and finalizes a release without switching, restarting or touching the DB", async () => {
    const r = rig();
    r.apps.set(A, { label: "relA" });
    const out = await deploy(r.deps({ sha: A }), { emergency: false, buildOnly: true });
    expect(out.status).toBe("built");
    expect(readCurrent(r.root)).toBeNull();
    expect(listReleases(r.root).map((x) => [x.sha, x.complete])).toEqual([[A.slice(0, 12), true]]);
    expect(existsSync(join(r.root, "shared", "backups", "predeploy"))).toBe(false);
    expect(r.services.pid("core")).toBeNull();
    // A later deploy of the same commit is an ordinary deploy (a new release folder).
    expect((await deploy(r.deps({ sha: A }), { emergency: false })).status).toBe("deployed");
  });

  test("keeps the newest N releases (never current)", async () => {
    const r = rig();
    for (const [sha, label] of [[A, "relA"], [B, "relB"], [C, "relC"]] as const) {
      r.apps.set(sha, { label });
      expect((await deploy(r.deps({ sha, keep: 2 }), { emergency: false })).status).toBe("deployed");
    }
    const names = listReleases(r.root).map((x) => x.sha);
    expect(names).toEqual([B.slice(0, 12), C.slice(0, 12)]);
  });
});

describe("the maintenance flag (R4's watchdog leaves a core alone while it exists)", () => {
  const flag = (r: Rig): string => join(r.root, "shared", "MAINTENANCE");

  test("a deploy holds shared/MAINTENANCE across the restart and the health gate, then removes it", async () => {
    const r = rig();
    r.apps.set(A, { label: "relA" });
    const seen: boolean[] = [];
    const base = r.deps({ sha: A });
    const out = await deploy(
      { ...base, health: { wait: async () => (seen.push(existsSync(flag(r))), base.health.wait()) } },
      { emergency: false },
    );
    expect(out.status).toBe("deployed");
    expect(seen).toEqual([true]);
    expect(existsSync(flag(r))).toBe(false);
  });

  test("it is held through an automatic rollback too, and removed afterwards", async () => {
    const r = rig();
    r.apps.set(A, { label: "relA" });
    r.apps.set(B, { label: "relB", brokenCore: true });
    await deploy(r.deps({ sha: A }), { emergency: false });
    const seen: boolean[] = [];
    const base = r.deps({ sha: B });
    const out = await deploy({ ...base, health: { wait: async () => (seen.push(existsSync(flag(r))), base.health.wait()) } }, { emergency: false });
    expect(out.status).toBe("rolled_back");
    expect(seen).toEqual([true, true]);
    expect(existsSync(flag(r))).toBe(false);
  });

  test("a build-only or refused deploy never creates it", async () => {
    const r = rig();
    r.apps.set(A, { label: "relA" });
    expect((await deploy(r.deps({ sha: A }), { emergency: false, buildOnly: true })).status).toBe("built");
    expect((await deploy(r.deps({ sha: A, now: () => ist("2026-12-03", "11:00:00") }), { emergency: false })).status).toBe("refused");
    expect(existsSync(flag(r))).toBe(false);
  });

  test("a flag someone else set is left exactly as it was", async () => {
    const r = rig();
    r.apps.set(A, { label: "relA" });
    writeFileSync(flag(r), "operator: disk swap\n");
    expect((await deploy(r.deps({ sha: A }), { emergency: false })).status).toBe("deployed");
    expect(readFileSync(flag(r), "utf8")).toBe("operator: disk swap\n");
  });

  test("a rollback holds it while it stops / restarts, then removes it", async () => {
    const r = rig();
    r.apps.set(A, { label: "relA" });
    r.apps.set(B, { label: "relB" });
    await deploy(r.deps({ sha: A }), { emergency: false });
    await deploy(r.deps({ sha: B }), { emergency: false });
    const seen: boolean[] = [];
    const base = r.deps();
    const out = await rollback({ ...base, health: { wait: async () => (seen.push(existsSync(flag(r))), base.health.wait()) } }, { emergency: false, restoreDb: false, confirm: async () => true });
    expect(out.status).toBe("rolled_back");
    expect(seen).toEqual([true]);
    expect(existsSync(flag(r))).toBe(false);
  });
});

/** A pid that is certainly dead (a child that already exited). */
async function deadPid(): Promise<number> {
  const p = Bun.spawn([process.execPath, "-e", "0"], { stdout: "ignore", stderr: "ignore" });
  await p.exited;
  return p.pid;
}

describe("an interrupted deploy (signal / SSH drop between the switch and the gate) is finished next time", () => {
  test("the in-flight marker exists during the switch + gate and is gone after a completed deploy", async () => {
    const r = rig();
    r.apps.set(A, { label: "relA" });
    const seen: boolean[] = [];
    const base = r.deps({ sha: A });
    await deploy({ ...base, health: { wait: async () => (seen.push(existsSync(join(r.root, INFLIGHT_FILE))), base.health.wait()) } }, { emergency: false });
    expect(seen).toEqual([true]);
    expect(existsSync(join(r.root, INFLIGHT_FILE))).toBe(false);
  });

  test("a left-behind marker for a HEALTHY release: the gate is re-run and the deploy is completed", async () => {
    const r = rig();
    r.apps.set(A, { label: "relA" });
    r.apps.set(B, { label: "relB" });
    const a = await deploy(r.deps({ sha: A }), { emergency: false });
    const b = await deploy(r.deps({ sha: B }), { emergency: false });
    writeFileSync(join(r.root, INFLIGHT_FILE), JSON.stringify({ action: "deploy", release: b.release, previous: a.release, pid: await deadPid(), startedAt: new Date().toISOString() }));
    const out = await recoverInflight(r.deps(), { emergency: false });
    expect(out?.status).toBe("completed");
    expect(readCurrent(r.root)).toBe(b.release!);
    expect(existsSync(join(r.root, INFLIGHT_FILE))).toBe(false);
  });

  test("a left-behind marker for a BROKEN release: it is marked FAILED and rolled back; a new deploy recovers first", async () => {
    const r = rig();
    r.apps.set(A, { label: "relA" });
    r.apps.set(B, { label: "relB", brokenCore: true });
    const a = await deploy(r.deps({ sha: A }), { emergency: false });
    const built = await deploy(r.deps({ sha: B }), { emergency: false, buildOnly: true });
    // Simulate the killed deploy: current flipped to B, B started, the process died before its gate.
    flipCurrent(r.root, built.release!);
    await r.services.restart("core");
    writeFileSync(join(r.root, INFLIGHT_FILE), JSON.stringify({ action: "deploy", release: built.release, previous: a.release, pid: await deadPid(), startedAt: new Date().toISOString() }));
    r.apps.set(C, { label: "relC" });
    const next = await deploy(r.deps({ sha: C }), { emergency: false }); // recovery runs first
    expect(r.events.map((e) => e.event)).toContain("inflight_rolled_back");
    expect(listReleases(r.root).find((x) => x.name === built.release)?.failed).toBe(true);
    expect(next.status).toBe("deployed");
    expect((await r.coreHealth()).release).toBe("relC");
    expect(existsSync(join(r.root, INFLIGHT_FILE))).toBe(false);
  });
});

describe("recovery respects the quiet windows and checks the code that will run (review-r5 final MED)", () => {
  test("(a) inside the window, a left-behind marker blocks the deploy: nothing is switched or restarted; --emergency lets recovery act", async () => {
    const r = rig();
    r.apps.set(A, { label: "relA" });
    r.apps.set(B, { label: "relB", brokenCore: true });
    const a = await deploy(r.deps({ sha: A }), { emergency: false });
    const built = await deploy(r.deps({ sha: B }), { emergency: false, buildOnly: true });
    flipCurrent(r.root, built.release!); // killed after the flip, before any restart: A still runs
    writeFileSync(join(r.root, INFLIGHT_FILE), JSON.stringify({ action: "deploy", release: built.release, previous: a.release, pid: await deadPid(), startedAt: new Date().toISOString() }));
    const pidBefore = r.services.pid("core");
    const inHours = () => ist("2026-12-03", "10:00:00");
    r.apps.set(C, { label: "relC" });
    const refused = await deploy(r.deps({ sha: C, now: inHours }), { emergency: false });
    expect(refused.status).toBe("refused");
    expect(refused.message).toContain("--recover");
    expect(r.services.pid("core")).toBe(pidBefore); // untouched
    expect(readCurrent(r.root)).toBe(built.release!);
    expect(existsSync(join(r.root, INFLIGHT_FILE))).toBe(true);
    const blocked = await recoverInflight(r.deps({ now: inHours }), { emergency: false });
    expect(blocked?.status).toBe("blocked");
    const acted = await recoverInflight(r.deps({ now: inHours }), { emergency: true, reason: "finish the interrupted deploy" });
    expect(acted?.status).toBe("rolled_back");
    expect(readCurrent(r.root)).toBe(a.release!);
  });

  test("(b) recovery restarts both units BEFORE the gate, so a broken `current` is not passed off by the old, healthy processes", async () => {
    const r = rig();
    r.apps.set(A, { label: "relA" });
    r.apps.set(B, { label: "relB", brokenCore: true });
    const a = await deploy(r.deps({ sha: A }), { emergency: false });
    const built = await deploy(r.deps({ sha: B }), { emergency: false, buildOnly: true });
    flipCurrent(r.root, built.release!); // the old A processes still answer /health
    writeFileSync(join(r.root, INFLIGHT_FILE), JSON.stringify({ action: "deploy", release: built.release, previous: a.release, pid: await deadPid(), startedAt: new Date().toISOString() }));
    const out = await recoverInflight(r.deps(), { emergency: false });
    expect(out?.status).toBe("rolled_back");
    expect(listReleases(r.root).find((x) => x.name === built.release)?.failed).toBe(true);
    expect((await r.coreHealth()).release).toBe("relA");
  });

  test("(b) a healthy `current` that the old processes were not yet running is restarted and verified", async () => {
    const r = rig();
    r.apps.set(A, { label: "relA" });
    r.apps.set(B, { label: "relB" });
    const a = await deploy(r.deps({ sha: A }), { emergency: false });
    const built = await deploy(r.deps({ sha: B }), { emergency: false, buildOnly: true });
    flipCurrent(r.root, built.release!);
    writeFileSync(join(r.root, INFLIGHT_FILE), JSON.stringify({ action: "deploy", release: built.release, previous: a.release, pid: await deadPid(), startedAt: new Date().toISOString() }));
    expect((await r.coreHealth()).release).toBe("relA");
    const out = await recoverInflight(r.deps(), { emergency: false });
    expect(out?.status).toBe("completed");
    expect((await r.coreHealth()).release).toBe("relB");
  });

  test("a release a service is still running is never pruned", async () => {
    const r = rig();
    for (const [sha, label] of [[A, "relA"], [B, "relB"], [C, "relC"]] as const) r.apps.set(sha, { label });
    const a = await deploy(r.deps({ sha: A, keep: 2 }), { emergency: false });
    const b = await deploy(r.deps({ sha: B, keep: 2 }), { emergency: false, buildOnly: true });
    const c = await deploy(r.deps({ sha: C, keep: 2 }), { emergency: false, buildOnly: true });
    flipCurrent(r.root, c.release!); // the services still run A
    expect(await releasesInUse(r.deps())).toEqual([a.release!]);
    const pruned = await pruneReleases(r.deps({ keep: 2 }), c.release!, b.release!);
    expect(pruned).not.toContain(a.release!);
    expect(listReleases(r.root).map((x) => x.name)).toContain(a.release!);
  });
});

describe("pruning never touches shared/ (regression)", () => {
  test("deleting old releases (read-only, with symlinks into shared/) leaves every shared file, its content and mode intact", async () => {
    const r = rig();
    const shared = join(r.root, "shared");
    const before = {
      env: readFileSync(join(shared, ".env"), "utf8"),
      dbMode: statSync(join(shared, "data", "bastrade.db")).mode & 0o777,
      envMode: statSync(join(shared, ".env")).mode & 0o777,
    };
    for (const [sha, label] of [[A, "relA"], [B, "relB"], [C, "relC"]] as const) {
      r.apps.set(sha, { label });
      expect((await deploy(r.deps({ sha, keep: 2 }), { emergency: false })).status).toBe("deployed");
    }
    expect(listReleases(r.root)).toHaveLength(2); // A was pruned
    expect(readFileSync(join(shared, ".env"), "utf8")).toBe(before.env);
    expect(statSync(join(shared, ".env")).mode & 0o777).toBe(before.envMode);
    expect(statSync(join(shared, "data", "bastrade.db")).mode & 0o777).toBe(before.dbMode);
    const db = new Database(join(shared, "data", "bastrade.db"), { readonly: true });
    expect(db.query<{ n: number }, []>("SELECT count(*) AS n FROM symbols").get()?.n).toBe(1);
    db.close();
    expect(existsSync(join(shared, "web-data", "auth.db"))).toBe(true);
    expect(existsSync(join(shared, "web.env"))).toBe(true);
  });
});

describe("rollback", () => {
  test("flips to the previous release after confirmation, marks the old one ROLLED_BACK, health passes", async () => {
    const r = rig();
    r.apps.set(A, { label: "relA" });
    r.apps.set(B, { label: "relB" });
    const a = await deploy(r.deps({ sha: A }), { emergency: false });
    const b = await deploy(r.deps({ sha: B }), { emergency: false });
    const declined = await rollback(r.deps(), { emergency: false, restoreDb: false, confirm: async () => false });
    expect(declined.status).toBe("aborted");
    expect(readCurrent(r.root)).toBe(b.release!);
    let summary = "";
    const out = await rollback(r.deps(), { emergency: false, restoreDb: false, confirm: async (s) => ((summary = s), true) });
    expect(out.status).toBe("rolled_back");
    expect(summary).toContain(b.release!);
    expect(summary).toContain(a.release!);
    expect(readCurrent(r.root)).toBe(a.release!);
    expect((await r.coreHealth()).release).toBe("relA");
    expect(existsSync(join(r.root, "releases", b.release!, ROLLED_BACK_MARKER))).toBe(true);
  });

  test("--restore-db puts back the pre-deploy snapshot (after a safety snapshot of the live DB)", async () => {
    const r = rig();
    r.apps.set(A, { label: "relA" });
    r.apps.set(B, { label: "relB" });
    await deploy(r.deps({ sha: A }), { emergency: false });
    const b = await deploy(r.deps({ sha: B }), { emergency: false });
    // Something written after deploying B (e.g. a bad migration's side effect).
    const live = new Database(join(r.root, "shared", "data", "bastrade.db"));
    live.exec("PRAGMA busy_timeout = 5000; INSERT INTO symbols (symbol, qty) VALUES ('TCS', 1)");
    live.close();
    let summary = "";
    const out = await rollback(r.deps(), { emergency: false, restoreDb: true, confirm: async (s) => ((summary = s), true) });
    expect(out.status).toBe("rolled_back");
    expect(summary).toContain("RESTORE");
    const after = new Database(join(r.root, "shared", "data", "bastrade.db"), { readonly: true });
    expect(after.query<{ symbol: string }, []>("SELECT symbol FROM symbols ORDER BY symbol").all().map((x) => x.symbol)).toEqual(["RELIANCE"]);
    after.close();
    // The live DB as it was just before the restore is kept.
    const safety = readdirSync(join(r.root, "shared", "backups", "prerestore"));
    expect(safety).toHaveLength(1);
    const kept = new Database(join(r.root, "shared", "backups", "prerestore", safety[0]!, "core.db"), { readonly: true });
    expect(kept.query<{ n: number }, []>("SELECT count(*) AS n FROM symbols").get()?.n).toBe(2);
    kept.close();
    expect(out.restoredFrom).toContain(b.release!);
  });

  test("HIGH: a --restore-db that fails after stopping the services restarts them in a finally and raises rollback_failed", async () => {
    const r = rig();
    r.apps.set(A, { label: "relA" });
    r.apps.set(B, { label: "relB" });
    await deploy(r.deps({ sha: A }), { emergency: false });
    const b = await deploy(r.deps({ sha: B }), { emergency: false });
    // Sabotage the snapshot to restore: a directory where the file should be (the swap's copy fails).
    const snap = join(r.root, "shared", "backups", "predeploy", b.release!, "core.db");
    rmSync(snap);
    mkdirSync(snap);
    const alerts: { kind: string; payload: Record<string, unknown> }[] = [];
    const out = await rollback(r.deps({ alert: async (kind, payload) => void alerts.push({ kind, payload }) }), {
      emergency: false,
      restoreDb: true,
      confirm: async () => true,
    });
    expect(out.status).toBe("failed");
    expect(alerts.map((a) => a.kind)).toContain("rollback_failed");
    expect(String(alerts.find((a) => a.kind === "rollback_failed")!.payload.why)).toMatch(/restore/i);
    // Both services run again (from the release that was current), and the flag is gone.
    expect((await r.coreHealth()).release).toBe("relB");
    expect(r.services.pid("web")).not.toBeNull();
    expect(existsSync(join(r.root, "shared", "MAINTENANCE"))).toBe(false);
  });

  test("after an AUTO-rollback, --restore-db defaults to the FAILED release's pre-deploy snapshot; --restore-from overrides", async () => {
    const r = rig();
    const Z = "d".repeat(40);
    r.apps.set(Z, { label: "relZ" });
    r.apps.set(A, { label: "relA" });
    r.apps.set(B, { label: "relB", brokenCore: true });
    await deploy(r.deps({ sha: Z }), { emergency: false });
    const a = await deploy(r.deps({ sha: A }), { emergency: false });
    const b = await deploy(r.deps({ sha: B }), { emergency: false });
    expect(b.status).toBe("rolled_back"); // current is A again
    let summary = "";
    const out = await rollback(r.deps(), { emergency: false, restoreDb: true, confirm: async (s) => ((summary = s), true) });
    expect(out.status).toBe("rolled_back");
    // NOT predeploy/<A> (the DB before A went live): predeploy/<B>, the DB right before the failed deploy.
    expect(out.restoredFrom).toContain(join("predeploy", b.release!));
    expect(summary).toContain(b.release!);
    expect(summary).toMatch(/auto-rollback/i);
    // The restored live DB is mode 600.
    expect(statSync(join(r.root, "shared", "data", "bastrade.db")).mode & 0o777).toBe(0o600);
    // --restore-from picks any release's snapshot explicitly.
    const r2 = await rollback(r.deps(), { emergency: false, restoreDb: true, restoreFrom: a.release!, to: a.release!, confirm: async () => true });
    expect(r2.restoredFrom).toContain(join("predeploy", a.release!));
  });

  test("inside market hours it needs --emergency and a reason", async () => {
    const r = rig();
    r.apps.set(A, { label: "relA" });
    r.apps.set(B, { label: "relB" });
    await deploy(r.deps({ sha: A }), { emergency: false });
    await deploy(r.deps({ sha: B }), { emergency: false });
    const out = await rollback(r.deps({ now: () => ist("2026-12-03", "10:00:00") }), { emergency: false, restoreDb: false, confirm: async () => true });
    expect(out.status).toBe("refused");
  });
});
