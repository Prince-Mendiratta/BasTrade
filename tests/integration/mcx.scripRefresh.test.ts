// MCX M3b — the daily scrip-master refresh with MCX (03 §2.4, §4 "M3" item 3). Written BEFORE the code.
//
// When MCX is enabled (the refresher's exchanges include "MCX"; production's TRADED_EXCHANGES does not
// until M7):
//   • a download is refused (old master kept, P1 scrip_master_refresh_failed) when it has no MCX
//     FUTCOM rows, fewer than 90% of the previous master's, or an enabled MCX underlying the master in
//     use resolves today no longer resolves;
//   • a download whose spec cross-check poisons a commodity no one trades is applied, with a P1
//     mcx_master_invalid naming it (once a day) — never a throw;
//   • the daily window ends before the earliest enabled open (MCX 09:00, not NSE's 09:15);
//   • the refresh runs on union trading days (NSE ∪ MCX).
// When MCX is disabled none of that applies: NSE/NFO behaviour is unchanged.
// Every successful refresh hands the rows to the devolvement hook (index.ts wires M2's
// setMcxDevolvementFromMaster(devolvementFromMaster(rows, today, prev))).

import { describe, it, expect, beforeEach, afterEach } from "bun:test";
import { mkdtempSync, readFileSync, rmSync, utimesSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { Exchange, ScripMasterRow } from "../../src/broker/instruments.ts";
import { DeferredResolver } from "../../src/broker/deferredResolver.ts";
import { ScripMasterRefresher, type ScripRefreshDeps } from "../../src/broker/scripMasterRefresh.ts";
import { loadInstrumentResolver } from "../../src/broker/instrumentMaster.ts";
import { countMcxFutcom } from "../../src/broker/mcxInstruments.ts";
import { NFO_ROWS } from "../helpers/nfo.ts";
import { loadMcxExcerpt } from "../helpers/mcx.ts";

const EXCERPT = loadMcxExcerpt() as unknown as ScripMasterRow[];
const OLD: ScripMasterRow[] = [...NFO_ROWS, ...EXCERPT];
const MCX_ON: readonly Exchange[] = ["NSE", "NFO", "MCX"];
const MCX_OFF: readonly Exchange[] = ["NSE", "NFO"];
const at = (ist: string, date = "2026-12-03") => new Date(Date.parse(`${date}T${ist}:00.000+05:30`));
const poisonGoldm = (rows: readonly ScripMasterRow[]) =>
  rows.map((r) => (r.exch_seg === "MCX" && r.symbol === "GOLDM05FEB27FUT" ? { ...r, lotsize: "10" } : r));
const poisonCrude = (rows: readonly ScripMasterRow[]) =>
  rows.map((r) => (r.exch_seg === "MCX" && r.symbol === "CRUDEOIL19JAN27FUT" ? { ...r, lotsize: "1" } : r));

let dir: string;
let cachePath: string;
let clock: Date;
let alerts: { kind: string; payload: Record<string, unknown> }[];
let resolver: DeferredResolver;
let body: unknown;
let fetches: number;
let devolvement: { rows: number; asOf: string }[];

async function setup(exchanges: readonly Exchange[], cacheTime = at("09:00", "2026-11-27")): Promise<void> {
  writeFileSync(cachePath, JSON.stringify(OLD));
  const t = cacheTime.getTime() / 1000;
  utimesSync(cachePath, t, t);
  resolver = new DeferredResolver();
  resolver.set(await loadInstrumentResolver({ cachePath, maxAgeMs: Number.POSITIVE_INFINITY, exchanges }));
}

beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), "bastrade-mcx-scrip-"));
  cachePath = join(dir, "scripmaster.json");
  clock = at("08:00");
  alerts = [];
  fetches = 0;
  body = OLD;
  devolvement = [];
});
afterEach(() => rmSync(dir, { recursive: true, force: true }));

function make(exchanges: readonly Exchange[], over: Partial<ScripRefreshDeps> = {}): ScripMasterRefresher {
  const r = new ScripMasterRefresher({
    url: "http://scrip.invalid/OpenAPIScripMaster.json",
    cachePath,
    exchanges,
    fetchImpl: (async () => {
      fetches += 1;
      return Response.json(body);
    }) as unknown as typeof fetch,
    apply: (x) => resolver.set(x),
    alert: (kind, payload) => alerts.push({ kind, payload }),
    now: () => clock,
    refreshAt: "08:30",
    current: resolver,
    requiredSymbols: () => ["RELIANCE"],
    requiredFutures: () => [{ symbol: "NIFTY1!", underlying: "NIFTY", rollDays: 0 }],
    requiredMcxFutures: () => [{ symbol: "MCX:CRUDEOIL1!", underlying: "CRUDEOIL", rule: { nth: 1 } }],
    mcxDevolvement: (rows, asOf) => devolvement.push({ rows: rows.length, asOf }),
    ...over,
  });
  r.noteMcxFutures(countMcxFutcom(OLD));
  return r;
}

