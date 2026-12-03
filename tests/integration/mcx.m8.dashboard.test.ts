// MCX M8 — the core's dashboard API for MCX (the shapes web/ reads). Written BEFORE the code.
//
//   • the MCX segment settings (mcxEnabled, mcxEntryStart, mcxLastEntry, mcxMaxBasisPct, mcxMarginBudget)
//     stored on PUT /api/futures-settings (nullable; NULL = MCX off / the engine default), with bounds;
//   • POST /api/symbols: an MCX symbol is keyed "MCX:<TradingView ticker>", kind FUT, its underlying the
//     ticker's root (an in-scope commodity), never bandRef spot; a bare key on an MCX commodity is refused;
//     a second ENABLED MCX symbol on the same underlying is refused (also when enabling one);
//   • GET /api/status: the MCX segment's state for today (open until / square-off / last entry);
//   • GET /api/mcx: the commodity table (lot, ₹ per point per lot), the defaults and bounds, today's MCX
//     times and the next US-DST switch date's times (M2's mcxDayTimes);
//   • GET /api/futures-quote?exchange=MCX: the contract a new entry trades, with its point value;
//   • GET /api/reports/strategy: an `exchange` per row and an `exchange` filter; exposure × pointValue.

import { describe, it, expect, beforeEach, afterEach } from "bun:test";
import type { Database } from "bun:sqlite";
import { openDb } from "../../src/store/db.ts";
import { MockBroker } from "../../src/broker/mock.ts";
import { createApp } from "../../src/server/webhook.ts";
import { futuresSettingsRepo, settingsRepo, symbolsRepo } from "../../src/store/repositories.ts";
import { mcxEngineSettingsOf } from "../../src/server/futuresSettings.ts";
import { buildResolver, type ScripMasterRow } from "../../src/broker/instruments.ts";
import { settledFetch } from "../helpers/settle.ts";
import { GOLDM_JAN, insertMcxRow, loadMcxExcerpt } from "../helpers/mcx.ts";
import { readFileSync } from "node:fs";
import { join } from "node:path";

/** 20:00 IST on Wed 9 Dec 2026: a US-winter MCX day (close 23:55, Angel's cut-off 23:40), not a devolvement day. */
const EVENING = new Date("2026-12-09T14:30:00.000Z");

interface Harness {
  db: Database;
  call: (path: string, init?: { method?: string; body?: unknown }) => Promise<Response>;
}

async function harness(o: { now?: Date; mcxResolver?: boolean } = {}): Promise<Harness> {
  const db = openDb(":memory:");
  settingsRepo.ensureDefault(db);
  const instruments = o.mcxResolver ? buildResolver(loadMcxExcerpt() as unknown as ScripMasterRow[], ["NSE", "NFO", "MCX"]) : undefined;
  const f = settledFetch(
    createApp({
      broker: new MockBroker(),
      db,
      auth: { password: "pw", sessionSecret: "s".repeat(32) },
      inbox: { autoStart: false },
      now: () => o.now ?? EVENING,
      ...(instruments ? { instruments } : {}),
    }),
    db,
  );
  const l = await f(new Request("http://x/api/login", { method: "POST", body: JSON.stringify({ password: "pw" }) }));
  const cookie = (l.headers.get("set-cookie") ?? "").split(";")[0]!;
  return {
    db,
    call: (path, init = {}) =>
      f(new Request(`http://x${path}`, { method: init.method ?? "GET", headers: { cookie }, ...(init.body !== undefined ? { body: JSON.stringify(init.body) } : {}) })),
  };
}

let h: Harness;
afterEach(() => h?.db.close());

const json = async <T = Record<string, unknown>>(r: Response): Promise<T> => (await r.json()) as T;

// ── the MCX segment settings ─────────────────────────────────────────────────────────

