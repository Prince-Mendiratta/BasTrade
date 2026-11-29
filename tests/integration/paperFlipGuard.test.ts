// Wave 2 R1b item 4 (audit R13) — the global paper-mode flip guard (written BEFORE the change).
//
// Protection already routes by the POSITION's persisted mode, but flipping the lane while live
// exposure exists is still refused, so nobody can believe a live position became "paper":
//   • PUT /api/settings { globalPaperMode } → 409 while any LIVE position is open/pending or any
//     LIVE order intent is unresolved ('intent' / 'unknown'); audited.
//   • POST /api/symbols/:symbol/mode → 409 also while that symbol has an unresolved live intent.
//   Other settings in the same PUT are not applied when the flip is refused (all-or-nothing).

import { describe, it, expect, beforeEach } from "bun:test";
import type { Database } from "bun:sqlite";
import { openDb } from "../../src/store/db.ts";
import { MockBroker } from "../../src/broker/mock.ts";
import { createApp } from "../../src/server/webhook.ts";
import { auditRepo, ordersRepo, positionsRepo, settingsRepo, symbolsRepo } from "../../src/store/repositories.ts";

const NOW = new Date("2026-11-30T05:30:00.000Z");
const PASSWORD = "pw-guard";
let db: Database;
let fetch: (req: Request) => Promise<Response>;
let cookie: string;

beforeEach(async () => {
  db = openDb(":memory:");
  settingsRepo.ensureDefault(db);
  settingsRepo.update(db, { globalPaperMode: false });
  symbolsRepo.upsert(db, { symbol: "RELIANCE", enabled: true, product: "MIS", qty: 10, slPct: 1, targetPct: 2, bandLowerPct: 0, bandUpperPct: 50, paperMode: false });
  fetch = createApp({ broker: new MockBroker(), db, now: () => NOW, auth: { password: PASSWORD, sessionSecret: "s".repeat(32) } }).fetch;
  const login = await fetch(new Request("http://localhost/api/login", { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ password: PASSWORD }) }));
  cookie = login.headers.get("set-cookie")!.split(";")[0]!;
});

const put = (body: unknown) =>
  fetch(new Request("http://localhost/api/settings", { method: "PUT", headers: { "content-type": "application/json", cookie }, body: JSON.stringify(body) }));
const setMode = (symbol: string, mode: string) =>
  fetch(new Request(`http://localhost/api/symbols/${symbol}/mode`, { method: "POST", headers: { "content-type": "application/json", cookie }, body: JSON.stringify({ mode }) }));

function livePending(symbol = "RELIANCE"): number {
  return positionsRepo.insertPending(db, { symbol, qty: 10, product: "MIS", entryOrderId: "e-1", slPct: 1, targetPct: 2, mode: "live" });
}
function unresolvedIntent(state: "intent" | "unknown", symbol = "RELIANCE"): void {
  const id = positionsRepo.insertPending(db, { symbol, qty: 1, product: "MIS", entryOrderId: null, slPct: 1, targetPct: 2, mode: "live" });
  // The row itself failed (e.g. cancelled by hand) but its intent was never resolved.
  db.query("UPDATE positions SET status = 'failed' WHERE id = ?").run(id);
  const iid = ordersRepo.insertIntent(db, {
    positionId: id, role: "S", attempt: 0, ordertag: `B261130S${id.toString(36).toUpperCase().padStart(6, "0")}0`, mode: "live", symbol, instrument: null,
    side: "SELL", positionSide: "LONG", qty: 1, kind: "STOPLOSS_MARKET", product: "MIS", triggerPrice: 99, limitPrice: null, traceId: null, at: NOW,
  });
  if (state === "unknown") ordersRepo.markUnknown(db, iid, "timeout", NOW);
}

describe("global paper-mode flip guard", () => {
  it("allowed with no live exposure", async () => {
    expect((await put({ globalPaperMode: true })).status).toBe(200);
    expect(settingsRepo.get(db).globalPaperMode).toBe(true);
  });

  it("refused (409, audited, nothing applied) while a LIVE position is active", async () => {
    livePending();
    const res = await put({ globalPaperMode: true, maxOpenPositions: 9 });
    expect(res.status).toBe(409);
    expect(((await res.json()) as { reason: string }).reason).toBe("live_exposure");
    expect(settingsRepo.get(db)).toMatchObject({ globalPaperMode: false, maxOpenPositions: 5 });
    expect(auditRepo.getAll(db).some((a) => a.reason === "paper_flip_rejected:live_exposure")).toBe(true);
  });

  it("refused while a LIVE intent is unresolved, even with no active position", async () => {
    unresolvedIntent("unknown");
    expect((await put({ globalPaperMode: true })).status).toBe(409);
  });

  it("a paper position does not block it; other settings still save when the flag is unchanged", async () => {
    positionsRepo.insertPending(db, { symbol: "RELIANCE", qty: 10, product: "MIS", entryOrderId: "paper-1", slPct: 1, targetPct: 2, mode: "paper" });
    expect((await put({ globalPaperMode: true })).status).toBe(200);
    livePending("SBIN");
    expect((await put({ globalPaperMode: true, maxOpenPositions: 7 })).status).toBe(200); // no flip requested
    expect(settingsRepo.get(db).maxOpenPositions).toBe(7);
  });
});

describe("per-symbol mode change guard", () => {
  it("refused while the symbol has an unresolved live intent", async () => {
    unresolvedIntent("intent");
    const res = await setMode("RELIANCE", "paper");
    expect(res.status).toBe(409);
    expect(((await res.json()) as { reason: string }).reason).toBe("unresolved_order");
  });
});
