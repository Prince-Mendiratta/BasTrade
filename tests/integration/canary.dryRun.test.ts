// T0b / F0 — the live canary, run end to end against the in-process mock SmartAPI
// (REST + order-update WebSocket). This is exactly what `--dry-run` does. NO real network.

import { describe, it, expect, beforeEach, afterEach } from "bun:test";
import { mkdtempSync, readFileSync, rmSync, existsSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { runDryRun, DRY_RUN_NOW, MOCK_CREDS } from "../../src/canary/dryRun.ts";
import { startMockAngel, type MockAngel } from "../../src/canary/mockAngel.ts";
import { runCanary, REGISTERED_STATIC_IP, type CanaryOptions } from "../../src/canary/canary.ts";
import { makeCapturingRest, wsOrderUpdateTap } from "../../src/canary/io.ts";
import { generateSession } from "../../src/broker/session.ts";
import { buildResolver } from "../../src/broker/instruments.ts";

let out: string;
const lines: string[] = [];
const log = (l: string): void => {
  lines.push(l);
};

beforeEach(() => {
  out = mkdtempSync(join(tmpdir(), "bt-canary-"));
  lines.length = 0;
});
afterEach(() => rmSync(out, { recursive: true, force: true }));

function readFixture(path: string): Record<string, any> {
  return JSON.parse(readFileSync(path, "utf8"));
}

describe("runDryRun (the --dry-run flow)", () => {
  it("equity: place far LIMIT qty 1 → modify lower → cancel → the SL-L probe; fixture written, redacted, nothing left open", async () => {
    const { reports, mock } = await runDryRun({ modes: ["equity"], outDir: out, settleMs: 30, log, keepMock: true });
    try {
      const r = reports[0]!;
      expect(r.outcome.status).toBe("ok");
      expect(r.outcome.openCanaryOrdersRemaining).toBe(0);
      expect(r.steps.map((s) => s.name)).toEqual([
        "quote", "orderbook_preflight", "place", "orderbook_after_place", "quote_before_modify", "modify", "orderbook_after_modify", "cancel", "orderbook_final",
        "sll_quote", "sll_place", "sll_orderbook_after_place", "sll_cancel", "sll_orderbook_final",
      ]);
      // --dry-run exercises the SL-L probe: ACCEPTED ("trigger pending"), cancelled, proven closed.
      expect(r.equitySll).toMatchObject({ verdict: "ACCEPTED", closedProven: true, transactiontype: "SELL", product: "INTRADAY" });
      expect(r.equitySll!.check.orderStatus).toBe("trigger pending");
      const sll = mock.requests.filter((q) => q.path.endsWith("/placeOrder"))[1]!.body;
      expect(sll).toMatchObject({ variety: "STOPLOSS", ordertype: "STOPLOSS_LIMIT", transactiontype: "SELL", producttype: "INTRADAY", quantity: "1", exchange: "NSE" });
      expect(lines.join("\n")).toMatch(/SL-L.*ACCEPTED/);

      const place = mock.requests.find((q) => q.path.endsWith("/placeOrder"))!.body;
      expect(place).toMatchObject({ variety: "NORMAL", ordertype: "LIMIT", transactiontype: "BUY", quantity: "1", exchange: "NSE", duration: "DAY" });
      expect(Number(place.price)).toBeLessThanOrEqual(0.9 * mock.equity.ltp);
      expect(Number(place.price)).toBeGreaterThanOrEqual(mock.equity.lowerCircuit!);
      expect(String(place.ordertag)).toMatch(/^BTCANARYE\d{10}$/);
      const modify = mock.requests.find((q) => q.path.endsWith("/modifyOrder"))!.body;
      expect(Number(modify.price)).toBeLessThan(Number(place.price));
      expect(modify.orderid).toBe(r.orderId);
      const cancels = mock.requests.filter((q) => q.path.endsWith("/cancelOrder")).map((q) => q.body);
      expect(cancels[0]).toEqual({ variety: "NORMAL", orderid: r.orderId });
      expect(cancels[1]).toEqual({ variety: "STOPLOSS", orderid: r.equitySll!.check.orderId });

      expect(existsSync(r.fixturePath)).toBe(true);
      const text = readFileSync(r.fixturePath, "utf8");
      for (const s of [MOCK_CREDS.jwt, MOCK_CREDS.feed, MOCK_CREDS.apiKey, MOCK_CREDS.clientCode, MOCK_CREDS.mpin]) {
        expect(text).not.toContain(s);
      }
      const fx = readFixture(r.fixturePath);
      expect(fx.kind).toBe("bastrade-live-canary");
      expect(fx.version).toBe(1);
      expect(fx.dryRun).toBe(true);
      expect(fx.ordertag).toBe(place.ordertag);
      expect(fx.orderUpdates.length).toBeGreaterThanOrEqual(3);
      expect(fx.observed.ordertagEchoed).toEqual({ placeResponse: false, orderBook: true, orderUpdates: true });
      expect(fx.observed.orderUpdateFields).toContain("orderData.orderstatus");
      expect(fx.observed.orderBookFields).toContain("ordertag");
      expect(fx.observed.placeResponseFields).toContain("data.orderid");
      // The current parser's verdict on each captured message is pinned in the fixture.
      expect(fx.observed.mapOrderUpdateResults).toHaveLength(fx.orderUpdates.length);
      expect(lines.join("\n")).toContain("observed fields");
    } finally {
      mock.close();
    }
  });

  it("nfo: 1 lot (qty = lotsize) of the near-month NIFTY future, INTRADAY, ~1.5% below LTP", async () => {
    const { reports, mock } = await runDryRun({ modes: ["nfo"], outDir: out, settleMs: 30, log, keepMock: true });
    try {
      const r = reports[0]!;
      expect(r.outcome.status).toBe("ok");
      const place = mock.requests.find((q) => q.path.endsWith("/placeOrder"))!.body;
      expect(place).toMatchObject({ exchange: "NFO", tradingsymbol: "NIFTY29DEC26FUT", symboltoken: "58875", quantity: "65", producttype: "INTRADAY", ordertype: "LIMIT" });
      expect(String(place.ordertag)).toMatch(/^BTCANARYF/);
      const off = (mock.future.ltp - Number(place.price)) / mock.future.ltp;
      expect(off).toBeGreaterThanOrEqual(0.01);
      expect(off).toBeLessThanOrEqual(0.019);
      // Tick 0.10 from the master's 10.000000 paise.
      expect(Math.abs(Number(place.price) * 10 - Math.round(Number(place.price) * 10))).toBeLessThan(1e-6);
      const modify = mock.requests.find((q) => q.path.endsWith("/modifyOrder"))!.body;
      expect((mock.future.ltp - Number(modify.price)) / mock.future.ltp).toBeLessThanOrEqual(0.019);
      expect(Number(modify.price)).toBeLessThan(Number(place.price));
    } finally {
      mock.close();
    }
  });

  it("both modes in one dry run", async () => {
    const { reports } = await runDryRun({ modes: ["equity", "nfo"], outDir: out, settleMs: 20, log });
    expect(reports.map((r) => r.outcome.status)).toEqual(["ok", "ok"]);
  });
});

// Direct runCanary against a configurable mock — error paths.
describe("runCanary safety paths", () => {
  let mock: MockAngel;
  afterEach(() => mock?.close());

  async function setup(mockOpts: Parameters<typeof startMockAngel>[0] = {}, signal?: AbortSignal) {
    mock = await startMockAngel(mockOpts);
    // The in-process mock has no rate limit (R1's SmartApiRest spaces reads 1 req/s by default).
    const { rest: loginRest } = makeCapturingRest({ baseUrl: mock.restUrl, apiKey: MOCK_CREDS.apiKey, getJwt: () => "", readMinIntervalMs: 0 });
    const session = await generateSession(loginRest, MOCK_CREDS.clientCode, MOCK_CREDS.mpin, "123456");
    const { rest, captures } = makeCapturingRest({ baseUrl: mock.restUrl, apiKey: MOCK_CREDS.apiKey, getJwt: () => session.jwtToken, readMinIntervalMs: 0 });
    const resolver = buildResolver(mock.scripRows);
    return {
      rest,
      captures,
      orderUpdates: wsOrderUpdateTap({ url: mock.orderUpdateUrl, jwtToken: session.jwtToken, feedToken: session.feedToken, apiKey: MOCK_CREDS.apiKey, clientCode: MOCK_CREDS.clientCode }),
      resolveEquity: (s: string) => resolver.resolve(s),
      futuresRows: () => mock.scripRows,
      now: () => DRY_RUN_NOW,
      publicIp: async () => REGISTERED_STATIC_IP,
      secrets: [session.jwtToken, session.feedToken, MOCK_CREDS.apiKey, MOCK_CREDS.clientCode],
      log,
      ...(signal ? { signal } : {}),
    };
  }

  const equityOpts = (o: Partial<CanaryOptions> = {}): CanaryOptions => ({
    mode: "equity",
    confirmLive: false,
    dryRun: true,
    symbol: "SBIN",
    settleMs: 20,
    outDir: out,
    ...o,
  });

  it("an error mid-flow (modify fails) still cancels the order and leaves nothing open", async () => {
    const deps = await setup({ failOn: "modify" });
    const r = await runCanary(equityOpts(), deps);
    expect(r.outcome.status).toBe("error");
    expect(r.outcome.errors.join(" ")).toMatch(/modify/i);
    expect(mock.requests.some((q) => q.path.endsWith("/cancelOrder"))).toBe(true);
    expect(r.outcome.openCanaryOrdersRemaining).toBe(0);
    expect(existsSync(r.fixturePath)).toBe(true);
  });

  it("an abort (SIGINT) after placing cancels the order", async () => {
    const ac = new AbortController();
    const deps = await setup({ onPlace: () => ac.abort() }, ac.signal);
    const r = await runCanary(equityOpts(), deps);
    expect(r.outcome.status).toBe("aborted");
    expect(mock.requests.some((q) => q.path.endsWith("/cancelOrder"))).toBe(true);
    expect(mock.requests.some((q) => q.path.endsWith("/modifyOrder"))).toBe(false);
    expect(r.outcome.openCanaryOrdersRemaining).toBe(0);
  });

  it("refuses before placing when 0.9 × LTP is below the lower circuit", async () => {
    const deps = await setup({ equity: { lowerCircuit: 760 } }); // ltp 800 → 720 < 760
    const r = await runCanary(equityOpts(), deps);
    expect(r.outcome.status).toBe("refused");
    expect(mock.requests.some((q) => q.path.endsWith("/placeOrder"))).toBe(false);
  });

  it("refuses when the quote carries no price band (unsure → abort)", async () => {
    const deps = await setup({ equity: { lowerCircuit: null } });
    const r = await runCanary(equityOpts(), deps);
    expect(r.outcome.status).toBe("refused");
    expect(mock.requests.some((q) => q.path.endsWith("/placeOrder"))).toBe(false);
  });

  it("reports a fill loudly (status filled) and does not modify", async () => {
    const deps = await setup({ fillOnPlace: true });
    const r = await runCanary(equityOpts(), deps);
    expect(r.outcome.status).toBe("filled");
    expect(mock.requests.some((q) => q.path.endsWith("/modifyOrder"))).toBe(false);
    expect(lines.join("\n")).toMatch(/FILLED/);
  });

  it("an exchange rejection (e.g. LPP) is captured, not retried", async () => {
    const deps = await setup({ rejectOnPlace: true });
    const r = await runCanary({ ...equityOpts(), mode: "nfo", symbol: undefined }, deps);
    expect(r.outcome.status).toBe("rejected");
    expect(mock.requests.filter((q) => q.path.endsWith("/placeOrder"))).toHaveLength(1);
    expect(mock.requests.some((q) => q.path.endsWith("/modifyOrder"))).toBe(false);
  });

  it("the final check flags an order that is still open after cancel", async () => {
    const deps = await setup({ ignoreCancel: true });
    const r = await runCanary(equityOpts(), deps);
    expect(r.outcome.status).toBe("open_order_remaining");
    expect(r.outcome.openCanaryOrdersRemaining).toBe(1);
    // It retried the cancel once from the final check.
    expect(mock.requests.filter((q) => q.path.endsWith("/cancelOrder")).length).toBeGreaterThanOrEqual(2);
  });

  it("a live run without --confirm-live is refused before any REST call", async () => {
    const deps = await setup();
    const before = mock.requests.length;
    const r = await runCanary(equityOpts({ dryRun: false, confirmLive: false }), deps);
    expect(r.outcome.status).toBe("refused");
    expect(r.outcome.errors.join(" ")).toContain("confirm-live");
    expect(mock.requests.length).toBe(before);
  });
});

describe("scripts/live-canary.ts CLI", () => {
  const script = join(import.meta.dir, "../../scripts/live-canary.ts");
  // Network safety: the child runs in a temp cwd (so no .env is auto-loaded), with every Angel
  // credential blanked and every Angel URL pointed at a closed local port. Even if a guard
  // regressed, the child could not reach Angel, the live core or any production address.
  const CLOSED = "127.0.0.1:9";
  const safeEnv = (): Record<string, string> => ({
    PATH: process.env.PATH ?? "",
    HOME: process.env.HOME ?? "",
    ANGEL_API_KEY: "",
    ANGEL_CLIENT_CODE: "",
    ANGEL_MPIN: "",
    ANGEL_TOTP_SECRET: "",
    ANGEL_REST_BASE_URL: `http://${CLOSED}`,
    ANGEL_WS_URL: `ws://${CLOSED}`,
    ANGEL_ORDER_UPDATE_URL: `ws://${CLOSED}`,
    ANGEL_INSTRUMENT_MASTER_URL: `http://${CLOSED}/master.json`,
    ANGEL_INSTRUMENT_MASTER_CACHE_PATH: join(out, "scripmaster.json"),
    DB_PATH: join(out, "none.db"),
  });

  it("--dry-run exits 0 and prints the observed-field summary", async () => {
    const p = Bun.spawn(["bun", "run", script, "--dry-run", "--settle-ms", "20", "--out", out], {
      cwd: out,
      stdout: "pipe",
      stderr: "pipe",
      env: safeEnv(),
    });
    const code = await p.exited;
    const stdout = await new Response(p.stdout).text();
    expect(code).toBe(0);
    expect(stdout).toContain("observed fields");
    expect(stdout).toContain("[canary] equity: ok");
    expect(stdout).toContain("[canary] nfo: ok");
  }, 20_000);

  // C1 — SIGINT, SIGTERM and SIGHUP (an SSH drop) all abort AND cancel. The dry run uses the
  // same signal wiring as the live path (installAbortSignals in scripts/live-canary.ts).
  for (const sig of ["SIGINT", "SIGTERM", "SIGHUP"] as const) {
    it(`${sig} mid-flow cancels the order, verifies the book and exits 130`, async () => {
      const p = Bun.spawn(["bun", "run", script, "--dry-run", "--mode", "equity", "--settle-ms", "1500", "--out", out], {
        cwd: out,
        stdout: "pipe",
        stderr: "pipe",
        env: safeEnv(),
      });
      const reader = p.stdout.getReader();
      const dec = new TextDecoder();
      let text = "";
      const t0 = Date.now();
      while (!text.includes("placed order") && Date.now() - t0 < 10_000) {
        const { value, done } = await reader.read();
        if (done) break;
        text += dec.decode(value);
      }
      expect(text).toContain("placed order");
      p.kill(sig);
      for (;;) {
        const { value, done } = await reader.read();
        if (done) break;
        text += dec.decode(value);
      }
      const code = await p.exited;
      const stderr = await new Response(p.stderr).text();
      expect(code).toBe(130);
      expect(stderr).toContain(sig);
      expect(text).toContain("equity: aborted");
      expect(text).toContain(`aborted (${sig})`); // N1 — names the actual signal
      expect(text).toContain("open canary orders remaining: 0");
      expect(text).not.toContain("modified");
    }, 30_000);
  }

  it("refuses a live run without --confirm-live (exit 2, no network)", async () => {
    const p = Bun.spawn(["bun", "run", script, "--mode", "equity", "--symbol", "SBIN"], {
      cwd: out,
      stdout: "pipe",
      stderr: "pipe",
      env: safeEnv(),
    });
    const code = await p.exited;
    const stderr = await new Response(p.stderr).text();
    expect(code).toBe(2);
    expect(stderr).toContain("--confirm-live");
  }, 20_000);
});
