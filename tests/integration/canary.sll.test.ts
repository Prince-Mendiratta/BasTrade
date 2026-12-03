// The equity canary's SL-L probe (Dec 2026 order-type swap, the move runbook's M0.7 gate): after the
// far BUY LIMIT is cancelled and proven closed, ONE far-from-market SELL STOPLOSS_LIMIT for 1 share,
// INTRADAY, trigger ~3% below LTP (inside the band), limit = trigger - a small gap; read back from
// the order book ("trigger pending"); cancelled; the cancel proven; ACCEPTED / REJECTED (with
// Angel's message) recorded in the report. Never MARKET. Run against the in-process mock SmartAPI,
// which tracks every order. NO real network.

import { afterEach, beforeEach, describe, expect, it } from "bun:test";
import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DRY_RUN_NOW, MOCK_CREDS } from "../../src/canary/dryRun.ts";
import { startMockAngel, type MockAngel } from "../../src/canary/mockAngel.ts";
import { REGISTERED_STATIC_IP, canaryExitCode, runCanary, type CanaryOptions } from "../../src/canary/canary.ts";
import { makeCapturingRest, wsOrderUpdateTap } from "../../src/canary/io.ts";
import { generateSession } from "../../src/broker/session.ts";
import { buildResolver } from "../../src/broker/instruments.ts";

let out: string;
let mock: MockAngel | undefined;
const lines: string[] = [];
const log = (l: string): void => {
  lines.push(l);
};

beforeEach(() => {
  out = mkdtempSync(join(tmpdir(), "bt-canary-sll-"));
  lines.length = 0;
});
afterEach(() => {
  mock?.close();
  mock = undefined;
  rmSync(out, { recursive: true, force: true });
});

async function setup(mockOpts: Parameters<typeof startMockAngel>[0] = {}, o: { now?: () => Date; signal?: AbortSignal } = {}) {
  mock = await startMockAngel({ now: () => DRY_RUN_NOW, ...mockOpts });
  const { rest: loginRest } = makeCapturingRest({ baseUrl: mock.restUrl, apiKey: MOCK_CREDS.apiKey, getJwt: () => "", readMinIntervalMs: 0 });
  const session = await generateSession(loginRest, MOCK_CREDS.clientCode, MOCK_CREDS.mpin, "123456");
  const { rest, captures } = makeCapturingRest({ baseUrl: mock.restUrl, apiKey: MOCK_CREDS.apiKey, getJwt: () => session.jwtToken, readMinIntervalMs: 0 });
  const resolver = buildResolver(mock.scripRows);
  return {
    rest,
    captures,
    orderUpdates: wsOrderUpdateTap({ url: mock.orderUpdateUrl, jwtToken: session.jwtToken, feedToken: session.feedToken, apiKey: MOCK_CREDS.apiKey, clientCode: MOCK_CREDS.clientCode }),
    resolveEquity: (s: string) => resolver.resolve(s),
    futuresRows: () => mock!.scripRows,
    now: o.now ?? (() => DRY_RUN_NOW),
    publicIp: async () => REGISTERED_STATIC_IP,
    secrets: [session.jwtToken, session.feedToken, MOCK_CREDS.apiKey, MOCK_CREDS.clientCode],
    log,
    ...(o.signal ? { signal: o.signal } : {}),
  };
}

const opts = (o: Partial<CanaryOptions> = {}): CanaryOptions => ({ mode: "equity", confirmLive: false, dryRun: true, symbol: "SBIN", settleMs: 20, outDir: out, ...o });
const places = (): Record<string, unknown>[] => mock!.requests.filter((q) => q.path.endsWith("/placeOrder")).map((q) => q.body);
const cancels = (): Record<string, unknown>[] => mock!.requests.filter((q) => q.path.endsWith("/cancelOrder")).map((q) => q.body);
const onTick = (v: number, tick = 0.05): boolean => Math.abs(v / tick - Math.round(v / tick)) < 1e-6;

