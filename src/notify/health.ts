// Wave 2 R4 — the health model behind /health/live, /health/ready, the Healthchecks.io pinger and
// the health monitor (audit 05 R10, §4.6; the R2 review's monitoring notes).
//
//   /health        UNCHANGED (src/server/webhook.ts): always 200 so a proxy keeps routing /webhook
//                  during the listen-first boot; `ready` = the worker has started once.
//   /health/live   PUBLIC, liveness only: the process answers, the DB reads, and the monitor's last
//                  write probe succeeded. 200 {ok:true} / 503 {ok:false}. No details.
//   /health/ready  LOOPBACK ONLY (a loopback peer with no proxy headers: Caddy always adds
//                  X-Forwarded-For) or a dashboard session. The rich report; `ready` REFLECTS REALITY
//                  and flips back to false:
//                    draining · worker_not_started · inbox_backlog (oldest 'received' row too old: the
//                    worker wedged) · inbox_processing_stuck · db_unreadable / db_unwritable ·
//                    in market hours: no_session (none today) · feed_stale (newest tick too old, after
//                    a grace from the open, when anything is subscribed).
//                  200 when ready, 503 when not. Scrip-master age, calendar coverage, order updates and
//                  the margin cache are reported as `warnings` (each already pages on its own).
//   heartbeat()    what Healthchecks.io hears: market hours → the full readiness; outside → liveness
//                  only; during a drain → no ping at all (a planned restart must not page).
//
// Everything is read from memory or one indexed inbox query; nothing here is on the webhook path.

import type { Database } from "bun:sqlite";
import type { App } from "../server/webhook.ts";
import { isAuthenticated, type AuthConfig } from "../server/auth.ts";

export interface FeedsView {
  ltpState: string;
  /** Age of the newest tick across all subscriptions (null: none yet). */
  newestTickAgeMs: number | null;
  subscriptions: number;
  orderUpdates: string;
  /** Symbols the feed should be watching (enabled symbols); absent = unknown (no feed_down check). */
  expected?: number;
}

export interface HealthThresholds {
  backlogAlertMs: number;
  processingAlertMs: number;
  feedFreshMs: number;
  /** No feed-freshness check until this long after the open (default 2 min). */
  feedGraceMs?: number;
  /** In market hours (with a session), no good supervisor pass for this long → supervisor_stale (default 60 s). */
  supervisorStaleMs?: number;
  /**
   * R4 review round 2 L3 — a pass IN PROGRESS is not stale until it has run this long (default 10 min:
   * a 15:00 square-off round waits on cancel proofs and re-places up to the deadline).
   */
  supervisorPassMaxMs?: number;
  /** L1 — while the worker has not started this soon after boot, Healthchecks gets no ping (boot_not_ready covers it). */
  bootGraceMs?: number;
}

export interface HealthDeps {
  db: Database;
  now: () => Date;
  worker: { isStarted(): boolean; inFlight(): number };
  inMarketHours: (now: Date) => boolean;
  /** Today's market open (epoch ms), null on a non-trading day. Absent: no grace. */
  marketOpenAt?: (nowMs: number) => number | null;
  session: () => { validToday: boolean; state: string };
  feeds?: () => FeedsView;
  calendarCoverage?: (today: string) => { completeUntil: string; daysLeft: number } | null;
  margins?: () => unknown;
  /**
   * R4 review HIGH-1 — epoch ms of the last GOOD supervisor pass (metrics.markReconciled), null = none
   * since boot (counted from the model's creation). Absent = no supervisor check.
   */
  supervisorLastOkAt?: () => number | null;
  /**
   * R4 review round 2 F2 — when TODAY's session became valid (epoch ms), null without one. A manual
   * login mid-morning must not page supervisor_stale before the first pass can have run.
   */
  sessionValidSince?: () => number | null;
  /** The process start (epoch ms); default: when the model was created (wireApp, at boot). */
  startedAt?: number;
  thresholds: HealthThresholds;
}

export interface InboxView {
  received: number;
  processing: number;
  oldestReceivedS: number | null;
  oldestProcessingS: number | null;
}

export interface ReadyReport {
  ready: boolean;
  reasons: string[];
  warnings: string[];
  marketHours: boolean;
  checks: Record<string, unknown>;
}

export interface Heartbeat {
  healthy: boolean;
  reasons: string[];
  /** Send nothing (a drain). */
  skip: boolean;
  marketHours: boolean;
}

