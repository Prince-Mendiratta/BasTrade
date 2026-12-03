// R5 — release naming, the atomic `current` flip, rollback selection and pruning.
import { afterEach, describe, expect, test } from "bun:test";
import { existsSync, lstatSync, mkdirSync, mkdtempSync, readlinkSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  MANIFEST,
  flipCurrent,
  listReleases,
  markRelease,
  parseReleaseName,
  readCurrent,
  releaseName,
  selectPrunable,
  selectRollbackTarget,
  type ReleaseInfo,
} from "../../scripts/ops/lib/releases.ts";

const dirs: string[] = [];
afterEach(() => {
  for (const d of dirs.splice(0)) rmSync(d, { recursive: true, force: true });
});
function tmpRoot(): string {
  const d = mkdtempSync(join(tmpdir(), "r5-releases-"));
  dirs.push(d);
  mkdirSync(join(d, "releases"));
  return d;
}
function makeRelease(root: string, name: string, opts: { complete?: boolean } = {}): void {
  mkdirSync(join(root, "releases", name), { recursive: true });
  if (opts.complete !== false) writeFileSync(join(root, "releases", name, MANIFEST), JSON.stringify({ name }));
}
const rel = (name: string, over: Partial<ReleaseInfo> = {}): ReleaseInfo => {
  const p = parseReleaseName(name)!;
  return { name, at: p.at, sha: p.sha, complete: true, failed: false, rolledBack: false, ...over };
};

describe("release names", () => {
  test("UTC compact timestamp + 12-char lower-case sha; sorts chronologically", () => {
    const n = releaseName(new Date("2026-12-03T10:45:07.900Z"), "86DA032AB1C2FFEE00112233");
    expect(n).toBe("20261203T104507Z-86da032ab1c2");
    expect(releaseName(new Date("2026-12-03T09:00:00Z"), "aaaaaaaaaaaa") < n).toBe(true);
  });

  test("round-trips; anything else is not a release", () => {
    const p = parseReleaseName("20261203T104507Z-86da032ab1c2");
    expect(p?.sha).toBe("86da032ab1c2");
    expect(p?.at.toISOString()).toBe("2026-12-03T10:45:07.000Z");
    for (const bad of [".build-20261203T104507Z-86da032ab1c2", "current", "20261203T104507Z-XYZ", "20261203-86da032", ""]) {
      expect(parseReleaseName(bad)).toBeNull();
    }
  });

  test("refuses a sha that is not hex", () => {
    expect(() => releaseName(new Date(), "not-a-sha")).toThrow();
  });
});

describe("listReleases / flipCurrent / readCurrent", () => {
  test("lists complete and incomplete releases ascending; ignores build dirs and strays", () => {
    const root = tmpRoot();
    makeRelease(root, "20261203T100000Z-bbbbbbbbbbbb");
    makeRelease(root, "20261201T100000Z-aaaaaaaaaaaa");
    makeRelease(root, "20261204T100000Z-cccccccccccc", { complete: false });
    mkdirSync(join(root, "releases", ".build-20261205T100000Z-dddddddddddd"));
    writeFileSync(join(root, "releases", "notes.txt"), "x");
    markRelease(root, "20261203T100000Z-bbbbbbbbbbbb", "FAILED", { reason: "health" });
    const r = listReleases(root);
    expect(r.map((x) => x.name)).toEqual([
      "20261201T100000Z-aaaaaaaaaaaa",
      "20261203T100000Z-bbbbbbbbbbbb",
      "20261204T100000Z-cccccccccccc",
    ]);
    expect(r.map((x) => [x.complete, x.failed])).toEqual([
      [true, false],
      [true, true],
      [false, false],
    ]);
  });

  test("flips atomically with a relative symlink; re-flipping replaces it", () => {
    const root = tmpRoot();
    makeRelease(root, "20261201T100000Z-aaaaaaaaaaaa");
    makeRelease(root, "20261203T100000Z-bbbbbbbbbbbb");
    expect(readCurrent(root)).toBeNull();
    flipCurrent(root, "20261201T100000Z-aaaaaaaaaaaa");
    expect(readCurrent(root)).toBe("20261201T100000Z-aaaaaaaaaaaa");
    expect(lstatSync(join(root, "current")).isSymbolicLink()).toBe(true);
    expect(readlinkSync(join(root, "current"))).toBe("releases/20261201T100000Z-aaaaaaaaaaaa");
    flipCurrent(root, "20261203T100000Z-bbbbbbbbbbbb");
    expect(readCurrent(root)).toBe("20261203T100000Z-bbbbbbbbbbbb");
    expect(existsSync(join(root, "current", MANIFEST))).toBe(true);
  });

  test("refuses to flip to a missing or incomplete release", () => {
    const root = tmpRoot();
    makeRelease(root, "20261204T100000Z-cccccccccccc", { complete: false });
    expect(() => flipCurrent(root, "20261204T100000Z-cccccccccccc")).toThrow(/incomplete/);
    expect(() => flipCurrent(root, "20261209T100000Z-eeeeeeeeeeee")).toThrow();
    expect(readCurrent(root)).toBeNull();
  });
});

