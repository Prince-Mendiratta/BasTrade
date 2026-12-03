// Wave 2 R4 — the health model and its two endpoints (audit 05 §4.6; R2 review notes).
//
//   /health        UNCHANGED (always 200; `ready` = the worker started once). Caddy + monitors use it.
//   /health/live   public, liveness only: the process answers and the DB reads and takes writes.
//                  200 {ok:true} / 503 {ok:false}; no details.
//   /health/ready  loopback-only (no proxy headers) or a dashboard session: the rich report. `ready`
//                  REFLECTS REALITY — it flips false when the worker has not started or wedges (the
//                  backlog ages), when a drain begins, and in market hours without a session today or
//                  a fresh feed. 200 when ready, 503 when not.
//   heartbeat()    what the Healthchecks.io pinger reports: market hours → the full readiness;
//                  outside → liveness only; a drain → no ping at all.

import { describe, it, expect, afterEach } from "bun:test";
import { openDb } from "../../src/store/db.ts";
import { MockBroker } from "../../src/broker/mock.ts";
import { createApp } from "../../src/server/webhook.ts";
import { inboxRepo, settingsRepo } from "../../src/store/repositories.ts";
import { HealthModel, withHealthRoutes, type HealthDeps } from "../../src/notify/health.ts";

const NOW = new Date("2026-12-03T05:00:00.000Z"); // Thu 10:30 IST
const AUTH = { password: "pw", sessionSecret: "secret-for-tests" };

type Db = ReturnType<typeof openDb>;
const open: Db[] = [];
afterEach(() => {
  while (open.length) open.pop()!.close();
});

function model(over: Partial<HealthDeps> = {}, state: { started?: boolean; market?: boolean; session?: boolean; tickAgeMs?: number | null; subs?: number } = {}) {
  const db = openDb(":memory:");
  open.push(db);
  const s = { started: true, market: false, session: true, tickAgeMs: 1_000 as number | null, subs: 3, ...state };
  const h = new HealthModel({
    db,
    now: () => NOW,
    worker: { isStarted: () => s.started, inFlight: () => 0 },
    inMarketHours: () => s.market,
    marketOpenAt: () => NOW.getTime() - 75 * 60_000, // opened 09:15
    session: () => ({ validToday: s.session, state: s.session ? "valid" : "none" }),
    feeds: () => ({ ltpState: "open", newestTickAgeMs: s.tickAgeMs, subscriptions: s.subs, orderUpdates: "open", expected: s.subs }),
    calendarCoverage: () => ({ completeUntil: "2026-12-31", daysLeft: 28 }),
    startedAt: NOW.getTime() - 3_600_000, // the core booted an hour ago
    thresholds: { backlogAlertMs: 120_000, processingAlertMs: 300_000, feedFreshMs: 60_000, feedGraceMs: 120_000 },
    ...over,
  });
  return { db, h, s };
}

function inbox(db: Db, ageS: number, state: "received" | "processing" = "received", i = Math.random()) {
  const r = inboxRepo.insert(db, {
    traceId: null,
    idemKey: `K${i}`,
    receivedAt: new Date(NOW.getTime() - ageS * 1000),
    receivedUs: null,
    sourceIp: null,
    body: "{}",
    symbol: "TCS",
    action: "BUY",
    barTime: String(i),
    price: 100,
    strategyId: null,
    firedAt: null,
  });
  if (state === "processing") db.query("UPDATE alert_inbox SET state = 'processing' WHERE id = ?").run(r.id);
}

