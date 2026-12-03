// v2 Wave 2, Batch T0 — the TradingView emulator (scripts/tv-emulate.ts). TDD: written first.
//
// The emulator is driven against a REAL HTTP listener on 127.0.0.1 (Bun.serve, ephemeral port)
// whose handler is the in-process app (createApp + MockBroker + in-memory sqlite + a db-backed
// TraceRecorder). It must:
//   • render the checked-in template EXACTLY and POST it with
//     `Content-Type: application/json; charset=utf-8` (TradingView's own content type);
//   • assert HTTP 200 within the 3 s TradingView budget and record the latency;
//   • surface the `x-trace-id` and, with --follow + dashboard credentials from env, fetch
//     /api/traces/:id and print the timeline (the trace id round-trips);
//   • cover the modes --one, --duplicate, --bad-secret, --text-plain, --csv (+ --dry-run, --speed);
//   • refuse production URLs without --i-know-this-is-prod, refuse a secret on argv, and never
//     print the secret.
//
// HERMETIC: no network beyond 127.0.0.1; no real Angel calls.

import { describe, it, expect, beforeAll, afterAll, beforeEach, afterEach } from "bun:test";
import { mkdtempSync, writeFileSync, rmSync } from "node:fs";
import { tmpdir, hostname, networkInterfaces } from "node:os";
import { join } from "node:path";
import type { Database } from "bun:sqlite";
import { openDb } from "../../src/store/db.ts";
import { MockBroker } from "../../src/broker/mock.ts";
import { createApp } from "../../src/server/webhook.ts";
import { angelSessionRepo, dayStateRepo, inboxRepo, symbolsRepo } from "../../src/store/repositories.ts";
import { TraceRecorder } from "../../src/observability/trace.ts";
import { Logger, setLogger, getLogger } from "../../src/observability/logger.ts";
import {
  UsageError,
  loadTemplate,
  parseArgs,
  renderTvTemplate,
  runEmulator,
  type EmulatorDeps,
  type EmulatorOptions,
} from "../../scripts/tv-emulate.ts";
import { settle } from "../helpers/settle.ts";

const SECRET = "emu-secret-Zq81";
const PASSWORD = "emu-dash-pw";
const NOW = new Date("2026-05-23T04:30:00.000Z"); // 10:00 IST

interface Received {
  contentType: string | null;
  body: string;
}

let db: Database;
let broker: MockBroker;
let tracer: TraceRecorder;
let server: ReturnType<typeof Bun.serve>;
let url: string;
let received: Received[] = [];
let lines: string[] = [];
let prevLogger: ReturnType<typeof getLogger>;
let tmp: string;

function seed(d: Database): void {
  d.query(
    `INSERT INTO settings (id, kill_switch, max_open_positions, max_daily_loss, total_capital, trading_start, trading_end, webhook_secret, global_paper_mode)
     VALUES (1, 1, 5, 0, 10000000, '09:15', '15:15', ?, 0)`,
  ).run(SECRET);
  symbolsRepo.upsert(d, {
    symbol: "RELIANCE",
    enabled: true,
    product: "MIS",
    qty: 1,
    slPct: 1,
    targetPct: 2,
    bandLowerPct: 50,
    bandUpperPct: 50,
    allowLong: true,
    allowShort: true,
  });
  dayStateRepo.ensureToday(d, "2026-05-23");
  dayStateRepo.update(d, "2026-05-23", { capitalConfirmed: true });
  angelSessionRepo.set(d, { jwtToken: "j", feedToken: "f", generatedAt: NOW.toISOString() });
}

beforeAll(() => {
  prevLogger = getLogger();
  setLogger(new Logger({ sink: { write: () => {} } }));
  tmp = mkdtempSync(join(tmpdir(), "tv-emulate-"));
  server = Bun.serve({
    hostname: "127.0.0.1",
    port: 0,
    async fetch(req) {
      const { pathname } = new URL(req.url);
      if (pathname === "/webhook") {
        const body = await req.clone().text();
        received.push({ contentType: req.headers.get("content-type"), body });
      }
      return app().fetch(req);
    },
  });
  url = `http://127.0.0.1:${server.port}/webhook`;
});