const IST_OFFSET_MS = 5.5 * 60 * 60 * 1000;
const istDate = (d: Date): string => new Date(d.getTime() + IST_OFFSET_MS).toISOString().slice(0, 10);

export class HealthModel {
  private draining: () => boolean = () => false;
  private scripMaster: () => { asOf: string | null; ageH?: number | null; stale?: boolean } | null = () => null;
  private supervisorRunningSince: () => number | null = () => null;
  private lastWriteOk: boolean | null = null;
  private lastWriteAt: string | null = null;
  private readonly createdAt: number;

  constructor(private readonly deps: HealthDeps) {
    this.createdAt = deps.startedAt ?? deps.now().getTime();
  }

  /** Is it market hours now (the core's trading window)? */
  marketHoursNow(): boolean {
    return safe(() => this.deps.inMarketHours(this.deps.now()), false);
  }

  sessionValidToday(): boolean {
    return safe(() => this.deps.session().validToday, false);
  }

  /** index.ts: when the in-flight supervisor pass started (null while idle). */
  setSupervisorRunningSince(fn: () => number | null): void {
    this.supervisorRunningSince = fn;
  }

  /**
   * How old the last good supervisor pass is, and whether the supervisor is stale: no good pass for
   * longer than the threshold AND no pass in flight that started within it. A slow pass that is still
   * progressing is not stale; one running past the threshold is hung; idle with no good pass is
   * failing or stopped (supervisor_failing pages the failures too).
   */
  supervisorStale(): { stale: boolean; ageS: number | null; lastOkAt: string | null; runningS: number | null } {
    if (!this.deps.supervisorLastOkAt) return { stale: false, ageS: null, lastOkAt: null, runningS: null };
    const nowMs = this.deps.now().getTime();
    const staleMs = this.deps.thresholds.supervisorStaleMs ?? 60_000;
    const passMaxMs = this.deps.thresholds.supervisorPassMaxMs ?? 10 * 60_000;
    const last = safe<number | null>(() => this.deps.supervisorLastOkAt!(), null);
    // F2 — the age counts from the LATEST of: the last good pass, when today's session became valid,
    // today's open, and the process start (a pass could not have run before any of them).
    const sessionSince = this.deps.sessionValidSince ? safe<number | null>(() => this.deps.sessionValidSince!(), null) : null;
    const openAt = this.deps.marketOpenAt ? safe<number | null>(() => this.deps.marketOpenAt!(nowMs), null) : null;
    const base = Math.max(last ?? 0, sessionSince ?? 0, openAt ?? 0, this.createdAt);
    const ageMs = nowMs - base;
    const running = safe<number | null>(() => this.supervisorRunningSince(), null);
    const runningMs = running === null ? null : nowMs - running;
    // L3 — a pass in progress is progressing until it has run passMaxMs; then it is hung.
    const stale = ageMs > staleMs && (runningMs === null || runningMs > passMaxMs);
    return { stale, ageS: Math.round(ageMs / 1000), lastOkAt: last === null ? null : new Date(last).toISOString(), runningS: runningMs === null ? null : Math.round(runningMs / 1000) };
  }

  /** index.ts: the drain flag (set the moment SIGTERM / a fatal boot begins the drain). */
  setDraining(fn: () => boolean): void {
    this.draining = fn;
  }

  /** index.ts: the scrip master's freshness (it lives with the refresher). */
  setScripMaster(fn: () => { asOf: string | null; ageH?: number | null; stale?: boolean } | null): void {
    this.scripMaster = fn;
  }

  thresholds(): HealthThresholds {
    return this.deps.thresholds;
  }

  isDraining(): boolean {
    try {
      return this.draining();
    } catch {
      return false;
    }
  }

  /** The open inbox (one query on the partial index idx_alert_inbox_open). */
  inbox(): InboxView {
    const rows = this.deps.db
      .query<{ state: string; n: number; oldest: string | null }, []>(
        "SELECT state, COUNT(*) AS n, MIN(received_at) AS oldest FROM alert_inbox WHERE state IN ('received', 'processing') GROUP BY state",
      )
      .all();
    const nowMs = this.deps.now().getTime();
    const age = (iso: string | null | undefined): number | null => {
      const t = iso ? Date.parse(iso) : NaN;
      return Number.isFinite(t) ? Math.max(0, Math.round((nowMs - t) / 1000)) : null;
    };
    const r = rows.find((x) => x.state === "received");
    const p = rows.find((x) => x.state === "processing");
    return { received: r?.n ?? 0, processing: p?.n ?? 0, oldestReceivedS: age(r?.oldest), oldestProcessingS: age(p?.oldest) };
  }

