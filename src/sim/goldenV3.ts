// Trading rules v3 — THE v3 DAY (`sim-run --day v3`): GO LONG / GO SHORT / EXIT with reversal, end to
// end through the REAL core against angel-sim (docs/specs/trading-decisions-v3-signals.md). Every
// symbol here is signalMode "v3_long_short_exit", shorts on, MIS, 10 shares, the default 30-point
// broker stop and NO target (targetMode none). Each scenario owns its symbol:
//
//   V01 09:20  RELIANCE GO LONG → 09:24 EXIT → closed 'signal_exit' (the stop cancelled, never a target)
//   V02 09:30  TCS GO LONG → 09:35 GO SHORT with the exchange SLOW (5 s): the long's close FILLS first,
//              only then the short entry is sent (and protected); 09:40 EXIT closes the short
//   V03 09:45  INFY GO LONG; 09:49 angel-sim REJECTS INFY's close orders; 09:50 GO SHORT → no short,
//              the long keeps a working stop, P1 reverse_close_failed; 09:55 EXIT (rejects lifted) closes
//   V04 10:00  HDFCBANK GO LONG; 10:02 the price falls through the 30-point stop → stop_loss + lockout;
//              10:05 EXIT finds it flat → SKIP exit_no_position (no second exit)
//   V05 10:10  SBIN GO LONG; 10:15 an EXIT from ANOTHER strategyId → SKIP exit_strategy_mismatch (the
//              position untouched); 10:20 its own EXIT closes it
//   V06 10:25  ITC GO LONG from a DELAYED chart ({{exchange}} NSE_DLY) → SKIP delayed_data_alert + P1,
//              no order
//   V07 10:30  LT GO LONG; 10:35 EXIT whose close the exchange ACKS then REJECTS (on arrival): the stop is
//              re-armed at once (never naked), P1 exit_close_failed; 10:40 the next EXIT closes it
// By 15:05 the broker is flat with no working order; the §6 invariants and the inbox I3 must hold.
//
// THE SETTINGS BELOW ARE A SIMULATION'S, NOT THE TRADER'S.

import type { Scenario, ScenarioCtx } from "./golden.ts";
import { closedWith, decided, GOLDEN_CAPITAL, GOLDEN_DATE, lockedOut, openProtected } from "./golden.ts";
import type { SimDay } from "./runner.ts";
import type { SimSymbol } from "./world.ts";
import { parseOrdertag } from "../execution/ordertag.ts";
import type { SymbolConfig } from "../engine/types.ts";

const V3: Partial<SymbolConfig> = { signalMode: "v3_long_short_exit", allowShort: true, qty: 10 };
const flat = (price: number): SimSymbol["path"] => [["09:00:00", price]];
const roleOf = (tag: string | undefined): string | undefined => (tag ? parseOrdertag(tag)?.role : undefined);

function orders(ctx: ScenarioCtx, symbol: string) {
  return ctx.w.sim.orders.filter((o) => o.symbolname === symbol);
}

/** The sim time an order executed (its "filled … complete" event), or null. */
function filledAt(ctx: ScenarioCtx, orderid: string): number | null {
  return ctx.w.sim.events.find((e) => e.orderid === orderid && e.kind === "filled" && e.detail?.status === "complete")?.at ?? null;
}

async function expectNoTarget(ctx: ScenarioCtx, id: string, symbol: string): Promise<void> {
  const targets = orders(ctx, symbol).filter((o) => roleOf(o.ordertag) === "T");
  ctx.expect(`${id}: no target order was ever placed (targetMode none)`, targets.length === 0, targets.map((o) => o.orderid));
}

/** The working stop is 30 points from the entry fill (snapped to the tick toward the fill). */
function expectStop30(ctx: ScenarioCtx, id: string, p: Record<string, unknown> | null, side: "LONG" | "SHORT"): void {
  const entry = Number(p?.entry_price);
  const sl = Number(p?.sl_price);
  const want = side === "LONG" ? entry - 30 : entry + 30;
  ctx.expect(`${id}: the broker stop is 30 points from the ${side.toLowerCase()} entry`, Number.isFinite(sl) && Math.abs(sl - want) < 0.051, { entry, sl, want });
}

