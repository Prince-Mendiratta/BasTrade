// R5 — the ops CLIs as the timers run them, against a /tmp root and a directory target (never Azure,
// never systemctl): backup → restore drill (full + structural) → decrypt → disk check → usage errors.
import { afterAll, beforeAll, describe, expect, setDefaultTimeout, test } from "bun:test";
import { Database } from "bun:sqlite";
import { generateKeyPairSync } from "node:crypto";
import { existsSync, mkdirSync, mkdtempSync, readdirSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { openDb, closeDb } from "../../src/store/db.ts";

setDefaultTimeout(60_000);
const REPO = resolve(import.meta.dir, "..", "..");
let root = "";
let remote = "";

function run(script: string, args: string[], stdin?: string): { code: number; out: string } {
  const p = Bun.spawnSync([process.execPath, join(REPO, "scripts", "ops", script), "--root", root, ...args], {
    cwd: root,
    env: { PATH: process.env.PATH ?? "/usr/bin:/bin", HOME: root, TMPDIR: tmpdir() },
    stdout: "pipe",
    stderr: "pipe",
    ...(stdin !== undefined ? { stdin: Buffer.from(stdin) } : {}),
  });
  return { code: p.exitCode ?? -1, out: `${p.stdout.toString()}${p.stderr.toString()}` };
}

beforeAll(() => {
  root = mkdtempSync(join(tmpdir(), "r5-cli-"));
  remote = join(root, "remote");
  mkdirSync(join(root, "shared", "data"), { recursive: true });
  mkdirSync(join(root, "shared", "web-data"), { recursive: true });
  mkdirSync(join(root, "shared", "keys"), { recursive: true });
  const db = openDb(join(root, "shared", "data", "bastrade.db"));
  db.exec("INSERT INTO symbols (symbol, qty) VALUES ('RELIANCE', 5)");
  closeDb(db);
  const auth = new Database(join(root, "shared", "web-data", "auth.db"));
  auth.exec("CREATE TABLE user (id TEXT); INSERT INTO user VALUES ('u1');");
  auth.close();
  const { publicKey, privateKey } = generateKeyPairSync("rsa", { modulusLength: 3072 });
  writeFileSync(join(root, "shared", "keys", "backup-recipient.pub"), publicKey.export({ type: "spki", format: "pem" }).toString());
  writeFileSync(join(root, "prince-private.key"), privateKey.export({ type: "pkcs8", format: "pem" }).toString());
  writeFileSync(join(root, "shared", ".env"), "PORT=18099\n");
  writeFileSync(join(root, "shared", "ops.env"), `BACKUP_RECIPIENT=${join(root, "shared", "keys", "backup-recipient.pub")}\nBACKUP_TARGET=dir:${remote}\n`);
});
afterAll(() => rmSync(root, { recursive: true, force: true }));

describe("ops CLIs", () => {
  test("backup.ts → encrypted copies on the target; restore-drill.ts full and structural; decrypt.ts", () => {
    const b = run("backup.ts", ["--allow-market-hours"]);
    expect(b.code).toBe(0);
    expect(b.out).toContain("OK");
    expect(readdirSync(join(remote, "daily", "core"))).toHaveLength(1);

    const full = run("restore-drill.ts", ["--key", join(root, "prince-private.key")]);
    expect(full.out).toContain("PASSED");
    expect(full.code).toBe(0);
    const viaStdin = run("restore-drill.ts", ["--key-stdin", "--labels", "core"], require("node:fs").readFileSync(join(root, "prince-private.key"), "utf8"));
    expect(viaStdin.code).toBe(0);
    expect(viaStdin.out).toContain("(full)");
    const structural = run("restore-drill.ts", []);
    expect(structural.code).toBe(0);
    expect(structural.out).toContain("structural");

    const file = readdirSync(join(remote, "daily", "core"))[0]!;
    const out = join(root, "restored.db");
    const d = run("decrypt.ts", ["--key", join(root, "prince-private.key"), join(remote, "daily", "core", file), out]);
    expect(d.code).toBe(0);
    expect(d.out).toContain("integrity_check ok");
    expect(run("decrypt.ts", ["--key", join(root, "prince-private.key"), join(remote, "daily", "core", file), out]).code).toBe(2);
  });

  test("backup.ts --on-change: a baseline, then nothing until the config changes", () => {
    expect(run("backup.ts", ["--on-change", "--allow-market-hours"]).code).toBe(0);
    const n = existsSync(join(remote, "onchange", "core")) ? readdirSync(join(remote, "onchange", "core")).length : 0;
    expect(n).toBe(1);
    expect(run("backup.ts", ["--on-change", "--allow-market-hours"]).code).toBe(0);
    expect(readdirSync(join(remote, "onchange", "core"))).toHaveLength(1);
  });

  test("disk-check.ts: healthy above the floor; below it a P1 audit row is written once", () => {
    expect(run("disk-check.ts", ["--min-free-gb", "1"]).code).toBe(0);
    expect(run("disk-check.ts", ["--min-free-gb", "99999999"]).code).toBe(1);
    expect(run("disk-check.ts", ["--min-free-gb", "99999999"]).code).toBe(1);
    const db = new Database(join(root, "shared", "data", "bastrade.db"), { readonly: true });
    const rows = db.query<{ payload: string }, []>("SELECT payload FROM audit_log WHERE reason = 'alert:P1:disk_low'").all();
    db.close();
    expect(rows).toHaveLength(1);
    const payload = JSON.parse(rows[0]!.payload) as Record<string, unknown>;
    expect(String(payload.why)).toContain("GB free");
    expect(String(payload.fix).length).toBeGreaterThan(10);
  });

  test("usage errors exit 2 before touching anything", () => {
    expect(run("deploy.ts", []).code).toBe(2);
    expect(run("deploy.ts", ["--ref", "x", "--emergency"]).code).toBe(2);
    expect(run("deploy.ts", ["--ref", "x", "--skip-tests"]).code).toBe(2);
    expect(run("deploy.ts", ["--ref", "x", "--bogus", "1"]).code).toBe(2);
    expect(run("rollback.ts", ["--emergency"]).code).toBe(2);
    expect(run("backup.ts", ["--nope"]).code).toBe(2);
  });

  test("schedule.ts prints the effective schedule and renders the timer drop-ins", () => {
    const p = run("schedule.ts", []);
    expect(p.code).toBe(0);
    expect(p.out).toContain("08:40");
    expect(p.out).toContain("00:30");
    const out = join(root, "dropins");
    const r = run("schedule.ts", ["--render-timers", out]);
    expect(r.code).toBe(0);
    expect(require("node:fs").readFileSync(join(out, "bastrade-backup.timer.d", "schedule.conf"), "utf8")).toContain("OnCalendar=*-*-* 00:30:00 Asia/Kolkata");
  });

  test("rollback.ts --list needs no services", () => {
    const r = run("rollback.ts", ["--list"]);
    expect(r.code).toBe(0);
  });
});
