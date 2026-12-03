// Wave 2 R4 — journal hygiene (R2 review): sample a log line that an outsider can trigger at will.
// The first `perWindow` lines per key per window are logged as usual; the rest are only counted, and
// when the window closes ONE `log_sampled {key, suppressed, windowS}` line reports them. A junk flood
// against /webhook can then no longer fill the journal (the metrics counters and the coalesced reject
// audit rows still count every request). In-memory, O(1) per call: safe on the request path.

import { getLogger, type Logger } from "./logger.ts";

export interface LogSamplerOptions {
  perWindow?: number;
  windowMs?: number;
  now?: () => number;
  log?: () => Logger;
  /** Also report closed windows on an unref'd timer (default false: only on the next call / flush()). */
  autoFlush?: boolean;
}

export class LogSampler {
  private readonly perWindow: number;
  private readonly windowMs: number;
  private readonly now: () => number;
  private readonly log: () => Logger;
  private windowStart: number;
  private readonly counts = new Map<string, number>();
  private timer: ReturnType<typeof setInterval> | null = null;

  constructor(opts: LogSamplerOptions = {}) {
    this.perWindow = Math.max(1, opts.perWindow ?? 5);
    this.windowMs = Math.max(1, opts.windowMs ?? 60_000);
    this.now = opts.now ?? (() => Date.now());
    this.log = opts.log ?? getLogger;
    this.windowStart = this.now();
    if (opts.autoFlush === true) {
      this.timer = setInterval(() => this.roll(), this.windowMs);
      (this.timer as { unref?: () => void }).unref?.();
    }
  }

  /** True when this occurrence of `key` should be logged. */
  allow(key: string): boolean {
    this.roll();
    const n = (this.counts.get(key) ?? 0) + 1;
    this.counts.set(key, n);
    return n <= this.perWindow;
  }

  /** Close the window if it has elapsed. */
  private roll(): void {
    if (this.now() - this.windowStart >= this.windowMs) {
      this.flush();
      this.windowStart = this.now();
    }
  }

  /** Report every key with suppressed lines, and start counting afresh. */
  flush(): void {
    const windowS = Math.round(this.windowMs / 1000);
    for (const [key, n] of this.counts) {
      if (n > this.perWindow) {
        try {
          this.log().warn("log_sampled", { key, suppressed: n - this.perWindow, windowS });
        } catch {
          /* logging must never break a request */
        }
      }
    }
    this.counts.clear();
  }

  stop(): void {
    if (this.timer) clearInterval(this.timer);
    this.timer = null;
    this.flush();
  }
}
