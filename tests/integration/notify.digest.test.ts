// Wave 2 R4 — the 15:45 IST daily digest (trading days only, via the NSE calendar): trades and P&L
// (live and paper apart), skips by reason (coalesced reject rows counted in full), the day's P2s and
// P1s in trader words, anything still open, and tomorrow's checklist. Built from the DB, so a restart
// mid-day loses nothing; sent once a day (the notifier's persisted dedupe key).

import { describe, it, expect, afterEach } from "bun:test";
import { openDb } from "../../src/store/db.ts";
import { auditRepo, dayStateRepo } from "../../src/store/repositories.ts";
import { buildDigest, DigestScheduler } from "../../src/notify/digest.ts";
import { Notifier, type NotifyEvent } from "../../src/notify/notifier.ts";
import { TradingCalendar } from "../../src/util/calendar.ts";

type Db = ReturnType<typeof openDb>;
const dbs: Db[] = [];
afterEach(() => {
  while (dbs.length) dbs.pop()!.close();
});

const DATE = "2026-12-03"; // a Thursday
const cal = new TradingCalendar({ holidays: ["2026-12-04"], completeUntil: "2026-12-31" }); // Friday off for the test

function seed(): Db {
  const db = openDb(":memory:");
  dbs.push(db);
  const ins = db.query(
    "INSERT INTO positions (symbol, qty, product, status, opened_at, closed_at, exit_reason, pnl, mode, side, entry_price) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 100)",
  );
  ins.run("RELIANCE", 10, "MIS", "closed", "2026-12-03T04:00:00.000Z", "2026-12-03T05:00:00.000Z", "target", 250.5, "live", "LONG");
  ins.run("TCS", 5, "MIS", "closed", "2026-12-03T04:10:00.000Z", "2026-12-03T04:30:00.000Z", "stop_loss", -120, "live", "LONG");
  ins.run("INFY", 3, "MIS", "closed", "2026-12-03T06:00:00.000Z", "2026-12-03T07:00:00.000Z", "target", 40, "paper", "SHORT");
  ins.run("HDFCBANK", 2, "CNC", "open", "2026-12-03T08:00:00.000Z", null, null, null, "live", "LONG");
  ins.run("SBIN", 1, "MIS", "closed", "2026-12-02T04:00:00.000Z", "2026-12-02T05:00:00.000Z", "target", 999, "live", "LONG"); // yesterday
  dayStateRepo.ensureToday(db, DATE);
  dayStateRepo.update(db, DATE, { capitalConfirmed: true });
  auditRepo.append(db, "decision", "{}", "SKIP", "position_exists");
  auditRepo.append(db, "decision", "{}", "SKIP", "position_exists");
  auditRepo.append(db, "decision", JSON.stringify({ coalesced: 7, from: "a", to: "b" }), "SKIP", "bad_secret");
  auditRepo.append(db, "decision", "not json", "SKIP", "stale");
  auditRepo.append(db, "error", "{}", "P2", "alert:P2:manual_order");
  auditRepo.append(db, "error", "{}", "P2", "alert:P2:manual_order");
  auditRepo.append(db, "error", "{}", "P1", "alert:P1:ltp_symbol_stale");
  // Pin every audit row to today 11:00 IST.
  db.query("UPDATE audit_log SET ts = '2026-12-03T05:30:00.000Z'").run();
  return db;
}

