#!/usr/bin/env bun
// test:quick — run only what a change can affect. For use while coding (target < 15 s).
//
//   bun scripts/test-affected.ts                  # the working tree vs HEAD (staged, unstaged, untracked)
//   bun scripts/test-affected.ts --base feat/v2   # everything on this branch since it left feat/v2 (+ the tree)
//   bun scripts/test-affected.ts --list           # print the plan and the selected files; run nothing
//   bun scripts/test-affected.ts --no-web         # skip the web lane even if it was selected
//
// WHEN IN DOUBT IT RUNS. How the selection works (docs/testing.md, "test:quick"):
//   1. The changed files: `git diff --name-only --no-renames <base>` + untracked files. With --base,
//      <base> is the MERGE-BASE of that ref and HEAD (what this branch changed, not what the ref
//      gained since).
//   2. Each file is classified:
//        • a comment / whitespace-only edit of a .ts/.tsx/.js file → nothing. "Comment-only" means
//          the same AST (node kinds + token texts, TypeScript's parser: an ASI change like
//          `return (x)` → `return\n(x)` is NOT comment-only), the same directive comments
//          (`@ts-…`, `///`, `@jsx`, eslint/biome), and no parse error in either version;
//        • web/** → the web lane (web typecheck + `vitest --changed`); web/e2e or a Playwright
//          config → also suggests `bun run test:web -- --e2e`;
//        • a suite-global file (package.json, bun.lock, tsconfig.json, any bunfig.toml,
//          tests/setup/, types/) or a deleted core module → the WHOLE core suite;
//        • core code (src/, scripts/, tests/) → `bun test --changed=<base>` (Bun follows the
//          import graph) PLUS the mapping below; src/server/** also selects the web lane (the
//          dashboard consumes that API);
//        • ANY other file — docs, *.pine, fixtures, contracts, schema.sql, static assets — goes
//          through the MENTION SCAN: the tests that mention its name in CODE (comments stripped by
//          transpiling), directly or through a module they import. Nothing ONLY if nothing does.
//   3. The mapping layer adds what the import graph cannot see:
//        • tests that run code as a CHILD PROCESS (scripts/test-lib.ts SPAWNED_ENTRIES): the sim
//          e2e spawns src/index.ts on the clock preload, so ANY change in the core's import closure
//          selects it; live-canary, the lock holder, the clock preload likewise;
//        • a core file NO test's import graph reaches (e.g. src/dashboard/app.js, served from
//          disk) also gets the mention scan.
//   4. It runs: the core typecheck (incremental) ‖ the selected core files in parallel (latency-lane
//      files included: speed over rigour here, test:core runs them serially); then the web lane.
//      It never runs the golden days; it prints when the rules (docs/testing.md) call for
//      `bun run test:sims` (or Playwright).

import { existsSync, mkdtempSync, readFileSync, rmSync, statSync } from "node:fs";
import { basename, dirname, join, relative, resolve } from "node:path";
import { tmpdir } from "node:os";
import ts from "typescript";
import { CORE_GLOBAL_FILES, REPO_ROOT, SPAWNED_ENTRIES, TEST_FILE, allCoreTestFiles, bunTestCmd, countsText, coreTypecheckCmd, defaultWorkers, run, secs, summarize, workersNote } from "./test-lib.ts";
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

/** Comments that are CODE: compiler / tooling directives. */
const DIRECTIVE = /@ts-|^\/\/\/|@jsx|@bun\b|eslint|biome-ignore|@vitest-environment|prettier-ignore|istanbul|c8 ignore|bun:/;

/**
 * The code stream of a source file: every AST node's kind (so ASI / grouping changes show), every
 * token's text, and every DIRECTIVE comment — but no plain comment and no whitespace. Null if the
 * file does not parse cleanly (the caller then treats the change as code: when in doubt, run).
 */
export function codeTokens(src: string, fileName = "x.tsx"): string[] | null {
  const kind = /\.(tsx|jsx)$/.test(fileName) ? ts.ScriptKind.TSX : /\.(js|mjs|cjs)$/.test(fileName) ? ts.ScriptKind.JS : ts.ScriptKind.TS;
  const sf = ts.createSourceFile(fileName, src, ts.ScriptTarget.Latest, false, kind);
  if (((sf as unknown as { parseDiagnostics?: unknown[] }).parseDiagnostics ?? []).length > 0) return null;
  const out: string[] = [];
  const visit = (n: ts.Node): void => {
    if (n.kind >= ts.SyntaxKind.FirstJSDocNode && n.kind <= ts.SyntaxKind.LastJSDocNode) return;
    const kids = n.getChildren(sf);
    if (kids.length === 0) {
      if (n.kind !== ts.SyntaxKind.EndOfFileToken) out.push(n.getText(sf));
    } else {
      out.push(`#${n.kind}`);
      for (const k of kids) visit(k);
      out.push("#/");
    }
  };
  visit(sf);
  // directive comments (the raw scanner, trivia kept): their text is code
  const sc = ts.createScanner(ts.ScriptTarget.Latest, false, kind === ts.ScriptKind.TSX ? ts.LanguageVariant.JSX : ts.LanguageVariant.Standard, src);
  for (let k = sc.scan(); k !== ts.SyntaxKind.EndOfFileToken; k = sc.scan()) {
    if (k === ts.SyntaxKind.SingleLineCommentTrivia || k === ts.SyntaxKind.MultiLineCommentTrivia) {
      const t = sc.getTokenText();
      if (DIRECTIVE.test(t)) out.push(`//!${t.trim()}`);
    }
  }
  return out;
}