export function v3Scenarios(): Scenario[] {
  return [
    {
      id: "V01",
      golden: "v3: long → EXIT",
      title: "GO LONG → a 30-point stop and no target → EXIT closes it (signal_exit, no lockout)",
      symbols: [{ symbol: "RELIANCE", token: "2885", price: 1000, path: [["09:00:00", 1000], ["09:22:00", 1000], ["09:23:00", 1012]], config: V3 }],
      focus: [["09:19", "09:26"]],
      async run(ctx) {
        const { w } = ctx;
        await w.sleepUntil("09:20:00");
        const a = await w.alert("V01 GO LONG RELIANCE", { symbol: "RELIANCE", action: "BUY" });
        await decided(ctx, a, "PLACE");
        const p = await openProtected(ctx, a);
        expectStop30(ctx, "V01", p, "LONG");
        await w.sleepUntil("09:24:00");
        const x = await w.alert("V01 EXIT RELIANCE", { symbol: "RELIANCE", action: "EXIT" });
        await decided(ctx, x, "EXIT");
        await w.sleepUntil("09:25:00");
        const c = await closedWith(ctx, a, "signal_exit");
        ctx.expect("V01: P&L > 0 (exited at ~1012)", Number(c?.pnl) > 0, c?.pnl);
        const sl = w.sim.orders.find((o) => o.orderid === p?.sl_order_id);
        ctx.expect("V01: the stop was cancelled at the broker before the exit", sl?.status === "cancelled", sl?.status);
        ctx.expect("V01: no lockout after an EXIT", !lockedOut(w, "RELIANCE"));
        await expectNoTarget(ctx, "V01", "RELIANCE");
      },
    },
    {
      id: "V02",
      golden: "v3: long → GO SHORT reversal",
      title: "GO SHORT on an open long: the long's close is CONFIRMED (filled) before the short entry is sent; the short is protected; EXIT closes it",
      symbols: [{ symbol: "TCS", token: "11536", price: 2000, path: flat(2000), config: V3 }],
      focus: [["09:29", "09:42"]],
      async run(ctx) {
        const { w } = ctx;
        await w.sleepUntil("09:30:00");
        const a = await w.alert("V02 GO LONG TCS", { symbol: "TCS", action: "BUY" });
        await decided(ctx, a, "PLACE");
        await openProtected(ctx, a);
        // A SLOW exchange (5 s to execute): an implementation that sent the short before the long's
        // close executed would show it here (with the usual ~150 ms a fill races the response).
        await w.sleepUntil("09:34:50");
        w.sim.setExchangeLatency(5_000);
        await w.sleepUntil("09:35:00");
        const b = await w.alert("V02 GO SHORT TCS (reversal)", { symbol: "TCS", action: "SELL" });
        await decided(ctx, b, "PLACE");
        await w.sleepUntil("09:35:30");
        w.sim.setExchangeLatency(null);
        await closedWith(ctx, a, "reversal");
        const close = orders(ctx, "TCS").find((o) => roleOf(o.ordertag) === "Q");
        const shortEntry = orders(ctx, "TCS").find((o) => roleOf(o.ordertag) === "E" && o.transactiontype === "SELL");
        const closedAt = close ? filledAt(ctx, close.orderid) : null;
        const sentAt = shortEntry ? (w.sim.orderMeta(shortEntry.orderid)?.placedAt ?? null) : null;
        ctx.expect("V02: the short entry was sent only AFTER the long's close filled", closedAt !== null && sentAt !== null && sentAt >= closedAt, {
          closeFilled: closedAt ? w.hhmmss(closedAt) : null,
          shortSent: sentAt ? w.hhmmss(sentAt) : null,
        });
        const s = await openProtected(ctx, b);
        ctx.expect("V02: the new position is a SHORT", s?.side === "SHORT", s?.side);
        expectStop30(ctx, "V02", s, "SHORT");
        const net = [...w.sim.net().values()].find((n) => n.symbol === "TCS")?.qty ?? 0;
        ctx.expect("V02: the broker holds exactly −10 TCS (never doubled)", net === -10, net);
        await w.sleepUntil("09:40:00");
        const x = await w.alert("V02 EXIT TCS", { symbol: "TCS", action: "EXIT" });
        await decided(ctx, x, "EXIT");
        await w.sleepUntil("09:41:00");
        await closedWith(ctx, b, "signal_exit");
        await expectNoTarget(ctx, "V02", "TCS");
      },
    },
    {
      id: "V03",
      golden: "v3: reversal close rejected",
      title: "the reversal's close is REJECTED: no short, the long keeps a working stop, P1 reverse_close_failed",
      symbols: [{ symbol: "INFY", token: "1594", price: 1500, path: flat(1500), config: V3 }],
      focus: [["09:44", "09:57"]],
      requiresP1: [{ kind: "alert:P1:reverse_close_failed", from: "09:50:00", to: "09:52:00" }],
      // The failed round re-arms the stop it had cancelled (the square-off machinery pages it).
      allowsP1: [{ kind: "alert:P1:squareoff_stop_rearmed", from: "09:50:00", to: "09:52:00" }],
      async run(ctx) {
        const { w } = ctx;
        await w.sleepUntil("09:45:00");
        const a = await w.alert("V03 GO LONG INFY", { symbol: "INFY", action: "BUY" });
        await decided(ctx, a, "PLACE");
        await openProtected(ctx, a);
        await w.sleepUntil("09:49:00");
        w.sim.rejectPlaces((body) => body.symboltoken === "1594" && roleOf(typeof body.ordertag === "string" ? body.ordertag : undefined) === "Q");
        await w.sleepUntil("09:50:00");
        const b = await w.alert("V03 GO SHORT INFY (close rejected)", { symbol: "INFY", action: "SELL" });
        await decided(ctx, b, "SKIP", "reverse_close_failed");
        await openProtected(ctx, a);
        ctx.expect("V03: no short entry reached the broker", !orders(ctx, "INFY").some((o) => roleOf(o.ordertag) === "E" && o.transactiontype === "SELL"));
        const net = [...w.sim.net().values()].find((n) => n.symbol === "INFY")?.qty ?? 0;
        ctx.expect("V03: the broker still holds the long (+10), never doubled", net === 10, net);
        w.sim.rejectPlaces(null);
        await w.sleepUntil("09:55:00");
        const x = await w.alert("V03 EXIT INFY", { symbol: "INFY", action: "EXIT" });
        await decided(ctx, x, "EXIT");
        await w.sleepUntil("09:56:00");
        await closedWith(ctx, a, "signal_exit");
      },
    },
    {
      id: "V04",
      golden: "v3: the stop fills before the EXIT",
      title: "the 30-point stop fills first: stop_loss + lockout; the later EXIT finds it flat (exit_no_position)",
      symbols: [{ symbol: "HDFCBANK", token: "1333", price: 1600, path: [["09:00:00", 1600], ["10:01:30", 1600], ["10:02:30", 1560]], config: V3 }],
      focus: [["09:59", "10:07"]],
      async run(ctx) {
        const { w } = ctx;
        await w.sleepUntil("10:00:00");
        const a = await w.alert("V04 GO LONG HDFCBANK", { symbol: "HDFCBANK", action: "BUY" });
        await decided(ctx, a, "PLACE");
        await openProtected(ctx, a);
        await w.sleepUntil("10:04:00");
        await closedWith(ctx, a, "stop_loss");
        ctx.expect("V04: HDFCBANK locked out after the stop-loss", lockedOut(w, "HDFCBANK"));
        await w.sleepUntil("10:05:00");
        const x = await w.alert("V04 EXIT HDFCBANK (after the stop)", { symbol: "HDFCBANK", action: "EXIT" });
        await decided(ctx, x, "SKIP", "exit_no_position");
        ctx.expect("V04: no close order was sent (no double exit)", !orders(ctx, "HDFCBANK").some((o) => roleOf(o.ordertag) === "Q"));
      },
    },
    {
      id: "V05",
      golden: "v3: EXIT from another strategyId",
      title: "an EXIT from another indicator (strategyId) is skipped; the position's own EXIT closes it",
      symbols: [{ symbol: "SBIN", token: "3045", price: 800, path: flat(800), config: V3 }],
      focus: [["10:09", "10:22"]],
      async run(ctx) {
        const { w } = ctx;
        await w.sleepUntil("10:10:00");
        const a = await w.alert("V05 GO LONG SBIN", { symbol: "SBIN", action: "BUY" });
        await decided(ctx, a, "PLACE");
        await openProtected(ctx, a);
        await w.sleepUntil("10:15:00");
        const x = await w.alert("V05 EXIT SBIN from another indicator", { symbol: "SBIN", action: "EXIT", strategyId: "other-ind" });
        await decided(ctx, x, "SKIP", "exit_strategy_mismatch");
        await openProtected(ctx, a);
        await w.sleepUntil("10:20:00");
        const y = await w.alert("V05 EXIT SBIN (its own)", { symbol: "SBIN", action: "EXIT" });
        await decided(ctx, y, "EXIT");
        await w.sleepUntil("10:21:00");
        await closedWith(ctx, a, "signal_exit");
      },
    },
    {
      id: "V06",
      golden: "v3: delayed chart refused",
      title: "an alert from a DELAYED chart ({{exchange}} NSE_DLY) is refused: SKIP delayed_data_alert + P1, no order",
      symbols: [{ symbol: "ITC", token: "1660", price: 450, path: flat(450), config: { ...V3, qty: 20 } }],
      focus: [["10:24", "10:27"]],
      requiresP1: [{ kind: "alert:P1:delayed_data_alert", from: "10:25:00", to: "10:27:00" }],
      async run(ctx) {
        const { w } = ctx;
        await w.sleepUntil("10:25:00");
        const a = await w.alert("V06 GO LONG ITC (NSE_DLY)", { symbol: "ITC", action: "BUY", exchange: "NSE_DLY" });
        await decided(ctx, a, "SKIP", "delayed_data_alert");
        ctx.expect("V06: no ITC order reached the broker", !orders(ctx, "ITC").length);
        const stored = w.readDb((db) => db.query<{ exchange: string | null }, []>("SELECT exchange FROM alert_inbox WHERE symbol = 'ITC' ORDER BY id DESC LIMIT 1").get()?.exchange ?? null);
        ctx.expect("V06: the inbox kept the alert's {{exchange}}", stored === "NSE_DLY", stored);
      },
    },
  ];
}

