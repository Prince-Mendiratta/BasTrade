// R4 review HIGH-1 / MED-1 — the log-only failure paths that now page:
//   • supervisorTick: a throwing square-off / exit watchdog / paper day-lapse → P1 (throttled to one
//     row per 10 min per kind; the log line stays);
//   • the listen-first boot: a failed optional step → P1 boot_optional_step_failed;
//   • the drain: a worker / background that does not finish in time → P1 drain_timeout (written
//     before the final flush, so it is sent);
//   • the order poller reports success (the failure pager's episode end);
//   • POST /webhook: an AUTHENTICATED alert refused 503 because the inbox commit failed → a DIRECT,
//     sampled P1 (the DB cannot take the audit row).

import { describe, it, expect } from "bun:test";
import { wireApp } from "../../src/bootstrap.ts";
import { buildResolver } from "../../src/broker/instruments.ts";
import { makeShutdown, runRecovery } from "../../src/server/lifecycle.ts";
import { OrderPoller } from "../../src/broker/orderPoller.ts";
import { openDb } from "../../src/store/db.ts";
import { MockBroker } from "../../src/broker/mock.ts";
import { createApp } from "../../src/server/webhook.ts";
import { Logger, getLogger, setLogger } from "../../src/observability/logger.ts";

const quiet = new Logger({ sink: { write: () => {} } });

function wired() {
  return wireApp({
    dbPath: ":memory:",
    auth: { password: "pw", sessionSecret: "s".repeat(32) },
    angel: { apiKey: "k", clientCode: "C1", mpin: "1111", totpSecret: "JBSWY3DPEHPK3PXP", restBaseUrl: "http://127.0.0.1:1", wsUrl: "ws://127.0.0.1:1" },
    resolver: buildResolver([{ token: "2885", symbol: "RELIANCE-EQ", name: "RELIANCE", exch_seg: "NSE", tick_size: "5.000000" }]),
    isTradingDay: () => true,
    inbox: { autoStart: false },
  });
}

const p1Rows = (db: ReturnType<typeof openDb>, kind: string) =>
  db.query<{ payload: string }, [string]>("SELECT payload FROM audit_log WHERE reason = ?").all(`alert:P1:${kind}`);

describe("supervisorTick: tick-level failures page (throttled)", () => {
  it("a throwing square-off, exit watchdog and paper day-lapse each write ONE P1 row per 10 min", async () => {
    const prev = getLogger();
    setLogger(quiet);
    const w = wired();
    try {
      w.squareOff.tick = async () => {
        throw new Error("square-off broke");
      };
      w.exitWatchdog.tick = async () => {
        throw new Error("watchdog broke");
      };
      w.paper.lapseDayOrders = () => {
        throw new Error("lapse broke");
      };
      await w.supervisorTick();
      await w.supervisorTick();
      expect(p1Rows(w.db, "squareoff_error")).toHaveLength(1);
      expect(JSON.parse(p1Rows(w.db, "squareoff_error")[0]!.payload)).toMatchObject({ message: "square-off broke", where: "supervisor_tick" });
      expect(p1Rows(w.db, "exit_watchdog_error")).toHaveLength(1);
      expect(p1Rows(w.db, "paper_day_lapse_error")).toHaveLength(1);
    } finally {
      w.tracer.stop();
      w.app.rejects.stop();
      w.db.close();
      setLogger(prev);
    }
  });
});

describe("lifecycle: boot and drain failures page", () => {
  it("a failed optional boot step → P1 boot_optional_step_failed (and the boot goes on)", async () => {
    const alerts: { kind: string; payload: Record<string, unknown> }[] = [];
    const out = await runRecovery({
      loadInstruments: async () => {},
      optional: [{ name: "recorders", run: () => { throw new Error("disk"); } }],
      bootPass: async () => {},
      feeds: [{ name: "ltpFeed", run: () => { throw new Error("ws refused"); } }],
      mandatory: [],
      shuttingDown: () => false,
      log: quiet,
      alert: (kind, payload) => alerts.push({ kind, payload }),
    });
    expect(out).toBe("done");
    expect(alerts).toEqual([
      { kind: "boot_optional_step_failed", payload: { step: "recorders", message: "disk" } },
      { kind: "boot_optional_step_failed", payload: { step: "ltpFeed", message: "ws refused" } },
    ]);
  });

  it("a drain whose worker never finishes → P1 drain_timeout, raised BEFORE the final flush", async () => {
    const order: string[] = [];
    await makeShutdown({
      worker: { stop: () => new Promise<boolean>(() => {}) },
      stopBackground: () => {},
      backgroundIdle: async () => {},
      stopFeeds: () => {},
      stopServer: async () => {},
      flush: async () => void order.push("flush"),
      closeDb: () => {},
      exit: () => {},
      timeoutMs: 50,
      log: quiet,
      alert: (kind, payload) => order.push(`${kind}:${JSON.stringify(payload)}`),
    })("SIGTERM");
    expect(order[0]).toMatch(/^drain_timeout:.*"worker":true/);
    expect(order.at(-1)).toBe("flush");
  });
});

describe("OrderPoller reports success", () => {
  it("onSuccess after a good poll, onError after a failing one", async () => {
    let fail = false;
    const events: string[] = [];
    const poller = new OrderPoller({
      broker: { listOrders: async () => { if (fail) throw new Error("book"); return []; }, emitOrderUpdate: () => {} },
      intervalMs: 10,
      onError: () => events.push("error"),
      onSuccess: () => events.push("ok"),
    });
    poller.start();
    await Bun.sleep(35);
    fail = true;
    await Bun.sleep(35);
    poller.stop();
    expect(events).toContain("ok");
    expect(events).toContain("error");
  });
});

describe("POST /webhook: an authenticated alert the inbox could not store", () => {
  it("returns 503 (TradingView resends) and raises a DIRECT P1, sampled to one per minute", async () => {
    const prev = getLogger();
    setLogger(quiet);
    const db = openDb(":memory:");
    db.query(
      `INSERT INTO settings (id, kill_switch, max_open_positions, max_daily_loss, total_capital, trading_start, trading_end, webhook_secret, global_paper_mode)
       VALUES (1, 1, 5, 0, 1000000, '09:15', '15:15', 's', 1)`,
    ).run();
    const direct: { kind: string; payload: Record<string, unknown> }[] = [];
    const app = createApp({ broker: new MockBroker(), db, auth: { password: "p", sessionSecret: "s".repeat(32) }, inbox: { autoStart: false }, rejectFlushMs: 0, alertDirect: (kind, payload) => direct.push({ kind, payload }) });
    try {
      db.query("DROP TABLE alert_inbox").run(); // the commit now fails (as on SQLITE_FULL / BUSY)
      for (let i = 0; i < 5; i += 1) {
        const res = await app.fetch(new Request("http://localhost/webhook", { method: "POST", body: JSON.stringify({ secret: "s", symbol: "TCS", action: "BUY", barTime: String(i), price: 1 }) }));
        expect(res.status).toBe(503);
      }
      expect(direct).toHaveLength(1);
      expect(direct[0]).toMatchObject({ kind: "webhook_inbox_unavailable", payload: { symbol: "TCS" } });
      expect(String(direct[0]!.payload.message)).toContain("alert_inbox");
    } finally {
      app.rejects.stop();
      db.close();
      setLogger(prev);
    }
  });
});