describe("buildDigest", () => {
  it("summarises the day in trader words", () => {
    const db = seed();
    const html = buildDigest(db, { date: DATE, calendar: cal, autoMint: false, instance: "prod" });
    expect(html).toContain("Daily digest");
    expect(html).toContain("Thu 3 Dec");
    // Trades: live 2 (1 win, 1 loss, +130.50), paper 1 (+40); yesterday's SBIN not counted.
    expect(html).toMatch(/Live: 2 trades.*1 target.*1 stop.*₹\+130\.50/);
    expect(html).toMatch(/Paper: 1 trade.*₹\+40\.00/);
    expect(html).not.toContain("SBIN");
    // Skips by reason, labelled, coalesced counted in full, most first.
    expect(html).toMatch(/Wrong webhook secret ×7/);
    expect(html).toMatch(/Already in a position ×2/);
    expect(html).toMatch(/Alert too old ×1/);
    expect(html.indexOf("Wrong webhook secret")).toBeLessThan(html.indexOf("Already in a position"));
    // P2s and P1s.
    expect(html).toMatch(/Manual order seen ×2/);
    expect(html).toMatch(/Price stale for a symbol ×1/);
    // Still open.
    expect(html).toMatch(/HDFCBANK.*LONG.*2.*CNC/);
    // Tomorrow (Friday is a holiday in this calendar → Monday) + the manual-login reminder.
    expect(html).toContain("Mon 7 Dec");
    expect(html).toMatch(/Generate Session before 09:10/);
    expect(html).toMatch(/Confirm the capital before 09:10/);
    expect(html.length).toBeLessThan(4_000);
  });

  it("the checklist uses the CONFIGURED reminder times, not NSE constants", () => {
    const db = seed();
    const html = buildDigest(db, { date: DATE, calendar: cal, autoMint: false, instance: "prod", loginBy: "08:50", capitalBy: "08:55" });
    expect(html).toMatch(/Generate Session before 08:50/);
    expect(html).toMatch(/Confirm the capital before 08:55/);
    const auto = buildDigest(db, { date: DATE, calendar: cal, autoMint: true, instance: "prod", autoMintAt: "08:30", loginBy: "08:50" });
    expect(auto).toMatch(/auto-login runs at 08:30; check the dashboard shows a session by 08:50/);
  });

  it("an auto-login day says so instead; a quiet day still sends a short digest", () => {
    const db = openDb(":memory:");
    dbs.push(db);
    const html = buildDigest(db, { date: DATE, calendar: cal, autoMint: true, instance: "prod" });
    expect(html).toMatch(/No trades today/);
    expect(html).toMatch(/auto-login runs at 08:45/i);
    expect(html).not.toMatch(/Generate Session before 09:10/);
  });

  it("a non-production box is tagged once (the notifier adds the tag, not the digest)", async () => {
    const db = seed();
    const sent: string[] = [];
    const n = new Notifier({ sender: { send: async (m) => (sent.push(m.text), { ok: true as const }) }, minIntervalMs: 1, instance: "dev" });
    n.notify({ level: "INFO", kind: "daily_digest", html: buildDigest(db, { date: DATE, calendar: cal, autoMint: false, instance: "dev" }) });
    await n.flush(1_000);
    n.stop();
    expect(sent[0]!.startsWith("[dev] <b>Daily digest")).toBe(true);
    expect(sent[0]!.match(/\[dev\]/g)).toHaveLength(1);
  });

  it("escapes anything from the DB", () => {
    const db = openDb(":memory:");
    dbs.push(db);
    db.query("INSERT INTO positions (symbol, qty, product, status, opened_at, mode, side) VALUES ('<b>X&Y', 1, 'MIS', 'open', '2026-12-03T05:00:00.000Z', 'live', 'LONG')").run();
    const html = buildDigest(db, { date: DATE, calendar: cal, autoMint: false, instance: "prod" });
    expect(html).toContain("&lt;b&gt;X&amp;Y");
  });
});

describe("DigestScheduler", () => {
  function sched(db: Db, startIso: string, tradingDay = true) {
    let now = new Date(startIso);
    const events: NotifyEvent[] = [];
    const s = new DigestScheduler({
      db,
      notifier: { notify: (e) => events.push(e), enabled: () => true },
      now: () => now,
      isTradingDay: () => tradingDay,
      digestAt: "15:45",
      build: (date) => `digest for ${date}`,
    });
    return { s, events, set: (iso: string) => (now = new Date(iso)) };
  }

  it("sends once at 15:45 IST on a trading day (and catches up after a late boot)", () => {
    const db = seed();
    const t = sched(db, "2026-12-03T10:00:00.000Z"); // 15:30 IST
    t.s.tick();
    expect(t.events).toHaveLength(0);
    t.set("2026-12-03T10:15:00.000Z"); // 15:45
    t.s.tick();
    t.s.tick();
    expect(t.events).toHaveLength(1);
    expect(t.events[0]).toMatchObject({ level: "INFO", kind: "daily_digest", html: "digest for 2026-12-03", dedupeKey: "digest|2026-12-03" });
    const late = sched(db, "2026-12-03T11:00:00.000Z"); // 16:30 boot
    late.s.tick();
    expect(late.events).toHaveLength(1);
  });

  it("a configured digest time is honoured (23:45 for a late session; MCX readiness)", () => {
    const db = seed();
    let now = new Date("2026-12-03T10:20:00.000Z"); // 15:50 IST: past the NSE default
    const events: NotifyEvent[] = [];
    const s = new DigestScheduler({ db, notifier: { notify: (e) => events.push(e), enabled: () => true }, now: () => now, isTradingDay: () => true, digestAt: "23:45", build: (d) => d });
    s.tick();
    expect(events).toHaveLength(0);
    now = new Date("2026-12-03T18:15:00.000Z"); // 23:45 IST
    s.tick();
    expect(events).toHaveLength(1);
  });

  it("not on a holiday / weekend", () => {
    const db = seed();
    const t = sched(db, "2026-12-03T10:20:00.000Z", false);
    t.s.tick();
    expect(t.events).toHaveLength(0);
  });

  it("through a real Notifier: a restart the same evening does not send it twice", async () => {
    const db = seed();
    const saved = new Map<string, number>();
    const store = { load: () => new Map(saved), save: (k: string, at: number) => void saved.set(k, at) };
    const sent: string[] = [];
    const sender = { send: async (m: { text: string }) => (sent.push(m.text), { ok: true as const }) };
    for (let run = 0; run < 2; run += 1) {
      const n = new Notifier({ sender, delivered: store, minIntervalMs: 1 });
      const s = new DigestScheduler({ db, notifier: { notify: (e) => n.notify(e), enabled: () => true }, now: () => new Date("2026-12-03T10:20:00.000Z"), isTradingDay: () => true, digestAt: "15:45", build: () => "<b>digest</b>" });
      s.tick();
      await n.flush(1_000);
      n.stop();
    }
    expect(sent).toHaveLength(1);
  });
});
