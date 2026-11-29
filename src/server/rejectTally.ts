// Wave 2 R2 review M1 — rejected webhooks cost NO database write on the request path.
//
// Before the fix every unauthenticated reject (wrong secret, malformed JSON, too large, bad
// strategyId) did a synchronous, fsync'd audit insert: a flood of 1500 junk requests delayed a real
// alert's 200 to ~5.5 s, past TradingView's 3 s cancel (no resend → the alert is lost). Now a
// reject only bumps an in-memory tally (plus the caller's log line + metrics counter). A timer (and
// the SIGTERM drain) writes ONE coalesced audit row per (type, reason) with `{coalesced: n, from,
// to}` in a single transaction, off the request path. Reports sum the coalesced counts.

import type { Database } from "bun:sqlite";
import { auditRepo } from "../store/repositories.ts";
import { getLogger } from "../observability/logger.ts";

/** Default coalescing window: one row per reason per minute at most. */
export const DEFAULT_REJECT_FLUSH_MS = 60_000;

type Kind = "decision" | "error";

export class RejectTally {
  private counts = new Map<string, { kind: Kind; reason: string; n: number; from: string }>();
  private timer: ReturnType<typeof setInterval> | null = null;

  constructor(
    private readonly db: Database,
    flushIntervalMs: number = DEFAULT_REJECT_FLUSH_MS,
  ) {
    if (flushIntervalMs > 0) {
      this.timer = setInterval(() => this.flush(), flushIntervalMs);
      (this.timer as { unref?: () => void }).unref?.();
    }
  }

  /** Hot path: an in-memory increment only. Never touches the DB, never throws. */
  note(kind: Kind, reason: string): void {
    const key = `${kind}:${reason}`;
    const cur = this.counts.get(key);
    if (cur) cur.n += 1;
    else this.counts.set(key, { kind, reason, n: 1, from: new Date().toISOString() });
  }

  /** Pending (not yet written) count for a reason — observability / tests. */
  pending(reason: string): number {
    let n = 0;
    for (const c of this.counts.values()) if (c.reason === reason) n += c.n;
    return n;
  }

  /** Write one coalesced audit row per reason (one transaction). Off the request path; never throws. */
  flush(): void {
    if (this.counts.size === 0) return;
    const batch = [...this.counts.values()];
    this.counts = new Map();
    const to = new Date().toISOString();
    try {
      this.db.transaction(() => {
        for (const c of batch) {
          auditRepo.append(this.db, c.kind, JSON.stringify({ coalesced: c.n, from: c.from, to }), c.kind === "decision" ? "SKIP" : null, c.reason);
        }
      })();
    } catch (e) {
      // The DB is closed / failing: the tally is dropped (the log lines + metrics still have it).
      getLogger().warn("reject_tally_flush_failed", { message: e instanceof Error ? e.message : String(e), rows: batch.length });
    }
  }

  /** Stop the timer and write what is pending (the drain). */
  stop(): void {
    if (this.timer) {
      clearInterval(this.timer);
      this.timer = null;
    }
    this.flush();
  }
}
