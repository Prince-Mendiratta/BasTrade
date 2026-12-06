// Wave 2 R4 — the health monitor: the pages no existing emitter raises (audit 05 §4.6, R2 review).
//
//   • inbox_backlog_stale (P1): the oldest 'received' row older than INBOX_BACKLOG_ALERT_S (the
//     worker is not draining it) or the oldest 'processing' row older than INBOX_PROCESSING_ALERT_S.
//     Once per episode, re-raised every `realertMs` while it lasts; a silent "resolved" when it clears.
//   • capital_not_confirmed (P1): on a trading day from CAPITAL_ALERT_AT (09:10 IST) until the close,
//     with an enabled symbol and today's capital not confirmed. Once a day.
//   • supervisor_stale (P1): in market hours with a session, no good supervisor pass for longer than
//     SUPERVISOR_STALE_S (a failing OR hung pass — which also stops the square-off and the exit
//     watchdog, both run inside the supervisor tick). Once per episode, re-paged every realertMs, a
//     silent "running again" when it recovers (R4 review HIGH-1).
//   • db_unwritable (P1, DIRECT to the notifier — no audit row can be written): the write probe (at
//     most once a minute: one tiny fsync) fails. A "writable again" message when it recovers.
//
// The P1s go through the same `alert` sink as every other P1 (an `alert:P1:<kind>` audit row + a log
// line), so the dashboard shows them and the audit tail sends them. Runs on its own timer (15 s).

import type { Database } from "bun:sqlite";
import type { HealthModel } from "./health.ts";
import type { NotifyEvent } from "./notifier.ts";
import { hhmmMinutes, istDate, istMinutes, parseHhmm } from "../util/calendar.ts";

/** MCX M7 — on an MCX day the capital page is due from the MCX open + 10 min (09:10's analogue). */
const EXTRA_CAPITAL_AFTER_OPEN_MIN = 10;
import { getLogger, type Logger } from "../observability/logger.ts";
import { capitalConfirmationOwed } from "../execution/standingCapital.ts";

export interface HealthMonitorDeps {
  health: HealthModel;
  db: Database;
  now: () => Date;
  /** The P1 sink (index.ts: an `alert:P1:<kind>` audit row + an error log line). */
  alert: (kind: string, payload: Record<string, unknown>) => void;
  /** Direct to the notifier (info messages, and the P1 that cannot be audited). */
  notify: (ev: NotifyEvent) => void;
  isTradingDay: (istDate: string) => boolean;
  capitalAlertAt: string;
  /** No capital page at or after this IST time (default 15:30; config CAPITAL_ALERT_UNTIL). */
  dayEndAt?: string;
  /**
   * MCX M7 — another market's session on IST `date` that also needs today's capital (index.ts: MCX's first
   * open / last close while MCX is supervised). An NSE day then pages until the later close; an MCX-only
   * day (an NSE holiday with an MCX evening session) from the MCX open + 10 min. A throw counts as none.
   */
  extraSession?: (isoDate: string) => { open: string; close: string } | null;
  realertMs?: number;
  intervalMs?: number;
  /** The DB write probe's period while healthy (default 60 s). */
  probeEveryMs?: number;
  log?: Logger;
}

export class HealthMonitor {
  private timer: ReturnType<typeof setInterval> | null = null;
  private backlogSince: number | null = null;
  private backlogLastPage = 0;
  private dbBad = false;
  private capitalPagedFor: string | null = null;
  private lastProbeAt: number | null = null;
  private supStaleSince: number | null = null;
  private supLastPage = 0;
  private readonly realertMs: number;
  private readonly capitalAt: number;
  private readonly dayEnd: number;
  private readonly log: Logger;

  constructor(private readonly deps: HealthMonitorDeps) {
    this.realertMs = deps.realertMs ?? 10 * 60_000;
    this.capitalAt = parseHhmm(deps.capitalAlertAt);
    this.dayEnd = parseHhmm(deps.dayEndAt ?? "15:30");
    this.log = deps.log ?? getLogger();
  }

  start(): void {
    if (this.timer) return;
    this.tick();
    this.timer = setInterval(() => this.tick(), this.deps.intervalMs ?? 15_000);
    (this.timer as { unref?: () => void }).unref?.();
  }

  stop(): void {
    if (this.timer) clearInterval(this.timer);
    this.timer = null;
  }

  /** One pass. Never throws. */
  tick(): void {
    for (const step of [() => this.dbProbe(), () => this.backlog(), () => this.capital(), () => this.supervisor()]) {
      try {
        step();
      } catch (e) {
        this.log.warn("health_monitor_error", { message: e instanceof Error ? e.message : String(e) });
      }
    }
  }

