// R5 × R4 contract — the maintenance flag written by R5's deploy / rollback (scripts/ops/lib/
// maintenance.ts) is read by R4's watchdog (src/notify/watchdogCheck.ts, scripts/health-watchdog.ts).
// The two must agree on the FORMAT and on the PATH (one source: shared/.env).
import { afterEach, expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, statSync, writeFileSync } from "node:fs";
import { hostname, tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { holdMaintenance, maintenanceFileFor } from "../../scripts/ops/lib/maintenance.ts";
import { evaluateMaintenance, parseMaintenanceFlag } from "../../src/notify/watchdogCheck.ts";

const REPO = resolve(import.meta.dir, "..", "..");
const dirs: string[] = [];
afterEach(() => {
  for (const d of dirs.splice(0)) rmSync(d, { recursive: true, force: true });
});
const tmp = (): string => {
  const d = mkdtempSync(join(tmpdir(), "r5-contract-"));
  dirs.push(d);
  return d;
};
const alive = (pid: number): boolean => {
  try {
    process.kill(pid, 0);
    return true;
  } catch (e) {
    return (e as NodeJS.ErrnoException).code === "EPERM";
  }
};

test("FORMAT: R4's parser reads R5's flag — pid, host, start time, reason — and honours it while the writer lives", () => {
  const p = join(tmp(), "MAINTENANCE");
  const h = holdMaintenance(p, "deploy 20261203T…-abc (v2.1)");
  const flag = parseMaintenanceFlag(readFileSync(p, "utf8"), statSync(p).mtimeMs);
  expect(flag.pid).toBe(process.pid);
  expect(flag.host).toBe(hostname());
  expect(flag.reason).toBe("deploy 20261203T…-abc (v2.1)");
  expect(Math.abs(flag.startedMs - Date.now())).toBeLessThan(10_000);
  const ev = evaluateMaintenance(flag, { now: Date.now(), hostname: hostname(), isAlive: alive, maxMin: 30 });
  expect(ev).toMatchObject({ honour: true, deadPid: false, overdue: false });
  h.release();
});

test("FORMAT: a flag R5 left behind with a dead pid (kill -9) is ignored by R4; an old one is overdue (maintenance_stale)", async () => {
  const p = join(tmp(), "MAINTENANCE");
  const child = Bun.spawn([process.execPath, "-e", "0"], { stdout: "ignore", stderr: "ignore" });
  await child.exited;
  // The lines holdMaintenance writes, with the dead child's pid (the writer was killed).
  writeFileSync(p, `reason=deploy x\npid=${child.pid}\nstarted=${new Date().toISOString()}\nhost=${hostname()}\nuser=prince\ntoken=abc\n`);
  const dead = evaluateMaintenance(parseMaintenanceFlag(readFileSync(p, "utf8"), Date.now()), { now: Date.now(), hostname: hostname(), isAlive: alive, maxMin: 30 });
  expect(dead).toMatchObject({ honour: false, deadPid: true });
  const h = holdMaintenance(join(tmp(), "M2"), "long maintenance");
  const flag = parseMaintenanceFlag(readFileSync(h.path, "utf8"), Date.now());
  const later = evaluateMaintenance(flag, { now: Date.now() + 31 * 60_000, hostname: hostname(), isAlive: alive, maxMin: 30 });
  expect(later).toMatchObject({ honour: true, overdue: true });
  h.release();
});

test("PATH: one source — the watchdog unit loads shared/.env and passes no --maintenance-file; R5 reads the same file", () => {
  const unit = readFileSync(join(REPO, "deploy", "systemd", "bastrade-watchdog.service"), "utf8");
  expect(unit).toMatch(/^EnvironmentFile=\/home\/prince\/bastrade\/shared\/\.env$/m);
  expect(unit).not.toContain("--maintenance-file");
  const watchdog = readFileSync(join(REPO, "scripts", "health-watchdog.ts"), "utf8");
  expect(watchdog).toContain('process.env.BASTRADE_MAINTENANCE_FILE ?? "/home/prince/bastrade/shared/MAINTENANCE"');
  // R5: the default and the shared/.env override resolve to the same file the watchdog would use.
  expect(maintenanceFileFor("/home/prince/bastrade", {})).toBe("/home/prince/bastrade/shared/MAINTENANCE");
  const root = tmp();
  mkdirSync(join(root, "shared"));
  writeFileSync(join(root, "shared", ".env"), "BASTRADE_MAINTENANCE_FILE=/run/bt/MAINT\n");
  expect(maintenanceFileFor(root, {})).toBe("/run/bt/MAINT");
});