describe("PUT /api/futures-settings — the MCX segment settings", () => {
  beforeEach(async () => {
    h = await harness();
  });
  const put = (body: unknown) => h.call("/api/futures-settings", { method: "PUT", body });
  const err = async (body: unknown) => {
    const r = await put(body);
    expect(r.status).toBe(400);
    return (await json<{ error: string }>(r)).error;
  };

  it("a fresh DB has none of them (MCX off, engine defaults)", async () => {
    const s = (await json<{ settings: Record<string, unknown> }>(await h.call("/api/futures-settings"))).settings;
    for (const k of ["mcxEnabled", "mcxEntryStart", "mcxLastEntry", "mcxMaxBasisPct", "mcxMarginBudget"]) expect(s[k]).toBeUndefined();
  });

  it("stores and returns them (the switch as a boolean); null clears one", async () => {
    const r = await put({ mcxEnabled: true, mcxEntryStart: "09:30", mcxLastEntry: "22:00", mcxMaxBasisPct: 1.5, mcxMarginBudget: 50_000 });
    expect(r.status).toBe(200);
    expect((await json<{ settings: Record<string, unknown> }>(r)).settings).toMatchObject({
      mcxEnabled: true, mcxEntryStart: "09:30", mcxLastEntry: "22:00", mcxMaxBasisPct: 1.5, mcxMarginBudget: 50_000,
    });
    expect(futuresSettingsRepo.get(h.db).mcxEnabled).toBe(true);
    expect((await put({ mcxEnabled: false })).status).toBe(200);
    expect(futuresSettingsRepo.get(h.db).mcxEnabled).toBe(false);
    expect((await put({ mcxMarginBudget: null })).status).toBe(200);
    expect(futuresSettingsRepo.get(h.db).mcxMarginBudget).toBeUndefined();
  });

  it("refuses values outside the bounds", async () => {
    expect(await err({ mcxEnabled: "yes" })).toMatch(/mcxEnabled/);
    expect(await err({ mcxEntryStart: "08:59" })).toMatch(/mcxEntryStart/);
    expect(await err({ mcxEntryStart: "9:30" })).toMatch(/mcxEntryStart/);
    expect(await err({ mcxLastEntry: "23:08" })).toMatch(/mcxLastEntry/);
    expect(await err({ mcxMaxBasisPct: 0 })).toMatch(/mcxMaxBasisPct/);
    expect(await err({ mcxMaxBasisPct: 10.5 })).toMatch(/mcxMaxBasisPct/);
    expect(await err({ mcxMarginBudget: 0 })).toMatch(/mcxMarginBudget/);
    expect(await err({ mcxMarginBudget: -5 })).toMatch(/mcxMarginBudget/);
  });

  it("the last entry must be after the entry start (merged with the stored / default values)", async () => {
    expect(await err({ mcxEntryStart: "21:00", mcxLastEntry: "21:00" })).toMatch(/mcxLastEntry .*after.*mcxEntryStart/);
    expect(await err({ mcxEntryStart: "22:45" })).toMatch(/after/); // the default last entry is 22:30
    expect((await put({ mcxLastEntry: "21:00" })).status).toBe(200);
    expect(await err({ mcxEntryStart: "21:30" })).toMatch(/after/);
  });

  it("the columns are in schema.sql (the source of truth) and migrated onto older databases (db.ts)", () => {
    const root = join(import.meta.dir, "..", "..");
    const schema = readFileSync(join(root, "src/store/schema.sql"), "utf8");
    const settings = /CREATE TABLE IF NOT EXISTS settings \(([\s\S]*?)\n\);/.exec(schema)![1]!;
    const dbTs = readFileSync(join(root, "src/store/db.ts"), "utf8");
    for (const [c, t] of [["mcx_enabled", "INTEGER"], ["mcx_entry_start", "TEXT"], ["mcx_last_entry", "TEXT"], ["mcx_max_basis_pct", "REAL"], ["mcx_margin_budget", "REAL"]] as const) {
      expect(settings).toMatch(new RegExp(`\\n\\s*${c}\\s+${t},?\\s*(--.*)?\\n`));
      expect(dbTs).toContain(`{ table: "settings", column: "${c}", def: "${t}" }`);
    }
  });

  it("mcxEngineSettingsOf hands the engine exactly M4's McxSettings keys (configured ones only)", () => {
    expect(mcxEngineSettingsOf({})).toEqual({});
    expect(mcxEngineSettingsOf({ mcxEnabled: true, mcxMarginBudget: 40_000, mcxEntryStart: "09:30", futLeverageCap: 3 })).toEqual({
      mcxEnabled: true,
      mcxMarginBudget: 40_000,
      mcxEntryStart: "09:30",
    });
  });
});

// ── symbols ─────────────────────────────────────────────────────────────────────────

