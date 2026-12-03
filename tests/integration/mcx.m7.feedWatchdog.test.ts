// MCX M7 (Part A) — the feed watchdog PER MARKET, and the wired union hours. Written BEFORE the code.
//
//   • FeedManager `markets` (03 §3.11): a subscription's staleness is watched only while ITS market is open
//     (an NSE token is never stale in the MCX evening; an MCX token is never stale before the MCX open); the
//     no-tick reconnect runs only while some subscription's market is open. Absent = one market for all
//     subscriptions (`marketOpen`), exactly as before;
//   • wireApp: the health model's market hours, the feed watchdog's MCX market, the SessionManager's MCX
//     day and the supervisor cadence follow "MCX supervised" — off (the default) = exactly today.

import { describe, it, expect, beforeEach, afterEach } from "bun:test";
import { FeedManager, type FeedManagerDeps } from "../../src/broker/feedManager.ts";
import type { FeedSubscription } from "../../src/broker/feed.ts";
import type { AngelSession } from "../../src/store/repositories.ts";
import { futuresSettingsRepo } from "../../src/store/repositories.ts";
import { wireApp } from "../../src/bootstrap.ts";
import { buildResolver } from "../../src/broker/instruments.ts";
import { McxCalendar, setMcxCalendarForTests } from "../../src/util/mcxCalendar.ts";
import { MockAngelWs } from "../helpers/mockAngelWs.ts";
import { readFileSync } from "node:fs";
import { join } from "node:path";

let ltpMock: MockAngelWs;
let fm: FeedManager | undefined;
let alerts: { kind: string; payload: Record<string, unknown> }[];
let open: Record<string, boolean>;
const session: AngelSession = { jwtToken: "jwt-1", feedToken: "feed-1", generatedAt: new Date().toISOString() };
const SUBS: FeedSubscription[] = [{ symbol: "RELIANCE", token: "2885" }, { symbol: "MCX:576264", token: "576264", exchangeType: 5 }];

beforeEach(() => {
  ltpMock = new MockAngelWs();
  alerts = [];
  open = { NSE: true, MCX: true };
});
afterEach(() => {
  fm?.stop();
  fm = undefined;
  ltpMock.stop();
});

function make(over: Partial<FeedManagerDeps> = {}): FeedManager {
  fm = new FeedManager({
    ltpUrl: ltpMock.start(),
    apiKey: "k",
    clientCode: "C1",
    session: () => session,
    subscriptions: () => SUBS,
    orderUpdateBroker: { emitOrderUpdate: () => {} },
    alert: (kind, payload) => alerts.push({ kind, payload }),
    noTickReconnectMs: 10_000,
    staleAlertMs: 120,
    watchdogIntervalMs: 0,
    subscriptionPollMs: 0,
    usePoller: true,
    feedOptions: { reconnectDelayMs: 10, maxReconnectDelayMs: 40 },
    markets: {
      list: ["NSE", "MCX"],
      of: (s) => (s.exchangeType === 5 ? "MCX" : "NSE"),
      open: (m) => open[m] === true,
      openAt: () => null,
    },
    ...over,
  });
  return fm;
}
const stale = () => alerts.filter((a) => a.kind === "ltp_symbol_stale").map((a) => a.payload.symbol);

