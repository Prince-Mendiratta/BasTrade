// Wave 2 R4 — the central Notifier (src/notify/notifier.ts), against a scripted fake sender.
//
//   • a P1 is sent once per kind + symbol per window (a repeat is counted and reported on the next
//     message); a P2 is never sent on its own (it goes into the daily digest); INFO is silent;
//   • a burst collapses into ONE summary, except ACT BY HAND alerts, which always go out one by one;
//   • a global rate cap spaces messages; retries back off; a configuration error waits and retries;
//     a parse error is resent as plain text;
//   • the buffer is bounded while Telegram is down, and the next message says how many were dropped;
//   • notify() is synchronous, cheap and never throws (it is called from the core's timers).

import { describe, it, expect } from "bun:test";
import { Notifier, type Sender, type SendOutcome } from "../../src/notify/notifier.ts";

interface Sent {
  text: string;
  html: boolean;
  silent: boolean;
  at: number;
}

function fakeSender(script: SendOutcome[] = []): Sender & { sent: Sent[]; attempts: number } {
  const s = {
    sent: [] as Sent[],
    attempts: 0,
    async send(msg: { text: string; html: boolean; silent: boolean }): Promise<SendOutcome> {
      s.attempts += 1;
      const out = script.shift() ?? { ok: true as const };
      if (out.ok) s.sent.push({ ...msg, at: Date.now() });
      return out;
    },
  };
  return s;
}

const fast = { minIntervalMs: 5, burst: 5, queueMax: 20, dedupeMs: 60_000, retry: { baseMs: 5, capMs: 20, configErrorMs: 30, random: () => 0 } };

describe("Notifier — one message per kind + symbol per window", () => {
  it("a P1 goes out once, loud, as HTML with the trader label, the symbol, what to do and a trace id", async () => {
    const tx = fakeSender();
    const n = new Notifier({ sender: tx, ...fast });
    n.notify({ level: "P1", kind: "squareoff_gave_up", payload: { symbol: "RELIANCE", positionId: 7 }, auditId: 11, traceId: "01JF3K0000000000009X2KQ7ZP" });
    expect(await n.flush(1_000)).toBe(true);
    expect(tx.sent).toHaveLength(1);
    const m = tx.sent[0]!;
    expect(m.html).toBe(true);
    expect(m.silent).toBe(false);
    expect(m.text).toContain("ACT BY HAND");
    expect(m.text).toContain("Square-off gave up");
    expect(m.text).toContain("RELIANCE");
    expect(m.text).toMatch(/Close it by hand in the Angel app/);
    expect(m.text).toContain("9X2KQ7ZP"); // the short trace id
    expect(m.text).toContain("#11"); // the audit row, to find it in the Activity log
    n.stop();
  });

  it("a repeat inside the window is suppressed and counted; after the window the next message says how often", async () => {
    let clock = 1_000_000;
    const tx = fakeSender();
    const n = new Notifier({ sender: tx, ...fast, now: () => clock });
    const ev = { level: "P1" as const, kind: "ltp_symbol_stale", payload: { symbol: "TCS" } };
    n.notify(ev);
    await n.flush(1_000);
    n.notify(ev);
    n.notify(ev);
    await n.flush(1_000);
    expect(tx.sent).toHaveLength(1);
    expect(n.stats().suppressed).toBe(2);
    clock += 61_000;
    n.notify(ev);
    await n.flush(1_000);
    expect(tx.sent).toHaveLength(2);
    expect(tx.sent[1]!.text).toMatch(/repeated 2×/);
    n.stop();
  });

  it("two events of the same key that are both still pending merge into one message", async () => {
    const tx = fakeSender([{ ok: false, retry: true, why: "down" }]);
    const n = new Notifier({ sender: tx, ...fast });
    const ev = { level: "P1" as const, kind: "order_updates_down", payload: {} };
    n.notify(ev);
    await Bun.sleep(2); // the first attempt fails
    n.notify(ev);
    await n.flush(1_000);
    expect(tx.sent).toHaveLength(1);
    expect(tx.sent[0]!.text).toMatch(/×2/);
    n.stop();
  });

  it("different symbols are different messages", async () => {
    const tx = fakeSender();
    const n = new Notifier({ sender: tx, ...fast });
    n.notify({ level: "P1", kind: "ltp_symbol_stale", payload: { symbol: "TCS" } });
    n.notify({ level: "P1", kind: "ltp_symbol_stale", payload: { symbol: "INFY" } });
    await n.flush(1_000);
    expect(tx.sent).toHaveLength(2);
    n.stop();
  });

  it("daily kinds (calendar_coverage_low) are sent at most once a day", async () => {
    let clock = 5_000_000;
    const tx = fakeSender();
    const n = new Notifier({ sender: tx, ...fast, now: () => clock });
    n.notify({ level: "P1", kind: "calendar_coverage_low", payload: { daysLeft: 20 } });
    await n.flush(1_000);
    clock += 6 * 3_600_000; // the watchdog re-raises it after a restart, 6 h later
    n.notify({ level: "P1", kind: "calendar_coverage_low", payload: { daysLeft: 20 } });
    await n.flush(1_000);
    expect(tx.sent).toHaveLength(1);
    clock += 20 * 3_600_000; // the next day
    n.notify({ level: "P1", kind: "calendar_coverage_low", payload: { daysLeft: 19 } });
    await n.flush(1_000);
    expect(tx.sent).toHaveLength(2);
    n.stop();
  });

  it("the delivered-at store survives a restart: a new Notifier does not re-send inside the window", async () => {
    const saved = new Map<string, number>();
    const store = { load: () => new Map(saved), save: (k: string, at: number) => void saved.set(k, at) };
    const tx1 = fakeSender();
    const n1 = new Notifier({ sender: tx1, ...fast, delivered: store });
    n1.notify({ level: "P1", kind: "no_session", payload: { autoMint: false } });
    await n1.flush(1_000);
    n1.stop();
    expect(saved.size).toBe(1);
    const tx2 = fakeSender();
    const n2 = new Notifier({ sender: tx2, ...fast, delivered: store });
    n2.notify({ level: "P1", kind: "no_session", payload: { autoMint: false } });
    await n2.flush(200);
    expect(tx2.sent).toHaveLength(0);
    n2.stop();
  });
});

