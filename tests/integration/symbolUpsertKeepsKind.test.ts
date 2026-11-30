// Wave 2 F6 — POST /api/symbols must never turn a FUTURES symbol into equity by omission.
// An edit that omits `kind` (the legacy dashboard, an older web build) or omits FUT fields keeps the
// stored values; changing the kind takes an explicit `kind`. Before the fix, an omitted kind was
// read as equity: the upsert cleared every FUT column (underlying, lots, bandRef, exits, roll days).

import { describe, it, expect, beforeEach, afterEach } from "bun:test";
import type { Database } from "bun:sqlite";
import { openDb } from "../../src/store/db.ts";
import { MockBroker } from "../../src/broker/mock.ts";
import { createApp } from "../../src/server/webhook.ts";
import { settingsRepo, symbolsRepo } from "../../src/store/repositories.ts";
import { settledFetch } from "../helpers/settle.ts";

const FUT = {
  symbol: "NIFTY1!", enabled: true, product: "MIS" as const, qty: 0, slPct: 1, targetPct: 2, bandLowerPct: 1, bandUpperPct: 1, paperMode: true,
  kind: "FUT" as const, underlying: "NIFTY", lots: 2, bandRef: "spot" as const, exitMode: "points" as const, slPoints: 40, targetPoints: 90, rollDaysBeforeExpiry: 3,
};
const STORED_FUT_FIELDS = { kind: "FUT", underlying: "NIFTY", lots: 2, bandRef: "spot", exitMode: "points", slPoints: 40, targetPoints: 90, rollDaysBeforeExpiry: 3 };
const EDIT = { symbol: "NIFTY1!", product: "MIS", slPct: 1.5, targetPct: 2, bandLowerPct: 2, bandUpperPct: 2 };

describe("POST /api/symbols keeps the kind", () => {
  let db: Database;
  let post: (body: unknown) => Promise<Response>;

  beforeEach(async () => {
    db = openDb(":memory:");
    settingsRepo.ensureDefault(db);
    symbolsRepo.upsert(db, FUT);
    const f = settledFetch(createApp({ broker: new MockBroker(), db, auth: { password: "pw", sessionSecret: "s".repeat(32) }, inbox: { autoStart: false } }), db);
    const l = await f(new Request("http://x/api/login", { method: "POST", body: JSON.stringify({ password: "pw" }) }));
    const cookie = (l.headers.get("set-cookie") ?? "").split(";")[0]!;
    post = (body) => f(new Request("http://x/api/symbols", { method: "POST", headers: { cookie }, body: JSON.stringify(body) }));
  });
  afterEach(() => db.close());

  it("an edit with NO kind and no FUT fields (the legacy form, with a share qty) stays FUT with every stored field", async () => {
    const res = await post({ ...EDIT, qty: 10 });
    expect(res.status).toBe(200);
    expect(symbolsRepo.get(db, "NIFTY1!")).toMatchObject({ ...STORED_FUT_FIELDS, slPct: 1.5, bandLowerPct: 2, paperMode: true });
  });

  it("an explicit FUT edit that omits some FUT fields keeps the stored ones; the given ones change", async () => {
    const res = await post({ ...EDIT, kind: "FUT", lots: 4 });
    expect(res.status).toBe(200);
    expect(symbolsRepo.get(db, "NIFTY1!")).toMatchObject({ ...STORED_FUT_FIELDS, lots: 4 });
  });

  it("switching to points without the points falls back to the stored points; to pct keeps the FUT fields", async () => {
    expect((await post({ ...EDIT, kind: "FUT", exitMode: "pct" })).status).toBe(200);
    expect(symbolsRepo.get(db, "NIFTY1!")).toMatchObject({ kind: "FUT", exitMode: "pct", underlying: "NIFTY", lots: 2, bandRef: "spot" });
    expect((await post({ ...EDIT, kind: "FUT", exitMode: "points" })).status).toBe(200);
    expect(symbolsRepo.get(db, "NIFTY1!")).toMatchObject({ exitMode: "points", slPoints: 40, targetPoints: 90 });
  });

  it("changing the kind takes an explicit kind: EQ (with a share qty) clears the FUT fields", async () => {
    const res = await post({ ...EDIT, kind: "EQ", qty: 5 });
    expect(res.status).toBe(200);
    const s = symbolsRepo.get(db, "NIFTY1!")!;
    expect(s.kind ?? "EQ").toBe("EQ");
    expect(s.qty).toBe(5);
    expect(s.underlying).toBeUndefined();
    expect(s.lots).toBeUndefined();
  });

  it("a NEW symbol with no kind is equity, and a new FUT still needs its fields (bandRef required)", async () => {
    expect((await post({ symbol: "SBIN", product: "MIS", qty: 3, slPct: 1, targetPct: 2, bandLowerPct: 1, bandUpperPct: 1 })).status).toBe(200);
    expect(symbolsRepo.get(db, "SBIN")!.kind ?? "EQ").toBe("EQ");
    const res = await post({ symbol: "BNF1!", kind: "FUT", product: "MIS", underlying: "BANKNIFTY", lots: 1, slPct: 1, targetPct: 2, bandLowerPct: 1, bandUpperPct: 1 });
    expect(res.status).toBe(400);
    expect(((await res.json()) as { error: string }).error).toMatch(/bandRef is required/);
  });

  it("an EQ symbol edited without a kind stays EQ; FUT fields on it are still refused", async () => {
    symbolsRepo.upsert(db, { symbol: "INFY", enabled: true, product: "MIS", qty: 1, slPct: 1, targetPct: 2, bandLowerPct: 1, bandUpperPct: 1 });
    expect((await post({ symbol: "INFY", product: "MIS", qty: 2, slPct: 1, targetPct: 2, bandLowerPct: 1, bandUpperPct: 1 })).status).toBe(200);
    expect(symbolsRepo.get(db, "INFY")!.kind ?? "EQ").toBe("EQ");
    expect((await post({ symbol: "INFY", product: "MIS", qty: 2, slPct: 1, targetPct: 2, bandLowerPct: 1, bandUpperPct: 1, lots: 2 })).status).toBe(400);
  });
});
