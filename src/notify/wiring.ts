// Wave 2 R4 — everything that tells Prince, started with ONE call from src/index.ts:
//   the Notifier (+ Telegram sender when configured), the audit tail (every `alert:*` row → the
//   notifier), the health monitor (inbox backlog age, capital at 09:10, the DB write probe), the
//   15:45 digest, and the Healthchecks.io pinger (when configured).
// With no TELEGRAM_* / HEALTHCHECKS_* set (tests, the sim — whose guard refuses those variables —
// and any box not yet configured) the monitor still writes its P1 audit rows for the dashboard;
// nothing is sent anywhere, and the audit tail does not run at all (nothing to send to). When
// Telegram is switched on later, the tail starts at the newest row (no history blast).

import type { Database } from "bun:sqlite";
import type { AlertingConfig, Instance } from "../config.ts";
import type { TradingCalendar } from "../util/calendar.ts";
import { getLogger, type Logger } from "../observability/logger.ts";
import { Notifier, type NotifyEvent, type NotifierStats } from "./notifier.ts";
import { TelegramSender } from "./telegram.ts";
import { AuditTail } from "./auditTail.ts";
import { dbDeliveredStore } from "./store.ts";
import { HealthMonitor } from "./monitor.ts";
import { buildDigest, DigestScheduler } from "./digest.ts";
import { HealthchecksPinger, type HealthchecksStats } from "./healthchecks.ts";
import type { HealthModel } from "./health.ts";
import { escapeHtml } from "./format.ts";

export interface AlertingDeps {
  cfg: AlertingConfig;
  instance: Instance;
  db: Database;
  health: HealthModel;
  now: () => Date;
  isTradingDay: (istDate: string) => boolean;
  calendar: TradingCalendar;
  /** AUTO_MINT_SESSION (the digest's checklist). */
  autoMint: boolean;
  /** AUTO_MINT_AT / NO_SESSION_ALERT_AT for the digest's checklist (defaults 08:45 / 09:10). */
  autoMintAt?: string;
  loginBy?: string;
  /** MCX M7 — the MCX day the capital page also covers (index.ts: mcxSessionWhenSupervised). */
  extraSession?: (istDate: string) => { open: string; close: string } | null;
  /** The P1 sink (an `alert:P1:<kind>` audit row + a log line). */
  p1: (kind: string, payload: Record<string, unknown>) => void;
  log?: Logger;
  /** Tests: a fetch for Telegram / Healthchecks (default: the global fetch). */
  fetch?: typeof fetch;
}

export interface Alerting {
  notifier: Notifier;
  /** Info: the worker started (silent message). */
  coreStarted(bootMs: number): void;
  /** A direct event (the crash hook when the audit row could not be written). */
  notifyDirect(ev: NotifyEvent): void;
  /** Stop the periodic work (monitor, digest, pinger) — the drain's first step. */
  stopBackground(): void;
  /** The drain's last word: one final tail poll, then a bounded flush; then everything stops. */
  flush(timeoutMs: number): Promise<boolean>;
  stats(): { notifier: NotifierStats; healthchecks: HealthchecksStats | null };
}

export function startAlerting(d: AlertingDeps): Alerting {
  const log = d.log ?? getLogger();
  const { cfg, db } = d;
  const sender = cfg.telegram
    ? new TelegramSender({ botToken: cfg.telegram.botToken, chatId: cfg.telegram.chatId, apiBase: cfg.telegram.apiBase, ...(d.fetch ? { fetch: d.fetch } : {}) })
    : null;
  const delivered = dbDeliveredStore(db);
  try {
    delivered.prune(Date.now() - 3 * 24 * 3_600_000);
  } catch {
    /* housekeeping only */
  }
  const notifier = new Notifier({
    sender,
    delivered,
    dedupeMs: cfg.dedupeMs,
    queueMax: cfg.queueMax,
    burst: cfg.burst,
    minIntervalMs: cfg.minIntervalMs,
    instance: d.instance,
    log,
    lookup: (id) =>
      db
        .query<{ symbol: string; tradingsymbol: string | null; mode: string | null }, [number]>("SELECT symbol, inst_tradingsymbol AS tradingsymbol, mode FROM positions WHERE id = ?")
        .get(id) ?? undefined,
  });
  const tail = sender ? new AuditTail({ db, notifier, pollMs: cfg.pollMs, log }) : null;
  tail?.start();
  const monitor = new HealthMonitor({
    health: d.health,
    db,
    now: d.now,
    alert: d.p1,
    notify: (ev) => notifier.notify(ev),
    isTradingDay: d.isTradingDay,
    capitalAlertAt: cfg.capitalAlertAt,
    dayEndAt: cfg.capitalAlertUntil,
    ...(d.extraSession ? { extraSession: d.extraSession } : {}),
    log,
  });
  monitor.start();
  const digest = new DigestScheduler({
    db,
    notifier: { notify: (ev) => notifier.notify(ev), enabled: () => sender !== null },
    now: d.now,
    isTradingDay: d.isTradingDay,
    digestAt: cfg.digestAt,
    build: (date) =>
      buildDigest(db, {
        date,
        calendar: d.calendar,
        autoMint: d.autoMint,
        instance: d.instance,
        capitalBy: cfg.capitalAlertAt,
        ...(d.loginBy ? { loginBy: d.loginBy } : {}),
        ...(d.autoMintAt ? { autoMintAt: d.autoMintAt } : {}),
      }),
  });
  digest.start();
  const pinger = cfg.healthchecks
    ? new HealthchecksPinger({
        pingUrl: cfg.healthchecks.pingUrl,
        intervalMs: cfg.healthchecks.intervalMs,
        heartbeat: () => d.health.heartbeat(),
        bootNote: `core boot · ${d.instance}`,
        log,
        ...(d.fetch ? { fetch: d.fetch } : {}),
      })
    : null;
  pinger?.start();
  for (const problem of cfg.problems) log.error("alerting_misconfigured", { problem });
  if (cfg.problems.length > 0) d.p1("alerting_misconfigured", { problems: cfg.problems.join("; ") });
  log.info("alerting_started", { telegram: sender !== null, healthchecks: pinger !== null, digestAt: cfg.digestAt });

  const stopBackground = (): void => {
    monitor.stop();
    digest.stop();
    pinger?.stop();
  };
  return {
    notifier,
    coreStarted(bootMs) {
      notifier.notify({
        level: "INFO",
        kind: "core_started",
        // R4 review nit — a crash loop must not send one per restart (persisted, so it holds across them).
        dedupeKey: "info|core_started",
        dedupeMs: 30 * 60_000,
        html: `<b>BasTrade core started</b> (${escapeHtml(d.instance)})\nReady in ${(bootMs / 1000).toFixed(1)} s. Alerts are being decided again.`,
      });
    },
    notifyDirect: (ev) => notifier.notify(ev),
    stopBackground,
    async flush(timeoutMs) {
      stopBackground();
      tail?.poll();
      const ok = await notifier.flush(timeoutMs);
      tail?.poll(); // persist the final cursor
      tail?.stop();
      notifier.stop();
      return ok;
    },
    stats: () => ({ notifier: notifier.stats(), healthchecks: pinger?.stats() ?? null }),
  };
}
