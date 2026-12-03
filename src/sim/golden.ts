// Wave 2 T1 — THE GOLDEN DAY: the 15 golden scenarios (plus the morning and a bad-secret probe) as one
// choreographed trading day on the simulated clock. docs/runbooks/practice-session.md lists them.
//
// Each scenario owns its symbols (so scenarios run concurrently without touching each other) and a
// script: sleep to a sim time, fire an alert through tv-emulate, inject a fault, reshape a price, then
// CHECK — through the trace API first (the alert's decision is its inbox.done mark; its position, exit
// reason and P&L come back on GET /api/traces/:id), then the sim's book and the read-only DB.
//
// GLOBAL STATE IS CHOREOGRAPHED (one account, one day): max-open = 5, capital ₹5 L, daily loss ₹1 500.
//   09:16  S1–S5 + S8 open RELIANCE, TCS, INFY(short), HDFCBANK, SBIN        open ≤ 5
//   09:18  targets / stops done; RELIANCE re-enters; TCS is locked out         open 3
//   09:19  S6 cap: AXISBANK + KOTAKBANK → 5; ICICIBANK SKIP max_positions      open 5
//   09:20  S12 order-update socket down 70 s (P1 required); AXISBANK's target fills unheard   open 4
//   09:23  S10 session expiry; ITC entry after the re-mint → target            open 4
//   09:26  S11 LTP feed refused; LT held, then placed → target                 open 4
//   09:30  S14 core SIGKILLed; KOTAKBANK's stop fills while it is down         open 3
//   09:31  S19 IOC long (after S14's reboot); 09:32:15 the price GAPS below its SL-L's limit
//          (triggered, unfilled) → the exit watchdog reprices the limit → it fills → stop-loss + lockout
//   09:33  S18 BPCL's LIMIT entry: the price runs away above its limit → the entry TTL cancels it,
//          closed 'unfilled'                                                    open 3 by 09:34
//   09:34  S7 capital cap (MARUTI ₹4.8 L > what is left)
//   09:35  S9 NTPC stop → realized < −₹1 500 → BHARTIARTL SKIP daily_loss_halt
//   14:56  S17 an entry after the 14:55 last-entry cut-off → SKIP outside_hours
//   14:58  S15 cancel-pending on HDFCBANK (+ a price cross inside the pending window: a flatten sent
//          before the cancels are PROVEN would double-sell); 15:00 S13 square-off       open 0
// Realized P&L stays positive until NTPC, so the halt fires exactly where S9 wants it (S19's loss is
// ~₹25). Since the Dec 2026 equity order-type swap every equity entry is a marketable LIMIT and every
// stop an SL-L (limit_sll, the default): checks select orders by their ordertag ROLE, not their type.

import type { SimWorld, SimSymbol, AlertResult } from "./world.ts";
import { IST_DATE } from "./world.ts";
import { lockoutRepo } from "../store/repositories.ts";
import { parseOrdertag } from "../execution/ordertag.ts";
import type { Settings } from "../engine/types.ts";

export interface ScenarioCtx {
  w: SimWorld;
  /** Record a check: `ok` false (or a non-empty string list) fails the scenario. */
  expect(label: string, ok: boolean, detail?: unknown): void;
  note(line: string): void;
}

export interface P1Allowance {
  kind: string;
  /** IST "HH:MM[:SS]" window, inclusive. */
  from: string;
  to: string;
}

export interface Scenario {
  id: string;
  title: string;
  /** The golden-scenario number(s) in the plan (docs/plans/2026-11-28-v2-wave2.md T1 item 4). */
  golden: string;
  symbols: SimSymbol[];
  focus: [string, string][];
  /**
   * P1 alerts (`alert:P1:<kind>`) this scenario's injected fault may raise, and the IST window they may
   * fire in. Any other P1, or one outside its window, fails the run.
   */
  allowsP1?: P1Allowance[];
  /** P1 alerts this scenario's fault MUST raise in the window (the run fails if one never fires). */
  requiresP1?: P1Allowance[];
  /**
   * MCX M7 Part B — set while the scenario cannot run on this build (e.g. "pending Part A: MCX cannot
   * trade until the gates open"): it is reported PENDING with this note, never run, and its symbols are
   * not seeded. Remove it to enable the scenario.
   */
  pending?: string;
  run(ctx: ScenarioCtx): Promise<void>;
}

export const GOLDEN_DATE = "2026-11-30";

export const GOLDEN_SETTINGS: Partial<Settings> = {
  globalPaperMode: false,
  killSwitch: true,
  maxOpenPositions: 5,
  maxDailyLoss: 1500,
  totalCapital: 500_000,
  tradingStart: "09:15",
  tradingEnd: "15:15",
  // lastEntryTime / squareOffTime are NOT set: the schema defaults (14:55 / 15:00) are what S17 / S13 exercise.
};
export const GOLDEN_CAPITAL = 500_000;

// ── helpers ─────────────────────────────────────────────────────────────────────────────────

const dec = (a: AlertResult): string => `${a.decision?.decision ?? "?"}${a.decision?.reason ? ` ${a.decision.reason}` : ""}`;

