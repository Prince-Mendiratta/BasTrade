// Wave 2 R4 — the health monitor: the pages no existing emitter raises.
//   • inbox backlog age (R2 review): the oldest 'received' (or 'processing') row past its threshold →
//     P1 inbox_backlog_stale (an audit row, so the dashboard shows it and the tail sends it), once per
//     episode, re-raised every realertMs while it lasts, and a silent "resolved" message when it clears;
//   • capital not confirmed by 09:05 on a trading day (audit 05 §4.6), once a day;
//   • the DB write probe failing → a DIRECT P1 to the notifier (an audit row cannot be written).

import { describe, it, expect, afterEach } from "bun:test";
import { openDb } from "../../src/store/db.ts";
import { dayStateRepo, inboxRepo, symbolsRepo } from "../../src/store/repositories.ts";
import { HealthModel } from "../../src/notify/health.ts";
import { HealthMonitor } from "../../src/notify/monitor.ts";
import type { NotifyEvent } from "../../src/notify/notifier.ts";

type Db = ReturnType<typeof openDb>;
const dbs: Db[] = [];
afterEach(() => {
  while (dbs.length) dbs.pop()!.close();
});

function setup(startIso: string, opts: { tradingDay?: boolean; capitalAlertAt?: string; capitalAlertUntil?: string; market?: boolean; supervisorLastOkAt?: () => number | null } = {}) {
  const db = openDb(":memory:");
  dbs.push(db);
  let now = new Date(startIso);
  const health = new HealthModel({
    db,
    now: () => now,
    worker: { isStarted: () => true, inFlight: () => 0 },
    inMarketHours: () => opts.market ?? false,
    session: () => ({ validToday: true, state: "valid" }),
    ...(opts.supervisorLastOkAt ? { supervisorLastOkAt: opts.supervisorLastOkAt } : {}),
    startedAt: Date.parse(startIso) - 3_600_000, // the core booted an hour earlier
    thresholds: { backlogAlertMs: 120_000, processingAlertMs: 300_000, feedFreshMs: 60_000 },
  });
  const p1s: { kind: string; payload: Record<string, unknown> }[] = [];
  const direct: NotifyEvent[] = [];
  const mon = new HealthMonitor({
    health,
    db,
    now: () => now,
    alert: (kind, payload) => p1s.push({ kind, payload }),
    notify: (ev) => direct.push(ev),
    isTradingDay: () => opts.tradingDay ?? true,
    capitalAlertAt: opts.capitalAlertAt ?? "09:05",
    ...(opts.capitalAlertUntil ? { dayEndAt: opts.capitalAlertUntil } : {}),
    realertMs: 10 * 60_000,
  });
  return {
    db,
    mon,
    p1s,
    direct,
    advance(ms: number) {
      now = new Date(now.getTime() + ms);
    },
    at() {
      return now;
    },
  };
}

function receive(db: Db, at: Date, i = Math.random()) {
  return inboxRepo.insert(db, { traceId: null, idemKey: `K${i}`, receivedAt: at, receivedUs: null, sourceIp: null, body: "{}", symbol: "TCS", action: "BUY", barTime: String(i), price: 1, strategyId: null, firedAt: null }).id;
}

describe("HealthMonitor — inbox backlog age", () => {
  it("pages once per episode, re-pages every realertMs, and says when it is resolved", () => {
    const t = setup("2026-12-03T05:00:00.000Z");
    const id = receive(t.db, t.at());
    t.mon.tick();
    expect(t.p1s).toHaveLength(0); // young
    t.advance(130_000);
    t.mon.tick();
    expect(t.p1s.map((p) => p.kind)).toEqual(["inbox_backlog_stale"]);
    expect(t.p1s[0]!.payload).toMatchObject({ received: 1, oldestReceivedS: 130 });
    t.advance(60_000);
    t.mon.tick();
    expect(t.p1s).toHaveLength(1); // still the same episode
    t.advance(10 * 60_000);
    t.mon.tick();
    expect(t.p1s).toHaveLength(2); // re-paged while it lasts
    inboxRepo.finish(t.db, id, { state: "done", decision: "PLACE", reason: "placed", at: t.at() });
    t.mon.tick();
    expect(t.direct.map((e) => [e.level, e.kind])).toEqual([["INFO", "inbox_backlog_resolved"]]);
    t.advance(130_000);
    t.mon.tick();
    expect(t.p1s).toHaveLength(2);
  });

  it("a stuck 'processing' row pages too (its own threshold)", () => {
    const t = setup("2026-12-03T05:00:00.000Z");
    const id = receive(t.db, t.at());
    t.db.query("UPDATE alert_inbox SET state = 'processing' WHERE id = ?").run(id);
    t.advance(200_000);
    t.mon.tick();
    expect(t.p1s).toHaveLength(0);
    t.advance(120_000);
    t.mon.tick();
    expect(t.p1s.map((p) => p.kind)).toEqual(["inbox_backlog_stale"]);
    expect(t.p1s[0]!.payload).toMatchObject({ processing: 1, oldestProcessingS: 320 });
  });
});

