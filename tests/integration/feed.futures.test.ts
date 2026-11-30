// Wave 2 F3 — the trading feed for futures, end to end over a hermetic mock Angel WebSocket.
// Written BEFORE the implementation.
//
//   • bootstrap.feedSubscriptions: an open / pending NFO position is subscribed by its stored
//     contract with the key label "NFO:<token>" on exchangeType 2 (equity rows unchanged).
//   • The FeedManager re-subscribes the diff when a futures position opens (pollSubscriptions).
//   • A tick on exchangeType 2 reaches the PaperBroker under the key label and fills the NFO paper
//     order; the SAME token number on exchangeType 1 does not (tokens are unique per exchange only).

import { describe, it, expect, afterEach } from "bun:test";
import { openDb } from "../../src/store/db.ts";
import { feedSubscriptions } from "../../src/bootstrap.ts";
import { FeedManager } from "../../src/broker/feedManager.ts";
import { PaperBroker } from "../../src/broker/paper.ts";
import { CURRENT_ORDER_POLICY } from "../../src/execution/orderPolicy.ts";
import { positionsRepo, symbolsRepo } from "../../src/store/repositories.ts";
import type { OrderUpdate } from "../../src/broker/types.ts";
import { MockAngelWs, waitFor } from "../helpers/mockAngelWs.ts";
import { NIFTY_DEC, nfoResolver, refOf } from "../helpers/nfo.ts";

let ws: MockAngelWs | undefined;
let fm: FeedManager | undefined;
afterEach(() => {
  fm?.stop();
  ws?.stop();
  fm = undefined;
  ws = undefined;
});

const resolver = nfoResolver();

function seedEq(db: ReturnType<typeof openDb>): void {
  symbolsRepo.upsert(db, { symbol: "RELIANCE", enabled: true, product: "MIS", qty: 10, slPct: 1, targetPct: 2, bandLowerPct: 1, bandUpperPct: 1 });
}

describe("F3 feed — held futures contracts", () => {
  it("feedSubscriptions: an open NFO position by its snapshot (key label, exchangeType 2); equity unchanged", () => {
    const db = openDb(":memory:");
    seedEq(db);
    positionsRepo.insertPending(db, { symbol: "NIFTY1!", qty: 65, product: "MIS", entryOrderId: null, slPct: 1, targetPct: 2, mode: "paper", instrument: NIFTY_DEC });
    expect(feedSubscriptions(db, resolver, new Date("2026-12-01T05:00:00Z"))).toEqual([
      { symbol: "RELIANCE", token: "2885", exchangeType: 1 },
      { symbol: "NFO:58875", token: "58875", exchangeType: 2 },
    ]);
  });

  it("a futures position opening mid-day is subscribed by the FeedManager poll; its exchangeType-2 tick fills the paper order, an exchangeType-1 tick with the same token does not", async () => {
    const db = openDb(":memory:");
    seedEq(db);
    ws = new MockAngelWs();
    const url = ws.start();
    let paper: PaperBroker | null = null;
    const updates: OrderUpdate[] = [];
    fm = new FeedManager({
      ltpUrl: url,
      apiKey: "k",
      clientCode: "C1",
      session: () => ({ jwtToken: "j", feedToken: "f", generatedAt: new Date().toISOString() }),
      subscriptions: () => feedSubscriptions(db, resolver, new Date("2026-12-01T05:00:00Z")),
      orderUpdateBroker: { emitOrderUpdate: () => {} },
      usePoller: true,
      watchdogIntervalMs: 0,
      subscriptionPollMs: 0,
      onLtpSource: (feed) => {
        paper = new PaperBroker({ db, ltpSource: feed, slippageTicksFor: () => 1, tickSizeFor: () => 0.05, now: () => new Date("2026-12-01T05:00:00Z"), contractFacts: (k) => resolver.byKey(k) });
        paper.onOrderUpdate((u) => void updates.push(u));
      },
    });
    await fm.ensureLtp();
    await waitFor(() => ws!.subscriptionFrames().length >= 1);
    expect(ws.subscriptionFrames()[0]!.tokenList).toEqual([{ exchangeType: 1, tokens: ["2885"] }]);

    // The entry is reserved (pending row with its snapshot) → the next poll subscribes the contract.
    positionsRepo.insertPending(db, { symbol: "NIFTY1!", qty: 65, product: "MIS", entryOrderId: null, slPct: 1, targetPct: 2, mode: "paper", instrument: NIFTY_DEC });
    fm.pollSubscriptions();
    await waitFor(() => ws!.subscriptionFrames().length >= 2);
    expect(ws.subscriptionFrames()[1]).toEqual({ action: 1, tokenList: [{ exchangeType: 2, tokens: ["58875"] }] });

    // A resting BUY LIMIT below the market (so it is not marketable): fills AT its limit once crossed.
    const spec = { ...CURRENT_ORDER_POLICY.target({ symbol: "NIFTY1!", qty: 65, product: "MIS", kind: "FUT", positionSide: "SHORT", level: 25_600 }), purpose: "entry" as const, instrument: refOf(NIFTY_DEC) };
    const { orderId } = await paper!.placeOrder(spec);
    ws.emitLtp("58875", 25_590_00, 1); // the same token number on NSE cash: not our contract
    await Bun.sleep(30);
    expect(updates).toHaveLength(0);
    ws.emitLtp("58875", 25_590_00, 2);
    await waitFor(() => updates.length === 1, 2000, "the NFO fill");
    expect(updates[0]).toMatchObject({ orderId, status: "FILLED", avgPrice: 25_600 });
    expect(fm.ltpFeed()!.getLtp("NFO:58875")).toBe(25_590);
  });
});

describe("F3 review LOW-10 — feed-plan problems are logged, one P2 each", () => {
  it("an unresolvable FUT symbol is reported once (P2 feed_subscription_problem), not on every 5 s poll", () => {
    const db = openDb(":memory:");
    const futures = [{ symbol: "X1!", underlying: "NOPE", bandRef: "traded" as const }];
    for (let i = 0; i < 3; i++) feedSubscriptions(db, resolver, new Date("2026-12-01T05:00:00Z"), { futures });
    const rows = db.query<{ reason: string; payload: string }, []>("SELECT reason, payload FROM audit_log WHERE reason LIKE 'alert:P2:feed_subscription_problem%'").all();
    expect(rows).toHaveLength(1);
    expect(rows[0]!.payload).toMatch(/NOPE/);
  });
});
