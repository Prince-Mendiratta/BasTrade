// F4 review round — the merge fix and lows 1–3. Written BEFORE the fixes.
//
//   Merge: /api/metrics feed health reports every enabled symbol `bySymbol`, a FUT symbol by its
//          ACTIVE contract's label (the sim's morning check and the dashboard read it).
//   Low 1: the scrip refresh also validates NFO — every enabled FUT underlying must still resolve,
//          and the FUTIDX count must be ≥ 90% of the previous master's — else the old master stays + P1.
//   Low 2: the feed plan and the margin cache resolve the contract with the SAME trading-day
//          predicate as the worker (never the default calendar when another one is in force).
//   Low 3: a futures lockout is keyed "FUT:<underlying>": a bare name never collides with an equity
//          / stock-future symbol; existing bare rows from a FUT stop-out are migrated.

import { describe, it, expect, beforeEach, afterEach } from "bun:test";
import { mkdtempSync, rmSync, utimesSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Database } from "bun:sqlite";
import { openDb } from "../../src/store/db.ts";
import { feedSubscriptions, futuresContractsToday } from "../../src/bootstrap.ts";
import { FeedManager } from "../../src/broker/feedManager.ts";
import { DeferredResolver } from "../../src/broker/deferredResolver.ts";
import { ScripMasterRefresher } from "../../src/broker/scripMasterRefresh.ts";
import { loadInstrumentResolver } from "../../src/broker/instrumentMaster.ts";
import { lockoutKeyFor } from "../../src/engine/futures.ts";
import { lockoutRepo, symbolsRepo } from "../../src/store/repositories.ts";
import type { SymbolConfig } from "../../src/engine/types.ts";
import { MockAngelWs, waitFor } from "../helpers/mockAngelWs.ts";
import { reason, runFut } from "../helpers/futures.ts";
import { NFO_ROWS, nfoResolver } from "../helpers/nfo.ts";

const FUT: SymbolConfig = { symbol: "NIFTY1!", enabled: true, product: "MIS", qty: 0, slPct: 1, targetPct: 2, bandLowerPct: 1, bandUpperPct: 1, kind: "FUT", underlying: "NIFTY", lots: 1, bandRef: "traded", rollDaysBeforeExpiry: 3 };
const EQ: SymbolConfig = { symbol: "RELIANCE", enabled: true, product: "MIS", qty: 10, slPct: 1, targetPct: 2, bandLowerPct: 1, bandUpperPct: 1 };

describe("merge fix — feed health by enabled symbol (a FUT symbol by its active contract's label)", () => {
  let ws: MockAngelWs | undefined;
  let fm: FeedManager | undefined;
  afterEach(() => {
    fm?.stop();
    ws?.stop();
  });
  it("bySymbol maps RELIANCE → RELIANCE and NIFTY1! → NFO:58875 with their tick ages", async () => {
    ws = new MockAngelWs();
    const url = ws.start();
    fm = new FeedManager({
      ltpUrl: url, apiKey: "k", clientCode: "c",
      session: () => ({ jwtToken: "j", feedToken: "f", generatedAt: new Date().toISOString() }),
      subscriptions: () => [{ symbol: "RELIANCE", token: "2885", exchangeType: 1 }, { symbol: "NFO:58875", token: "58875", exchangeType: 2 }],
      orderUpdateBroker: { emitOrderUpdate: () => {} }, usePoller: true, watchdogIntervalMs: 0, subscriptionPollMs: 0,
      symbolLabels: () => [{ symbol: "RELIANCE", label: "RELIANCE" }, { symbol: "NIFTY1!", label: "NFO:58875" }, { symbol: "X1!", label: null }],
    });
    await fm.ensureLtp();
    await waitFor(() => ws!.subscriptionFrames().length >= 1);
    ws.emitLtp("58875", 25_700_00, 2);
    ws.emitLtp("2885", 2_500_00, 1);
    await waitFor(() => fm!.health().ltp.bySymbol?.["NIFTY1!"]?.tickAgeMs !== null);
    const h = fm.health().ltp.bySymbol!;
    expect(h["NIFTY1!"]).toMatchObject({ label: "NFO:58875", stale: false });
    expect(h.RELIANCE).toMatchObject({ label: "RELIANCE", stale: false });
    expect(typeof h.RELIANCE!.tickAgeMs).toBe("number");
    expect(h["X1!"]).toEqual({ label: null, tickAgeMs: null, stale: false }); // no contract today
  });
});

describe("low 2 — one trading-day predicate for the feed plan, the margin cache and the worker", () => {
  it("with a calendar that closes 21–24 Dec, 21 Dec is inside the 3-day roll window: both pick the JAN contract", () => {
    const db = openDb(":memory:");
    symbolsRepo.upsert(db, FUT);
    const closed = new Set(["2026-12-21", "2026-12-22", "2026-12-23", "2026-12-24", "2026-12-25"]);
    const isTradingDay = (d: string) => !closed.has(d) && ![0, 6].includes(new Date(`${d}T00:00:00Z`).getUTCDay());
    const now = new Date("2026-12-21T05:00:00Z");
    expect(feedSubscriptions(db, nfoResolver(), now, { isTradingDay })[0]).toMatchObject({ symbol: "NFO:54749" });
    expect(futuresContractsToday(db, nfoResolver(), now, isTradingDay).map((c) => c.token)).toEqual(["54749"]);
    // The NSE calendar (21 Dec trades) keeps the DEC contract.
    expect(feedSubscriptions(db, nfoResolver(), now)[0]).toMatchObject({ symbol: "NFO:58875" });
  });
});