  /** The monitor's periodic write probe (one tiny UPSERT). Records the result for live(). */
  writeProbe(): boolean {
    const at = new Date().toISOString();
    try {
      this.deps.db.query("INSERT INTO health_probe (id, at) VALUES (1, ?) ON CONFLICT(id) DO UPDATE SET at = excluded.at").run(at);
      this.lastWriteOk = true;
      this.lastWriteAt = at;
    } catch {
      this.lastWriteOk = false;
    }
    return this.lastWriteOk;
  }

  private dbReadable(): boolean {
    try {
      this.deps.db.query("SELECT 1").get();
      return true;
    } catch {
      return false;
    }
  }

  live(): { ok: boolean; dbRead: boolean; dbWrite: boolean | null } {
    const dbRead = this.dbReadable();
    return { ok: dbRead && this.lastWriteOk !== false, dbRead, dbWrite: this.lastWriteOk };
  }

  ready(): ReadyReport {
    const now = this.deps.now();
    const reasons: string[] = [];
    const warnings: string[] = [];
    const t = this.deps.thresholds;
    const draining = this.isDraining();
    if (draining) reasons.push("draining");
    const started = this.deps.worker.isStarted();
    if (!started) reasons.push("worker_not_started");
    let inbox: InboxView | null = null;
    try {
      inbox = this.inbox();
      if (inbox.oldestReceivedS !== null && inbox.oldestReceivedS * 1000 > t.backlogAlertMs) reasons.push("inbox_backlog");
      if (inbox.oldestProcessingS !== null && inbox.oldestProcessingS * 1000 > t.processingAlertMs) reasons.push("inbox_processing_stuck");
    } catch {
      /* reported through the DB checks below */
    }
    const live = this.live();
    if (!live.dbRead) reasons.push("db_unreadable");
    else if (live.dbWrite === false) reasons.push("db_unwritable");
    const marketHours = safe(() => this.deps.inMarketHours(now), false);
    const session = safe(() => this.deps.session(), { validToday: false, state: "unknown" });
    const feeds = this.deps.feeds ? safe<FeedsView | null>(() => this.deps.feeds!(), null) : null;
    const supervisor = this.supervisorStale();
    if (marketHours) {
      if (!session.validToday) reasons.push("no_session");
      const openAt = this.deps.marketOpenAt ? safe<number | null>(() => this.deps.marketOpenAt!(now.getTime()), null) : null;
      const pastGrace = openAt === null || now.getTime() >= openAt + (t.feedGraceMs ?? 120_000);
      const tickOld = feeds !== null && (feeds.newestTickAgeMs === null || feeds.newestTickAgeMs > t.feedFreshMs);
      if (feeds && session.validToday && pastGrace && (feeds.expected ?? 0) > 0 && feeds.ltpState !== "open" && tickOld) {
        reasons.push("feed_down"); // R4 review LOW-3: never connected, or down, with no fresh tick
      } else if (feeds && feeds.subscriptions > 0 && pastGrace && tickOld) reasons.push("feed_stale");
      if (feeds && feeds.orderUpdates !== "open" && feeds.orderUpdates !== "poller") warnings.push("order_updates_down");
      // R4 review HIGH-1 — a failing / hung supervisor pass also stops the square-off and the exit watchdog.
      if (session.validToday && supervisor.stale) reasons.push("supervisor_stale");
    }
    const scrip = safe(() => this.scripMaster(), null);
    if (scrip?.stale) warnings.push("scrip_master_stale");
    const cal = this.deps.calendarCoverage ? safe(() => this.deps.calendarCoverage!(istDate(now)), null) : null;
    if (cal) warnings.push("calendar_coverage_low");
    const checks: Record<string, unknown> = {
      worker: { started, inFlight: safe(() => this.deps.worker.inFlight(), 0) },
      draining,
      inbox: inbox ? { ...inbox, backlogAlertS: Math.round(t.backlogAlertMs / 1000), processingAlertS: Math.round(t.processingAlertMs / 1000) } : null,
      session,
      feeds: feeds ? { ...feeds, newestTickAgeS: feeds.newestTickAgeMs === null ? null : Math.round(feeds.newestTickAgeMs / 1000), freshS: Math.round(t.feedFreshMs / 1000) } : null,
      db: { read: live.dbRead, write: live.dbWrite, lastWriteAt: this.lastWriteAt },
      supervisor: this.deps.supervisorLastOkAt ? { lastOkAt: supervisor.lastOkAt, ageS: supervisor.ageS, runningS: supervisor.runningS, staleAfterS: Math.round((t.supervisorStaleMs ?? 60_000) / 1000) } : null,
      scripMaster: scrip,
      calendar: cal,
      ...(this.deps.margins ? { margins: safe(() => this.deps.margins!(), null) } : {}),
    };
    return { ready: reasons.length === 0, reasons, warnings, marketHours, checks };
  }

