// MCX M3b review fixes. Written BEFORE the fixes.
//   MED: ONE MCX FUTCOM row with a null / non-string name must never kill the boot (index.ts onRows,
//        which runs before the resolver is built and "must not throw") or a scrip refresh. The row
//        guards check `typeof name === "string"`; the boot's MCX work runs inside one never-throwing
//        helper (scanMcxBootRows).
//   (a) the boot's P1 mcx_master_invalid counts as the refresher's page for that IST day, so a boot
//       plus its catch-up refresh never page it twice;
//   (b) a devolvement hook that throws never fails a refresh;
//   (c) an MCX calendar that throws never escapes tick() (it runs as `void this.tick()` from a timer:
//       an unhandled rejection is a process crash) — it falls back to NSE days and the 09:00 MCX open.

import { describe, it, expect, beforeEach, afterEach } from "bun:test";
import { mkdtempSync, readFileSync, rmSync, utimesSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { buildResolver, type Exchange, type ScripMasterRow } from "../../src/broker/instruments.ts";
import { DeferredResolver } from "../../src/broker/deferredResolver.ts";
import { ScripMasterRefresher, type ScripRefreshDeps } from "../../src/broker/scripMasterRefresh.ts";
import { loadInstrumentResolver } from "../../src/broker/instrumentMaster.ts";
import { countMcxFutcom, isMcxFutcomRow, scanMcxBootRows } from "../../src/broker/mcxInstruments.ts";
import { TRADED_EXCHANGES } from "../../src/market/segment.ts";
import { mcxDevolvementFromMaster, setMcxDevolvementFromMaster } from "../../src/util/mcxCalendar.ts";
import { NFO_ROWS } from "../helpers/nfo.ts";
import { loadMcxExcerpt } from "../helpers/mcx.ts";

const EXCERPT = loadMcxExcerpt() as unknown as ScripMasterRow[];
const OLD: ScripMasterRow[] = [...NFO_ROWS, ...EXCERPT];
const MCX_ON: readonly Exchange[] = ["NSE", "NFO", "MCX"];
const at = (ist: string, date = "2026-12-03") => new Date(Date.parse(`${date}T${ist}:00.000+05:30`));
/** MCX FUTCOM rows whose `name` is null / a number / missing (a corrupt master). */
const BAD_NAMES = [null, 42, undefined].map(
  (name, i) =>
    ({ token: String(990_100 + i), symbol: `BAD${i}18DEC26FUT`, name, exch_seg: "MCX", tick_size: "100.000000", expiry: "18DEC2026", lotsize: "1", instrumenttype: "FUTCOM", strike: "0.000000", freeze_qty: "10" }) as unknown as ScripMasterRow,
);
const CORRUPT: ScripMasterRow[] = [...OLD, ...BAD_NAMES];
const poisonGoldm = (rows: readonly ScripMasterRow[]) =>
  rows.map((r) => (r.exch_seg === "MCX" && r.symbol === "GOLDM05FEB27FUT" ? { ...r, lotsize: "10" } : r));

let dir: string;
let cachePath: string;
beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), "bastrade-mcx-m3b-fix-"));
  cachePath = join(dir, "scripmaster.json");
});
afterEach(() => {
  rmSync(dir, { recursive: true, force: true });
  setMcxDevolvementFromMaster(null);
});

