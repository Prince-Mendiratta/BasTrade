// Wave 2 F4 — production wiring of the futures snapshot (wireApp against the hermetic mock SmartAPI on
// an OS-picked port; never Angel). The margin cache is fed by margin/v1/batch for each enabled FUT
// symbol's active contract — only with a usable session — and the wired worker PLACEs a paper NIFTY1!
// alert from it; without a session the cache does not call out at all.

import { describe, it, expect, beforeAll, afterAll } from "bun:test";
import { wireApp } from "../../src/bootstrap.ts";
import { angelSessionRepo, dayStateRepo, futuresSettingsRepo, settingsRepo, symbolsRepo } from "../../src/store/repositories.ts";
import { MockSmartApi } from "../helpers/mockSmartApi.ts";
import { settledFetch } from "../helpers/settle.ts";
import { NIFTY_DEC, nfoResolver } from "../helpers/nfo.ts";

let api: MockSmartApi;
let baseUrl: string;
beforeAll(() => {
  api = new MockSmartApi();
  baseUrl = api.start();
});
afterAll(() => api.stop());

const at = Date.parse("2026-12-01T10:00:00.000+05:30");
function wire() {
  return wireApp({
    dbPath: ":memory:",
    auth: { password: "pw", sessionSecret: "s".repeat(32) },
    angel: { apiKey: "k", clientCode: "c", mpin: "1", totpSecret: "JBSWY3DPEHPK3PXP", restBaseUrl: baseUrl, wsUrl: "ws://127.0.0.1:9" },
    resolver: nfoResolver(),
    now: () => new Date(at),
    futMarginFallbackPct: null,
  });
}
function seed(w: ReturnType<typeof wire>): void {
  settingsRepo.update(w.db, { killSwitch: true, webhookSecret: "sec", globalPaperMode: true, paperTotalCapital: 1_000_000, maxDailyLoss: 100_000 });
  futuresSettingsRepo.update(w.db, { futLeverageCap: 5, maxRiskPerTrade: 60_000, futLastEntry: "15:00", futExpiryCutoff: "14:30" });
  symbolsRepo.upsert(w.db, { symbol: "NIFTY1!", enabled: true, product: "MIS", qty: 0, slPct: 1, targetPct: 2, bandLowerPct: 1, bandUpperPct: 1, kind: "FUT", underlying: "NIFTY", lots: 1, bandRef: "traded" });
  dayStateRepo.ensureToday(w.db, "2026-12-01");
  dayStateRepo.update(w.db, "2026-12-01", { capitalConfirmed: true });
  dayStateRepo.setFutMarginBudget(w.db, "2026-12-01", 500_000);
}

describe("F4 futures wiring", () => {
  it("no session → the margin cache makes no call; with today's session it prices the active contract and a paper alert PLACEs", async () => {
    const w = wire();
    seed(w);
    api.marginPerUnit.set("58875", 2_923.08);
    api.hits.length = 0;
    await w.margins.refresh();
    expect(api.hits.filter((h) => h.path.endsWith("/margin/v1/batch"))).toHaveLength(0);
    angelSessionRepo.set(w.db, { jwtToken: "sim-jwt-token-0001", feedToken: "sim-feed-token-0001", generatedAt: new Date(at).toISOString() }); // realistic: the trace redacts session tokens
    await w.margins.refresh();
    expect(w.margins.get(NIFTY_DEC)!.perLot).toBeCloseTo(65 * 2_923.08, 6);
    const px = new Map([["NFO:58875", 25_700]]);
    const src = { getLtp: (l: string) => px.get(l) ?? (() => { throw new Error("no ltp"); })(), onTick: () => () => {} };
    w.live.setLtpSource(src);
    w.paper.setLtpSource(src);
    const res = await settledFetch(w.app, w.db)(new Request("http://localhost/webhook", { method: "POST", body: JSON.stringify({ secret: "sec", symbol: "NIFTY1!", price: 25_700, barTime: "1", action: "BUY" }) }));
    expect(await res.json()).toMatchObject({ decision: "PLACE" });
    expect(w.db.query<{ inst_token: string; qty: number }, []>("SELECT inst_token, qty FROM positions").get()).toEqual({ inst_token: "58875", qty: 65 });
    await w.app.worker.stop(1000);
    w.tracer.stop();
  });
});

