// Trading rules v3 — the symbol editor's API (POST /api/symbols). Written BEFORE the implementation.
//
//   signalMode   "v2_entry_only" (default) | "v3_long_short_exit"; omitted on an edit = the stored one.
//   slPoints     v3: the broker stop in points (absent = the engine default 30); EQUITY v3 symbols may
//                carry it (before v3, points were futures-only).
//   targetMode   v3 only: "none" (default) | "fixed" (then targetPoints > 0 is required).

import { describe, it, expect, beforeEach, afterEach } from "bun:test";
import type { Database } from "bun:sqlite";
import { openDb } from "../../src/store/db.ts";
import { MockBroker } from "../../src/broker/mock.ts";
import { createApp } from "../../src/server/webhook.ts";
import { settingsRepo, symbolsRepo } from "../../src/store/repositories.ts";
import { settledFetch } from "../helpers/settle.ts";

const EQ = { symbol: "RELIANCE", product: "MIS", qty: 10, slPct: 1, targetPct: 2, bandLowerPct: 2, bandUpperPct: 2 };

describe("POST /api/symbols — v3 fields", () => {
  let db: Database;
  let post: (body: unknown) => Promise<Response>;
  let get: () => Promise<Record<string, unknown>[]>;

  beforeEach(async () => {
    db = openDb(":memory:");
    settingsRepo.ensureDefault(db);
    const f = settledFetch(createApp({ broker: new MockBroker(), db, auth: { password: "pw", sessionSecret: "s".repeat(32) }, inbox: { autoStart: false } }), db);
    const l = await f(new Request("http://x/api/login", { method: "POST", body: JSON.stringify({ password: "pw" }) }));
    const cookie = (l.headers.get("set-cookie") ?? "").split(";")[0]!;
    post = (body) => f(new Request("http://x/api/symbols", { method: "POST", headers: { cookie }, body: JSON.stringify(body) }));
    get = async () => ((await (await f(new Request("http://x/api/symbols", { headers: { cookie } }))).json()) as { symbols: Record<string, unknown>[] }).symbols;
  });
  afterEach(() => db.close());

  const error = async (body: unknown): Promise<string> => {
    const r = await post(body);
    expect(r.status).toBe(400);
    return ((await r.json()) as { error: string }).error;
  };

  it("a v3 equity symbol: signalMode, its stop in points and no target are stored and listed", async () => {
    expect((await post({ ...EQ, signalMode: "v3_long_short_exit", slPoints: 25, targetMode: "none" })).status).toBe(200);
    expect(symbolsRepo.get(db, "RELIANCE")).toMatchObject({ signalMode: "v3_long_short_exit", slPoints: 25, targetMode: "none" });
    const listed = (await get()).find((s) => s.symbol === "RELIANCE");
    expect(listed).toMatchObject({ signalMode: "v3_long_short_exit", slPoints: 25, targetMode: "none" });
  });

  it("v3 defaults: no slPoints (the engine's 30) and no targetMode (none)", async () => {
    expect((await post({ ...EQ, signalMode: "v3_long_short_exit" })).status).toBe(200);
    const s = symbolsRepo.get(db, "RELIANCE")!;
    expect(s.signalMode).toBe("v3_long_short_exit");
    expect(s.slPoints).toBeUndefined();
    expect(s.targetMode ?? "none").toBe("none");
  });

  it("targetMode fixed needs a positive targetPoints", async () => {
    expect(await error({ ...EQ, signalMode: "v3_long_short_exit", targetMode: "fixed" })).toMatch(/targetPoints/);
    expect((await post({ ...EQ, signalMode: "v3_long_short_exit", targetMode: "fixed", targetPoints: 60 })).status).toBe(200);
    expect(symbolsRepo.get(db, "RELIANCE")).toMatchObject({ targetMode: "fixed", targetPoints: 60 });
  });

  it("bad values are refused", async () => {
    expect(await error({ ...EQ, signalMode: "v4" })).toMatch(/signalMode/);
    expect(await error({ ...EQ, signalMode: "v3_long_short_exit", slPoints: 0 })).toMatch(/slPoints/);
    expect(await error({ ...EQ, signalMode: "v3_long_short_exit", targetMode: "trail" })).toMatch(/targetMode/);
  });

  it("a v2 equity symbol still refuses points and targetMode (v3-only settings)", async () => {
    expect(await error({ ...EQ, slPoints: 30 })).toMatch(/slPoints/);
    expect(await error({ ...EQ, targetMode: "none" })).toMatch(/targetMode/);
  });

  it("an edit without signalMode keeps the stored v3 settings; an explicit v2 clears them", async () => {
    await post({ ...EQ, signalMode: "v3_long_short_exit", slPoints: 25 });
    expect((await post({ ...EQ, slPct: 1.5 })).status).toBe(200);
    expect(symbolsRepo.get(db, "RELIANCE")).toMatchObject({ signalMode: "v3_long_short_exit", slPoints: 25, slPct: 1.5 });
    expect((await post({ ...EQ, signalMode: "v2_entry_only" })).status).toBe(200);
    const s = symbolsRepo.get(db, "RELIANCE")!;
    expect(s.signalMode).toBeUndefined();
    expect(s.slPoints).toBeUndefined();
  });

  it("a v3 FUTURES symbol keeps its stop in points through the futures fields", async () => {
    const FUT = { symbol: "NIFTY1!", product: "MIS", qty: 0, slPct: 1, targetPct: 2, bandLowerPct: 1, bandUpperPct: 1, kind: "FUT", underlying: "NIFTY", lots: 1, bandRef: "traded" };
    expect((await post({ ...FUT, signalMode: "v3_long_short_exit", slPoints: 40 })).status).toBe(200);
    expect(symbolsRepo.get(db, "NIFTY1!")).toMatchObject({ kind: "FUT", signalMode: "v3_long_short_exit", slPoints: 40 });
  });

  it("review MED-2: an equity v3 stop wider than 10% of the live price is refused at save time (where the LTP is known)", async () => {
    const broker = new MockBroker();
    broker.setLtp("PENNY", 25);
    broker.setLtp("RELIANCE", 2500);
    const f = settledFetch(createApp({ broker, db, auth: { password: "pw", sessionSecret: "s".repeat(32) }, inbox: { autoStart: false } }), db);
    const l = await f(new Request("http://x/api/login", { method: "POST", body: JSON.stringify({ password: "pw" }) }));
    const cookie = (l.headers.get("set-cookie") ?? "").split(";")[0]!;
    const save = (body: unknown) => f(new Request("http://x/api/symbols", { method: "POST", headers: { cookie }, body: JSON.stringify(body) }));
    const r = await save({ ...EQ, symbol: "PENNY", signalMode: "v3_long_short_exit" }); // the default 30 points on ₹25
    expect(r.status).toBe(400);
    expect(((await r.json()) as { error: string }).error).toMatch(/slPoints.*10%/);
    expect((await save({ ...EQ, symbol: "PENNY", signalMode: "v3_long_short_exit", slPoints: 2 })).status).toBe(200);
    expect((await save({ ...EQ, signalMode: "v3_long_short_exit" })).status).toBe(200);
    // No live price (not subscribed): the engine still refuses it at entry time.
    expect((await save({ ...EQ, symbol: "COLD", signalMode: "v3_long_short_exit" })).status).toBe(200);
  });
});
