// Wave 2 R3a — live-entry readiness (the plan's item 4): a LIVE entry needs a session valid today, a
// fresh tick for its symbol and the order-update stream (or the poller). Otherwise the R2 worker
// HOLDS the alert (accepted, retried, still bounded by MAX_ALERT_AGE_S) — it neither skips it nor
// places on stale data. Paper is unchanged.

import { describe, it, expect, beforeEach, afterEach } from "bun:test";
import type { Database } from "bun:sqlite";
import { openDb } from "../../src/store/db.ts";
import { MockBroker } from "../../src/broker/mock.ts";
import { createApp, type AppDeps, type LiveReadiness } from "../../src/server/webhook.ts";
import { angelSessionRepo, dayStateRepo, inboxRepo, settingsRepo, symbolsRepo } from "../../src/store/repositories.ts";

const SECRET = "shared-secret";
const T0 = Date.parse("2026-05-25T04:30:00.000Z"); // Mon 10:00 IST
const TODAY = "2026-05-25";

let db: Database;
let broker: MockBroker;
let clock: number;
let app: ReturnType<typeof createApp>;

function seed(paper = false): void {
  db.query(
    `INSERT INTO settings (id, kill_switch, max_open_positions, max_daily_loss, total_capital, trading_start, trading_end, webhook_secret, global_paper_mode, paper_total_capital)
     VALUES (1, 1, 5, 0, 1000000, '09:15', '15:15', ?, ?, 1000000)`,
  ).run(SECRET, paper ? 1 : 0);
  for (const s of ["S1", "S2"]) {
    symbolsRepo.upsert(db, { symbol: s, enabled: true, product: "MIS", qty: 10, slPct: 1, targetPct: 2, bandLowerPct: 0, bandUpperPct: 50 });
  }
  dayStateRepo.ensureToday(db, TODAY);
  dayStateRepo.update(db, TODAY, { capitalConfirmed: true });
  angelSessionRepo.set(db, { jwtToken: "jwt", feedToken: "feed", generatedAt: new Date(T0).toISOString() });
}

function build(extra: Partial<AppDeps> = {}, inbox: AppDeps["inbox"] = {}): void {
  app = createApp({
    broker,
    db,
    now: () => new Date(clock),
    auth: { password: "p", sessionSecret: "s".repeat(32) },
    inbox: { holdRetryMs: 15, maxAlertAgeS: 60, ...inbox },
    ...extra,
  });
}
const post = (symbol: string, barTime: string) =>
  app.fetch(new Request("http://localhost/webhook", { method: "POST", body: JSON.stringify({ secret: SECRET, symbol, price: 2500, barTime, action: "BUY" }) }));
const entries = () => broker.getOrders().filter((o) => o.purpose === "entry");
const held = () => inboxRepo.listByState(db, ["received"]).map((r) => [r.symbol, r.heldReason]);

beforeEach(() => {
  db = openDb(":memory:");
  broker = new MockBroker();
  clock = T0;
});
afterEach(async () => {
  await app?.worker.stop(2000);
  db.close();
});

describe("live readiness — a missing / stale LTP HOLDS a live alert", () => {
  it("holdLiveOnMissingLtp: no fresh LTP → held 'ltp_unhealthy' (no order); the first fresh tick places it", async () => {
    seed();
    build({}, { holdLiveOnMissingLtp: true });
    await post("S1", "a");
    await Bun.sleep(60);
    expect(entries()).toEqual([]);
    expect(held()).toEqual([["S1", "ltp_unhealthy"]]);
    broker.setLtp("S1", 2500);
    await Bun.sleep(60);
    await app.worker.idle();
    expect(entries().map((o) => o.symbol)).toEqual(["S1"]);
  });

  it("still bounded by MAX_ALERT_AGE_S: a feed that never recovers ends 'stale', never traded", async () => {
    seed();
    build({}, { holdLiveOnMissingLtp: true });
    await post("S1", "a");
    await Bun.sleep(40);
    clock += 61_000;
    await Bun.sleep(60);
    await app.worker.idle();
    expect(entries()).toEqual([]);
    expect(inboxRepo.listByState(db, ["stale"]).map((r) => r.symbol)).toEqual(["S1"]);
  });

  it("without the flag (R2 behaviour): SKIP outside_price_band", async () => {
    seed();
    build();
    await post("S1", "a");
    await app.worker.idle();
    expect(inboxRepo.listByState(db, ["done"]).map((r) => r.reason)).toEqual(["outside_price_band"]);
  });

  it("paper lane is unchanged: a missing LTP is still a SKIP outside_price_band", async () => {
    seed(true);
    build({}, { holdLiveOnMissingLtp: true });
    await post("S1", "a");
    await app.worker.idle();
    expect(inboxRepo.listByState(db, ["done"]).map((r) => r.reason)).toEqual(["outside_price_band"]);
  });
});

describe("live readiness — ensureLiveEntriesReady(symbol)", () => {
  it("receives the alert's symbol; a per-symbol 'not ready' holds THAT row only (not the whole pass)", async () => {
    seed();
    broker.setLtp("S1", 2500);
    broker.setLtp("S2", 2500);
    const asked: (string | undefined)[] = [];
    build({
      ensureLiveEntriesReady: async (symbol?: string): Promise<LiveReadiness> => {
        asked.push(symbol);
        return symbol === "S1" ? { ready: false, reason: "ltp_unhealthy" } : { ready: true };
      },
    });
    await post("S1", "a");
    await post("S2", "a");
    await Bun.sleep(60);
    expect(asked).toContain("S1");
    expect(asked).toContain("S2");
    expect(entries().map((o) => o.symbol)).toEqual(["S2"]);
    expect(held()).toEqual([["S1", "ltp_unhealthy"]]);
  });

  it("order stream down → held; once it is back the alert places", async () => {
    seed();
    broker.setLtp("S1", 2500);
    let streamUp = false;
    build({
      ensureLiveEntriesReady: async (): Promise<LiveReadiness> => (streamUp ? { ready: true } : { ready: false, reason: "order_stream_down" }),
    });
    await post("S1", "a");
    await Bun.sleep(50);
    expect(held()).toEqual([["S1", "order_stream_down"]]);
    streamUp = true;
    await Bun.sleep(60);
    await app.worker.idle();
    expect(entries().map((o) => o.symbol)).toEqual(["S1"]);
  });
});
