// Wave 2 R4 — the notifier's persisted state (schema.sql: notify_state, notify_sent). Tiny, rare
// writes (one per delivered message / cursor move), always off the request path.

import type { Database } from "bun:sqlite";
import type { DeliveredStore } from "./notifier.ts";

export interface DbDeliveredStore extends DeliveredStore {
  /** Delete keys delivered before `beforeMs`. */
  prune(beforeMs: number): void;
}

export function dbDeliveredStore(db: Database): DbDeliveredStore {
  return {
    load() {
      const out = new Map<string, number>();
      for (const r of db.query<{ dedupe_key: string; sent_at_ms: number }, []>("SELECT dedupe_key, sent_at_ms FROM notify_sent").all()) out.set(r.dedupe_key, r.sent_at_ms);
      return out;
    },
    save(key, atMs) {
      db.query("INSERT INTO notify_sent (dedupe_key, sent_at_ms) VALUES (?, ?) ON CONFLICT(dedupe_key) DO UPDATE SET sent_at_ms = excluded.sent_at_ms").run(key, Math.round(atMs));
    },
    prune(beforeMs) {
      db.query("DELETE FROM notify_sent WHERE sent_at_ms < ?").run(Math.round(beforeMs));
    },
  };
}

/** The audit tail's cursor (null on a DB that never ran the notifier). */
export function readAuditCursor(db: Database): number | null {
  return db.query<{ audit_cursor: number }, []>("SELECT audit_cursor FROM notify_state WHERE id = 1").get()?.audit_cursor ?? null;
}

export function writeAuditCursor(db: Database, cursor: number): void {
  db.query(
    "INSERT INTO notify_state (id, audit_cursor, updated_at) VALUES (1, ?, ?) ON CONFLICT(id) DO UPDATE SET audit_cursor = excluded.audit_cursor, updated_at = excluded.updated_at",
  ).run(cursor, new Date().toISOString());
}