describe("MCX enabled — the download is validated for MCX too", () => {
  beforeEach(() => setup(MCX_ON));

  it("a good download is applied; no alert; the devolvement hook gets the rows and today's IST date", async () => {
    expect(await make(MCX_ON).refresh("test")).toBe("refreshed");
    expect(alerts).toEqual([]);
    expect(devolvement).toEqual([{ rows: OLD.length, asOf: "2026-12-03" }]);
    expect(resolver.resolveMcxFuture("CRUDEOIL", "2026-12-03").symboltoken).toBe("576264");
  });

  it("no MCX FUTCOM rows → refused: the old master stays, P1, no devolvement update", async () => {
    body = OLD.filter((r) => !(r.exch_seg === "MCX" && r.instrumenttype === "FUTCOM"));
    expect(await make(MCX_ON).refresh("test")).toBe("failed");
    expect(alerts.map((a) => a.kind)).toEqual(["scrip_master_refresh_failed"]);
    expect(String(alerts[0]!.payload.why)).toMatch(/MCX FUTCOM/);
    expect(devolvement).toEqual([]);
    expect(resolver.resolveMcxFuture("CRUDEOIL", "2026-12-03").symboltoken).toBe("576264");
  });

  it("fewer than 90% of the previous master's MCX FUTCOM rows → refused", async () => {
    let kept = 0;
    body = OLD.filter((r) => !(r.exch_seg === "MCX" && r.instrumenttype === "FUTCOM") || r.name.startsWith("CRUDEOIL") || kept++ < 15);
    expect(await make(MCX_ON, { requiredMcxFutures: () => [] }).refresh("test")).toBe("failed");
    expect(String(alerts[0]!.payload.why)).toMatch(/too few MCX FUTCOM rows/);
  });

  it("an enabled MCX underlying the master in use resolves today no longer resolves → refused, naming it", async () => {
    body = poisonCrude(OLD); // CRUDEOIL poisoned: ≥ 90% of the rows are still there
    expect(await make(MCX_ON).refresh("test")).toBe("failed");
    expect(alerts.map((a) => a.kind)).toEqual(["scrip_master_refresh_failed"]);
    expect(String(alerts[0]!.payload.why)).toMatch(/MCX:CRUDEOIL1! \(CRUDEOIL\)/);
    expect(resolver.resolveMcxFuture("CRUDEOIL", "2026-12-03").symboltoken).toBe("576264");
  });

  it("an enabled MCX underlying the master in use cannot resolve either is not a regression", async () => {
    const r = make(MCX_ON, { requiredMcxFutures: () => [{ symbol: "MCX:NICKEL1!", underlying: "NICKEL", rule: { contract: "NICKELZ2030" } }] });
    expect(await r.refresh("test")).toBe("refreshed");
  });

  it("a spec mismatch on a commodity no one trades is applied, with ONE P1 mcx_master_invalid a day naming it", async () => {
    body = poisonGoldm(OLD);
    const r = make(MCX_ON);
    expect(await r.refresh("test")).toBe("refreshed");
    expect(alerts.map((a) => a.kind)).toEqual(["mcx_master_invalid"]);
    expect(alerts[0]!.payload.underlyings).toEqual(["GOLDM"]);
    expect(() => resolver.resolveMcxFuture("GOLDM", "2026-12-03")).toThrow(/failed validation/);
    expect(resolver.resolveMcxFuture("CRUDEOIL", "2026-12-03").symboltoken).toBe("576264");
    expect(await r.refresh("again")).toBe("refreshed");
    expect(alerts.map((a) => a.kind)).toEqual(["mcx_master_invalid"]); // once a day
  });

  it("the daily window ends at the MCX open (09:00), not NSE's 09:15", async () => {
    const today = at("07:00").getTime() / 1000;
    utimesSync(cachePath, today, today); // today's early cache: no boot catch-up
    clock = at("09:05");
    const late = make(MCX_ON);
    await late.tick();
    expect(fetches).toBe(0);
    clock = at("08:45");
    const early = make(MCX_ON);
    await early.tick();
    expect(fetches).toBe(1);
  });

  it("MCX M7 — SCRIP_REFRESH_AT at/after the MCX open leaves NO daily window: P1 scrip_refresh_window_empty once a day (MCX off: silent)", async () => {
    const today = at("07:00").getTime() / 1000;
    utimesSync(cachePath, today, today); // today's cache: no boot catch-up
    clock = at("09:30");
    const off = make(["NSE", "NFO"], { refreshAt: "09:00", noRefreshAfter: "11:00" });
    await off.tick();
    expect(alerts.map((a) => a.kind)).not.toContain("scrip_refresh_window_empty");
    const r = make(MCX_ON, { refreshAt: "09:00" });
    await r.tick();
    await r.tick();
    const pages = alerts.filter((a) => a.kind === "scrip_refresh_window_empty");
    expect(pages).toHaveLength(1);
    expect(pages[0]!.payload).toMatchObject({ refreshAt: "09:00", windowEnd: "09:00" });
    expect(String(pages[0]!.payload.fix)).toMatch(/SCRIP_REFRESH_AT/);
  });

  it("MCX M7 — `exchanges` may be a getter, re-read at every refresh (switching MCX on loads it at the next refresh)", async () => {
    let on = false;
    clock = at("08:45");
    const r = make(["NSE", "NFO"], { exchanges: () => (on ? MCX_ON : ["NSE", "NFO"]), requiredMcxFutures: () => [] });
    await r.refresh("test");
    expect(resolver.mcxMaster()).toBeNull();
    on = true;
    await r.refresh("test");
    expect(resolver.mcxMaster()).not.toBeNull();
  });

  it("refreshes on union trading days: an NSE holiday with an MCX evening session (24 Nov 2026) gets the daily run", async () => {
    const early = at("07:00", "2026-11-24").getTime() / 1000;
    utimesSync(cachePath, early, early);
    clock = at("08:45", "2026-11-24");
    const r = make(MCX_ON, { requiredMcxFutures: () => [] });
    await r.tick();
    expect(fetches).toBe(1);
    // a Saturday is neither
    const sat = at("07:00", "2026-12-05").getTime() / 1000;
    utimesSync(cachePath, sat, sat);
    clock = at("08:45", "2026-12-05");
    const s = make(MCX_ON);
    await s.tick();
    expect(fetches).toBe(1);
  });
});

