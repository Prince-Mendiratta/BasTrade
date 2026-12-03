// Ops render — ONE release root. Production moves from user prince to prince-dev (5 Dec 2026), so no
// tool may fall back to a hard-coded /home/prince/bastrade: the root is $BASTRADE_ROOT (every unit sets
// it), else ~/bastrade of the user running the tool. Before this, running as prince-dev, the disk
// check stat'ed prince's home (EACCES: silently dead) and the watchdog looked for the maintenance flag
// there (so it ignored deploy flags and could restart the core mid-deploy).
import { afterEach, describe, expect, test } from "bun:test";
import { existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, statSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { DEFAULT_ROOT, parseArgs, rootFrom } from "../../scripts/ops/lib/cli.ts";
import { defaultRoot } from "../../scripts/ops/lib/root.ts";
import { maintenanceFileFor } from "../../scripts/ops/lib/maintenance.ts";

const REPO = resolve(import.meta.dir, "..", "..");
const dirs: string[] = [];
afterEach(() => {
  for (const d of dirs.splice(0)) rmSync(d, { recursive: true, force: true });
});
const tmp = (): string => {
  const d = mkdtempSync(join(tmpdir(), "ops-root-"));
  dirs.push(d);
  return d;
};

describe("defaultRoot: $BASTRADE_ROOT, else ~/bastrade", () => {
  test("BASTRADE_ROOT wins (trimmed); unset or blank → <home>/bastrade", () => {
    expect(defaultRoot({ BASTRADE_ROOT: "/srv/bt/bastrade" }, () => "/home/x")).toBe("/srv/bt/bastrade");
    expect(defaultRoot({ BASTRADE_ROOT: "  /srv/bt/bastrade \n" }, () => "/home/x")).toBe("/srv/bt/bastrade");
    expect(defaultRoot({}, () => "/home/prince-dev")).toBe("/home/prince-dev/bastrade");
    expect(defaultRoot({ BASTRADE_ROOT: "   " }, () => "/home/prince-dev")).toBe("/home/prince-dev/bastrade");
  });

  test("the ops CLIs' DEFAULT_ROOT is that same constant; --root still wins", () => {
    expect(DEFAULT_ROOT).toBe(defaultRoot());
    expect(rootFrom(parseArgs(["--root", "/srv/given"], []))).toBe("/srv/given");
  });
});

describe("no hard-coded prince in the tooling", () => {
  const walk = (d: string): string[] =>
    readdirSync(d, { withFileTypes: true }).flatMap((e) => (e.isDirectory() ? (e.name === "node_modules" ? [] : walk(join(d, e.name))) : [join(d, e.name)]));

  // /home/prince itself, not /home/prince-dev (a different user's home, fine as an example).
  const PRINCE_HOME = /\/home\/prince(?![\w-])/;
  // The one allowed mention: the render's guard against it (scripts/ops/lib/units.ts).
  const GUARD = 'export const LEGACY_HOME = "/home/prince/";';

  test("scripts/ and src/ name no /home/prince path (code and comments alike)", () => {
    const hits: string[] = [];
    for (const f of [...walk(join(REPO, "scripts")), ...walk(join(REPO, "src"))]) {
      if (!/\.(ts|tsx|js|mjs)$/.test(f)) continue;
      readFileSync(f, "utf8")
        .split("\n")
        .forEach((l, i) => {
          if (PRINCE_HOME.test(l) && l.trim() !== GUARD) hits.push(`${f.slice(REPO.length + 1)}:${i + 1}: ${l.trim()}`);
        });
    }
    expect(hits).toEqual([]);
    expect(readFileSync(join(REPO, "scripts", "ops", "lib", "units.ts"), "utf8")).toContain(GUARD);
  });

  test("deploy/ (outside parked/) names no /home/prince path and no User=prince", () => {
    const hits: string[] = [];
    for (const f of walk(join(REPO, "deploy"))) {
      if (f.includes(`${join(REPO, "deploy", "parked")}/`)) continue;
      const t = readFileSync(f, "utf8");
      if (PRINCE_HOME.test(t) || /^User=prince$/m.test(t)) hits.push(f.slice(REPO.length + 1));
    }
    expect(hits).toEqual([]);
  });
});

describe("the deploy tools' flag path agrees with BASTRADE_ROOT", () => {
  test("a shared/.env that sets BASTRADE_ROOT to ANOTHER root is refused (systemd would hand it to the watchdog)", () => {
    const root = tmp();
    mkdirSync(join(root, "shared"));
    writeFileSync(join(root, "shared", ".env"), "BASTRADE_ROOT=/home/prince/bastrade\n");
    expect(() => maintenanceFileFor(root)).toThrow(/BASTRADE_ROOT/);
    writeFileSync(join(root, "shared", ".env"), `BASTRADE_ROOT=${root}\n`);
    expect(maintenanceFileFor(root)).toBe(join(root, "shared", "MAINTENANCE"));
  });
});

describe("disk-check.ts gets the root", () => {
  const run = (env: Record<string, string>, args: string[] = []): { code: number; out: string } => {
    const p = Bun.spawnSync([process.execPath, join(REPO, "scripts", "ops", "disk-check.ts"), "--min-free-gb", "1", ...args], {
      cwd: tmpdir(),
      env: { PATH: process.env.PATH ?? "/usr/bin:/bin", TMPDIR: tmpdir(), ...env },
      stdout: "pipe",
      stderr: "pipe",
    });
    return { code: p.exitCode ?? -1, out: `${p.stdout.toString()}${p.stderr.toString()}` };
  };

  test("without --root it checks $BASTRADE_ROOT (as its unit sets it), not some other home", () => {
    const root = tmp();
    mkdirSync(join(root, "shared", "data"), { recursive: true });
    const r = run({ BASTRADE_ROOT: root, HOME: join(root, "no-such-home") });
    expect(r.code, r.out).toBe(0);
    expect(r.out).toMatch(/disk \d+(\.\d+)? GB free/);
    expect(statSync(join(root, "shared", "ops-state", "disk.json")).isFile()).toBe(true);
  });

  test("without --root or BASTRADE_ROOT it checks ~/bastrade of the user running it", () => {
    const home = tmp();
    mkdirSync(join(home, "bastrade", "shared", "data"), { recursive: true });
    const r = run({ HOME: home });
    expect(r.code, r.out).toBe(0);
    expect(existsSync(join(home, "bastrade", "shared", "ops-state", "disk.json"))).toBe(true);
  });

  test("a root with no shared/ FAILS the unit (exit 2), instead of exit 1, which the unit counts as success", () => {
    const root = tmp();
    const r = run({ BASTRADE_ROOT: root, HOME: root });
    expect(r.code, r.out).toBe(2);
    expect(r.out).toContain(join(root, "shared"));
    expect(existsSync(join(root, "shared"))).toBe(false);
  });
});
