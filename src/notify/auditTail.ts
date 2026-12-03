// Wave 2 R4 — the audit tail: the bridge from the audit log to the Notifier.
//
// Every P1/P2 in the core is already an `alert:P1|P2:<kind>` audit_log row (index.ts's p1, the
// bootstrap alert sink, the supervisor / square-off / exit watchdogs, the alert worker's p1Once, the
// order manager's direct appends). Rather than re-plumb ~100 emit sites, the tail reads those rows,
// so nothing about how they are written changes and a new emitter is covered automatically.
//
//   • Every `pollMs` (default 2 s): rows with id > cursor, at most `batch` ids per poll (a flood of
//     webhook rows cannot make one poll slow), filtered to reason LIKE 'alert:%'. A PK range scan on
//     the timer: never on a request path.
//   • The cursor is persisted (notify_state), held below the oldest row whose message the notifier has
//     not delivered yet, so a restart re-reads exactly what was still owed. It is written when alert
//     rows were handed over or a delivery moved it, else at most once a minute (a busy trading day's
//     webhook rows do not cost an fsync every poll; re-scanning them after a restart is harmless).
//   • First boot ever: start at the newest row (old history is not blasted). A cursor past the newest
//     row (a restored older DB) re-anchors there.
//   • A row older than `maxLookbackMs` at catch-up is skipped and counted: ONE info message says how
//     many (they are in the dashboard's Activity log).

import type { Database } from "bun:sqlite";
import type { NotifyEvent } from "./notifier.ts";
import { readAuditCursor, writeAuditCursor } from "./store.ts";
import { getLogger, type Logger } from "../observability/logger.ts";

export interface AuditTailDeps {
  db: Database;
  notifier: { notify(ev: NotifyEvent): void; pendingMinAuditId(): number | null };
  pollMs: number;
  /** Rows older than this when read are not sent (default 6 h). */
  maxLookbackMs?: number;
  /** Max audit ids scanned per poll (default 2000). */
  batch?: number;
  now?: () => number;
  log?: Logger;
}

interface Row {
  id: number;
  ts: string;
  reason: string;
  payload: string | null;
  trace_id: string | null;
}

const REASON_RE = /^alert:(P1|P2):(.+)$/;

export class AuditTail {
  private cursor = 0;
  private persisted = -1;
  private persistedAt = -Infinity;
  private lastPendingMin: number | null = null;
  private timer: ReturnType<typeof setInterval> | null = null;
  private readonly batch: number;
  private readonly maxLookbackMs: number;
  private readonly now: () => number;
  private readonly log: Logger;

  constructor(private readonly deps: AuditTailDeps) {
    this.batch = Math.max(10, deps.batch ?? 2_000);
    this.maxLookbackMs = deps.maxLookbackMs ?? 6 * 3_600_000;
    this.now = deps.now ?? (() => Date.now());
    this.log = deps.log ?? getLogger();
  }

  private maxId(): number {
    return this.deps.db.query<{ m: number | null }, []>("SELECT MAX(id) AS m FROM audit_log").get()?.m ?? 0;
  }

  /** Anchor the cursor, catch up once, then poll every pollMs. */
  start(): void {
    const max = this.maxId();
    const saved = readAuditCursor(this.deps.db);
    this.cursor = saved === null || saved > max ? max : saved;
    this.persist(true);
    this.poll();
    if (this.timer) return;
    this.timer = setInterval(() => this.poll(), this.deps.pollMs);
    (this.timer as { unref?: () => void }).unref?.();
  }

  stop(): void {
    if (this.timer) clearInterval(this.timer);
    this.timer = null;
  }

  /** One pass over at most `batch` audit ids (the timer catches up over successive polls). Returns the events handed over. Never throws. */
  poll(): number {
    let handed = 0;
    let skipped = 0;
    try {
      const max = this.maxId();
      const upper = Math.min(max, this.cursor + this.batch);
      if (upper > this.cursor) {
        const rows = this.deps.db
          .query<Row, [number, number]>("SELECT id, ts, reason, payload, trace_id FROM audit_log WHERE id > ? AND id <= ? AND reason LIKE 'alert:%' ORDER BY id")
          .all(this.cursor, upper);
        const cutoff = this.now() - this.maxLookbackMs;
        for (const r of rows) {
          const m = REASON_RE.exec(r.reason);
          if (!m) continue;
          const atMs = Date.parse(r.ts);
          if (Number.isFinite(atMs) && atMs < cutoff) {
            skipped += 1;
            continue;
          }
          let payload: Record<string, unknown> = {};
          if (r.payload) {
            try {
              const parsed: unknown = JSON.parse(r.payload);
              if (parsed && typeof parsed === "object" && !Array.isArray(parsed)) payload = parsed as Record<string, unknown>;
            } catch {
              payload = {};
            }
          }
          this.deps.notifier.notify({
            level: m[1] as "P1" | "P2",
            kind: m[2]!,
            payload,
            at: Number.isFinite(atMs) ? new Date(atMs) : new Date(this.now()),
            traceId: r.trace_id,
            auditId: r.id,
          });
          handed += 1;
        }
        this.cursor = upper;
      }
      if (skipped > 0) {
        this.log.warn("notify_alerts_skipped", { count: skipped, olderThanH: Math.round(this.maxLookbackMs / 3_600_000) });
        this.deps.notifier.notify({
          level: "INFO",
          kind: "alerts_skipped",
          html: `<b>Catching up after a restart</b>\n${skipped} older alert${skipped === 1 ? " was" : "s were"} not sent (more than ${Math.round(this.maxLookbackMs / 3_600_000)} h old). They are in the dashboard Activity log.`,
        });
      }
      this.persist(handed > 0);
    } catch (e) {
      this.log.warn("notify_tail_error", { message: e instanceof Error ? e.message : String(e) });
    }
    return handed;
  }

  /**
   * Persist min(cursor, oldest undelivered − 1) when it moved AND it matters now (alert rows handed
   * over, or the undelivered set changed), else at most once a minute.
   */
  private persist(force: boolean): void {
    const pending = this.deps.notifier.pendingMinAuditId();
    const safe = pending === null ? this.cursor : Math.min(this.cursor, pending - 1);
    if (safe === this.persisted) return;
    const now = this.now();
    const due = force || pending !== this.lastPendingMin || now - this.persistedAt >= 60_000;
    this.lastPendingMin = pending;
    if (!due) return;
    writeAuditCursor(this.deps.db, safe);
    this.persisted = safe;
    this.persistedAt = now;
  }

  /** Current in-memory cursor (tests / stats). */
  position(): number {
    return this.cursor;
  }
}