/** True only if `path` provably changed in comments / whitespace alone since `base`. */
export function commentOnlyChange(base: string, path: string): boolean {
  if (!CODE_EXT.test(path)) return false;
  const abs = join(REPO_ROOT, path);
  if (!existsSync(abs)) return false;
  const before = contentAt(base, path);
  if (before === null) return false;
  return sameCode(before, readFileSync(abs, "utf8"), path);
}

/** Same code stream (and both parse cleanly). */
export function sameCode(a: string, b: string, fileName = "x.tsx"): boolean {
  const x = codeTokens(a, fileName);
  const y = codeTokens(b, fileName);
  return x !== null && y !== null && x.length === y.length && x.every((t, i) => t === y[i]);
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

const codeCache = new Map<string, string>();
/** A module's code with the comments (and types) stripped, so a mention in a comment is not a read. */
function codeOf(file: string): string {
  const hit = codeCache.get(file);
  if (hit !== undefined) return hit;
  let out = "";
  try {
    const src = readFileSync(join(REPO_ROOT, file), "utf8");
    try {
      out = new Bun.Transpiler({ loader: /\.tsx$/.test(file) ? "tsx" : /\.(js|mjs|cjs)$/.test(file) ? "js" : "ts" }).transformSync(src);
    } catch {
      out = src; // unparseable: search the raw text (more mentions, never fewer)
    }
  } catch {
    out = "";
  }
  codeCache.set(file, out);
  return out;
}

/**
 * THE MENTION SCAN: the tests that mention `path` in code — its file name ("x.json", /x.json), or
 * for tests/fixtures/<dir>/… the dir ("dir", fixtures/dir) — directly or through a module they import.
 */
export function testsMentioning(path: string, tests: readonly string[]): string[] {
  const base = basename(path);
  const needles = [`"${base}"`, `'${base}'`, `\`${base}`, `/${base}`];
  const fx = /^tests\/fixtures\/([^/]+)\//.exec(path);
  if (fx) needles.push(`"${fx[1]}"`, `'${fx[1]}'`, `fixtures/${fx[1]}`);
  const mentions = new Set<string>();
  for (const f of [...tests, ...[...importClosure(tests)].filter((x) => !tests.includes(x))]) {
    if (f === path) continue;
    const code = codeOf(f);
    if (needles.some((n) => code.includes(n))) mentions.add(f);
  }
  return testsReaching(mentions, tests);
}

// ── classification ──────────────────────────────────────────────────────────────────────────

/** "docs" = a docs-like file nothing mentions; "data" = any non-code file (mention-scanned). */
export type Kind = "noop" | "docs" | "web" | "core-global" | "core" | "data";

export function classify(path: string, opts: { exists: boolean; commentOnly: boolean }): Kind {
  if (path === "tests/timings.json" || path === ".gitignore") return "docs"; // scheduling seed / VCS config: read by no test
  if (path.startsWith("web/")) return opts.commentOnly ? "noop" : "web";
  if (CORE_GLOBAL_FILES.some((re) => re.test(path))) return "core-global";
  if (/^(src|scripts|tests)\//.test(path) && CODE_EXT.test(path)) {
    if (!opts.exists) return "core-global"; // a deleted module: its importers can only be found by running everything
    return opts.commentOnly ? "noop" : "core";
  }
  return "data"; // docs, *.pine, fixtures, contracts, schema.sql, static assets: the mention scan decides
}

/** Paths whose change calls for the golden days too (docs/testing.md). Advice only. */
export const SIM_RELEVANT: readonly RegExp[] = [
  /^src\/execution\//, // order flow, exits, square-off, reconciler, supervisor
  /^src\/broker\//, // session, feeds, order updates, scrip master
  /^src\/sim\//,
  /^src\/index\.ts$/,
  /^src\/bootstrap\.ts$/,
  /^src\/server\/(webhook|lifecycle|session)\.ts$/,
  /^src\/store\/(schema\.sql|db\.ts)$/, // the schema and its migrations: the real core boots on them
  /^scripts\/(sim-run|angel-sim|tv-emulate)\.ts$/,
];

/** Core paths whose change also runs the web lane (the dashboard consumes the core's API). */
const WEB_FACING = /^src\/server\//;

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
    return [...new Set([...xml.matchAll(/<testsuite name="[^"]*" file="([^"]+)"/g)].map((m) => m[1]!).filter((f) => TEST_FILE.test(f)))].sort();
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
}

export async function plan(baseRef: string | null): Promise<Plan> {
  const base = resolveBase(baseRef);
  const files = changedFiles(base);
  const tests = allCoreTestFiles();
  const extras: Record<string, string> = {};
  const changed = files.map((path) => {
    const exists = existsSync(join(REPO_ROOT, path));
    return { path, kind: classify(path, { exists, commentOnly: exists && commentOnlyChange(base, path) }) };
  });
  // the mention scan: docs-like and data files that something reads are "data", the rest "docs"
  const mentioned = new Map<string, string[]>();
  for (const c of changed) {
    if (c.kind !== "data") continue;
    const readers = testsMentioning(c.path, tests);
    if (readers.length > 0) mentioned.set(c.path, readers);
    else c.kind = "docs";
  }
  const kinds = (k: Kind) => changed.filter((c) => c.kind === k).map((c) => c.path);
  let core: Plan["core"] = [];
  const coreCode = kinds("core");
  if (kinds("core-global").length > 0) core = "all";
  else {
    const selected = new Set<string>();
    const add = (t: string, why: string): void => {
      if (!selected.has(t)) {
        selected.add(t);
        extras[t] = why;
      }
    };
    if (coreCode.length > 0) for (const f of await bunChangedSelection(base)) selected.add(f);
    // mapping 1 — child-process entries
    const codeSet = new Set(coreCode);
    for (const [test, entries] of Object.entries(SPAWNED_ENTRIES)) {
      if (!existsSync(join(REPO_ROOT, test))) continue;
      const hit = [...importClosure(entries)].find((f) => codeSet.has(f));
      if (hit) add(test, `spawns ${entries.join(" + ")}, whose import closure contains ${hit}`);
    }
    // mapping 2 — core files no test's import graph (or spawned entry) reaches: the mention scan
    if (coreCode.length > 0) {
      const reached = importClosure([...tests, ...Object.values(SPAWNED_ENTRIES).flat()]);
      for (const f of coreCode) if (!reached.has(f)) for (const t of testsMentioning(f, tests)) add(t, `reads ${f} (no test imports it)`);
    }
    // mapping 3 — data / docs files read with fs
    for (const [d, readers] of mentioned) for (const t of readers) add(t, `reads ${d}`);
    core = [...selected].filter((f) => existsSync(join(REPO_ROOT, f))).sort();
  }
  const webFiles = kinds("web");
  const webFacing = coreCode.filter((f) => WEB_FACING.test(f));
  return {
    base,
    changed,
    core,
    extras,
    web: webFiles.length > 0 || webFacing.length > 0,
    playwright: webFiles.some((f) => /^web\/(e2e\/|playwright\.)/.test(f)) || webFacing.length > 0,
    typecheck: coreCode.length > 0 || kinds("core-global").length > 0,
    sims: changed.filter((c) => c.kind !== "docs" && c.kind !== "noop").map((c) => c.path).filter((p) => SIM_RELEVANT.some((re) => re.test(p))),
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
  // Speed over rigour here: the latency-lane files run IN the parallel batch (their ceilings are
  // generous; test:core still runs them serially before anything is handed over).
  const batch = files;
  const report = (name: string, r: { code: number; wallMs: number; output: string }, detail: string): void => {
    lines.push(`  ${r.code === 0 ? "PASS" : "FAIL"}  ${name.padEnd(26)} ${secs(r.wallMs).padStart(8)}  ${detail}`);
    if (r.code !== 0) {
      failed = true;
      console.log(`\n── ${name}: output ──\n${r.output}`);
    }
  };
  if (batch.length > 0) {
    const n = defaultWorkers();
    const r = await run(bunTestCmd(batch, { parallel: n }), { quiet });
    report(`core (${n} workers)`, r, `${countsText(summarize(r.output))} · ${workersNote(n)}`);
  }
  if (tsc) {
    const r = await tsc;
    report("typecheck (tsc)", r, r.code === 0 ? "clean" : "errors");
  }
  if (p.web && web) {
    const { webPhases } = await import("./test-web.ts");
    for (const ph of await webPhases({ e2e: false, changedBase: p.base })) report(ph.name, ph.result, ph.detail);
  }
  sweepTestTmpfs();
  console.log(`\n── test:quick ──\n${lines.length ? lines.join("\n") : "  nothing to run"}\n  wall ${secs(performance.now() - t0)}`);
  if (p.sims.length > 0) console.log("  reminder: these files call for `bun run test:sims` before you hand over (docs/testing.md)");
  if (p.playwright) console.log("  reminder: run `bun run test:web -- --e2e` (Playwright) before you hand over");
  process.exit(failed ? 1 : 0);
}
