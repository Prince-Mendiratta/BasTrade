// Wave 2 F6 review — the dashboard's "Add a symbol" must never overwrite an existing symbol.
// POST /api/symbols with `create: true` refuses (409 symbol_exists) when the symbol is already
// configured; without it the route is the usual upsert. The response says what happened (created
// or updated, and the lane) so the dashboard words its toast from the core, not from a guess.

import { describe, it, expect, beforeEach, afterEach } from "bun:test";
import type { Database } from "bun:sqlite";
import { openDb } from "../../src/store/db.ts";
import { MockBroker } from "../../src/broker/mock.ts";
import { createApp } from "../../src/server/webhook.ts";
import { settingsRepo, symbolsRepo } from "../../src/store/repositories.ts";
import { settledFetch } from "../helpers/settle.ts";

const EQ = { product: "MIS", slPct: 1, targetPct: 2, bandLowerPct: 1, bandUpperPct: 1 };

describe("POST /api/symbols create-only", () => {
  let db: Database;
  let post: (body: unknown) => Promise<Response>;

  beforeEach(async () => {
    db = openDb(":memory:");
    settingsRepo.ensureDefault(db);
    symbolsRepo.upsert(db, { symbol: "INFY", enabled: true, ...EQ, product: "MIS", qty: 10, paperMode: false });
    const f = settledFetch(createApp({ broker: new MockBroker(), db, auth: { password: "pw", sessionSecret: "s".repeat(32) }, inbox: { autoStart: false } }), db);
    const l = await f(new Request("http://x/api/login", { method: "POST", body: JSON.stringify({ password: "pw" }) }));
    const cookie = (l.headers.get("set-cookie") ?? "").split(";")[0]!;
    post = (body) => f(new Request("http://x/api/symbols", { method: "POST", headers: { cookie }, body: JSON.stringify(body) }));
  });
  afterEach(() => db.close());

  it("create: true on an existing symbol → 409 symbol_exists, nothing written", async () => {
    const res = await post({ symbol: "INFY", ...EQ, qty: 50, create: true });
    expect(res.status).toBe(409);
    expect(await res.json()).toMatchObject({ ok: false, error: "symbol_exists", symbol: "INFY" });
    expect(symbolsRepo.get(db, "INFY")).toMatchObject({ qty: 10, paperMode: false });
  });

  it("create: true on a new symbol → created, on paper", async () => {
    const res = await post({ symbol: "TCS", ...EQ, qty: 5, create: true });
    expect(res.status).toBe(200);
    expect(await res.json()).toEqual({ ok: true, symbol: "TCS", created: true, mode: "paper" });
  });

  it("without create the route is the upsert; the response says updated + the kept lane", async () => {
    const res = await post({ symbol: "INFY", ...EQ, qty: 50 });
    expect(res.status).toBe(200);
    expect(await res.json()).toEqual({ ok: true, symbol: "INFY", created: false, mode: "live" });
    expect(symbolsRepo.get(db, "INFY")!.qty).toBe(50);
  });

  it("create must be a boolean", async () => {
    expect((await post({ symbol: "TCS", ...EQ, qty: 5, create: "yes" })).status).toBe(400);
  });
});