describe("Notifier — R4 review fixes", () => {
  it("MED-2: an EQ square-off miss does not suppress the FUT one minutes later", async () => {
    const tx = fakeSender();
    const n = new Notifier({ sender: tx, ...fast });
    n.notify({ level: "P1", kind: "squareoff_missed", payload: { lane: "live", segment: "EQ", deadline: "15:10", positions: [{ positionId: 4, symbol: "TCS" }] } });
    await n.flush(1_000);
    n.notify({ level: "P1", kind: "squareoff_missed", payload: { lane: "live", segment: "FUT", deadline: "15:15", positions: [{ positionId: 9, symbol: "NIFTY" }] } });
    await n.flush(1_000);
    expect(tx.sent).toHaveLength(2);
    expect(tx.sent[1]!.text).toContain("NIFTY");
    expect(tx.sent[1]!.text).toContain("deadline: 15:15");
    n.stop();
  });

  it("LOW-2: windows compare EVENT times, so an emitter re-raising every 10 min is never half-dropped by a slow delivery", async () => {
    let clock = 10_000_000;
    const tx = fakeSender();
    const n = new Notifier({ sender: tx, ...fast, now: () => clock });
    n.notify({ level: "P1", kind: "inbox_backlog_stale", payload: {}, at: new Date(clock) });
    clock += 20_000; // delivered 20 s after the event
    await n.flush(1_000);
    clock += 580_000; // the emitter re-raises exactly 10 min after its first raise
    n.notify({ level: "P1", kind: "inbox_backlog_stale", payload: {}, at: new Date(clock) });
    await n.flush(1_000);
    expect(tx.sent).toHaveLength(2);
    n.stop();
  });

  it("LOW-1: a day-level kind raised late one evening still goes out the next morning", async () => {
    let clock = Date.parse("2026-12-03T14:30:00.000Z"); // 20:00 IST
    const tx = fakeSender();
    const n = new Notifier({ sender: tx, ...fast, now: () => clock });
    n.notify({ level: "P1", kind: "calendar_coverage_low", payload: { daysLeft: 28 }, at: new Date(clock) });
    await n.flush(1_000);
    clock = Date.parse("2026-12-04T03:00:00.000Z"); // 08:30 IST next day: only 12.5 h later
    n.notify({ level: "P1", kind: "calendar_coverage_low", payload: { daysLeft: 27 }, at: new Date(clock) });
    await n.flush(1_000);
    expect(tx.sent).toHaveLength(2);
    n.stop();
  });

  it("no_session and capital_not_confirmed are never folded into a burst summary", async () => {
    const tx = fakeSender();
    const n = new Notifier({ sender: tx, ...fast });
    for (let i = 0; i < 10; i += 1) n.notify({ level: "P1", kind: "ltp_symbol_stale", payload: { symbol: `S${i}` } });
    n.notify({ level: "P1", kind: "no_session", payload: {} });
    n.notify({ level: "P1", kind: "capital_not_confirmed", payload: {} });
    await n.flush(2_000);
    expect(tx.sent).toHaveLength(3);
    expect(tx.sent[0]!.text).toContain("No Angel session");
    expect(tx.sent[1]!.text).toContain("Capital not confirmed");
    expect(tx.sent[2]!.text).toMatch(/10 alerts in a burst/);
    n.stop();
  });
});

