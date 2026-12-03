// R5 — how the ops scripts (backup, restore drill, disk check, deploy) raise an alert.
//
// The core's alert path today is an `alert:P1:<kind>` row in audit_log (src/index.ts p1(),
// src/bootstrap.ts), which R4's Notifier pages. A separate process uses the same path: ONE short
// INSERT on the core DB (busy_timeout 5 s, autocommit — never a long write transaction; WAL lets it
// coexist with the running core). Every alert is also written to stderr, so journald has it even
// when the DB is unreachable. A sink never throws: an alert must not break the job that raised it.

import { Database } from "bun:sqlite";
import { existsSync } from "node:fs";

export type Severity = "P1" | "P2";

/**
 * Every alert kind the ACTIVE ops tools raise. Each has a trader label in web/app/lib/trader-labels.ts
 * (ALERT_LABELS), which R4's Notifier uses on the phone. R4 shows only known detail keys from the
 * payload, so every payload carries `why` (what happened) and `fix` (what to do).
 */
export const OPS_ALERT_KINDS = ["disk_low", "release_damaged", "deploy_failed", "rollback_failed"] as const;
/** Raised only by the PARKED backup / restore-drill tools; no trader label while parked. */
export const PARKED_ALERT_KINDS = ["backup_failed", "restore_drill_failed"] as const;
export type OpsAlertKind = (typeof OPS_ALERT_KINDS)[number] | (typeof PARKED_ALERT_KINDS)[number];

export type AlertSink = (kind: OpsAlertKind, payload: Record<string, unknown>, severity?: Severity) => Promise<void>;

/** stderr (→ journald), one JSON line. */
export const stderrAlertSink: AlertSink = async (kind, payload, severity = "P1") => {
  process.stderr.write(`${JSON.stringify({ level: "error", alert: `${severity}:${kind}`, ts: new Date().toISOString(), ...payload })}\n`);
};

/** An `alert:<sev>:<kind>` audit row in the core DB (the path the core's own P1s take). */
export function auditAlertSink(coreDbPath: string, source = "ops"): AlertSink {
  return async (kind, payload, severity = "P1") => {
    if (!existsSync(coreDbPath)) return;
    let db: Database | null = null;
    try {
      db = new Database(coreDbPath, { readwrite: true, create: false });
      db.exec("PRAGMA busy_timeout = 5000");
      db.query("INSERT INTO audit_log (ts, type, payload, decision, reason) VALUES (?, 'error', ?, ?, ?)").run(
        new Date().toISOString(),
        JSON.stringify({ source, ...payload }),
        severity,
        `alert:${severity}:${kind}`,
      );
    } catch (e) {
      process.stderr.write(`alert sink: could not write the audit row for ${kind}: ${e instanceof Error ? e.message : String(e)}\n`);
    } finally {
      db?.close();
    }
  };
}

/** Fan out to several sinks; never throws. */
export function composeSinks(...sinks: AlertSink[]): AlertSink {
  return async (kind, payload, severity) => {
    for (const s of sinks) {
      try {
        await s(kind, payload, severity);
      } catch {
        /* the other sinks still run */
      }
    }
  };
}
