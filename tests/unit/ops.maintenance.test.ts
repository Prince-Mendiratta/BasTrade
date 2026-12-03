// R5 × R4 — the maintenance flag file (/home/prince/bastrade/shared/MAINTENANCE, or
// BASTRADE_MAINTENANCE_FILE): while it exists R4's watchdog neither restarts nor pages.
import { afterEach, expect, test } from "bun:test";
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { holdMaintenance, maintenanceFileFor, maintenancePath } from "../../scripts/ops/lib/maintenance.ts";
import { mkdirSync } from "node:fs";

const dirs: string[] = [];
afterEach(() => {
  for (const d of dirs.splice(0)) rmSync(d, { recursive: true, force: true });
});
const tmp = (): string => {
  const d = mkdtempSync(join(tmpdir(), "r5-maint-"));
  dirs.push(d);
  return d;
};

test("the path: <root>/shared/MAINTENANCE, or BASTRADE_MAINTENANCE_FILE", () => {
  expect(maintenancePath("/home/prince/bastrade", {})).toBe("/home/prince/bastrade/shared/MAINTENANCE");
  expect(maintenancePath("/x", { BASTRADE_MAINTENANCE_FILE: "/run/bt/maint" })).toBe("/run/bt/maint");
});

test("hold writes key=value lines R4's watchdog parses (reason, pid, started); release removes only our own flag, once", () => {
  const p = join(tmp(), "MAINTENANCE");
  const h = holdMaintenance(p, "deploy 2026…-abc");
  expect(h.created).toBe(true);
  const kv = Object.fromEntries(readFileSync(p, "utf8").trim().split("\n").map((l) => [l.slice(0, l.indexOf("=")), l.slice(l.indexOf("=") + 1)]));
  expect(kv.reason).toBe("deploy 2026…-abc");
  expect(Number(kv.pid)).toBe(process.pid);
  expect(kv.started).toMatch(/^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}/);
  expect(kv.token).toMatch(/^[0-9a-f]{16}$/);
  h.release();
  expect(existsSync(p)).toBe(false);
  h.release(); // idempotent
});

test("an existing flag (someone else's) is neither replaced nor removed", () => {
  const p = join(tmp(), "MAINTENANCE");
  writeFileSync(p, "operator: hands off\n");
  const h = holdMaintenance(p, "deploy");
  expect(h.created).toBe(false);
  h.release();
  expect(readFileSync(p, "utf8")).toBe("operator: hands off\n");
});

test("if someone replaced our flag meanwhile, release leaves theirs", () => {
  const p = join(tmp(), "MAINTENANCE");
  const h = holdMaintenance(p, "deploy");
  writeFileSync(p, "operator took over\n");
  h.release();
  expect(readFileSync(p, "utf8")).toBe("operator took over\n");
});

test("SIGHUP (an SSH drop), SIGINT and SIGTERM release the flag before the CLI exits", async () => {
  for (const sig of ["SIGHUP", "SIGINT", "SIGTERM"] as const) {
    const d = tmp();
    const p = join(d, "MAINTENANCE");
    const script = join(d, "hold.ts");
    writeFileSync(
      script,
      `import { holdMaintenance, releaseOnSignals } from ${JSON.stringify(join(import.meta.dir, "..", "..", "scripts", "ops", "lib", "maintenance.ts"))};
releaseOnSignals();
holdMaintenance(${JSON.stringify(p)}, "test hold");
console.log("held");
setInterval(() => {}, 1000);
`,
    );
    const proc = Bun.spawn([process.execPath, script], { stdout: "pipe", stderr: "pipe" });
    const reader = proc.stdout.getReader();
    await reader.read(); // "held"
    expect(existsSync(p)).toBe(true);
    proc.kill(sig);
    await proc.exited;
    expect(existsSync(p), sig).toBe(false);
  }
});

test("ONE source for the path: shared/.env (what R4's watchdog loads via EnvironmentFile), never ops.env or the shell", () => {
  const root = tmp();
  mkdirSync(join(root, "shared"), { recursive: true });
  expect(maintenanceFileFor(root, { BASTRADE_MAINTENANCE_FILE: "/from/the/shell" })).toBe(join(root, "shared", "MAINTENANCE"));
  writeFileSync(join(root, "shared", "ops.env"), "BASTRADE_MAINTENANCE_FILE=/from/ops.env\n");
  expect(maintenanceFileFor(root, {})).toBe(join(root, "shared", "MAINTENANCE"));
  writeFileSync(join(root, "shared", ".env"), "PORT=8080\nBASTRADE_MAINTENANCE_FILE=/run/bastrade/maint\n");
  expect(maintenanceFileFor(root, { BASTRADE_MAINTENANCE_FILE: "/from/the/shell" })).toBe("/run/bastrade/maint");
});
