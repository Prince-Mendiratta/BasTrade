// T0b review R2 — the recorders stop writing below a free-disk floor (default 10 GB). The root
// disk is shared with the trading SQLite DB, so a full disk must never be caused by recordings.

import { describe, it, expect } from "bun:test";
import { DiskSpaceGuard } from "../../src/observability/diskGuard.ts";
import { Logger } from "../../src/observability/logger.ts";

const GB = 1024 ** 3;

function fakeStatfs(freeBytes: () => number) {
  return async () => ({ bavail: Math.floor(freeBytes() / 4096), bsize: 4096 });
}

describe("DiskSpaceGuard", () => {
  it("is closed until the first check, then open above the floor", async () => {
    const g = new DiskSpaceGuard({ path: "/x", minFreeBytes: 10 * GB, statfs: fakeStatfs(() => 65 * GB), intervalMs: 0 });
    expect(g.ok()).toBe(false);
    await g.check();
    expect(g.ok()).toBe(true);
    expect(g.stats()).toMatchObject({ ok: true, minFreeBytes: 10 * GB, lowEvents: 0 });
    expect(g.stats().freeBytes).toBeGreaterThan(64 * GB);
  });

  it("closes below the floor, warns once per transition, reopens on recovery", async () => {
    let free = 9 * GB;
    const lines: string[] = [];
    const log = new Logger({ sink: { write: (l) => lines.push(l) } });
    const g = new DiskSpaceGuard({ path: "/x", minFreeBytes: 10 * GB, statfs: fakeStatfs(() => free), intervalMs: 0, logger: log });
    await g.check();
    await g.check();
    expect(g.ok()).toBe(false);
    expect(g.stats().lowEvents).toBe(1);
    expect(lines.filter((l) => l.includes("recorder_disk_low"))).toHaveLength(1);
    free = 20 * GB;
    await g.check();
    expect(g.ok()).toBe(true);
    expect(lines.some((l) => l.includes("recorder_disk_ok"))).toBe(true);
  });

  it("treats a statfs failure as closed (fail safe)", async () => {
    const g = new DiskSpaceGuard({
      path: "/x",
      minFreeBytes: GB,
      statfs: async () => {
        throw new Error("EIO");
      },
      intervalMs: 0,
      logger: new Logger({ sink: { write: () => {} } }),
    });
    await g.check();
    expect(g.ok()).toBe(false);
    expect(g.stats().lastError).toContain("EIO");
  });

  it("checks the nearest existing parent when the recordings dir does not exist yet", async () => {
    const g = new DiskSpaceGuard({ path: "/tmp/definitely/not/here/recordings", minFreeBytes: 1, intervalMs: 0 });
    await g.check();
    expect(g.ok()).toBe(true);
  });
});