describe("HealthModel.ready — reflects reality", () => {
  it("outside market hours with the worker running and no backlog: ready", () => {
    const { h } = model();
    const r = h.ready();
    expect(r.ready).toBe(true);
    expect(r.reasons).toEqual([]);
    expect(r.checks.worker).toEqual({ started: true, inFlight: 0 });
    expect(r.checks.calendar).toEqual({ completeUntil: "2026-12-31", daysLeft: 28 });
  });

  it("the worker not started → not ready", () => {
    expect(model({}, { started: false }).h.ready()).toMatchObject({ ready: false, reasons: ["worker_not_started"] });
  });

  it("an aged 'received' backlog (the worker wedged) → not ready; a young one is fine", () => {
    const { db, h } = model();
    inbox(db, 30);
    expect(h.ready().ready).toBe(true);
    inbox(db, 200);
    const r = h.ready();
    expect(r.ready).toBe(false);
    expect(r.reasons).toEqual(["inbox_backlog"]);
    expect(r.checks.inbox).toMatchObject({ received: 2, oldestReceivedS: 200 });
  });

  it("a 'processing' row stuck past its threshold → not ready", () => {
    const { db, h } = model();
    inbox(db, 400, "processing");
    expect(h.ready()).toMatchObject({ ready: false, reasons: ["inbox_processing_stuck"] });
  });

  it("ready flips BACK to false (unlike /health's ready): started → ready → backlog ages → not ready", () => {
    const { db, h } = model();
    expect(h.ready().ready).toBe(true);
    inbox(db, 500);
    expect(h.ready().ready).toBe(false);
  });

  it("a drain → not ready", () => {
    const { h } = model();
    h.setDraining(() => true);
    expect(h.ready()).toMatchObject({ ready: false, reasons: ["draining"] });
  });

  it("market hours: no session today → not ready; a stale feed past the open grace → not ready", () => {
    expect(model({}, { market: true, session: false }).h.ready().reasons).toEqual(["no_session"]);
    expect(model({}, { market: true, tickAgeMs: 90_000 }).h.ready().reasons).toEqual(["feed_stale"]);
    expect(model({}, { market: true, tickAgeMs: null }).h.ready().reasons).toEqual(["feed_stale"]);
    expect(model({}, { market: true, tickAgeMs: 5_000 }).h.ready().ready).toBe(true);
  });

  it("market hours: no feed check inside the grace after the open, nor with nothing subscribed", () => {
    const justOpened = model({ marketOpenAt: () => NOW.getTime() - 30_000 }, { market: true, tickAgeMs: null });
    expect(justOpened.h.ready().ready).toBe(true);
    expect(model({}, { market: true, tickAgeMs: null, subs: 0 }).h.ready().ready).toBe(true);
  });

  it("outside market hours the session and feed do not matter", () => {
    expect(model({}, { market: false, session: false, tickAgeMs: null }).h.ready().ready).toBe(true);
  });

  it("the DB write probe: a failing write makes live() and ready() fail", () => {
    const { db, h } = model();
    expect(h.writeProbe()).toBe(true);
    expect(h.live().ok).toBe(true);
    db.query("DROP TABLE health_probe").run();
    expect(h.writeProbe()).toBe(false);
    expect(h.live().ok).toBe(false);
    expect(h.ready().reasons).toContain("db_unwritable");
  });
});

