// MCX M3b × M7a hand-off — M7a's McxDailyChecks read M3b's data. Written BEFORE the wiring.
//   (1) `master`: bootstrap passes the parsed MCX master of the resolver in use (DeferredResolver →
//       buildResolver's mcxMaster()), so an enabled MCX never pages P2 mcx_review_check_failed for
//       want of one;
//   (2) devolvement: the refresh hook (refreshMcxDevolvement → setMcxDevolvementFromMaster) is what
//       check (b) reads by default — a partial master pages P1 mcx_devolvement_expected_missing, a
//       complete one pages nothing.

import { describe, it, expect, beforeEach, afterEach } from "bun:test";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import type { Database } from "bun:sqlite";
import { openDb } from "../../src/store/db.ts";
import { buildResolver, type ScripMasterRow } from "../../src/broker/instruments.ts";
import { DeferredResolver } from "../../src/broker/deferredResolver.ts";
import { refreshMcxDevolvement } from "../../src/broker/mcxInstruments.ts";
import { McxDailyChecks } from "../../src/execution/mcxChecks.ts";
import type { SupervisorAlert } from "../../src/execution/supervisor.ts";
import { McxCalendar, MCX_DEVOLVEMENT_EXPECTED_UNDERLYINGS, setMcxDevolvementFromMaster } from "../../src/util/mcxCalendar.ts";
import type { SymbolConfig } from "../../src/engine/types.ts";
import { NFO_ROWS } from "../helpers/nfo.ts";
import { loadMcxExcerpt } from "../helpers/mcx.ts";

const ROWS: ScripMasterRow[] = [...NFO_ROWS, ...(loadMcxExcerpt() as unknown as ScripMasterRow[])];
const SYMBOLS: SymbolConfig[] = [
  { symbol: "MCX:CRUDEOIL1!", enabled: true, product: "MIS", qty: 0, slPct: 1, targetPct: 2, bandLowerPct: 5, bandUpperPct: 5, kind: "FUT", underlying: "CRUDEOIL", lots: 1 },
];
const NOW = new Date("2026-12-03T09:00:00.000+05:30");

/** An MCX OPTFUT row expiring 31 Mar 2027 for every expected underlying: a complete master. */
const fullOptions = (): ScripMasterRow[] =>
  MCX_DEVOLVEMENT_EXPECTED_UNDERLYINGS.map((u, i) => ({
    token: String(900_000 + i), symbol: `${u}31MAR27100CE`, name: u, exch_seg: "MCX", tick_size: "10.000000",
    expiry: "31MAR2027", lotsize: "1", instrumenttype: u === "MCXBULLDEX" ? "OPTIDX" : "OPTFUT", strike: "100.000000",
  }));

describe("M7a's McxDailyChecks on M3b's master and refresh hook", () => {
  let db: Database;
  let alerts: SupervisorAlert[];
  let resolver: DeferredResolver;
  const checks = () =>
    new McxDailyChecks({
      db,
      now: () => NOW,
      enabled: () => true,
      master: () => resolver.mcxMaster(),
      calendar: () => new McxCalendar(),
      symbols: () => SYMBOLS,
      alert: (a) => void alerts.push(a),
    });
  const codes = () => alerts.map((a) => `${a.level}:${a.code}`);

  beforeEach(() => {
    db = openDb(":memory:");
    alerts = [];
    resolver = new DeferredResolver();
  });
  afterEach(() => {
    db.close();
    setMcxDevolvementFromMaster(null);
  });

  it("(1) with the resolver's MCX master: no mcx_review_check_failed (CRUDEOIL is checked, not skipped)", () => {
    resolver.set(buildResolver(ROWS, ["NSE", "NFO", "MCX"]));
    refreshMcxDevolvement([...ROWS, ...fullOptions()], "2026-12-03");
    checks().tick();
    expect(codes()).toEqual([]);
  });

  it("(1) without one (the resolver in use has no MCX): P2 mcx_review_check_failed, as M7a designed", () => {
    resolver.set(buildResolver(ROWS, ["NSE", "NFO"]));
    refreshMcxDevolvement([...ROWS, ...fullOptions()], "2026-12-03");
    checks().tick();
    expect(codes()).toEqual(["P2:mcx_review_check_failed"]);
  });

  it("(2) a partial master fed by the refresh hook → P1 mcx_devolvement_expected_missing naming the missing underlyings", () => {
    resolver.set(buildResolver(ROWS, ["NSE", "NFO", "MCX"]));
    refreshMcxDevolvement(ROWS, "2026-12-03"); // the excerpt: CRUDEOIL and GOLDM options only
    checks().tick();
    expect(codes()).toEqual(["P1:mcx_devolvement_expected_missing"]);
    const missing = alerts[0]!.payload.underlyings as string[];
    expect(missing).toContain("SILVER");
    expect(missing).not.toContain("CRUDEOIL");
  });
});

describe("bootstrap wires the resolver's MCX master into McxDailyChecks", () => {
  it("new McxDailyChecks({ … master: () => cfg.resolver.mcxMaster?.() ?? null })", () => {
    const src = readFileSync(join(import.meta.dir, "..", "..", "src", "bootstrap.ts"), "utf8");
    expect(src).toMatch(/new McxDailyChecks\(\{[^}]*master:\s*\(\)\s*=>\s*cfg\.resolver\.mcxMaster\?\.\(\)\s*\?\?\s*null/);
  });
});
