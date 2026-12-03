// MCX M0 — the zero-risk margin probe: margin/v1/batch for one MCX contract at qty = lotsize,
// qty = 1 and qty = 2 × lotsize, then a verdict on whether Angel's MCX `quantity` is in UNITS or
// LOTS. Runs only against the in-process mock (loopback, OS-picked port). It must NEVER call an
// order endpoint, must never pick the NCO row, and must refuse a non-loopback target unless live.

import { describe, it, expect, beforeEach, afterEach } from "bun:test";
import { mkdtempSync, readFileSync, rmSync, existsSync, statSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { MOCK_CREDS, startMockAngel, type MockAngel } from "../../src/canary/mockAngel.ts";
import { makeCapturingRest } from "../../src/canary/io.ts";
import { generateSession } from "../../src/broker/session.ts";
import { REGISTERED_STATIC_IP } from "../../src/canary/canary.ts";
import { probeExitCode, probeRest, runMarginProbe, runProbeDryRun, type MarginProbeOptions } from "../../src/canary/marginProbe.ts";

let out: string;
const lines: string[] = [];
const log = (l: string): void => {
  lines.push(l);
};
beforeEach(() => {
  out = mkdtempSync(join(tmpdir(), "bt-mcx-probe-"));
  lines.length = 0;
});
afterEach(() => rmSync(out, { recursive: true, force: true }));

const ORDER_PATHS = ["/placeOrder", "/modifyOrder", "/cancelOrder"];
const marginBodies = (m: MockAngel) => m.requests.filter((q) => q.path.endsWith("/margin/v1/batch")).map((q) => q.body as { positions: Record<string, unknown>[] });

describe("runProbeDryRun — the verdict for each simulated Angel behaviour", () => {
  it("UNITS (qty 1 rejected): verdict units, exit 0, the next step is --qty-unit units", async () => {
    const { report, mock } = await runProbeDryRun({ simulate: "units", nonMultiple: "reject", outDir: out, log, keepMock: true });
    try {
      expect(report.outcome.status).toBe("ok");
      expect(report.verdict.qtyUnit).toBe("units");
      expect(probeExitCode(report)).toBe(0);
      expect(lines.join("\n")).toMatch(/VERDICT: UNITS/);
      expect(lines.join("\n")).toMatch(/--qty-unit units/);
      // Never an order.
      expect(mock.requests.some((q) => ORDER_PATHS.some((p) => q.path.endsWith(p)))).toBe(false);
    } finally {
      mock.close();
    }
  });

  it("UNITS with pro-rata or rounded-up qty 1: still units", async () => {
    for (const nonMultiple of ["prorata", "roundup"] as const) {
      const { report } = await runProbeDryRun({ simulate: "units", nonMultiple, outDir: out, log });
      expect(report.verdict.qtyUnit).toBe("units");
    }
  });

  it("LOTS: verdict lots, exit 0, with a loud warning and --qty-unit lots", async () => {
    const { report } = await runProbeDryRun({ simulate: "lots", outDir: out, log });
    expect(report.verdict.qtyUnit).toBe("lots");
    expect(probeExitCode(report)).toBe(0);
    const text = lines.join("\n");
    expect(text).toMatch(/VERDICT: LOTS/);
    expect(text).toMatch(/--qty-unit lots/);
  });

  it("every margin call fails: inconclusive, exit 5", async () => {
    const { report } = await runProbeDryRun({ simulate: "units", outDir: out, log, mockOptions: { mcx: { marginFails: true } } });
    expect(report.verdict.qtyUnit).toBe("inconclusive");
    expect(probeExitCode(report)).toBe(5);
  });

  // Review M1(a) — a calculator that ignores the quantity must not read as UNITS.
  it("a margin answer that ignores the quantity (same ₹ at 10, 1, 20): inconclusive", async () => {
    const { report } = await runProbeDryRun({ simulate: "lots", outDir: out, log, mockOptions: { mcx: { flatMargin: true } } });
    expect(report.verdict.qtyUnit).toBe("inconclusive");
    expect(probeExitCode(report)).toBe(5);
  });

  // Review M1(b) — LOTS truth with 4× INTRADAY leverage: INTRADAY alone reads "units"; CARRYFORWARD
  // (no broker leverage) reads "lots"; they disagree → inconclusive, never UNITS.
  it("LOTS with a leveraged INTRADAY margin: never units", async () => {
    const { report } = await runProbeDryRun({ simulate: "lots", outDir: out, log, mockOptions: { mcx: { intradayLeverage: 4 } } });
    expect(report.verdict.perProduct.INTRADAY?.qtyUnit).toBe("units");
    expect(report.verdict.perProduct.CARRYFORWARD?.qtyUnit).toBe("lots");
    expect(report.verdict.qtyUnit).toBe("inconclusive");
  });

  it("UNITS with a leveraged INTRADAY margin: CARRYFORWARD decides → units", async () => {
    const { report } = await runProbeDryRun({ simulate: "units", outDir: out, log, mockOptions: { mcx: { intradayLeverage: 4 } } });
    expect(report.verdict.perProduct.CARRYFORWARD?.qtyUnit).toBe("units");
    expect(report.verdict.qtyUnit).toBe("units");
  });

  it("CARRYFORWARD not probed (--products INTRADAY): inconclusive, and it says why", async () => {
    const { report } = await runProbeDryRun({ simulate: "units", outDir: out, log, probe: { products: ["INTRADAY"] } });
    expect(report.verdict.perProduct.INTRADAY?.qtyUnit).toBe("units");
    expect(report.verdict.qtyUnit).toBe("inconclusive");
    expect(report.verdict.reasons.join(" ")).toMatch(/CARRYFORWARD/);
  });

  it("a lotsize-1 contract (GOLD) is inconclusive by construction", async () => {
    const { report } = await runProbeDryRun({ simulate: "units", outDir: out, log, probe: { underlying: "GOLD" } });
    expect(report.verdict.qtyUnit).toBe("inconclusive");
    expect(report.verdict.reasons.join(" ")).toMatch(/lotsize 1/i);
  });
});

describe("runProbeDryRun — what it sends", () => {
  it("one quote, then qty 10, 1, 20 for INTRADAY and CARRYFORWARD on the MCX token (never NCO), LIMIT at the LTP", async () => {
    const { report, mock } = await runProbeDryRun({ simulate: "units", outDir: out, log, keepMock: true });
    try {
      const quote = mock.requests.filter((q) => q.path.includes("/market/v1/quote"));
      expect(quote).toHaveLength(1);
      expect(quote[0]!.body).toEqual({ mode: "FULL", exchangeTokens: { MCX: ["576265"] } });
      const bodies = marginBodies(mock);
      expect(bodies).toHaveLength(6);
      const positions = bodies.map((b) => {
        expect(b.positions).toHaveLength(1); // one position per call: a rejected qty cannot sink the others
        return b.positions[0]!;
      });
      for (const p of positions) {
        expect(p).toMatchObject({ exchange: "MCX", token: "576265", price: 7961, tradeType: "BUY", orderType: "LIMIT" });
      }
      expect(positions.map((p) => `${p.productType}:${p.qty}`)).toEqual([
        "INTRADAY:10",
        "INTRADAY:1",
        "INTRADAY:20",
        "CARRYFORWARD:10",
        "CARRYFORWARD:1",
        "CARRYFORWARD:20",
      ]);
      expect(report.contract).toMatchObject({ exchange: "MCX", token: "576265", tradingsymbol: "CRUDEOILM18DEC26FUT", lotSize: 10, tickSize: 1 });
      expect(report.pointValue).toBe(10);
      expect(report.notionalPerLot).toBe(79610);
    } finally {
      mock.close();
    }
  });

  it("records each result (margin or the rejection) and writes a private, redacted fixture", async () => {
    const { report } = await runProbeDryRun({ simulate: "units", nonMultiple: "reject", outDir: out, log });
    const intraday = report.results.filter((x) => x.product === "INTRADAY");
    expect(intraday.map((x) => [x.qty, x.margin])).toEqual([
      [10, 8800],
      [1, null],
      [20, 17600],
    ]);
    expect(intraday[1]!.error).toMatch(/multiple of lot/i);
    expect(existsSync(report.fixturePath)).toBe(true);
    expect(report.fixturePath).toMatch(/mcx-margin-probe-\d{6}\.json$/);
    expect(statSync(report.fixturePath).mode & 0o777).toBe(0o600);
    const text = readFileSync(report.fixturePath, "utf8");
    for (const s of [MOCK_CREDS.jwt, MOCK_CREDS.feed, MOCK_CREDS.apiKey, MOCK_CREDS.clientCode, MOCK_CREDS.mpin]) expect(text).not.toContain(s);
    const fx = JSON.parse(text);
    expect(fx.kind).toBe("bastrade-mcx-margin-probe");
    expect(fx.version).toBe(1);
    expect(fx.dryRun).toBe(true);
    expect(fx.verdict.qtyUnit).toBe("units");
  });

  it("custom --qtys and --products are honoured", async () => {
    const { mock } = await runProbeDryRun({ simulate: "units", outDir: out, log, keepMock: true, probe: { qtys: [10, 1], products: ["INTRADAY"] } });
    try {
      expect(marginBodies(mock).map((b) => b.positions[0]!.qty)).toEqual([10, 1]);
    } finally {
      mock.close();
    }
  });
});

describe("runMarginProbe — guards (all before any network call)", () => {
  let mock: MockAngel;
  afterEach(() => mock?.close());

  async function deps(over: { publicIp?: () => Promise<string> } = {}) {
    mock = await startMockAngel({});
    const { rest: loginRest } = makeCapturingRest({ baseUrl: mock.restUrl, apiKey: MOCK_CREDS.apiKey, getJwt: () => "", readMinIntervalMs: 0 });
    const s = await generateSession(loginRest, MOCK_CREDS.clientCode, MOCK_CREDS.mpin, "000000");
    const { rest, captures } = makeCapturingRest({ baseUrl: mock.restUrl, apiKey: MOCK_CREDS.apiKey, getJwt: () => s.jwtToken, readMinIntervalMs: 0 });
    let ipCalls = 0;
    return {
      d: {
        rest,
        captures,
        futuresRows: () => mock.scripRows,
        now: () => new Date("2026-11-30T10:30:00+05:30"),
        publicIp:
          over.publicIp ??
          (async () => {
            ipCalls += 1;
            return REGISTERED_STATIC_IP;
          }),
        secrets: [s.jwtToken, s.feedToken, MOCK_CREDS.apiKey, MOCK_CREDS.clientCode],
        log,
        sleep: async () => {},
      },
      ipCalls: () => ipCalls,
    };
  }
  const opts = (o: Partial<MarginProbeOptions>): MarginProbeOptions => ({ live: false, confirmLive: false, baseUrl: mock.restUrl, outDir: out, ...o });

  it("address guard: a dry run against a non-loopback base URL (real Angel) is refused, nothing sent", async () => {
    const { d, ipCalls } = await deps();
    const before = mock.requests.length;
    const r = await runMarginProbe(opts({ baseUrl: "https://apiconnect.angelone.in" }), d);
    expect(r.outcome.status).toBe("refused");
    expect(r.outcome.errors.join(" ")).toMatch(/loopback|address/i);
    expect(probeExitCode(r)).toBe(2);
    expect(mock.requests.length).toBe(before);
    expect(ipCalls()).toBe(0);
  });

  it("--live without --confirm-live is refused before the IP lookup and before any REST call", async () => {
    const { d, ipCalls } = await deps();
    const before = mock.requests.length;
    const r = await runMarginProbe(opts({ live: true, confirmLive: false }), d);
    expect(r.outcome.status).toBe("refused");
    expect(r.outcome.errors.join(" ")).toContain("--confirm-live");
    expect(ipCalls()).toBe(0);
    expect(mock.requests.length).toBe(before);
  });

  it("--live --confirm-live from a host that is not the registered static IP is refused", async () => {
    const { d } = await deps({ publicIp: async () => "1.2.3.4" });
    const before = mock.requests.length;
    const r = await runMarginProbe(opts({ live: true, confirmLive: true }), d);
    expect(r.outcome.status).toBe("refused");
    expect(r.outcome.errors.join(" ")).toMatch(/20\.219\.30\.202/);
    expect(mock.requests.length).toBe(before);
  });

  it("--live --confirm-live on the static IP runs (here against the mock) and is marked live", async () => {
    const { d, ipCalls } = await deps();
    const r = await runMarginProbe(opts({ live: true, confirmLive: true }), d);
    expect(r.outcome.status).toBe("ok");
    expect(r.dryRun).toBe(false);
    expect(ipCalls()).toBe(1);
    expect(r.verdict.qtyUnit).toBe("units");
  });

  // Review L2 — an ALLOW-list: only the quote and the margin calculator.
  it("probeRest allows only the quote and margin/v1/batch", async () => {
    const seen: string[] = [];
    const inner = { post: async <T>(p: string): Promise<T> => (seen.push(p), null as T) };
    const r = probeRest(inner);
    await r.post("/rest/secure/angelbroking/market/v1/quote/", {});
    await r.post("/rest/secure/angelbroking/margin/v1/batch", {});
    for (const p of [
      "/rest/secure/angelbroking/order/v1/placeOrder",
      "/rest/secure/angelbroking/order/v1/getOrderBook",
      "/rest/secure/angelbroking/order/v1/getPosition",
      "/rest/auth/angelbroking/user/v1/loginByPassword",
      "/rest/secure/angelbroking/margin/v1/batch/../../order/v1/placeOrder",
    ]) {
      await expect(r.post(p, {})).rejects.toThrow(/never calls/);
    }
    expect(seen).toEqual(["/rest/secure/angelbroking/market/v1/quote/", "/rest/secure/angelbroking/margin/v1/batch"]);
  });

  it("the probe's REST is read-only: an order path is refused even if asked", async () => {
    const { d } = await deps();
    const posts: string[] = [];
    const spy = { post: async <T>(p: string, b: unknown): Promise<T> => (posts.push(p), d.rest.post<T>(p, b)) };
    const r = await runMarginProbe(opts({}), { ...d, rest: spy });
    expect(r.outcome.status).toBe("ok");
    expect(posts.every((p) => !ORDER_PATHS.some((o) => p.endsWith(o)))).toBe(true);
  });

  it("no unexpired MCX contract for the underlying → refused (no guessing)", async () => {
    const { d } = await deps();
    const r = await runMarginProbe(opts({ underlying: "NOSUCH" }), d);
    expect(r.outcome.status).toBe("refused");
    expect(r.outcome.errors.join(" ")).toMatch(/NOSUCH/);
  });

  it("an unknown point value without --point-value is refused; with it the probe runs", async () => {
    const { d } = await deps();
    const r = await runMarginProbe(opts({ underlying: "MYSTERYOIL" }), d);
    expect(r.outcome.status).toBe("refused");
    expect(r.outcome.errors.join(" ")).toMatch(/point value/i);
    const r2 = await runMarginProbe(opts({ underlying: "MYSTERYOIL", pointValue: 10 }), d);
    expect(r2.outcome.status).toBe("ok");
  });
});
