#!/usr/bin/env bun
// test:quick — run only what a change can affect. For use while coding (target < 15 s).
//
//   bun scripts/test-affected.ts                  # the working tree vs HEAD (staged, unstaged, untracked)
//   bun scripts/test-affected.ts --base feat/v2   # everything on this branch since it left feat/v2 (+ the tree)
//   bun scripts/test-affected.ts --list           # print the plan and the selected files; run nothing
//   bun scripts/test-affected.ts --no-web         # skip the web lane even if web/ changed
//
// How the selection works (docs/testing.md, "test:quick"):
//   1. The changed files: `git diff --name-only --no-renames <base>` + untracked files. With --base,
//      <base> is the MERGE-BASE of that ref and HEAD (what this branch changed, not what the ref
//      gained since).
//   2. Each file is classified:
//        • comment / whitespace-only edit of a .ts/.tsx/.js file (identical token streams, parsed
//          with the TypeScript parser) → nothing;
//        • docs: *.md, docs/, pine/, *.pine, .gitignore, tests/timings.json → nothing;
//        • web/** → the web lane (web typecheck + `vitest --changed`); web/e2e or a Playwright
//          config → also suggests `bun run test:web -- --e2e`;
//        • a suite-global file (package.json, bun.lock, tsconfig.json, any bunfig.toml,
//          tests/setup/, types/) or a deleted core module → the WHOLE core suite;
//        • core code (src/, scripts/, tests/) → `bun test --changed=<base>` (Bun follows the
//          import graph) PLUS the mapping below;
//        • any other file → tests (and the modules they import) that mention its file name;
//          nothing if none does.
//   3. The mapping layer adds what the import graph cannot see:
//        • tests that run code as a CHILD PROCESS (scripts/test-lib.ts SPAWNED_ENTRIES): the sim
//          e2e spawns src/index.ts on the clock preload, so ANY change in the core's import closure
//          selects it; live-canary, the lock holder, the clock preload likewise;
//        • data files read with fs (fixtures, contracts): the tests that mention them, directly or
//          through a module they import.
//   4. It runs: the core typecheck (incremental) ‖ the selected core files in parallel, then any
//      selected latency-lane files serially; then the web lane. It never runs the golden days;
//      it prints when the rules (docs/testing.md) call for `bun run test:sims`.

import { existsSync, mkdtempSync, readFileSync, rmSync, statSync } from "node:fs";
import { basename, dirname, join, relative, resolve } from "node:path";
import { tmpdir } from "node:os";
import ts from "typescript";
import { CORE_GLOBAL_FILES, REPO_ROOT, SPAWNED_ENTRIES, allCoreTestFiles, bunTestCmd, coreTypecheckCmd, defaultWorkers, run, secs, summarize } from "./test-lib.ts";
import { planCore } from "./test-core.ts";
import { sweepTestTmpfs } from "../tests/setup/tmpfs.ts";

// ── git ─────────────────────────────────────────────────────────────────────────────────────

function git(args: string[]): string {
  const r = Bun.spawnSync(["git", ...args], { cwd: REPO_ROOT, stdout: "pipe", stderr: "pipe" });
  if (r.exitCode !== 0) throw new Error(`git ${args.join(" ")}: ${r.stderr.toString().trim()}`);
  return r.stdout.toString();
}

/** The comparison point: HEAD, or the merge-base of `ref` and HEAD. */
export function resolveBase(ref: string | null): string {
  if (ref === null || ref === "HEAD") return git(["rev-parse", "HEAD"]).trim();
  return git(["merge-base", ref, "HEAD"]).trim();
}

export function changedFiles(base: string): string[] {
  const diff = git(["diff", "--name-only", "--no-renames", base]).split("\n");
  const untracked = git(["ls-files", "--others", "--exclude-standard"]).split("\n");
  return [...new Set([...diff, ...untracked].map((s) => s.trim()).filter(Boolean))].sort();
}

function contentAt(base: string, path: string): string | null {
  const r = Bun.spawnSync(["git", "show", `${base}:${path}`], { cwd: REPO_ROOT, stdout: "pipe", stderr: "pipe" });
  return r.exitCode === 0 ? r.stdout.toString() : null;
}

// ── comment-only detection ──────────────────────────────────────────────────────────────────

