// R5 — the release-folder layout (audit 05 §4.9, R15):
//
//   <root>/releases/<UTC stamp>-<sha12>/   one immutable, self-contained release (its own node_modules,
//                                          runtime binaries, web build, RELEASE.json manifest)
//   <root>/releases/.build-<name>/         a build in progress (never listed, never flipped to)
//   <root>/current -> releases/<name>      the running release; flipped atomically (rename(2))
//   <root>/shared/                         state that outlives releases (.env, DBs, recordings, …)
//   <root>/logs/                           deploy.log + history.jsonl
//
// A release is COMPLETE once RELEASE.json exists (written last, before the build dir is renamed).
// Markers written later: FAILED (the health gate failed) and ROLLED_BACK (rolled back by hand) —
// rollback selection skips both unless asked for explicitly.

import { chmodSync, existsSync, lstatSync, readdirSync, readlinkSync, renameSync, rmSync, statSync, symlinkSync, writeFileSync } from "node:fs";
import { basename, join } from "node:path";

export const MANIFEST = "RELEASE.json";
export const FAILED_MARKER = "FAILED";
export const ROLLED_BACK_MARKER = "ROLLED_BACK";
const NAME_RE = /^(\d{4})(\d{2})(\d{2})T(\d{2})(\d{2})(\d{2})Z-([0-9a-f]{7,40})$/;

export interface DeployPaths {
  root: string;
  releases: string;
  current: string;
  shared: string;
  logs: string;
}

export function deployPaths(root: string): DeployPaths {
  return { root, releases: join(root, "releases"), current: join(root, "current"), shared: join(root, "shared"), logs: join(root, "logs") };
}

export function releaseName(at: Date, sha: string): string {
  const s = sha.trim().toLowerCase();
  if (!/^[0-9a-f]{7,40}$/.test(s)) throw new Error(`release: not a git sha: "${sha}"`);
  const stamp = at.toISOString().replace(/\.\d{3}Z$/, "Z").replace(/[-:]/g, "");
  return `${stamp}-${s.slice(0, 12)}`;
}

export function parseReleaseName(name: string): { at: Date; sha: string } | null {
  const m = NAME_RE.exec(name);
  if (!m) return null;
  const at = new Date(`${m[1]}-${m[2]}-${m[3]}T${m[4]}:${m[5]}:${m[6]}Z`);
  if (!Number.isFinite(at.getTime())) return null;
  return { at, sha: m[7]! };
}

export interface ReleaseInfo {
  name: string;
  at: Date;
  sha: string;
  complete: boolean;
  failed: boolean;
  rolledBack: boolean;
}

/** Every release directory (complete or not), oldest first. Build dirs and strays are ignored. */
export function listReleases(root: string): ReleaseInfo[] {
  const dir = deployPaths(root).releases;
  if (!existsSync(dir)) return [];
  const out: ReleaseInfo[] = [];
  for (const name of readdirSync(dir)) {
    const p = parseReleaseName(name);
    if (!p) continue;
    const path = join(dir, name);
    if (!statSync(path).isDirectory()) continue;
    out.push({
      name,
      at: p.at,
      sha: p.sha,
      complete: existsSync(join(path, MANIFEST)),
      failed: existsSync(join(path, FAILED_MARKER)),
      rolledBack: existsSync(join(path, ROLLED_BACK_MARKER)),
    });
  }
  return out.sort((a, b) => (a.name < b.name ? -1 : a.name > b.name ? 1 : 0));
}

/** The release `current` points at, or null (no symlink, or it does not name a release). */
export function readCurrent(root: string): string | null {
  const cur = deployPaths(root).current;
  try {
    if (!lstatSync(cur).isSymbolicLink()) return null;
  } catch {
    return null;
  }
  const name = basename(readlinkSync(cur));
  return parseReleaseName(name) ? name : null;
}

/**
 * Point `current` at `name` atomically: a new relative symlink is created beside it, then
 * rename(2)d over it, so there is never a moment without a valid `current`.
 */
