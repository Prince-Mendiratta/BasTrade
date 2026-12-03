// R5 — deploys build ONLY from a commit or tag that exists on origin, from a clean checkout.
// Uses a throwaway bare repo under /tmp as "origin"; never the real remote.
import { afterEach, describe, expect, test } from "bun:test";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { exportTree, resolveDeploySource } from "../../scripts/ops/lib/git.ts";

const dirs: string[] = [];
afterEach(() => {
  for (const d of dirs.splice(0)) rmSync(d, { recursive: true, force: true });
});

function git(cwd: string, ...args: string[]): string {
  const r = Bun.spawnSync(["git", "-c", "user.email=t@example.test", "-c", "user.name=t", "-c", "commit.gpgsign=false", "-c", "tag.gpgsign=false", ...args], {
    cwd,
    stdout: "pipe",
    stderr: "pipe",
    env: { PATH: process.env.PATH ?? "/usr/bin:/bin", HOME: cwd, GIT_CONFIG_NOSYSTEM: "1" },
  });
  if (r.exitCode !== 0) throw new Error(`git ${args.join(" ")}: ${r.stderr.toString()}`);
  return r.stdout.toString().trim();
}

function repos(): { origin: string; clone: string } {
  const d = mkdtempSync(join(tmpdir(), "r5-git-"));
  dirs.push(d);
  const origin = join(d, "origin.git");
  const clone = join(d, "clone");
  git(d, "init", "--bare", "-b", "main", origin);
  git(d, "clone", origin, clone);
  writeFileSync(join(clone, "a.txt"), "one\n");
  mkdirSync(join(clone, "src"));
  writeFileSync(join(clone, "src", "b.ts"), "export {};\n");
  git(clone, "add", ".");
  git(clone, "commit", "-m", "one");
  git(clone, "push", "-q", "origin", "main");
  return { origin, clone };
}

describe("resolveDeploySource", () => {
  test("a pushed commit resolves (by sha, by branch name, by HEAD)", async () => {
    const { clone } = repos();
    const sha = git(clone, "rev-parse", "HEAD");
    expect((await resolveDeploySource({ repo: clone, ref: "HEAD" })).sha).toBe(sha);
    expect((await resolveDeploySource({ repo: clone, ref: sha.slice(0, 10) })).sha).toBe(sha);
    const r = await resolveDeploySource({ repo: clone, ref: "main" });
    expect(r).toMatchObject({ sha, kind: "commit" });
  });

  test("an unpushed commit is refused", async () => {
    const { clone } = repos();
    writeFileSync(join(clone, "a.txt"), "two\n");
    git(clone, "commit", "-am", "two");
    await expect(resolveDeploySource({ repo: clone, ref: "HEAD" })).rejects.toThrow(/not on origin/);
  });

  test("a tag pushed to origin resolves; a local-only tag is refused", async () => {
    const { clone } = repos();
    const sha = git(clone, "rev-parse", "HEAD");
    git(clone, "tag", "-a", "v1.0.0", "-m", "v1");
    await expect(resolveDeploySource({ repo: clone, ref: "v1.0.0" })).rejects.toThrow(/not on origin/);
    git(clone, "push", "-q", "origin", "v1.0.0");
    expect(await resolveDeploySource({ repo: clone, ref: "v1.0.0" })).toMatchObject({ sha, kind: "tag", ref: "v1.0.0" });
  });

  test("a moved tag (origin's differs from the local one) is refused", async () => {
    const { clone } = repos();
    git(clone, "tag", "v2", "HEAD");
    git(clone, "push", "-q", "origin", "v2");
    writeFileSync(join(clone, "a.txt"), "three\n");
    git(clone, "commit", "-am", "three");
    git(clone, "push", "-q", "origin", "main");
    git(clone, "tag", "-f", "v2", "HEAD");
    await expect(resolveDeploySource({ repo: clone, ref: "v2", fetch: false })).rejects.toThrow(/origin/);
  });

  test("tracked changes are refused; untracked files only warn", async () => {
    const { clone } = repos();
    writeFileSync(join(clone, "notes.md"), "scratch");
    const r = await resolveDeploySource({ repo: clone, ref: "HEAD" });
    expect(r.warnings.join(" ")).toContain("notes.md");
    writeFileSync(join(clone, "a.txt"), "dirty\n");
    await expect(resolveDeploySource({ repo: clone, ref: "HEAD" })).rejects.toThrow(/uncommitted/);
  });

  test("an unknown ref is refused", async () => {
    const { clone } = repos();
    await expect(resolveDeploySource({ repo: clone, ref: "nope-123" })).rejects.toThrow();
  });
});

describe("exportTree", () => {
  test("writes exactly the committed tree (no .git, no uncommitted edits)", async () => {
    const { clone } = repos();
    const sha = git(clone, "rev-parse", "HEAD");
    writeFileSync(join(clone, "untracked.txt"), "x");
    const dest = mkdtempSync(join(tmpdir(), "r5-export-"));
    dirs.push(dest);
    await exportTree(clone, sha, dest);
    expect(readFileSync(join(dest, "a.txt"), "utf8")).toBe("one\n");
    expect(existsSync(join(dest, "src", "b.ts"))).toBe(true);
    expect(existsSync(join(dest, ".git"))).toBe(false);
    expect(existsSync(join(dest, "untracked.txt"))).toBe(false);
  });
});
