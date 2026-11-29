// R3 deadline follow-ups (review-r3b):
//   1. the dashboard / API / futures CLI cap the square-off times at (deadline − SQUAREOFF_DEADLINE_
//      MARGIN_S), rounded DOWN to whole minutes — 15:08 (EQ) and 15:13 (FUT) with the default 60 s
//      margin — through ONE shared validator (a 15:09 / 15:14 setting would always be "missed");
//   2. the supervisor's own re-arm never places a FUTURES stop inside SmartAPI's 15:15–15:20
//      order-entry block: one P1, the row left to Angel's 15:20 F&O RMS (same helper as N2).

import { describe, it, expect, beforeEach, afterEach } from "bun:test";
import type { Database } from "bun:sqlite";
import { openDb } from "../../src/store/db.ts";
import { MockBroker } from "../../src/broker/mock.ts";
import { createApp } from "../../src/server/webhook.ts";
import { OrderManager } from "../../src/execution/orderManager.ts";
import { PositionSupervisor, type SupervisorAlert } from "../../src/execution/supervisor.ts";
import { inSmartApiEntryBlock, latestSquareOffTime, validateEodOrder } from "../../src/execution/eodTimes.ts";
import { dayStateRepo, settingsRepo } from "../../src/store/repositories.ts";
import { settledFetch } from "../helpers/settle.ts";

const ist = (hhmm: string, date = "2026-11-30") => new Date(`${date}T${hhmm}:00.000+05:30`);

describe("the square-off time cap (deadline − margin, whole minutes)", () => {
  it("latestSquareOffTime: 15:08 / 15:13 at the default 60 s; 15:09 / 15:14 with no margin; 15:08 at 90 s, 15:12 at 120 s", () => {
    expect(latestSquareOffTime("EQ")).toBe("15:08");
    expect(latestSquareOffTime("FUT")).toBe("15:13");
    expect(latestSquareOffTime("EQ", 0)).toBe("15:09");
    expect(latestSquareOffTime("FUT", 0)).toBe("15:14");
    expect(latestSquareOffTime("EQ", 90)).toBe("15:08"); // 15:08:30 rounded down
    expect(latestSquareOffTime("FUT", 120)).toBe("15:12");
  });

  it("the shared validator refuses 15:09 / 15:14 and accepts 15:08 / 15:13 (the futures CLI uses it too)", () => {
    expect(validateEodOrder({ squareOffTime: "15:09" })).toContain("15:08");
    expect(validateEodOrder({ squareOffTime: "15:08" })).toBeNull();
    expect(validateEodOrder({ futSquareOffTime: "15:14" })).toContain("15:13");
    expect(validateEodOrder({ futSquareOffTime: "15:13" })).toBeNull();
    expect(validateEodOrder({ squareOffTime: "15:09" }, 0)).toBeNull();
  });

  describe("the dashboard API", () => {
    let db: Database;
    let fetch: (r: Request) => Promise<Response>;
    let cookie: string;
    beforeEach(async () => {
      db = openDb(":memory:");
      settingsRepo.ensureDefault(db);
      fetch = settledFetch(createApp({ broker: new MockBroker(), db, now: () => ist("10:00"), auth: { password: "pw", sessionSecret: "s".repeat(32) } }), db);
      const res = await fetch(new Request("http://localhost/api/login", { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ password: "pw" }) }));
      cookie = res.headers.get("set-cookie")!.split(";")[0]!;
    });
    afterEach(() => db.close());
    const put = (body: unknown) =>
      fetch(new Request("http://localhost/api/settings", { method: "PUT", headers: { "content-type": "application/json", cookie }, body: JSON.stringify(body) }));

    it("PUT squareOffTime 15:09 / futSquareOffTime 15:14 → 400 (nothing stored); 15:08 / 15:13 → 200", async () => {
      expect((await put({ squareOffTime: "15:09" })).status).toBe(400);
      expect((await put({ futSquareOffTime: "15:14" })).status).toBe(400);
      expect(settingsRepo.get(db)).toMatchObject({ squareOffTime: "15:00", futSquareOffTime: "15:10" });
      expect((await put({ squareOffTime: "15:08", futSquareOffTime: "15:13" })).status).toBe(200);
      expect(settingsRepo.get(db)).toMatchObject({ squareOffTime: "15:08", futSquareOffTime: "15:13" });
    });
  });
});