describe("F4 B5 — the stored order-policy and exit-watchdog settings drive production", () => {
  it("a stored entry buffer of 0.1% prices the FUT LIMIT entry; a stored entry TTL of 10 s expires it on the supervisor tick", async () => {
    let t = at;
    const w = wireApp({
      dbPath: ":memory:",
      auth: { password: "pw", sessionSecret: "s".repeat(32) },
      angel: { apiKey: "k", clientCode: "c", mpin: "1", totpSecret: "JBSWY3DPEHPK3PXP", restBaseUrl: baseUrl, wsUrl: "ws://127.0.0.1:9" },
      resolver: nfoResolver(),
      now: () => new Date(t),
      futMarginFallbackPct: 15,
    });
    seed(w);
    futuresSettingsRepo.update(w.db, { futEntryLimitBufferPct: 0.1, futEntryTtlS: 10 });
    angelSessionRepo.set(w.db, { jwtToken: "sim-jwt-token-0001", feedToken: "sim-feed-token-0001", generatedAt: new Date(at).toISOString() }); // realistic: the trace redacts session tokens
    // No margin quote yet: the PAPER entry is sized by the flagged 15% fallback.
    const px = new Map([["NFO:58875", 25_700]]);
    const src = { getLtp: (l: string) => px.get(l) ?? (() => { throw new Error("no ltp"); })(), onTick: () => () => {} };
    w.live.setLtpSource(src);
    w.paper.setLtpSource(src);
    const res = await settledFetch(w.app, w.db)(new Request("http://localhost/webhook", { method: "POST", body: JSON.stringify({ secret: "sec", symbol: "NIFTY1!", price: 25_700, barTime: "2", action: "BUY" }) }));
    expect(await res.json()).toMatchObject({ decision: "PLACE" });
    // Lead's decision 1 — the paper-only margin fallback is FLAGGED wherever it is used: the trace's
    // engine inputs and an audit row (tied to the alert's trace id).
    const fb = w.db.query<{ payload: string; trace_id: string | null }, []>("SELECT payload, trace_id FROM audit_log WHERE reason = 'fut_margin_fallback'").all();
    expect(fb).toHaveLength(1);
    expect(JSON.parse(fb[0]!.payload)).toMatchObject({ symbol: "NIFTY1!", lane: "paper", fallbackPct: 15, marginPerLot: 65 * 25_700 * 0.15 });
    w.tracer.flush();
    const inputs = w.db.query<{ attrs: string }, [string]>("SELECT attrs FROM trace_events WHERE trace_id = ? AND stage = 'engine.inputs'").get(fb[0]!.trace_id!);
    expect(JSON.parse(inputs!.attrs)).toMatchObject({ marginSource: "fallback" });
    const entry = w.db.query<{ id: string; limit_price: number; status: string }, []>("SELECT id, limit_price, status FROM paper_orders").get()!;
    expect(entry.limit_price).toBe(25_725.7); // 25,700 × 1.001
    t += 11_000;
    await w.supervisorTick();
    expect(w.db.query<{ status: string }, [string]>("SELECT status FROM paper_orders WHERE id = ?").get(entry.id)!.status).toBe("cancelled");
    expect(w.db.query<{ status: string; exit_reason: string }, []>("SELECT status, exit_reason FROM positions").get()).toEqual({ status: "closed", exit_reason: "unfilled" });
    await w.app.worker.stop(1000);
    w.tracer.stop();
  });
});
