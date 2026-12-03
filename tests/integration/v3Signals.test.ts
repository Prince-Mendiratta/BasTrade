// Trading rules v3 — GO LONG / GO SHORT / EXIT with reversal, end to end through the webhook, the
// alert worker and the order manager (docs/specs/trading-decisions-v3-signals.md). Written BEFORE the
// implementation (TDD: red → green).
//
// HERMETIC: in-process createApp + MockBroker (or PaperBroker) + in-memory sqlite. No network.
//
//   EXIT      → the existing cancel-proven → flatten path (role Q, the exit-capacity guard): the stop
//               (and target) are PROVEN cancelled first, then ONE flatten of the held qty; its fill
//               books exit_reason 'signal_exit' (no lockout). A v3 position has a 30-point stop and NO
//               target.
//   REVERSE   → phase 1 the same close ('reversal'); phase 2 — only once the close is CONFIRMED booked —
//               the same alert is decided again (now flat, the full gauntlet) and the new side opens,
//               protected at once. A close that fails: no new side, the stop kept / re-armed, P1
//               reverse_close_failed.
//   Guards    → exit_strategy_mismatch, exit_older_than_position, position_pending (held), a late EXIT
//               is honoured past MAX_ALERT_AGE_S, a stop that filled first makes the EXIT a no-op, a
//               delayed-data ({{exchange}} *_DLY) alert is refused with P1 delayed_data_alert.

import { describe, it, expect, beforeEach, afterEach } from "bun:test";
import type { Database } from "bun:sqlite";
import { openDb } from "../../src/store/db.ts";
import { MockBroker } from "../../src/broker/mock.ts";
import { PaperBroker } from "../../src/broker/paper.ts";
import { buildResolver } from "../../src/broker/instruments.ts";
import { BrokerError } from "../../src/broker/smartApiRest.ts";
import { createApp, type App } from "../../src/server/webhook.ts";
import { parseOrdertag } from "../../src/execution/ordertag.ts";
import {
  angelSessionRepo,
  auditRepo,
  dayStateRepo,
  inboxRepo,
  lockoutRepo,
  ordersRepo,
  positionsRepo,
  settingsRepo,
  symbolsRepo,
} from "../../src/store/repositories.ts";
import type { LtpSource } from "../../src/broker/types.ts";
import type { SymbolConfig } from "../../src/engine/types.ts";
import { settledFetch } from "../helpers/settle.ts";
import { checkMockExitQty } from "../../src/sim/invariants.ts";

const SECRET = "v3-secret";
const TODAY = "2026-05-23";
const ist = (hms: string) => new Date(`${TODAY}T${hms}+05:30`);
/** `{{time}}` of the bar that opened at IST hh:mm (TradingView sends the bar OPEN time, UTC). */
const bar = (hhmm: string) => ist(`${hhmm}:00`).toISOString().replace(".000Z", "Z");
const RESOLVER = buildResolver([
  { token: "2885", symbol: "RELIANCE-EQ", name: "RELIANCE", exch_seg: "NSE", tick_size: "5.000000", expiry: "", strike: "-1.000000", lotsize: "1", instrumenttype: "" },
  { token: "11536", symbol: "TCS-EQ", name: "TCS", exch_seg: "NSE", tick_size: "5.000000", expiry: "", strike: "-1.000000", lotsize: "1", instrumenttype: "" },
  { token: "1594", symbol: "INFY-EQ", name: "INFY", exch_seg: "NSE", tick_size: "5.000000", expiry: "", strike: "-1.000000", lotsize: "1", instrumenttype: "" },
]);

const V3: SymbolConfig = {
  symbol: "RELIANCE",
  enabled: true,
  product: "MIS",
  qty: 10,
  slPct: 1,
  targetPct: 2,
  bandLowerPct: 2,
  bandUpperPct: 2,
  allowLong: true,
  allowShort: true,
  signalMode: "v3_long_short_exit",
};

function seed(db: Database, over: { paper?: boolean } = {}): void {
  settingsRepo.ensureDefault(db);
  settingsRepo.update(db, {
    killSwitch: true,
    maxOpenPositions: 5,
    maxDailyLoss: 0,
    totalCapital: 1_000_000,
    paperTotalCapital: 1_000_000,
    tradingStart: "09:15",
    tradingEnd: "15:15",
    webhookSecret: SECRET,
    globalPaperMode: over.paper === true,
  });
  symbolsRepo.upsert(db, { ...V3, paperMode: over.paper === true });
  // TCS stays a v2 (entry-only) symbol.
  symbolsRepo.upsert(db, { ...V3, symbol: "TCS", signalMode: undefined, paperMode: over.paper === true });
  dayStateRepo.ensureToday(db, TODAY);
  dayStateRepo.update(db, TODAY, { capitalConfirmed: true });
  angelSessionRepo.set(db, { jwtToken: "jwt", feedToken: "feed", generatedAt: ist("08:45:00").toISOString() });
}

interface Row {
  id: number;
  status: string;
  side: string;
  exit_reason: string | null;
  pnl: number | null;
  sl_order_id: string | null;
  target_order_id: string | null;
  sl_price: number | null;
  eod_state: string | null;
}
const rows = (db: Database): Row[] =>
  db.query<Row, []>("SELECT id, status, side, exit_reason, pnl, sl_order_id, target_order_id, sl_price, eod_state FROM positions WHERE status != 'failed' ORDER BY id").all();