describe("MED — an MCX row with a null / non-string name never throws", () => {
  it("the row guards and the count skip it", () => {
    for (const r of BAD_NAMES) expect(isMcxFutcomRow(r)).toBe(false);
    expect(countMcxFutcom(CORRUPT)).toBe(countMcxFutcom(OLD));
  });

  it("scanMcxBootRows (the boot's onRows MCX work) never throws: it counts and feeds the calendar", () => {
    const scan = scanMcxBootRows(CORRUPT, "2026-12-03");
    expect(scan.futcomRows).toBe(39);
    expect(scan.error).toBeNull();
    expect(mcxDevolvementFromMaster()?.days.map((d) => d.date)).toEqual(["2026-12-16", "2026-12-29"]);
  });

  it("scanMcxBootRows reports, never throws, when the master is not even an array of objects", () => {
    const scan = scanMcxBootRows([null, 7, "x"] as unknown as ScripMasterRow[], "2026-12-03");
    expect(scan.futcomRows).toBe(0);
  });

  it("a master with a null-name MCX row boots fine (the boot loader with index.ts's onRows work)", async () => {
    writeFileSync(cachePath, JSON.stringify(CORRUPT));
    let futcom = -1;
    const r = await loadInstrumentResolver({
      cachePath,
      maxAgeMs: Number.POSITIVE_INFINITY,
      exchanges: TRADED_EXCHANGES,
      onRows: (rows) => {
        futcom = scanMcxBootRows(rows, "2026-12-03").futcomRows;
      },
    });
    expect(futcom).toBe(39);
    expect(r.resolve("RELIANCE").symboltoken).toBe("2885");
  });

  it("with MCX loaded too: the resolver builds, the bad rows are skipped, the good ones resolve", () => {
    const r = buildResolver(CORRUPT, MCX_ON);
    expect(r.resolveMcxFuture("CRUDEOIL", "2026-12-03").symboltoken).toBe("576264");
    expect(() => r.byKey({ exchange: "MCX", token: "990100" })).toThrow();
    expect(r.resolveFuture("NIFTY", "2026-12-03", 0).symboltoken).toBe("58875");
  });

  it("index.ts runs the boot's MCX work through scanMcxBootRows (no bare countMcxFutcom in onRows)", () => {
    const src = readFileSync(join(import.meta.dir, "..", "..", "src", "index.ts"), "utf8");
    expect(src).toMatch(/scanMcxBootRows\(rows,/);
    expect(src).not.toMatch(/bootMcxRows = countMcxFutcom\(/);
  });
});

describe("the refresher with a corrupt row, a throwing hook, a throwing calendar, a boot page", () => {
  let clock: Date;
  let alerts: { kind: string; payload: Record<string, unknown> }[];
  let resolver: DeferredResolver;
  let body: unknown;
  let fetches: number;

  beforeEach(async () => {
    writeFileSync(cachePath, JSON.stringify(OLD));
    const t = at("09:00", "2026-11-27").getTime() / 1000;
    utimesSync(cachePath, t, t);
    resolver = new DeferredResolver();
    resolver.set(await loadInstrumentResolver({ cachePath, maxAgeMs: Number.POSITIVE_INFINITY, exchanges: MCX_ON }));
    clock = at("08:00");
    alerts = [];
    body = OLD;
    fetches = 0;
  });

  const make = (over: Partial<ScripRefreshDeps> = {}) =>
    new ScripMasterRefresher({
      url: "http://scrip.invalid/OpenAPIScripMaster.json",
      cachePath,
      exchanges: MCX_ON,
      fetchImpl: (async () => {
        fetches += 1;
        return Response.json(body);
      }) as unknown as typeof fetch,
      apply: (x) => resolver.set(x),
      alert: (kind, payload) => alerts.push({ kind, payload }),
      now: () => clock,
      refreshAt: "08:30",
      current: resolver,
      requiredMcxFutures: () => [{ symbol: "MCX:CRUDEOIL1!", underlying: "CRUDEOIL", rule: { nth: 1 } }],
      ...over,
    });

  it("a download with null-name MCX rows is applied (MCX enabled), no throw", async () => {
    body = CORRUPT;
    expect(await make().refresh("test")).toBe("refreshed");
    expect(alerts).toEqual([]);
  });

  it("(b) a devolvement hook that throws: the refresh still succeeds, the master is swapped, nothing pages", async () => {
    body = [...OLD, { ...NFO_ROWS[0]!, token: "1594", symbol: "INFY-EQ", name: "INFY" }];
    const r = make({
      mcxDevolvement: () => {
        throw new Error("boom");
      },
    });
    expect(await r.refresh("test")).toBe("refreshed");
    expect(resolver.resolve("INFY").symboltoken).toBe("1594");
    expect(alerts).toEqual([]);
    expect(r.status().lastError).toBeNull();
  });

  it("(a) after the boot paged mcx_master_invalid today, the catch-up refresh does not page it again; tomorrow it does", async () => {
    body = poisonGoldm(OLD);
    const r = make();
    r.noteMcxMasterAlerted("2026-12-03");
    expect(await r.refresh("boot_stale_cache")).toBe("refreshed");
    expect(alerts).toEqual([]);
    clock = at("08:00", "2026-12-04");
    expect(await r.refresh("daily")).toBe("refreshed");
    expect(alerts.map((a) => a.kind)).toEqual(["mcx_master_invalid"]);
  });

  it("(c) an MCX calendar that throws never escapes tick(); an NSE day still refreshes, before the 09:00 MCX open", async () => {
    const early = at("07:00").getTime() / 1000;
    utimesSync(cachePath, early, early); // today's early cache: no boot catch-up
    const broken = () => {
      throw new Error("calendar broken");
    };
    clock = at("09:05");
    await expect(make({ mcxCalendar: broken }).tick()).resolves.toBeUndefined();
    expect(fetches).toBe(0); // past the 09:00 fallback end
    clock = at("08:45");
    await expect(make({ mcxCalendar: broken, requiredMcxFutures: () => [] }).tick()).resolves.toBeUndefined();
    expect(fetches).toBe(1);
  });

  it("(c) on a day only MCX could trade, a throwing MCX calendar means no daily run (never a throw)", async () => {
    const hol = at("07:00", "2026-11-24").getTime() / 1000; // an NSE holiday
    utimesSync(cachePath, hol, hol);
    clock = at("08:45", "2026-11-24");
    await expect(
      make({
        mcxCalendar: () => {
          throw new Error("calendar broken");
        },
      }).tick(),
    ).resolves.toBeUndefined();
    expect(fetches).toBe(0);
  });

  it("index.ts hands the boot's mcx_master_invalid day to the refresher", () => {
    const src = readFileSync(join(import.meta.dir, "..", "..", "src", "index.ts"), "utf8");
    expect(src).toMatch(/noteMcxMasterAlerted\(/);
  });
});