const MCX_SYM = { symbol: "MCX:CRUDEOIL1!", kind: "FUT", underlying: "CRUDEOIL", lots: 1, bandRef: "chart_contract", product: "MIS", qty: 0, slPct: 1, targetPct: 2, bandLowerPct: 1, bandUpperPct: 1, rollDaysBeforeExpiry: 1 };

describe("POST /api/symbols — MCX symbols", () => {
  beforeEach(async () => {
    h = await harness();
  });
  const post = (body: unknown) => h.call("/api/symbols", { method: "POST", body });
  const err = async (body: unknown) => {
    const r = await post(body);
    expect(r.status).toBe(400);
    return (await json<{ error: string }>(r)).error;
  };

  it("MCX:CRUDEOIL1! is stored as a FUT on CRUDEOIL", async () => {
    expect((await post(MCX_SYM)).status).toBe(200);
    expect(symbolsRepo.get(h.db, "MCX:CRUDEOIL1!")).toMatchObject({ kind: "FUT", underlying: "CRUDEOIL", lots: 1, bandRef: "chart_contract", rollDaysBeforeExpiry: 1 });
  });

  it("the underlying is taken from the ticker when omitted (and upper-cased from the key)", async () => {
    const { underlying: _u, ...rest } = MCX_SYM;
    expect((await post({ ...rest, symbol: "MCX:GOLDM1!" })).status).toBe(200);
    expect(symbolsRepo.get(h.db, "MCX:GOLDM1!")?.underlying).toBe("GOLDM");
  });

  it("an MCX: key must be a commodity future of an in-scope commodity, on the ticker's root", async () => {
    expect(await err({ symbol: "MCX:CRUDEOIL1!", product: "MIS", qty: 1, slPct: 1, targetPct: 2, bandLowerPct: 1, bandUpperPct: 1 })).toMatch(/MCX.*kind FUT/);
    expect(await err({ ...MCX_SYM, underlying: "GOLD" })).toMatch(/CRUDEOIL/);
    expect(await err({ ...MCX_SYM, symbol: "MCX:COTTON1!", underlying: "COTTON" })).toMatch(/MCX/);
    expect(await err({ ...MCX_SYM, symbol: "MCX:" })).toMatch(/MCX/);
  });

  it("bandRef spot is refused for MCX (a commodity has no spot price)", async () => {
    expect(await err({ ...MCX_SYM, bandRef: "spot" })).toMatch(/spot/);
  });

  it("a bare key on an MCX commodity is refused: it must be keyed MCX:<ticker>", async () => {
    expect(await err({ ...MCX_SYM, symbol: "CRUDEOIL1!" })).toMatch(/MCX:/);
  });

  it("a second ENABLED MCX symbol on the same underlying is refused; a disabled one is allowed, but cannot then be enabled", async () => {
    expect((await post(MCX_SYM)).status).toBe(200);
    expect(await err({ ...MCX_SYM, symbol: "MCX:CRUDEOIL2!" })).toMatch(/mcx_underlying_taken.*MCX:CRUDEOIL1!/);
    expect((await post({ ...MCX_SYM, symbol: "MCX:CRUDEOIL2!", enabled: false })).status).toBe(200);
    const r = await h.call(`/api/symbols/${encodeURIComponent("MCX:CRUDEOIL2!")}/enabled`, { method: "POST", body: { enabled: true } });
    expect(r.status).toBe(400);
    expect((await json<{ error: string }>(r)).error).toMatch(/mcx_underlying_taken/);
    // Re-saving the SAME symbol is not a clash with itself.
    expect((await post({ ...MCX_SYM, lots: 2 })).status).toBe(200);
    // CRUDEOILM is another underlying.
    expect((await post({ ...MCX_SYM, symbol: "MCX:CRUDEOILM1!", underlying: "CRUDEOILM" })).status).toBe(200);
  });

  it("NSE index futures are unchanged", async () => {
    expect((await post({ ...MCX_SYM, symbol: "NIFTY1!", underlying: "NIFTY" })).status).toBe(200);
    expect((await post({ ...MCX_SYM, symbol: "NIFTY2!", underlying: "NIFTY", bandRef: "spot" })).status).toBe(200);
  });
});

// ── status ──────────────────────────────────────────────────────────────────────────