describe("HealthMonitor — capital not confirmed by 09:05", () => {
  const enable = (db: Db) => symbolsRepo.upsert(db, { symbol: "TCS", enabled: true, product: "MIS", qty: 1, slPct: 1, targetPct: 2, bandLowerPct: 0, bandUpperPct: 50 });

  it("pages at 09:05 IST on a trading day when an enabled symbol exists and capital is unconfirmed; once a day", () => {
    const t = setup("2026-12-03T03:30:00.000Z"); // 09:00 IST
    enable(t.db);
    t.mon.tick();
    expect(t.p1s).toHaveLength(0);
    t.advance(5 * 60_000); // 09:05
    t.mon.tick();
    expect(t.p1s.map((p) => p.kind)).toEqual(["capital_not_confirmed"]);
    t.advance(60_000);
    t.mon.tick();
    expect(t.p1s).toHaveLength(1);
  });

  it("silent when confirmed, on a holiday, with no enabled symbol, or after the close", () => {
    const confirmed = setup("2026-12-03T03:40:00.000Z");
    enable(confirmed.db);
    dayStateRepo.ensureToday(confirmed.db, "2026-12-03");
    dayStateRepo.update(confirmed.db, "2026-12-03", { capitalConfirmed: true });
    confirmed.mon.tick();
    expect(confirmed.p1s).toHaveLength(0);

    const holiday = setup("2026-12-03T03:40:00.000Z", { tradingDay: false });
    enable(holiday.db);
    holiday.mon.tick();
    expect(holiday.p1s).toHaveLength(0);

    const none = setup("2026-12-03T03:40:00.000Z");
    none.mon.tick();
    expect(none.p1s).toHaveLength(0);

    const late = setup("2026-12-03T10:05:00.000Z"); // 15:35 IST
    enable(late.db);
    late.mon.tick();
    expect(late.p1s).toHaveLength(0);
  });
});

describe("HealthMonitor — supervisor stale (R4 review HIGH-1: a hung pass also stops the square-off)", () => {
  it("market hours: no good supervisor pass for > 60 s → P1 supervisor_stale once per episode; 'resolved' when it runs again", () => {
    let lastOk: number | null = Date.parse("2026-12-03T05:00:00.000Z");
    const t = setup("2026-12-03T05:00:30.000Z", { market: true, supervisorLastOkAt: () => lastOk });
    t.mon.tick();
    expect(t.p1s).toHaveLength(0);
    t.advance(60_000); // 90 s since the last good pass
    t.mon.tick();
    t.mon.tick();
    expect(t.p1s.map((p) => p.kind)).toEqual(["supervisor_stale"]);
    expect(t.p1s[0]!.payload).toMatchObject({ ageS: 90 });
    lastOk = t.at().getTime();
    t.mon.tick();
    expect(t.direct.map((e) => e.kind)).toContain("supervisor_resolved");
  });

  it("outside market hours: silent", () => {
    const t = setup("2026-12-03T12:00:00.000Z", { market: false, supervisorLastOkAt: () => 0 });
    t.mon.tick();
    expect(t.p1s).toHaveLength(0);
  });
});

describe("HealthMonitor — configured hours (MCX readiness)", () => {
  it("a configured capital window is honoured: 17:00–23:30 pages at 18:00, where the NSE default would not", () => {
    const enable = (db: Db) => symbolsRepo.upsert(db, { symbol: "TCS", enabled: true, product: "MIS", qty: 1, slPct: 1, targetPct: 2, bandLowerPct: 0, bandUpperPct: 50 });
    const nse = setup("2026-12-03T12:30:00.000Z"); // 18:00 IST
    enable(nse.db);
    nse.mon.tick();
    expect(nse.p1s).toHaveLength(0);
    const late = setup("2026-12-03T11:00:00.000Z", { capitalAlertAt: "17:00", capitalAlertUntil: "23:30" }); // 16:30 IST
    enable(late.db);
    late.mon.tick();
    expect(late.p1s).toHaveLength(0); // before the configured start
    late.advance(90 * 60_000); // 18:00 IST
    late.mon.tick();
    expect(late.p1s.map((p) => p.kind)).toEqual(["capital_not_confirmed"]);
  });
});

describe("HealthMonitor — DB write probe", () => {
  it("a failing write goes DIRECT to the notifier (no audit row can be written), once per episode; probed once a minute", () => {
    const t = setup("2026-12-03T05:00:00.000Z");
    t.mon.tick();
    expect(t.direct).toHaveLength(0);
    t.db.query("DROP TABLE health_probe").run();
    t.mon.tick(); // inside the probe's 60 s period: not probed yet
    expect(t.direct).toHaveLength(0);
    t.advance(60_000);
    t.mon.tick();
    t.mon.tick();
    expect(t.direct.map((e) => [e.level, e.kind])).toEqual([["P1", "db_unwritable"]]);
    t.db.query("CREATE TABLE health_probe (id INTEGER PRIMARY KEY CHECK (id = 1), at TEXT NOT NULL)").run();
    t.mon.tick();
    expect(t.direct.map((e) => e.kind)).toEqual(["db_unwritable", "db_writable_again"]);
  });
});