afterAll(() => {
  server.stop(true);
  setLogger(prevLogger);
  rmSync(tmp, { recursive: true, force: true });
});

let appInstance: ReturnType<typeof createApp> | undefined;
function app(): ReturnType<typeof createApp> {
  if (!appInstance) throw new Error("app not built");
  return appInstance;
}

beforeEach(() => {
  db = openDb(":memory:");
  broker = new MockBroker();
  seed(db);
  broker.setLtp("RELIANCE", 1245.25);
  tracer = new TraceRecorder({ db, flushIntervalMs: 0 });
  appInstance = createApp({
    broker,
    db,
    now: () => NOW,
    tracer,
    auth: { password: PASSWORD, sessionSecret: "sess" },
    instance: "test",
  });
  received = [];
  lines = [];
});
afterEach(() => db.close());

function deps(extra: Partial<EmulatorDeps> = {}): EmulatorDeps {
  return {
    env: { TV_EMULATE_SECRET: SECRET, CORE_DASHBOARD_PASSWORD: PASSWORD },
    log: (l: string) => lines.push(l),
    now: () => NOW,
    sleep: async () => {},
    ...extra,
  };
}

function opts(o: Partial<EmulatorOptions>): EmulatorOptions {
  return { ...parseArgs(["--one", "--symbol", "RELIANCE", "--action", "BUY", "--price", "1245.25", "--url", url]), ...o };
}

function noSecretPrinted(): void {
  for (const l of lines) expect(l).not.toContain(SECRET);
}

describe("parseArgs", () => {
  it("defaults to a LOCAL url and parses --one", () => {
    const o = parseArgs(["--one", "--symbol", "SBIN", "--action", "sell", "--price", "99.05"]);
    expect(o.mode).toBe("one");
    expect(o.symbol).toBe("SBIN");
    expect(o.action).toBe("SELL");
    expect(o.price).toBe(99.05);
    expect(new URL(o.url).hostname).toBe("127.0.0.1");
    expect(o.iKnowThisIsProd).toBe(false);
  });

  it("refuses a secret on argv (both --secret X and --secret=X)", () => {
    expect(() => parseArgs(["--one", "--secret", "x"])).toThrow(UsageError);
    expect(() => parseArgs(["--one", "--secret=x"])).toThrow(/argv/);
  });

  it("requires exactly one mode", () => {
    expect(() => parseArgs(["--symbol", "SBIN"])).toThrow(UsageError);
    expect(() => parseArgs(["--one", "--duplicate"])).toThrow(UsageError);
  });

  it("M1: --speed / --sides outside --csv are rejected, not silently ignored", () => {
    expect(() => parseArgs(["--one", "--speed", "2"])).toThrow(UsageError);
    expect(() => parseArgs(["--duplicate", "--sides", "long"])).toThrow(/--csv/);
    expect(parseArgs(["--one", "--dry-run"]).dryRun).toBe(true); // --dry-run is honoured in every mode
  });

  it("v3: --action EXIT, --exchange and --strategy-id parse (and are validated)", () => {
    expect(parseArgs(["--one", "--action", "exit"]).action).toBe("EXIT");
    expect(parseArgs(["--one", "--exchange", "NSE_DLY"]).exchange).toBe("NSE_DLY");
    expect(parseArgs(["--one", "--strategy-id", "other-ind"]).strategyId).toBe("other-ind");
    expect(() => parseArgs(["--one", "--exchange", "NSE DLY"])).toThrow(UsageError);
    expect(() => parseArgs(["--one", "--strategy-id", "a,b"])).toThrow(UsageError);
  });

  it("rejects a bad action / price / speed", () => {
    expect(() => parseArgs(["--one", "--action", "CLOSE"])).toThrow(UsageError);
    expect(() => parseArgs(["--one", "--price", "abc"])).toThrow(UsageError);
    expect(() => parseArgs(["--csv", "f.csv", "--symbol", "X", "--speed", "-1"])).toThrow(UsageError);
  });
});