export async function decided(ctx: ScenarioCtx, a: AlertResult, want: "PLACE" | "SKIP" | "EXIT", reason?: string, waitSim = 90_000): Promise<void> {
  await ctx.w.decision(a, ctx.w.now() + waitSim);
  const ok = a.decision?.decision === want && (reason === undefined || a.decision?.reason === reason) && a.decision?.state !== "failed";
  ctx.expect(`${a.label}: ${want}${reason ? ` ${reason}` : ""}`, ok, `got ${dec(a)} (state ${a.decision?.state ?? "?"})`);
}

export async function closedWith(ctx: ScenarioCtx, a: AlertResult, reason: string): Promise<Record<string, unknown> | null> {
  const p = await ctx.w.position(a);
  ctx.expect(`${a.label}: position closed ${reason}`, p?.status === "closed" && p?.exit_reason === reason, p ? `status ${String(p.status)} exit ${String(p.exit_reason)}` : "no position on the trace");
  return p;
}

export async function openProtected(ctx: ScenarioCtx, a: AlertResult, waitSim = 30_000): Promise<Record<string, unknown> | null> {
  // The fill reaches the core by push (ms) or by the REST poller (seconds): wait a bounded while.
  const until = ctx.w.now() + waitSim;
  const working = (p: Record<string, unknown> | null) => (p?.sl_order_id ? ctx.w.sim.orders.find((o) => o.orderid === p.sl_order_id) : undefined);
  let p = await ctx.w.position(a);
  while (!(p?.status === "open" && working(p)?.status === "open") && ctx.w.now() < until) {
    await ctx.w.pollPause();
    p = await ctx.w.position(a);
  }
  const sl = working(p);
  ctx.expect(`${a.label}: open with a working stop at the broker`, p?.status === "open" && sl?.status === "open", p ? `status ${String(p.status)}, stop ${sl?.status ?? "none"}` : "no position");
  return p;
}

export const lockedOut = (w: SimWorld, symbol: string): boolean => w.readDb((db) => lockoutRepo.listSymbols(db, IST_DATE(w.now())).includes(symbol));

/** The core runs the REST order poller instead of the order-update socket (sim-run --poller). */
const usesPoller = (w: SimWorld): boolean => w.opts.coreEnv?.ANGEL_USE_ORDER_POLLER === "1";

/** S15: how long Angel holds HDFCBANK's cancels "pending", and when (after the latest ack) the price crosses. */
const PENDING_MS = 8_000;
const CROSS_AFTER_MS = 3_500;

const flat = (symbol: string, price: number): SimSymbol["path"] => [["09:00:00", price]];

/** An order's role from its ordertag (E entry, S stop, T target, F/Q/X exits) — never its type. */
const roleOf = (o: { ordertag?: string | undefined }): string | undefined => (o.ordertag ? parseOrdertag(o.ordertag)?.role : undefined);

/** Sim epoch ms of IST HH:MM:SS on the golden day (a Waypoint may be an epoch). */
const goldenAt = (hms: string): number => Date.parse(`${GOLDEN_DATE}T${hms}+05:30`);

// ── the scenarios ───────────────────────────────────────────────────────────────────────────

