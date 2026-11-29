// T0b review R2 — free-disk floor for the recorders.
//
// The recordings share the root disk with the trading SQLite DB (bastrade.db). A full disk would
// break the DB's writes (positions, audit, idempotency) — far worse than losing a day of ticks.
// So below `minFreeBytes` (RECORDER_MIN_FREE_GB, default 10 GB) every recorder stops buffering
// and writing; drops are counted (diskFloorDropped) and one warning is logged per transition.
// Fail safe: until the first check completes, or when statfs fails, the guard is CLOSED.
// The check is an async statfs on a timer (unref'd) — never on the hot path.

import { statfs as fsStatfs } from "node:fs/promises";
import { existsSync } from "node:fs";
import { dirname, resolve } from "node:path";
import { getLogger, type Logger } from "./logger.ts";

export type StatfsFn = (path: string) => Promise<{ bavail: number; bsize: number }>;

export interface DiskSpaceGuardDeps {
  /** The recordings directory (may not exist yet; its nearest existing parent is checked). */
  path: string;
  minFreeBytes: number;
  /** Re-check cadence (ms). 0 = only on start() and manual check(). Default 60 s. */
  intervalMs?: number;
  statfs?: StatfsFn;
  logger?: Logger;
}

export interface DiskSpaceStats {
  ok: boolean;
  freeBytes: number | null;
  minFreeBytes: number;
  /** Times the guard closed (free space fell below the floor, or statfs failed). */
  lowEvents: number;
  lastCheckAt: number | null;
  lastError: string | null;
}

export class DiskSpaceGuard {
  private readonly statfs: StatfsFn;
  private readonly intervalMs: number;
  private isOk = false;
  private freeBytes: number | null = null;
  private lowEvents = 0;
  private lastCheckAt: number | null = null;
  private lastError: string | null = null;
  private timer: ReturnType<typeof setInterval> | null = null;

  constructor(private readonly deps: DiskSpaceGuardDeps) {
    this.statfs = deps.statfs ?? ((p) => fsStatfs(p));
    this.intervalMs = deps.intervalMs ?? 60_000;
  }

  /** Writers call this (a boolean read). */
  ok(): boolean {
    return this.isOk;
  }

  /** First check now; then on the interval. */
  start(): Promise<void> {
    if (!this.timer && this.intervalMs > 0) {
      this.timer = setInterval(() => void this.check(), this.intervalMs);
      (this.timer as { unref?: () => void }).unref?.();
    }
    return this.check();
  }

  stop(): void {
    if (this.timer) {
      clearInterval(this.timer);
      this.timer = null;
    }
  }

  async check(): Promise<void> {
    const log = this.deps.logger ?? getLogger();
    let next: boolean;
    try {
      const s = await this.statfs(existingAncestor(this.deps.path));
      this.freeBytes = s.bavail * s.bsize;
      this.lastError = null;
      next = this.freeBytes >= this.deps.minFreeBytes;
    } catch (e) {
      this.lastError = e instanceof Error ? e.message : String(e);
      next = false;
    }
    this.lastCheckAt = Date.now();
    const wasOk = this.isOk;
    this.isOk = next;
    const gb = (b: number | null): number | null => (b === null ? null : Math.round((b / 1024 ** 3) * 10) / 10);
    if (!next && (wasOk || this.lowEvents === 0)) {
      this.lowEvents += 1;
      log.warn("recorder_disk_low", {
        freeGb: gb(this.freeBytes),
        minFreeGb: gb(this.deps.minFreeBytes),
        error: this.lastError,
        action: "recording paused; drops are counted",
      });
    } else if (next && !wasOk && this.lowEvents > 0) {
      log.info("recorder_disk_ok", { freeGb: gb(this.freeBytes), action: "recording resumed" });
    }
  }

  stats(): DiskSpaceStats {
    return {
      ok: this.isOk,
      freeBytes: this.freeBytes,
      minFreeBytes: this.deps.minFreeBytes,
      lowEvents: this.lowEvents,
      lastCheckAt: this.lastCheckAt,
      lastError: this.lastError,
    };
  }
}

function existingAncestor(p: string): string {
  let cur = resolve(p);
  while (!existsSync(cur)) {
    const up = dirname(cur);
    if (up === cur) break;
    cur = up;
  }
  return cur;
}