describe("MCX disabled — nothing about MCX is validated, the window and days are NSE's (unchanged)", () => {
  beforeEach(() => setup(MCX_OFF));

  it("a download with no MCX rows at all is applied", async () => {
    body = NFO_ROWS;
    expect(await make(MCX_OFF).refresh("test")).toBe("refreshed");
    expect(alerts).toEqual([]);
  });

  it("an MCX spec mismatch raises nothing (MCX is not loaded)", async () => {
    body = poisonGoldm(poisonCrude(OLD));
    expect(await make(MCX_OFF).refresh("test")).toBe("refreshed");
    expect(alerts).toEqual([]);
  });

  it("the devolvement hook still runs on every successful refresh (it only feeds the MCX calendar)", async () => {
    expect(await make(MCX_OFF).refresh("test")).toBe("refreshed");
    expect(devolvement).toEqual([{ rows: OLD.length, asOf: "2026-12-03" }]);
  });

  it("the window still ends at 09:15; an NSE holiday is skipped even when MCX trades", async () => {
    const today = at("07:00").getTime() / 1000;
    utimesSync(cachePath, today, today);
    clock = at("09:05");
    await make(MCX_OFF).tick();
    expect(fetches).toBe(1);
    const hol = at("07:00", "2026-11-24").getTime() / 1000;
    utimesSync(cachePath, hol, hol);
    clock = at("08:45", "2026-11-24");
    await make(MCX_OFF).tick();
    expect(fetches).toBe(1);
  });
});

describe("index.ts wires the MCX refresh hooks (the gate itself stays TRADED_EXCHANGES)", () => {
  it("passes the devolvement hook, the enabled MCX futures and the MCX baseline to the refresher", () => {
    const src = readFileSync(join(import.meta.dir, "..", "..", "src", "index.ts"), "utf8");
    expect(src).toMatch(/mcxDevolvement:\s*refreshMcxDevolvement/);
    expect(src).toMatch(/requiredMcxFutures:\s*\(\)\s*=>\s*enabledMcxFutures\(/);
    expect(src).toMatch(/noteMcxFutures\(/);
    expect(src).toMatch(/scanMcxBootRows\(rows,/); // the boot master feeds the calendar too (review MED: never throws)
  });
});
