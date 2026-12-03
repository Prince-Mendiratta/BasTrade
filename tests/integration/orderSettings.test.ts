// Equity order-type swap — the ONE switch and the equity order settings are STORED like the futures
// order-policy settings (F4): nullable columns (NULL = the code default), a repo, an API that
// validates, and an audit row per change. Written BEFORE the code (TDD).

import { describe, it, expect } from "bun:test";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { Database } from "bun:sqlite";
import { openDb } from "../../src/store/db.ts";
import { MockBroker } from "../../src/broker/mock.ts";
import { createApp } from "../../src/server/webhook.ts";
import { orderSettingsRepo, positionsRepo, settingsRepo } from "../../src/store/repositories.ts";
import { DEFAULT_EQUITY_ORDER_SETTINGS } from "../../src/execution/orderPolicy.ts";
import { DEFAULT_EQ_ENTRY_TTL_S, effectiveOrderSettings, equityOrderPolicyOf, equityOrderSettingsOf, parseOrderSettings } from "../../src/server/orderSettings.ts";

const NOW = new Date("2026-12-01T04:30:00.000Z"); // 10:00 IST

function db(): Database {
  const d = openDb(":memory:");
  settingsRepo.ensureDefault(d);
  return d;
}

describe("order settings — stored, NULL = the code default", () => {
  it("a fresh DB has none; the effective values are the defaults (limit_sll, 0.2 / 0.2 / 0.5, TTL 30 s)", () => {
    const d = db();
    expect(orderSettingsRepo.get(d)).toEqual({});
    expect(equityOrderPolicyOf({})).toBe("limit_sll");
    expect(equityOrderSettingsOf({})).toEqual({ ...DEFAULT_EQUITY_ORDER_SETTINGS });
    expect(DEFAULT_EQ_ENTRY_TTL_S).toBe(30);
    expect(effectiveOrderSettings({})).toEqual({ orderPolicy: "limit_sll", eqEntryBufferPct: 0.2, eqExitBufferPct: 0.2, eqStopLimitGapPct: 0.5, eqEntryTtlS: 30 });
  });
  it("update / clear round-trip; an unknown stored policy reads as unset (→ the default)", () => {
    const d = db();
    orderSettingsRepo.update(d, { orderPolicy: "market_slm", eqEntryBufferPct: 0.1, eqStopLimitGapPct: 1, eqEntryTtlS: 45 });
    expect(orderSettingsRepo.get(d)).toEqual({ orderPolicy: "market_slm", eqEntryBufferPct: 0.1, eqStopLimitGapPct: 1, eqEntryTtlS: 45 });
    expect(equityOrderSettingsOf(orderSettingsRepo.get(d))).toEqual({ entryBufferPct: 0.1, exitBufferPct: 0.2, stopLimitGapPct: 1 });
    orderSettingsRepo.update(d, { orderPolicy: null, eqEntryTtlS: null });
    expect(orderSettingsRepo.get(d)).toEqual({ eqEntryBufferPct: 0.1, eqStopLimitGapPct: 1 });
    d.query("UPDATE settings SET eq_order_policy = 'MARKET' WHERE id = 1").run();
    expect(orderSettingsRepo.get(d).orderPolicy).toBeUndefined();
    expect(() => orderSettingsRepo.update(d, { bogus: 1 } as never)).toThrow(/unknown key/);
  });
  it("a position records its entry's policy; a row written without one reads null (pre-swap / FUT)", () => {
    const d = db();
    const a = positionsRepo.insertPending(d, { symbol: "RELIANCE", qty: 10, product: "MIS", entryOrderId: null, slPct: 1, targetPct: 2, orderPolicy: "limit_sll" });
    const b = positionsRepo.insertPending(d, { symbol: "TCS", qty: 10, product: "MIS", entryOrderId: null, slPct: 1, targetPct: 2 });
    expect(positionsRepo.getById(d, a)!.orderPolicy).toBe("limit_sll");
    expect(positionsRepo.getById(d, b)!.orderPolicy).toBeNull();
  });
});

