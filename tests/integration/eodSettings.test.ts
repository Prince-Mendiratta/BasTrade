// Wave 2 R3b — the end-of-day settings (THE TRADER'S DECISION; defaults are a proposal):
//   lastEntryTime    14:55  no new entry after this (IST), separate from the square-off time
//   squareOffTime    15:00  our own MIS equity square-off — BEFORE Angel's 15:10 auto square-off
//   futSquareOffTime 15:10  our own MIS futures square-off — before Angel's 15:20 F&O cut-off
// The engine's entry window ends at the EARLIER of tradingEnd and lastEntryTime (decide()'s
// signature is unchanged: it reads the stored settings), and the alert worker refuses entries
// on a non-trading day (the NSE calendar).

import { describe, it, expect, beforeEach, afterEach } from "bun:test";
import { Database } from "bun:sqlite";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { openDb } from "../../src/store/db.ts";
import { decide } from "../../src/engine/decide.ts";
import type { DayState, Settings, Signal, SymbolConfig } from "../../src/engine/types.ts";
import { MockBroker } from "../../src/broker/mock.ts";
import { createApp } from "../../src/server/webhook.ts";
import { angelSessionRepo, dayStateRepo, inboxRepo, settingsRepo, symbolsRepo } from "../../src/store/repositories.ts";
import { TradingCalendar } from "../../src/util/calendar.ts";
import { settledFetch } from "../helpers/settle.ts";

const SECRET = "shared-secret";
/** 14:55 / 14:56 IST on Mon 30 Nov 2026. */
const AT_1455 = new Date("2026-11-30T09:25:00.000Z");
const AT_1456 = new Date("2026-11-30T09:26:00.000Z");

const signal: Signal = { secret: SECRET, symbol: "RELIANCE", price: 2500, barTime: "1764494700", action: "BUY" };
const cfg: SymbolConfig = { symbol: "RELIANCE", enabled: true, product: "MIS", qty: 10, slPct: 1, targetPct: 2, bandLowerPct: 2, bandUpperPct: 2 };
const base: Settings = {
  killSwitch: true, maxOpenPositions: 5, maxDailyLoss: 0, totalCapital: 1_000_000, tradingStart: "09:15", tradingEnd: "15:15",
  webhookSecret: SECRET, globalPaperMode: false, paperTotalCapital: 0,
};
const day: DayState = {
  date: "2026-11-30", realizedPnl: 0, deployedCapital: 0, tradesCount: 0, halted: false, capitalConfirmed: true, stoppedOutToday: [],
  paperRealizedPnl: 0, paperDeployedCapital: 0, paperTradesCount: 0, paperHalted: false,
};

describe("EOD settings — stored defaults (the trader's decision)", () => {
  it("a fresh DB has lastEntryTime 14:55, squareOffTime 15:00, futSquareOffTime 15:10", () => {
    const db = openDb(":memory:");
    settingsRepo.ensureDefault(db);
    const s = settingsRepo.get(db);
    expect(s.lastEntryTime).toBe("14:55");
    expect(s.squareOffTime).toBe("15:00");
    expect(s.futSquareOffTime).toBe("15:10");
    settingsRepo.update(db, { squareOffTime: "15:02", lastEntryTime: "14:50" });
    expect(settingsRepo.get(db)).toMatchObject({ squareOffTime: "15:02", lastEntryTime: "14:50" });
    db.close();
  });

  it("an old on-disk DB picks the columns up on boot (additive migration)", () => {
    const dir = mkdtempSync(join(tmpdir(), "bastrade-eod-"));
    try {
      const path = join(dir, "old.db");
      const old = new Database(path);
      old.exec(`CREATE TABLE settings (id INTEGER PRIMARY KEY CHECK (id = 1), kill_switch INTEGER NOT NULL DEFAULT 0,
        max_open_positions INTEGER NOT NULL DEFAULT 5, max_daily_loss REAL NOT NULL DEFAULT 0, total_capital REAL NOT NULL DEFAULT 0,
        trading_start TEXT NOT NULL DEFAULT '09:15', trading_end TEXT NOT NULL DEFAULT '15:15', webhook_secret TEXT NOT NULL DEFAULT '')`);
      old.exec("INSERT INTO settings (id) VALUES (1)");
      old.close();
      const db = openDb(path);
      expect(settingsRepo.get(db)).toMatchObject({ lastEntryTime: "14:55", squareOffTime: "15:00", futSquareOffTime: "15:10" });
      db.close();
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });
});

describe("EOD settings — the engine refuses entries after lastEntryTime", () => {
  it("14:55 is the last minute (inclusive); 14:56 SKIPs outside_hours although tradingEnd is 15:15", () => {
    const s = { ...base, lastEntryTime: "14:55" };
    expect(decide(signal, { ltp: 2500, now: AT_1455 }, cfg, s, [], day).type).toBe("PLACE");
    expect(decide(signal, { ltp: 2500, now: AT_1456 }, cfg, s, [], day)).toEqual({ type: "SKIP", reason: "outside_hours" });
  });

  it("without lastEntryTime the window is unchanged (tradingEnd only)", () => {
    expect(decide(signal, { ltp: 2500, now: AT_1456 }, cfg, base, [], day).type).toBe("PLACE");
  });

  it("a malformed lastEntryTime fails CLOSED", () => {
    expect(decide(signal, { ltp: 2500, now: AT_1455 }, cfg, { ...base, lastEntryTime: "3pm" }, [], day)).toEqual({ type: "SKIP", reason: "outside_hours" });
  });
});

describe("EOD settings — dashboard validation", () => {
  let db: Database;
  let fetch: (r: Request) => Promise<Response>;
  let cookie: string;

  beforeEach(async () => {
    db = openDb(":memory:");
    settingsRepo.ensureDefault(db);
    settingsRepo.update(db, { webhookSecret: SECRET });
    fetch = settledFetch(createApp({ broker: new MockBroker(), db, now: () => AT_1455, auth: { password: "pw", sessionSecret: "s".repeat(32) } }), db);
    const res = await fetch(new Request("http://localhost/api/login", { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ password: "pw" }) }));
    cookie = res.headers.get("set-cookie")!.split(";")[0]!;
  });
  afterEach(() => db.close());

  const put = (body: unknown) =>
    fetch(new Request("http://localhost/api/settings", { method: "PUT", headers: { "content-type": "application/json", cookie }, body: JSON.stringify(body) }));

  it("accepts a square-off before Angel's 15:10 and a last entry before it", async () => {
    expect((await put({ squareOffTime: "15:05", lastEntryTime: "14:45", futSquareOffTime: "15:12" })).status).toBe(200);
    expect(settingsRepo.get(db)).toMatchObject({ squareOffTime: "15:05", lastEntryTime: "14:45", futSquareOffTime: "15:12" });
  });

  it("rejects a squareOffTime at or after Angel's 15:10 MIS auto square-off (the old 15:15 is wrong)", async () => {
    for (const t of ["15:10", "15:15"]) {
      const res = await put({ squareOffTime: t });
      expect(res.status).toBe(400);
      expect(((await res.json()) as { error: string }).error).toContain("15:10");
    }
    expect(settingsRepo.get(db).squareOffTime).toBe("15:00");
  });

  it("rejects a futSquareOffTime at or after 15:15 (SmartAPI refuses orders 15:15–15:20; Angel squares F&O at 15:20)", async () => {
    expect((await put({ futSquareOffTime: "15:15" })).status).toBe(400);
  });

  it("rejects a lastEntryTime after the square-off time (checked against the stored value too)", async () => {
    expect((await put({ lastEntryTime: "15:01" })).status).toBe(400);
    expect((await put({ squareOffTime: "14:50" })).status).toBe(400); // stored lastEntryTime is 14:55
    expect((await put({ squareOffTime: "14:50", lastEntryTime: "14:40" })).status).toBe(200);
  });

  it("rejects malformed times", async () => {
    expect((await put({ lastEntryTime: "2:55" })).status).toBe(400);
  });

  it("L5: a square-off must be on/after 09:15 and AFTER the last entry (strictly)", async () => {
    expect((await put({ squareOffTime: "09:00", lastEntryTime: "08:30" })).status).toBe(400);
    expect((await put({ futSquareOffTime: "09:10" })).status).toBe(400);
    expect((await put({ squareOffTime: "15:00", lastEntryTime: "15:00" })).status).toBe(400);
    expect((await put({ squareOffTime: "15:00", lastEntryTime: "14:59" })).status).toBe(200);
  });
});