describe("--one", () => {
  it("BUY: renders the template EXACTLY, sends application/json; charset=utf-8, 200 < 3 s, PLACE", async () => {
    const barTime = "2026-05-23T04:25:00Z";
    const report = await runEmulator(opts({ barTime }), deps());
    expect(report.ok).toBe(true);
    expect(report.sends.length).toBe(1);
    const s = report.sends[0]!;
    expect(s.status).toBe(200);
    expect(s.latencyMs).toBeGreaterThanOrEqual(0);
    expect(s.latencyMs).toBeLessThan(3000);
    // R2 — 200 means "accepted into the inbox"; the worker decides (and places) right after.
    expect(s.json as Record<string, unknown>).toMatchObject({ ok: true, accepted: true });
    await settle(appInstance!);
    expect(s.traceId).toMatch(/^[0-9A-Za-z]{10,}$/);

    expect(received.length).toBe(1);
    expect(received[0]!.contentType).toBe("application/json; charset=utf-8");
    const expected = renderTvTemplate(loadTemplate("BUY"), {
      ticker: "RELIANCE",
      close: 1245.25,
      time: new Date(barTime),
      timenow: NOW,
      secret: SECRET,
    });
    expect(received[0]!.body).toBe(expected);
    expect(broker.getOrders().filter((o) => o.purpose === "entry").length).toBe(1);
    expect(lines.join("\n")).toContain(s.traceId!);
    noSecretPrinted();
  });

  it("SELL opens a short", async () => {
    const report = await runEmulator(opts({ action: "SELL" }), deps());
    expect(report.ok).toBe(true);
    await settle(appInstance!);
    expect(broker.getOrders()[0]?.side).toBe("SELL");
  });

  it("--follow: logs in with env credentials, fetches /api/traces/:id, the trace id round-trips", async () => {
    const report = await runEmulator(opts({ follow: true }), deps());
    expect(report.ok).toBe(true);
    const s = report.sends[0]!;
    const tl = s.timeline as { traceId: string; events: { stage: string }[] } | undefined;
    expect(tl?.traceId).toBe(s.traceId!);
    expect(tl?.events[0]?.stage).toBe("webhook.received");
    expect(tl?.events.some((e) => e.stage === "decide.end")).toBe(true);
    const out = lines.join("\n");
    expect(out).toContain("webhook.received");
    expect(out).not.toContain(PASSWORD);
    noSecretPrinted();
  });

  it("--follow without dashboard credentials fails clearly (the send itself still happens)", async () => {
    const report = await runEmulator(opts({ follow: true }), deps({ env: { TV_EMULATE_SECRET: SECRET } }));
    expect(report.ok).toBe(false);
    expect(report.failures.join(" ")).toMatch(/CORE_DASHBOARD_PASSWORD/);
    expect(received.length).toBe(1);
  });

  it("fails (non-ok) when the response exceeds the latency budget", async () => {
    const slowFetch = (async (input: string | URL | Request) => {
      if (String(input).endsWith("/health")) return Response.json({ ok: true, service: "bastrade", instance: "test" });
      await new Promise((r) => setTimeout(r, 60));
      return Response.json({ ok: true, decision: "PLACE" }, { headers: { "x-trace-id": "T1" } });
    }) as unknown as typeof fetch;
    const report = await runEmulator(opts({}), deps({ fetch: slowFetch, budgetMs: 20 }));
    expect(report.ok).toBe(false);
    expect(report.failures.join(" ")).toMatch(/budget/);
  });

  it("fails clearly when no secret is configured (env or --secret-file)", async () => {
    await expect(runEmulator(opts({}), deps({ env: {} }))).rejects.toThrow(/TV_EMULATE_SECRET|--secret-file/);
    expect(received.length).toBe(0);
  });

  it("reads the secret from --secret-file (trimmed)", async () => {
    const f = join(tmp, "secret.txt");
    writeFileSync(f, `${SECRET}\n`);
    const report = await runEmulator(opts({ secretFile: f }), deps({ env: {} }));
    expect(report.ok).toBe(true);
    expect((report.sends[0]!.json as Record<string, unknown>).accepted).toBe(true);
    noSecretPrinted();
  });
});

