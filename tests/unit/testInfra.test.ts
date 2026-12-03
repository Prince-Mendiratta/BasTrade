// Test-infra — the tier scripts' own rules (scripts/test-lib.ts, scripts/test-affected.ts) and the
// suite-wide test environment (tests/setup/testEnv.ts). docs/testing.md describes the tiers.

import { describe, it, expect } from "bun:test";
import { existsSync, readdirSync, readFileSync, statSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, relative, resolve } from "node:path";
import { LATENCY_LANE, SPAWNED_ENTRIES, allCoreTestFiles } from "../../scripts/test-lib.ts";
import { classify, codeTokens, importClosure } from "../../scripts/test-affected.ts";
import { planCore } from "../../scripts/test-core.ts";
import { TEST_TMPFS_ROOT } from "../setup/tmpfs.ts";

const ROOT = resolve(import.meta.dir, "..", "..");

describe("test environment (tests/setup/testEnv.ts)", () => {
  it("points TMPDIR at this process's own tmpfs directory, and keeps the real disk reachable", () => {
    if (process.env.BASTRADE_TEST_TMPFS === "0" || !existsSync("/dev/shm")) return; // opted out / no tmpfs
    expect(tmpdir()).toBe(join(TEST_TMPFS_ROOT, String(process.pid)));
    expect(statSync(tmpdir()).isDirectory()).toBe(true);
    const disk = process.env.BASTRADE_TEST_DISK_TMPDIR;
    expect(disk).toBeDefined();
    expect(disk!.startsWith("/dev/shm")).toBe(false);
  });

  it("every bunfig.toml preloads the network guard FIRST, then the test environment", () => {
    const bunfigs = [join(ROOT, "bunfig.toml"), join(ROOT, "tests", "bunfig.toml"), ...readdirSync(join(ROOT, "tests")).map((d) => join(ROOT, "tests", d, "bunfig.toml")).filter(existsSync)];
    expect(bunfigs.length).toBeGreaterThan(3);
    for (const f of bunfigs) {
      const m = /^\s*preload\s*=\s*\[([^\]]*)\]/m.exec(readFileSync(f, "utf8"));
      const list = m ? [...m[1]!.matchAll(/"([^"]+)"/g)].map((x) => relative(ROOT, resolve(dirname(f), x[1]!))) : [];
      expect({ f: relative(ROOT, f), list }).toEqual({ f: relative(ROOT, f), list: ["tests/setup/networkGuard.ts", "tests/setup/testEnv.ts"] });
    }
  });
});

describe("tiers (scripts/test-lib.ts)", () => {
  it("the latency lane lists real test files, and test:core splits them out of the parallel batch", () => {
    for (const f of LATENCY_LANE) expect(existsSync(join(ROOT, f))).toBe(true);
    const { batch, lane } = planCore(allCoreTestFiles());
    expect(lane.sort()).toEqual([...LATENCY_LANE].sort());
    for (const f of LATENCY_LANE) expect(batch).not.toContain(f);
  });

  it("every test that spawns a child process declares what it spawns (test:quick's mapping layer)", () => {
    const spawning = allCoreTestFiles().filter((f) => /Bun\.spawn\(|spawnSync\(|child_process["']/.test(readFileSync(join(ROOT, f), "utf8")));
    expect(spawning.length).toBeGreaterThan(0);
    for (const f of spawning) expect({ f, declared: f in SPAWNED_ENTRIES }).toEqual({ f, declared: true });
    for (const [test, entries] of Object.entries(SPAWNED_ENTRIES)) {
      expect(existsSync(join(ROOT, test))).toBe(true);
      for (const e of entries) expect(existsSync(join(ROOT, e))).toBe(true);
    }
  });

  it("the sim e2e is selected by a change anywhere in the core's import closure (src/index.ts)", () => {
    const closure = importClosure(SPAWNED_ENTRIES["tests/sim/simRun.e2e.test.ts"]!);
    for (const f of ["src/index.ts", "src/bootstrap.ts", "src/engine/decide.ts", "src/execution/orderManager.ts", "src/sim/clock.ts"]) expect(closure.has(f)).toBe(true);
  });
});

describe("test:quick classification (scripts/test-affected.ts)", () => {
  const live = { exists: true, commentOnly: false };
  it("docs, web, suite-global, core and data files", () => {
    expect(classify("docs/testing.md", live)).toBe("docs");
    expect(classify("README.md", live)).toBe("docs");
    expect(classify("pine/scripts/s1.pine", live)).toBe("docs");
    expect(classify("web/app/routes/index.tsx", live)).toBe("web");
    expect(classify("package.json", live)).toBe("core-global");
    expect(classify("tests/unit/bunfig.toml", live)).toBe("core-global");
    expect(classify("tests/setup/testEnv.ts", live)).toBe("core-global");
    expect(classify("src/engine/decide.ts", live)).toBe("core");
    expect(classify("tests/helpers/futures.ts", live)).toBe("core");
    expect(classify("src/store/schema.sql", live)).toBe("data");
    expect(classify("tests/fixtures/canary/dry-run-nfo.json", live)).toBe("data");
  });

  it("a deleted core module runs everything; a comment-only edit runs nothing", () => {
    expect(classify("src/engine/gone.ts", { exists: false, commentOnly: false })).toBe("core-global");
    expect(classify("src/engine/decide.ts", { exists: true, commentOnly: true })).toBe("noop");
    expect(classify("web/app/x.tsx", { exists: true, commentOnly: true })).toBe("noop");
  });

  it("codeTokens ignores comments and whitespace but not code, strings, regexes or templates", () => {
    const same = (a: string, b: string) => JSON.stringify(codeTokens(a)) === JSON.stringify(codeTokens(b));
    expect(same("const a = 1; // one", "/** doc */\nconst a  =  1; /* other */")).toBe(true);
    expect(same("const a = 1;", "const a = 2;")).toBe(false);
    expect(same('const s = "// not a comment";', 'const s = "// changed";')).toBe(false);
    expect(same("const r = /a\\/\\/b/;", "const r = /a\\/\\/c/;")).toBe(false); // `//` inside a regex is code
    expect(same("const t = `x ${a} // y`;", "const t = `x ${a} // z`;")).toBe(false);
    expect(same("type T = { a: string };", "type T = { a: number };")).toBe(false); // types still typecheck
  });
});
