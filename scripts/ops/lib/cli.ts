// R5 — shared CLI plumbing for scripts/ops/*.ts: flag parsing, the deploy log, env files, prompts.

import { appendFileSync, existsSync, mkdirSync, realpathSync } from "node:fs";
import { join } from "node:path";
import { createInterface } from "node:readline/promises";
import type { Log } from "./deployer.ts";
import { auditAlertSink, composeSinks, stderrAlertSink, type AlertSink } from "./alert.ts";
import { readEnvFile } from "./services.ts";
import { defaultRoot } from "./root.ts";

/** The release root without --root: $BASTRADE_ROOT, else ~/bastrade (ONE definition: root.ts). */
export { DEFAULT_ROOT } from "./root.ts";

export class UsageError extends Error {}

export interface ParsedArgs {
  flags: Map<string, string | true>;
  positionals: string[];
}

/** `--name value`, `--name=value` and boolean `--flag`. `booleans` lists the flags that take no value. */
export function parseArgs(argv: readonly string[], booleans: readonly string[]): ParsedArgs {
  const flags = new Map<string, string | true>();
  const positionals: string[] = [];
  const bool = new Set(booleans);
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i]!;
    if (!a.startsWith("--")) {
      positionals.push(a);
      continue;
    }
    const eq = a.indexOf("=");
    const name = eq > 0 ? a.slice(2, eq) : a.slice(2);
    if (bool.has(name)) {
      if (eq > 0) throw new UsageError(`--${name} takes no value`);
      flags.set(name, true);
      continue;
    }
    const v = eq > 0 ? a.slice(eq + 1) : argv[++i];
    if (v === undefined || (eq < 0 && v.startsWith("--"))) throw new UsageError(`--${name} needs a value`);
    flags.set(name, v);
  }
  return { flags, positionals };
}

export function str(a: ParsedArgs, name: string): string | undefined {
  const v = a.flags.get(name);
  return typeof v === "string" ? v : undefined;
}

export function bool(a: ParsedArgs, name: string): boolean {
  return a.flags.get(name) === true;
}

export function int(a: ParsedArgs, name: string, fallback: number, min: number): number {
  const v = str(a, name);
  if (v === undefined) return fallback;
  const n = Number(v);
  if (!Number.isInteger(n) || n < min) throw new UsageError(`--${name} must be an integer ≥ ${min}`);
  return n;
}

export function rejectUnknown(a: ParsedArgs, known: readonly string[]): void {
  for (const k of a.flags.keys()) if (!known.includes(k)) throw new UsageError(`unknown flag --${k}`);
}

/** --root, else $BASTRADE_ROOT, else ~/bastrade (root.ts); resolved through symlinks when it exists. */
export function rootFrom(a: ParsedArgs): string {
  const r = str(a, "root") ?? defaultRoot();
  return existsSync(r) ? realpathSync(r) : r;
}

/** JSON lines into <root>/logs/<file> + one readable line on stdout. */
export function fileLog(root: string, file: string, quiet = false): Log {
  const dir = join(root, "logs");
  return (event, data) => {
    const line = { ts: new Date().toISOString(), event, ...(data ?? {}) };
    try {
      mkdirSync(dir, { recursive: true });
      appendFileSync(join(dir, file), `${JSON.stringify(line)}\n`);
    } catch {
      /* the stdout line still stands */
    }
    if (!quiet) process.stdout.write(`${line.ts.slice(11, 19)}Z ${event}${data ? ` ${JSON.stringify(data)}` : ""}\n`);
  };
}

/** The shared env files, as the services see them. */
export function sharedEnv(root: string): { core: Record<string, string>; web: Record<string, string>; ops: Record<string, string> } {
  const s = join(root, "shared");
  return { core: readEnvFile(join(s, ".env")), web: readEnvFile(join(s, "web.env")), ops: readEnvFile(join(s, "ops.env")) };
}

/** The alert path for ops jobs: stderr (journald) + an audit P1 row in the core DB. */
export function opsAlert(coreDb: string, source: string): AlertSink {
  return composeSinks(stderrAlertSink, auditAlertSink(coreDb, source));
}

/** Ask on the terminal; the answer must equal `expect` exactly. */
export async function confirmTyped(summary: string, expect: string): Promise<boolean> {
  process.stdout.write(`\n${summary}\n\nType ${expect} to proceed (anything else aborts): `);
  const rl = createInterface({ input: process.stdin, output: process.stdout, terminal: false });
  try {
    const answer = await rl.question("");
    return answer.trim() === expect;
  } finally {
    rl.close();
  }
}
