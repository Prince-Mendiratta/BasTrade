// Wave 2 R4 — the ONE notifier every alert goes through (audit 05 R10, §4.6).
//
// Sources: the audit tail (every `alert:P1|P2:<kind>` row, exactly as the emitters already write
// them — nothing about how they are written changes), the health monitor, the daily digest and the
// crash hook. `notify()` is SYNCHRONOUS and cheap (an array push); sending happens in this class's own
// queue, on timers, never on a request path. If Telegram is down nothing blocks or slows trading.
//
// Rules:
//   • P1: sent, loud. One message per dedupe key (kind | symbol | position) per window (10 min by
//     default; the day-level kinds once a day). A repeat while the message is still queued is merged
//     (×n); a repeat after it was sent is counted and reported on the next message of that key.
//   • P2: never sent on its own: the 15:45 digest lists the day's P2s (from the audit log).
//   • INFO: sent silently (core started, health recovered, the digest).
//   • Bursts: when more than `burst` messages are waiting, the non-urgent P1s collapse into ONE
//     summary. ACT BY HAND alerts are never collapsed.
//   • Rate cap: at most one message per `minIntervalMs` (Telegram allows about 1/s per chat).
//   • Retries: jittered exponential backoff (429's retry_after honoured); a configuration error
//     (bad token, blocked bot, unknown chat) waits `configErrorMs` and tries again; a parse error is
//     resent once as plain text.
//   • Bounded buffer (`queueMax`): the oldest non-ACT-BY-HAND message is dropped first; the next
//     delivered message says how many were dropped (they are all in the dashboard's Activity log).
//   • Delivered-at per key is persisted (DeliveredStore), so a restart neither re-sends a daily alert
//     nor forgets what it already said.

import { Backoff } from "../util/backoff.ts";
import { getLogger, type Logger } from "../observability/logger.ts";
import type { Instance } from "../config.ts";
import {
  dedupeKeyOf,
  dedupeWindowMs,
  dropNote,
  escapeHtml,
  formatAlert,
  formatSummary,
  htmlToPlain,
  neverFold,
  subjectOf,
  type PositionLookup,
} from "./format.ts";

export type SendOutcome =
  | { ok: true }
  | { ok: false; retry: true; why: string; afterMs?: number }
  | { ok: false; retry: false; why: string; parseError?: boolean; config?: boolean };

export interface Sender {
  send(msg: { text: string; html: boolean; silent: boolean }): Promise<SendOutcome>;
}

export type NotifyLevel = "P1" | "P2" | "INFO";

export interface NotifyEvent {
  level: NotifyLevel;
  kind: string;
  payload?: Record<string, unknown> | undefined;
  /** When it happened (default: now). */
  at?: Date;
  traceId?: string | null;
  /** The audit_log row it came from (the tail's restart cursor; shown as #id). */
  auditId?: number;
  /** INFO only: the message body, HTML, already escaped. */
  html?: string;
  /** Override the dedupe key / window (the digest: one per day). */
  dedupeKey?: string;
  dedupeMs?: number;
}

/** Persisted delivered-at per dedupe key (src/notify/store.ts: the notify_sent table). */
export interface DeliveredStore {
  load(): Map<string, number>;
  save(key: string, atMs: number): void;
}

export interface NotifierDeps {
  /** null = alerting off (events are counted, nothing is sent). */
  sender: Sender | null;
  /** Wall clock for the dedupe windows (ms). Rate cap / backoff use performance.now(). */
  now?: () => number;
  dedupeMs?: number;
  queueMax?: number;
  burst?: number;
  minIntervalMs?: number;
  retry?: { baseMs?: number; capMs?: number; configErrorMs?: number; random?: () => number };
  delivered?: DeliveredStore;
  /** positionId → symbol / contract / lane, for the message's subject line (DB read, off the hot path). */
  lookup?: PositionLookup;
  instance?: Instance;
  log?: Logger;
}

export interface NotifierStats {
  enabled: boolean;
  state: "off" | "ok" | "retrying" | "misconfigured";
  pending: number;
  sent: number;
  failed: number;
  suppressed: number;
  dropped: number;
  /** Events that could not be sent because alerting is off. */
  unsent: number;
  p2: number;
  lastError: string | null;
  lastSentAt: string | null;
}

