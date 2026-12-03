// R5 × R4 — the maintenance flag file (/home/prince/bastrade/shared/MAINTENANCE, or
// BASTRADE_MAINTENANCE_FILE): while it exists R4's watchdog neither restarts nor pages.
import { afterEach, expect, test } from "bun:test";
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { holdMaintenance, maintenancePath } from "../../scripts/ops/lib/maintenance.ts";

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

test("hold writes the reason and the start time; release removes only our own flag, once", () => {
  const p = join(tmp(), "MAINTENANCE");
  const h = holdMaintenance(p, "deploy 2026…-abc");
  expect(h.created).toBe(true);
  const text = readFileSync(p, "utf8");
  expect(text).toContain("deploy 2026…-abc");
  expect(text).toMatch(/started \d{4}-\d{2}-\d{2}T/);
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