describe("MCX M5 scenarios — {{exchange}} picks the config key", () => {
  const mcx = (o: Partial<EmulatorOptions> = {}) => opts({ symbol: "CRUDEOIL1!", exchange: "MCX", price: 5482, ...o });

  it("--one MCX: the ticker (with its '!') and {{exchange}} MCX are rendered verbatim; the core files it under MCX:CRUDEOIL1!", async () => {
    expect(parseArgs(["--one", "--symbol", "CRUDEOIL1!", "--exchange", "MCX"])).toMatchObject({ symbol: "CRUDEOIL1!", exchange: "MCX" });
    const barTime = "2026-05-23T04:25:00Z";
    const report = await runEmulator(mcx({ barTime }), deps());
    expect(report.ok).toBe(true);
    expect(received[0]!.body).toBe(renderTvTemplate(loadTemplate("BUY"), { ticker: "CRUDEOIL1!", exchange: "MCX", close: 5482, time: new Date(barTime), timenow: NOW, secret: SECRET }));
    await settle(appInstance!);
    expect(inboxRepo.recent(db, 1)[0]).toMatchObject({ symbol: "MCX:CRUDEOIL1!", exchange: "MCX" });
    // The plan line names the config key, so a run shows which dashboard row the alert needs.
    expect(lines.join("\n")).toContain("MCX:CRUDEOIL1!");
    expect(broker.getOrders()).toEqual([]); // no MCX:CRUDEOIL1! row here: SKIP symbol_not_allowed, never an order
    noSecretPrinted();
  });

  it("--duplicate MCX: the second identical MCX body is SKIP duplicate", async () => {
    const report = await runEmulator(mcx({ mode: "duplicate" }), deps());
    expect(report.ok).toBe(true);
    expect(report.sends[1]!.json).toMatchObject({ decision: "SKIP", reason: "duplicate" });
  });

  it("--one with an exchange the core does not trade (NFO) expects — and gets — 400 invalid_exchange; nothing stored", async () => {
    const report = await runEmulator(mcx({ exchange: "NFO" }), deps());
    expect(report.ok).toBe(true);
    expect(report.sends[0]!.status).toBe(400);
    expect(report.sends[0]!.json).toEqual({ ok: false, error: "invalid_exchange" });
    expect(inboxRepo.recent(db, 5)).toHaveLength(0);
    // …and a known exchange that the core then refuses with 400 is a FAILURE (not silently ok).
    const broken = await runEmulator(mcx({ exchange: "MCX" }), deps({ fetch: (async (input: string | URL | Request) => String(input).endsWith("/health") ? Response.json({ ok: true, service: "bastrade", instance: "test" }) : Response.json({ ok: false, error: "invalid_exchange" }, { status: 400 })) as unknown as typeof fetch }));
    expect(broken.ok).toBe(false);
  });
});