const p1s = (db: Database): string[] => auditRepo.getAll(db).filter((r) => r.decision === "P1").map((r) => r.reason ?? "");
const roleOf = (tag: string | undefined) => (tag ? parseOrdertag(tag)?.role : undefined);

type Alert = { decision: string | null; reason: string | null; inbox: string | null; held?: string; entryOrderId?: string };

describe("v3 signals — MockBroker", () => {
  let db: Database;
  let broker: MockBroker;
  let app: App;
  let fetch: (req: Request) => Promise<Response>;
  let clock: Date;
  /** Review L4 — the broker's net positions: what the DB holds open, unless the trader went flat by hand. */
  let brokerFlat = false;

  function makeApp(inbox: { holdRetryMs: number; reverseSettleMs?: number } = { holdRetryMs: 10 }): void {
    app = createApp({ broker, db, now: () => clock, instruments: RESOLVER, auth: { password: "pw", sessionSecret: "s".repeat(32) }, inbox });
    fetch = settledFetch(app, db);
  }

  beforeEach(() => {
    db = openDb(":memory:");
    seed(db);
    broker = new MockBroker();
    broker.setLtp("RELIANCE", 2500);
    broker.setLtp("TCS", 3000);
    brokerFlat = false;
    broker.listOpenPositions = async () =>
      brokerFlat
        ? []
        : positionsRepo
            .getActive(db)
            .filter((p) => p.pending !== true)
            .map((p) => ({ symbol: p.symbol, qty: p.qty, product: p.product, ...(p.side === "SHORT" ? { side: "SHORT" as const } : {}) }));
    clock = ist("10:00:00");
    makeApp();
  });
  afterEach(async () => {
    await app.worker.stop(1000);
    db.close();
  });

  async function alert(body: Record<string, unknown>): Promise<Alert> {
    const res = await fetch(
      new Request("http://localhost/webhook", {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ secret: SECRET, symbol: "RELIANCE", price: 2500, strategyId: "kk-v9", exchange: "NSE", ...body }),
      }),
    );
    expect(res.status).toBe(200);
    return (await res.json()) as Alert;
  }

  /** Let held rows retry (holdRetryMs 10) and the worker settle. */
  async function retry(): Promise<void> {
    await Bun.sleep(30);
    await app.worker.idle();
  }

  /** GO LONG at 10:00 (the 09:55 bar) and fill it at 2500: an open long with its stop. */
  async function openLong(): Promise<Row> {
    const r = await alert({ action: "BUY", barTime: bar("09:55") });
    expect(r.decision).toBe("PLACE");
    await broker.markFilled(r.entryOrderId!, 2500);
    const open = rows(db).find((x) => x.status === "open")!;
    expect(open).toBeDefined();
    return open;
  }

  const flattens = () => broker.getOrders().filter((o) => o.purpose === "flatten" && roleOf(o.ordertag) === "Q");

  it("a v3 entry has a 30-point stop at the broker and NO target", async () => {
    const pos = await openLong();
    const stop = broker.getOrders().find((o) => o.purpose === "stop")!;
    expect(stop.side).toBe("SELL");
    expect(stop.triggerPrice).toBe(2470);
    expect(broker.getOrders().some((o) => o.purpose === "target")).toBe(false);
    expect(pos).toMatchObject({ status: "open", target_order_id: null, sl_price: 2470 });
    // The engine's view of the row reads (no "corrupt row" throw on the missing target).
    expect(positionsRepo.getActive(db)).toHaveLength(1);
    // The supervisor's re-arm lever never invents a target for it.
    const r = await app.orderManager.rearm(pos.id, { stop: false, target: true });
    expect(r.rearmed).toBe(0);
    expect(broker.getOrders().some((o) => o.purpose === "target")).toBe(false);
  });

  it("long → EXIT: the stop is cancelled (proven), ONE flatten of the held qty; its fill books 'signal_exit', no lockout", async () => {
    const pos = await openLong();
    clock = ist("10:05:00");
    const r = await alert({ action: "EXIT", barTime: bar("10:00") });
    expect(r).toMatchObject({ decision: "EXIT", inbox: "done" });
    expect(broker.getOrders().find((o) => o.id === pos.sl_order_id)!.status).toBe("CANCELLED");
    const q = flattens();
    expect(q).toHaveLength(1);
    expect(q[0]).toMatchObject({ side: "SELL", qty: 10 });
    await broker.markFilled(q[0]!.id, 2520);
    expect(rows(db)[0]).toMatchObject({ status: "closed", exit_reason: "signal_exit", pnl: 200 });
    expect(lockoutRepo.listSymbols(db, TODAY)).toEqual([]);
    expect(checkMockExitQty(db, broker)).toEqual([]);
    // A target-free exit may re-enter.
    clock = ist("10:10:00");
    expect((await alert({ action: "BUY", barTime: bar("10:05") })).decision).toBe("PLACE");
  });

  it("short → EXIT closes the short (BUY flatten)", async () => {
    const r = await alert({ action: "SELL", barTime: bar("09:55") });
    await broker.markFilled(r.entryOrderId!, 2500);
    expect(broker.getOrders().find((o) => o.purpose === "stop")!.triggerPrice).toBe(2530);
    clock = ist("10:05:00");
    expect((await alert({ action: "EXIT", barTime: bar("10:00") })).decision).toBe("EXIT");
    const q = flattens();
    expect(q[0]).toMatchObject({ side: "BUY", qty: 10 });
    await broker.markFilled(q[0]!.id, 2480);
    expect(rows(db)[0]).toMatchObject({ status: "closed", side: "SHORT", exit_reason: "signal_exit", pnl: 200 });
  });

  it("long → GO SHORT: the long is closed FIRST; the short entry is sent only after the close is booked", async () => {
    const long = await openLong();
    clock = ist("10:05:00");
    const r = await alert({ action: "SELL", barTime: bar("10:00") });
    // Phase 1: the close is working; the alert waits for it (no short entry at the broker yet).
    expect(r).toMatchObject({ inbox: "received", held: "reverse_closing" });
    const q = flattens();
    expect(q).toHaveLength(1);
    expect(broker.getOrders().filter((o) => o.purpose === "entry" && o.side === "SELL")).toHaveLength(0);
    // Phase 2: the close fills → booked 'reversal' → the same alert opens the short at once.
    await broker.markFilled(q[0]!.id, 2490);
    await app.worker.idle();
    expect(rows(db).find((x) => x.id === long.id)).toMatchObject({ status: "closed", exit_reason: "reversal", pnl: -100 });
    const shortEntry = broker.getOrders().find((o) => o.purpose === "entry" && o.side === "SELL")!;
    expect(shortEntry).toBeDefined();
    const row = inboxRepo.recent(db, 1)[0]!;
    expect(row).toMatchObject({ state: "done", decision: "PLACE", entryOrderId: shortEntry.id });
    // The new leg is protected right after its fill (never naked).
    await broker.markFilled(shortEntry.id, 2490);
    const short = rows(db).find((x) => x.status === "open")!;
    expect(short).toMatchObject({ side: "SHORT", sl_price: 2520 });
    expect(broker.getOrders().find((o) => o.id === short.sl_order_id)).toMatchObject({ side: "BUY", status: "OPEN" });
    expect(rows(db).filter((x) => x.status === "open")).toHaveLength(1);
    expect(checkMockExitQty(db, broker)).toEqual([]);
  });

  it("short → GO LONG mirrors it", async () => {
    const r0 = await alert({ action: "SELL", barTime: bar("09:55") });
    await broker.markFilled(r0.entryOrderId!, 2500);
    clock = ist("10:05:00");
    expect((await alert({ action: "BUY", barTime: bar("10:00") })).held).toBe("reverse_closing");
    const q = flattens();
    expect(q[0]).toMatchObject({ side: "BUY" });
    await broker.markFilled(q[0]!.id, 2510);
    await app.worker.idle();
    expect(broker.getOrders().filter((o) => o.purpose === "entry" && o.side === "BUY")).toHaveLength(1);
  });

  it("a reversal whose close is REJECTED: no new side, the stop is re-armed, P1 reverse_close_failed", async () => {
    await openLong();
    clock = ist("10:05:00");
    broker.failNextFlatten(new BrokerError("AB4008", "RMS: rejected"));
    const r = await alert({ action: "SELL", barTime: bar("10:00") });
    expect(r).toMatchObject({ decision: "SKIP", reason: "reverse_close_failed", inbox: "done" });
    expect(broker.getOrders().filter((o) => o.purpose === "entry" && o.side === "SELL")).toHaveLength(0);
    const open = rows(db).find((x) => x.status === "open")!;
    expect(open).toMatchObject({ side: "LONG", eod_state: null });
    expect(broker.getOrders().find((o) => o.id === open.sl_order_id)!.status).toBe("OPEN");
    expect(p1s(db)).toContain("alert:P1:reverse_close_failed");
  });

  it("a reversal close accepted, then rejected by the exchange: the stop is re-armed at once, P1, no new side", async () => {
    await openLong();
    clock = ist("10:05:00");
    expect((await alert({ action: "SELL", barTime: bar("10:00") })).held).toBe("reverse_closing");
    const q = flattens()[0]!;
    broker.setOrderStatus(q.id, "REJECTED");
    await broker.emitOrderUpdate({ orderId: q.id, status: "REJECTED", ...(q.ordertag ? { ordertag: q.ordertag } : {}) });
    await retry();
    const row = inboxRepo.recent(db, 1)[0]!;
    expect(row).toMatchObject({ state: "done", decision: "SKIP", reason: "reverse_close_failed" });
    const open = rows(db).find((x) => x.status === "open")!;
    expect(broker.getOrders().find((o) => o.id === open.sl_order_id)!.status).toBe("OPEN");
    expect(broker.getOrders().filter((o) => o.purpose === "entry" && o.side === "SELL")).toHaveLength(0);
    expect(p1s(db)).toContain("alert:P1:reverse_close_failed");
  });

  it("the 30-point stop fills first: a later EXIT finds it flat (exit_no_position); a later GO SHORT is locked out", async () => {
    const pos = await openLong();
    await broker.markFilled(pos.sl_order_id!, 2470);
    expect(rows(db)[0]).toMatchObject({ status: "closed", exit_reason: "stop_loss" });
    expect(lockoutRepo.listSymbols(db, TODAY)).toEqual(["RELIANCE"]);
    clock = ist("10:05:00");
    expect(await alert({ action: "EXIT", barTime: bar("10:00") })).toMatchObject({ decision: "SKIP", reason: "exit_no_position" });
    expect(flattens()).toHaveLength(0);
    expect(await alert({ action: "SELL", barTime: bar("10:00") })).toMatchObject({ decision: "SKIP", reason: "stopped_out_today" });
  });

  it("the stop fills WHILE the reversal close is cancelling it: booked stop_loss, no flatten, no new side (lockout)", async () => {
    const pos = await openLong();
    clock = ist("10:05:00");
    // The broker shows the stop executed when the cancel is read back.
    broker.fillSilently(pos.sl_order_id!, 2468);
    const r = await alert({ action: "SELL", barTime: bar("10:00") });
    expect(r).toMatchObject({ decision: "SKIP", reason: "stopped_out_today" });
    expect(rows(db)[0]).toMatchObject({ status: "closed", exit_reason: "stop_loss" });
    expect(flattens()).toHaveLength(0);
  });

  it("an EXIT from another strategyId is skipped and the position is untouched", async () => {
    const pos = await openLong();
    clock = ist("10:05:00");
    expect(await alert({ action: "EXIT", barTime: bar("10:00"), strategyId: "other-ind" })).toMatchObject({ decision: "SKIP", reason: "exit_strategy_mismatch" });
    expect(await alert({ action: "SELL", barTime: bar("10:00"), strategyId: "other-ind" })).toMatchObject({ decision: "SKIP", reason: "exit_strategy_mismatch" });
    expect(rows(db)[0]).toMatchObject({ id: pos.id, status: "open" });
    expect(broker.getOrders().find((o) => o.id === pos.sl_order_id)!.status).toBe("OPEN");
  });

  it("a LATE EXIT (fired 10 min ago) is still honoured; a late reversal stays stale (no order)", async () => {
    await openLong();
    clock = ist("10:20:00");
    const late = await alert({ action: "EXIT", barTime: bar("10:05"), firedAt: ist("10:10:00").toISOString() });
    expect(late.decision).toBe("EXIT");
    expect(flattens()).toHaveLength(1);
    await broker.markFilled(flattens()[0]!.id, 2500);
    const r0 = await alert({ action: "BUY", barTime: bar("10:15") });
    await broker.markFilled(r0.entryOrderId!, 2500);
    const stale = await alert({ action: "SELL", barTime: bar("10:05"), firedAt: ist("10:10:00").toISOString() });
    expect(stale).toMatchObject({ decision: "SKIP", reason: "stale" });
  });

  it("same bar, GO SHORT first then EXIT (opposite signal): the reversal runs; the EXIT never closes the new short", async () => {
    await openLong();
    clock = ist("10:05:00");
    expect((await alert({ action: "SELL", barTime: bar("10:00") })).held).toBe("reverse_closing");
    // The EXIT waits behind the reversal (same symbol, arrival order)…
    const exit = (await alert({ action: "EXIT", barTime: bar("10:00") })) as Alert & { id: number };
    expect(exit.inbox).toBe("received");
    // …the close fills, the short is sent, and only then is the EXIT decided: refused.
    await broker.markFilled(flattens()[0]!.id, 2490);
    await app.worker.idle();
    expect(inboxRepo.get(db, exit.id)).toMatchObject({ state: "done", decision: "SKIP", reason: "exit_older_than_position" });
    const short = rows(db).find((x) => x.status !== "closed")!;
    expect(short).toMatchObject({ side: "SHORT", status: "pending" });
    expect(flattens()).toHaveLength(1);
  });

  it("same bar, EXIT first then GO SHORT: the EXIT closes the long, then the short opens", async () => {
    const long = await openLong();
    clock = ist("10:05:00");
    expect((await alert({ action: "EXIT", barTime: bar("10:00") })).decision).toBe("EXIT");
    // The GO SHORT finds the EXIT's close already executed in the book (MockBroker fills a flatten
    // at once): the reversal's close round books it — no second close — and the short opens.
    const sell = await alert({ action: "SELL", barTime: bar("10:00") });
    expect(sell.decision).toBe("PLACE");
    expect(flattens()).toHaveLength(1);
    expect(rows(db).find((x) => x.id === long.id)).toMatchObject({ status: "closed", exit_reason: "signal_exit" });
    expect(broker.getOrders().filter((o) => o.purpose === "entry" && o.side === "SELL")).toHaveLength(1);
  });

  it("a strategy's same-bar EXIT (intrabar stop, fired minutes after the entry's alert) closes the position", async () => {
    clock = ist("10:05:00");
    const r0 = await alert({ action: "BUY", barTime: bar("10:05"), firedAt: ist("10:05:00").toISOString() });
    expect(r0.decision).toBe("PLACE");
    await broker.markFilled(r0.entryOrderId!, 2500);
    // The EXIT carries the entry's {{time}} but fired 3 minutes later (the indicator's same-bar pair,
    // ~1 s apart, stays refused: the engine unit tests).
    clock = ist("10:08:00");
    const exit = await alert({ action: "EXIT", barTime: bar("10:05"), firedAt: ist("10:08:00").toISOString() });
    expect(exit).toMatchObject({ decision: "EXIT", inbox: "done" });
    const q = flattens();
    expect(q).toHaveLength(1);
    await broker.markFilled(q[0]!.id, 2470);
    expect(rows(db)[0]).toMatchObject({ status: "closed", exit_reason: "signal_exit" });
  });

  it("a late EXIT never closes a position opened by a later bar (exit_older_than_position)", async () => {
    clock = ist("10:20:00");
    const r0 = await alert({ action: "BUY", barTime: bar("10:15") });
    await broker.markFilled(r0.entryOrderId!, 2500);
    const late = await alert({ action: "EXIT", barTime: bar("10:05"), firedAt: ist("10:10:00").toISOString() });
    expect(late).toMatchObject({ decision: "SKIP", reason: "exit_older_than_position" });
    expect(rows(db)[0]!.status).toBe("open");
  });

  it("a duplicate EXIT is a duplicate; a second EXIT (next bar) after the close is a no-op", async () => {
    await openLong();
    clock = ist("10:05:00");
    const body = { action: "EXIT", barTime: bar("10:00") };
    expect((await alert(body)).decision).toBe("EXIT");
    const dup = await fetch(new Request("http://localhost/webhook", { method: "POST", body: JSON.stringify({ secret: SECRET, symbol: "RELIANCE", price: 2500, strategyId: "kk-v9", ...body }) }));
    expect(await dup.json()).toMatchObject({ duplicate: true, reason: "duplicate" });
    expect(flattens()).toHaveLength(1);
    await broker.markFilled(flattens()[0]!.id, 2500);
    clock = ist("10:10:00");
    expect(await alert({ action: "EXIT", barTime: bar("10:05") })).toMatchObject({ decision: "SKIP", reason: "exit_no_position" });
    expect(flattens()).toHaveLength(1);
  });

  it("a duplicate reversal opens the new side once", async () => {
    await openLong();
    clock = ist("10:05:00");
    const body = { action: "SELL", barTime: bar("10:00") };
    expect((await alert(body)).held).toBe("reverse_closing");
    expect((await alert(body)).reason).toBe("duplicate");
    await broker.markFilled(flattens()[0]!.id, 2490);
    await app.worker.idle();
    // A second GO SHORT on the next bar finds the short already open.
    clock = ist("10:10:00");
    expect(await alert({ action: "SELL", barTime: bar("10:05") })).toMatchObject({ decision: "SKIP", reason: "position_exists" });
    expect(broker.getOrders().filter((o) => o.purpose === "entry" && o.side === "SELL")).toHaveLength(1);
    expect(flattens()).toHaveLength(1);
  });

  // ── After the order-types batch: an entry may still be a WORKING LIMIT when the EXIT / reversal comes ──

  it("an EXIT against a still-working (unfilled) LIMIT entry CANCELS it: closed 'unfilled', no close order, EXIT done entry_cancelled", async () => {
    const r0 = await alert({ action: "BUY", barTime: bar("09:55") });
    clock = ist("10:05:00");
    const r = await alert({ action: "EXIT", barTime: bar("10:00") });
    expect(r).toMatchObject({ decision: "EXIT", reason: "entry_cancelled", inbox: "done" });
    expect(broker.getOrders().find((o) => o.id === r0.entryOrderId)!.status).toBe("CANCELLED");
    expect(rows(db)[0]).toMatchObject({ status: "closed", exit_reason: "unfilled" });
    expect(flattens()).toHaveLength(0);
    expect(broker.getOrders().some((o) => o.purpose === "stop")).toBe(false);
  });

  it("a GO SHORT against a still-working long LIMIT entry cancels it, then opens the short", async () => {
    const r0 = await alert({ action: "BUY", barTime: bar("09:55") });
    clock = ist("10:05:00");
    expect((await alert({ action: "SELL", barTime: bar("10:00") })).decision).toBe("PLACE");
    expect(broker.getOrders().find((o) => o.id === r0.entryOrderId)!.status).toBe("CANCELLED");
    expect(rows(db)[0]).toMatchObject({ status: "closed", exit_reason: "unfilled" });
    expect(broker.getOrders().filter((o) => o.purpose === "entry" && o.side === "SELL")).toHaveLength(1);
  });

  it("an EXIT against a PART-filled working entry cancels the rest, protects what filled, then closes exactly that", async () => {
    const r0 = await alert({ action: "BUY", barTime: bar("09:55") });
    broker.fillSilently(r0.entryOrderId!, 2500, 4); // 4 of 10 executed, the rest still working
    clock = ist("10:05:00");
    expect((await alert({ action: "EXIT", barTime: bar("10:00") })).decision).toBe("EXIT");
    expect(broker.getOrders().find((o) => o.id === r0.entryOrderId)!.status).toBe("CANCELLED");
    const q = flattens();
    expect(q).toHaveLength(1);
    expect(q[0]!.qty).toBe(4);
    await broker.markFilled(q[0]!.id, 2500);
    expect(rows(db)[0]).toMatchObject({ status: "closed", exit_reason: "signal_exit" });
    expect(checkMockExitQty(db, broker)).toEqual([]);
  });

  it("an EXIT whose cancel of the working entry is not proven: P1 exit_close_failed, nothing else sent", async () => {
    const r0 = await alert({ action: "BUY", barTime: bar("09:55") });
    clock = ist("10:05:00");
    broker.hideNextOrderBookReads(10); // the cancel's read-back proves nothing
    const r = await alert({ action: "EXIT", barTime: bar("10:00") });
    expect(r).toMatchObject({ decision: "EXIT", reason: "exit_close_failed" });
    expect(p1s(db)).toContain("alert:P1:exit_close_failed");
    expect(flattens()).toHaveLength(0);
    void r0;
  });

  it("an EXIT on a v2 (entry-only) symbol is exit_not_enabled; a v2 opposite alert is still position_exists", async () => {
    const r0 = await alert({ symbol: "TCS", price: 3000, action: "BUY", barTime: bar("09:55") });
    await broker.markFilled(r0.entryOrderId!, 3000);
    clock = ist("10:05:00");
    expect(await alert({ symbol: "TCS", price: 3000, action: "EXIT", barTime: bar("10:00") })).toMatchObject({ decision: "SKIP", reason: "exit_not_enabled" });
    expect(await alert({ symbol: "TCS", price: 3000, action: "SELL", barTime: bar("10:00") })).toMatchObject({ decision: "SKIP", reason: "position_exists" });
    // v2 keeps its % stop and its target.
    expect(broker.getOrders().filter((o) => o.symbol === "TCS" && (o.purpose === "stop" || o.purpose === "target"))).toHaveLength(2);
  });

  it("a delayed-data alert ({{exchange}} NSE_DLY) is refused: SKIP delayed_data_alert + P1, no order", async () => {
    const r = await alert({ action: "BUY", barTime: bar("09:55"), exchange: "NSE_DLY" });
    expect(r).toMatchObject({ decision: "SKIP", reason: "delayed_data_alert" });
    expect(broker.getOrders()).toHaveLength(0);
    expect(p1s(db)).toContain("alert:P1:delayed_data_alert");
    expect(inboxRepo.recent(db, 1)[0]!.exchange).toBe("NSE_DLY");
  });

  it("unknown extra fields (sl, reason, interval) are accepted and ignored; `action` is case-insensitive", async () => {
    const r = await alert({ action: "buy", barTime: bar("09:55"), sl: 2470, reason: "breakout", interval: "5" });
    expect(r.decision).toBe("PLACE");
    await broker.markFilled(r.entryOrderId!, 2500);
    clock = ist("10:05:00");
    expect((await alert({ action: " exit ", barTime: bar("10:00") })).decision).toBe("EXIT");
  });

  // ── Review HIGH-1 — a close the exchange ends WITHOUT filling, after acking it ──────────────────

  /** The close order as the exchange still WORKING it (MockBroker books a flatten filled at once). */
  function working(q: { id: string }): void {
    broker.setOrderStatus(q.id, "OPEN");
  }
  async function rejectAtExchange(q: { id: string; ordertag?: string }): Promise<void> {
    broker.setOrderStatus(q.id, "REJECTED");
    await broker.emitOrderUpdate({ orderId: q.id, status: "REJECTED", ...(q.ordertag ? { ordertag: q.ordertag } : {}) });
  }

  it("HIGH-1: an EXIT whose close is acked then REJECTED: the stop is re-armed AT ONCE, P1 exit_close_failed, never naked", async () => {
    await openLong();
    clock = ist("10:05:00");
    expect((await alert({ action: "EXIT", barTime: bar("10:00") })).decision).toBe("EXIT");
    const q = flattens()[0]!;
    working(q);
    expect(rows(db)[0]).toMatchObject({ status: "open", sl_order_id: null, eod_state: "squaring" });
    await rejectAtExchange(q);
    const open = rows(db)[0]!;
    expect(open).toMatchObject({ status: "open", eod_state: null });
    expect(broker.getOrders().find((o) => o.id === open.sl_order_id)).toMatchObject({ purpose: "stop", status: "OPEN" });
    expect(p1s(db).filter((r) => r === "alert:P1:exit_close_failed")).toHaveLength(1);
    expect(checkMockExitQty(db, broker)).toEqual([]);
  });

  it("HIGH-1: the same when the supervisor (not a push) finds the close terminal unfilled", async () => {
    const pos = await openLong();
    clock = ist("10:05:00");
    await alert({ action: "EXIT", barTime: bar("10:00") });
    const q = flattens()[0]!;
    broker.setOrderStatus(q.id, "CANCELLED");
    const intent = ordersRepo.getByOrdertag(db, q.ordertag!)!;
    await app.orderManager.recordSquareOffFill(pos.id, intent.id, 0, null, true);
    const open = rows(db)[0]!;
    expect(broker.getOrders().find((o) => o.id === open.sl_order_id)).toMatchObject({ purpose: "stop", status: "OPEN" });
    expect(p1s(db)).toContain("alert:P1:exit_close_failed");
  });

  it("HIGH-1: a reversal is never stale-finished while its close works; acked then rejected → stop re-armed, ONE P1, no new side", async () => {
    await openLong();
    clock = ist("10:05:00");
    const r = (await alert({ action: "SELL", barTime: bar("10:00") })) as Alert & { id: number };
    expect(r.held).toBe("reverse_closing");
    const q = flattens()[0]!;
    working(q);
    clock = ist("10:07:00"); // past MAX_ALERT_AGE_S while the close still works
    await retry();
    expect(inboxRepo.get(db, r.id)).toMatchObject({ state: "received" });
    await rejectAtExchange(q);
    await retry();
    expect(inboxRepo.get(db, r.id)).toMatchObject({ state: "done", decision: "SKIP", reason: "reverse_close_failed" });
    const open = rows(db).find((x) => x.status === "open")!;
    expect(broker.getOrders().find((o) => o.id === open.sl_order_id)).toMatchObject({ status: "OPEN" });
    expect(p1s(db).filter((x) => x === "alert:P1:reverse_close_failed")).toHaveLength(1);
    expect(broker.getOrders().filter((o) => o.purpose === "entry" && o.side === "SELL")).toHaveLength(0);
  });

  it("MED-3: a reversal whose close FILL push was missed is booked from the order book by the hold loop; the new side opens", async () => {
    makeApp({ holdRetryMs: 10, reverseSettleMs: 20 });
    await openLong();
    clock = ist("10:05:00");
    // MockBroker books the flatten as executed in the book; no push is ever sent for it.
    expect((await alert({ action: "SELL", barTime: bar("10:00") })).held).toBe("reverse_closing");
    for (let i = 0; i < 10 && broker.getOrders().filter((o) => o.purpose === "entry" && o.side === "SELL").length === 0; i++) await retry();
    expect(rows(db)[0]).toMatchObject({ status: "closed", exit_reason: "reversal" });
    expect(broker.getOrders().filter((o) => o.purpose === "entry" && o.side === "SELL")).toHaveLength(1);
  });

  // ── Review L4 (re-check HIGH) — the broker-holds check runs BEFORE any leg is touched ───────────────

  /** MockBroker's own positions book (not the DB-derived stand-in of beforeEach). */
  const realPositions = () => {
    broker.listOpenPositions = MockBroker.prototype.listOpenPositions.bind(broker);
  };

  it("L4: a truly flat account (closed by hand): no close sent, the legs left INTACT, P1 exit_broker_flat", async () => {
    const pos = await openLong();
    realPositions();
    broker.setNetPositions([]); // a readable, empty book: Angel shows nothing held
    clock = ist("10:05:00");
    expect(await alert({ action: "EXIT", barTime: bar("10:00") })).toMatchObject({ decision: "SKIP", reason: "exit_broker_flat" });
    expect(flattens()).toHaveLength(0);
    expect(broker.getOrders().find((o) => o.id === pos.sl_order_id)!.status).toBe("OPEN");
    expect(rows(db)[0]).toMatchObject({ status: "open", sl_order_id: pos.sl_order_id, eod_state: null });
    expect(p1s(db)).toContain("alert:P1:exit_broker_flat");
  });

  it("L4: one data:null positions read is UNKNOWN, never flat — the normal close runs", async () => {
    await openLong();
    realPositions();
    broker.setNetPositions([{ symbol: "RELIANCE", qty: 10, product: "MIS" }]);
    broker.nullNextPositionReads(1);
    clock = ist("10:05:00");
    expect((await alert({ action: "EXIT", barTime: bar("10:00") })).decision).toBe("EXIT");
    expect(flattens()).toHaveLength(1);
    expect(p1s(db)).not.toContain("alert:P1:exit_broker_flat");
  });

  it("L4: a carried CNC long (not in the day's positions, only in holdings) is held — the EXIT closes it", async () => {
    symbolsRepo.upsert(db, { ...V3, symbol: "INFY", product: "CNC", allowShort: false });
    broker.setLtp("INFY", 1500);
    const r0 = await alert({ symbol: "INFY", price: 1500, action: "BUY", barTime: bar("09:55") });
    await broker.markFilled(r0.entryOrderId!, 1500);
    realPositions();
    broker.setNetPositions([]); // bought on an earlier day: not in today's position book
    broker.setHoldings([{ symbol: "INFY", qty: 10, product: "CNC" }]);
    clock = ist("10:05:00");
    expect((await alert({ symbol: "INFY", price: 1500, action: "EXIT", barTime: bar("10:00") })).decision).toBe("EXIT");
    expect(flattens()).toHaveLength(1);
    expect(p1s(db)).not.toContain("alert:P1:exit_broker_flat");
  });

  it("_DLY: a delayed-chart EXIT still closes (P2 delayed_data_exit); a delayed reversal closes, then refuses the new side", async () => {
    await openLong();
    clock = ist("10:05:00");
    expect((await alert({ action: "EXIT", barTime: bar("10:00"), exchange: "NSE_DLY" })).decision).toBe("EXIT");
    expect(auditRepo.getAll(db).some((r) => r.reason === "alert:P2:delayed_data_exit")).toBe(true);
    await broker.markFilled(flattens()[0]!.id, 2500);
    expect(rows(db)[0]).toMatchObject({ status: "closed", exit_reason: "signal_exit" });
    clock = ist("10:10:00");
    const r0 = await alert({ action: "BUY", barTime: bar("10:05") });
    await broker.markFilled(r0.entryOrderId!, 2500);
    clock = ist("10:15:00");
    const r = (await alert({ action: "SELL", barTime: bar("10:10"), exchange: "NSE_DLY" })) as Alert & { id: number };
    await broker.markFilled(flattens()[1]!.id, 2500);
    await app.worker.idle();
    expect(inboxRepo.get(db, r.id)).toMatchObject({ state: "done", decision: "SKIP", reason: "delayed_data_alert" });
    expect(rows(db)[1]).toMatchObject({ status: "closed", exit_reason: "reversal" });
    expect(broker.getOrders().filter((o) => o.purpose === "entry" && o.side === "SELL")).toHaveLength(0);
  });

  it("L5: a malformed {{exchange}} is a 400 invalid_exchange (fail closed), nothing stored", async () => {
    for (const exchange of [123, "X".repeat(40), { a: 1 }]) {
      const res = await fetch(new Request("http://localhost/webhook", { method: "POST", body: JSON.stringify({ secret: SECRET, symbol: "RELIANCE", price: 2500, barTime: bar("09:55"), action: "BUY", exchange }) }));
      expect(res.status).toBe(400);
      expect(await res.json()).toMatchObject({ error: "invalid_exchange" });
    }
    expect(inboxRepo.recent(db, 5)).toHaveLength(0);
  });

  it("L6: a v3 entry whose bar time cannot be read is refused (bar_time_invalid)", async () => {
    expect(await alert({ action: "BUY", barTime: "t1" })).toMatchObject({ decision: "SKIP", reason: "bar_time_invalid" });
  });

  it("the EOD square-off of a v3 position (no target) books 'eod' as before", async () => {
    const pos = await openLong();
    clock = ist("15:00:00");
    const out = await app.orderManager.squareOffPosition(pos.id, { maxAttempts: 3 });
    expect(out.kind).toBe("placed");
    await broker.markFilled(flattens()[0]!.id, 2500);
    expect(rows(db)[0]).toMatchObject({ status: "closed", exit_reason: "eod" });
  });
});