describe("GET /api/status — the MCX segment", () => {
  it("20:00 on a winter day: MCX open until 23:55; square-off 23:00; last entry 22:30; switched off", async () => {
    h = await harness();
    const s = await json<{ mcx: Record<string, unknown>; deployedCapitalUnknown: boolean }>(await h.call("/api/status"));
    expect(s.deployedCapitalUnknown).toBe(false);
    expect(s.mcx).toMatchObject({
      enabled: false,
      date: "2026-12-09",
      phase: "open",
      today: { open: "09:00", close: "23:55", brokerCutoff: "23:40", squareOffAt: "23:00", entryStart: "09:15", lastEntry: "22:30", covered: true, dayKind: "regular" },
    });
  });

  it("the trader's entry window narrows the shown times (later start, earlier last entry)", async () => {
    h = await harness({ now: new Date("2026-12-09T03:45:00.000Z") }); // 09:15 IST
    futuresSettingsRepo.update(h.db, { mcxEnabled: true, mcxEntryStart: "10:00", mcxLastEntry: "21:00" });
    const s = await json<{ mcx: Record<string, unknown> }>(await h.call("/api/status"));
    expect(s.mcx).toMatchObject({ enabled: true, phase: "before_entries", today: { entryStart: "10:00", lastEntry: "21:00", squareOffAt: "23:00" } });
  });

  it("after the last entry, after our square-off, and on an MCX holiday", async () => {
    h = await harness({ now: new Date("2026-12-09T17:15:00.000Z") }); // 22:45 IST
    expect((await json<{ mcx: { phase: string } }>(await h.call("/api/status"))).mcx.phase).toBe("no_new_entries");
    h.db.close();
    h = await harness({ now: new Date("2026-12-09T17:45:00.000Z") }); // 23:15 IST
    expect((await json<{ mcx: { phase: string } }>(await h.call("/api/status"))).mcx.phase).toBe("squared_off");
    h.db.close();
    h = await harness({ now: new Date("2026-12-25T06:30:00.000Z") }); // Christmas: MCX closed
    const s = await json<{ mcx: { phase: string; today: unknown } }>(await h.call("/api/status"));
    expect(s.mcx).toMatchObject({ phase: "closed_today", today: null });
  });
});

// ── GET /api/mcx ────────────────────────────────────────────────────────────────────

describe("GET /api/mcx", () => {
  it("the commodity table, defaults, bounds, today's times and the next US-DST switch date's", async () => {
    h = await harness();
    const m = await json<{
      specs: Array<Record<string, unknown>>;
      defaults: Record<string, unknown>;
      bounds: Record<string, unknown>;
      today: Record<string, unknown> | null;
      nextSwitch: { date: string; close: string; day: Record<string, unknown> | null } | null;
    }>(await h.call("/api/mcx"));
    expect(m.specs.find((s) => s.underlying === "CRUDEOIL")).toMatchObject({ group: "energy", settlement: "cash", lotSize: 100, lotUnit: "bbl", pointValuePerLot: 100, pointValue: 1, qtyUnit: "units", tick: 1, rollBasis: "expiry" });
    expect(m.specs.find((s) => s.underlying === "GOLDM")).toMatchObject({ settlement: "delivery", lotSize: 100, lotUnit: "g", pointValuePerLot: 10, pointValue: 0.1, rollBasis: "tender_start", tenderTradingDays: 3 });
    expect(m.specs).toHaveLength(18);
    expect(m.defaults).toMatchObject({ entryStart: "09:15", lastEntry: "22:30", maxBasisPct: 2, rollDays: 1, blockDaysBeforeTender: 5, entryLimitBufferPct: 0.2, exitLimitBufferPct: 0.2, stopLimitGapPct: 0.5, entryTtlS: 30, v3StopPoints: 30 });
    expect(m.bounds).toMatchObject({ entryStartMin: "09:00", lastEntryMax: "23:07", bufferMaxPct: 0.5, stopGapMaxPct: 2, maxBasisPctMax: 10 });
    expect(m.today).toMatchObject({ date: "2026-12-09", close: "23:55", brokerCutoff: "23:40", squareOffAt: "23:00", lastEntry: "22:30", hardLastEntry: "23:07" });
    expect(m.nextSwitch).toMatchObject({ date: "2027-03-15", close: "23:30", day: { close: "23:30", regime: "us_summer", closeVerified: false, devolvement: "assumed", brokerCutoff: "22:45", squareOffAt: "22:05", lastEntry: "21:35", covered: false } });
  });
});