describe("review — the column migration backfills 'market_slm' on existing equity rows, once", () => {
  it("an old DB (no positions.order_policy): equity rows → market_slm, FUT / NFO rows stay NULL; later NULL inserts are not touched", () => {
    const dir = mkdtempSync(join(tmpdir(), "bastrade-ot-mig-"));
    try {
      const path = join(dir, "old.db");
      const d = openDb(path);
      settingsRepo.ensureDefault(d);
      const eq = positionsRepo.insertPending(d, { symbol: "RELIANCE", qty: 10, product: "MIS", entryOrderId: null, slPct: 1, targetPct: 2 });
      const fut = positionsRepo.insertPending(d, {
        symbol: "NIFTY1!", qty: 65, product: "MIS", entryOrderId: null, slPct: 1, targetPct: 2,
        instrument: { kind: "FUT", underlying: "NIFTY", exchange: "NFO", token: "58875", tradingsymbol: "NIFTY29DEC26FUT", expiry: "2026-12-29", lotSize: 65, tickSize: 0.1 },
      });
      d.exec("ALTER TABLE positions DROP COLUMN order_policy"); // the pre-swap schema
      d.close();
      const d2 = openDb(path);
      expect(positionsRepo.getById(d2, eq)!.orderPolicy).toBe("market_slm");
      expect(positionsRepo.getById(d2, fut)!.orderPolicy).toBeNull();
      const fresh = positionsRepo.insertPending(d2, { symbol: "TCS", qty: 1, product: "MIS", entryOrderId: null, slPct: 1, targetPct: 2 });
      d2.close();
      const d3 = openDb(path); // a later boot: the column exists — nothing is backfilled again
      expect(positionsRepo.getById(d3, fresh)!.orderPolicy).toBeNull();
      d3.close();
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });
});

describe("review nit — the order_policy ALTER and its backfill are ONE transaction", () => {
  it("a backfill that fails rolls the column back too (never a column with legacy rows left NULL = limit_sll); the next boot does both", () => {
    const dir = mkdtempSync(join(tmpdir(), "bastrade-ot-mig-tx-"));
    try {
      const path = join(dir, "old.db");
      const d = openDb(path);
      settingsRepo.ensureDefault(d);
      const eq = positionsRepo.insertPending(d, { symbol: "RELIANCE", qty: 10, product: "MIS", entryOrderId: null, slPct: 1, targetPct: 2 });
      d.exec("ALTER TABLE positions DROP COLUMN order_policy");
      // A crash stand-in: any UPDATE of positions aborts.
      d.exec("CREATE TRIGGER no_update BEFORE UPDATE ON positions BEGIN SELECT RAISE(ABORT, 'simulated crash'); END");
      d.close();
      expect(() => openDb(path)).toThrow(/simulated crash/);
      const raw = new (require("bun:sqlite").Database)(path);
      const cols = raw.query("PRAGMA table_info(positions)").all().map((r: { name: string }) => r.name);
      expect(cols).not.toContain("order_policy"); // rolled back with the failed backfill
      raw.exec("DROP TRIGGER no_update");
      raw.close();
      const d2 = openDb(path);
      expect(positionsRepo.getById(d2, eq)!.orderPolicy).toBe("market_slm");
      d2.close();
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });
});

describe("order settings — validation (parseOrderSettings)", () => {
  it("accepts the switch values, the bounds, and null (clear)", () => {
    expect(parseOrderSettings({ orderPolicy: "market_slm" }, {})).toEqual({ partial: { orderPolicy: "market_slm" } });
    expect(parseOrderSettings({ eqEntryBufferPct: 0.5, eqExitBufferPct: 0.05, eqStopLimitGapPct: 1.5, eqEntryTtlS: 600 }, {})).toEqual({
      partial: { eqEntryBufferPct: 0.5, eqExitBufferPct: 0.05, eqStopLimitGapPct: 1.5, eqEntryTtlS: 600 },
    });
    expect(parseOrderSettings({ orderPolicy: null, eqEntryBufferPct: null }, { orderPolicy: "market_slm", eqEntryBufferPct: 0.1 })).toEqual({
      partial: { orderPolicy: null, eqEntryBufferPct: null },
    });
  });
  it("refuses unknown keys, unknown policies, out-of-range buffers / gap / TTL", () => {
    for (const [raw, msg] of [
      [{ policy: "limit_sll" }, /unknown order setting: policy/],
      [{ orderPolicy: "MARKET" }, /orderPolicy/],
      [{ orderPolicy: 1 }, /orderPolicy/],
      [{ eqEntryBufferPct: 0.6 }, /entryBufferPct/],
      [{ eqEntryBufferPct: 0 }, /entryBufferPct/],
      [{ eqExitBufferPct: "0.2" }, /eqExitBufferPct/],
      [{ eqStopLimitGapPct: 2 }, /stopLimitGapPct/],
      [{ eqEntryTtlS: 0 }, /eqEntryTtlS/],
      [{ eqEntryTtlS: 4 }, /eqEntryTtlS/], // review floor: ≥ 5 s
      [{ eqEntryBufferPct: 0.04 }, /entryBufferPct/], // review floor: ≥ 0.05%
      [{ hasOwnProperty: null }, /unknown order setting: hasOwnProperty/], // review: an inherited key is unknown, not a 500
      [{ constructor: 1 }, /unknown order setting: constructor/],
      [{ eqEntryTtlS: 601 }, /eqEntryTtlS/],
    ] as [Record<string, unknown>, RegExp][]) {
      const r = parseOrderSettings(raw, {});
      expect("error" in r ? r.error : "").toMatch(msg);
    }
  });
  it("checks the buffers / gap MERGED with the stored values", () => {
    const r = parseOrderSettings({ eqExitBufferPct: 0.3 }, { eqEntryBufferPct: 0.4 });
    expect(r).toEqual({ partial: { eqExitBufferPct: 0.3 } });
  });
});

describe("order settings — GET / PUT /api/order-settings", () => {
  async function app() {
    const d = db();
    settingsRepo.update(d, { webhookSecret: "s" });
    const a = createApp({ broker: new MockBroker(), db: d, now: () => NOW, auth: { password: "pw", sessionSecret: "x".repeat(32) } });
    const login = await a.fetch(new Request("http://localhost/api/login", { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ password: "pw" }) }));
    const cookie = login.headers.get("set-cookie")!.split(";")[0]!;
    const call = (path: string, method: string, body?: unknown) =>
      a.fetch(new Request(`http://localhost${path}`, { method, headers: { "content-type": "application/json", cookie }, ...(body !== undefined ? { body: JSON.stringify(body) } : {}) }));
    return { d, a, call };
  }

  it("GET shows the stored keys and the effective values; PUT validates, stores and audits (from → to)", async () => {
    const { d, a, call } = await app();
    expect(await (await call("/api/order-settings", "GET")).json()).toEqual({
      settings: {},
      effective: { orderPolicy: "limit_sll", eqEntryBufferPct: 0.2, eqExitBufferPct: 0.2, eqStopLimitGapPct: 0.5, eqEntryTtlS: 30 },
    });
    const ok = await call("/api/order-settings", "PUT", { orderPolicy: "market_slm", eqStopLimitGapPct: 0.8 });
    expect(ok.status).toBe(200);
    expect(await ok.json()).toEqual({
      ok: true,
      settings: { orderPolicy: "market_slm", eqStopLimitGapPct: 0.8 },
      effective: { orderPolicy: "market_slm", eqEntryBufferPct: 0.2, eqExitBufferPct: 0.2, eqStopLimitGapPct: 0.8, eqEntryTtlS: 30 },
    });
    const audit = d.query<{ payload: string; decision: string }, []>("SELECT payload, decision FROM audit_log WHERE decision = 'ORDER_SETTINGS'").all();
    expect(audit.length).toBe(1);
    expect(JSON.parse(audit[0]!.payload)).toEqual({ partial: { orderPolicy: "market_slm", eqStopLimitGapPct: 0.8 }, orderPolicy: { from: "limit_sll", to: "market_slm" } });
    const bad = await call("/api/order-settings", "PUT", { orderPolicy: "MARKET" });
    expect(bad.status).toBe(400);
    expect(JSON.stringify(await bad.json())).toMatch(/orderPolicy/);
    expect((await call("/api/order-settings", "PUT", "nope")).status).toBe(400);
    expect((await call("/api/order-settings", "PUT", { hasOwnProperty: null })).status).toBe(400); // review: was a 500
    expect((await call("/api/futures-settings", "PUT", { hasOwnProperty: null })).status).toBe(400); // same fix in futuresSettings.ts
    expect((await call("/api/order-settings", "PUT", { orderPolicy: null })).status).toBe(200);
    expect(orderSettingsRepo.get(d).orderPolicy).toBeUndefined();
    await a.worker.stop(1000);
  });
  it("requires the dashboard session", async () => {
    const { a } = await app();
    const r = await a.fetch(new Request("http://localhost/api/order-settings", { method: "GET" }));
    expect(r.status).toBe(401);
    await a.worker.stop(1000);
  });
});
