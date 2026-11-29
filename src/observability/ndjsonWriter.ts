// T0b — DailyNdjsonWriter: the shared sink for the recorders (ticks, webhook bodies, raw
// order-update messages).
//
// Why NDJSON (not SQLite) for recordings:
//   • append-only, one self-contained JSON object per line — a crash or torn write can only
//     damage the LAST line; every earlier line still parses;
//   • it is a separate file per day, so there is no lock, WAL or write contention with the
//     trading DB (bastrade.db) and nothing to migrate;
//   • replay reads it sequentially in arrival order, which is the only access pattern we need;
//   • `grep`, `jq`, `gzip`, copy-to-laptop all work with no tooling, and old days compress ~10×.
//   SQLite would buy indexed queries we do not need and a second writer in the trading process.
//
// Same discipline as the tracer (src/observability/trace.ts):
//   • push() is an array push — nothing is serialised or written on the caller's stack;
//   • the buffer is BOUNDED: when full, new records are dropped and counted, the caller never waits;
//   • a timer (unref'd) flushes in batches; serialisation happens at flush time, per record
//     (one bad record never loses the batch); the file append is ASYNC (fs/promises);
//   • overlapping flushes are chained so lines keep their order;
//   • a failed write is counted, never thrown.
// Files: <root>/<IST YYYY-MM-DD>/<name>.ndjson. The day comes from each record's own receive
// timestamp, so a batch straddling IST midnight is split across two files.

import { appendFile, chmod, mkdir, readdir, rename, rmdir, stat, unlink } from "node:fs/promises";
import { chmodSync, createReadStream, createWriteStream, existsSync, mkdirSync } from "node:fs";
import { join } from "node:path";
import { pipeline } from "node:stream/promises";
import { createGzip } from "node:zlib";

/** Recordings hold trading data: private to the service user, whatever the umask (R1). */
export const PRIVATE_DIR_MODE = 0o700;
export const PRIVATE_FILE_MODE = 0o600;

/** mkdir -p with mode 0700, then chmod (mkdir's mode is masked by the umask; chmod is not). */
export function ensurePrivateDir(dir: string): void {
  mkdirSync(dir, { recursive: true, mode: PRIVATE_DIR_MODE });
  chmodSync(dir, PRIVATE_DIR_MODE);
}

const IST_OFFSET_MS = 5.5 * 60 * 60 * 1000;

/** IST calendar date "YYYY-MM-DD" of an epoch-µs timestamp. */
export function istDateOfUs(us: number): string {
  return new Date(Math.floor(us / 1000) + IST_OFFSET_MS).toISOString().slice(0, 10);
}

/** IST calendar date of a Date. */
export function istDateOf(d: Date): string {
  return new Date(d.getTime() + IST_OFFSET_MS).toISOString().slice(0, 10);
}

export interface DailyNdjsonWriterDeps<T> {
  /** Recordings root, e.g. ./data/recordings. */
  root: string;
  /** File stem: "<root>/<day>/<name>.ndjson". */
  name: string;
  /** Epoch-µs receive time of a record — picks its daily file. */
  tsUsOf: (rec: T) => number;
  /** Timer flush cadence (ms). 0 disables the timer (tests flush manually). Default 1000. */
  flushIntervalMs?: number;
  /** Max buffered records; beyond it new ones are dropped + counted. Default 50 000. */
  maxBuffer?: number;
  /**
   * Record → one line (no newline). Default JSON.stringify. May throw (counted as bad) or
   * return null to skip the record on purpose (counted as skipped).
   */
  serialise?: (rec: T) => string | null;
  /**
   * Free-disk floor (R2). While this returns false nothing is buffered or written: records are
   * dropped and counted as diskFloorDropped. Default: always true.
   */
  canWrite?: () => boolean;
}

export interface WriterStats {
  buffered: number;
  written: number;
  /** Records lost for any reason: buffer full, unserialisable, failed write. */
  dropped: number;
  /** Failed batch writes (mkdir/append errors). */
  flushErrors: number;
  /** Records skipped because they could not be serialised. */
  badRecords: number;
  /** Records dropped because the disk was below the free-space floor (included in dropped). */
  diskFloorDropped: number;
  /** Records the serialiser chose to skip (NOT included in dropped). */
  skipped: number;
  /** Epoch ms of the last successful flush, or null. */
  lastFlushAt: number | null;
}

