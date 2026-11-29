// Wave 2 R3a — the daily scrip-master refresh (audit 05 R19): once per IST trading day before the
// open (SCRIP_REFRESH_AT, default 08:30) and at boot when the cache is from an earlier day. Atomic:
// temp file + rename on disk, one reference swap in memory (a lookup in flight keeps the old
// resolver). A failed / empty / implausible download keeps the old master, with a P1 — the resolver
// is never emptied. Open positions keep their stored contract snapshots (F1).

import { describe, it, expect, beforeEach, afterEach } from "bun:test";
import { existsSync, mkdtempSync, readdirSync, readFileSync, rmSync, statSync, utimesSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { ScripMasterRow } from "../../src/broker/instruments.ts";
import { DeferredResolver } from "../../src/broker/deferredResolver.ts";
import { ScripMasterRefresher, type ScripRefreshDeps } from "../../src/broker/scripMasterRefresh.ts";
import { loadInstrumentResolver } from "../../src/broker/instrumentMaster.ts";
import { AngelBroker } from "../../src/broker/angel.ts";
import { SmartApiRest } from "../../src/broker/smartApiRest.ts";
import { openDb } from "../../src/store/db.ts";
import { MockSmartApi } from "../helpers/mockSmartApi.ts";

const at = (ist: string, date = "2026-11-30") => new Date(Date.parse(`${date}T${ist}:00.000+05:30`));
const row = (name: string, token: string): ScripMasterRow => ({ token, symbol: `${name}-EQ`, name, exch_seg: "NSE", tick_size: "5.000000" });
const OLD: ScripMasterRow[] = [row("RELIANCE", "2885"), row("TCS", "11536")];
const NEW: ScripMasterRow[] = [row("RELIANCE", "2885"), row("TCS", "11536"), row("INFY", "1594")];

let dir: string;
let cachePath: string;
let clock: Date;
let alerts: { kind: string; payload: Record<string, unknown> }[];
let resolver: DeferredResolver;
let body: () => Response | Promise<Response>;
let fetches: number;

beforeEach(async () => {
  dir = mkdtempSync(join(tmpdir(), "bastrade-r3a-scrip-"));
  cachePath = join(dir, "scripmaster.json");
  writeFileSync(cachePath, JSON.stringify(OLD));
  const y = at("09:00", "2026-11-27").getTime() / 1000; // the cache was written last Friday
  utimesSync(cachePath, y, y);
  clock = at("08:00");
  alerts = [];
  fetches = 0;
  body = () => Response.json(NEW);
  resolver = new DeferredResolver();
  resolver.set(await loadInstrumentResolver({ cachePath, maxAgeMs: Number.POSITIVE_INFINITY }));
});
afterEach(() => rmSync(dir, { recursive: true, force: true }));

function make(over: Partial<ScripRefreshDeps> = {}): ScripMasterRefresher {
  return new ScripMasterRefresher({
    url: "http://scrip.invalid/OpenAPIScripMaster.json",
    cachePath,
    fetchImpl: (async () => {
      fetches += 1;
      return body();
    }) as unknown as typeof fetch,
    apply: (r) => resolver.set(r),
    alert: (kind, payload) => alerts.push({ kind, payload }),
    now: () => clock,
    refreshAt: "08:30",
    ...over,
  });
}

describe("ScripMasterRefresher — schedule", () => {
  it("at boot, a cache from an earlier IST day is refreshed at once (even before 08:30)", async () => {
    const r = make();
    await r.tick();
    expect(fetches).toBe(1);
    expect(resolver.resolve("INFY").symboltoken).toBe("1594");
    await r.tick(); // 08:00 — the daily run is still due at 08:30
    expect(fetches).toBe(1);
  });

  it("the daily run happens once at/after 08:30 on a trading day; not again that day; not on a weekend", async () => {
    const now = at("07:00").getTime() / 1000;
    utimesSync(cachePath, now, now); // today's (early) cache: no boot refresh
    const r = make();
    await r.tick();
    expect(fetches).toBe(0);
    clock = at("08:30");
    await r.tick();
    clock = at("12:00");
    await r.tick();
    expect(fetches).toBe(1);
    clock = at("08:45", "2026-12-05"); // Saturday: no daily run (the boot catch-up is the first tick only)
    await r.tick();
    expect(fetches).toBe(1);
  });

  it("a cache downloaded today AFTER 08:30 (a 09:00 restart) counts as today's run", async () => {
    const t = at("08:50").getTime() / 1000;
    utimesSync(cachePath, t, t);
    clock = at("09:00");
    await make().tick();
    expect(fetches).toBe(0);
  });
});

describe("ScripMasterRefresher — atomic swap", () => {
  it("writes a temp file then renames it (no partial file, no temp left behind) and swaps the resolver", async () => {
    const r = make();
    expect(await r.refresh("manual")).toBe("refreshed");
    expect(JSON.parse(readFileSync(cachePath, "utf8"))).toEqual(NEW);
    expect(readdirSync(dir)).toEqual(["scripmaster.json"]);
    expect(r.status().rows).toBe(3);
    expect(r.status().lastRefreshAt).toBe(clock.toISOString());
  });

  it("a lookup holding the OLD resolver keeps using it after the swap (one reference swap)", async () => {
    const old = (resolver as unknown as { inner: { resolve: (s: string) => { symboltoken: string } } }).inner;
    body = () => Response.json([row("RELIANCE", "9999"), row("TCS", "11536")]);
    await make().refresh("manual");
    expect(old.resolve("RELIANCE").symboltoken).toBe("2885");
    expect(resolver.resolve("RELIANCE").symboltoken).toBe("9999");
  });

  it("concurrent refreshes share one download (single-flight)", async () => {
    const r = make();
    await Promise.all([r.refresh("a"), r.refresh("b"), r.refresh("c")]);
    expect(fetches).toBe(1);
  });
});

describe("ScripMasterRefresher — failure keeps the old master (never empty), with a P1", () => {
  const cases: [string, () => Response | Promise<Response>][] = [
    ["HTTP 500", () => new Response("down", { status: 500 })],
    ["a non-JSON body", () => new Response("<html>", { status: 200 })],
    ["an empty array", () => Response.json([])],
    ["no equity rows at all", () => Response.json([{ token: "1", symbol: "X", name: "X", exch_seg: "MCX", tick_size: "1" }])],
    ["implausibly small (< half the previous master)", () => Response.json([row("RELIANCE", "2885")])],
    ["a network failure", () => Promise.reject(new Error("ECONNREFUSED"))],
  ];
  for (const [what, b] of cases) {
    it(what, async () => {
      body = b;
      const before = readFileSync(cachePath, "utf8");
      const mtime = statSync(cachePath).mtimeMs;
      const r = make({ minFractionOfPrevious: 0.6 });
      r.noteRows(OLD.length);
      expect(await r.refresh("manual")).toBe("failed");
      expect(resolver.resolve("RELIANCE").symboltoken).toBe("2885");
      expect(resolver.resolve("TCS").symboltoken).toBe("11536");
      expect(readFileSync(cachePath, "utf8")).toBe(before);
      expect(statSync(cachePath).mtimeMs).toBe(mtime);
      expect(alerts.map((a) => a.kind)).toEqual(["scrip_master_refresh_failed"]);
      expect(readdirSync(dir)).toEqual(["scripmaster.json"]);
      expect(r.status().lastError).not.toBeNull();
    });
  }

  it("a hanging download times out (bounded) and keeps the old master", async () => {
    body = () => new Promise<Response>(() => {});
    const r = make({
      timeoutMs: 50,
      fetchImpl: ((_: unknown, init?: RequestInit) =>
        new Promise<Response>((_, reject) => init?.signal?.addEventListener("abort", () => reject(new Error("aborted"))))) as unknown as typeof fetch,
    });
    const t0 = performance.now();
    expect(await r.refresh("manual")).toBe("failed");
    expect(performance.now() - t0).toBeLessThan(2000);
    expect(resolver.resolve("RELIANCE").symboltoken).toBe("2885");
  });

  it("after a failed daily run, tick() retries later the same day (bounded cadence); one P1 per day", async () => {
    const now = at("07:00").getTime() / 1000;
    utimesSync(cachePath, now, now);
    body = () => new Response("down", { status: 503 });
    const r = make({ retryEveryMs: 60_000 });
    clock = at("08:30");
    await r.tick();
    clock = new Date(at("08:30").getTime() + 30_000); // inside the retry cadence
    await r.tick();
    expect(fetches).toBe(1);
    clock = new Date(at("08:30").getTime() + 61_000);
    body = () => Response.json(NEW);
    await r.tick();
    expect(fetches).toBe(2);
    expect(resolver.resolve("INFY").symboltoken).toBe("1594");
    expect(alerts.filter((a) => a.kind === "scrip_master_refresh_failed").length).toBe(1);
  });
});

describe("a refresh never changes an open position's contract (F1 snapshots)", () => {
  it("the stop of a position entered on the old token is placed on the STORED contract after the token changed", async () => {
    const api = new MockSmartApi();
    const base = api.start();
    try {
      const db = openDb(":memory:");
      const angel = new AngelBroker({
        rest: new SmartApiRest({ baseUrl: base, apiKey: "k", getJwt: () => "jwt", readMinIntervalMs: 0 }),
        resolver,
        ltpSource: { getLtp: () => 2500 },
        db,
      });
      body = () => Response.json([row("RELIANCE", "7777"), row("TCS", "11536")]);
      expect(await make().refresh("manual")).toBe("refreshed");
      expect(resolver.resolve("RELIANCE").symboltoken).toBe("7777");
      await angel.placeOrder({
        purpose: "stop",
        positionSide: "LONG",
        symbol: "RELIANCE",
        qty: 1,
        product: "MIS",
        side: "SELL",
        kind: "STOPLOSS_MARKET",
        triggerPrice: 2475,
        instrument: { exchange: "NSE", token: "2885", tradingsymbol: "RELIANCE-EQ", tickSize: 0.05 },
      });
      expect(api.orders.at(-1)!.symboltoken).toBe("2885");
    } finally {
      api.stop();
    }
  });
});

describe("the boot loader writes atomically too", () => {
  it("loadInstrumentResolver's cache write leaves no temp file and a complete JSON", async () => {
    rmSync(cachePath);
    await loadInstrumentResolver({ cachePath, url: "http://scrip.invalid/x", fetchImpl: (async () => Response.json(NEW)) as unknown as typeof fetch });
    expect(existsSync(cachePath)).toBe(true);
    expect(readdirSync(dir)).toEqual(["scripmaster.json"]);
  });
});

describe("R3a review low — stricter validation and no mid-market retries", () => {
  it("fewer than 90% of the previous master's EQUITY rows → refused (old kept, P1)", async () => {
    const big = Array.from({ length: 20 }, (_, i) => row(`S${i}`, String(1000 + i)));
    const r = make();
    r.noteMaster(big);
    // 17 equity rows (85 %) plus padding non-equity rows so the TOTAL is not small.
    body = () => Response.json([...big.slice(0, 17), ...Array.from({ length: 10 }, (_, i) => ({ token: String(9000 + i), symbol: `X${i}`, name: `X${i}`, exch_seg: "MCX", tick_size: "1" }))]);
    expect(await r.refresh("manual")).toBe("failed");
    expect(r.status().lastError).toMatch(/equity/);
  });

  it("an enabled / open-position symbol the CURRENT master resolves must still resolve → else refused + P1", async () => {
    const r = make({ current: resolver, requiredSymbols: () => ["RELIANCE", "TCS", "TYPO"] });
    body = () => Response.json([row("RELIANCE", "2885"), row("INFY", "1594"), row("WIPRO", "3787")]); // TCS vanished
    expect(await r.refresh("manual")).toBe("failed");
    expect(r.status().lastError).toMatch(/TCS/);
    expect(r.status().lastError).not.toMatch(/TYPO/); // the old master never had it: not a regression
    expect(resolver.resolve("TCS").symboltoken).toBe("11536");
    expect(alerts.map((a) => a.kind)).toEqual(["scrip_master_refresh_failed"]);
  });

  it("the daily run (and its retries) happen only before 09:15 — never mid-market; the boot catch-up may run any time", async () => {
    const t = at("07:00").getTime() / 1000;
    utimesSync(cachePath, t, t); // today's early cache: no boot catch-up
    body = () => new Response("down", { status: 503 });
    const r = make({ retryEveryMs: 60_000 });
    clock = at("08:30");
    await r.tick();
    expect(fetches).toBe(1);
    clock = at("09:14");
    await r.tick();
    expect(fetches).toBe(2);
    clock = at("09:20");
    await r.tick();
    clock = at("11:00");
    await r.tick();
    expect(fetches).toBe(2);
    // A process that boots at 11:00 with YESTERDAY's cache still refreshes (boot catch-up).
    const y = at("09:00", "2026-11-27").getTime() / 1000;
    utimesSync(cachePath, y, y);
    body = () => Response.json(NEW);
    const r2 = make();
    clock = at("11:00");
    await r2.tick();
    expect(fetches).toBe(3);
  });

  it("a first daily run that would start after 09:15 (cache from early today) is skipped", async () => {
    const t = at("07:00").getTime() / 1000;
    utimesSync(cachePath, t, t);
    clock = at("10:00");
    await make().tick();
    expect(fetches).toBe(0);
  });
});
