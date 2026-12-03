// Test-infra — the tier scripts' own rules (scripts/test-lib.ts, scripts/test-affected.ts) and the
// suite-wide test environment (tests/setup/testEnv.ts). docs/testing.md describes the tiers.

import { describe, it, expect } from "bun:test";
import { existsSync, readdirSync, readFileSync, statSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, relative, resolve } from "node:path";
import { LATENCY_LANE, SPAWNED_ENTRIES, SPAWNS_SYSTEM_ONLY, SPAWN_NOT_CALLED, allCoreTestFiles, bunDiscoveredTestFiles, defaultWorkers, maxWorkers } from "../../scripts/test-lib.ts";
import { classify, importClosure, sameCode, testsMentioning } from "../../scripts/test-affected.ts";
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

  it("allCoreTestFiles() is exactly the set `bun test` discovers (*.test.*, *_test.*, *.spec.*, …)", async () => {
    expect(await bunDiscoveredTestFiles()).toEqual(allCoreTestFiles());
  }, 60_000);

  it("every test whose import closure spawns repo code declares what it spawns (test:quick's mapping layer)", () => {
    const SPAWNS = /Bun\.spawn\(|Bun\.spawnSync\(|spawnSync\(|child_process["']/;
    const spawner = new Map<string, boolean>();
    const spawns = (f: string): boolean => {
      if (!spawner.has(f)) spawner.set(f, !SPAWNS_SYSTEM_ONLY.includes(f) && SPAWNS.test(readFileSync(join(ROOT, f), "utf8")));
      return spawner.get(f)!;
    };
    let seen = 0;
    for (const t of allCoreTestFiles()) {
      const via = [...importClosure([t])].filter(spawns);
      if (via.length === 0) continue;
      seen += 1;
      const ok = t in SPAWNED_ENTRIES || t in SPAWN_NOT_CALLED;
      expect({ t, via, declaredOrExempt: ok }).toEqual({ t, via, declaredOrExempt: true });
    }
    expect(seen).toBeGreaterThan(3);
    for (const [test, entries] of Object.entries(SPAWNED_ENTRIES)) {
      expect(existsSync(join(ROOT, test))).toBe(true);
      for (const e of entries) expect(existsSync(join(ROOT, e))).toBe(true);
    }
    for (const t of Object.keys(SPAWN_NOT_CALLED)) expect(existsSync(join(ROOT, t))).toBe(true);
  });

  it("the worker default is load-aware: within [2, min(8, cores/2)], and BASTRADE_TEST_WORKERS overrides it", () => {
    const prev = process.env.BASTRADE_TEST_WORKERS;
    try {
      delete process.env.BASTRADE_TEST_WORKERS;
      const n = defaultWorkers();
      expect(n).toBeGreaterThanOrEqual(2);
      expect(n).toBeLessThanOrEqual(maxWorkers());
      process.env.BASTRADE_TEST_WORKERS = "3";
      expect(defaultWorkers()).toBe(3);
    } finally {
      if (prev === undefined) delete process.env.BASTRADE_TEST_WORKERS;
      else process.env.BASTRADE_TEST_WORKERS = prev;
    }
  });

  it("the sim e2e is selected by a change anywhere in the core's import closure (src/index.ts)", () => {
    const closure = importClosure(SPAWNED_ENTRIES["tests/sim/simRun.e2e.test.ts"]!);
    for (const f of ["src/index.ts", "src/bootstrap.ts", "src/engine/decide.ts", "src/execution/orderManager.ts", "src/sim/clock.ts"]) expect(closure.has(f)).toBe(true);
  });
});

describe("test:quick classification (scripts/test-affected.ts) — when in doubt it runs", () => {
  const live = { exists: true, commentOnly: false };
  it("web, suite-global and core code by path; EVERYTHING else is mention-scanned (docs, *.pine, fixtures, schema.sql)", () => {
    expect(classify("web/app/routes/index.tsx", live)).toBe("web");
    expect(classify("package.json", live)).toBe("core-global");
    expect(classify("tests/unit/bunfig.toml", live)).toBe("core-global");
    expect(classify("tests/setup/testEnv.ts", live)).toBe("core-global");
    expect(classify("src/engine/decide.ts", live)).toBe("core");
    expect(classify("tests/helpers/futures.ts", live)).toBe("core");
    for (const f of ["docs/testing.md", "README.md", "script.pine", "pine/scripts/s1.pine", "src/store/schema.sql", "tests/fixtures/canary/dry-run-nfo.json"]) {
      expect({ f, kind: classify(f, live) }).toEqual({ f, kind: "data" });
    }
    expect(classify("tests/timings.json", live)).toBe("docs"); // the scheduling seed: read by no test
  });

  it("the mention scan finds tests that READ a doc, a pine script or a fixture (in code, not in comments)", () => {
    const tests = allCoreTestFiles();
    expect(testsMentioning("tests/fixtures/backtest/eq-golden.md", tests)).toContain("tests/unit/backtest.eq.golden.test.ts");
    expect(testsMentioning("docs/specs/tradingview-alert-setup.md", tests)).toContain("tests/contract/alertContract.test.ts");
    expect(testsMentioning("src/store/schema.sql", tests).length).toBeGreaterThan(50); // via src/store/db.ts
    const unread = ["docs", ["nobody", "reads", "this"].join("-") + ".md"].join("/"); // built at run time: not a mention itself
    expect(testsMentioning(unread, tests)).toEqual([]);
  });

  it("a deleted core module runs everything; a comment-only edit runs nothing", () => {
    expect(classify("src/engine/gone.ts", { exists: false, commentOnly: false })).toBe("core-global");
    expect(classify("src/engine/decide.ts", { exists: true, commentOnly: true })).toBe("noop");
    expect(classify("web/app/x.tsx", { exists: true, commentOnly: true })).toBe("noop");
  });

  it("comment-only means the same AST: comments and whitespace are free, code / ASI / directives / parse errors are not", () => {
    // comment / whitespace only → the same code
    expect(sameCode("const a = 1; // one", "/** doc */\nconst a  =  1; /* other */")).toBe(true);
    // code, strings, regexes, templates, types
    expect(sameCode("const a = 1;", "const a = 2;")).toBe(false);
    expect(sameCode('const s = "// not a comment";', 'const s = "// changed";')).toBe(false);
    expect(sameCode("const r = /a\\/\\/b/;", "const r = /a\\/\\/c/;")).toBe(false); // `//` inside a regex is code
    expect(sameCode("const t = `x ${a} // y`;", "const t = `x ${a} // z`;")).toBe(false);
    expect(sameCode("type T = { a: string };", "type T = { a: number };")).toBe(false); // types still typecheck
    // ASI: the same tokens, a different program
    expect(sameCode("function f(x: number) { return (x); }", "function f(x: number) { return\n(x); }")).toBe(false);
    expect(sameCode("let x = 1, y = 2;\nx\n++y;", "let x = 1, y = 2;\nx++\ny;")).toBe(false);
    // directive comments are code
    expect(sameCode("// @ts-expect-error\nconst a: number = 'x';", "const a: number = 'x';")).toBe(false);
    expect(sameCode("// @ts-ignore\nf();", "// @ts-nocheck\nf();")).toBe(false);
    expect(sameCode('/// <reference types="bun-types" />\nf();', "f();")).toBe(false);
    expect(sameCode("// @bun\nf();", "f();")).toBe(false); // Bun's pragma (a pre-transpiled file) changes how it loads
    // a parse error on either side → not provably comment-only
    expect(sameCode("const a = ;", "const a = ; // x")).toBe(false);
  });
});