export function flipCurrent(root: string, name: string): void {
  const paths = deployPaths(root);
  if (!parseReleaseName(name)) throw new Error(`flip: not a release name: "${name}"`);
  const dir = join(paths.releases, name);
  if (!existsSync(dir)) throw new Error(`flip: release ${name} does not exist`);
  if (!existsSync(join(dir, MANIFEST))) throw new Error(`flip: release ${name} is incomplete (no ${MANIFEST})`);
  const tmp = join(root, `.current.tmp-${process.pid}-${Date.now()}`);
  rmSync(tmp, { force: true });
  symlinkSync(`releases/${name}`, tmp);
  renameSync(tmp, paths.current);
}

/** Write a marker file (FAILED / ROLLED_BACK) into a release; releases are read-only, so lift that briefly. */
export function markRelease(root: string, name: string, kind: typeof FAILED_MARKER | typeof ROLLED_BACK_MARKER, info: Record<string, unknown>): void {
  const dir = join(deployPaths(root).releases, name);
  const mode = statSync(dir).mode & 0o777;
  chmodSync(dir, mode | 0o200);
  try {
    writeFileSync(join(dir, kind), `${JSON.stringify({ at: new Date().toISOString(), ...info }, null, 2)}\n`);
  } finally {
    chmodSync(dir, mode);
  }
}

export type Selection = { ok: true; name: string } | { ok: false; error: string };

/**
 * Which release a rollback goes to.
 *   • `to` given: any COMPLETE release except current (a FAILED one only with allowFailed).
 *   • otherwise: the newest complete release OLDER than current that is not FAILED or ROLLED_BACK —
 *     rollback always goes back in time, never "undoes" a rollback.
 */
export function selectRollbackTarget(input: { releases: readonly ReleaseInfo[]; current: string | null; to?: string | undefined; allowFailed?: boolean }): Selection {
  const { releases, current } = input;
  if (input.to !== undefined) {
    const r = releases.find((x) => x.name === input.to);
    if (!r) return { ok: false, error: `no release named ${input.to}` };
    if (!r.complete) return { ok: false, error: `release ${r.name} is incomplete` };
    if (r.name === current) return { ok: false, error: `release ${r.name} is already current` };
    if (r.failed && !input.allowFailed) return { ok: false, error: `release ${r.name} is marked FAILED (pass --allow-failed to use it anyway)` };
    return { ok: true, name: r.name };
  }
  if (!current) return { ok: false, error: "no current release (pass --to <release>)" };
  const candidates = releases.filter((r) => r.complete && !r.failed && !r.rolledBack && r.name < current);
  const pick = candidates[candidates.length - 1];
  return pick ? { ok: true, name: pick.name } : { ok: false, error: `no healthy release older than ${current} (pass --to <release>)` };
}

/** Releases to delete: everything except the newest `keep` and the protected ones (current, rollback target, …). */
export function selectPrunable(releases: readonly ReleaseInfo[], opts: { keep: number; protect: Iterable<string> }): string[] {
  if (!Number.isInteger(opts.keep) || opts.keep < 2) throw new Error("keep must be an integer ≥ 2 (current + a rollback target)");
  const protect = new Set(opts.protect);
  const sorted = [...releases].sort((a, b) => (a.name < b.name ? -1 : 1));
  const newest = new Set(sorted.slice(-opts.keep).map((r) => r.name));
  return sorted.filter((r) => !newest.has(r.name) && !protect.has(r.name)).map((r) => r.name);
}

/** Delete a release directory that was made read-only (chmod -R u+w first). Never `current`. */
export function removeRelease(root: string, name: string): void {
  if (readCurrent(root) === name) throw new Error(`refusing to delete the current release ${name}`);
  const dir = join(deployPaths(root).releases, name);
  if (!existsSync(dir)) return;
  makeWritable(dir);
  rmSync(dir, { recursive: true, force: true });
}

/** chmod -R u+w (directories need it to have their entries removed). Symlinks are not followed. */
export function makeWritable(path: string): void {
  const st = lstatSync(path);
  if (st.isSymbolicLink()) return;
  chmodSync(path, (st.mode & 0o777) | 0o200);
  if (st.isDirectory()) for (const e of readdirSync(path)) makeWritable(join(path, e));
}

/** chmod -R a-w: an immutable release (an accidental `rm -rf node_modules` by this user then fails). */
export function makeReadOnly(path: string): void {
  const st = lstatSync(path);
  if (st.isSymbolicLink()) return;
  if (st.isDirectory()) for (const e of readdirSync(path)) makeReadOnly(join(path, e));
  chmodSync(path, st.mode & 0o555);
}