describe("the equity SL-L probe", () => {
  it("ACCEPTED: one SELL STOPLOSS_LIMIT, 1 share, INTRADAY, ~3% below LTP inside the band; 'trigger pending'; cancelled and proven closed", async () => {
    const r = await runCanary(opts(), await setup());
    expect(r.outcome.status).toBe("ok");
    expect(canaryExitCode(r.outcome.status)).toBe(0);
    expect(r.outcome.openCanaryOrdersRemaining).toBe(0);

    const [limit, sll] = places();
    expect(places()).toHaveLength(2);
    expect(limit).toMatchObject({ ordertype: "LIMIT", transactiontype: "BUY" }); // the far LIMIT runs first, unchanged
    expect(sll).toMatchObject({ variety: "STOPLOSS", ordertype: "STOPLOSS_LIMIT", transactiontype: "SELL", producttype: "INTRADAY", quantity: "1", exchange: "NSE", duration: "DAY" });
    expect(String(sll!.ordertag)).toMatch(/^BTCANARYS\d{10}$/);
    expect(String(sll!.ordertag)).not.toBe(String(limit!.ordertag));
    const trigger = Number(sll!.triggerprice);
    const price = Number(sll!.price);
    expect(trigger).toBeLessThan(800 * 0.98); // the mock LTP is 800: ≥ 2% away, so it cannot trigger
    expect(trigger).toBeGreaterThanOrEqual(640); // inside the band (lower circuit 640)
    expect(price).toBeLessThan(trigger);
    expect(price).toBeGreaterThanOrEqual(640);
    expect(onTick(trigger) && onTick(price)).toBe(true);

    expect(r.equitySll).toMatchObject({ verdict: "ACCEPTED", closedProven: true, transactiontype: "SELL", product: "INTRADAY", ltp: 800, trigger, limit: price });
    expect(r.equitySll!.check.orderStatus).toBe("trigger pending");
    expect(cancels().at(-1)).toEqual({ variety: "STOPLOSS", orderid: r.equitySll!.check.orderId });
    // The fixture carries the verdict; the summary says it in words.
    expect(JSON.parse(readFileSync(r.fixturePath, "utf8")).equitySll.verdict).toBe("ACCEPTED");
    expect(lines.join("\n")).toMatch(/SL-L .*ACCEPTED.*trigger pending.*cancel proven/);
  });

  it("never MARKET: no order of the run is MARKET or STOPLOSS_MARKET", async () => {
    await runCanary(opts(), await setup());
    for (const b of places()) expect(["LIMIT", "STOPLOSS_LIMIT"]).toContain(String(b.ordertype));
  });

  it("REJECTED at placeOrder (status:false): recorded with Angel's errorcode and message; nothing left open; the run itself is ok", async () => {
    const deps = await setup({
      orderRule: (b) => (b.ordertype === "STOPLOSS_LIMIT" ? { restFail: { message: "Stoploss limit orders are not allowed (mock)", errorcode: "AB4036" } } : null),
    });
    const r = await runCanary(opts(), deps);
    expect(r.outcome.status).toBe("ok");
    expect(r.outcome.openCanaryOrdersRemaining).toBe(0);
    expect(r.equitySll).toMatchObject({ verdict: "REJECTED", closedProven: true });
    expect(r.equitySll!.message).toContain("AB4036");
    expect(r.equitySll!.message).toContain("Stoploss limit orders are not allowed");
    expect(r.outcome.warnings.join(" ")).toMatch(/SL-L REJECTED/);
    expect(lines.join("\n")).toMatch(/SL-L .*REJECTED/);
  });

  it("REJECTED by the exchange (accepted, then 'rejected' in the book): recorded with the book's text", async () => {
    const deps = await setup({ orderRule: (b) => (b.ordertype === "STOPLOSS_LIMIT" ? { rejectText: "RMS:Rule: STOPLOSS_LIMIT not allowed (mock)" } : null) });
    const r = await runCanary(opts(), deps);
    expect(r.outcome.status).toBe("ok");
    expect(r.equitySll).toMatchObject({ verdict: "REJECTED", closedProven: true });
    expect(r.equitySll!.message).toContain("STOPLOSS_LIMIT not allowed");
  });

  it("a cancel that is NOT proven: a loud failure (exit 3) with manual-cancel instructions naming the SL-L", async () => {
    // The LIMIT's cancel works; only the SL-L ignores its cancels (by tag).
    const deps = await setup({ ignoreCancelTag: /^BTCANARYS/ });
    const r = await runCanary(opts(), deps);
    expect(r.outcome.status).toBe("open_order_remaining");
    expect(canaryExitCode(r.outcome.status)).toBe(3);
    expect(r.outcome.openCanaryOrdersRemaining).toBe(1);
    expect(r.equitySll).toMatchObject({ verdict: "ACCEPTED", closedProven: false });
    const text = lines.join("\n");
    expect(text).toMatch(/!!!/);
    expect(text).toContain(r.equitySll!.check.ordertag);
    expect(text).toMatch(/cancel .*Angel One app/i);
    // The final check retried the cancel on the SL-L (by its id, variety STOPLOSS).
    expect(cancels().filter((c) => c.orderid === r.equitySll!.check.orderId && c.variety === "STOPLOSS").length).toBeGreaterThanOrEqual(2);
  });

  it("if the SL-L fills: FILLED, loud square-off instructions, exit 3", async () => {
    const r = await runCanary(opts(), await setup({ fillTag: /^BTCANARYS/ }));
    expect(r.outcome.status).toBe("filled");
    expect(canaryExitCode(r.outcome.status)).toBe(3);
    expect(lines.join("\n")).toMatch(/ORDER FILLED/);
  });

  it("not sent outside the window (re-checked right before it): skipped, NOT proven, said so", async () => {
    let clock = DRY_RUN_NOW;
    const late = new Date("2026-11-30T15:00:30+05:30");
    const deps = await setup({ onPlace: () => (clock = late) }, { now: () => clock });
    const r = await runCanary(opts(), deps);
    expect(places()).toHaveLength(1); // only the LIMIT
    expect(r.equitySll).toMatchObject({ verdict: "UNPROVEN", closedProven: false });
    expect(r.equitySll!.message).toMatch(/window/);
    expect(r.outcome.warnings.join(" ")).toMatch(/SL-L probe skipped/);
    expect(r.outcome.openCanaryOrdersRemaining).toBe(0);
  });

  it("an abort while the SL-L is working: the finally block cancels it by id (variety STOPLOSS) and proves it closed", async () => {
    const ac = new AbortController();
    const deps = await setup({ onPlace: (b) => (b.ordertype === "STOPLOSS_LIMIT" ? ac.abort("SIGINT") : undefined) }, { signal: ac.signal });
    const r = await runCanary(opts(), deps);
    expect(r.outcome.status).toBe("aborted");
    expect(cancels().some((c) => c.variety === "STOPLOSS")).toBe(true);
    expect(r.outcome.openCanaryOrdersRemaining).toBe(0);
  });

  it("no SL-L when the LIMIT step did not end ok (e.g. the LIMIT was rejected)", async () => {
    const r = await runCanary(opts(), await setup({ orderRule: (b) => (b.ordertype === "LIMIT" ? { rejectText: "RMS:Rule: rejected (mock)" } : null) }));
    expect(r.outcome.status).toBe("rejected");
    expect(places()).toHaveLength(1);
    expect(r.equitySll).toBeUndefined();
  });

  it("equityStopLimit: false leaves the probe out (the LIMIT path alone)", async () => {
    const r = await runCanary(opts({ equityStopLimit: false }), await setup());
    expect(r.outcome.status).toBe("ok");
    expect(places()).toHaveLength(1);
    expect(r.equitySll).toBeUndefined();
  });
});