const CODE_EXT = /\.(ts|tsx|mts|cts|js|jsx|mjs|cjs)$/;

/** The token texts of a source file, comments and whitespace excluded (TypeScript's parser). */
export function codeTokens(src: string, fileName = "x.tsx"): string[] {
  const kind = /\.(tsx|jsx)$/.test(fileName) ? ts.ScriptKind.TSX : /\.(js|mjs|cjs)$/.test(fileName) ? ts.ScriptKind.JS : ts.ScriptKind.TS;
  const sf = ts.createSourceFile(fileName, src, ts.ScriptTarget.Latest, false, kind);
  const out: string[] = [];
  const visit = (n: ts.Node): void => {
    if (n.kind >= ts.SyntaxKind.FirstJSDocNode && n.kind <= ts.SyntaxKind.LastJSDocNode) return;
    const kids = n.getChildren(sf);
    if (kids.length === 0) {
      if (n.kind !== ts.SyntaxKind.EndOfFileToken) out.push(n.getText(sf));
    } else for (const k of kids) visit(k);
  };
  visit(sf);
  return out;
}

/** True if `path` changed only in comments / whitespace since `base`. */
export function commentOnlyChange(base: string, path: string): boolean {
  if (!CODE_EXT.test(path)) return false;
  const abs = join(REPO_ROOT, path);
  if (!existsSync(abs)) return false;
  const before = contentAt(base, path);
  if (before === null) return false;
  const a = codeTokens(before, path);
  const b = codeTokens(readFileSync(abs, "utf8"), path);
  return a.length === b.length && a.every((t, i) => t === b[i]);
}

// ── the import graph (for the mapping layer) ────────────────────────────────────────────────

const transpiler = new Bun.Transpiler({ loader: "tsx" });

function resolveImport(from: string, spec: string): string | null {
  if (!spec.startsWith(".")) return null;
  const base = resolve(dirname(join(REPO_ROOT, from)), spec);
  for (const c of [base, `${base}.ts`, `${base}.tsx`, join(base, "index.ts")]) {
    try {
      if (statSync(c).isFile()) return relative(REPO_ROOT, c);
    } catch {
      /* not this candidate */
    }
  }
  return null;
}

const importCache = new Map<string, string[]>();
/** Repo-relative files `file` imports (static, dynamic and require), resolved. */
export function importsOf(file: string): string[] {
  const hit = importCache.get(file);
  if (hit) return hit;
  let out: string[] = [];
  try {
    const src = readFileSync(join(REPO_ROOT, file), "utf8");
    out = transpiler
      .scanImports(src)
      .map((i) => resolveImport(file, i.path))
      .filter((x): x is string => x !== null);
  } catch {
    out = [];
  }
  importCache.set(file, out);
  return out;
}

/** Every file reachable from `entries` through relative imports (entries included). */
export function importClosure(entries: readonly string[]): Set<string> {
  const seen = new Set<string>();
  const stack = [...entries];
  while (stack.length) {
    const f = stack.pop()!;
    if (seen.has(f) || !existsSync(join(REPO_ROOT, f))) continue;
    seen.add(f);
    stack.push(...importsOf(f));
  }
  return seen;
}

/** Test files whose import closure contains any of `targets`. */
function testsReaching(targets: ReadonlySet<string>, tests: readonly string[]): string[] {
  if (targets.size === 0) return [];
  return tests.filter((t) => [...importClosure([t])].some((f) => targets.has(f)));
}

// ── classification ──────────────────────────────────────────────────────────────────────────

export type Kind = "noop" | "docs" | "web" | "core-global" | "core" | "data";

