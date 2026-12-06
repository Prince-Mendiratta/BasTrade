// Wave 2 R4 — alerting end to end, on the PRODUCTION wiring (wireApp + startAlerting, a file DB with
// WAL + synchronous=FULL) against a LOCAL mock Telegram (never api.telegram.org):
//
//   1. a P1 raised in the core (the SessionManager's 09:10 no_session) → exactly ONE sendMessage;
//   2. the same P1 again → still one (deduped);
//   3. the mock answers 500 → the notifier retries and the message is delivered;
//   4. webhook → 200 latency is unchanged: A (alerting off) vs B (alerting on while Telegram is slow
//      AND failing, with a 300-alert backlog being collapsed and retried and a P1 trickle). Both runs
//      write the same P1 trickle; only R4's work differs. The medians and p95s are printed.

import { describe, it, expect } from "bun:test";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { wireApp } from "../../src/bootstrap.ts";
import { buildResolver, type ScripMasterRow } from "../../src/broker/instruments.ts";
import { alertingConfigFromEnv } from "../../src/config.ts";
import { startAlerting } from "../../src/notify/wiring.ts";
import { auditRepo, dayStateRepo, symbolsRepo } from "../../src/store/repositories.ts";
import { TradingCalendar } from "../../src/util/calendar.ts";
import { Logger, getLogger, setLogger } from "../../src/observability/logger.ts";
import { percentile } from "../../src/util/percentile.ts";
import { startMockTelegram } from "../helpers/mockAlerting.ts";

const TOKEN = "123456789:AAFakeFakeFakeFakeFakeFakeFakeFake00"; // invented
const N = 150;
const ROWS: ScripMasterRow[] = [{ token: "2885", symbol: "RELIANCE-EQ", name: "RELIANCE", exch_seg: "NSE", tick_size: "5.000000" }];