// ── futures quote ───────────────────────────────────────────────────────────────────

describe("GET /api/futures-quote?exchange=MCX", () => {
  it("with MCX loaded: the contract a new CRUDEOIL1! entry trades, its point value and one lot in broker quantity", async () => {
    h = await harness({ now: new Date("2026-12-07T04:30:00.000Z"), mcxResolver: true });
    const r = await h.call("/api/futures-quote?exchange=MCX&underlying=CRUDEOIL&rollDays=1");
    expect(r.status).toBe(200);
    expect(await json(r)).toMatchObject({
      ok: true,
      exchange: "MCX",
      underlying: "CRUDEOIL",
      contract: { tradingsymbol: "CRUDEOIL18DEC26FUT", lotSize: 100, label: "MCX:576264" },
      pointValue: 1,
      qtyPerLot: 100,
      pointValuePerLot: 100,
      spotSupported: false,
    });
  });

  it("MCX not loaded (production until M7): 503 mcx_not_loaded; not an MCX commodity: 400", async () => {
    h = await harness();
    const r = await h.call("/api/futures-quote?exchange=MCX&underlying=CRUDEOIL");
    expect(r.status).toBe(503);
    expect((await json<{ error: string }>(r)).error).toBe("mcx_not_loaded");
    expect((await h.call("/api/futures-quote?exchange=MCX&underlying=NIFTY")).status).toBe(400);
    expect((await h.call("/api/futures-quote?exchange=BSE&underlying=NIFTY")).status).toBe(400);
  });
});

// ── reports ─────────────────────────────────────────────────────────────────────────

describe("GET /api/reports/strategy — exchange column and filter", () => {
  beforeEach(async () => {
    h = await harness();
    // A closed GOLDM trade (qty 100 @ 1,30,000; ₹10 per point per lot) and a closed equity trade.
    const id = insertMcxRow(h.db, { snapshot: GOLDM_JAN });
    h.db.query("UPDATE positions SET symbol = 'MCX:GOLDM1!', status = 'closed', exit_reason = 'target', pnl = 1000, closed_at = '2026-12-09T10:00:00.000Z' WHERE id = ?").run(id);
    h.db
      .query(
        `INSERT INTO positions (symbol, qty, entry_price, sl_price, target_price, product, status, opened_at, closed_at, exit_reason, pnl, mode, side)
         VALUES ('RELIANCE', 10, 2500, 2475, 2550, 'MIS', 'closed', '2026-12-09T04:00:00.000Z', '2026-12-09T05:00:00.000Z', 'target', 500, 'paper', 'LONG')`,
      )
      .run();
  });
  const rows = async (qs = "") =>
    (await json<{ rows: Array<{ symbol: string; exchange: string; exposureRupees: number | null }> }>(await h.call(`/api/reports/strategy?from=2026-12-01&to=2026-12-31${qs}`))).rows;

  it("each row names its exchange; MCX exposure is price × qty × ₹ per point (GOLDM: 1,30,000 × 100 × 0.1)", async () => {
    const all = await rows();
    expect(all.find((r) => r.symbol === "RELIANCE")).toMatchObject({ exchange: "NSE", exposureRupees: 25_000 });
    expect(all.find((r) => r.symbol === "MCX:GOLDM1!")).toMatchObject({ exchange: "MCX", exposureRupees: 1_300_000 });
  });

  it("?exchange=MCX keeps only MCX rows; ?exchange=NSE only NSE; an unknown value is ignored", async () => {
    expect((await rows("&exchange=MCX")).map((r) => r.symbol)).toEqual(["MCX:GOLDM1!"]);
    expect((await rows("&exchange=NSE")).map((r) => r.symbol)).toEqual(["RELIANCE"]);
    expect(await rows("&exchange=XYZ")).toHaveLength(2);
  });

  it("the CSV carries the exchange column", async () => {
    const csv = await (await h.call("/api/reports/strategy?from=2026-12-01&to=2026-12-31&format=csv")).text();
    expect(csv.split("\n")[0]).toContain("exchange");
  });
});
