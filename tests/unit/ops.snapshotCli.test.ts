// R5 — scripts/ops/snapshot-db.ts: the safe manual copy used by the first-migration runbook.
import { afterEach, expect, test } from "bun:test";
import { Database } from "bun:sqlite";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";

const dirs: string[] = [];
afterEach(() => {
  for (const d of dirs.splice(0)) rmSync(d, { recursive: true, force: true });
});
const SCRIPT = resolve(import.meta.dir, "..", "..", "scripts", "ops", "snapshot-db.ts");
const run = (...args: string[]) => Bun.spawnSync([process.execPath, SCRIPT, ...args], { stdout: "pipe", stderr: "pipe" });

test("copies a WAL database into a new file, checks it, never overwrites", () => {
  const d = mkdtempSync(join(tmpdir(), "r5-snapcli-"));
  dirs.push(d);
  const db = new Database(join(d, "live.db"));
  db.exec("PRAGMA journal_mode = WAL; CREATE TABLE t (x); INSERT INTO t VALUES (1), (2);");
  const ok = run(join(d, "live.db"), join(d, "copy.db"));
  expect(ok.exitCode).toBe(0);
  expect(ok.stdout.toString()).toContain("integrity_check ok");
  expect(ok.stdout.toString()).toContain("t=2");
  expect(run(join(d, "live.db"), join(d, "copy.db")).exitCode).not.toBe(0);
  expect(run().exitCode).toBe(2);
  db.close();
});