describe("selectRollbackTarget", () => {
  const A = "20261201T100000Z-aaaaaaaaaaaa";
  const B = "20261202T100000Z-bbbbbbbbbbbb";
  const C = "20261203T100000Z-cccccccccccc";

  test("the newest healthy release older than current", () => {
    expect(selectRollbackTarget({ releases: [rel(A), rel(B), rel(C)], current: C })).toEqual({ ok: true, name: B });
  });

  test("skips failed, rolled-back and incomplete releases", () => {
    expect(selectRollbackTarget({ releases: [rel(A), rel(B, { failed: true }), rel(C)], current: C })).toEqual({ ok: true, name: A });
    expect(selectRollbackTarget({ releases: [rel(A), rel(B, { complete: false }), rel(C)], current: C })).toEqual({ ok: true, name: A });
    // After rolling C back to B (C marked rolled back), another rollback goes further back, never "undo".
    expect(selectRollbackTarget({ releases: [rel(A), rel(B), rel(C, { rolledBack: true })], current: B })).toEqual({ ok: true, name: A });
  });

  test("errors when nothing older is usable, or there is no current", () => {
    expect(selectRollbackTarget({ releases: [rel(A)], current: A }).ok).toBe(false);
    expect(selectRollbackTarget({ releases: [rel(A), rel(B)], current: null }).ok).toBe(false);
  });

  test("--to picks any complete release except current; a failed one needs allowFailed", () => {
    const releases = [rel(A), rel(B, { failed: true }), rel(C)];
    expect(selectRollbackTarget({ releases, current: A, to: C })).toEqual({ ok: true, name: C });
    expect(selectRollbackTarget({ releases, current: C, to: B }).ok).toBe(false);
    expect(selectRollbackTarget({ releases, current: C, to: B, allowFailed: true })).toEqual({ ok: true, name: B });
    expect(selectRollbackTarget({ releases, current: C, to: C }).ok).toBe(false);
    expect(selectRollbackTarget({ releases, current: C, to: "20261209T100000Z-eeeeeeeeeeee" }).ok).toBe(false);
  });
});

describe("selectPrunable", () => {
  const names = [1, 2, 3, 4, 5, 6, 7].map((d) => `2026120${d}T100000Z-${String(d).repeat(12)}`);
  const releases = names.map((n) => rel(n));

  test("keeps the newest N plus the protected ones", () => {
    expect(selectPrunable(releases, { keep: 5, protect: [names[0]!] })).toEqual([names[1]!]);
    expect(selectPrunable(releases, { keep: 5, protect: [] })).toEqual([names[0]!, names[1]!]);
    expect(selectPrunable(releases, { keep: 10, protect: [] })).toEqual([]);
  });

  test("never fewer than 2 (current + one rollback target)", () => {
    expect(() => selectPrunable(releases, { keep: 1, protect: [] })).toThrow();
  });
});