describe("the SmartAPI entry block helper", () => {
  it("[15:15, 15:20) IST only", () => {
    expect(inSmartApiEntryBlock(ist("15:14"))).toBe(false);
    expect(inSmartApiEntryBlock(new Date(ist("15:14").getTime() + 59_000))).toBe(false);
    expect(inSmartApiEntryBlock(ist("15:15"))).toBe(true);
    expect(inSmartApiEntryBlock(new Date(ist("15:19").getTime() + 59_000))).toBe(true);
    expect(inSmartApiEntryBlock(ist("15:20"))).toBe(false);
  });
});

describe("the supervisor never re-arms a FUTURES stop inside SmartAPI's 15:15–15:20 block", () => {
  let db: Database;
  let broker: MockBroker;
  let mgr: OrderManager;
  let alerts: SupervisorAlert[];
  let clock: Date;
  beforeEach(() => {
    db = openDb(":memory:");
    settingsRepo.ensureDefault(db);
    dayStateRepo.ensureToday(db, "2026-11-30");
    broker = new MockBroker();
    broker.setLtp("NIFTY29DEC26FUT", 25000);
    alerts = [];
    clock = ist("15:16");
    mgr = new OrderManager(broker, db, () => clock, undefined, undefined, { unknownLookup: { sleep: async () => {} } });
  });
  afterEach(() => db.close());

  function nakedFut(product: "MIS" | "NRML" = "NRML"): number {
    const id = Number(
      db.query(
        `INSERT INTO positions (symbol, qty, entry_price, sl_price, target_price, product, status, opened_at, mode, side, sl_pct, target_pct, entry_order_id,
           inst_kind, inst_underlying, inst_exchange, inst_token, inst_tradingsymbol, inst_expiry, inst_lot_size, inst_tick_size, entry_qty)
         VALUES ('NIFTY29DEC26FUT', 65, 25000, 24750, 25500, ?, 'open', ?, 'live', 'LONG', 1, 2, 'E1', 'FUT', 'NIFTY', 'NFO', '58875', 'NIFTY29DEC26FUT', '2026-12-29', 65, 0.1, 65)`,
      ).run(product, ist("10:00").toISOString()).lastInsertRowid,
    );
    broker.setNetPositions([{ symbol: "NIFTY29DEC26FUT", qty: 65, product, instrument: { exchange: "NFO", token: "58875" } }]);
    return id;
  }
  const pass = () => {
    clock = new Date(clock.getTime() + 60_000);
    return new PositionSupervisor({ db, broker, orderManager: mgr, now: () => clock, alert: (a) => void alerts.push(a), inTradingWindow: () => true }).runOnce();
  };

  it("15:16 / 15:17: no stop order (it would be rejected), ONE P1 — then at 15:21 the stop is re-armed", async () => {
    const id = nakedFut();
    clock = ist("15:15");
    await pass(); // 15:16
    await pass(); // 15:17
    expect(broker.getOrders()).toHaveLength(0);
    expect(alerts.filter((a) => a.code === "fut_entry_block_hold")).toHaveLength(1);
    expect(alerts.filter((a) => a.code === "fut_entry_block_hold")[0]!.level).toBe("P1");
    clock = ist("15:20");
    await pass(); // 15:21 — orders accepted again
    expect(broker.getOrders().filter((o) => o.type === "STOP_LOSS")).toHaveLength(1);
    void id;
  });

  it("an EQUITY row at 15:16 is unaffected (re-armed as before)", async () => {
    db.query(
      `INSERT INTO positions (symbol, qty, entry_price, sl_price, target_price, product, status, opened_at, mode, side, sl_pct, target_pct, entry_order_id)
       VALUES ('RELIANCE', 10, 2500, 2475, 2550, 'CNC', 'open', ?, 'live', 'LONG', 1, 2, 'E1')`,
    ).run(ist("10:00").toISOString());
    broker.setLtp("RELIANCE", 2500);
    broker.setNetPositions([{ symbol: "RELIANCE", qty: 10, product: "CNC" }]);
    clock = ist("15:15");
    await pass();
    expect(broker.getOrders().filter((o) => o.type === "STOP_LOSS")).toHaveLength(1);
    expect(alerts.map((a) => a.code)).not.toContain("fut_entry_block_hold");
  });
});