interface Pending {
  key: string;
  ev: NotifyEvent;
  count: number;
  /** ACT BY HAND, or the morning ritual (no_session, capital_not_confirmed): never folded, dropped last. */
  actByHand: boolean;
  minAuditId: number | null;
  /** Resend as plain text (after a parse error). */
  plain: boolean;
  /** A collapsed burst: the messages it stands for. */
  summary: Pending[] | null;
}

const minId = (a: number | null, b: number | null | undefined): number | null => (b === undefined || b === null ? a : a === null ? b : Math.min(a, b));
const STORE_MAX_AGE_MS = 2 * 24 * 3_600_000;
/**
 * R4 review LOW-2 — windows compare EVENT times (the delivered message's event vs the new one), with
 * this much slack, so an emitter that re-raises every 10 min is not half-dropped by a slow delivery.
 */
const WINDOW_SLACK_MS = 30_000;

export class Notifier {
  private readonly sender: Sender | null;
  private readonly now: () => number;
  private readonly dedupeMs: number;
  private readonly queueMax: number;
  private readonly burst: number;
  private readonly minIntervalMs: number;
  private readonly configErrorMs: number;
  private readonly backoff: Backoff;
  private readonly instance: Instance;
  private readonly log: Logger;
  private queue: Pending[] = [];
  private readonly lastSent = new Map<string, number>();
  private readonly suppressedBy = new Map<string, number>();
  private timer: ReturnType<typeof setTimeout> | null = null;
  private sending = false;
  /** The message whose send is awaiting Telegram (never collapsed or dropped meanwhile). */
  private inflight: Pending | null = null;
  private stopped = false;
  private lastSendPerf = -Infinity;
  private retryAtPerf = -Infinity;
  private dropsToReport = 0;
  private seq = 0;
  private readonly s: NotifierStats;

  constructor(private readonly deps: NotifierDeps) {
    this.sender = deps.sender;
    this.now = deps.now ?? (() => Date.now());
    this.dedupeMs = deps.dedupeMs ?? 10 * 60_000;
    this.queueMax = Math.max(1, deps.queueMax ?? 200);
    this.burst = Math.max(1, deps.burst ?? 5);
    this.minIntervalMs = Math.max(0, deps.minIntervalMs ?? 1_100);
    this.configErrorMs = deps.retry?.configErrorMs ?? 5 * 60_000;
    this.backoff = new Backoff({ baseMs: deps.retry?.baseMs ?? 1_000, capMs: deps.retry?.capMs ?? 60_000, ...(deps.retry?.random ? { random: deps.retry.random } : {}) });
    this.instance = deps.instance ?? "prod";
    this.log = deps.log ?? getLogger();
    this.s = { enabled: this.sender !== null, state: this.sender ? "ok" : "off", pending: 0, sent: 0, failed: 0, suppressed: 0, dropped: 0, unsent: 0, p2: 0, lastError: null, lastSentAt: null };
    try {
      const cutoff = this.now() - STORE_MAX_AGE_MS;
      for (const [k, at] of deps.delivered?.load() ?? []) if (at >= cutoff) this.lastSent.set(k, at);
    } catch (e) {
      this.log.warn("notify_store_load_failed", { message: e instanceof Error ? e.message : String(e) });
    }
  }

  /** Hand an event to the notifier. Synchronous, O(queue) at worst, never throws. */
  notify(ev: NotifyEvent): void {
    try {
      this.accept(ev);
    } catch (e) {
      this.log.warn("notify_accept_failed", { kind: String(ev?.kind ?? ""), message: e instanceof Error ? e.message : String(e) });
    }
  }