describe("v3 signals — PaperBroker (the paper lane supports EXIT and reversal)", () => {
  interface StubLtp extends LtpSource {
    setLtp(symbol: string, price: number): void;
    onTick(h: (s: string, p: number) => void | Promise<void>): () => void;
  }
  function stubLtp(): StubLtp {
    const map = new Map<string, number>();
    const handlers: ((s: string, p: number) => void | Promise<void>)[] = [];
    return {
      getLtp(s) {
        const p = map.get(s);
        if (p === undefined) throw new Error(`no ltp ${s}`);
        return p;
      },
      setLtp(s, p) {
        map.set(s, p);
        for (const h of [...handlers]) void h(s, p);
      },
      onTick(h) {
        handlers.push(h);
        return () => handlers.splice(handlers.indexOf(h), 1);
      },
    };
  }

  it("GO LONG → GO SHORT → EXIT in paper: close confirmed before the short; every exit books its reason", async () => {
    const db = openDb(":memory:");
    seed(db, { paper: true });
    const ltp = stubLtp();
    ltp.setLtp("RELIANCE", 2500);
    let clock = ist("10:00:00");
    const paper = new PaperBroker({ db, ltpSource: ltp, slippageTicksFor: () => 0, tickSizeFor: () => 0.05, now: () => clock });
    const app = createApp({ broker: paper, db, now: () => clock, instruments: RESOLVER, auth: { password: "pw", sessionSecret: "s".repeat(32) }, inbox: { holdRetryMs: 10 } });
    const fetch = settledFetch(app, db);
    const tick = async (px: number) => {
      ltp.setLtp("RELIANCE", px);
      await Bun.sleep(5);
      await app.orderManager.idle();
      await app.worker.idle();
    };
    const alert = async (body: Record<string, unknown>) =>
      (await (await fetch(new Request("http://localhost/webhook", { method: "POST", body: JSON.stringify({ secret: SECRET, symbol: "RELIANCE", price: 2500, strategyId: "kk-v9", ...body }) }))).json()) as Alert;
    try {
      expect((await alert({ action: "BUY", barTime: bar("09:55") })).decision).toBe("PLACE");
      await tick(2500);
      expect(rows(db)[0]).toMatchObject({ status: "open", side: "LONG", sl_price: 2470, target_order_id: null });

      // Since the order-types batch the equity exits are marketable LIMITs (limit_sll): the price moves
      // stay inside their buffer so each fills on the next tick.
      clock = ist("10:05:00");
      expect((await alert({ action: "SELL", barTime: bar("10:00") })).held).toBe("reverse_closing");
      await tick(2499); // the close fills → booked → the short entry is sent
      await tick(2499); // the short entry fills → protected
      const all = rows(db);
      expect(all[0]).toMatchObject({ status: "closed", exit_reason: "reversal", pnl: -10 });
      expect(all[1]).toMatchObject({ status: "open", side: "SHORT", sl_price: 2529, target_order_id: null });

      clock = ist("10:10:00");
      expect((await alert({ action: "EXIT", barTime: bar("10:05") })).decision).toBe("EXIT");
      await tick(2498);
      expect(rows(db)[1]).toMatchObject({ status: "closed", exit_reason: "signal_exit", pnl: 10 });
      const working = db.query<{ n: number }, []>("SELECT COUNT(*) AS n FROM paper_orders WHERE status = 'open'").get()!.n;
      expect(working).toBe(0);
    } finally {
      await app.worker.stop(1000);
      paper.close();
      db.close();
    }
  });
});