describe("other modes", () => {
  it("--duplicate: the second identical body is SKIP duplicate, one order", async () => {
    const report = await runEmulator(opts({ mode: "duplicate" }), deps());
    expect(report.ok).toBe(true);
    expect(report.sends.length).toBe(2);
    expect(received[0]!.body).toBe(received[1]!.body);
    expect(report.sends[1]!.json).toMatchObject({ decision: "SKIP", reason: "duplicate" });
    expect(broker.getOrders().filter((o) => o.purpose === "entry").length).toBe(1);
    noSecretPrinted();
  });

  it("--bad-secret: 401 unauthorized (R2: checked before anything is stored), no order, the real secret never sent", async () => {
    const report = await runEmulator(opts({ mode: "bad-secret" }), deps());
    expect(report.ok).toBe(true);
    expect(report.sends[0]!.status).toBe(401);
    expect(report.sends[0]!.json).toEqual({ ok: false, error: "unauthorized" });
    expect(received[0]!.body).not.toContain(SECRET);
    expect(broker.getOrders()).toEqual([]);
  });

  it("--bad-secret needs no real secret", async () => {
    const report = await runEmulator(opts({ mode: "bad-secret" }), deps({ env: {} }));
    expect(report.ok).toBe(true);
  });

  it("--text-plain: sends the Pine plain-text message as text/plain → 400 invalid_json (expected)", async () => {
    const report = await runEmulator(opts({ mode: "text-plain" }), deps({ env: {} }));
    expect(report.ok).toBe(true);
    expect(received[0]!.contentType).toBe("text/plain; charset=utf-8");
    expect(received[0]!.body).toContain("BUY CONFIRMED | RELIANCE @ 1245.25");
    expect(report.sends[0]!.status).toBe(400);
    expect(report.sends[0]!.json).toEqual({ ok: false, error: "invalid_json" });
    expect(broker.getOrders()).toEqual([]);
  });

  it("M1: --one --dry-run prints the body and contacts nothing (not even /health)", async () => {
    const calls: string[] = [];
    const f = (async (input: string | URL | Request) => {
      calls.push(String(input));
      return Response.json({});
    }) as unknown as typeof fetch;
    for (const mode of ["one", "duplicate", "bad-secret", "text-plain"] as const) {
      const report = await runEmulator(opts({ mode, dryRun: true }), deps({ fetch: f }));
      expect(report.ok).toBe(true);
      expect(report.sends).toEqual([]);
      expect(report.planned.length).toBe(mode === "duplicate" ? 2 : 1);
    }
    expect(calls).toEqual([]);
    expect(received).toEqual([]);
    expect(lines.join("\n")).toContain("DRY RUN");
    noSecretPrinted();
  });

  it("nit: a secret of ANY length is scrubbed from output (even 2 chars)", async () => {
    const f = join(tmp, "short-secret.txt");
    writeFileSync(f, "Zq\n");
    await runEmulator(opts({ secretFile: f }), deps({ env: {} }));
    expect(received.length).toBe(1);
    for (const l of lines) expect(l).not.toContain("Zq");
  });

  it('nit: a secret containing " or \\ is refused (it would break the JSON body)', async () => {
    for (const bad of ['ab"cd', "ab\\cd"]) {
      const f = join(tmp, "bad-secret.txt");
      writeFileSync(f, bad);
      await expect(runEmulator(opts({ secretFile: f }), deps({ env: {} }))).rejects.toThrow(/must not contain/);
    }
    expect(received).toEqual([]);
  });

  it("--text-plain --action SELL uses Condition 4's message", async () => {
    await runEmulator(opts({ mode: "text-plain", action: "SELL" }), deps({ env: {} }));
    expect(received[0]!.body).toContain("SELL CONFIRMED | RELIANCE");
  });
});