describe("HealthModel — supervisor staleness and a feed that never opened (R4 review HIGH-1, LOW-3)", () => {
  it("market hours + a session: the last good supervisor pass older than 60 s → supervisor_stale, in ready AND heartbeat", () => {
    const stale = model({ supervisorLastOkAt: () => NOW.getTime() - 90_000 }, { market: true });
    expect(stale.h.ready().reasons).toEqual(["supervisor_stale"]);
    expect(stale.h.heartbeat()).toMatchObject({ healthy: false, reasons: ["supervisor_stale"] });
    expect(model({ supervisorLastOkAt: () => NOW.getTime() - 30_000 }, { market: true }).h.ready().ready).toBe(true);
    expect(model({ supervisorLastOkAt: () => NOW.getTime() - 900_000 }, { market: false }).h.ready().ready).toBe(true); // outside market hours
    expect(model({ supervisorLastOkAt: () => NOW.getTime() - 900_000 }, { market: true, session: false }).h.ready().reasons).toEqual(["no_session"]); // no_session explains it
  });

  it("L3: a pass IN PROGRESS for up to 10 min is not stale (a 15:00 square-off round can run long); older is hung; idle with no good pass is stale", () => {
    let runningSince: number | null = NOW.getTime() - 20_000;
    const m = model({ supervisorLastOkAt: () => NOW.getTime() - 90_000 }, { market: true });
    m.h.setSupervisorRunningSince(() => runningSince);
    expect(m.h.ready().ready).toBe(true);
    expect(m.h.supervisorStale()).toMatchObject({ stale: false, runningS: 20 });
    runningSince = NOW.getTime() - 5 * 60_000; // a long square-off round, still progressing
    expect(m.h.ready().ready).toBe(true);
    runningSince = NOW.getTime() - 11 * 60_000; // hung
    expect(m.h.ready().reasons).toEqual(["supervisor_stale"]);
    runningSince = null; // idle with no good pass for 90 s (failing / stopped)
    expect(m.h.ready().reasons).toEqual(["supervisor_stale"]);
  });

  it("F2: a manual login at 09:40 (the last good pass was yesterday) is not stale until the first pass is overdue", () => {
    const db = openDb(":memory:");
    open.push(db);
    const login = Date.parse("2026-12-03T04:10:00.000Z"); // 09:40 IST
    let t = Date.parse("2026-12-03T02:30:00.000Z"); // the core booted at 08:00 IST
    const h = new HealthModel({
      db,
      now: () => new Date(t),
      worker: { isStarted: () => true, inFlight: () => 0 },
      inMarketHours: () => true,
      marketOpenAt: () => Date.parse("2026-12-03T03:45:00.000Z"), // 09:15
      session: () => ({ validToday: true, state: "valid" }),
      sessionValidSince: () => login,
      supervisorLastOkAt: () => Date.parse("2026-12-02T09:59:00.000Z"), // yesterday
      thresholds: { backlogAlertMs: 120_000, processingAlertMs: 300_000, feedFreshMs: 60_000, supervisorStaleMs: 60_000 },
    });
    t = login + 30_000;
    // The model was created at boot (08:00), long before: only the login anchors the age.
    expect(h.ready().reasons).not.toContain("supervisor_stale");
    expect(h.heartbeat().healthy).toBe(true);
    t = login + 61_000; // still no pass a minute after the login
    expect(h.ready().reasons).toContain("supervisor_stale");
  });

  it("L1: during the boot grace a not-yet-started worker sends NO Healthchecks ping (boot_not_ready covers it); after it, /fail", () => {
    const db = openDb(":memory:");
    open.push(db);
    let t = NOW.getTime();
    const h = new HealthModel({
      db,
      now: () => new Date(t),
      worker: { isStarted: () => false, inFlight: () => 0 },
      inMarketHours: () => true,
      session: () => ({ validToday: true, state: "valid" }),
      thresholds: { backlogAlertMs: 120_000, processingAlertMs: 300_000, feedFreshMs: 60_000, bootGraceMs: 60_000 },
    });
    expect(h.heartbeat()).toMatchObject({ skip: true });
    t += 61_000;
    expect(h.heartbeat()).toMatchObject({ skip: false, healthy: false, reasons: ["worker_not_started"] });
  });

  it("no good pass since boot counts from the boot (a pass that hangs forever is caught)", () => {
    const db = openDb(":memory:");
    open.push(db);
    let t = NOW.getTime();
    const h = new HealthModel({
      db,
      now: () => new Date(t),
      worker: { isStarted: () => true, inFlight: () => 0 },
      inMarketHours: () => true,
      session: () => ({ validToday: true, state: "valid" }),
      supervisorLastOkAt: () => null,
      thresholds: { backlogAlertMs: 120_000, processingAlertMs: 300_000, feedFreshMs: 60_000, supervisorStaleMs: 60_000 },
    });
    expect(h.ready().ready).toBe(true);
    t += 61_000;
    expect(h.ready().reasons).toEqual(["supervisor_stale"]);
    expect(h.supervisorStale()).toMatchObject({ stale: true, ageS: 61 });
  });

  it("market hours + a session + symbols to watch: a feed that is not open and has no fresh tick → feed_down", () => {
    const down = (feeds: { ltpState: string; newestTickAgeMs: number | null; expected: number }, over: Partial<HealthDeps> = {}) =>
      model({ feeds: () => ({ subscriptions: 0, orderUpdates: "open", ...feeds }), ...over }, { market: true }).h.ready().reasons;
    expect(down({ ltpState: "none", newestTickAgeMs: null, expected: 3 })).toEqual(["feed_down"]); // never connected
    expect(down({ ltpState: "closed", newestTickAgeMs: 120_000, expected: 3 })).toEqual(["feed_down"]);
    expect(down({ ltpState: "connecting", newestTickAgeMs: 5_000, expected: 3 })).toEqual([]); // a brief reconnect with fresh ticks
    expect(down({ ltpState: "none", newestTickAgeMs: null, expected: 0 })).toEqual([]); // nothing to watch
    expect(down({ ltpState: "none", newestTickAgeMs: null, expected: 3 }, { marketOpenAt: () => NOW.getTime() - 30_000 })).toEqual([]); // inside the grace
    expect(model({ feeds: () => ({ ltpState: "none", newestTickAgeMs: null, subscriptions: 0, orderUpdates: "open", expected: 3 }) }, { market: true, session: false }).h.ready().reasons).toEqual(["no_session"]);
  });
});

