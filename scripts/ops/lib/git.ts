// R5 — what a deploy may build from: ONLY a commit or tag that exists on origin, from a clean
// checkout (audit R15: the dev checkout is never the runtime, and nothing unpushed goes live).
//
//   • tracked changes (staged or not) → refused; untracked files → a warning only (they cannot reach
//     the build: the release is exported from the commit with `git archive`, never copied);
//   • a tag must exist on origin AND point at the same commit there (a moved tag is refused);
//   • any other ref must resolve to a commit contained in some origin/* branch after a fetch.

import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

export interface DeploySource {
  sha: string;
  ref: string;
  kind: "tag" | "commit";
  warnings: string[];
}

interface GitResult {
  code: number;
  stdout: string;
  stderr: string;
}

async function git(repo: string, args: string[]): Promise<GitResult> {
  const proc = Bun.spawn(["git", "-C", repo, ...args], {
    stdin: "ignore",
    stdout: "pipe",
    stderr: "pipe",
    env: { ...process.env, GIT_TERMINAL_PROMPT: "0", LC_ALL: "C" },
  });
  const [stdout, stderr, code] = await Promise.all([new Response(proc.stdout).text(), new Response(proc.stderr).text(), proc.exited]);
  return { code, stdout: stdout.trim(), stderr: stderr.trim() };
}

async function must(repo: string, args: string[], what: string): Promise<string> {
  const r = await git(repo, args);
  if (r.code !== 0) throw new Error(`${what}: git ${args.join(" ")} failed: ${r.stderr || r.stdout}`);
  return r.stdout;
}

export interface ResolveOptions {
  repo: string;
  ref: string;
  remote?: string;
  /** `git fetch <remote> --tags` first (default true). */
  fetch?: boolean;
}

export async function resolveDeploySource(o: ResolveOptions): Promise<DeploySource> {
  const remote = o.remote ?? "origin";
  const warnings: string[] = [];
  await must(o.repo, ["rev-parse", "--is-inside-work-tree"], "not a git checkout");
  const tracked = await must(o.repo, ["status", "--porcelain", "--untracked-files=no"], "git status");
  if (tracked) throw new Error(`the checkout has uncommitted changes to tracked files — commit and push, or deploy from a clean checkout:\n${tracked}`);
  const untracked = (await must(o.repo, ["status", "--porcelain", "--untracked-files=normal"], "git status"))
    .split("\n")
    .filter((l) => l.startsWith("??"))
    .map((l) => l.slice(3));
  if (untracked.length) warnings.push(`untracked files (not deployed): ${untracked.slice(0, 10).join(", ")}${untracked.length > 10 ? " …" : ""}`);
  if (o.fetch !== false) await must(o.repo, ["fetch", "--quiet", "--tags", remote], `fetch ${remote}`);

  const sha = await must(o.repo, ["rev-parse", "--verify", "--quiet", `${o.ref}^{commit}`], `unknown ref "${o.ref}"`);
  const isTag = (await git(o.repo, ["show-ref", "--verify", "--quiet", `refs/tags/${o.ref}`])).code === 0;
  if (isTag) {
    const ls = await must(o.repo, ["ls-remote", "--tags", remote, `refs/tags/${o.ref}`, `refs/tags/${o.ref}^{}`], `ls-remote ${remote}`);
    if (!ls) throw new Error(`tag ${o.ref} is not on ${remote} (git push ${remote} ${o.ref})`);
    const lines = ls.split("\n").map((l) => l.split("\t"));
    const peeled = lines.find((l) => l[1] === `refs/tags/${o.ref}^{}`)?.[0] ?? lines.find((l) => l[1] === `refs/tags/${o.ref}`)?.[0];
    if (peeled !== sha) throw new Error(`tag ${o.ref} points at ${peeled?.slice(0, 12)} on ${remote} but at ${sha.slice(0, 12)} here (a moved tag): refusing`);
    return { sha, ref: o.ref, kind: "tag", warnings };
  }
  const branches = (await must(o.repo, ["branch", "-r", "--contains", sha, "--format=%(refname:short)"], "branch --contains"))
    .split("\n")
    .map((b) => b.trim())
    .filter((b) => b.startsWith(`${remote}/`));
  if (branches.length === 0) throw new Error(`commit ${sha.slice(0, 12)} is not on ${remote} (push it first): refusing to deploy unpushed code`);
  return { sha, ref: o.ref, kind: "commit", warnings };
}

/** Write exactly the committed tree of `sha` into `dest` (no .git, nothing uncommitted). */
export async function exportTree(repo: string, sha: string, dest: string): Promise<void> {
  const tmp = mkdtempSync(join(tmpdir(), "bastrade-export-"));
  try {
    const tar = join(tmp, "tree.tar");
    await must(repo, ["archive", "--format=tar", "-o", tar, sha], "git archive");
    const proc = Bun.spawn(["tar", "-x", "-f", tar, "-C", dest], { stdout: "ignore", stderr: "pipe" });
    const [err, code] = await Promise.all([new Response(proc.stderr).text(), proc.exited]);
    if (code !== 0) throw new Error(`tar -x failed: ${err.trim()}`);
  } finally {
    rmSync(tmp, { recursive: true, force: true });
  }
}