describe("Notifier — quiet levels", () => {
  it("a P2 is never sent on its own (the daily digest carries it)", async () => {
    const tx = fakeSender();
    const n = new Notifier({ sender: tx, ...fast });
    n.notify({ level: "P2", kind: "manual_order", payload: { symbol: "SBIN" } });
    await n.flush(200);
    expect(tx.sent).toHaveLength(0);
    expect(n.stats().p2).toBe(1);
    n.stop();
  });

  it("INFO goes out silently", async () => {
    const tx = fakeSender();
    const n = new Notifier({ sender: tx, ...fast });
    n.notify({ level: "INFO", kind: "core_started", html: "<b>Core started</b>" });
    await n.flush(1_000);
    expect(tx.sent).toHaveLength(1);
    expect(tx.sent[0]!.silent).toBe(true);
    expect(tx.sent[0]!.text).toContain("Core started");
    n.stop();
  });
});

describe("Notifier — bursts and the rate cap", () => {
  it("a burst collapses into one summary; ACT BY HAND alerts still go out one by one, first", async () => {
    const tx = fakeSender();
    const n = new Notifier({ sender: tx, ...fast });
    for (let i = 0; i < 10; i += 1) n.notify({ level: "P1", kind: "ltp_symbol_stale", payload: { symbol: `S${i}` } });
    n.notify({ level: "P1", kind: "stop_gap_flatten_exhausted", payload: { symbol: "NIFTY", positionId: 3 } });
    n.notify({ level: "P1", kind: "exit_reprice_exhausted", payload: { symbol: "BANKNIFTY", positionId: 4 } });
    await n.flush(2_000);
    expect(tx.sent).toHaveLength(3);
    expect(tx.sent[0]!.text).toContain("ACT BY HAND");
    expect(tx.sent[0]!.text).toContain("NIFTY");
    expect(tx.sent[1]!.text).toContain("ACT BY HAND");
    expect(tx.sent[1]!.text).toContain("BANKNIFTY");
    const summary = tx.sent[2]!.text;
    expect(summary).toMatch(/10 alerts/);
    expect(summary).toContain("Price stale for a symbol");
    expect(summary).toContain("S0");
    expect(summary).toContain("S9");
    n.stop();
  });

  it("messages are spaced by the global rate cap", async () => {
    const tx = fakeSender();
    const n = new Notifier({ sender: tx, ...fast, minIntervalMs: 80 });
    for (const s of ["A", "B", "C"]) n.notify({ level: "P1", kind: "ltp_symbol_stale", payload: { symbol: s } });
    await n.flush(2_000);
    expect(tx.sent).toHaveLength(3);
    expect(tx.sent[1]!.at - tx.sent[0]!.at).toBeGreaterThanOrEqual(70);
    expect(tx.sent[2]!.at - tx.sent[1]!.at).toBeGreaterThanOrEqual(70);
    n.stop();
  });
});

