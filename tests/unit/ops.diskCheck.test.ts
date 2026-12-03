// R5 — the disk-free alarm (P1 below N GB, re-raised every 6 h while low, a log line on recovery) and
// the `current` release integrity check (an outside cleanup deleting node_modules is caught).
import { afterEach, describe, expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { RELEASE_REQUIRED, diskVerdict, releaseIntegrity } from "../../scripts/ops/lib/diskCheck.ts";

const GB = 1024 ** 3;
const H = 3_600_000;

describe("diskVerdict", () => {
  const min = 50 * GB;
  test("above the floor: ok, nothing to raise", () => {
    const v = diskVerdict(200 * GB, min, null, 0);
    expect(v).toMatchObject({ level: "ok", alert: false, resolved: false });
  });

  test("below the floor: alert once, again only after 6 h, resolved on recovery", () => {
    let v = diskVerdict(40 * GB, min, null, 0);
    expect(v).toMatchObject({ level: "low", alert: true });
    v = diskVerdict(39 * GB, min, v.next, 1 * H);
    expect(v.alert).toBe(false);
    v = diskVerdict(38 * GB, min, v.next, 6 * H + 1);
    expect(v.alert).toBe(true);
    v = diskVerdict(120 * GB, min, v.next, 7 * H);
    expect(v).toMatchObject({ level: "ok", alert: false, resolved: true });
    v = diskVerdict(120 * GB, min, v.next, 8 * H);
    expect(v.resolved).toBe(false);
  });

  test("an unreadable disk (null) is treated as low (fail loud)", () => {
    expect(diskVerdict(null, min, null, 0)).toMatchObject({ level: "low", alert: true });
  });
});

describe("releaseIntegrity", () => {
  const dirs: string[] = [];
  afterEach(() => {
    for (const d of dirs.splice(0)) rmSync(d, { recursive: true, force: true });
  });

  function fullRelease(): string {
    const d = mkdtempSync(join(tmpdir(), "r5-integrity-"));
    dirs.push(d);
    mkdirSync(join(d, "shared", "data"), { recursive: true });
    mkdirSync(join(d, "shared", "web-data"), { recursive: true });
    writeFileSync(join(d, "shared", ".env"), "");
    writeFileSync(join(d, "shared", "web.env"), "");
    const rel = join(d, "rel");
    for (const p of RELEASE_REQUIRED) {
      const full = join(rel, p);
      if ([".env", "data", "web/.env", "web/data"].includes(p)) continue;
      if (p.includes(".") && !p.endsWith("node_modules") && !p.endsWith("client")) {
        mkdirSync(join(full, ".."), { recursive: true });
        writeFileSync(full, "x");
      } else {
        mkdirSync(full, { recursive: true });
      }
    }
    symlinkSync(join(d, "shared", ".env"), join(rel, ".env"));
    symlinkSync(join(d, "shared", "data"), join(rel, "data"));
    symlinkSync(join(d, "shared", "web.env"), join(rel, "web", ".env"));
    symlinkSync(join(d, "shared", "web-data"), join(rel, "web", "data"));
    return rel;
  }

  test("a complete release has nothing missing", () => {
    expect(releaseIntegrity(fullRelease())).toEqual([]);
  });

  test("a deleted node_modules or a dangling shared link is reported", () => {
    const rel = fullRelease();
    rmSync(join(rel, "web", "node_modules"), { recursive: true, force: true });
    rmSync(join(rel, "..", "shared", "web-data"), { recursive: true, force: true });
    const missing = releaseIntegrity(rel);
    expect(missing).toContain("web/node_modules");
    expect(missing).toContain("web/data");
  });

  test("no current release at all is reported", () => {
    expect(releaseIntegrity(join(tmpdir(), "definitely-not-here-r5"))).toEqual(["(the release directory itself)"]);
  });
});
