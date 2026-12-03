// Wave 2 R4 — the audit tail: every `alert:P1|P2:<kind>` row the core writes (by ANY emitter: the
// supervisor, the watchdogs, the session/feed managers, index.ts's p1, a direct auditRepo.append)
// reaches the Notifier, without changing how the rows are written. The cursor is persisted:
//   • first boot ever → start at the newest row (no history blast);
//   • restart → resume after the last row handed over, but re-read rows the notifier had not yet
//     delivered (pendingMinAuditId), so a crash while Telegram was down loses nothing;
//   • rows older than the lookback at a restart are skipped with ONE info message.

import { describe, it, expect } from "bun:test";
import { openDb } from "../../src/store/db.ts";
import { auditRepo } from "../../src/store/repositories.ts";
import { AuditTail } from "../../src/notify/auditTail.ts";
import { dbDeliveredStore } from "../../src/notify/store.ts";
import type { NotifyEvent } from "../../src/notify/notifier.ts";
import { runWithTrace } from "../../src/observability/traceContext.ts";

function fakeNotifier() {
  const events: NotifyEvent[] = [];
  return {
    events,
    pendingMin: null as number | null,
    notify(ev: NotifyEvent) {
      events.push(ev);
    },
    pendingMinAuditId(): number | null {
      return this.pendingMin;
    },
  };
}

const p1 = (db: ReturnType<typeof openDb>, kind: string, payload: Record<string, unknown> = {}) =>
  auditRepo.append(db, "error", JSON.stringify(payload), "P1", `alert:P1:${kind}`);