describe("--csv", () => {
  const CSV = [
    "Trade number,Type,Date and time,Signal,Price INR,Size (qty),Net PnL INR",
    "2,Exit short,2026-05-23 11:00,EXIT,1240.10,1,5",
    "2,Entry short,2026-05-23 10:30,SELL,1245.25,1,5",
    "1,Exit long,2026-05-23 10:20,EXIT,1250.00,1,4.75",
    "1,Entry long,2026-05-23 10:00,BUY,1245.25,1,4.75",
  ].join("\n");

  function csvFile(): string {
    const f = join(tmp, "trades.csv");
    writeFileSync(f, CSV);
    return f;
  }

  it("--dry-run prints what it would send (secret redacted) and sends nothing", async () => {
    const report = await runEmulator(
      { ...opts({}), mode: "csv", csv: csvFile(), dryRun: true, speed: 1 },
      deps(),
    );
    expect(report.ok).toBe(true);
    expect(received.length).toBe(0);
    expect(report.sends.length).toBe(0);
    expect(report.planned.length).toBe(2);
    expect(report.planned[0]!.action).toBe("BUY");
    expect(report.planned[0]!.barTime).toBe("2026-05-23T04:30:00Z"); // 10:00 IST → UTC Z
    expect(report.planned[1]!.action).toBe("SELL");
    expect(report.planned[1]!.offsetMs).toBe(30 * 60_000);
    const out = lines.join("\n");
    expect(out).toContain('"barTime": "2026-05-23T04:30:00Z"');
    noSecretPrinted();
  });

  it("re-fires the entries in order, spaced by bar time ÷ speed", async () => {
    const waits: number[] = [];
    const report = await runEmulator(
      { ...opts({ follow: true }), mode: "csv", csv: csvFile(), speed: 60 },
      deps({ sleep: async (ms: number) => void waits.push(ms) }),
    );
    expect(report.ok).toBe(true);
    expect(report.sends.length).toBe(2);
    expect(received.map((r) => (JSON.parse(r.body) as { action: string }).action)).toEqual(["BUY", "SELL"]);
    expect(received.every((r) => r.contentType === "application/json; charset=utf-8")).toBe(true);
    // 30 min apart at 60× → ~30 s of waiting in total.
    expect(waits.reduce((a, b) => a + b, 0)).toBeCloseTo(30_000, -2);
    // First alert PLACEs; the SELL is skipped position_exists (one position per symbol).
    // R2 — the decisions come from the trace (--follow); the bodies only say "accepted".
    expect(report.sends[0]!.outcome).toMatchObject({ decision: "PLACE", state: "done" });
    expect(report.sends[1]!.outcome).toMatchObject({ decision: "SKIP", reason: "position_exists" });
    // M3 — an end-of-run summary.
    expect(report.summary).toEqual({ placed: 1, skipped: { position_exists: 1 }, errors: 0 });
    expect(report.warnings).toEqual([]);
    const out = lines.join("\n");
    expect(out).toMatch(/PLACE 1/);
    expect(out).toMatch(/position_exists 1/);
    noSecretPrinted();
  });

  it("M3: a replay that is ALL skips does not look like a clean success", async () => {
    const report = await runEmulator(
      { ...opts({ symbol: "NOTCONFIGURED", follow: true }), mode: "csv", csv: csvFile(), speed: Number.POSITIVE_INFINITY },
      deps(),
    );
    expect(report.sends.length).toBe(2);
    expect(report.summary).toEqual({ placed: 0, skipped: { symbol_not_allowed: 2 }, errors: 0 });
    expect(report.warnings.length).toBeGreaterThan(0);
    const out = lines.join("\n");
    expect(out).toContain("WARNING");
    expect(lines[lines.length - 1]).not.toContain("OK");
  });
});

