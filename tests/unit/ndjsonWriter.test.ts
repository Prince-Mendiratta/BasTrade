// T0b — DailyNdjsonWriter: batched, bounded, non-blocking daily NDJSON appends.

import { describe, it, expect, beforeEach, afterEach } from "bun:test";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { gunzipSync } from "node:zlib";
import { statSync } from "node:fs";
import {
  DailyNdjsonWriter,
  compressFinishedDays,
  ensurePrivateDir,
  istDateOfUs,
  pruneRecordings,
} from "../../src/observability/ndjsonWriter.ts";

interface Rec {
  ts_us: number;
  v: unknown;
}

let root: string;
beforeEach(() => {
  root = mkdtempSync(join(tmpdir(), "bt-ndjson-"));
});
afterEach(() => {
  rmSync(root, { recursive: true, force: true });
});

const US = (iso: string): number => Date.parse(iso) * 1000;

function writer(opts: { maxBuffer?: number } = {}): DailyNdjsonWriter<Rec> {
  return new DailyNdjsonWriter<Rec>({
    root,
    name: "ticks",
    tsUsOf: (r) => r.ts_us,
    flushIntervalMs: 0,
    ...(opts.maxBuffer !== undefined ? { maxBuffer: opts.maxBuffer } : {}),
  });
}

describe("istDateOfUs", () => {
  it("rotates at IST midnight, not UTC midnight", () => {
    expect(istDateOfUs(US("2026-11-29T18:29:59.000Z"))).toBe("2026-11-29");
    expect(istDateOfUs(US("2026-11-29T18:30:00.000Z"))).toBe("2026-11-30");
  });
});

describe("DailyNdjsonWriter", () => {
  it("push() only buffers; flush() appends one JSON line per record to <root>/<IST day>/<name>.ndjson", async () => {
    const w = writer();
    expect(w.push({ ts_us: US("2026-11-30T04:00:00Z"), v: 1 })).toBe(true);
    expect(w.push({ ts_us: US("2026-11-30T04:00:01Z"), v: 2 })).toBe(true);
    const path = join(root, "2026-11-30", "ticks.ndjson");
    expect(existsSync(path)).toBe(false); // nothing written on push
    expect(w.stats().buffered).toBe(2);
    expect(await w.flush()).toBe(2);
    const lines = readFileSync(path, "utf8").trim().split("\n");
    expect(lines.map((l) => JSON.parse(l).v)).toEqual([1, 2]);
    // A second flush appends, never truncates.
    w.push({ ts_us: US("2026-11-30T04:00:02Z"), v: 3 });
    await w.flush();
    expect(readFileSync(path, "utf8").trim().split("\n")).toHaveLength(3);
    expect(w.stats()).toMatchObject({ buffered: 0, written: 3, dropped: 0, flushErrors: 0 });
  });

  it("splits a batch that crosses IST midnight into two daily files", async () => {
    const w = writer();
    w.push({ ts_us: US("2026-11-30T18:29:59Z"), v: "a" });
    w.push({ ts_us: US("2026-11-30T18:30:01Z"), v: "b" });
    await w.flush();
    expect(readFileSync(join(root, "2026-11-30", "ticks.ndjson"), "utf8")).toContain('"a"');
    expect(readFileSync(join(root, "2026-12-01", "ticks.ndjson"), "utf8")).toContain('"b"');
  });

  it("drops and counts (never blocks) when the buffer is full", async () => {
    const w = writer({ maxBuffer: 3 });
    const results = [1, 2, 3, 4, 5].map((v) => w.push({ ts_us: US("2026-11-30T04:00:00Z"), v }));
    expect(results).toEqual([true, true, true, false, false]);
    expect(w.stats().dropped).toBe(2);
    await w.flush();
    expect(w.stats().written).toBe(3);
  });

  it("skips (and counts) a record that cannot be serialised without losing the batch", async () => {
    const w = writer();
    w.push({ ts_us: US("2026-11-30T04:00:00Z"), v: 1 });
    w.push({ ts_us: US("2026-11-30T04:00:00Z"), v: 10n }); // BigInt → JSON.stringify throws
    w.push({ ts_us: US("2026-11-30T04:00:00Z"), v: 3 });
    expect(await w.flush()).toBe(2);
    expect(w.stats()).toMatchObject({ badRecords: 1, dropped: 1, written: 2 });
  });

  it("counts a failed write as a flush error and keeps going", async () => {
    // A FILE where the day directory should be → mkdir/append fails.
    writeFileSync(join(root, "2026-11-30"), "not a dir");
    const w = writer();
    w.push({ ts_us: US("2026-11-30T04:00:00Z"), v: 1 });
    expect(await w.flush()).toBe(0);
    expect(w.stats().flushErrors).toBe(1);
    expect(w.stats().dropped).toBe(1);
    w.push({ ts_us: US("2026-12-01T04:00:00Z"), v: 2 });
    expect(await w.flush()).toBe(1);
  });

  it("serialises overlapping flushes so lines keep their order", async () => {
    const w = writer();
    for (let i = 0; i < 50; i += 1) w.push({ ts_us: US("2026-11-30T04:00:00Z"), v: i });
    const a = w.flush();
    for (let i = 50; i < 100; i += 1) w.push({ ts_us: US("2026-11-30T04:00:00Z"), v: i });
    const b = w.flush();
    await Promise.all([a, b]);
    const vs = readFileSync(join(root, "2026-11-30", "ticks.ndjson"), "utf8").trim().split("\n").map((l) => JSON.parse(l).v);
    expect(vs).toEqual(Array.from({ length: 100 }, (_, i) => i));
  });

  it("stop() flushes what is buffered", async () => {
    const w = new DailyNdjsonWriter<Rec>({ root, name: "x", tsUsOf: (r) => r.ts_us, flushIntervalMs: 50 });
    w.start();
    w.push({ ts_us: US("2026-11-30T04:00:00Z"), v: 1 });
    await w.stop();
    expect(readFileSync(join(root, "2026-11-30", "x.ndjson"), "utf8")).toContain('"v":1');
  });

  it("the interval timer flushes on its own", async () => {
    const w = new DailyNdjsonWriter<Rec>({ root, name: "t", tsUsOf: (r) => r.ts_us, flushIntervalMs: 20 });
    w.start();
    w.push({ ts_us: US("2026-11-30T04:00:00Z"), v: 1 });
    await Bun.sleep(120);
    expect(existsSync(join(root, "2026-11-30", "t.ndjson"))).toBe(true);
    await w.stop();
  });
});