describe("FeedManager — per-market staleness", () => {
  it("the MCX evening (NSE closed): only the MCX token can be stale", async () => {
    open = { NSE: false, MCX: true };
    const m = make();
    await m.ensureLtp();
    await Bun.sleep(170);
    m.watchdogTick();
    expect(stale()).toEqual(["MCX:576264"]);
  });

  it("NSE open, MCX not (before its open, or MCX not supervised): only the NSE token can be stale", async () => {
    open = { NSE: true, MCX: false };
    const m = make();
    await m.ensureLtp();
    await Bun.sleep(170);
    m.watchdogTick();
    expect(stale()).toEqual(["RELIANCE"]);
  });

  it("both closed: nothing, and no no-tick reconnect", async () => {
    open = { NSE: false, MCX: false };
    const m = make({ noTickReconnectMs: 50 });
    await m.ensureLtp();
    await Bun.sleep(170);
    m.watchdogTick();
    expect(alerts).toEqual([]);
    expect(ltpMock.connections.length).toBe(1);
  });

  it("only a CLOSED market's subscriptions: no no-tick reconnect (an NSE-only book in the MCX evening)", async () => {
    open = { NSE: false, MCX: true };
    const m = make({ noTickReconnectMs: 50, subscriptions: () => [SUBS[0]!] });
    await m.ensureLtp();
    await Bun.sleep(170);
    m.watchdogTick();
    expect(alerts.map((a) => a.kind)).not.toContain("ltp_no_ticks");
    expect(ltpMock.connections.length).toBe(1);
  });

  it("an MCX subscription in session with no tick: the no-tick reconnect + P1 ltp_no_ticks (the evening feed stall)", async () => {
    open = { NSE: false, MCX: true };
    const m = make({ noTickReconnectMs: 50 });
    await m.ensureLtp();
    await Bun.sleep(120);
    m.watchdogTick();
    expect(alerts.map((a) => a.kind)).toContain("ltp_no_ticks");
  });

  it("a market closing ends its episode: the MCX token re-alarms in the next session", async () => {
    open = { NSE: false, MCX: true };
    const m = make();
    await m.ensureLtp();
    await Bun.sleep(170);
    m.watchdogTick();
    open = { NSE: false, MCX: false };
    m.watchdogTick();
    open = { NSE: false, MCX: true };
    await Bun.sleep(170);
    m.watchdogTick();
    expect(stale()).toEqual(["MCX:576264", "MCX:576264"]);
  });
});

describe("wireApp — the union hours follow 'MCX supervised'", () => {
  const RESOLVER = buildResolver([{ token: "2885", symbol: "RELIANCE-EQ", name: "RELIANCE", exch_seg: "NSE", tick_size: "5.000000", expiry: "", strike: "-1.000000", lotsize: "1", instrumenttype: "" }]);
  const wired: ReturnType<typeof wireApp>[] = [];
  afterEach(() => {
    for (const w of wired.splice(0)) {
      w.tracer.stop();
      w.db.close();
    }
    setMcxCalendarForTests(null);
  });
  const wire = (at: Date) => {
    setMcxCalendarForTests(new McxCalendar());
    const w = wireApp({
      dbPath: ":memory:",
      auth: { password: "pw", sessionSecret: "s".repeat(32) },
      angel: { apiKey: "k", clientCode: "c", mpin: "1", totpSecret: "JBSWY3DPEHPK3PXP", restBaseUrl: "http://127.0.0.1:9", wsUrl: "ws://127.0.0.1:9" },
      resolver: RESOLVER,
      now: () => at,
      inbox: { autoStart: false },
    });
    wired.push(w);
    return w;
  };

  it("health market hours at 20:00 on an NSE day: false with MCX off (today), true with MCX on", () => {
    const at = new Date("2026-12-04T20:00:00+05:30");
    const w = wire(at);
    expect(w.health.marketHoursNow()).toBe(false);
    futuresSettingsRepo.update(w.db, { mcxEnabled: true });
    expect(w.health.marketHoursNow()).toBe(true);
  });

  it("health market hours at 10:00: true either way (NSE unchanged)", () => {
    const w = wire(new Date("2026-12-04T10:00:00+05:30"));
    expect(w.health.marketHoursNow()).toBe(true);
  });

  it("wired.supervisorInterval / fastStopsInterval: 5 min / 5 min at 20:00 with MCX off, 15 s / 2 s with MCX on", () => {
    const at = new Date("2026-12-04T20:00:00+05:30");
    const w = wire(at);
    expect(w.supervisorInterval(at)).toBe(300_000);
    expect(w.fastStopsInterval(at)).toBe(300_000);
    futuresSettingsRepo.update(w.db, { mcxEnabled: true });
    expect(w.supervisorInterval(at)).toBe(15_000);
    expect(w.fastStopsInterval(at)).toBe(2_000);
  });

  it("src/index.ts runs the supervisor loop and the fast stop pass on the wired (union) cadences, and the capital page on the MCX day", () => {
    const index = readFileSync(join(import.meta.dir, "..", "..", "src/index.ts"), "utf8");
    expect(index).toMatch(/intervalFor: wired\.supervisorInterval/);
    expect(index).toMatch(/startFastStops\(\(now\) => wired\.fastStopsInterval\(now\)\)/);
    expect(index).toMatch(/extraSession: mcxSessionWhenSupervised\(wired\.db\)/);
  });
});