describe("safety", () => {
  /** A fetch stub: records EVERY call (incl. /health) and answers /health with `healthBody`. */
  const spy = (healthBody: unknown = { ok: true, service: "bastrade", instance: "test" }) => {
    const calls: { url: string; method: string; redirect: string | undefined }[] = [];
    const f = (async (input: string | URL | Request, init?: RequestInit) => {
      const u = String(input instanceof Request ? input.url : input);
      calls.push({ url: u, method: init?.method ?? "GET", redirect: init?.redirect });
      if (u.endsWith("/health")) return Response.json(healthBody);
      return Response.json({ ok: true, decision: "SKIP", reason: "outside_hours" }, { headers: { "x-trace-id": "T" } });
    }) as unknown as typeof fetch;
    return { calls, posts: () => calls.filter((c) => c.method === "POST"), fetch: f };
  };

  // ── B3 layer 1: the address guard (normalised host + DNS + local interfaces) ──────────────
  const localV4 = Object.values(networkInterfaces())
    .flat()
    .filter((a): a is NonNullable<typeof a> => !!a && a.family === "IPv4")
    .map((a) => a.address);
  const PROD_URLS = [
    "https://bastrade.princem.si/webhook",
    "https://BASTRADE.princem.si:443/webhook",
    "https://bastrade.princem.si./webhook", // trailing dot
    "http://20.219.30.202/webhook",
    "http://[::ffff:20.219.30.202]/webhook", // IPv4-mapped IPv6
    "http://127.0.0.1:8080/webhook", // the production core daemon listens on *:8080
    "http://127.0.0.2:8080/webhook", // all of 127/8 is loopback
    "http://localhost:8080/webhook",
    "http://localhost.:8080/webhook",
    "http://[::1]:8080/webhook",
    "http://[::ffff:127.0.0.1]:8080/webhook",
    "http://0.0.0.0:8080/webhook",
    "http://[::]:8080/webhook",
    "https://127.0.0.1/webhook", // local :443 is Caddy, the public front
    `http://${hostname()}:8080/webhook`, // this machine's own name
    ...localV4.map((a) => `http://${a}:8080/webhook`), // every interface (eth0, docker bridges, …)
  ];
  for (const prodUrl of PROD_URLS) {
    it(`B3: refuses ${prodUrl} without --i-know-this-is-prod (nothing contacted)`, async () => {
      const s = spy();
      await expect(runEmulator(opts({ url: prodUrl }), deps({ fetch: s.fetch }))).rejects.toThrow(
        /--i-know-this-is-prod/,
      );
      expect(s.calls).toEqual([]);
    });
  }

  // ── B3 layer 2: identity allowlist via /health `instance` ─────────────────────────────────
  for (const [label, body] of [
    ["no instance field (today's live core)", { ok: true, service: "bastrade" }],
    ['instance "prod"', { ok: true, service: "bastrade", instance: "prod" }],
    ["an unknown instance", { ok: true, service: "bastrade", instance: "staging" }],
  ] as const) {
    it(`B3: refuses a target whose /health reports ${label} — nothing POSTed`, async () => {
      const s = spy(body);
      await expect(runEmulator(opts({ url: "http://127.0.0.1:9999/webhook" }), deps({ fetch: s.fetch }))).rejects.toThrow(
        /instance/,
      );
      expect(s.posts()).toEqual([]);
    });
  }

  it('B3: sends to a non-prod-address target that reports instance "dev"', async () => {
    const s = spy({ ok: true, service: "bastrade", instance: "dev" });
    const report = await runEmulator(opts({ url: "http://127.0.0.1:9999/webhook" }), deps({ fetch: s.fetch }));
    expect(report.ok).toBe(true);
    expect(s.posts().length).toBe(1);
  });

  it("sends to production only with --i-know-this-is-prod (and still requires service=bastrade)", async () => {
    const s = spy({ ok: true, service: "bastrade", instance: "prod" });
    const report = await runEmulator(
      opts({ url: "https://bastrade.princem.si/webhook", iKnowThisIsProd: true }),
      deps({ fetch: s.fetch }),
    );
    expect(report.ok).toBe(true);
    expect(s.posts().map((c) => c.url)).toEqual(["https://bastrade.princem.si/webhook"]);

    const other = spy({ hello: "world" });
    await expect(
      runEmulator(opts({ url: "https://bastrade.princem.si/webhook", iKnowThisIsProd: true }), deps({ fetch: other.fetch })),
    ).rejects.toThrow(/not a BasTrade server/);
    expect(other.posts()).toEqual([]);
  });

  it("refuses a target whose /health is not BasTrade (wrong port / unrelated service) — nothing POSTed", async () => {
    const s = spy("<!doctype html>");
    await expect(runEmulator(opts({ url: "http://127.0.0.1:9999/webhook" }), deps({ fetch: s.fetch }))).rejects.toThrow(
      /not a BasTrade server/,
    );
    expect(s.posts()).toEqual([]);
  });

  it("refuses an unreachable target before sending", async () => {
    await expect(runEmulator(opts({ url: "http://127.0.0.1:1/webhook" }), deps())).rejects.toThrow(/unreachable/);
  });

  it("B2: every fetch uses redirect: manual", async () => {
    const s = spy();
    await runEmulator(opts({ follow: true, url: "http://127.0.0.1:9999/webhook" }), deps({ fetch: s.fetch }));
    expect(s.calls.length).toBeGreaterThan(2);
    for (const c of s.calls) expect(c.redirect).toBe("manual");
  });

  it("the default URL is not the production core port", () => {
    const o = parseArgs(["--one"]);
    expect(new URL(o.url).port).not.toBe("8080");
  });

  it("--dry-run to a production URL is allowed (nothing is contacted)", async () => {
    const s = spy();
    const f = join(tmp, "one.csv");
    writeFileSync(f, "Trade #,Type,Date/Time,Price INR,Quantity\n1,Entry long,2026-05-23 10:00,100,1\n");
    const report = await runEmulator(
      { ...opts({ url: "https://bastrade.princem.si/webhook" }), mode: "csv", csv: f, dryRun: true },
      deps({ fetch: s.fetch }),
    );
    expect(report.ok).toBe(true);
    expect(s.calls).toEqual([]);
  });
});