describe("pruneRecordings", () => {
  function seedDay(day: string, files: string[]): void {
    mkdirSync(join(root, day), { recursive: true });
    for (const f of files) writeFileSync(join(root, day, f), "{}\n");
  }

  it("deletes only the named files older than the retention window, and empty day dirs", async () => {
    seedDay("2026-10-01", ["webhooks.ndjson", "ticks.ndjson"]);
    seedDay("2026-11-20", ["webhooks.ndjson"]);
    seedDay("2026-11-29", ["webhooks.ndjson"]);
    seedDay("not-a-date", ["webhooks.ndjson"]);
    const deleted = await pruneRecordings({ root, fileNames: ["webhooks.ndjson"], retentionDays: 7, today: "2026-11-29" });
    expect(deleted.sort()).toEqual([join(root, "2026-10-01", "webhooks.ndjson"), join(root, "2026-11-20", "webhooks.ndjson")].sort());
    expect(existsSync(join(root, "2026-10-01", "ticks.ndjson"))).toBe(true); // other recorders untouched
    expect(existsSync(join(root, "2026-11-20"))).toBe(false); // emptied → removed
    expect(existsSync(join(root, "2026-11-29", "webhooks.ndjson"))).toBe(true);
    expect(existsSync(join(root, "not-a-date", "webhooks.ndjson"))).toBe(true);
  });

  it("retentionDays 0 keeps everything; a missing root is a no-op", async () => {
    seedDay("2020-01-01", ["ticks.ndjson"]);
    expect(await pruneRecordings({ root, fileNames: ["ticks.ndjson"], retentionDays: 0, today: "2026-11-29" })).toEqual([]);
    expect(readdirSync(root)).toEqual(["2020-01-01"]);
    expect(await pruneRecordings({ root: join(root, "nope"), fileNames: ["x"], retentionDays: 1, today: "2026-11-29" })).toEqual([]);
  });
});

// T0b review R1 — recordings are private: dirs 0700, files 0600, whatever the umask.
describe("file permissions (R1)", () => {
  for (const umask of [0o002, 0o022, 0o077, 0o000]) {
    it(`dirs 0700 and files 0600 under umask ${umask.toString(8).padStart(3, "0")}`, async () => {
      const prev = process.umask(umask);
      try {
        const w = writer();
        w.push({ ts_us: US("2026-11-30T04:00:00Z"), v: 1 });
        await w.flush();
        expect(statSync(join(root, "2026-11-30")).mode & 0o777).toBe(0o700);
        expect(statSync(join(root, "2026-11-30", "ticks.ndjson")).mode & 0o777).toBe(0o600);
      } finally {
        process.umask(prev);
      }
    });
  }

  it("ensurePrivateDir fixes an existing, too-open directory", () => {
    const d = join(root, "a", "b");
    mkdirSync(d, { recursive: true, mode: 0o777 });
    ensurePrivateDir(d);
    expect(statSync(d).mode & 0o777).toBe(0o700);
  });
});