  private accept(ev: NotifyEvent): void {
    if (ev.level === "P2") {
      this.s.p2 += 1;
      return;
    }
    if (!this.sender || this.stopped) {
      this.s.unsent += 1;
      return;
    }
    const kind = typeof ev.kind === "string" ? ev.kind : String(ev.kind);
    const payload = ev.payload && typeof ev.payload === "object" ? ev.payload : {};
    const at = ev.at ?? new Date(this.now());
    const key = ev.dedupeKey ?? (ev.level === "INFO" ? `info|${kind}|${++this.seq}` : dedupeKeyOf(kind, payload, at));
    // Still waiting to be sent: merge (×n).
    for (const p of this.queue) {
      const hit = p.key === key ? p : p.summary?.find((q) => q.key === key);
      if (hit) {
        hit.count += 1;
        hit.minAuditId = minId(hit.minAuditId, ev.auditId);
        if (p !== hit) p.minAuditId = minId(p.minAuditId, ev.auditId);
        return;
      }
    }
    // Sent recently (by event time): count it, report it on the next message of this key.
    const last = this.lastSent.get(key);
    const windowMs = ev.dedupeMs ?? dedupeWindowMs(kind, this.dedupeMs);
    if (last !== undefined && at.getTime() - last < windowMs - WINDOW_SLACK_MS) {
      this.suppressedBy.set(key, (this.suppressedBy.get(key) ?? 0) + 1);
      this.s.suppressed += 1;
      return;
    }
    const item: Pending = {
      key,
      ev: { ...ev, kind, payload, at },
      count: 1,
      actByHand: ev.level === "P1" && neverFold(kind),
      minAuditId: ev.auditId ?? null,
      plain: false,
      summary: null,
    };
    if (this.queue.length >= this.queueMax) {
      this.collapse(); // a burst folds into one summary before anything is dropped
      if (this.queue.length >= this.queueMax) this.dropOne();
    }
    this.queue.push(item);
    this.schedule(0);
  }

  /** The bound: drop the oldest message that is not ACT BY HAND (else the oldest); never the one in flight. */
  private dropOne(): void {
    let i = this.queue.findIndex((p) => !p.actByHand && p !== this.inflight);
    if (i < 0) i = this.queue.findIndex((p) => p !== this.inflight);
    if (i < 0) return;
    const [gone] = this.queue.splice(i, 1);
    const n = gone ? (gone.summary ? gone.summary.reduce((a, q) => a + q.count, 0) : gone.count) : 0;
    this.s.dropped += n;
    this.dropsToReport += n;
  }

  private schedule(ms: number): void {
    if (this.stopped) return;
    if (this.timer) clearTimeout(this.timer);
    this.timer = setTimeout(() => {
      this.timer = null;
      void this.pump();
    }, Math.max(0, ms));
    (this.timer as { unref?: () => void }).unref?.();
  }

  /**
   * Collapse a burst: ACT BY HAND first (one by one), then ONE summary, then the INFO messages. The
   * message being sent right now is left alone (it must not also appear in the summary).
   */
  private collapse(): void {
    if (this.queue.length <= this.burst) return;
    const keep: Pending[] = [];
    const hand: Pending[] = [];
    const rest: Pending[] = [];
    const info: Pending[] = [];
    for (const p of this.queue) (p === this.inflight ? keep : p.actByHand ? hand : p.ev.level === "INFO" ? info : rest).push(p);
    if (rest.length < 2) return;
    const items = rest.flatMap((p) => p.summary ?? [p]);
    const existing = rest.find((p) => p.summary !== null);
    const summary: Pending = existing ?? { key: `summary|${++this.seq}`, ev: { level: "P1", kind: "burst", at: new Date(this.now()) }, count: 1, actByHand: false, minAuditId: null, plain: false, summary: [] };
    summary.summary = items;
    summary.minAuditId = items.reduce<number | null>((m, q) => minId(m, q.minAuditId), null);
    this.queue = [...keep, ...hand, summary, ...info];
  }

  private render(p: Pending): { text: string; html: boolean; silent: boolean } {
    let html: string;
    try {
      if (p.summary) {
        html = formatSummary(
          p.summary.map((q) => ({ kind: q.ev.kind, subject: subjectOf(q.ev.payload, this.deps.lookup), count: q.count, level: q.ev.level === "P2" ? "P2" : "P1" })),
          { instance: this.instance, at: p.ev.at ?? new Date(this.now()) },
        );
      } else if (p.ev.level === "INFO") {
        html = `${this.instance === "prod" ? "" : `[${this.instance}] `}${p.ev.html ?? escapeHtml(p.ev.kind)}`;
      } else {
        html = formatAlert(
          { level: "P1", kind: p.ev.kind, payload: p.ev.payload, at: p.ev.at, auditId: p.ev.auditId, traceId: p.ev.traceId ?? null },
          { subject: subjectOf(p.ev.payload, this.deps.lookup), instance: this.instance, count: p.count, repeated: this.suppressedBy.get(p.key) ?? 0 },
        ).html;
      }
    } catch {
      html = `<b>BasTrade ${escapeHtml(p.ev.level)}</b>\n${escapeHtml(p.ev.kind)}`;
    }
    if (this.dropsToReport > 0) html += `\n${escapeHtml(dropNote(this.dropsToReport))}`;
    return { text: p.plain ? htmlToPlain(html) : html, html: !p.plain, silent: p.ev.level === "INFO" };
  }