  heartbeat(): Heartbeat {
    if (this.isDraining()) return { healthy: false, reasons: ["draining"], skip: true, marketHours: false };
    const marketHours = safe(() => this.deps.inMarketHours(this.deps.now()), false);
    if (marketHours) {
      const r = this.ready();
      // L1 — a restart in market hours: no /fail for a worker still booting (boot_not_ready pages
      // if it does not start in time); Healthchecks' grace covers the gap.
      const booting = this.deps.now().getTime() - this.createdAt < (this.deps.thresholds.bootGraceMs ?? 60_000);
      if (booting && r.reasons.includes("worker_not_started")) return { healthy: false, reasons: r.reasons, skip: true, marketHours: true };
      return { healthy: r.ready, reasons: r.reasons, skip: false, marketHours: true };
    }
    const live = this.live();
    const reasons = live.ok ? [] : [live.dbRead ? "db_unwritable" : "db_unreadable"];
    return { healthy: live.ok, reasons, skip: false, marketHours: false };
  }
}

function safe<T>(fn: () => T, fallback: T): T {
  try {
    return fn();
  } catch {
    return fallback;
  }
}

/** Minimal shape of Bun's server for requestIP (absent when a test calls app.fetch directly). */
interface PeerInfo {
  requestIP?: (req: Request) => { address: string } | null;
}

const PROXY_HEADERS = ["x-forwarded-for", "x-real-ip", "forwarded", "x-forwarded-host"];

function isLoopbackAddress(a: string): boolean {
  const h = a.replace(/^::ffff:/i, "");
  return h === "::1" || /^127\.\d+\.\d+\.\d+$/.test(h);
}

/** A direct loopback caller: a loopback peer AND no proxy header (Caddy adds X-Forwarded-For). */
export function isDirectLoopback(req: Request, server?: PeerInfo): boolean {
  if (PROXY_HEADERS.some((h) => req.headers.has(h))) return false;
  const ip = server?.requestIP?.(req)?.address;
  return ip !== undefined && isLoopbackAddress(ip);
}

/**
 * Mount /health/live and /health/ready in front of the core app (everything else passes through,
 * /health included). The wrapper receives Bun's `server` (the second fetch argument) for the peer
 * address.
 */
export function withHealthRoutes(app: App, health: HealthModel, auth: AuthConfig): App & { fetch: (req: Request, server?: unknown) => Promise<Response> } {
  return {
    ...app,
    fetch(req: Request, server?: unknown): Promise<Response> {
      const { pathname } = new URL(req.url);
      if (pathname === "/health/live") {
        const ok = safe(() => health.live().ok, false);
        return Promise.resolve(Response.json({ ok }, { status: ok ? 200 : 503 }));
      }
      if (pathname === "/health/ready") {
        if (!isDirectLoopback(req, server as PeerInfo | undefined) && !isAuthenticated(req, auth)) {
          return Promise.resolve(Response.json({ ok: false, error: "forbidden" }, { status: 403 }));
        }
        try {
          const report = health.ready();
          return Promise.resolve(Response.json(report, { status: report.ready ? 200 : 503 }));
        } catch (e) {
          // No `marketHours` here: it is unknown, and the watchdog trusts the field when present
          // (without it, it falls back to the calendar). R4 review round 2.
          return Promise.resolve(Response.json({ ready: false, reasons: ["health_error"], warnings: [], checks: { error: e instanceof Error ? e.message : String(e) } }, { status: 503 }));
        }
      }
      return app.fetch(req);
    },
  };
}