  private dbProbe(): void {
    const nowMs = this.deps.now().getTime();
    // Once a minute while healthy; every tick while failing (to notice the recovery quickly).
    if (!this.dbBad && this.lastProbeAt !== null && nowMs - this.lastProbeAt < (this.deps.probeEveryMs ?? 60_000)) return;
    this.lastProbeAt = nowMs;
    const ok = this.deps.health.writeProbe();
    if (!ok && !this.dbBad) {
      this.dbBad = true;
      this.log.error("db_unwritable", {});
      this.deps.notify({ level: "P1", kind: "db_unwritable", payload: {} });
    } else if (ok && this.dbBad) {
      this.dbBad = false;
      this.log.info("db_writable_again", {});
      this.deps.notify({ level: "INFO", kind: "db_writable_again", html: "<b>Database writable again</b>\nThe core's database is taking writes again." });
    }
  }

  private backlog(): void {
    const t = this.deps.health.inbox();
    const th = this.deps.health.thresholds();
    const nowMs = this.deps.now().getTime();
    const stale = (t.oldestReceivedS !== null && t.oldestReceivedS * 1000 > th.backlogAlertMs) || (t.oldestProcessingS !== null && t.oldestProcessingS * 1000 > th.processingAlertMs);
    if (stale) {
      const first = this.backlogSince === null;
      if (first) this.backlogSince = nowMs;
      if (first || nowMs - this.backlogLastPage >= this.realertMs) {
        this.backlogLastPage = nowMs;
        this.deps.alert("inbox_backlog_stale", {
          received: t.received,
          processing: t.processing,
          oldestReceivedS: t.oldestReceivedS,
          oldestProcessingS: t.oldestProcessingS,
          sinceS: Math.round((nowMs - this.backlogSince!) / 1000),
        });
      }
    } else if (this.backlogSince !== null) {
      const lastedS = Math.round((nowMs - this.backlogSince) / 1000);
      this.backlogSince = null;
      this.log.info("inbox_backlog_resolved", { lastedS });
      this.deps.notify({ level: "INFO", kind: "inbox_backlog_resolved", html: `<b>Alert backlog cleared</b>\nThe alert inbox is moving again (it was stuck for about ${Math.max(1, Math.round(lastedS / 60))} min).` });
    }
  }

  private supervisor(): void {
    const h = this.deps.health;
    const nowMs = this.deps.now().getTime();
    const s = h.supervisorStale();
    const stale = s.stale && h.marketHoursNow() && h.sessionValidToday();
    if (stale) {
      const first = this.supStaleSince === null;
      if (first) this.supStaleSince = nowMs;
      if (first || nowMs - this.supLastPage >= this.realertMs) {
        this.supLastPage = nowMs;
        this.deps.alert("supervisor_stale", { ageS: s.ageS, lastOkAt: s.lastOkAt, runningS: s.runningS });
      }
    } else if (this.supStaleSince !== null && !s.stale) {
      this.supStaleSince = null;
      this.log.info("supervisor_resolved", {});
      this.deps.notify({ level: "INFO", kind: "supervisor_resolved", html: "<b>Position checks running again</b>\nThe supervisor (and with it the square-off and the exit watchdog) is passing again." });
    }
  }

  /** The day's capital-page window (IST minutes), or null. NSE alone: exactly [capitalAt, dayEnd). */
  private capitalWindow(date: string): { from: number; until: number } | null {
    const nse = this.deps.isTradingDay(date);
    let extra: { open: string; close: string } | null = null;
    try {
      extra = this.deps.extraSession?.(date) ?? null;
    } catch {
      extra = null;
    }
    const open = extra ? hhmmMinutes(extra.open) : null;
    const close = extra ? hhmmMinutes(extra.close) : null;
    if (open === null || close === null) return nse ? { from: this.capitalAt, until: this.dayEnd } : null;
    const from = open + EXTRA_CAPITAL_AFTER_OPEN_MIN;
    return nse ? { from: Math.min(this.capitalAt, from), until: Math.max(this.dayEnd, close) } : { from, until: close };
  }

  private capital(): void {
    const now = this.deps.now();
    const date = istDate(now);
    if (this.capitalPagedFor === date) return;
    const minute = istMinutes(now);
    const w = this.capitalWindow(date);
    if (!w || minute < w.from || minute >= w.until) return;
    const enabled = this.deps.db.query<{ n: number }, []>("SELECT COUNT(*) AS n FROM symbols WHERE enabled = 1").get()?.n ?? 0;
    if (enabled === 0) return;
    const day = this.deps.db.query<{ capital_confirmed: number }, [string]>("SELECT capital_confirmed FROM day_state WHERE date = ?").get(date);
    // Simple-UX — paper confirms itself from the saved paper capital: no page when only paper trades.
    if (!capitalConfirmationOwed(this.deps.db, day?.capital_confirmed === 1)) return;
    this.capitalPagedFor = date;
    this.deps.alert("capital_not_confirmed", { date, enabledSymbols: enabled });
  }
}
