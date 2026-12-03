// Wave 2 R4 — startAlerting (src/notify/wiring.ts), the one call src/index.ts makes.
//   • alerting OFF (no TELEGRAM_*): nothing is sent, the audit tail does not even run, but the health
//     monitor still writes its P1 rows for the dashboard;
//   • a half-set config raises P1 alerting_misconfigured (never silent);
//   • ON: a P1 row is delivered; flush() (the drain) sends the last rows and stops everything.

import { describe, it, expect, afterAll, beforeAll } from "bun:test";
import { openDb } from "../../src/store/db.ts";
import { auditRepo, inboxRepo } from "../../src/store/repositories.ts";
import { alertingConfigFromEnv } from "../../src/config.ts";
import { startAlerting } from "../../src/notify/wiring.ts";
import { HealthModel } from "../../src/notify/health.ts";
import { TradingCalendar } from "../../src/util/calendar.ts";
import { Logger } from "../../src/observability/logger.ts";
import { startMockTelegram, type MockTelegram } from "../helpers/mockAlerting.ts";

const TOKEN = "123456789:AAFakeFakeFakeFakeFakeFakeFakeFake00"; // invented
const quiet = new Logger({ sink: { write: () => {} } });
let tg: MockTelegram;
beforeAll(() => {
  tg = startMockTelegram();
});
afterAll(() => tg.stop());

function setup(env: Record<string, string>, seed?: (db: ReturnType<typeof openDb>, now: Date) => void) {
  const db = openDb(":memory:");
  const now = new Date("2026-12-03T05:00:00.000Z");
  seed?.(db, now);
  const health = new HealthModel({ db, now: () => now, worker: { isStarted: () => true, inFlight: () => 0 }, inMarketHours: () => false, session: () => ({ validToday: true, state: "valid" }), thresholds: { backlogAlertMs: 120_000, processingAlertMs: 300_000, feedFreshMs: 60_000 } });
  const p1 = (kind: string, payload: Record<string, unknown>) => auditRepo.append(db, "error", JSON.stringify(payload), "P1", `alert:P1:${kind}`);
  const a = startAlerting({ cfg: alertingConfigFromEnv(env), instance: "test", db, health, now: () => now, isTradingDay: () => true, calendar: new TradingCalendar(), autoMint: false, p1, log: quiet });
  return { db, a, now };
}

describe("startAlerting", () => {
  it("OFF: nothing sent, no audit tail, but the monitor still writes its P1 rows", async () => {
    const before = tg.requests.length;
    const { db, a } = setup({}, (db, now) => {
      // A backlog 10 min old: the monitor's first tick (at start) pages it.
      inboxRepo.insert(db, { traceId: null, idemKey: "k", receivedAt: new Date(now.getTime() - 600_000), receivedUs: null, sourceIp: null, body: "{}", symbol: "TCS", action: "BUY", barTime: "b", price: 1, strategyId: null, firedAt: null });
    });
    try {
      expect(db.query("SELECT reason FROM audit_log WHERE reason = 'alert:P1:inbox_backlog_stale'").all()).toHaveLength(1);
      expect(db.query("SELECT * FROM notify_state").all()).toHaveLength(0); // the tail never started
      expect(a.stats().notifier).toMatchObject({ enabled: false, state: "off" });
      expect(await a.flush(100)).toBe(true);
      expect(tg.requests.length).toBe(before);
    } finally {
      db.close();
    }
  });

  it("a half-set Telegram config raises P1 alerting_misconfigured (shown in the dashboard)", async () => {
    const { db, a } = setup({ TELEGRAM_BOT_TOKEN: TOKEN });
    try {
      const rows = db.query<{ reason: string; payload: string }, []>("SELECT reason, payload FROM audit_log WHERE reason = 'alert:P1:alerting_misconfigured'").all();
      expect(rows).toHaveLength(1);
      expect(rows[0]!.payload).toContain("TELEGRAM_CHAT_ID");
      expect(rows[0]!.payload).not.toContain("AAFake");
      await a.flush(100);
    } finally {
      db.close();
    }
  });

  it("core_started is deduped (a crash loop does not send one per restart)", async () => {
    const { db, a } = setup({ TELEGRAM_BOT_TOKEN: TOKEN, TELEGRAM_CHAT_ID: "42", TELEGRAM_API_BASE: tg.url, NOTIFY_MIN_INTERVAL_MS: "100" });
    const before = tg.messages().length;
    try {
      a.coreStarted(1_000);
      await a.flush(2_000);
      const b = startAlerting({ cfg: alertingConfigFromEnv({ TELEGRAM_BOT_TOKEN: TOKEN, TELEGRAM_CHAT_ID: "42", TELEGRAM_API_BASE: tg.url }), instance: "test", db, health: new HealthModel({ db, now: () => new Date(), worker: { isStarted: () => true, inFlight: () => 0 }, inMarketHours: () => false, session: () => ({ validToday: true, state: "valid" }), thresholds: { backlogAlertMs: 120_000, processingAlertMs: 300_000, feedFreshMs: 60_000 } }), now: () => new Date(), isTradingDay: () => false, calendar: new TradingCalendar(), autoMint: false, p1: () => {}, log: quiet });
      b.coreStarted(1_000); // the next restart, seconds later
      await b.flush(1_000);
      expect(tg.messages().length - before).toBe(1);
    } finally {
      db.close();
    }
  });

  it("ON: a P1 row is delivered; flush() sends the last rows written just before the drain", async () => {
    const { db, a } = setup({ TELEGRAM_BOT_TOKEN: TOKEN, TELEGRAM_CHAT_ID: "42", TELEGRAM_API_BASE: tg.url, NOTIFY_POLL_MS: "200", NOTIFY_MIN_INTERVAL_MS: "100" });
    const before = tg.messages().length;
    try {
      auditRepo.append(db, "error", JSON.stringify({ symbol: "TCS" }), "P1", "alert:P1:ltp_symbol_stale");
      await tg.waitFor(before + 1);
      auditRepo.append(db, "error", JSON.stringify({ kind: "uncaught_exception", message: "boom" }), "P1", "alert:P1:process_crash");
      expect(await a.flush(3_000)).toBe(true); // no poll interval needed: flush polls once itself
      const texts = tg.messages().slice(before).map((m) => String(m.body.text));
      expect(texts).toHaveLength(2);
      expect(texts[1]).toContain("Core crashed");
      expect(texts[1]).toContain("message: boom");
    } finally {
      db.close();
    }
  });
});
