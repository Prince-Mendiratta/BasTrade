// Wave 2 R4 — every REQUIRED page reaches Prince's phone (R2 review + R4 brief). Each test raises the
// alert through its REAL emitter where one can run in a test (the SessionManager inside wireApp, the
// listen-first boot, the scrip-master loader, the alert worker, the health monitor, the square-off
// watchdog), else by writing the audit row in exactly its emitter's format, and then proves the
// message arrives at a LOCAL mock Telegram (never api.telegram.org) through the audit tail and the
// Notifier — with the trader label, the subject and what to do.

import { describe, it, expect, beforeAll, afterAll, beforeEach } from "bun:test";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { Database } from "bun:sqlite";
import { openDb } from "../../src/store/db.ts";
import { auditRepo, dayStateRepo, symbolsRepo, inboxRepo } from "../../src/store/repositories.ts";
import { Notifier } from "../../src/notify/notifier.ts";
import { TelegramSender } from "../../src/notify/telegram.ts";
import { AuditTail } from "../../src/notify/auditTail.ts";
import { HealthModel } from "../../src/notify/health.ts";
import { HealthMonitor } from "../../src/notify/monitor.ts";
import { ALERT_LABELS } from "../../src/notify/labels.ts";
import { escapeHtml } from "../../src/notify/format.ts";
import { wireApp } from "../../src/bootstrap.ts";
import { buildResolver } from "../../src/broker/instruments.ts";
import { loadInstrumentResolver } from "../../src/broker/instrumentMaster.ts";
import { listenFirstBoot } from "../../src/server/lifecycle.ts";
import { createApp } from "../../src/server/webhook.ts";
import { MockBroker } from "../../src/broker/mock.ts";
import { SquareOffWatchdog } from "../../src/execution/squareOff.ts";
import { TradingCalendar } from "../../src/util/calendar.ts";
import type { OrderManager } from "../../src/execution/orderManager.ts";
import { Logger, getLogger, setLogger } from "../../src/observability/logger.ts";
import { startMockTelegram, type MockTelegram } from "../helpers/mockAlerting.ts";

const TOKEN = "123456789:AAFakeFakeFakeFakeFakeFakeFakeFake00"; // invented
let tg: MockTelegram;
const prevLogger = getLogger();
beforeAll(() => {
  tg = startMockTelegram();
  setLogger(new Logger({ sink: { write: () => {} } }));
});
afterAll(() => {
  tg.stop();
  setLogger(prevLogger);
});
beforeEach(() => {
  tg.requests.length = 0;
});

/**
 * The tail + notifier over `db`, sending to the mock. deliver() = one tail poll + a bounded flush.
 * `now` (a simulated clock) goes to BOTH: the notifier's dedupe windows and the tail's 6 h look-back.
 */
function pipe(db: Database, now?: () => number) {
  const notifier = new Notifier({ sender: new TelegramSender({ botToken: TOKEN, chatId: "42", apiBase: tg.url, timeoutMs: 2_000 }), minIntervalMs: 1, retry: { baseMs: 5, capMs: 20 }, ...(now ? { now } : {}) });
  const tail = new AuditTail({ db, notifier, pollMs: 60_000, ...(now ? { now } : {}) });
  tail.start();
  return {
    async deliver(): Promise<string[]> {
      tail.poll();
      await notifier.flush(3_000);
      return tg.messages().map((m) => String(m.body.text));
    },
    stop() {
      tail.stop();
      notifier.stop();
    },
  };
}

/** The bootstrap / index.ts P1 sink, as written in production. */
const p1Sink = (db: Database) => (kind: string, payload: Record<string, unknown>) => auditRepo.append(db, "error", JSON.stringify(payload), "P1", `alert:P1:${kind}`);

function expectPage(text: string, kind: string): void {
  const l = ALERT_LABELS[kind]!;
  expect(l).toBeDefined();
  const label = l.label.replace(/^ACT BY HAND:\s*/, "");
  expect(text.toLowerCase()).toContain(escapeHtml(label).toLowerCase());
  if (l.action) expect(text).toContain(escapeHtml(l.action));
  expect(text).toContain(`<code>${kind}`);
}