describe("EOD settings — the alert worker refuses entries on a non-trading day", () => {
  it("an alert on an NSE holiday (Christmas, 10:00 IST) SKIPs outside_hours, no order", async () => {
    const db = openDb(":memory:");
    const broker = new MockBroker();
    broker.setLtp("RELIANCE", 2500);
    const at = new Date("2026-12-25T04:30:00.000Z");
    settingsRepo.ensureDefault(db);
    settingsRepo.update(db, { killSwitch: true, totalCapital: 1_000_000, webhookSecret: SECRET, globalPaperMode: true, paperTotalCapital: 1_000_000 });
    symbolsRepo.upsert(db, { symbol: "RELIANCE", enabled: true, product: "MIS", qty: 10, slPct: 1, targetPct: 2, bandLowerPct: 2, bandUpperPct: 2 });
    dayStateRepo.ensureToday(db, "2026-12-25");
    dayStateRepo.update(db, "2026-12-25", { capitalConfirmed: true });
    angelSessionRepo.set(db, { jwtToken: "j", feedToken: "f", generatedAt: at.toISOString() });
    const app = createApp({
      broker, db, now: () => at, auth: { password: "pw", sessionSecret: "s".repeat(32) },
      isTradingDay: (d) => new TradingCalendar().isTradingDay(d),
    });
    const res = await app.fetch(new Request("http://localhost/webhook", { method: "POST", body: JSON.stringify({ ...signal, barTime: "1766637000" }) }));
    expect(res.status).toBe(200);
    await app.worker.idle();
    const row = inboxRepo.listByState(db, ["done"])[0]!;
    expect(row).toMatchObject({ decision: "SKIP", reason: "outside_hours" });
    expect(broker.getOrders()).toHaveLength(0);
    await app.worker.stop(1000);
    db.close();
  });
});

describe("R3b nit N3 — one end-of-day order check for the API and the futures CLI", () => {
  it("validateEodOrder: lastEntryTime < squareOffTime; futLastEntry ≤ futSquareOffTime; both square-offs on/after 09:15", async () => {
    const { validateEodOrder } = await import("../../src/execution/eodTimes.ts");
    expect(validateEodOrder({ lastEntryTime: "14:55", squareOffTime: "15:00", futSquareOffTime: "15:10", futLastEntry: "15:00" })).toBeNull();
    expect(validateEodOrder({ futSquareOffTime: "15:10", futLastEntry: "15:12" })).toContain("futLastEntry");
    expect(validateEodOrder({ lastEntryTime: "15:00", squareOffTime: "15:00" })).toContain("lastEntryTime");
    expect(validateEodOrder({ squareOffTime: "09:00" })).toContain("09:15");
  });
});