export class DailyNdjsonWriter<T> {
  private readonly root: string;
  private readonly name: string;
  private readonly tsUsOf: (rec: T) => number;
  private readonly flushIntervalMs: number;
  private readonly maxBuffer: number;
  private readonly serialise: (rec: T) => string | null;
  private readonly canWrite: () => boolean;
  private buffer: T[] = [];
  private chain: Promise<number> = Promise.resolve(0);
  private timer: ReturnType<typeof setInterval> | null = null;
  private readonly madeDirs = new Set<string>();
  private written = 0;
  private dropped = 0;
  private flushErrors = 0;
  private badRecords = 0;
  private diskFloorDropped = 0;
  private skipped = 0;
  private readonly privateFiles = new Set<string>();
  private lastFlushAt: number | null = null;

  constructor(deps: DailyNdjsonWriterDeps<T>) {
    this.root = deps.root;
    this.name = deps.name;
    this.tsUsOf = deps.tsUsOf;
    this.flushIntervalMs = deps.flushIntervalMs ?? 1000;
    this.maxBuffer = Math.max(1, deps.maxBuffer ?? 50_000);
    this.serialise = deps.serialise ?? ((r) => JSON.stringify(r));
    this.canWrite = deps.canWrite ?? (() => true);
  }

  /** Path of the daily file for an IST date. */
  pathFor(day: string): string {
    return join(this.root, day, `${this.name}.ndjson`);
  }

  /** Buffer one record. Never throws, never writes. False if it was dropped (buffer full). */
  push(rec: T): boolean {
    if (!this.safeCanWrite()) {
      this.dropped += 1;
      this.diskFloorDropped += 1;
      return false;
    }
    if (this.buffer.length >= this.maxBuffer) {
      this.dropped += 1;
      return false;
    }
    this.buffer.push(rec);
    return true;
  }

  /** Begin the periodic flush (unref'd — never holds the process open). */
  start(): void {
    if (this.timer || this.flushIntervalMs <= 0) return;
    this.timer = setInterval(() => void this.flush(), this.flushIntervalMs);
    (this.timer as { unref?: () => void }).unref?.();
  }

  /** Stop the timer and flush what is buffered. */
  async stop(): Promise<void> {
    if (this.timer) {
      clearInterval(this.timer);
      this.timer = null;
    }
    await this.flush();
  }

  /** Write everything buffered (chained after any in-flight flush). Resolves to lines written. */
  flush(): Promise<number> {
    const next = this.chain.then(() => this.doFlush());
    this.chain = next.catch(() => 0);
    return next;
  }

  stats(): WriterStats {
    return {
      buffered: this.buffer.length,
      written: this.written,
      dropped: this.dropped,
      flushErrors: this.flushErrors,
      badRecords: this.badRecords,
      diskFloorDropped: this.diskFloorDropped,
      skipped: this.skipped,
      lastFlushAt: this.lastFlushAt,
    };
  }

  private safeCanWrite(): boolean {
    try {
      return this.canWrite();
    } catch {
      return false;
    }
  }

  private async doFlush(): Promise<number> {
    if (this.buffer.length === 0) return 0;
    const batch = this.buffer;
    this.buffer = [];
    if (!this.safeCanWrite()) {
      this.dropped += batch.length;
      this.diskFloorDropped += batch.length;
      return 0;
    }
    const byDay = new Map<string, string[]>();
    for (const rec of batch) {
      let line: string | null;
      let day: string;
      try {
        line = this.serialise(rec);
        day = istDateOfUs(this.tsUsOf(rec));
      } catch {
        this.badRecords += 1;
        this.dropped += 1;
        continue;
      }
      if (line === null) {
        this.skipped += 1;
        continue;
      }
      let lines = byDay.get(day);
      if (!lines) byDay.set(day, (lines = []));
      lines.push(line);
    }
    let n = 0;
    for (const [day, lines] of byDay) {
      try {
        const dir = join(this.root, day);
        if (!this.madeDirs.has(dir)) {
          await mkdir(dir, { recursive: true, mode: PRIVATE_DIR_MODE });
          await chmod(dir, PRIVATE_DIR_MODE);
          this.madeDirs.add(dir);
        }
        const path = this.pathFor(day);
        await appendFile(path, lines.join("\n") + "\n", { mode: PRIVATE_FILE_MODE });
        if (!this.privateFiles.has(path)) {
          await chmod(path, PRIVATE_FILE_MODE);
          this.privateFiles.add(path);
        }
        n += lines.length;
      } catch {
        this.madeDirs.delete(join(this.root, day));
        this.flushErrors += 1;
        this.dropped += lines.length;
      }
    }
    this.written += n;
    if (n > 0) this.lastFlushAt = Date.now();
    return n;
  }
}

