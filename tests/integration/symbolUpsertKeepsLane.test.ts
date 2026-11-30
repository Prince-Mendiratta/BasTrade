// Wave 2 F6 — POST /api/symbols (the dashboard's create / edit) must never change a symbol's lane.
// Before the fix, parseSymbolConfig dropped paperMode / paperSlippageTicks and the upsert wrote
// paper_mode = 0: every edit silently flipped a PAPER symbol to LIVE (and reset its slippage). The
// lane changes only through POST /api/symbols/:symbol/mode (its open-position guard + audit row).
// A NEW symbol starts on paper (fail-safe: promoting it to live is an explicit, confirmed step).

import { describe, it, expect, beforeEach, afterEach } from "bun:test";
import type { Database } from "bun:sqlite";
import { openDb } from "../../src/store/db.ts";
import { MockBroker } from "../../src/broker/mock.ts";
import { createApp } from "../../src/server/webhook.ts";
import { settingsRepo, symbolsRepo } from "../../src/store/repositories.ts";
import { settledFetch } from "../helpers/settle.ts";

const EQ = { product: "MIS", qty: 2, slPct: 1, targetPct: 2, bandLowerPct: 1, bandUpperPct: 1 };

describe("POST /api/symbols keeps the lane", () => {
  let db: Database;
  let post: (body: unknown) => Promise<Response>;

  beforeEach(async () => {
    db = openDb(":memory:");
    settingsRepo.ensureDefault(db);
    const f = settledFetch(createApp({ broker: new MockBroker(), db, auth: { password: "pw", sessionSecret: "s".repeat(32) }, inbox: { autoStart: false } }), db);
    const l = await f(new Request("http://x/api/login", { method: "POST", body: JSON.stringify({ password: "pw" }) }));
    const cookie = (l.headers.get("set-cookie") ?? "").split(";")[0]!;
    post = (body) => f(new Request("http://x/api/symbols", { method: "POST", headers: { cookie }, body: JSON.stringify(body) }));
  });
  afterEach(() => db.close());

  it("an edit of a PAPER symbol stays paper, with its slippage", async () => {
    symbolsRepo.upsert(db, { symbol: "SBIN", enabled: true, ...EQ, product: "MIS", qty: 1, paperMode: true, paperSlippageTicks: 3 });
    expect((await post({ symbol: "SBIN", ...EQ })).status).toBe(200);
    expect(symbolsRepo.get(db, "SBIN")).toMatchObject({ qty: 2, paperMode: true, paperSlippageTicks: 3 });
  });

  it("an edit of a LIVE symbol stays live", async () => {
    symbolsRepo.upsert(db, { symbol: "INFY", enabled: true, ...EQ, product: "MIS", qty: 1, paperMode: false });
    expect((await post({ symbol: "INFY", ...EQ })).status).toBe(200);
    expect(symbolsRepo.get(db, "INFY")!.paperMode).toBe(false);
  });

  it("a body cannot set the lane (only /mode can)", async () => {
    symbolsRepo.upsert(db, { symbol: "SBIN", enabled: true, ...EQ, product: "MIS", qty: 1, paperMode: true });
    await post({ symbol: "SBIN", ...EQ, paperMode: false });
    expect(symbolsRepo.get(db, "SBIN")!.paperMode).toBe(true);
  });

  it("a NEW symbol starts on paper", async () => {
    expect((await post({ symbol: "TCS", ...EQ })).status).toBe(200);
    expect(symbolsRepo.get(db, "TCS")!.paperMode).toBe(true);
    expect((await post({ symbol: "NIFTY1!", kind: "FUT", product: "MIS", underlying: "NIFTY", lots: 1, bandRef: "spot", slPct: 1, targetPct: 2, bandLowerPct: 1, bandUpperPct: 1 })).status).toBe(200);
    expect(symbolsRepo.get(db, "NIFTY1!")).toMatchObject({ paperMode: true, kind: "FUT", lots: 1, bandRef: "spot" });
  });
});