describe("HealthModel.heartbeat — what Healthchecks.io hears", () => {
  it("outside market hours: liveness only (a stopped worker still pings OK)", () => {
    expect(model({}, { started: false, session: false }).h.heartbeat()).toMatchObject({ healthy: true, skip: false, marketHours: false });
  });
  it("market hours: the full readiness, with reasons for the /fail body", () => {
    expect(model({}, { market: true, session: false }).h.heartbeat()).toMatchObject({ healthy: false, reasons: ["no_session"], marketHours: true });
    expect(model({}, { market: true }).h.heartbeat()).toMatchObject({ healthy: true });
  });
  it("a drain: no ping at all (a planned restart must not page)", () => {
    const { h } = model({}, { market: true });
    h.setDraining(() => true);
    expect(h.heartbeat().skip).toBe(true);
  });
});

describe("/health/live and /health/ready over HTTP", () => {
  function serve(h: HealthModel, db: Db) {
    settingsRepo.ensureDefault(db);
    const core = createApp({ broker: new MockBroker(), db, auth: AUTH, instance: "test", inbox: { autoStart: false } });
    const app = withHealthRoutes(core, h, AUTH);
    const server = Bun.serve({ port: 0, hostname: "127.0.0.1", fetch: app.fetch });
    return { base: `http://127.0.0.1:${server.port}`, stop: () => server.stop(true), core };
  }

  it("/health/live: 200 {ok:true} and nothing else", async () => {
    const { db, h } = model();
    const s = serve(h, db);
    try {
      const res = await fetch(`${s.base}/health/live`);
      expect(res.status).toBe(200);
      expect(await res.json()).toEqual({ ok: true });
    } finally {
      s.stop();
    }
  });

  it("/health/ready from loopback: the report (200 ready / 503 not ready)", async () => {
    const { db, h } = model();
    const s = serve(h, db);
    try {
      const ok = await fetch(`${s.base}/health/ready`);
      expect(ok.status).toBe(200);
      const body = (await ok.json()) as Record<string, unknown>;
      expect(body).toMatchObject({ ready: true, reasons: [] });
      expect(body.checks).toBeDefined();
      inbox(db, 999);
      const bad = await fetch(`${s.base}/health/ready`);
      expect(bad.status).toBe(503);
      expect(await bad.json()).toMatchObject({ ready: false, reasons: ["inbox_backlog"] });
    } finally {
      s.stop();
    }
  });

  it("/health/ready through a proxy (X-Forwarded-For) is refused without a dashboard session, allowed with one", async () => {
    const { db, h } = model();
    const s = serve(h, db);
    try {
      const anon = await fetch(`${s.base}/health/ready`, { headers: { "x-forwarded-for": "203.0.113.9" } });
      expect(anon.status).toBe(403);
      const anonBody = await anon.text();
      expect(anonBody).not.toContain("checks");
      const login = await fetch(`${s.base}/api/login`, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ password: AUTH.password }) });
      const cookie = (login.headers.get("set-cookie") ?? "").split(";")[0]!;
      expect(cookie).toContain("bt_session=");
      const authed = await fetch(`${s.base}/health/ready`, { headers: { "x-forwarded-for": "203.0.113.9", cookie } });
      expect(authed.status).toBe(200);
    } finally {
      s.stop();
    }
  });

  it("/health is unchanged (200, the same fields, ready = the worker started once)", async () => {
    const { db, h } = model();
    const s = serve(h, db);
    try {
      const res = await fetch(`${s.base}/health`);
      expect(res.status).toBe(200);
      const body = (await res.json()) as Record<string, unknown>;
      expect(Object.keys(body).sort()).toEqual(["instance", "ok", "ready", "service", "ts"]);
      expect(body).toMatchObject({ ok: true, service: "bastrade", instance: "test", ready: false });
    } finally {
      s.stop();
    }
  });

  it("a ready() that THROWS answers 503 WITHOUT marketHours (the watchdog then falls back to the calendar)", async () => {
    const { db, h } = model();
    h.ready = () => {
      throw new Error("boom");
    };
    const s = serve(h, db);
    try {
      const res = await fetch(`${s.base}/health/ready`);
      expect(res.status).toBe(503);
      const body = (await res.json()) as Record<string, unknown>;
      expect(body).toMatchObject({ ready: false, reasons: ["health_error"] });
      expect("marketHours" in body).toBe(false);
    } finally {
      s.stop();
    }
  });

  it("other routes pass straight through (the webhook still answers)", async () => {
    const { db, h } = model();
    const s = serve(h, db);
    try {
      const res = await fetch(`${s.base}/webhook`, { method: "POST", body: "{not json" });
      expect(res.status).toBe(400);
    } finally {
      s.stop();
    }
  });
});