describe("AuditTail", () => {
  it("first boot: starts at the newest row (old alerts are not blasted), then hands every new alert row over", () => {
    const db = openDb(":memory:");
    p1(db, "old_alert");
    const n = fakeNotifier();
    const tail = new AuditTail({ db, notifier: n, pollMs: 60_000 });
    tail.start();
    expect(n.events).toHaveLength(0);
    p1(db, "squareoff_gave_up", { symbol: "RELIANCE", positionId: 7 });
    auditRepo.append(db, "error", JSON.stringify({ problem: "x" }), "P2", "alert:P2:feed_subscription_problem");
    auditRepo.append(db, "decision", "{}", "SKIP", "duplicate"); // not an alert
    auditRepo.append(db, "decision", null, "SEEN", "seen:no_session:2026-12-03"); // p1Once's marker row
    expect(tail.poll()).toBe(2);
    expect(n.events.map((e) => [e.level, e.kind])).toEqual([
      ["P1", "squareoff_gave_up"],
      ["P2", "feed_subscription_problem"],
    ]);
    expect(n.events[0]!.payload).toEqual({ symbol: "RELIANCE", positionId: 7 });
    expect(typeof n.events[0]!.auditId).toBe("number");
    expect(n.events[0]!.at).toBeInstanceOf(Date);
    expect(tail.poll()).toBe(0); // nothing new
    tail.stop();
    db.close();
  });

  it("carries the row's trace id (a P1 raised inside an alert's trace)", () => {
    const db = openDb(":memory:");
    const n = fakeNotifier();
    const tail = new AuditTail({ db, notifier: n, pollMs: 60_000 });
    tail.start();
    runWithTrace({ id: "01JF3K0000000000009X2KQ7ZP" } as never, () => p1(db, "live_refused_session_stale", { symbol: "TCS" }));
    tail.poll();
    expect(n.events[0]!.traceId).toBe("01JF3K0000000000009X2KQ7ZP");
    tail.stop();
    db.close();
  });

  it("an unreadable payload does not stop the tail", () => {
    const db = openDb(":memory:");
    const n = fakeNotifier();
    const tail = new AuditTail({ db, notifier: n, pollMs: 60_000 });
    tail.start();
    auditRepo.append(db, "error", "{not json", "P1", "alert:P1:boot_not_ready");
    auditRepo.append(db, "error", null, "P1", "alert:P1:scrip_master_stale");
    expect(tail.poll()).toBe(2);
    expect(n.events[0]!.payload).toEqual({});
    tail.stop();
    db.close();
  });

  it("restart: resumes after the rows handed over, re-reading those not yet delivered", () => {
    const db = openDb(":memory:");
    const n1 = fakeNotifier();
    const t1 = new AuditTail({ db, notifier: n1, pollMs: 60_000 });
    t1.start();
    p1(db, "a");
    p1(db, "b");
    p1(db, "c");
    t1.poll();
    const idB = n1.events[1]!.auditId!;
    n1.pendingMin = idB; // b and c were queued but not delivered when the process died
    t1.poll(); // persists the cursor below b
    t1.stop();
    const n2 = fakeNotifier();
    const t2 = new AuditTail({ db, notifier: n2, pollMs: 60_000 });
    t2.start();
    expect(n2.events.map((e) => e.kind)).toEqual(["b", "c"]);
    t2.stop();
    db.close();
  });

  it("restart after a long outage: rows older than the lookback are skipped with ONE info message", () => {
    const db = openDb(":memory:");
    const n1 = fakeNotifier();
    const t1 = new AuditTail({ db, notifier: n1, pollMs: 60_000 });
    t1.start();
    t1.stop();
    p1(db, "old1");
    p1(db, "old2");
    db.query("UPDATE audit_log SET ts = ?").run(new Date(Date.now() - 8 * 3_600_000).toISOString());
    p1(db, "fresh");
    const n2 = fakeNotifier();
    const t2 = new AuditTail({ db, notifier: n2, pollMs: 60_000, maxLookbackMs: 6 * 3_600_000 });
    t2.start();
    expect(n2.events.map((e) => [e.level, e.kind])).toEqual([
      ["P1", "fresh"],
      ["INFO", "alerts_skipped"],
    ]);
    expect(n2.events[1]!.html).toMatch(/2 older alerts/);
    t2.stop();
    db.close();
  });

  it("a long run of non-alert rows is scanned in bounded batches (an alert behind them is still found)", () => {
    const db = openDb(":memory:");
    const n = fakeNotifier();
    const tail = new AuditTail({ db, notifier: n, pollMs: 60_000, batch: 500 });
    tail.start();
    db.transaction(() => {
      for (let i = 0; i < 1_800; i += 1) auditRepo.append(db, "webhook", "{}", null, null);
    })();
    p1(db, "behind_the_flood");
    let polls = 0;
    while (n.events.length === 0 && polls < 10) {
      tail.poll();
      polls += 1;
    }
    expect(n.events.map((e) => e.kind)).toEqual(["behind_the_flood"]);
    expect(polls).toBe(4); // 1801 rows / 500 per poll
    tail.stop();
    db.close();
  });

  it("the cursor is not rewritten for every scanned row: only for alert rows, a delivery, or once a minute", () => {
    const db = openDb(":memory:");
    let clock = 1_000_000;
    const n = fakeNotifier();
    const tail = new AuditTail({ db, notifier: n, pollMs: 60_000, now: () => clock });
    tail.start();
    const saved = () => db.query<{ audit_cursor: number }, []>("SELECT audit_cursor FROM notify_state").get()!.audit_cursor;
    const start = saved();
    auditRepo.append(db, "webhook", "{}", null, null);
    auditRepo.append(db, "decision", "{}", "SKIP", "duplicate");
    tail.poll();
    expect(saved()).toBe(start); // only non-alert rows: no write
    clock += 61_000;
    tail.poll();
    expect(saved()).toBe(start + 2); // once a minute it catches up
    p1(db, "no_session");
    tail.poll();
    expect(saved()).toBe(start + 3); // an alert row handed over: written at once
    tail.stop();
    db.close();
  });

  it("a DB restored to an older copy (cursor past the newest row) re-anchors at the newest row", () => {
    const db = openDb(":memory:");
    db.query("INSERT INTO notify_state (id, audit_cursor, updated_at) VALUES (1, 999999, ?)").run(new Date().toISOString());
    p1(db, "after_restore_old");
    const n = fakeNotifier();
    const tail = new AuditTail({ db, notifier: n, pollMs: 60_000 });
    tail.start();
    p1(db, "after_restore_new");
    tail.poll();
    expect(n.events.map((e) => e.kind)).toEqual(["after_restore_new"]);
    tail.stop();
    db.close();
  });
});

describe("dbDeliveredStore (notify_sent)", () => {
  it("saves and loads delivered-at per key; prune drops old rows", () => {
    const db = openDb(":memory:");
    const s = dbDeliveredStore(db);
    s.save("no_session||", 1_000);
    s.save("no_session||", 2_000);
    s.save("x||", 5);
    expect(s.load().get("no_session||")).toBe(2_000);
    s.prune(100);
    expect([...s.load().keys()]).toEqual(["no_session||"]);
    db.close();
  });
});