export function goldenScenarios(): Scenario[] {
  return [
    {
      id: "S01",
      golden: "1 (+ re-entry)",
      title: "long → target (OCO cancels the stop; a target exit may re-enter)",
      symbols: [{ symbol: "RELIANCE", token: "2885", price: 1000, path: [["09:00:00", 1000], ["09:16:30", 1000], ["09:17:30", 1024]] }],
      focus: [["09:14", "09:24"]],
      async run(ctx) {
        const { w } = ctx;
        await w.sleepUntil("09:16:00");
        const a = await w.alert("S01 BUY RELIANCE", { symbol: "RELIANCE", action: "BUY" });
        await decided(ctx, a, "PLACE");
        await w.sleepUntil("09:18:15");
        const p = await closedWith(ctx, a, "target");
        ctx.expect("S01: P&L > 0", Number(p?.pnl) > 0, p?.pnl);
        const sl = w.sim.orders.find((o) => o.orderid === p?.sl_order_id);
        ctx.expect("S01: the stop was cancelled at the broker (OCO)", sl?.status === "cancelled", sl?.status);
        ctx.expect("S01: no lockout after a target exit", !lockedOut(w, "RELIANCE"));
        await w.sleepUntil("09:18:30");
        const b = await w.alert("S01 re-entry BUY RELIANCE", { symbol: "RELIANCE", action: "BUY" });
        await decided(ctx, b, "PLACE");
        await w.sleepUntil("09:19:00");
        await openProtected(ctx, b); // held to 15:00 → S13
      },
    },
    {
      id: "S02",
      golden: "2",
      title: "long → stop → day lockout (the next alert SKIPs stopped_out_today)",
      symbols: [{ symbol: "TCS", token: "11536", price: 2000, path: [["09:00:00", 2000], ["09:16:30", 2000], ["09:17:30", 1975]] }],
      focus: [["09:14", "09:24"]],
      async run(ctx) {
        const { w } = ctx;
        await w.sleepUntil("09:16:00");
        const a = await w.alert("S02 BUY TCS", { symbol: "TCS", action: "BUY" });
        await decided(ctx, a, "PLACE");
        await w.sleepUntil("09:18:15");
        const p = await closedWith(ctx, a, "stop_loss");
        ctx.expect("S02: P&L < 0", Number(p?.pnl) < 0, p?.pnl);
        ctx.expect("S02: TCS locked out for the day", lockedOut(w, "TCS"));
        await w.sleepUntil("09:18:30");
        const b = await w.alert("S02 BUY TCS again", { symbol: "TCS", action: "BUY" });
        await decided(ctx, b, "SKIP", "stopped_out_today");
      },
    },
    {
      id: "S03",
      golden: "15 (short mirror of 1)",
      title: "short → target (SELL opens a short; BUY-LIMIT target below)",
      symbols: [
        { symbol: "INFY", token: "1594", price: 1500, path: [["09:00:00", 1500], ["09:16:30", 1500], ["09:17:30", 1460]], config: { allowShort: true } },
      ],
      focus: [["09:14", "09:24"]],
      async run(ctx) {
        const { w } = ctx;
        await w.sleepUntil("09:16:00");
        const a = await w.alert("S03 SELL INFY", { symbol: "INFY", action: "SELL" });
        await decided(ctx, a, "PLACE");
        await w.sleepUntil("09:18:15");
        const p = await closedWith(ctx, a, "target");
        ctx.expect("S03: it was a SHORT", p?.side === "SHORT", p?.side);
        ctx.expect("S03: P&L > 0", Number(p?.pnl) > 0, p?.pnl);
      },
    },
    {
      id: "S04",
      golden: "v2 one-position rule",
      title: "an opposite alert on an open symbol is skipped (position_exists)",
      symbols: [{ symbol: "HDFCBANK", token: "1333", price: 1600, path: flat("HDFCBANK", 1600), config: { allowShort: true } }],
      focus: [["09:14", "09:24"]],
      async run(ctx) {
        const { w } = ctx;
        await w.sleepUntil("09:16:00");
        const a = await w.alert("S04 BUY HDFCBANK", { symbol: "HDFCBANK", action: "BUY" });
        await decided(ctx, a, "PLACE");
        await w.sleepUntil("09:16:40");
        const b = await w.alert("S04 SELL HDFCBANK (opposite)", { symbol: "HDFCBANK", action: "SELL" });
        await decided(ctx, b, "SKIP", "position_exists");
        await openProtected(ctx, a); // held to 15:00 → S15
      },
    },
    {
      id: "S05",
      golden: "3",
      title: "a duplicate alert (same symbol + action + bar) is skipped",
      symbols: [{ symbol: "SBIN", token: "3045", price: 800, path: flat("SBIN", 800) }],
      focus: [["09:14", "09:24"]],
      async run(ctx) {
        const { w } = ctx;
        await w.sleepUntil("09:16:30");
        const a = await w.alert("S05 BUY SBIN ×2", { symbol: "SBIN", action: "BUY", mode: "duplicate" });
        const second = a.sends[1];
        ctx.expect("S05: both sends answered 200", a.sends.length === 2 && a.sends.every((s) => s.status === 200), a.sends.map((s) => s.status));
        const sj = (second?.json ?? {}) as Record<string, unknown>;
        ctx.expect("S05: the second is SKIP duplicate", sj.reason === "duplicate" || second?.outcome?.reason === "duplicate", second?.outcome ?? sj);
        const first = { ...a, decision: a.sends[0]?.outcome ?? null };
        await decided(ctx, first, "PLACE");
        ctx.expect("S05: exactly one SBIN entry at the broker", w.sim.orders.filter((o) => o.symbolname === "SBIN" && roleOf(o) === "E").length === 1);
        await openProtected(ctx, first); // held to 15:00 → S13
      },
    },
    {
      id: "S08",
      golden: "stale alert",
      title: "a stale alert (TradingView fired it 5 min ago) is not traded",
      symbols: [{ symbol: "ITC", token: "1660", price: 450, path: [["09:00:00", 450], ["09:24:30", 450], ["09:25:00", 462]], config: { qty: 20 } }],
      focus: [["09:14", "09:24"]],
      async run(ctx) {
        const { w } = ctx;
        await w.sleepUntil("09:18:00");
        const a = await w.alert("S08 BUY ITC (fired 5 min ago)", { symbol: "ITC", action: "BUY", firedAgoMs: 300_000, barTime: new Date(w.at("09:13:00")) });
        await decided(ctx, a, "SKIP", "stale");
        ctx.expect("S08: no ITC order reached the broker", !w.sim.orders.some((o) => o.symbolname === "ITC"));
      },
    },
    {
      id: "S16",
      golden: "4 (bad secret)",
      title: "a wrong webhook secret is refused (401) and never decided",
      symbols: [],
      focus: [["09:14", "09:24"]],
      async run(ctx) {
        const { w } = ctx;
        await w.sleepUntil("09:17:00");
        const a = await w.alert("S16 BUY RELIANCE (wrong secret)", { symbol: "RELIANCE", action: "BUY", mode: "bad-secret" });
        ctx.expect("S16: HTTP 401", a.sends[0]?.status === 401, a.sends[0]?.status);
      },
    },
    {
      id: "S06",
      golden: "7 (max-open cap)",
      title: "the global max-open cap (5) skips the 6th position",
      symbols: [
        { symbol: "AXISBANK", token: "5900", price: 1100, path: [["09:00:00", 1100], ["09:20:45", 1100], ["09:21:15", 1130]] },
        { symbol: "KOTAKBANK", token: "1922", price: 1800, path: [["09:00:00", 1800], ["09:30:10", 1800], ["09:30:30", 1770]] },
        { symbol: "ICICIBANK", token: "4963", price: 1250, path: flat("ICICIBANK", 1250) },
      ],
      focus: [["09:19", "09:21"]],
      async run(ctx) {
        const { w } = ctx;
        await w.sleepUntil("09:19:30");
        const [a, b] = await Promise.all([
          w.alert("S06 BUY AXISBANK", { symbol: "AXISBANK", action: "BUY" }),
          w.alert("S06 BUY KOTAKBANK", { symbol: "KOTAKBANK", action: "BUY" }),
        ]);
        await decided(ctx, a, "PLACE");
        await decided(ctx, b, "PLACE");
        const open = w.readDb((db) => db.query<{ n: number }, []>("SELECT COUNT(*) AS n FROM positions WHERE status IN ('open','pending')").get()?.n ?? -1);
        ctx.expect("S06: 5 positions open", open === 5, open);
        await w.sleepUntil("09:20:00");
        const c = await w.alert("S06 BUY ICICIBANK (6th)", { symbol: "ICICIBANK", action: "BUY" });
        await decided(ctx, c, "SKIP", "max_positions");
        shared.AXISBANK = a;
        shared.KOTAKBANK = b;
      },
    },
    {
      id: "S12",
      golden: "12",
      title: "order-update socket down while a target fills → the supervisor heals from the order book",
      symbols: [],
      // N-a — the outage (70 s) outlasts ORDER_UPDATES_DOWN_ALERT_MS (60 s): the page is REQUIRED.
      requiresP1: [{ kind: "alert:P1:order_updates_down", from: "09:21:30", to: "09:22:45" }],
      focus: [["09:20", "09:23"]],
      async run(ctx) {
        const { w } = ctx;
        await w.sleepUntil("09:20:40");
        w.sim.orderFeed.refuse(70_000); // down 70 s (sim) > the 60 s order_updates_down threshold
        await w.sleepUntil("09:22:45"); // (S10 drops every socket at 09:23:00)
        const a = shared.AXISBANK;
        if (!a) return ctx.expect("S12: AXISBANK position from S06", false);
        const p = await closedWith(ctx, a, "target");
        const tgt = w.sim.orders.find((o) => o.orderid === p?.target_order_id);
        ctx.expect("S12: the target filled at the broker", tgt?.status === "complete", tgt?.status);
        const lost = w.sim.pushes.filter((x) => x.orderid === tgt?.orderid && x.status === "complete" && x.delivered === 0).length;
        ctx.expect("S12: the target's FILL push was lost (socket down)", lost > 0, { targetOrder: tgt?.orderid, lostFillPushes: lost });
        if (usesPoller(w)) ctx.note("ANGEL_USE_ORDER_POLLER=1: the core has no order-update socket (the REST poller saw the fill)");
        else ctx.expect("S12: the order-update socket reconnected", w.sim.orderFeed.open >= 1, w.sim.orderFeed.open);
      },
    },
    {
      id: "S10",
      golden: "session expiry",
      title: "the session expires mid-day → one re-mint, both sockets swap tokens, trading continues",
      symbols: [],
      // The sockets stay up across the expiry (the REST token dies; the re-mint hot-swaps both sockets'
      // tokens), so no handshake is ever refused: feed_handshake_rejected is FORBIDDEN (deterministic).
      focus: [["09:23", "09:26"]],
      async run(ctx) {
        const { w } = ctx;
        await w.sleepUntil("09:23:00");
        const logins = w.sim.logins;
        const hs = { ltp: w.sim.ltpFeed.handshakes, ou: w.sim.orderFeed.handshakes };
        const rejected = { ltp: w.sim.ltpFeed.rejectedHandshakes, ou: w.sim.orderFeed.rejectedHandshakes };
        w.sim.expireSession({ dropSockets: false });
        await w.sleepUntil("09:23:20");
        const a = await w.alert("S10 BUY ITC (after the expiry)", { symbol: "ITC", action: "BUY" });
        await decided(ctx, a, "PLACE");
        ctx.expect("S10: exactly one re-mint", w.sim.logins === logins + 1, { before: logins, after: w.sim.logins });
        await w.sleepUntil("09:24:15");
        await openProtected(ctx, a);
        // Both sockets re-handshook (with the new token: angel-sim refuses any other) and none was refused.
        const swapped = w.sim.ltpFeed.handshakes > hs.ltp && (usesPoller(w) || w.sim.orderFeed.handshakes > hs.ou);
        ctx.expect(
          usesPoller(w) ? "S10: the LTP socket swapped to the new token (poller mode: no order socket)" : "S10: both sockets swapped to the new token",
          swapped && w.sim.ltpFeed.open >= 1 && (usesPoller(w) || w.sim.orderFeed.open >= 1),
          { handshakesBefore: hs, ltp: w.sim.ltpFeed.handshakes, ou: w.sim.orderFeed.handshakes, open: { ltp: w.sim.ltpFeed.open, ou: w.sim.orderFeed.open } },
        );
        ctx.expect("S10: no socket handshake was refused", w.sim.ltpFeed.rejectedHandshakes === rejected.ltp && w.sim.orderFeed.rejectedHandshakes === rejected.ou, {
          before: rejected,
          after: { ltp: w.sim.ltpFeed.rejectedHandshakes, ou: w.sim.orderFeed.rejectedHandshakes },
        });
        await w.sleepUntil("09:26:00");
        await closedWith(ctx, a, "target");
      },
    },
    {
      id: "S11",
      golden: "9 (feed drop)",
      title: "the LTP feed drops: a live alert is HELD (no fresh price), then placed once ticks return",
      allowsP1: [
        { kind: "alert:P1:ltp_no_ticks", from: "09:26:00", to: "09:30:00" },
        { kind: "alert:P1:ltp_symbol_stale", from: "09:26:00", to: "09:30:00" },
      ],
      symbols: [{ symbol: "LT", token: "11483", price: 3500, path: [["09:00:00", 3500], ["09:28:00", 3500], ["09:28:30", 3580]], config: { qty: 5 } }],
      focus: [["09:26", "09:30"]],
      async run(ctx) {
        const { w } = ctx;
        await w.sleepUntil("09:26:00");
        const handshakes = w.sim.ltpFeed.handshakes;
        w.sim.ltpFeed.refuse(20_000);
        const downAt = w.now();
        // After LIVE_FRESH_TICK_MS (10 s) the last tick is no longer fresh: the entry must wait.
        await w.sleepUntil("09:26:12");
        const a = await w.alert("S11 BUY LT (feed down)", { symbol: "LT", action: "BUY" });
        await decided(ctx, a, "PLACE");
        const entry = w.sim.orders.find((o) => o.symbolname === "LT" && roleOf(o) === "E");
        const placedAt = entry ? w.sim.orderMeta(entry.orderid)?.placedAt ?? 0 : 0;
        ctx.expect("S11: the entry was sent only after the feed was back (≥ 20 s after the drop)", placedAt >= downAt + 20_000, { placedAfterDropS: (placedAt - downAt) / 1000 });
        ctx.expect("S11: the LTP socket re-handshook", w.sim.ltpFeed.handshakes > handshakes, { before: handshakes, after: w.sim.ltpFeed.handshakes });
        const t = a.traceId ? await w.trace(a.traceId) : null;
        ctx.expect("S11: the trace shows the hold", !!t?.events.some((e) => e.stage === "inbox.held"), t?.events.map((e) => e.stage));
        await w.sleepUntil("09:29:30");
        await closedWith(ctx, a, "target");
      },
    },
    {
      id: "S14",
      golden: "13",
      title: "restart mid-position: the core is SIGKILLed, the stop fills while it is down, the reboot books it + locks out",
      symbols: [],
      focus: [["09:29", "09:34"]],
      async run(ctx) {
        const { w } = ctx;
        await w.sleepUntil("09:30:00");
        const a = shared.KOTAKBANK;
        if (!a) return ctx.expect("S14: KOTAKBANK position from S06", false);
        await w.core.kill();
        ctx.note(`core SIGKILLed at ${w.hhmmss()}`);
        await w.sleepUntil("09:31:00");
        const p0 = await (async () => w.sim.orders.find((o) => o.symbolname === "KOTAKBANK" && roleOf(o) === "S"))();
        ctx.expect("S14: the stop filled while the core was down", p0?.status === "complete", p0?.status);
        await w.core.start();
        ctx.note(`core ready again at ${w.hhmmss()}`);
        await w.sleepUntil("09:33:00");
        await closedWith(ctx, a, "stop_loss");
        ctx.expect("S14: KOTAKBANK locked out after the reboot", lockedOut(w, "KOTAKBANK"));
        for (const sym of ["RELIANCE", "HDFCBANK", "SBIN"]) {
          const sl = w.sim.orders.filter((o) => o.symbolname === sym && roleOf(o) === "S" && o.status === "open");
          ctx.expect(`S14: ${sym} still has exactly one working stop after the reboot`, sl.length === 1, sl.length);
        }
        await w.sleepUntil("09:33:30");
        const b = await w.alert("S14 BUY KOTAKBANK (after the reboot)", { symbol: "KOTAKBANK", action: "BUY" });
        await decided(ctx, b, "SKIP", "stopped_out_today");
      },
    },
    {
      id: "S18",
      golden: "equity LIMIT entry TTL (order-type swap)",
      title: "BPCL's marketable LIMIT entry: the price runs away above its limit before it arrives → the entry TTL (30 s) cancels it, closed 'unfilled', nothing filled",
      symbols: [{ symbol: "BPCL", token: "526", price: 300, path: flat("BPCL", 300) }],
      focus: [["09:30", "09:35"]],
      async run(ctx) {
        const { w } = ctx;
        await w.sleepUntil("09:33:10"); // after S19 closed (≤ 5 open) and S14's reboot
        // The moment the entry is PLACED the price jumps 1.2% (above its 300.6 limit) and stays there:
        // the LIMIT arrives non-marketable and rests unfilled.
        let jumpedAt: number | null = null;
        const off = w.sim.onEvent((e) => {
          if (jumpedAt !== null || e.kind !== "placed") return;
          const o = w.sim.orders.find((x) => x.orderid === e.orderid);
          if (o?.symbolname !== "BPCL" || roleOf(o) !== "E") return;
          jumpedAt = e.at;
          // Deterministic under load: the exchange's price moves NOW (the order is matched on arrival
          // 150 sim ms later, possibly before the next price-loop pass), and the path keeps it there
          // — no waypoint at the old price after placement, so no pass can replay 300 into it.
          w.sim.setPriceNow("BPCL", 303.6);
          w.paths.addPoints("BPCL", [[e.at + 1, 303.6], [e.at + 600_000, 303.6]]);
        });
        const a = await w.alert("S18 BUY BPCL", { symbol: "BPCL", action: "BUY" });
        await decided(ctx, a, "PLACE");
        off();
        const entry = w.sim.orders.find((o) => o.symbolname === "BPCL" && roleOf(o) === "E");
        ctx.expect("S18: the entry is a LIMIT BUY at LTP × 1.002 (₹300.60), never MARKET", entry?.ordertype === "LIMIT" && entry.price === 300.6, entry && { ordertype: entry.ordertype, price: entry.price });
        ctx.expect("S18: the price ran away as the entry was placed", jumpedAt !== null);
        await w.sleepUntil("09:34:10"); // the 30 s entry TTL + one 15 s supervisor tick
        await closedWith(ctx, a, "unfilled");
        const e2 = entry ? w.sim.orders.find((o) => o.orderid === entry.orderid) : undefined;
        ctx.expect("S18: the entry was cancelled at the broker with nothing filled", e2?.status === "cancelled" && e2.filled === 0, e2 && { status: e2.status, filled: e2.filled });
        const net = [...w.sim.net().values()].find((n) => n.symbol === "BPCL")?.qty ?? 0;
        ctx.expect("S18: flat at the broker", net === 0, net);
        ctx.expect("S18: no BPCL stop was ever placed", !w.sim.orders.some((o) => o.symbolname === "BPCL" && roleOf(o) === "S"));
      },
    },
    {
      id: "S19",
      golden: "equity SL-L gap-through (order-type swap)",
      title: "IOC long; the price GAPS below its SL-L's limit (triggered, unfilled) → the exit watchdog reprices the limit → it fills → stop-loss + lockout",
      // A GAP: two waypoints 1 ms apart — the price never trades between 200 and 196 (through the ~198.05
      // trigger AND the ~197.05 limit).
      symbols: [{ symbol: "IOC", token: "1624", price: 200, config: { qty: 5 }, path: [["09:00:00", 200], [goldenAt("09:32:15") - 1, 200], [goldenAt("09:32:15"), 196]] }],
      focus: [["09:30", "09:35"]],
      allowsP1: [{ kind: "alert:P1:stop_gapped_through", from: "09:32:15", to: "09:34:00" }],
      async run(ctx) {
        const { w } = ctx;
        await w.sleepUntil("09:31:30"); // S14's core is back at ~09:31:01
        const a = await w.alert("S19 BUY IOC", { symbol: "IOC", action: "BUY" });
        await decided(ctx, a, "PLACE");
        const p = await openProtected(ctx, a);
        const sl = w.sim.orders.find((o) => o.orderid === p?.sl_order_id);
        ctx.expect("S19: the stop is an SL-L (limit below the trigger)", sl?.ordertype === "STOPLOSS_LIMIT" && sl.price < sl.triggerprice, sl && { ordertype: sl.ordertype, trigger: sl.triggerprice, price: sl.price });
        await w.sleepUntil("09:33:00");
        const c = await closedWith(ctx, a, "stop_loss");
        ctx.expect("S19: P&L < 0", Number(c?.pnl) < 0, c?.pnl);
        const like = `%"positionId":${Number(c?.id)},%`;
        const repriced = w.readDb((db) =>
          db.query<{ n: number }, [string]>("SELECT COUNT(*) AS n FROM audit_log WHERE reason IN ('stop_repriced', 'stop_gap_flatten_sent') AND payload LIKE ?").get(like)!.n,
        );
        ctx.expect("S19: the exit watchdog acted on the gapped equity SL-L (repriced / flattened)", repriced > 0, repriced);
        ctx.expect("S19: IOC locked out for the day", lockedOut(w, "IOC"));
        const net = [...w.sim.net().values()].find((n) => n.symbol === "IOC")?.qty ?? 0;
        ctx.expect("S19: flat at the broker", net === 0, net);
      },
    },
    {
      id: "S07",
      golden: "capital cap",
      title: "an entry costing more than the confirmed capital left is skipped (insufficient_capital)",
      symbols: [{ symbol: "MARUTI", token: "10999", price: 12000, path: flat("MARUTI", 12000), config: { qty: 40 } }],
      focus: [["09:34", "09:35"]],
      async run(ctx) {
        const { w } = ctx;
        await w.sleepUntil("09:34:30");
        const a = await w.alert("S07 BUY MARUTI (₹4.8 L)", { symbol: "MARUTI", action: "BUY" });
        await decided(ctx, a, "SKIP", "insufficient_capital");
      },
    },
    {
      id: "S09",
      golden: "7 (daily-loss halt)",
      title: "a big stop-loss breaches the ₹1 500 daily loss → new entries halt",
      symbols: [
        { symbol: "NTPC", token: "11630", price: 500, path: [["09:00:00", 500], ["09:35:30", 500], ["09:36:00", 490]], config: { qty: 800 } },
        { symbol: "BHARTIARTL", token: "10604", price: 1500, path: flat("BHARTIARTL", 1500) },
      ],
      focus: [["09:35", "09:38"]],
      async run(ctx) {
        const { w } = ctx;
        await w.sleepUntil("09:35:00");
        const a = await w.alert("S09 BUY NTPC ×800", { symbol: "NTPC", action: "BUY" });
        await decided(ctx, a, "PLACE");
        await w.sleepUntil("09:36:45");
        await closedWith(ctx, a, "stop_loss");
        const realized = w.readDb((db) => db.query<{ r: number }, [string]>("SELECT realized_pnl AS r FROM day_state WHERE date = ?").get(IST_DATE(w.now()))?.r ?? 0);
        ctx.expect("S09: realized P&L ≤ −₹1 500", realized <= -1500, realized);
        await w.sleepUntil("09:37:00");
        const b = await w.alert("S09 BUY BHARTIARTL (after the halt)", { symbol: "BHARTIARTL", action: "BUY" });
        await decided(ctx, b, "SKIP", "daily_loss_halt");
      },
    },
    {
      id: "S15",
      golden: "cancel-pending at square-off (R3b H1)",
      title: "at the square-off Angel only ACKS HDFCBANK's cancels (applied 8 s later) and the price crosses the stop meanwhile → no flatten before the cancels are proven, no double sell",
      symbols: [],
      focus: [["14:57", "15:04"]],
      requiresP1: [{ kind: "alert:P1:squareoff_cancel_unproven", from: "15:00:00", to: "15:03:00" }],
      async run(ctx) {
        const { w } = ctx;
        await w.sleepUntil("14:58:00");
        w.sim.cancelLatency((o) => o.symbolname === "HDFCBANK", PENDING_MS);
        const isHdfc = (orderid?: string) => w.sim.orders.find((o) => o.orderid === orderid)?.symbolname === "HDFCBANK";
        // The price falls through the stop (1584) CROSS_AFTER_MS after the LATEST acknowledged-but-pending
        // HDFCBANK cancel, i.e. inside that leg's pending window. The correct core stops at the first
        // unproven cancel (P1) and leaves the stop working: the stop fills, the row closes stop_loss, flat.
        // A core that carries on — cancels the stop too and FLATTENS before either cancel is proven
        // (each proof gives up after ~1–2 s of book re-reads) — sends its square-off, then the
        // still-working stop fills as well: a double sell, a short.
        let crossedAt: number | null = null;
        let timer: ReturnType<SimWorld["clock"]["setTimeout"]> | null = null;
        const off = w.sim.onEvent((e) => {
          if (crossedAt !== null || e.kind !== "cancel_pending" || !isHdfc(e.orderid)) return;
          if (timer) w.clock.clearTimeout(timer);
          timer = w.clock.setTimeout(() => {
            crossedAt = w.now();
            w.paths.addPoints("HDFCBANK", [[crossedAt, 1600], [crossedAt + 500, 1570]]);
          }, CROSS_AFTER_MS);
        });
        await w.sleepUntil("15:03:00");
        off();
        w.sim.cancelLatency(null);
        ctx.expect("S15: a HDFCBANK cancel was acknowledged-but-pending, and the price crossed the stop", crossedAt !== null);
        // When did each pending cancel RESOLVE (cancelled, or filled first)?
        const pendingIds = [...new Set(w.sim.events.filter((e) => e.kind === "cancel_pending" && isHdfc(e.orderid)).map((e) => e.orderid!))];
        const resolvedAt = pendingIds.map((id) => {
          const pend = w.sim.events.find((e) => e.kind === "cancel_pending" && e.orderid === id)!.at;
          const done = w.sim.events.find((e) => e.orderid === id && e.at >= pend && (e.kind === "cancelled" || (e.kind === "filled" && e.detail?.status === "complete")));
          return done?.at ?? null;
        });
        ctx.expect("S15: every pending cancel resolved (cancelled or filled)", resolvedAt.every((t) => t !== null), { pendingIds, resolvedAt });
        const lastResolved = Math.max(...resolvedAt.map((t) => t ?? Infinity));
        const squareOffs = w.sim.orders.filter((o) => o.symbolname === "HDFCBANK" && o.ordertag && parseOrdertag(o.ordertag)?.role === "Q");
        const early = squareOffs.filter((o) => (w.sim.orderMeta(o.orderid)?.placedAt ?? 0) < lastResolved);
        ctx.expect("S15: no square-off order was sent before the pending cancels resolved", early.length === 0, {
          early: early.map((o) => ({ orderid: o.orderid, placedAt: w.hhmmss(w.sim.orderMeta(o.orderid)?.placedAt ?? 0) })),
          lastResolved: Number.isFinite(lastResolved) ? w.hhmmss(lastResolved) : "never",
        });
        const p1 = w.readDb((db) =>
          db.query<{ n: number }, []>("SELECT COUNT(*) AS n FROM audit_log WHERE decision = 'P1' AND reason = 'alert:P1:squareoff_cancel_unproven' AND payload LIKE '%\"symbol\":\"HDFCBANK\"%'").get()?.n ?? 0,
        );
        ctx.expect("S15: the unproven cancel was paged (P1 squareoff_cancel_unproven for HDFCBANK)", p1 > 0, p1);
        const net = [...w.sim.net().values()].find((n) => n.symbol === "HDFCBANK")?.qty ?? 0;
        ctx.expect("S15: HDFCBANK is flat at the broker (no reverse position)", net === 0, net);
        const sells = w.sim.orders.filter((o) => o.symbolname === "HDFCBANK" && o.transactiontype === "SELL" && o.filled > 0).reduce((n, o) => n + o.filled, 0);
        ctx.expect("S15: HDFCBANK sold exactly what it bought (10)", sells === 10, sells);
        const row = w.readDb((db) => db.query<{ status: string; exit_reason: string | null }, []>("SELECT status, exit_reason FROM positions WHERE symbol = 'HDFCBANK' AND status != 'failed' ORDER BY id DESC LIMIT 1").get());
        ctx.expect("S15: the HDFCBANK row is closed (by the stop that filled, or eod)", row?.status === "closed" && (row.exit_reason === "stop_loss" || row.exit_reason === "eod"), row);
      },
    },
    {
      id: "S17",
      golden: "last-entry cut-off (schema default 14:55)",
      title: "an entry after the 14:55 last-entry time is skipped (outside_hours)",
      symbols: [{ symbol: "WIPRO", token: "3787", price: 300, path: flat("WIPRO", 300) }],
      focus: [["14:55", "14:57"]],
      async run(ctx) {
        const { w } = ctx;
        const eff = w.readDb((db) => db.query<{ l: string; s: string }, []>("SELECT last_entry_time AS l, square_off_time AS s FROM settings WHERE id = 1").get());
        ctx.expect("S17: the schema defaults are in force (last entry 14:55, square-off 15:00)", eff?.l === "14:55" && eff?.s === "15:00", eff);
        await w.sleepUntil("14:56:00");
        const a = await w.alert("S17 BUY WIPRO at 14:56", { symbol: "WIPRO", action: "BUY" });
        await decided(ctx, a, "SKIP", "outside_hours");
        ctx.expect("S17: no WIPRO order reached the broker", !w.sim.orders.some((o) => o.symbolname === "WIPRO"));
      },
    },
    {
      id: "S13",
      golden: "14",
      title: "the 15:00 MIS square-off flattens every open position (exit eod), the broker ends flat",
      symbols: [],
      focus: [["14:57", "15:04"]],
      async run(ctx) {
        const { w } = ctx;
        await w.sleepUntil("14:59:30");
        const open = w.readDb((db) => db.query<{ symbol: string }, []>("SELECT symbol FROM positions WHERE status = 'open' ORDER BY symbol").all().map((r) => r.symbol));
        ctx.expect("S13: RELIANCE, HDFCBANK and SBIN are open before 15:00", open.join(",") === "HDFCBANK,RELIANCE,SBIN", open);
        await w.sleepUntil("15:03:00");
        const rows = w.readDb((db) =>
          db.query<{ symbol: string; status: string; exit_reason: string | null }, []>("SELECT symbol, status, exit_reason FROM positions WHERE symbol IN ('RELIANCE','SBIN') AND status != 'failed' ORDER BY id").all(),
        );
        const last = new Map(rows.map((r) => [r.symbol, r]));
        // (HDFCBANK is S15's: its stop is crossed during the pending cancels.)
        for (const s of ["RELIANCE", "SBIN"]) {
          const r = last.get(s);
          ctx.expect(`S13: ${s} closed eod`, r?.status === "closed" && r?.exit_reason === "eod", r);
        }
        const net = [...w.sim.net().values()].filter((n) => n.qty !== 0);
        ctx.expect("S13: the broker is flat on every symbol", net.length === 0, net);
        ctx.expect("S13: no working orders left", w.sim.working().length === 0, w.sim.working().map((o) => `${o.symbolname} ${o.ordertype}`));
      },
    },
  ];
}

/** Cross-scenario handles (S06 opens the positions S12 and S14 act on). Reset per run. */
export const shared: Record<string, AlertResult | undefined> = {};
export function resetShared(): void {
  for (const k of Object.keys(shared)) delete shared[k];
}