describe("required pages reach Telegram", () => {
  it("no_session at 09:10 IST (manual login): the real SessionManager inside wireApp", async () => {
    let clock = new Date("2026-12-03T03:39:00.000Z"); // 09:09 IST, a Thursday
    const wired = wireApp({
      dbPath: ":memory:",
      auth: { password: "pw", sessionSecret: "s".repeat(32) },
      angel: { apiKey: "k", clientCode: "C1", mpin: "1111", totpSecret: "JBSWY3DPEHPK3PXP", restBaseUrl: "http://127.0.0.1:1", wsUrl: "ws://127.0.0.1:1" },
      resolver: buildResolver([{ token: "2885", symbol: "RELIANCE-EQ", name: "RELIANCE", exch_seg: "NSE", tick_size: "5.000000" }]),
      now: () => clock,
      isTradingDay: () => true,
      inbox: { autoStart: false },
      session: { autoMint: { enabled: false }, noSessionAlertAt: "09:10" },
    });
    const p = pipe(wired.db);
    try {
      await wired.sessionManager.tick();
      expect(await p.deliver()).toHaveLength(0);
      clock = new Date("2026-12-03T03:40:00.000Z"); // 09:10 IST
      await wired.sessionManager.tick();
      await wired.sessionManager.tick();
      const msgs = await p.deliver();
      expect(msgs).toHaveLength(1);
      expectPage(msgs[0]!, "no_session");
      expect(msgs[0]).toContain("URGENT");
      expect(tg.messages()[0]!.body.disable_notification).toBe(false); // loud
    } finally {
      p.stop();
      wired.tracer.stop();
      wired.app.rejects.stop();
      wired.db.close();
    }
  });

  it("boot_not_ready: the listen-first boot's not-ready timer", async () => {
    const db = openDb(":memory:");
    const p = pipe(db);
    try {
      await listenFirstBoot({
        listen: () => {},
        recover: () => Bun.sleep(80),
        startWorker: () => {},
        notReadyAfterMs: 20,
        onNotReady: (ms) => p1Sink(db)("boot_not_ready", { ms }),
        log: new Logger({ sink: { write: () => {} } }),
      });
      const msgs = await p.deliver();
      expect(msgs).toHaveLength(1);
      expectPage(msgs[0]!, "boot_not_ready");
    } finally {
      p.stop();
      db.close();
    }
  });

  it("scrip_master_stale: the loader falls back to yesterday's cache", async () => {
    const db = openDb(":memory:");
    const dir = mkdtempSync(join(tmpdir(), "r4-scrip-"));
    const p = pipe(db);
    try {
      const cachePath = join(dir, "scripmaster.json");
      writeFileSync(cachePath, JSON.stringify([{ token: "2885", symbol: "RELIANCE-EQ", name: "RELIANCE", exch_seg: "NSE", tick_size: "5.000000" }]));
      await loadInstrumentResolver({
        url: "http://127.0.0.1:1/master.json",
        cachePath,
        maxAgeMs: -1,
        fetchImpl: (() => Promise.reject(new Error("download refused"))) as unknown as typeof fetch,
        onStale: (why) => p1Sink(db)("scrip_master_stale", { why }),
      });
      const msgs = await p.deliver();
      expect(msgs).toHaveLength(1);
      expectPage(msgs[0]!, "scrip_master_stale");
      expect(msgs[0]).toContain("why: download refused");
    } finally {
      p.stop();
      db.close();
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it("fired_at_skew: the alert worker sees TradingView's fire time late, three times in a row", async () => {
    const db = openDb(":memory:");
    const T0 = Date.parse("2026-12-03T04:30:00.000Z");
    db.query(
      `INSERT INTO settings (id, kill_switch, max_open_positions, max_daily_loss, total_capital, trading_start, trading_end, webhook_secret, global_paper_mode)
       VALUES (1, 1, 5, 0, 1000000, '09:15', '15:15', 's', 1)`,
    ).run();
    for (const s of ["S1", "S2", "S3"]) symbolsRepo.upsert(db, { symbol: s, enabled: true, product: "MIS", qty: 1, slPct: 1, targetPct: 2, bandLowerPct: 0, bandUpperPct: 50 });
    const app = createApp({ broker: new MockBroker(), db, now: () => new Date(T0), auth: { password: "p", sessionSecret: "s".repeat(32) }, inbox: { maxAlertAgeS: 60 } });
    const p = pipe(db);
    try {
      for (const s of ["S1", "S2", "S3"]) {
        const res = await app.fetch(new Request("http://localhost/webhook", { method: "POST", body: JSON.stringify({ secret: "s", symbol: s, price: 100, barTime: s, action: "BUY", firedAt: new Date(T0 - 300_000).toISOString() }) }));
        expect(res.status).toBe(200);
        await app.worker.idle();
      }
      const msgs = await p.deliver();
      expect(msgs).toHaveLength(1); // the three alert_stale rows are P2: digest only
      expectPage(msgs[0]!, "fired_at_skew");
    } finally {
      p.stop();
      await app.worker.stop(1_000);
      app.rejects.stop();
      db.close();
    }
  });

  it("inbox backlog age: the health monitor", async () => {
    const db = openDb(":memory:");
    const now = new Date("2026-12-03T05:00:00.000Z");
    inboxRepo.insert(db, { traceId: null, idemKey: "k", receivedAt: new Date(now.getTime() - 300_000), receivedUs: null, sourceIp: null, body: "{}", symbol: "TCS", action: "BUY", barTime: "b", price: 1, strategyId: null, firedAt: null });
    const health = new HealthModel({
      db,
      now: () => now,
      worker: { isStarted: () => true, inFlight: () => 0 },
      inMarketHours: () => true,
      session: () => ({ validToday: true, state: "valid" }),
      thresholds: { backlogAlertMs: 120_000, processingAlertMs: 300_000, feedFreshMs: 60_000 },
    });
    const p = pipe(db);
    try {
      new HealthMonitor({ health, db, now: () => now, alert: p1Sink(db), notify: () => {}, isTradingDay: () => true, capitalAlertAt: "09:05" }).tick();
      const msgs = await p.deliver();
      expect(msgs).toHaveLength(1);
      expectPage(msgs[0]!, "inbox_backlog_stale");
      expect(msgs[0]).toContain("oldestReceivedS: 300");
    } finally {
      p.stop();
      db.close();
    }
  });

  it("calendar_coverage_low: the real square-off watchdog, at most once a day (many ticks, a restart)", async () => {
    const db = openDb(":memory:");
    const cal = new TradingCalendar({ completeUntil: "2026-12-31" });
    let clock = new Date("2026-12-03T04:00:00.000Z");
    const watchdog = () => new SquareOffWatchdog({ db, orderManager: {} as OrderManager, now: () => clock, calendar: cal, lanes: [] });
    const p = pipe(db, () => clock.getTime());
    // Audit rows carry the WALL clock (auditRepo.append): stamp each new page row with the simulated
    // time, as the dedupe windows and the tail's look-back use event time. Never the real date.
    const stampLatestPage = () =>
      db.query("UPDATE audit_log SET ts = ? WHERE id = (SELECT MAX(id) FROM audit_log WHERE reason = 'alert:P1:calendar_coverage_low')").run(clock.toISOString());
    try {
      const w = watchdog();
      await w.tick();
      await w.tick();
      await watchdog().tick(); // a restart the same day
      stampLatestPage();
      let msgs = await p.deliver();
      expect(msgs).toHaveLength(1);
      expectPage(msgs[0]!, "calendar_coverage_low");
      expect(msgs[0]).toContain("daysLeft: 28");
      clock = new Date("2026-12-04T04:00:00.000Z"); // the next day: one more
      await watchdog().tick();
      stampLatestPage();
      msgs = await p.deliver();
      expect(msgs).toHaveLength(2);
      expectPage(msgs[1]!, "calendar_coverage_low"); // the page itself (not a "catching up" note)
      expect(msgs[1]).toContain("daysLeft: 27");
    } finally {
      p.stop();
      db.close();
    }
  });

  // The act-by-hand pages and the feed / margin watchdogs: written exactly as their emitters write
  // them (bootstrap's exit-watchdog sink and the square-off's default sink: `alert:<level>:<code>`;
  // the FeedManager / MarginCache through bootstrap's alert sink; the worker's p1Once).
  const AS_EMITTED: { kind: string; payload: Record<string, unknown>; actByHand?: boolean; subject?: string }[] = [
    { kind: "squareoff_gave_up", payload: { positionId: 7, symbol: "RELIANCE", lane: "live", attempts: 3 }, actByHand: true, subject: "RELIANCE" },
    { kind: "stop_gap_flatten_exhausted", payload: { positionId: 8, symbol: "NIFTY", lane: "live" }, actByHand: true, subject: "NIFTY" },
    { kind: "exit_reprice_exhausted", payload: { positionId: 9, intentId: 3, role: "target", symbol: "BANKNIFTY", lane: "live", reprices: 3 }, actByHand: true, subject: "BANKNIFTY" },
    { kind: "ltp_no_ticks", payload: { subscriptions: 4 } },
    { kind: "ltp_symbol_stale", payload: { symbol: "TCS" }, subject: "TCS" },
    { kind: "order_updates_down", payload: { ms: 61_000 } },
    { kind: "feed_handshake_rejected", payload: { stream: "ltp", why: "401", session: "ok" } },
    { kind: "fut_margin_unavailable", payload: { symbol: "NIFTY", mode: "live", contract: "NFO:12345" }, subject: "NIFTY" },
    { kind: "margin_refresh_failed", payload: { contract: "NFO:12345", message: "timeout" } },
  ];
  for (const c of AS_EMITTED) {
    it(`${c.kind}${c.actByHand ? " (ACT BY HAND)" : ""}`, async () => {
      const db = openDb(":memory:");
      const p = pipe(db);
      try {
        auditRepo.append(db, "error", JSON.stringify(c.payload), "P1", `alert:P1:${c.kind}`);
        const msgs = await p.deliver();
        expect(msgs).toHaveLength(1);
        expectPage(msgs[0]!, c.kind);
        if (c.actByHand) expect(msgs[0]!.split("\n")[0]).toBe("<b>ACT BY HAND</b> · BasTrade P1");
        else expect(msgs[0]).not.toContain("ACT BY HAND");
        if (c.subject) expect(msgs[0]).toContain(c.subject);
      } finally {
        p.stop();
        db.close();
      }
    });
  }

  it("capital not confirmed at 09:05 (the morning ritual's other half)", async () => {
    const db = openDb(":memory:");
    symbolsRepo.upsert(db, { symbol: "TCS", enabled: true, product: "MIS", qty: 1, slPct: 1, targetPct: 2, bandLowerPct: 0, bandUpperPct: 50 });
    dayStateRepo.ensureToday(db, "2026-12-03");
    const now = new Date("2026-12-03T03:36:00.000Z"); // 09:06 IST
    const health = new HealthModel({ db, now: () => now, worker: { isStarted: () => true, inFlight: () => 0 }, inMarketHours: () => false, session: () => ({ validToday: true, state: "valid" }), thresholds: { backlogAlertMs: 120_000, processingAlertMs: 300_000, feedFreshMs: 60_000 } });
    const p = pipe(db);
    try {
      new HealthMonitor({ health, db, now: () => now, alert: p1Sink(db), notify: () => {}, isTradingDay: () => true, capitalAlertAt: "09:05" }).tick();
      const msgs = await p.deliver();
      expect(msgs).toHaveLength(1);
      expectPage(msgs[0]!, "capital_not_confirmed");
    } finally {
      p.stop();
      db.close();
    }
  });
});