const DAY_DIR_RE = /^\d{4}-\d{2}-\d{2}$/;

export interface PruneOptions {
  root: string;
  /** File names (e.g. "webhooks.ndjson") to delete from expired day directories. */
  fileNames: readonly string[];
  /** Keep this many days. 0 = keep forever. */
  retentionDays: number;
  /** Today's IST date "YYYY-MM-DD". */
  today: string;
}

export interface CompressOptions {
  root: string;
  /** File names (e.g. "ticks.ndjson") to gzip in finished day directories. */
  fileNames: readonly string[];
  /** Today's IST date — today's (still-open) files are never touched. */
  today: string;
}

/**
 * Gzip <day>/<name> → <day>/<name>.gz for every day before `today`, then delete the original
 * (R2: ~10× smaller). Streams through node:zlib (thread pool), so a large tick file never blocks
 * the event loop. If a .gz already exists (a late flush after an earlier compress), the new
 * lines are appended as a second gzip member — gunzip reads concatenated members as one stream.
 * Files are 0600. Returns the .gz paths written. Never throws (a failed file is skipped).
 */
export async function compressFinishedDays(opts: CompressOptions): Promise<string[]> {
  if (!existsSync(opts.root)) return [];
  const made: string[] = [];
  let days: string[];
  try {
    days = await readdir(opts.root);
  } catch {
    return [];
  }
  for (const day of days.sort()) {
    if (!DAY_DIR_RE.test(day) || day >= opts.today) continue;
    for (const f of opts.fileNames) {
      const src = join(opts.root, day, f);
      if (!existsSync(src)) continue;
      const gz = `${src}.gz`;
      const tmp = `${src}.gz.part`;
      try {
        await pipeline(createReadStream(src), createGzip(), createWriteStream(tmp, { mode: PRIVATE_FILE_MODE }));
        if (existsSync(gz)) {
          // Append the new member to the existing archive.
          await pipeline(createReadStream(tmp), createWriteStream(gz, { flags: "a", mode: PRIVATE_FILE_MODE }));
          await unlink(tmp);
        } else {
          await rename(tmp, gz);
        }
        await chmod(gz, PRIVATE_FILE_MODE);
        await unlink(src);
        made.push(gz);
      } catch {
        try {
          if (existsSync(tmp)) await unlink(tmp);
        } catch {
          /* ignore */
        }
      }
    }
  }
  return made;
}

/**
 * Delete `fileNames` (and their .gz) from day directories older than `today − retentionDays`, then remove day
 * directories left empty. Other files (other recorders' data) are untouched. Resolves to the
 * deleted file paths. Async (fs/promises) so it never blocks the event loop. Never throws.
 */
export async function pruneRecordings(opts: PruneOptions): Promise<string[]> {
  if (opts.retentionDays <= 0 || !existsSync(opts.root)) return [];
  const cutoffMs = Date.parse(`${opts.today}T00:00:00Z`) - opts.retentionDays * 86_400_000;
  const cutoff = new Date(cutoffMs).toISOString().slice(0, 10);
  const deleted: string[] = [];
  let days: string[];
  try {
    days = await readdir(opts.root);
  } catch {
    return [];
  }
  for (const day of days) {
    if (!DAY_DIR_RE.test(day) || day >= cutoff) continue;
    const dir = join(opts.root, day);
    try {
      if (!(await stat(dir)).isDirectory()) continue;
      for (const f of opts.fileNames) {
        for (const p of [join(dir, f), join(dir, `${f}.gz`)]) {
          try {
            await unlink(p);
            deleted.push(p);
          } catch {
            /* absent */
          }
        }
      }
      if ((await readdir(dir)).length === 0) await rmdir(dir);
    } catch {
      /* skip this day */
    }
  }
  return deleted;
}