export function classify(path: string, opts: { exists: boolean; commentOnly: boolean }): Kind {
  if (/\.md$/i.test(path) || /^docs\//.test(path) || /^pine\//.test(path) || /\.pine$/.test(path) || path === ".gitignore" || path === "tests/timings.json") return "docs";
  if (path.startsWith("web/")) return opts.commentOnly ? "noop" : "web";
  if (CORE_GLOBAL_FILES.some((re) => re.test(path))) return "core-global";
  if (/^(src|scripts|tests)\//.test(path) && CODE_EXT.test(path)) {
    if (!opts.exists) return "core-global"; // a deleted module: its importers can only be found by running everything
    return opts.commentOnly ? "noop" : "core";
  }
  return "data";
}

/** Paths whose change calls for the golden days too (docs/testing.md). Advice only. */
export const SIM_RELEVANT: readonly RegExp[] = [
  /^src\/execution\//, // order flow, exits, square-off, reconciler, supervisor
  /^src\/broker\//, // session, feeds, order updates, scrip master
  /^src\/sim\//,
  /^src\/index\.ts$/,
  /^src\/bootstrap\.ts$/,
  /^src\/server\/(webhook|lifecycle|session)\.ts$/,
  /^scripts\/(sim-run|angel-sim|tv-emulate)\.ts$/,
];

export interface Plan {
  base: string;
  changed: { path: string; kind: Kind }[];
  /** "all" = the whole core suite; [] = none. */
  core: "all" | string[];
  /** Why each extra file was added by the mapping layer. */
  extras: Record<string, string>;
  web: boolean;
  playwright: boolean;
  typecheck: boolean;
  sims: string[];
}

/** Bun's own selection: `bun test --changed=<base>` listed (not run) via a no-match filter + junit. */
export async function bunChangedSelection(base: string): Promise<string[]> {
  const dir = mkdtempSync(join(tmpdir(), "bastrade-affected-"));
  const out = join(dir, "list.xml");
  try {
    await run([process.execPath, "test", `--changed=${base}`, `--parallel=${defaultWorkers()}`, "-t", "^\\b\\B$", "--reporter=junit", `--reporter-outfile=${out}`], { quiet: true });
    if (!existsSync(out)) return [];
    const xml = readFileSync(out, "utf8");
    return [...new Set([...xml.matchAll(/<testsuite name="([^"]+\.test\.ts)"/g)].map((m) => m[1]!))].sort();
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
}

export async function plan(baseRef: string | null): Promise<Plan> {
  const base = resolveBase(baseRef);
  const files = changedFiles(base);
  const changed = files.map((path) => {
    const exists = existsSync(join(REPO_ROOT, path));
    return { path, kind: classify(path, { exists, commentOnly: exists && commentOnlyChange(base, path) }) };
  });
  const kinds = (k: Kind) => changed.filter((c) => c.kind === k).map((c) => c.path);
  const tests = allCoreTestFiles();
  const extras: Record<string, string> = {};
  let core: Plan["core"] = [];
  const coreCode = kinds("core");
  if (kinds("core-global").length > 0) core = "all";
  else {
    const selected = new Set<string>();
    if (coreCode.length > 0) for (const f of await bunChangedSelection(base)) selected.add(f);
    // mapping 1 — child-process entries
    const codeSet = new Set(coreCode);
    for (const [test, entries] of Object.entries(SPAWNED_ENTRIES)) {
      if (selected.has(test) || !existsSync(join(REPO_ROOT, test))) continue;
      const hit = [...importClosure(entries)].find((f) => codeSet.has(f));
      if (hit) {
        selected.add(test);
        extras[test] = `spawns ${entries.join(" + ")}, whose import closure contains ${hit}`;
      }
    }
    // mapping 2 — data files read with fs: tests (or modules they import) that mention the file
    for (const d of kinds("data")) {
      // the file's name ("golden.json", /golden.json) or, under tests/fixtures/<dir>/, the dir ("canary", fixtures/canary)
      const base = basename(d);
      const needles = [`"${base}"`, `'${base}'`, `/${base}`];
      const fx = /^tests\/fixtures\/([^/]+)\//.exec(d);
      if (fx) needles.push(`"${fx[1]}"`, `'${fx[1]}'`, `fixtures/${fx[1]}`);
      const mentions = new Set<string>();
      for (const f of [...tests, ...[...importClosure(tests)].filter((x) => !x.endsWith(".test.ts"))]) {
        try {
          const src = readFileSync(join(REPO_ROOT, f), "utf8");
          if (needles.some((n) => src.includes(n))) mentions.add(f);
        } catch {
          /* gone */
        }
      }
      for (const t of testsReaching(mentions, tests)) {
        if (!selected.has(t)) {
          selected.add(t);
          extras[t] = `reads ${d}`;
        }
      }
    }
    core = [...selected].filter((f) => existsSync(join(REPO_ROOT, f))).sort();
  }
  const webFiles = kinds("web");
  return {
    base,
    changed,
    core,
    extras,
    web: webFiles.length > 0,
    playwright: webFiles.some((f) => /^web\/(e2e\/|playwright\.)/.test(f)),
    typecheck: coreCode.length > 0 || kinds("core-global").length > 0,
    sims: changed.filter((c) => c.kind === "core" || c.kind === "core-global").map((c) => c.path).filter((p) => SIM_RELEVANT.some((re) => re.test(p))),
  };
}

export function formatPlan(p: Plan): string {
  const L: string[] = [];
  L.push(`base ${p.base.slice(0, 12)} · ${p.changed.length} changed file(s)`);
  for (const c of p.changed) L.push(`  ${c.kind.padEnd(11)} ${c.path}`);
  const n = p.core === "all" ? "ALL" : String(p.core.length);
  L.push(`core: ${n} test file(s)${p.typecheck ? " + typecheck" : ""}`);
  if (p.core !== "all") for (const f of p.core) L.push(`  ${f}${p.extras[f] ? `   ← ${p.extras[f]}` : ""}`);
  L.push(`web: ${p.web ? `typecheck + vitest --changed${p.playwright ? " (Playwright suggested: bun run test:web -- --e2e)" : ""}` : "nothing"}`);
  if (p.sims.length > 0) L.push(`golden days: run \`bun run test:sims\` before handing over (touches ${p.sims.slice(0, 4).join(", ")}${p.sims.length > 4 ? ", …" : ""})`);
  return L.join("\n");
}

// ── run ─────────────────────────────────────────────────────────────────────────────────────

if (import.meta.main) {
  const argv = process.argv.slice(2);
  let baseRef: string | null = null;
  let list = false;
  let web = true;
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i]!;
    if (a === "--base") baseRef = argv[++i] ?? null;
    else if (a === "--list") list = true;
    else if (a === "--no-web") web = false;
    else {
      console.error(`test-affected: unknown argument ${a}`);
      process.exit(2);
    }
  }
  const t0 = performance.now();
  const p = await plan(baseRef);
  console.log(formatPlan(p));
  if (list) process.exit(0);
  const files = p.core === "all" ? allCoreTestFiles() : p.core;
  let failed = false;
  const lines: string[] = [];
  const quiet = true;
  const tsc = p.typecheck ? run(coreTypecheckCmd(), { quiet }) : null;
  const { batch, lane } = planCore(files);
  const report = (name: string, r: { code: number; wallMs: number; output: string }, detail: string): void => {
    lines.push(`  ${r.code === 0 ? "PASS" : "FAIL"}  ${name.padEnd(26)} ${secs(r.wallMs).padStart(8)}  ${detail}`);
    if (r.code !== 0) {
      failed = true;
      console.log(`\n── ${name}: output ──\n${r.output}`);
    }
  };
  if (batch.length > 0) {
    const r = await run(bunTestCmd(batch, { parallel: defaultWorkers() }), { quiet });
    const s = summarize(r.output);
    report(`core (${defaultWorkers()} workers)`, r, `${s.files} files, ${s.pass} pass, ${s.fail} fail`);
  }
  if (tsc) {
    const r = await tsc;
    report("typecheck (tsc)", r, r.code === 0 ? "clean" : "errors");
  }
  if (lane.length > 0) {
    const r = await run(bunTestCmd(lane, { timings: false }), { quiet });
    const s = summarize(r.output);
    report("latency lane (serial)", r, `${s.files} files, ${s.pass} pass, ${s.fail} fail`);
  }
  if (p.web && web) {
    const { webPhases } = await import("./test-web.ts");
    for (const ph of await webPhases({ e2e: false, changedBase: p.base })) report(ph.name, ph.result, ph.detail);
  }
  sweepTestTmpfs();
  console.log(`\n── test:quick ──\n${lines.length ? lines.join("\n") : "  nothing to run"}\n  wall ${secs(performance.now() - t0)}`);
  if (p.sims.length > 0) console.log("  reminder: these files call for `bun run test:sims` before you hand over (docs/testing.md)");
  process.exit(failed ? 1 : 0);
}