// ── B2 / M2 with REAL listeners: a redirector in front of a sink ───────────────────────────────
describe("redirects and the --follow origin (real 127.0.0.1 listeners)", () => {
  let sink: ReturnType<typeof Bun.serve>;
  let sinkHits: string[];
  let redirector: ReturnType<typeof Bun.serve> | undefined;

  beforeEach(() => {
    sinkHits = [];
    sink = Bun.serve({
      hostname: "127.0.0.1",
      port: 0, // the OS picks a free ephemeral port
      async fetch(req) {
        sinkHits.push(`${req.method} ${new URL(req.url).pathname} ${await req.text()}`);
        return Response.json({ ok: true, service: "bastrade", instance: "test", decision: "PLACE" });
      },
    });
  });
  afterEach(() => {
    sink.stop(true);
    redirector?.stop(true);
    redirector = undefined;
  });

  /** A listener that answers some paths itself and 307s the rest to the sink. */
  function startRedirector(own: (path: string) => Response | null): string {
    redirector = Bun.serve({
      hostname: "127.0.0.1",
      port: 0,
      fetch(req) {
        const path = new URL(req.url).pathname;
        return own(path) ?? new Response(null, { status: 307, headers: { location: `http://127.0.0.1:${sink.port}${path}` } });
      },
    });
    return `http://127.0.0.1:${redirector.port}/webhook`;
  }

  it("B2: a redirected /health is a hard failure — the sink receives nothing", async () => {
    const target = startRedirector(() => null);
    await expect(runEmulator(opts({ url: target }), deps())).rejects.toThrow(/redirected; nothing sent/);
    expect(sinkHits).toEqual([]);
  });

  it("B2: a redirected webhook POST is NOT followed — the secret never reaches the sink", async () => {
    const target = startRedirector((p) => (p === "/health" ? Response.json({ service: "bastrade", instance: "test" }) : null));
    const report = await runEmulator(opts({ url: target }), deps());
    expect(report.ok).toBe(false);
    expect(report.failures.join(" ")).toMatch(/redirected/);
    expect(sinkHits).toEqual([]);
    noSecretPrinted();
  });

  it("B2/M2: a redirected /api/login is NOT followed — the password never reaches the sink", async () => {
    const target = startRedirector((p) =>
      p === "/health"
        ? Response.json({ service: "bastrade", instance: "test" })
        : p === "/webhook"
          ? Response.json({ ok: true, decision: "PLACE" }, { headers: { "x-trace-id": "01TRACE" } })
          : null,
    );
    const report = await runEmulator(opts({ url: target, follow: true }), deps());
    expect(report.ok).toBe(false);
    expect(report.failures.join(" ")).toMatch(/redirected/);
    expect(sinkHits).toEqual([]);
    expect(lines.join("\n")).not.toContain(PASSWORD);
  });

  it("M2: --core-url that is not a (non-prod) BasTrade is refused BEFORE any alert is sent", async () => {
    const notBastrade = Bun.serve({ hostname: "127.0.0.1", port: 0, fetch: () => new Response("hello") });
    try {
      await expect(
        runEmulator(opts({ follow: true, coreUrl: `http://127.0.0.1:${notBastrade.port}` }), deps()),
      ).rejects.toThrow(/not a BasTrade server/);
      expect(received).toEqual([]);
    } finally {
      notBastrade.stop(true);
    }
  });

  it("M2: --core-url pointing at production is refused without --i-know-this-is-prod", async () => {
    // A STUB fetch: even a regressed emulator must never be able to reach the real core on :8080.
    const calls: string[] = [];
    const stub = (async (input: string | URL | Request) => {
      calls.push(String(input));
      return Response.json({ ok: true, service: "bastrade", instance: "test" });
    }) as unknown as typeof fetch;
    await expect(
      runEmulator(opts({ follow: true, coreUrl: "http://127.0.0.1:8080" }), deps({ fetch: stub })),
    ).rejects.toThrow(/--i-know-this-is-prod/);
    expect(calls).toEqual([]);
  });
});
