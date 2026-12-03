// Equity order-type swap — the STORED switch, buffers and entry TTL drive production (wireApp against
// the hermetic mock SmartAPI on an OS-picked port; never Angel). Paper lane, so no order leaves the
// process: a stored 0.1% entry buffer prices the equity LIMIT entry, a stored eqEntryTtlS of 10 s
// expires it on the supervisor tick, and switching orderPolicy to market_slm via the API makes the
// NEXT entry a MARKET while the open position keeps its own policy.

import { describe, it, expect, beforeAll, afterAll } from "bun:test";
import { wireApp } from "../../src/bootstrap.ts";
import { angelSessionRepo, dayStateRepo, orderSettingsRepo, settingsRepo, symbolsRepo } from "../../src/store/repositories.ts";
import { MockSmartApi } from "../helpers/mockSmartApi.ts";
import { settledFetch } from "../helpers/settle.ts";
import { nfoResolver } from "../helpers/nfo.ts";

let api: MockSmartApi;
let baseUrl: string;
beforeAll(() => {
  api = new MockSmartApi();
  baseUrl = api.start();
});
afterAll(() => api.stop());

const at = Date.parse("2026-12-01T10:00:00.000+05:30");

describe("the stored equity order settings drive production", () => {
  it("buffer 0.1% prices the paper LIMIT entry; TTL 10 s expires it; the switch to market_slm makes the next entry MARKET", async () => {
    let t = at;
    const w = wireApp({
      dbPath: ":memory:",
      auth: { password: "pw", sessionSecret: "s".repeat(32) },
      angel: { apiKey: "k", clientCode: "c", mpin: "1", totpSecret: "JBSWY3DPEHPK3PXP", restBaseUrl: baseUrl, wsUrl: "ws://127.0.0.1:9" },
      resolver: nfoResolver(),
      now: () => new Date(t),
      futMarginFallbackPct: null,
    });
    settingsRepo.update(w.db, { killSwitch: true, webhookSecret: "sec", globalPaperMode: true, paperTotalCapital: 1_000_000, maxDailyLoss: 100_000 });
    symbolsRepo.upsert(w.db, { symbol: "RELIANCE", enabled: true, product: "MIS", qty: 10, slPct: 1, targetPct: 2, bandLowerPct: 1, bandUpperPct: 1 });
    dayStateRepo.ensureToday(w.db, "2026-12-01");
    dayStateRepo.update(w.db, "2026-12-01", { capitalConfirmed: true });
    orderSettingsRepo.update(w.db, { eqEntryBufferPct: 0.1, eqEntryTtlS: 10 });
    angelSessionRepo.set(w.db, { jwtToken: "sim-jwt-token-0001", feedToken: "sim-feed-token-0001", generatedAt: new Date(at).toISOString() });
    const px = new Map([["RELIANCE", 2500]]);
    const src = { getLtp: (l: string) => px.get(l) ?? (() => { throw new Error("no ltp"); })(), onTick: () => () => {} };
    w.live.setLtpSource(src);
    w.paper.setLtpSource(src);
    const send = (barTime: string) =>
      settledFetch(w.app, w.db)(new Request("http://localhost/webhook", { method: "POST", body: JSON.stringify({ secret: "sec", symbol: "RELIANCE", price: 2500, barTime, action: "BUY" }) }));

    expect(await (await send("1")).json()).toMatchObject({ decision: "PLACE" });
    const entry = w.db.query<{ id: string; type: string; limit_price: number }, []>("SELECT id, type, limit_price FROM paper_orders ORDER BY rowid").get()!;
    expect(entry.type).toBe("LIMIT");
    expect(entry.limit_price).toBeCloseTo(2502.5, 9); // 2,500 × 1.001
    expect(w.db.query<{ order_policy: string }, []>("SELECT order_policy FROM positions").get()!.order_policy).toBe("limit_sll");
    t += 11_000;
    await w.supervisorTick();
    expect(w.db.query<{ status: string }, [string]>("SELECT status FROM paper_orders WHERE id = ?").get(entry.id)!.status).toBe("cancelled");
    expect(w.db.query<{ status: string; exit_reason: string }, []>("SELECT status, exit_reason FROM positions").get()).toEqual({ status: "closed", exit_reason: "unfilled" });

    // The trader rolls back to the legacy policy through the API.
    const login = await w.app.fetch(new Request("http://localhost/api/login", { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ password: "pw" }) }));
    const cookie = login.headers.get("set-cookie")!.split(";")[0]!;
    const put = await w.app.fetch(new Request("http://localhost/api/order-settings", { method: "PUT", headers: { "content-type": "application/json", cookie }, body: JSON.stringify({ orderPolicy: "market_slm" }) }));
    expect(put.status).toBe(200);
    expect(await (await send("2")).json()).toMatchObject({ decision: "PLACE" });
    const next = w.db.query<{ type: string }, []>("SELECT type FROM paper_orders ORDER BY rowid DESC").get()!;
    expect(next.type).toBe("MARKET");
    expect(w.db.query<{ order_policy: string }, []>("SELECT order_policy FROM positions ORDER BY id DESC").get()!.order_policy).toBe("market_slm");
    await w.app.worker.stop(1000);
    w.tracer.stop();
  });
});