describe("low 1 — the scrip refresh validates NFO too", () => {
  let dir: string;
  let cachePath: string;
  let resolver: DeferredResolver;
  let body: unknown;
  let alerts: string[];
  beforeEach(async () => {
    dir = mkdtempSync(join(tmpdir(), "bastrade-f4-scrip-"));
    cachePath = join(dir, "scripmaster.json");
    writeFileSync(cachePath, JSON.stringify(NFO_ROWS));
    const y = Date.parse("2026-11-27T09:00:00+05:30") / 1000;
    utimesSync(cachePath, y, y);
    resolver = new DeferredResolver();
    resolver.set(await loadInstrumentResolver({ cachePath, maxAgeMs: Number.POSITIVE_INFINITY, exchanges: ["NSE", "NFO"] }));
    alerts = [];
  });
  afterEach(() => rmSync(dir, { recursive: true, force: true }));
  const make = () =>
    new ScripMasterRefresher({
      url: "http://scrip.invalid/x.json", cachePath, exchanges: ["NSE", "NFO"],
      fetchImpl: (async () => Response.json(body)) as unknown as typeof fetch,
      apply: (r) => resolver.set(r), alert: (k) => alerts.push(k), now: () => new Date("2026-11-30T08:00:00+05:30"), refreshAt: "08:30",
      current: resolver, requiredSymbols: () => ["RELIANCE"], requiredFutures: () => [{ symbol: "NIFTY1!", underlying: "NIFTY", rollDays: 0 }],
    });

  it("a download without the NFO futures (too few FUTIDX rows) is refused: the old master stays, P1", async () => {
    body = NFO_ROWS.filter((r) => r.exch_seg !== "NFO");
    expect(await make().refresh("test")).toBe("failed");
    expect(alerts).toEqual(["scrip_master_refresh_failed"]);
    expect(resolver.resolveFuture("NIFTY", "2026-11-30", 0).symboltoken).toBe("58875");
  });

  it("a download where an enabled FUT underlying no longer resolves is refused", async () => {
    // Keep ≥ 90% of the FUTIDX rows, but drop every NIFTY contract.
    body = [...NFO_ROWS.filter((r) => r.name !== "NIFTY"), ...NFO_ROWS.filter((r) => r.exch_seg === "NFO" && r.name !== "NIFTY").map((r) => ({ ...r, token: `9${r.token}`, symbol: `${r.symbol}X` }))];
    expect(await make().refresh("test")).toBe("failed");
    expect(alerts).toEqual(["scrip_master_refresh_failed"]);
  });

  it("a good download (all futures present) is applied", async () => {
    body = NFO_ROWS;
    expect(await make().refresh("test")).toBe("refreshed");
    expect(alerts).toEqual([]);
  });
});

describe("low 3 — the futures lockout key", () => {
  it("lockoutKeyFor namespaces the underlying; the engine locks a FUT config on it and NOT on a bare name", () => {
    expect(lockoutKeyFor("NIFTY")).toBe("FUT:NIFTY");
    expect(reason(runFut({ day: { stoppedOutToday: ["FUT:NIFTY"] } }))).toBe("stopped_out_today");
    expect(reason(runFut({ day: { stoppedOutToday: ["NIFTY"] } }))).toBe("PLACE"); // an equity named NIFTY never locks the future
  });

  it("an existing bare row from a FUT stop-out is migrated to FUT:<underlying> on open (idempotent)", () => {
    const dir = mkdtempSync(join(tmpdir(), "bastrade-f4-lock-"));
    try {
      const path = join(dir, "db.sqlite");
      const d = openDb(path);
      d.query(
        `INSERT INTO positions (symbol, qty, product, status, mode, side, entry_price, inst_kind, inst_underlying, exit_reason, closed_at)
         VALUES ('NIFTY1!', 65, 'MIS', 'closed', 'live', 'LONG', 25000, 'FUT', 'NIFTY', 'stop_loss', '2026-12-01T05:00:00.000Z')`,
      ).run();
      lockoutRepo.add(d, "2026-12-01", "NIFTY1!");
      lockoutRepo.add(d, "2026-12-01", "NIFTY");
      lockoutRepo.add(d, "2026-12-01", "RELIANCE"); // an equity stop-out: untouched
      d.close();
      const d2 = openDb(path);
      expect(lockoutRepo.listSymbols(d2, "2026-12-01")).toEqual(["FUT:NIFTY", "NIFTY1!", "RELIANCE"]);
      d2.close();
      const d3 = openDb(path);
      expect(lockoutRepo.listSymbols(d3, "2026-12-01")).toEqual(["FUT:NIFTY", "NIFTY1!", "RELIANCE"]);
      d3.close();
      void Database;
      void EQ;
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });
});
