// R3a review — an ENTRY rejected at the gateway for its token (HTTP 401, AG8001/AG8002/AG8003 —
// definitive: it never reached the exchange) is RE-QUEUED once (AUTH_REQUEUE_ENTRY, default on):
// in one transaction the position stays 'failed' and the same inbox row returns to 'received'
// (held 'session_reminting', auth_requeued=1) with an audit row + a P2. The worker re-decides it from
// scratch (fresh inputs, a new reservation / position / ordertag); staleness is still measured from
// the ORIGINAL receipt. AB1010/AB1011, ambiguous outcomes and a second rejection are not re-queued.

import { describe, it, expect, beforeEach, afterEach } from "bun:test";
import type { Database } from "bun:sqlite";
import { openDb } from "../../src/store/db.ts";
import { MockBroker } from "../../src/broker/mock.ts";
import { BrokerError } from "../../src/broker/smartApiRest.ts";
import type { OrderSpec, PlacedOrder } from "../../src/broker/types.ts";
import { createApp, type AppDeps } from "../../src/server/webhook.ts";
import { angelSessionRepo, auditRepo, dayStateRepo, inboxRepo, symbolsRepo } from "../../src/store/repositories.ts";
import { checkInbox } from "../helpers/invariants.ts";

const SECRET = "shared-secret";
const T0 = Date.parse("2026-05-25T04:30:00.000Z"); // Mon 10:00 IST
const TODAY = "2026-05-25";

class EntryFlaky extends MockBroker {
  failEntries: string[] = [];
  attempts = 0;
  override async placeOrder(spec: OrderSpec): Promise<PlacedOrder> {
    if (spec.purpose === "entry") {
      this.attempts += 1;
      const code = this.failEntries.shift();
      if (code) throw new BrokerError(code, code === "TIMEOUT" ? "timed out" : "Invalid Token");
    }
    return super.placeOrder(spec);
  }
}

let db: Database;
let broker: EntryFlaky;
let clock: number;
let app: ReturnType<typeof createApp>;

function build(inbox: AppDeps["inbox"] = {}): void {
  db.query(
    `INSERT INTO settings (id, kill_switch, max_open_positions, max_daily_loss, total_capital, trading_start, trading_end, webhook_secret, global_paper_mode, paper_total_capital)
     VALUES (1, 1, 5, 0, 1000000, '09:15', '15:15', ?, 0, 1000000)`,
  ).run(SECRET);
  symbolsRepo.upsert(db, { symbol: "S1", enabled: true, product: "MIS", qty: 10, slPct: 1, targetPct: 2, bandLowerPct: 0, bandUpperPct: 50 });
  dayStateRepo.ensureToday(db, TODAY);
  dayStateRepo.update(db, TODAY, { capitalConfirmed: true });
  angelSessionRepo.set(db, { jwtToken: "jwt", feedToken: "feed", generatedAt: new Date(T0).toISOString() });
  broker.setLtp("S1", 2500);
  app = createApp({
    broker,
    db,
    now: () => new Date(clock),
    auth: { password: "p", sessionSecret: "s".repeat(32) },
    // The drills' unknown-lookup must not sleep for real.
    inbox: { holdRetryMs: 15, maxAlertAgeS: 60, authRequeueEntry: true, ...inbox },
  });
}
const post = () =>
  app.fetch(new Request("http://localhost/webhook", { method: "POST", body: JSON.stringify({ secret: SECRET, symbol: "S1", price: 2500, barTime: "b1", action: "BUY" }) }));
const entries = () => broker.getOrders().filter((o) => o.purpose === "entry");
const row = () => inboxRepo.recent(db, 1)[0]!;
const positions = () => db.query<{ id: number; status: string; inbox_id: number }, []>("SELECT id, status, inbox_id FROM positions ORDER BY id").all();
const requeued = () => db.query<{ n: number }, []>("SELECT auth_requeued AS n FROM alert_inbox").get()!.n;

beforeEach(() => {
  db = openDb(":memory:");
  broker = new EntryFlaky();
  clock = T0;
});
afterEach(async () => {
  await app?.worker.stop(2000);
  db.close();
});

describe("auth re-queue of an entry rejected for its token", () => {
  for (const code of ["AG8001", "AG8002", "AG8003", "HTTP_401"]) {
    it(`${code} on the entry → re-queued once → re-decided and placed ONCE (a new position + ordertag)`, async () => {
      build();
      broker.failEntries = [code];
      await post();
      await Bun.sleep(80);
      await app.worker.idle();
      expect(entries().length).toBe(1);
      expect(broker.attempts).toBe(2);
      const ps = positions();
      expect(ps.map((p) => p.status)).toEqual(["failed", "pending"]);
      expect(ps.every((p) => p.inbox_id === row().id)).toBe(true);
      expect(row().state).toBe("done");
      expect(row().decision).toBe("PLACE");
      expect(requeued()).toBe(1);
      const reasons = auditRepo.getAll(db).map((r) => r.reason);
      expect(reasons).toContain("entry_auth_requeued");
      expect(reasons).toContain("alert:P2:entry_auth_requeued");
      const tags = db.query<{ ordertag: string }, []>("SELECT ordertag FROM orders WHERE role = 'E' ORDER BY id").all().map((r) => r.ordertag);
      expect(new Set(tags).size).toBe(2);
      expect(checkInbox(db, new Date(clock), 60)).toEqual([]);
    });
  }

  it("rejected AGAIN after the re-queue → place_failed (once only)", async () => {
    build();
    broker.failEntries = ["AG8001", "AG8001"];
    await post();
    await Bun.sleep(80);
    await app.worker.idle();
    expect(entries().length).toBe(0);
    expect(row().state).toBe("failed");
    expect(row().reason).toBe("place_failed");
    expect(broker.attempts).toBe(2);
  });

  for (const code of ["AB1010", "AB1011", "AB4008"]) {
    it(`${code} is not re-queued (place_failed)`, async () => {
      build();
      broker.failEntries = [code];
      await post();
      await app.worker.idle();
      expect(row().state).toBe("failed");
      expect(requeued()).toBe(0);
      expect(broker.attempts).toBe(1);
    });
  }

  it("AUTH_REQUEUE_ENTRY off → place_failed", async () => {
    build({ authRequeueEntry: false });
    broker.failEntries = ["AG8001"];
    await post();
    await app.worker.idle();
    expect(row().state).toBe("failed");
    expect(broker.attempts).toBe(1);
  });

  it("staleness is measured from the ORIGINAL receipt: a re-queued row past MAX_ALERT_AGE_S ends stale", async () => {
    build();
    await app.worker.stop(1000);
    broker.failEntries = ["AG8001"];
    // Ready for the first attempt; after the rejection the re-mint "never lands" (held).
    app = createApp({
      broker,
      db,
      now: () => new Date(clock),
      auth: { password: "p", sessionSecret: "s".repeat(32) },
      inbox: { holdRetryMs: 15, maxAlertAgeS: 60, authRequeueEntry: true },
      ensureLiveEntriesReady: async () => (broker.attempts === 0 ? { ready: true } : { ready: false, reason: "session_reminting" }),
    });
    await post();
    await Bun.sleep(80);
    expect(row().state).toBe("received");
    expect(row().heldReason).toBe("session_reminting");
    clock += 61_000;
    await Bun.sleep(80);
    await app.worker.idle();
    expect(row().state).toBe("stale");
    expect(entries().length).toBe(0);
  });
});