describe("Notifier — failures", () => {
  it("retries with backoff until the message is delivered", async () => {
    const tx = fakeSender([
      { ok: false, retry: true, why: "500" },
      { ok: false, retry: true, why: "500" },
    ]);
    const n = new Notifier({ sender: tx, ...fast });
    n.notify({ level: "P1", kind: "no_session", payload: {} });
    expect(await n.flush(2_000)).toBe(true);
    expect(tx.attempts).toBe(3);
    expect(tx.sent).toHaveLength(1);
    expect(n.stats().failed).toBe(2);
    n.stop();
  });

  it("a configuration error keeps the message and retries after a pause", async () => {
    const tx = fakeSender([{ ok: false, retry: false, config: true, why: "403 bot was blocked" }]);
    const n = new Notifier({ sender: tx, ...fast });
    n.notify({ level: "P1", kind: "no_session", payload: {} });
    await Bun.sleep(5);
    expect(n.stats().state).toBe("misconfigured");
    expect(await n.flush(2_000)).toBe(true);
    expect(tx.sent).toHaveLength(1);
    expect(n.stats().state).toBe("ok");
    n.stop();
  });

  it("a parse error is resent once as plain text (no tags)", async () => {
    const tx = fakeSender([{ ok: false, retry: false, parseError: true, why: "can't parse entities" }]);
    const n = new Notifier({ sender: tx, ...fast });
    n.notify({ level: "P1", kind: "no_session", payload: {} });
    await n.flush(1_000);
    expect(tx.sent).toHaveLength(1);
    expect(tx.sent[0]!.html).toBe(false);
    expect(tx.sent[0]!.text).not.toMatch(/<\/?(b|code|i)>/);
    expect(tx.sent[0]!.text).toContain("No Angel session");
    n.stop();
  });

  it("the buffer is bounded while Telegram is down; the next message reports the drops", async () => {
    const down: SendOutcome[] = Array.from({ length: 1_000 }, () => ({ ok: false as const, retry: true as const, why: "down" }));
    const tx = fakeSender(down);
    const n = new Notifier({ sender: tx, ...fast, queueMax: 20 });
    // ACT BY HAND items are never collapsed, so the bound is what holds them.
    for (let i = 0; i < 30; i += 1) n.notify({ level: "P1", kind: "squareoff_gave_up", payload: { symbol: `S${i}`, positionId: i } });
    await Bun.sleep(20);
    expect(n.stats().pending).toBe(20);
    expect(n.stats().dropped).toBe(10);
    down.length = 0; // Telegram is back
    await n.flush(5_000);
    expect(tx.sent.length).toBeGreaterThan(0);
    expect(tx.sent[0]!.text).toMatch(/10 earlier alerts? (was|were) not sent/);
    n.stop();
  });

  it("a burst larger than the buffer collapses instead of dropping (nothing is lost)", async () => {
    const down: SendOutcome[] = Array.from({ length: 1_000 }, () => ({ ok: false as const, retry: true as const, why: "down" }));
    const tx = fakeSender(down);
    const n = new Notifier({ sender: tx, ...fast, queueMax: 20 });
    n.notify({ level: "P1", kind: "ltp_no_ticks", payload: {} }); // the one in flight while the burst lands
    await Bun.sleep(2);
    for (let i = 0; i < 300; i += 1) n.notify({ level: "P1", kind: "ltp_symbol_stale", payload: { symbol: `S${i}` } });
    expect(n.stats().dropped).toBe(0);
    expect(n.stats().pending).toBeLessThanOrEqual(20); // bounded: collapsed into one summary each time it fills
    down.length = 0;
    await n.flush(5_000);
    expect(n.stats().dropped).toBe(0);
    const summary = tx.sent.find((m) => /alerts in a burst/.test(m.text));
    expect(summary?.text).toMatch(/30\d alerts in a burst/);
    expect(tx.sent.filter((m) => m.text.includes("No live prices"))).toHaveLength(1); // the in-flight one: not also in the summary
    n.stop();
  });

  it("with no sender (alerting off) notify is a counted no-op", async () => {
    const n = new Notifier({ sender: null, ...fast });
    n.notify({ level: "P1", kind: "no_session", payload: {} });
    expect(n.stats()).toMatchObject({ enabled: false, state: "off", pending: 0, unsent: 1 });
    expect(await n.flush(50)).toBe(true);
    n.stop();
  });
});

describe("Notifier — never on the hot path", () => {
  it("notify() is synchronous and cheap, and never throws on odd input", () => {
    const n = new Notifier({ sender: fakeSender([{ ok: false, retry: true, why: "x" }]), ...fast, queueMax: 200 });
    const t0 = performance.now();
    for (let i = 0; i < 5_000; i += 1) n.notify({ level: "P1", kind: "ltp_symbol_stale", payload: { symbol: `S${i % 50}` } });
    const perCallUs = ((performance.now() - t0) * 1000) / 5_000;
    expect(perCallUs).toBeLessThan(50);
    expect(() => n.notify({ level: "P1", kind: "", payload: { symbol: { nested: [1, 2] } as unknown as string } })).not.toThrow();
    expect(() => n.notify({ level: "P1", kind: "weird<kind>&", payload: undefined })).not.toThrow();
    n.stop();
  });

  it("pendingMinAuditId is the oldest audit row not yet delivered (the tail's restart cursor)", async () => {
    const tx = fakeSender([{ ok: false, retry: true, why: "x" }, { ok: false, retry: true, why: "x" }]);
    const n = new Notifier({ sender: tx, ...fast, retry: { baseMs: 200, capMs: 200, configErrorMs: 200, random: () => 0 } });
    n.notify({ level: "P1", kind: "no_session", payload: {}, auditId: 40 });
    n.notify({ level: "P1", kind: "boot_not_ready", payload: {}, auditId: 41 });
    expect(n.pendingMinAuditId()).toBe(40);
    await n.flush(3_000);
    expect(n.pendingMinAuditId()).toBeNull();
    n.stop();
  });
});