describe("alerting e2e (production wiring, mock Telegram)", () => {
  it("P1 → one Telegram message; a repeat is deduped; a 500 is retried; webhook latency unchanged", async () => {
    const prevLog = getLogger();
    setLogger(new Logger({ sink: { write: () => {} } }));
    const dir = mkdtempSync(join(tmpdir(), "bastrade-r4-e2e-"));
    const tg = startMockTelegram();
    const clock = new Date("2026-12-03T03:42:00.000Z"); // Thu 09:12 IST: past the 09:10 no-session alarm
    const wired = wireApp({
      dbPath: join(dir, "e2e.db"),
      auth: { password: "pw", sessionSecret: "s".repeat(32) },
      angel: { apiKey: "k", clientCode: "C1", mpin: "1111", totpSecret: "JBSWY3DPEHPK3PXP", restBaseUrl: "http://127.0.0.1:1", wsUrl: "ws://127.0.0.1:1" },
      resolver: buildResolver(ROWS),
      now: () => clock,
      isTradingDay: () => true,
      inbox: { autoStart: false }, // webhook → 200 is the intake commit; the decide path is not measured here
      session: { autoMint: { enabled: false }, noSessionAlertAt: "09:10" },
    });
    const db = wired.db;
    let trickle: ReturnType<typeof setInterval> | null = null;
    let alerting: ReturnType<typeof startAlerting> | null = null;
    try {
      expect(db.query<{ journal_mode: string }, []>("PRAGMA journal_mode").get()!.journal_mode).toBe("wal");
      db.query("UPDATE settings SET webhook_secret = 's', kill_switch = 1").run();
      for (let i = 0; i < 2 * N; i += 1) symbolsRepo.upsert(db, { symbol: `S${i}`, enabled: true, product: "MIS", qty: 1, slPct: 1, targetPct: 2, bandLowerPct: 0, bandUpperPct: 50 });
      dayStateRepo.ensureToday(db, "2026-12-03");
      dayStateRepo.update(db, "2026-12-03", { capitalConfirmed: true });
      const p1 = (kind: string, payload: Record<string, unknown>) => auditRepo.append(db, "error", JSON.stringify(payload), "P1", `alert:P1:${kind}`);

      let seq = 0;
      const startTrickle = () => {
        trickle = setInterval(() => p1("ltp_symbol_stale", { symbol: `T${seq++}` }), 50);
      };
      const stopTrickle = () => {
        if (trickle) clearInterval(trickle);
        trickle = null;
      };
      const webhookRun = async (offset: number): Promise<number[]> => {
        const us: number[] = [];
        for (let i = 0; i < N; i += 1) {
          const req = new Request("http://localhost/webhook", { method: "POST", body: JSON.stringify({ secret: "s", symbol: `S${offset + i}`, price: 100, barTime: `b${offset + i}`, action: "BUY" }) });
          const t0 = performance.now();
          const res = await wired.app.fetch(req);
          us.push((performance.now() - t0) * 1000);
          if (res.status !== 200) throw new Error(`webhook status ${res.status}`);
          await Bun.sleep(2); // let the timers (tail, notifier, trickle) interleave with the requests
        }
        return us;
      };

      // ── A: alerting OFF (the pre-R4 core), with the P1 trickle ──
      startTrickle();
      const baseline = await webhookRun(0);
      stopTrickle();

      // ── alerting ON ──
      const cfg = alertingConfigFromEnv({ TELEGRAM_BOT_TOKEN: TOKEN, TELEGRAM_CHAT_ID: "42", TELEGRAM_API_BASE: tg.url, NOTIFY_POLL_MS: "200", NOTIFY_MIN_INTERVAL_MS: "100" });
      expect(cfg.telegram).not.toBeNull();
      alerting = startAlerting({ cfg, instance: "test", db, health: wired.health, now: () => clock, isTradingDay: () => true, calendar: new TradingCalendar(), autoMint: false, p1 });

      // 1. A P1 in the core: the SessionManager's no_session alarm (manual login, 09:12, no session).
      await wired.sessionManager.tick();
      await tg.waitFor(1);
      await Bun.sleep(700); // > 3 polls: nothing else may arrive
      expect(tg.requests).toHaveLength(1);
      const first = String(tg.messages()[0]!.body.text);
      expect(first).toContain("No Angel session");
      expect(first).toContain("Press Start the day on the Today page.");
      expect(first.startsWith("[test] <b>URGENT</b>")).toBe(true);

      // 2. The same P1 again (another emitter, or a restart re-raising it) → deduped.
      p1("no_session", { autoMint: false, lastError: null });
      await wired.sessionManager.tick();
      await Bun.sleep(700);
      expect(tg.requests).toHaveLength(1);
      expect(alerting.stats().notifier.suppressed).toBe(1);

      // 3. Telegram answers 500 once → retried (backoff ≥ 1 s) → delivered.
      tg.failNext(500);
      p1("boot_not_ready", { ms: 60_000 });
      await tg.waitFor(3, 10_000);
      const boot = tg.messages().filter((m) => String(m.body.text).includes("Core not ready"));
      expect(boot).toHaveLength(2); // the 500, then the retry
      expect(alerting.stats().notifier).toMatchObject({ sent: 2, failed: 1, pending: 0 });

      // ── B: alerting ON while Telegram is slow AND failing: a 300-alert backlog + the same trickle ──
      tg.setDelay(300);
      tg.failNext(500, 10_000);
      for (let i = 0; i < 300; i += 1) p1("ltp_symbol_stale", { symbol: `B${i}` });
      // B is only meaningful once the notifier IS failing and retrying: wait for that (bounded),
      // instead of hoping the run lasts long enough (it did on a slow disk; on tmpfs it did not).
      const retryingBy = performance.now() + 10_000;
      for (;;) {
        const n = alerting.stats().notifier;
        if ((n.failed >= 2 && n.state === "retrying") || performance.now() > retryingBy) break;
        await Bun.sleep(20);
      }
      startTrickle();
      const storm = await webhookRun(N);
      stopTrickle();
      const st = alerting.stats().notifier;
      expect(st.failed).toBeGreaterThan(1); // the notifier really was retrying during B
      expect(st.state).toBe("retrying");

      const ms = (us: number) => (us / 1000).toFixed(2);
      const p50a = percentile(baseline, 0.5)!;
      const p95a = percentile(baseline, 0.95)!;
      const p50b = percentile(storm, 0.5)!;
      const p95b = percentile(storm, 0.95)!;
      console.log(
        `[r4-latency] webhook→200 (file DB WAL+FULL, ${N} each): alerting OFF p50 ${ms(p50a)} ms / p95 ${ms(p95a)} ms; ` +
          `alerting ON + Telegram slow+failing + 300-alert backlog p50 ${ms(p50b)} ms / p95 ${ms(p95b)} ms; notifier ${JSON.stringify({ sent: st.sent, failed: st.failed, pending: st.pending, state: st.state })}`,
      );
      // Unchanged: the same order of magnitude (a shared VM's disk is noisy; the fsync dominates).
      expect(p50b).toBeLessThan(p50a * 2 + 2_000);
      expect(p95b).toBeLessThan(Math.max(p95a * 3, p95a + 10_000));
      expect(p95b).toBeLessThan(250_000);
    } finally {
      if (trickle) clearInterval(trickle);
      tg.setDelay(0);
      if (alerting) await alerting.flush(200);
      tg.stop();
      wired.tracer.stop();
      wired.app.rejects.stop();
      db.close();
      rmSync(dir, { recursive: true, force: true });
      setLogger(prevLog);
    }
  }, 60_000);
});