// T0b review R2 — a free-disk floor: below it nothing is buffered or written, and it is counted.
describe("disk floor (R2)", () => {
  it("drops and counts while canWrite() is false, resumes when it is true again", async () => {
    let ok = false;
    const w = new DailyNdjsonWriter<Rec>({ root, name: "ticks", tsUsOf: (r) => r.ts_us, flushIntervalMs: 0, canWrite: () => ok });
    expect(w.push({ ts_us: US("2026-11-30T04:00:00Z"), v: 1 })).toBe(false);
    expect(w.stats()).toMatchObject({ buffered: 0, dropped: 1, diskFloorDropped: 1 });
    ok = true;
    w.push({ ts_us: US("2026-11-30T04:00:00Z"), v: 2 });
    ok = false; // the floor is crossed between push and flush → the batch is dropped too
    expect(await w.flush()).toBe(0);
    expect(w.stats()).toMatchObject({ dropped: 2, diskFloorDropped: 2, written: 0 });
    expect(existsSync(join(root, "2026-11-30"))).toBe(false);
  });

  it("a serialiser may return null to skip a record (counted as skipped, not dropped)", async () => {
    const w = new DailyNdjsonWriter<Rec>({
      root,
      name: "t",
      tsUsOf: (r) => r.ts_us,
      flushIntervalMs: 0,
      serialise: (r) => (r.v === "skip" ? null : JSON.stringify(r)),
    });
    w.push({ ts_us: US("2026-11-30T04:00:00Z"), v: "skip" });
    w.push({ ts_us: US("2026-11-30T04:00:00Z"), v: "keep" });
    expect(await w.flush()).toBe(1);
    expect(w.stats()).toMatchObject({ skipped: 1, dropped: 0, written: 1 });
  });
});

// T0b review R2 — finished days are gzipped (today's file is never touched).
describe("compressFinishedDays (R2)", () => {
  it("gzips <day>/<name>.ndjson for days before today, removes the original, keeps it readable", async () => {
    mkdirSync(join(root, "2026-11-28"), { recursive: true });
    mkdirSync(join(root, "2026-11-30"), { recursive: true });
    const content = Array.from({ length: 1000 }, (_, i) => JSON.stringify({ i })).join("\n") + "\n";
    writeFileSync(join(root, "2026-11-28", "ticks.ndjson"), content);
    writeFileSync(join(root, "2026-11-28", "other.txt"), "x");
    writeFileSync(join(root, "2026-11-30", "ticks.ndjson"), content);
    const made = await compressFinishedDays({ root, fileNames: ["ticks.ndjson"], today: "2026-11-30" });
    expect(made).toEqual([join(root, "2026-11-28", "ticks.ndjson.gz")]);
    expect(existsSync(join(root, "2026-11-28", "ticks.ndjson"))).toBe(false);
    expect(gunzipSync(readFileSync(join(root, "2026-11-28", "ticks.ndjson.gz"))).toString()).toBe(content);
    expect(statSync(join(root, "2026-11-28", "ticks.ndjson.gz")).mode & 0o777).toBe(0o600);
    expect(existsSync(join(root, "2026-11-30", "ticks.ndjson"))).toBe(true); // today untouched
    expect(existsSync(join(root, "2026-11-28", "other.txt"))).toBe(true);
    // Idempotent: nothing left to compress.
    expect(await compressFinishedDays({ root, fileNames: ["ticks.ndjson"], today: "2026-11-30" })).toEqual([]);
  });

  it("appends to an existing .gz as a second gzip member (late lines after a compress are not lost)", async () => {
    mkdirSync(join(root, "2026-11-28"), { recursive: true });
    writeFileSync(join(root, "2026-11-28", "ticks.ndjson"), "a\n");
    await compressFinishedDays({ root, fileNames: ["ticks.ndjson"], today: "2026-11-30" });
    writeFileSync(join(root, "2026-11-28", "ticks.ndjson"), "b\n");
    await compressFinishedDays({ root, fileNames: ["ticks.ndjson"], today: "2026-11-30" });
    expect(gunzipSync(readFileSync(join(root, "2026-11-28", "ticks.ndjson.gz"))).toString()).toBe("a\nb\n");
  });

  it("a missing root is a no-op", async () => {
    expect(await compressFinishedDays({ root: join(root, "nope"), fileNames: ["x"], today: "2026-11-30" })).toEqual([]);
  });
});

describe("pruneRecordings removes compressed days too (R2)", () => {
  it("deletes <name>.gz alongside <name> (async — never blocks the event loop)", async () => {
    mkdirSync(join(root, "2026-01-01"), { recursive: true });
    writeFileSync(join(root, "2026-01-01", "ticks.ndjson.gz"), "x");
    const p = pruneRecordings({ root, fileNames: ["ticks.ndjson"], retentionDays: 30, today: "2026-11-30" });
    expect(p).toBeInstanceOf(Promise);
    const deleted = await p;
    expect(deleted).toEqual([join(root, "2026-01-01", "ticks.ndjson.gz")]);
    expect(existsSync(join(root, "2026-01-01"))).toBe(false);
  });
});