/** Review HIGH-1 — appended as its own list so V01–V06 stay as they are. */
function v3PostAckScenarios(): Scenario[] {
  return [
    {
      id: "V07",
      golden: "v3: EXIT close rejected after the ack",
      title: "the exchange ACKS the EXIT's close, then REJECTS it: the stop is re-armed at once (never naked), P1 exit_close_failed; a later EXIT closes",
      symbols: [{ symbol: "LT", token: "11483", price: 3500, path: flat(3500), config: { ...V3, qty: 5 } }],
      focus: [["10:29", "10:42"]],
      requiresP1: [{ kind: "alert:P1:exit_close_failed", from: "10:35:00", to: "10:36:00" }],
      async run(ctx) {
        const { w } = ctx;
        await w.sleepUntil("10:30:00");
        const a = await w.alert("V07 GO LONG LT", { symbol: "LT", action: "BUY" });
        await decided(ctx, a, "PLACE");
        const p0 = await openProtected(ctx, a);
        await w.sleepUntil("10:34:00");
        w.sim.rejectOnArrival((o) => o.symbolname === "LT" && roleOf(o.ordertag) === "Q", "RMS: close rejected (sim)");
        await w.sleepUntil("10:35:00");
        const x = await w.alert("V07 EXIT LT (close acked, then rejected)", { symbol: "LT", action: "EXIT" });
        await decided(ctx, x, "EXIT");
        const q = orders(ctx, "LT").find((o) => roleOf(o.ordertag) === "Q");
        ctx.expect("V07: the close was acked, then rejected by the exchange", q?.status === "rejected", q?.status);
        const p = await openProtected(ctx, a, 10_000);
        ctx.expect("V07: a NEW stop protects it (the old one was cancelled for the close)", !!p?.sl_order_id && p.sl_order_id !== p0?.sl_order_id, { before: p0?.sl_order_id, after: p?.sl_order_id });
        const net = [...w.sim.net().values()].find((n) => n.symbol === "LT")?.qty ?? 0;
        ctx.expect("V07: the broker still holds the long (+5)", net === 5, net);
        w.sim.rejectOnArrival(null);
        await w.sleepUntil("10:40:00");
        const y = await w.alert("V07 EXIT LT (again)", { symbol: "LT", action: "EXIT" });
        await decided(ctx, y, "EXIT");
        await w.sleepUntil("10:41:00");
        await closedWith(ctx, a, "signal_exit");
      },
    },
  ];
}

export const V3_DAY: SimDay = {
  name: "v3",
  date: GOLDEN_DATE,
  settings: {
    globalPaperMode: false,
    killSwitch: true,
    maxOpenPositions: 5,
    maxDailyLoss: 1500,
    totalCapital: GOLDEN_CAPITAL,
    tradingStart: "09:15",
    tradingEnd: "15:15",
  },
  capital: GOLDEN_CAPITAL,
  scenarios: () => [...v3Scenarios(), ...v3PostAckScenarios()],
};