  private async pump(): Promise<void> {
    if (this.sending || this.stopped || !this.sender || this.queue.length === 0) return;
    const nowPerf = performance.now();
    const wait = Math.max(this.lastSendPerf + this.minIntervalMs, this.retryAtPerf) - nowPerf;
    if (wait > 0) {
      this.schedule(wait);
      return;
    }
    this.collapse();
    const head = this.queue[0]!;
    const msg = this.render(head);
    const reportedDrops = this.dropsToReport;
    this.sending = true;
    this.inflight = head;
    let out: SendOutcome;
    try {
      out = await this.sender.send(msg);
    } catch (e) {
      out = { ok: false, retry: true, why: e instanceof Error ? e.message : String(e) };
    } finally {
      this.sending = false;
      this.inflight = null;
    }
    this.lastSendPerf = performance.now();
    if (this.stopped) return;
    if (out.ok) {
      this.queue = this.queue.filter((p) => p !== head);
      const at = this.now();
      // The window is anchored on each delivered message's EVENT time (LOW-2).
      for (const q of head.summary ?? [head]) this.markDelivered(q.key, (q.ev.at ?? new Date(at)).getTime());
      this.dropsToReport = Math.max(0, this.dropsToReport - reportedDrops);
      this.s.sent += 1;
      this.s.lastSentAt = new Date(at).toISOString();
      if (this.s.state !== "ok") this.log.info("notify_recovered", { after: this.s.lastError });
      this.s.state = "ok";
      this.backoff.reset();
      this.retryAtPerf = -Infinity;
    } else {
      this.s.failed += 1;
      this.s.lastError = out.why;
      if (out.retry) {
        const delay = Math.max(out.afterMs ?? 0, this.backoff.next());
        this.retryAtPerf = this.lastSendPerf + delay;
        if (this.s.state !== "retrying" || this.backoff.attempts % 20 === 0) this.log.warn("notify_send_failed", { why: out.why, attempts: this.backoff.attempts, retryInMs: delay, pending: this.queue.length });
        this.s.state = "retrying";
      } else if (out.parseError && !head.plain) {
        head.plain = true; // resend at once as plain text
        this.log.warn("notify_parse_error", { why: out.why, kind: head.ev.kind });
      } else if (out.config) {
        if (this.s.state !== "misconfigured") this.log.error("notify_telegram_config_error", { why: out.why, retryInMs: this.configErrorMs });
        this.s.state = "misconfigured";
        this.retryAtPerf = this.lastSendPerf + this.configErrorMs;
      } else {
        this.queue = this.queue.filter((p) => p !== head);
        this.log.error("notify_message_dropped", { why: out.why, kind: head.ev.kind });
      }
    }
    this.s.pending = this.queue.length;
    if (this.queue.length > 0) this.schedule(0);
  }

  private markDelivered(key: string, at: number): void {
    this.lastSent.set(key, at);
    this.suppressedBy.delete(key);
    try {
      this.deps.delivered?.save(key, at);
    } catch (e) {
      this.log.warn("notify_store_save_failed", { message: e instanceof Error ? e.message : String(e) });
    }
    if (this.lastSent.size > 2_000) {
      const cutoff = at - STORE_MAX_AGE_MS;
      for (const [k, t] of this.lastSent) if (t < cutoff) this.lastSent.delete(k);
    }
  }

  /** The oldest audit row not yet delivered (null when nothing from the audit log is waiting). */
  pendingMinAuditId(): number | null {
    return this.queue.reduce<number | null>((m, p) => minId(m, p.minAuditId), null);
  }

  stats(): NotifierStats {
    return { ...this.s, pending: this.queue.length };
  }

  /** Try to deliver everything queued, within `timeoutMs` (the drain). True when nothing is left. */
  async flush(timeoutMs: number): Promise<boolean> {
    if (!this.sender) return true;
    const deadline = performance.now() + Math.max(0, timeoutMs);
    while (this.queue.length > 0 || this.sending) {
      if (this.stopped || performance.now() >= deadline) return this.queue.length === 0;
      if (!this.sending && !this.timer) this.schedule(0);
      await Bun.sleep(5);
    }
    return true;
  }

  stop(): void {
    this.stopped = true;
    if (this.timer) clearTimeout(this.timer);
    this.timer = null;
  }
}
