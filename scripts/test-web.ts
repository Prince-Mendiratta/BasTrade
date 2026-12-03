#!/usr/bin/env bun
// test:web — the dashboard (web/, Node + TanStack): typecheck + Vitest, Playwright only on request.
//
//   bun scripts/test-web.ts                 # web typecheck (incremental) ‖ vitest run
//   bun scripts/test-web.ts --e2e           # + both Playwright suites (own ports, mock + hermetic real core)
//   bun scripts/test-web.ts --changed HEAD  # vitest only on tests affected by changes since HEAD
//
// Needs Node (web/ runs on Node, not Bun) and `npm ci` in web/. If `node` is not on PATH, fnm's
// default alias (~/.local/share/fnm/aliases/default/bin) is tried. Playwright never touches the live
// dashboard: both configs start their own servers on their own ports (web/e2e/test-env.ts,
// web/e2e/futures/env.ts) with reuseExistingServer: false.

import { existsSync } from "node:fs";
import { homedir } from "node:os";
import { delimiter, join } from "node:path";
import { REPO_ROOT, run, secs, type RunResult } from "./test-lib.ts";

const WEB = join(REPO_ROOT, "web");

/** PATH with a Node toolchain on it, or an error naming what is missing. */
export function nodePath(): string {
  const path = process.env.PATH ?? "";
  if (Bun.which("node", { PATH: path }) && Bun.which("npx", { PATH: path })) return path;
  const fnm = join(homedir(), ".local", "share", "fnm", "aliases", "default", "bin");
  if (existsSync(join(fnm, "node"))) return `${fnm}${delimiter}${path}`;
  throw new Error("node/npx not found on PATH (web/ runs on Node). Install Node 24 or put it on PATH.");
}

export interface WebPhase {
  name: string;
  result: RunResult;
  ok: boolean;
  detail: string;
}

export async function webPhases(o: { e2e: boolean; changedBase?: string | null; verbose?: boolean }): Promise<WebPhase[]> {
  if (!existsSync(join(WEB, "node_modules"))) throw new Error("web/node_modules is missing: run `npm ci` in web/ first");
  const env = { PATH: nodePath() };
  const quiet = !o.verbose;
  const tscBuildInfo = join(WEB, "node_modules", ".cache", "bastrade", "tsc-web.tsbuildinfo");
  const tsc = run(["npx", "tsc", "--noEmit", "--incremental", "--tsBuildInfoFile", tscBuildInfo], { cwd: WEB, env, quiet });
  const vitestArgs = ["npx", "vitest", "run", ...(o.changedBase ? ["--changed", o.changedBase, "--passWithNoTests"] : [])];
  const vitest = await run(vitestArgs, { cwd: WEB, env, quiet });
  const phases: WebPhase[] = [];
  const files = /Test Files\s+(.*)/.exec(vitest.output)?.[1]?.trim() ?? (/No test files found/.test(vitest.output) ? "no affected tests" : "?");
  phases.push({ name: o.changedBase ? "web vitest (--changed)" : "web vitest", result: vitest, ok: vitest.code === 0, detail: files });
  const t = await tsc;
  phases.push({ name: "web typecheck (tsc)", result: t, ok: t.code === 0, detail: t.code === 0 ? "clean" : "errors" });
  if (o.e2e) {
    const pw = await run(["npm", "run", "test:e2e"], { cwd: WEB, env, quiet });
    phases.push({ name: "web Playwright (both)", result: pw, ok: pw.code === 0, detail: /(\d+ passed[^\n]*)/.exec(pw.output)?.[1] ?? "" });
  }
  return phases;
}

if (import.meta.main) {
  const argv = process.argv.slice(2);
  let e2e = false;
  let changedBase: string | null = null;
  let verbose = false;
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i]!;
    if (a === "--e2e") e2e = true;
    else if (a === "--verbose") verbose = true;
    else if (a === "--changed") changedBase = argv[++i] ?? "HEAD";
    else {
      console.error(`test-web: unknown argument ${a}`);
      process.exit(2);
    }
  }
  const t0 = performance.now();
  let phases: WebPhase[];
  try {
    phases = await webPhases({ e2e, changedBase, verbose });
  } catch (e) {
    console.error(`test-web: ${(e as Error).message}`);
    process.exit(2);
  }
  console.log("\n── test:web ──");
  for (const p of phases) console.log(`  ${p.ok ? "PASS" : "FAIL"}  ${p.name.padEnd(26)} ${secs(p.result.wallMs).padStart(8)}  ${p.detail}`);
  console.log(`  wall ${secs(performance.now() - t0)}`);
  const bad = phases.filter((p) => !p.ok);
  if (!verbose) for (const p of bad) console.log(`\n── ${p.name}: output ──\n${p.result.output}`);
  process.exit(bad.length ? 1 : 0);
}
