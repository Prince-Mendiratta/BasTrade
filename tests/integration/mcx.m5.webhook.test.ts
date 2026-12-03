// MCX M5 — the webhook side of the alert contract's `exchange` field (03 §3.7).
//
//   • an MCX alert ({{exchange}} MCX) is stored under the config key MCX:<ticker>, and its idempotency
//     key is MCX:<ticker>:<action>:<barTime>;
//   • an NSE alert and an exchange-less one produce EXACTLY today's key (symbol:action:barTime), so they
//     dedupe each other as before;
//   • the same ticker and bar on MCX and on NSE never dedupe each other (different keys);
//   • an unknown exchange is 400 invalid_exchange before any key is burned (nothing stored);
//   • still ONE commit per alert (the hot path gains no I/O).

import { afterEach, beforeEach, describe, expect, it } from "bun:test";
import type { Database } from "bun:sqlite";
import { openDb } from "../../src/store/db.ts";
import { MockBroker } from "../../src/broker/mock.ts";
import { createApp } from "../../src/server/webhook.ts";
import { angelSessionRepo, dayStateRepo, inboxRepo } from "../../src/store/repositories.ts";
import { countCommits } from "../helpers/commitCounter.ts";
import { Logger, getLogger, setLogger } from "../../src/observability/logger.ts";
import { TraceRecorder, type TraceEventRow } from "../../src/observability/trace.ts";

const SECRET = "m5-secret";
const NOW = new Date("2026-12-09T04:30:00.000Z"); // Wed 10:00 IST
const TODAY = "2026-12-09";
const BAR = "2026-12-09T04:25:00Z";

function seed(db: Database): void {
  db.query(
    `INSERT INTO settings (id, kill_switch, max_open_positions, max_daily_loss, total_capital, trading_start, trading_end, webhook_secret, global_paper_mode)
     VALUES (1, 1, 5, 0, 1000000, '09:15', '15:15', ?, 0)`,
  ).run(SECRET);
  dayStateRepo.ensureToday(db, TODAY);
  angelSessionRepo.set(db, { jwtToken: "jwt", feedToken: "feed", generatedAt: NOW.toISOString() });
}

const alert = (over: Record<string, unknown> = {}) => ({ secret: SECRET, symbol: "CRUDEOIL1!", price: 6000, barTime: BAR, action: "BUY", strategyId: "kk-v9", ...over });
const keys = (db: Database): string[] => db.query<{ key: string }, []>("SELECT key FROM idempotency ORDER BY rowid").all().map((r) => r.key);
const inboxCount = (db: Database): number => db.query<{ n: number }, []>("SELECT COUNT(*) AS n FROM alert_inbox").get()!.n;

describe("MCX M5 — the webhook keys an alert by its exchange", () => {
  let db: Database;
  let app: ReturnType<typeof createApp>;

  beforeEach(() => {
    db = openDb(":memory:");
    seed(db);
    // The worker never runs here: these tests pin the INTAKE only (what was stored, under which key).
    app = createApp({ broker: new MockBroker(), db, now: () => NOW, inbox: { autoStart: false }, auth: { password: "pw", sessionSecret: "s".repeat(32) } });
  });
  afterEach(async () => {
    await app.worker.stop(1000);
    db.close();
  });

  const post = (body: unknown) =>
    app.fetch(new Request("http://localhost/webhook", { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify(body) }));

  it("an MCX alert is stored under MCX:<ticker> with the key MCX:<ticker>:BUY:<bar>, and the {{exchange}} kept", async () => {
    const res = await post(alert({ exchange: "MCX" }));
    expect(res.status).toBe(200);
    const json = (await res.json()) as { accepted: boolean; id: number };
    expect(json.accepted).toBe(true);
    expect(inboxRepo.get(db, json.id)).toMatchObject({ symbol: "MCX:CRUDEOIL1!", exchange: "MCX", action: "BUY", state: "received" });
    expect(keys(db)).toEqual([`MCX:CRUDEOIL1!:BUY:${BAR}`]);
  });

  it("lower case and padding are normalised (TradingView sends upper case; a hand-typed body may not)", async () => {
    await post(alert({ exchange: " mcx " }));
    expect(inboxRepo.recent(db, 1)[0]).toMatchObject({ symbol: "MCX:CRUDEOIL1!", exchange: "MCX" });
  });

  it("a delayed MCX chart (MCX_DLY / MCX_DL) still routes to the MCX row (its EXIT must close the MCX position)", async () => {
    await post(alert({ exchange: "MCX_DLY", action: "EXIT" }));
    await post(alert({ exchange: "MCX_DL", action: "EXIT", barTime: "2026-12-09T04:30:00Z" }));
    expect(inboxRepo.recent(db, 2).map((r) => [r.symbol, r.exchange])).toEqual([
      ["MCX:CRUDEOIL1!", "MCX_DL"],
      ["MCX:CRUDEOIL1!", "MCX_DLY"],
    ]);
  });

  it("exchange NSE and an absent exchange give today's key exactly — the second one is a DUPLICATE of the first", async () => {
    const a = await post(alert({ symbol: "RELIANCE", price: 2500, exchange: "NSE" }));
    expect(((await a.json()) as { accepted: boolean }).accepted).toBe(true);
    expect(inboxRepo.recent(db, 1)[0]).toMatchObject({ symbol: "RELIANCE", exchange: "NSE" });
    expect(keys(db)).toEqual([`RELIANCE:BUY:${BAR}`]);
    const bare = alert({ symbol: "RELIANCE", price: 2500 }); // no exchange field at all
    const b = await post(bare);
    expect(await b.json()).toMatchObject({ accepted: false, duplicate: true, reason: "duplicate" });
    // …and the other way round, on another bar: absent first, then NSE.
    const bar2 = "2026-12-09T04:20:00Z";
    expect(((await (await post({ ...bare, barTime: bar2 })).json()) as { accepted: boolean }).accepted).toBe(true);
    expect(await (await post(alert({ symbol: "RELIANCE", price: 2500, exchange: "NSE", barTime: bar2 }))).json()).toMatchObject({ duplicate: true });
    expect(keys(db)).toEqual([`RELIANCE:BUY:${BAR}`, `RELIANCE:BUY:${bar2}`]);
    // BSE and a delayed NSE chart keep the bare key too.
    await post(alert({ symbol: "SBIN", exchange: "BSE" }));
    await post(alert({ symbol: "ITC", exchange: "NSE_DLY" }));
    expect(inboxRepo.recent(db, 2).map((r) => r.symbol)).toEqual(["ITC", "SBIN"]);
  });

  it("the same ticker and bar on MCX and without an exchange never dedupe each other (different rows, different keys)", async () => {
    const mcx = (await (await post(alert({ exchange: "MCX" }))).json()) as { accepted: boolean };
    const bare = alert(); // no exchange field at all
    const plain = (await (await post(bare)).json()) as { accepted: boolean };
    expect([mcx.accepted, plain.accepted]).toEqual([true, true]);
    expect(keys(db)).toEqual([`MCX:CRUDEOIL1!:BUY:${BAR}`, `CRUDEOIL1!:BUY:${BAR}`]);
    expect(inboxRepo.recent(db, 2).map((r) => r.symbol).sort()).toEqual(["CRUDEOIL1!", "MCX:CRUDEOIL1!"]);
  });

  it("an unknown exchange is 400 invalid_exchange and stores nothing (no key burned): the corrected alert is then accepted", async () => {
    for (const exchange of ["NFO", "NCO", "NSEIX", "CBOT", "MCX_X", "MCX:", 7]) {
      const res = await post(alert({ exchange }));
      expect(res.status).toBe(400);
      expect(await res.json()).toEqual({ ok: false, error: "invalid_exchange" });
    }
    expect(inboxCount(db)).toBe(0);
    expect(keys(db)).toEqual([]);
    const ok = await post(alert({ exchange: "MCX" }));
    expect(((await ok.json()) as { accepted: boolean }).accepted).toBe(true);
  });

  it("review 3: a ':' in a NON-MCX ticker is 400 invalid_symbol, stored nowhere — a bare alert can never burn an MCX idempotency key", async () => {
    for (const body of [alert({ symbol: "MCX:CRUDEOIL1!" }), alert({ symbol: "MCX:CRUDEOIL1!", exchange: "NSE" }), alert({ symbol: "NSE:RELIANCE", exchange: "NSE" }), alert({ symbol: "MCX:CRUDEOIL1!", exchange: "BSE_DLY" })]) {
      const res = await post(body);
      expect(res.status).toBe(400);
      expect(await res.json()).toEqual({ ok: false, error: "invalid_symbol" });
    }
    expect(inboxCount(db)).toBe(0);
    expect(keys(db)).toEqual([]);
    // The real MCX alert of that bar is then accepted under its key (nothing was burned).
    const ok = (await (await post(alert({ exchange: "MCX" }))).json()) as { accepted: boolean };
    expect(ok.accepted).toBe(true);
    expect(keys(db)).toEqual([`MCX:CRUDEOIL1!:BUY:${BAR}`]);
    // An MCX alert's own ticker is never rewritten: a ':' there only makes a key no row has (harmless).
    expect((await post(alert({ exchange: "MCX", symbol: "MCX:CRUDEOIL1!" }))).status).toBe(200);
  });

  it("review 1: a 400 invalid_exchange is diagnosable — a rate-limited warn and the trace mark carry the (clipped) exchange and symbol", async () => {
    const lines: string[] = [];
    const prev = getLogger();
    setLogger(new Logger({ sink: { write: (l: string) => lines.push(l) } }));
    const tdb = openDb(":memory:");
    seed(tdb);
    const tracer = new TraceRecorder({ db: tdb, flushIntervalMs: 0 });
    const tapp = createApp({ broker: new MockBroker(), db: tdb, now: () => NOW, tracer, inbox: { autoStart: false }, auth: { password: "pw", sessionSecret: "s".repeat(32) } });
    try {
      const send = (exchange: unknown, symbol = "CRUDEOIL1!") =>
        tapp.fetch(new Request("http://localhost/webhook", { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify(alert({ exchange, symbol })) }));
      const first = await send("NFO");
      expect(first.status).toBe(400);
      for (let i = 0; i < 8; i++) await send("X".repeat(100), "Y".repeat(100));
      const warns = lines.map((l) => JSON.parse(l) as Record<string, unknown>).filter((l) => l.event === "webhook_invalid_exchange");
      expect(warns[0]).toMatchObject({ level: "warn", exchange: "NFO", symbol: "CRUDEOIL1!" });
      expect(warns.length).toBeLessThanOrEqual(5); // sampled like every unauthenticated reject
      expect(String(warns[1]!.exchange).length).toBeLessThanOrEqual(64); // clipped
      expect(String(warns[1]!.symbol).length).toBeLessThanOrEqual(64);
      tracer.flush();
      const traceId = first.headers.get("x-trace-id")!;
      const parsed = tdb.query<TraceEventRow, [string]>("SELECT * FROM trace_events WHERE trace_id = ? AND stage = 'webhook.parsed'").get(traceId);
      expect(JSON.parse(parsed!.attrs!)).toMatchObject({ error: "invalid_exchange", exchange: "NFO", symbol: "CRUDEOIL1!" });
    } finally {
      setLogger(prev);
      await tapp.worker.stop(1000);
      tdb.close();
    }
  });

  it("still ONE commit per alert on the MCX path (audit + inbox + key)", async () => {
    const c = countCommits(db);
    try {
      await post(alert({ exchange: "MCX" }));
      expect(c.count()).toBe(1);
    } finally {
      c.restore();
    }
  });
});
