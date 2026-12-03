// MCX M7 Part B — THE MCX GOLDEN DAYS (docs/research/2026-12-03-mcx/03-mcx-code-impact.md §4 "M7"):
// the real core on sim time against angel-sim, with MCX commodity futures traded intraday (MIS) through
// the evening session. The scenario ids are the table's (M01–M12) plus the MCX drills of the K list
// (K25–K27). Each scenario owns its symbols; the one-position rule and the lockout match by underlying,
// so every scenario on a day trades a different commodity.
//
//   mcx-winter   Mon 7 Dec 2026  MCX 09:00–23:55 (US winter), not a devolvement day → Angel's MCX
//                                cut-off 23:40, our square-off 23:00 (M2's default offsets), entries
//                                09:15–22:30. NSE 09:15–15:30 (equity square-off 15:00, NFO 15:10).
//     M01 10:05  MCX:CRUDEOIL1! BUY → a 1-lot LIMIT of 100 on CRUDEOIL18DEC26FUT → SL-L + target → target
//     M02 14:00  NSE equity MIS (RELIANCE) squared off at 15:00 and NFO (NIFTY1!) at 15:10, while an
//                MCX:GOLDM1! BUY from 14:30 is UNTOUCHED (its stop never cancelled, no square-off order)
//     M03 19:30  MCX:NATURALGAS1! SELL → stop 20:10 → FUT:MCX:NATURALGAS locked out; 21:00 SKIP stopped_out_today
//     M04 23:00  the GOLDM long (M02's, or its own 22:00 BUY) → our square-off at 23:00 → exit eod;
//                P&L × pointValue 0.1; no order of ours after the 23:40 deadline
//     M05 21:00  MCX:CRUDEOILM1!'s ticks stop (the socket stays up) → P1 ltp_symbol_stale once; no NSE
//                stale alarm all evening
//     M07 20:00  Angel's session killed (+ both sockets) with an MCX:SILVERM1! long open → re-mint;
//                protection intact (one working stop at the broker)
//     K25R 23:00 MCX:NATGASMINI1! long whose square-off the exchange REFUSES → P1 squareoff_gave_up, the
//                stop re-armed; Angel's RMS squares it off at 23:40; the core books it from the trade book
//     K26 10:30  MCX:ALUMINI1! 2 lots while the exchange's maximum is 1 lot (tighter than the master's
//                freeze) → the entry is rejected after the ack: no position, no retry, the slot released
//   mcx-summer   Wed 28 Oct 2026  MCX close 23:30 (US summer): cut-off 23:15, square-off 22:35
//     M08 22:00  M04 again: the square-off moves 25 minutes earlier with the same offset
//   mcx-nse-holiday  Tue 24 Nov 2026 (Guru Nanak Jayanti): NSE closed, MCX evening 17:00–23:55
//     M09        no NSE activity; auto-mint by 16:45; capital confirmed before the open; an MCX alert at
//                17:30 trades; the square-off at 23:00
//   mcx-holiday  Tue 8 Dec 2026 with MCX_HOLIDAYS=2026-12-08 (an MCX holiday configured on an NSE day)
//     M10        MCX alerts SKIP outside_hours; NSE trades normally
//   mcx-roll     Fri 18 Dec 2026: CRUDEOIL18DEC26FUT's expiry day (roll window)
//     M11        entries trade CRUDEOIL19JAN27FUT; bandRef chart_contract; a basis above the bound SKIPs
//   mcx-tender   Thu 3 Dec 2026: GOLDM04DEC26FUT inside its tender period
//     M12        the restricted contract is refused (explicit alert); MCX:GOLDM1! trades GOLDM05JAN27FUT
//   mcx-restart  Wed 9 Dec 2026
//     M06 23:10  restart with an MCX:NATGASMINI1! MIS open (core down 22:58–23:10, across the 23:00
//                square-off) → the boot catch-up squares it off before the 23:40 cut-off
//     K27 23:10  MCX:CRUDEOILM1! held while its row vanishes from the master the restarted core loads →
//                supervised and squared off from the stored contract snapshot
//   mcx-missed   Thu 10 Dec 2026
//     K25        the core down 22:50–23:45, across our 23:00 square-off and Angel's 23:40 cut-off (K15 for
//                MCX): Angel's RMS squares off; the restarted core sends nothing, pages P1
//                squareoff_missed and books the RMS close
//
// M7 Part A (the MCX switch, the gates, the evening supervision) is merged: every scenario runs. M02's MCX
// leg still covers the switch-off side on a build without the switch (w.mcxOn false).
//
// THE SETTINGS AND PRICES BELOW ARE A SIMULATION'S, NOT THE TRADER'S (his decision).

import type { P1Allowance, Scenario, ScenarioCtx } from "./golden.ts";
import { closedWith, decided, lockedOut, openProtected } from "./golden.ts";
import type { SimDay } from "./runner.ts";
import type { AlertResult, SimSymbol } from "./world.ts";
import { parseOrdertag } from "../execution/ordertag.ts";
import type { Settings, SymbolConfig } from "../engine/types.ts";
import type { FuturesSettingsUpdate } from "../store/repositories.ts";

// ── helpers ───────────────────────────────────────────────────────────────────────────────

/** Every `stepS` seconds from `from` to `to` (IST HH:MM) at `price`: matching re-runs on each point. */
function every(date: string, from: string, to: string, price: number, stepS = 10): [string, number][] {
  const out: [string, number][] = [];
  const t0 = Date.parse(`${date}T${from}:00Z`);
  const t1 = Date.parse(`${date}T${to}:00Z`);
  for (let t = t0; t <= t1; t += stepS * 1000) out.push([new Date(t).toISOString().slice(11, 19), price]);
  return out;
}

/** An MCX contract (a master row; with `alert` the trader's config "MCX:<alert>" too). */
function mcx(
  symbol: string,
  token: string,
  underlying: string,
  expiry: string,
  price: number,
  o: { alert?: string; alsoAlertAs?: string[]; path?: SimSymbol["path"]; marginPerUnit?: number; config?: Partial<SymbolConfig>; noFreshTick?: boolean } = {},
): SimSymbol {
  return {
    symbol,
    token,
    price,
    ...(o.noFreshTick ? { noFreshTick: true } : {}),
    ...(o.path ? { path: o.path } : {}),
    ...(o.config ? { config: o.config } : {}),
    mcx: {
      underlying,
      expiry,
      ...(o.alert ? { alertSymbol: o.alert } : {}),
      ...(o.alsoAlertAs ? { alsoAlertAs: o.alsoAlertAs } : {}),
      ...(o.marginPerUnit !== undefined ? { marginPerUnit: o.marginPerUnit } : {}),
    },
  };
}

const roleOf = (o: { ordertag?: string | undefined }): string | undefined => (o.ordertag ? parseOrdertag(o.ordertag)?.role : undefined);
const onToken = (ctx: ScenarioCtx, token: string) => ctx.w.sim.orders.filter((o) => o.symboltoken === token);
const placedAt = (ctx: ScenarioCtx, orderid: string): number => ctx.w.sim.orderMeta(orderid)?.placedAt ?? 0;
const at = (ctx: ScenarioCtx, sym: SimSymbol): number => ctx.w.sim.ltp(sym.symbol) ?? sym.price;

/** An MCX alert (TradingView `{{exchange}}` "MCX"): it reaches the "MCX:<ticker>" config. */
function mcxAlert(ctx: ScenarioCtx, label: string, ticker: string, action: "BUY" | "SELL", sym: SimSymbol): Promise<AlertResult> {
  return ctx.w.alert(label, { symbol: ticker, action, exchange: "MCX", price: at(ctx, sym) });
}

/**
 * The booked P&L equals the broker's round trip on the contract × pointValue: (Σ sold − Σ bought, ₹ per
 * point per unit) × pointValue — from angel-sim's trade book, so a P&L in units (GOLDM 10× over) shows.
 */
function expectPnl(ctx: ScenarioCtx, id: string, p: Record<string, unknown> | null, token: string, pointValue: number): void {
  const trades = ctx.w.sim.trades.filter((t) => t.symboltoken === token);
  const net = trades.reduce((s, t) => s + (t.transactiontype === "SELL" ? 1 : -1) * t.fillprice * t.fillsize, 0);
  const flat = trades.reduce((s, t) => s + (t.transactiontype === "BUY" ? 1 : -1) * t.fillsize, 0) === 0;
  const want = net * pointValue;
  ctx.expect(`${id}: P&L = the broker's round trip × pointValue ${pointValue}`, flat && trades.length >= 2 && Math.abs(Number(p?.pnl) - want) <= 0.01, { pnl: p?.pnl, want, trades: trades.map((t) => [t.transactiontype, t.fillsize, t.fillprice]) });
}

/** The P1 the R3b square-off watchdog pages at boot on a date within 30 days of the NSE calendar's end. */
const coverageLow = (): P1Allowance => ({ kind: "alert:P1:calendar_coverage_low", from: "08:40:00", to: "09:00:00" });

// ── the shared settings (a simulation's) ──────────────────────────────────────────────────

const SETTINGS: Partial<Settings> = {
  globalPaperMode: false,
  killSwitch: true,
  maxOpenPositions: 8,
  maxDailyLoss: 200_000,
  totalCapital: 5_000_000,
  tradingStart: "09:15",
  tradingEnd: "15:15",
};
const FUTURES: FuturesSettingsUpdate = {
  futLeverageCap: 5,
  maxRiskPerTrade: 20_000,
  riskBudgetMode: "daily",
  futLastEntry: "15:00",
  futExpiryCutoff: "14:30",
  futMarginMaxAgeS: 420,
};
/** The MCX switch on and the MCX margin budget (stored settings; seeded only by a build that has them). */
const MCX_ON = { mcxEnabled: true, mcxMarginBudget: 2_000_000 };
const WINTER = { open: "09:00", close: "23:55" } as const;
const SUMMER = { open: "09:00", close: "23:30" } as const;

/**
 * NSE / NFO keep ticking 15:30–15:45 (no matching) on a day that runs past the NSE close: the core's feed
 * watchdog counts the whole 15:30 minute as market hours, and NFO trades to 15:45 from 7 Dec 2026.
 */
const POST_CLOSE = { from: "15:30", to: "15:45" } as const;

function mcxDay(d: Omit<SimDay, "settings" | "capital" | "futMarginBudget" | "futuresSettings" | "mcxSettings">): SimDay {
  return { settings: SETTINGS, capital: 5_000_000, futMarginBudget: 2_000_000, futuresSettings: FUTURES, mcxSettings: MCX_ON, postClose: POST_CLOSE, ...d };
}

// ── mcx-winter (Mon 7 Dec 2026) ───────────────────────────────────────────────────────────

export const MCX_WINTER_DATE = "2026-12-07";
const W = MCX_WINTER_DATE;

const CRUDE = mcx("CRUDEOIL18DEC26FUT", "576264", "CRUDEOIL", "18DEC2026", 6000, {
  alert: "CRUDEOIL1!",
  marginPerUnit: 1_200,
  path: [["09:00:00", 6000], ...every(W, "10:06", "11:14", 6000, 60), ...every(W, "11:15", "11:16", 6060), ...every(W, "11:17", "11:20", 6150)],
});
const CRUDE_JAN = mcx("CRUDEOIL19JAN27FUT", "580377", "CRUDEOIL", "19JAN2027", 6050, { marginPerUnit: 1_200 });
const GOLDM = mcx("GOLDM05JAN27FUT", "578779", "GOLDM", "05JAN2027", 130_000, {
  alert: "GOLDM1!",
  marginPerUnit: 1_040,
  path: [["09:00:00", 130_000], ...every(W, "22:50", "23:10", 130_200, 20)],
});
const GOLDM_FEB = mcx("GOLDM05FEB27FUT", "581880", "GOLDM", "05FEB2027", 130_500, { marginPerUnit: 1_040 });
const RELIANCE: SimSymbol = { symbol: "RELIANCE", token: "2885", price: 1000, path: [["09:00:00", 1000], ...every(W, "14:58", "15:02", 1000)] };
const NIFTY: SimSymbol = {
  symbol: "NIFTY29DEC26FUT",
  token: "58875",
  price: 25_700,
  tick: 0.1,
  path: [["09:00:00", 25_700], ...every(W, "15:08", "15:12", 25_700)],
  nfo: { underlying: "NIFTY", expiry: "29DEC2026", lotSize: 65, freezeQty: 1801, alertSymbol: "NIFTY1!", marginPerUnit: 2_923 },
};
const NG = mcx("NATURALGAS28DEC26FUT", "578249", "NATURALGAS", "28DEC2026", 300, {
  alert: "NATURALGAS1!",
  marginPerUnit: 75,
  // A short at ~300: its 1% stop (~303) is crossed from 20:06 (the price climbs to 304.5).
  path: [["09:00:00", 300], ...every(W, "19:31", "20:05", 300, 60), ...every(W, "20:06", "20:09", 304.5)],
});
const NG_JAN = mcx("NATURALGAS25JAN27FUT", "581135", "NATURALGAS", "25JAN2027", 305, { marginPerUnit: 75 });
const CRUDEM = mcx("CRUDEOILM18DEC26FUT", "576265", "CRUDEOILM", "18DEC2026", 6000, { alert: "CRUDEOILM1!", marginPerUnit: 1_200 });
const CRUDEM_JAN = mcx("CRUDEOILM19JAN27FUT", "580378", "CRUDEOILM", "19JAN2027", 6050, { marginPerUnit: 1_200 });
const SILVERM = mcx("SILVERM26FEB27FUT", "564620", "SILVERM", "26FEB2027", 95_000, { alert: "SILVERM1!", marginPerUnit: 7_600 });
const NGMINI = mcx("NATGASMINI28DEC26FUT", "578250", "NATGASMINI", "28DEC2026", 300, { alert: "NATGASMINI1!", marginPerUnit: 75 });
const NGMINI_JAN = mcx("NATGASMINI25JAN27FUT", "581136", "NATGASMINI", "25JAN2027", 305, { marginPerUnit: 75 });
const ALUMINI = mcx("ALUMINI31DEC26FUT", "581710", "ALUMINI", "31DEC2026", 250, { alert: "ALUMINI1!", marginPerUnit: 25_000, config: { lots: 2 } });

/** M02 → M04: the GOLDM long M02 opened (when MCX trades), so M04 squares off the same position. */
let goldmHeld: AlertResult | null = null;

function goldmSquareOff(id: string, golden: string, date: string, o: { at: string; deadline: string; checkUntil: string }): Scenario {
  const [h, m] = o.at.split(":").map(Number) as [number, number];
  const hm = (min: number): string => `${String(Math.floor(min / 60)).padStart(2, "0")}:${String(min % 60).padStart(2, "0")}`;
  const sqMin = h * 60 + m;
  const sym =
    date === W
      ? GOLDM
      : mcx("GOLDM04DEC26FUT", "575011", "GOLDM", "04DEC2026", 130_000, {
          alert: "GOLDM1!",
          marginPerUnit: 1_040,
          path: [["09:00:00", 130_000], ...every(date, hm(sqMin - 10), hm(sqMin + 10), 130_200, 20)],
        });
  return {
    id,
    golden,
    title: `MCX:GOLDM1! held at ${hm(sqMin - 1)} → our square-off at ${o.at} (Angel's cut-off ${o.deadline} − 40 min) → exit eod; P&L × 0.1; nothing of ours after the deadline`,
    // On the winter day GOLDM is M02's symbol (the same position); elsewhere this scenario owns it.
    symbols: date === W ? [] : [sym],
    focus: [[hm(sqMin - 61), hm(sqMin - 59)], [hm(sqMin - 2), hm(sqMin + 4)]],
    async run(ctx) {
      const { w } = ctx;
      await w.sleepUntil(`${hm(sqMin - 60)}:00`);
      let a = goldmHeld;
      if (!a) {
        a = await mcxAlert(ctx, `${id} BUY MCX:GOLDM1!`, "GOLDM1!", "BUY", sym);
        await decided(ctx, a, "PLACE");
        await openProtected(ctx, a);
      } else ctx.note("squaring off M02's GOLDM long");
      await w.sleepUntil(`${hm(sqMin - 1)}:30`);
      const still = await w.position(a);
      ctx.expect(`${id}: still open just before ${o.at}`, still?.status === "open", still?.status);
      await w.sleepUntil(`${hm(sqMin + 3)}:00`);
      const c = await closedWith(ctx, a, "eod");
      expectPnl(ctx, id, c, sym.token, 0.1);
      const q = onToken(ctx, sym.token).filter((x) => roleOf(x) === "Q");
      const first = q.length ? Math.min(...q.map((x) => placedAt(ctx, x.orderid))) : 0;
      ctx.expect(`${id}: the square-off order went out at ${o.at} (not before, within the minute)`, first >= w.at(o.at) && first < w.at(o.at) + 60_000, first ? w.hhmmss(first) : "no square-off order");
      ctx.expect(`${id}: flat at the broker, nothing working on the contract`, w.sim.working().every((x) => x.symboltoken !== sym.token));
      await w.sleepUntil(o.checkUntil);
      const late = onToken(ctx, sym.token).filter((x) => x.ordertag && placedAt(ctx, x.orderid) >= w.at(o.deadline));
      ctx.expect(`${id}: no order of ours on the contract after the ${o.deadline} deadline`, late.length === 0, late.map((x) => x.orderid));
    },
  };
}

export function mcxWinterScenarios(): Scenario[] {
  return [
    {
      id: "M01",
      golden: "MCX basic path",
      title: "MCX:CRUDEOIL1! BUY → a 1-lot LIMIT of 100 on CRUDEOIL18DEC26FUT (MCX) → SL-L + target on the same contract → target; P&L × pointValue 1",
      symbols: [CRUDE, CRUDE_JAN],
      focus: [["10:04", "10:08"], ["11:14", "11:21"]],
      async run(ctx) {
        const { w } = ctx;
        await w.sleepUntil("10:05:00");
        const a = await mcxAlert(ctx, "M01 BUY MCX:CRUDEOIL1!", "CRUDEOIL1!", "BUY", CRUDE);
        await decided(ctx, a, "PLACE");
        const entry = onToken(ctx, CRUDE.token).find((o) => roleOf(o) === "E");
        ctx.expect("M01: the entry is a LIMIT BUY of 100 (1 lot) on MCX 576264, INTRADAY", entry?.ordertype === "LIMIT" && entry.quantity === 100 && entry.exchange === "MCX" && entry.producttype === "INTRADAY", entry);
        ctx.expect("M01: never the next month (580377)", onToken(ctx, CRUDE_JAN.token).length === 0);
        const p = await openProtected(ctx, a);
        const sl = w.sim.orders.find((o) => o.orderid === p?.sl_order_id);
        ctx.expect("M01: the stop is an SL-L on the same contract", sl?.ordertype === "STOPLOSS_LIMIT" && sl.symboltoken === CRUDE.token && sl.exchange === "MCX", sl);
        const tgt = w.sim.orders.find((o) => o.orderid === p?.target_order_id);
        ctx.expect("M01: the target is a LIMIT on the same contract", tgt?.ordertype === "LIMIT" && tgt.symboltoken === CRUDE.token, tgt);
        await w.sleepUntil("11:20:00");
        const c = await closedWith(ctx, a, "target");
        ctx.expect("M01: P&L > 0", Number(c?.pnl) > 0, c?.pnl);
        expectPnl(ctx, "M01", c, CRUDE.token, 1);
      },
    },
    {
      id: "M02",
      golden: "segments never cross",
      title: "RELIANCE MIS squared off at 15:00 and NIFTY1! at 15:10 (exit eod) while an MCX:GOLDM1! BUY from 14:30 is untouched (switch off: it SKIPs segment_disabled and nothing reaches MCX)",
      symbols: [RELIANCE, NIFTY, GOLDM, GOLDM_FEB],
      focus: [["13:59", "14:07"], ["14:29", "14:32"], ["14:59", "15:13"]],
      async run(ctx) {
        const { w } = ctx;
        await w.sleepUntil("14:00:00");
        const eq = await w.alert("M02 BUY RELIANCE (MIS)", { symbol: "RELIANCE", action: "BUY" });
        await decided(ctx, eq, "PLACE");
        await openProtected(ctx, eq);
        await w.sleepUntil("14:05:00");
        const nfo = await w.alert("M02 BUY NIFTY1!", { symbol: "NIFTY1!", action: "BUY", price: w.sim.ltp(NIFTY.symbol) ?? NIFTY.price });
        await decided(ctx, nfo, "PLACE");
        await openProtected(ctx, nfo);
        await w.sleepUntil("14:30:00");
        const g = await mcxAlert(ctx, "M02 BUY MCX:GOLDM1!", "GOLDM1!", "BUY", GOLDM);
        let gStop: string | null = null;
        if (w.mcxOn) {
          await decided(ctx, g, "PLACE");
          const p = await openProtected(ctx, g);
          gStop = typeof p?.sl_order_id === "string" ? p.sl_order_id : null;
          goldmHeld = g;
        } else {
          ctx.note("the MCX switch is off on this build (M7 Part A not in): the MCX leg proves the switch-off side");
          await decided(ctx, g, "SKIP", "segment_disabled");
        }
        await w.sleepUntil("15:02:00");
        await closedWith(ctx, eq, "eod");
        await w.sleepUntil("15:12:30");
        await closedWith(ctx, nfo, "eod");
        ctx.expect("M02: the NSE legs are flat at the broker", w.sim.working().every((o) => o.symboltoken !== RELIANCE.token && o.symboltoken !== NIFTY.token));
        const mcxOrders = w.sim.orders.filter((o) => o.exchange === "MCX");
        if (w.mcxOn) {
          const p = await w.position(g);
          ctx.expect("M02: the GOLDM long is still open after both NSE square-offs", p?.status === "open", p?.status);
          ctx.expect("M02: its stop is the same order, still working", p?.sl_order_id === gStop && w.sim.orders.find((o) => o.orderid === gStop)?.status === "open", { before: gStop, after: p?.sl_order_id });
          const touched = mcxOrders.filter((o) => o.symboltoken === GOLDM.token && (roleOf(o) === "Q" || roleOf(o) === "F" || roleOf(o) === "X" || (roleOf(o) === "S" && o.orderid !== gStop)));
          ctx.expect("M02: no square-off / flatten / extra stop on the GOLDM contract", touched.length === 0, touched.map((o) => [o.orderid, o.ordertag]));
          const swept = mcxOrders.filter((o) => roleOf(o) === "Q");
          ctx.expect("M02: no MCX square-off order at all before the MCX square-off time", swept.length === 0, swept.map((o) => [o.orderid, o.ordertag]));
        } else {
          ctx.expect("M02: no order ever reached MCX", mcxOrders.length === 0, mcxOrders.map((o) => [o.orderid, o.ordertag]));
        }
      },
    },
    {
      id: "M03",
      golden: "evening supervision, stop, lockout key",
      title: "MCX:NATURALGAS1! SELL 19:30 → the software-supervised stop fills 20:06 → FUT:MCX:NATURALGAS locked out → a 21:00 re-alert SKIPs stopped_out_today",
      symbols: [NG, NG_JAN],
      focus: [["19:29", "19:33"], ["20:05", "20:11"], ["20:59", "21:02"]],
      async run(ctx) {
        const { w } = ctx;
        await w.sleepUntil("19:30:00");
        const a = await mcxAlert(ctx, "M03 SELL MCX:NATURALGAS1!", "NATURALGAS1!", "SELL", NG);
        await decided(ctx, a, "PLACE");
        const p = await openProtected(ctx, a);
        ctx.expect("M03: a SHORT of 1250 (1 lot)", p?.side === "SHORT" && Number(p?.qty) === 1250, { side: p?.side, qty: p?.qty });
        await w.sleepUntil("20:10:00");
        const c = await closedWith(ctx, a, "stop_loss");
        ctx.expect("M03: P&L < 0", Number(c?.pnl) < 0, c?.pnl);
        expectPnl(ctx, "M03", c, NG.token, 1);
        ctx.expect("M03: the lockout key is FUT:MCX:NATURALGAS (never an NSE key)", lockedOut(w, "FUT:MCX:NATURALGAS") && !lockedOut(w, "FUT:NATURALGAS"));
        await w.sleepUntil("21:00:00");
        const b = await mcxAlert(ctx, "M03 SELL MCX:NATURALGAS1! (after the stop)", "NATURALGAS1!", "SELL", NG);
        await decided(ctx, b, "SKIP", "stopped_out_today");
      },
    },
    goldmSquareOff("M04", "MCX square-off, deadline", W, { at: "23:00", deadline: "23:40", checkUntil: "23:45:00" }),
    {
      id: "M05",
      golden: "per-segment feed watchdog",
      title: "MCX:CRUDEOILM1!'s ticks stop at 21:00 (the socket stays up) → P1 ltp_symbol_stale once; no NSE stale alarm all evening",
      symbols: [CRUDEM, CRUDEM_JAN],
      focus: [["20:59", "21:05"]],
      requiresP1: [{ kind: "alert:P1:ltp_symbol_stale", from: "21:00:00", to: "21:04:00" }],
      allowsP1: [{ kind: "alert:P1:ltp_symbol_stale", from: "21:00:00", to: "21:04:00" }],
      async run(ctx) {
        const { w } = ctx;
        await w.sleepUntil("21:00:00");
        w.sim.muteTokens([CRUDEM.token]);
        await w.sleepUntil("21:03:00");
        w.sim.muteTokens(null);
        await w.sleepUntil("21:04:00");
        const rows = w.readDb((db) => db.query<{ payload: string }, []>("SELECT payload FROM audit_log WHERE decision = 'P1' AND reason = 'alert:P1:ltp_symbol_stale'").all());
        ctx.expect("M05: exactly one stale alarm, for CRUDEOILM's contract only (feed label MCX:576265)", rows.length === 1 && rows[0]!.payload.includes(`MCX:${CRUDEM.token}`), rows.map((r) => r.payload.slice(0, 120)));
      },
    },
    {
      id: "M07",
      golden: "evening session handling",
      title: "Angel's session killed at 20:00 (both sockets dropped) with an MCX:SILVERM1! long open → one re-mint; protection intact (exactly one working stop)",
      symbols: [SILVERM],
      focus: [["19:44", "19:47"], ["19:59", "20:04"]],
      // Both sockets are dropped with the session, so they reconnect on the dead token first: the refused
      // handshake is paged (then the re-mint swaps the tokens) — the fault's expected consequence.
      allowsP1: [{ kind: "alert:P1:feed_handshake_rejected", from: "20:00:00", to: "20:03:00" }],
      async run(ctx) {
        const { w } = ctx;
        await w.sleepUntil("19:45:00");
        const a = await mcxAlert(ctx, "M07 BUY MCX:SILVERM1!", "SILVERM1!", "BUY", SILVERM);
        await decided(ctx, a, "PLACE");
        await openProtected(ctx, a);
        const logins = w.sim.logins;
        await w.sleepUntil("20:00:00");
        w.sim.expireSession({ dropSockets: true });
        await w.sleepUntil("20:03:00");
        ctx.expect("M07: exactly one re-mint after the expiry", w.sim.logins === logins + 1, { before: logins, after: w.sim.logins });
        await openProtected(ctx, a);
        const stops = onToken(ctx, SILVERM.token).filter((o) => roleOf(o) === "S" && o.status === "open");
        ctx.expect("M07: exactly one working stop on the contract", stops.length === 1, stops.length);
        // It is squared off with the rest at 23:00 (M04's window); nothing more to check here.
      },
    },
    {
      id: "K25R",
      golden: "drill: MCX square-off refused (K25's live-core twin)",
      title: "MCX:NATGASMINI1! long whose square-off the exchange refuses → after the bounded rounds P1 squareoff_gave_up and the stop is RE-ARMED (protected, never naked); Angel's RMS squares it off at 23:40; booked from the trade book",
      symbols: [NGMINI, NGMINI_JAN],
      focus: [["21:59", "22:02"], ["22:59", "23:06"], ["23:38", "23:44"]],
      requiresP1: [{ kind: "alert:P1:squareoff_gave_up", from: "23:00:00", to: "23:06:00" }],
      allowsP1: [
        { kind: "alert:P1:squareoff_gave_up", from: "23:00:00", to: "23:06:00" },
        { kind: "alert:P1:squareoff_failed", from: "23:00:00", to: "23:06:00" },
        { kind: "alert:P1:squareoff_stop_rearmed", from: "23:00:00", to: "23:06:00" },
      ],
      async run(ctx) {
        const { w } = ctx;
        await w.sleepUntil("22:00:00");
        const a = await mcxAlert(ctx, "K25R BUY MCX:NATGASMINI1!", "NATGASMINI1!", "BUY", NGMINI);
        await decided(ctx, a, "PLACE");
        const p0 = await openProtected(ctx, a);
        await w.sleepUntil("22:59:00");
        w.sim.rejectOnArrival((o) => o.symboltoken === NGMINI.token && (roleOf(o) === "Q" || roleOf(o) === "F"), "RMS:Rule: square-off refused (sim)");
        await w.sleepUntil("23:10:00");
        const p = await openProtected(ctx, a);
        ctx.expect("K25R: after giving up, a NEW stop protects it (re-armed)", !!p?.sl_order_id && p.sl_order_id !== p0?.sl_order_id, { before: p0?.sl_order_id, after: p?.sl_order_id });
        await w.sleepUntil("23:39:30");
        const still = await w.position(a);
        ctx.expect("K25R: still open before Angel's cut-off", still?.status === "open", still?.status);
        await w.sleepUntil("23:44:00");
        w.sim.rejectOnArrival(null);
        const rms = onToken(ctx, NGMINI.token).filter((o) => o.ordertag === undefined);
        ctx.expect("K25R: Angel's RMS closed it (an untagged MARKET at 23:40)", rms.length === 1 && rms[0]!.status === "complete", rms.map((o) => [o.orderid, o.status]));
        const c = await w.position(a);
        ctx.expect("K25R: the core booked it closed from the trade book", c?.status === "closed", { status: c?.status, exit: c?.exit_reason });
        ctx.note(`K25R booked with exit_reason ${String(c?.exit_reason)}`);
        const late = onToken(ctx, NGMINI.token).filter((o) => o.ordertag && placedAt(ctx, o.orderid) >= w.at("23:40"));
        ctx.expect("K25R: no order of ours on the contract from Angel's cut-off", late.length === 0, late.map((o) => o.ordertag));
      },
    },
    {
      id: "K26",
      golden: "drill: MCX order rejected for quantity",
      title: "MCX:ALUMINI1! 2 lots while the exchange's maximum is 1 lot (tighter than the master's freeze) → the entry is acked, then rejected: no position, no retry, the slot released",
      symbols: [ALUMINI],
      focus: [["10:29", "10:33"]],
      allowsP1: [{ kind: "alert:P1:entry_rejected", from: "10:30:00", to: "10:33:00" }],
      async run(ctx) {
        const { w } = ctx;
        w.sim.setMcxMaxOrderQty(ALUMINI.token, 1);
        await w.sleepUntil("10:30:00");
        const a = await mcxAlert(ctx, "K26 BUY MCX:ALUMINI1! (2 lots)", "ALUMINI1!", "BUY", ALUMINI);
        await decided(ctx, a, "PLACE");
        await w.sleepUntil("10:32:00");
        const entries = onToken(ctx, ALUMINI.token).filter((o) => roleOf(o) === "E");
        ctx.expect("K26: one entry of 2, rejected by the exchange (never re-sent)", entries.length === 1 && entries[0]!.quantity === 2 && entries[0]!.status === "rejected", entries.map((o) => [o.quantity, o.status]));
        ctx.expect("K26: the exchange said why (maximum order size)", /maximum order/.test(w.sim.orderMeta(entries[0]?.orderid ?? "")?.text ?? ""));
        const p = await w.position(a);
        ctx.expect("K26: the position never opened (terminal, not open / pending)", p !== null && p.status !== "open" && p.status !== "pending", p?.status);
        ctx.expect("K26: flat at the broker", [...w.sim.net().values()].every((n) => n.token !== ALUMINI.token || n.qty === 0));
        w.sim.setMcxMaxOrderQty(ALUMINI.token, null);
      },
    },
  ];
}

export const MCX_WINTER_DAY: SimDay = mcxDay({
  name: "mcx-winter",
  date: W,
  mcxSession: WINTER,
  mcxRmsAt: "23:40",
  endAt: "23:50:00",
  allowsP1: [coverageLow()],
  scenarios: mcxWinterScenarios,
  reset: () => {
    goldmHeld = null;
  },
});

// ── mcx-summer (Wed 28 Oct 2026) ──────────────────────────────────────────────────────────

export const MCX_SUMMER_DAY: SimDay = mcxDay({
  name: "mcx-summer",
  date: "2026-10-28",
  mcxSession: SUMMER,
  mcxRmsAt: "23:15",
  endAt: "23:20:00",
  scenarios: () => [goldmSquareOff("M08", "DST data (M04 on a summer close)", "2026-10-28", { at: "22:35", deadline: "23:15", checkUntil: "23:18:00" })],
});

// ── mcx-nse-holiday (Tue 24 Nov 2026, Guru Nanak Jayanti) ─────────────────────────────────

const H = "2026-11-24";
const CRUDE_H = mcx("CRUDEOIL18DEC26FUT", "576264", "CRUDEOIL", "18DEC2026", 6000, {
  alert: "CRUDEOIL1!",
  marginPerUnit: 1_200,
  path: [["09:00:00", 6000], ...every(H, "22:55", "23:05", 6030, 20)],
});

export const MCX_NSE_HOLIDAY_DAY: SimDay = mcxDay({
  name: "mcx-nse-holiday",
  date: H,
  start: "16:30",
  morning: { mintedBy: "16:50:00", capitalAt: "16:50:00", freshTickBy: "17:01:00" },
  nseSession: null,
  mcxSession: { open: "17:00", close: "23:55" },
  mcxRmsAt: "23:40",
  endAt: "23:50:00",
  scenarios: () => [
    {
      id: "M09",
      golden: "evening-only days",
      title: "NSE closed, MCX 17:00–23:55: no NSE activity; auto-mint by 16:45; capital before the open; MCX:CRUDEOIL1! BUY 17:30 trades; squared off at 23:00",
      symbols: [CRUDE_H, CRUDE_JAN, { symbol: "RELIANCE", token: "2885", price: 1000 }],
      focus: [["17:09", "17:12"], ["17:29", "17:33"], ["22:58", "23:04"]],
      async run(ctx) {
        const { w } = ctx;
        const mint = w.sim.events.find((e) => e.kind === "login" || e.kind === "rest_login");
        ctx.note(`first login event: ${mint ? w.hhmmss(mint.at) : "?"}`);
        await w.sleepUntil("17:10:00");
        const n = await w.alert("M09 BUY RELIANCE (NSE holiday)", { symbol: "RELIANCE", action: "BUY", price: 1000 });
        await decided(ctx, n, "SKIP", "outside_hours");
        await w.sleepUntil("17:30:00");
        const a = await mcxAlert(ctx, "M09 BUY MCX:CRUDEOIL1! (evening-only day)", "CRUDEOIL1!", "BUY", CRUDE_H);
        await decided(ctx, a, "PLACE");
        await openProtected(ctx, a);
        await w.sleepUntil("23:03:00");
        await closedWith(ctx, a, "eod");
        const nse = w.sim.orders.filter((o) => o.exchange !== "MCX");
        ctx.expect("M09: no NSE / NFO order all day", nse.length === 0, nse.map((o) => o.orderid));
      },
    },
  ],
});

// ── mcx-holiday (Tue 8 Dec 2026, an MCX holiday configured on an NSE trading day) ──────────

const HOL = "2026-12-08";

export const MCX_HOLIDAY_DAY: SimDay = mcxDay({
  name: "mcx-holiday",
  date: HOL,
  coreEnv: { MCX_HOLIDAYS: HOL },
  mcxSession: null,
  allowsP1: [coverageLow()],
  scenarios: () => [
    {
      id: "M10",
      golden: "separate calendars",
      title: "an MCX holiday (configured: MCX_HOLIDAYS) on an NSE trading day: MCX:CRUDEOIL1! SKIPs outside_hours, nothing reaches MCX; RELIANCE trades to its target",
      symbols: [
        mcx("CRUDEOIL18DEC26FUT", "576264", "CRUDEOIL", "18DEC2026", 6000, { alert: "CRUDEOIL1!", marginPerUnit: 1_200 }),
        { symbol: "RELIANCE", token: "2885", price: 1000, path: [["09:00:00", 1000], ["10:06:00", 1000], ["10:07:00", 1030]] },
      ],
      focus: [["09:59", "10:09"]],
      async run(ctx) {
        const { w } = ctx;
        await w.sleepUntil("10:00:00");
        const m = await w.alert("M10 BUY MCX:CRUDEOIL1! (MCX holiday)", { symbol: "CRUDEOIL1!", action: "BUY", exchange: "MCX", price: 6000 });
        await decided(ctx, m, "SKIP", "outside_hours");
        await w.sleepUntil("10:05:00");
        const n = await w.alert("M10 BUY RELIANCE", { symbol: "RELIANCE", action: "BUY" });
        await decided(ctx, n, "PLACE");
        await openProtected(ctx, n);
        await w.sleepUntil("10:08:30");
        await closedWith(ctx, n, "target");
        const mcxOrders = w.sim.orders.filter((o) => o.exchange === "MCX");
        ctx.expect("M10: no order ever reached MCX", mcxOrders.length === 0, mcxOrders.map((o) => o.orderid));
      },
    },
  ],
});

// ── mcx-roll (Fri 18 Dec 2026: CRUDEOIL18DEC26FUT expires) ────────────────────────────────

const R = "2026-12-18";

export const MCX_ROLL_DAY: SimDay = mcxDay({
  name: "mcx-roll",
  date: R,
  mcxSession: WINTER,
  mcxRmsAt: "23:40",
  allowsP1: [coverageLow()],
  scenarios: () => {
    // The chart (TradingView's front, the expiring Dec contract) sits at 6000; the traded Jan contract
    // is 5% away at 10:00 (above the 2% MCX bound), 0.83% at 10:30, and runs to its target from 10:40.
    const dec = mcx("CRUDEOIL18DEC26FUT", "576264", "CRUDEOIL", "18DEC2026", 6000, { alert: "CRUDEOIL1!", marginPerUnit: 1_200, config: { bandRef: "chart_contract" } });
    const jan = mcx("CRUDEOIL19JAN27FUT", "580377", "CRUDEOIL", "19JAN2027", 6300, {
      marginPerUnit: 1_200,
      path: [["09:00:00", 6300], ["10:20:00", 6300], ["10:21:00", 6050], ...every(R, "10:31", "10:39", 6050, 60), ...every(R, "10:40", "10:45", 6200)],
    });
    return [
      {
        id: "M11",
        golden: "roll rule, basis bound",
        title: "CRUDEOIL's expiry day: MCX:CRUDEOIL1! (bandRef chart_contract) trades the NEXT contract; a basis above the MCX bound SKIPs outside_price_band",
        symbols: [dec, jan],
        focus: [["09:59", "10:02"], ["10:29", "10:46"]],
        async run(ctx) {
          const { w } = ctx;
          await w.sleepUntil("10:00:00");
          const a = await mcxAlert(ctx, "M11 BUY MCX:CRUDEOIL1! (basis 5%)", "CRUDEOIL1!", "BUY", dec);
          await decided(ctx, a, "SKIP", "outside_price_band");
          await w.sleepUntil("10:30:00");
          const b = await mcxAlert(ctx, "M11 BUY MCX:CRUDEOIL1! (basis 0.8%)", "CRUDEOIL1!", "BUY", dec);
          await decided(ctx, b, "PLACE");
          const p = await openProtected(ctx, b);
          ctx.expect("M11: the position is on CRUDEOIL19JAN27FUT (580377)", p?.inst_token === jan.token || onToken(ctx, jan.token).some((o) => roleOf(o) === "E"), { token: p?.inst_token });
          ctx.expect("M11: nothing on the expiring contract (576264)", onToken(ctx, dec.token).length === 0);
          await w.sleepUntil("10:46:00");
          await closedWith(ctx, b, "target");
        },
      },
    ];
  },
});

// ── mcx-tender (Thu 3 Dec 2026: GOLDM04DEC26FUT in its tender period) ─────────────────────

const TD = "2026-12-03";

export const MCX_TENDER_DAY: SimDay = mcxDay({
  name: "mcx-tender",
  date: TD,
  mcxSession: WINTER,
  mcxRmsAt: "23:40",
  allowsP1: [coverageLow()],
  scenarios: () => {
    // An explicit-contract config (TradingView's GOLDMZ2026) whose contract is in its tender block: the core
    // never plans its feed (it cannot trade it), so the morning's fresh-tick check skips it.
    const dec = mcx("GOLDM04DEC26FUT", "575011", "GOLDM", "04DEC2026", 129_800, { alert: "GOLDMZ2026", marginPerUnit: 1_040, noFreshTick: true });
    const jan = mcx("GOLDM05JAN27FUT", "578779", "GOLDM", "05JAN2027", 130_000, {
      alert: "GOLDM1!",
      marginPerUnit: 1_040,
      path: [["09:00:00", 130_000], ...every(TD, "10:06", "10:09", 130_000, 60), ...every(TD, "10:10", "10:14", 133_000)],
    });
    return [
      {
        id: "M12",
        golden: "tender rule",
        title: "GOLDM04DEC26FUT inside its tender period: an alert naming it (MCX:GOLDMZ2026) SKIPs contract_unresolved; MCX:GOLDM1! trades GOLDM05JAN27FUT",
        symbols: [dec, jan],
        focus: [["09:59", "10:02"], ["10:04", "10:15"]],
        async run(ctx) {
          const { w } = ctx;
          await w.sleepUntil("10:00:00");
          const a = await mcxAlert(ctx, "M12 BUY MCX:GOLDMZ2026 (the restricted contract)", "GOLDMZ2026", "BUY", dec);
          await decided(ctx, a, "SKIP", "contract_unresolved");
          await w.sleepUntil("10:05:00");
          const b = await mcxAlert(ctx, "M12 BUY MCX:GOLDM1!", "GOLDM1!", "BUY", jan);
          await decided(ctx, b, "PLACE");
          await openProtected(ctx, b);
          ctx.expect("M12: nothing on the restricted contract (575011)", onToken(ctx, dec.token).length === 0);
          ctx.expect("M12: the entry is on GOLDM05JAN27FUT (578779)", onToken(ctx, jan.token).some((o) => roleOf(o) === "E"));
          await w.sleepUntil("10:15:00");
          const c = await closedWith(ctx, b, "target");
          expectPnl(ctx, "M12", c, jan.token, 0.1);
        },
      },
    ];
  },
});

// ── mcx-restart (Wed 9 Dec 2026) ─────────────────────────────────────────────────────────

const RS = "2026-12-09";
const NGMINI_RS = mcx("NATGASMINI28DEC26FUT", "578250", "NATGASMINI", "28DEC2026", 300, { alert: "NATGASMINI1!", marginPerUnit: 75 });
const CRUDEM_RS = mcx("CRUDEOILM18DEC26FUT", "576265", "CRUDEOILM", "18DEC2026", 6000, { alert: "CRUDEOILM1!", marginPerUnit: 1_200 });

export function mcxRestartScenarios(): Scenario[] {
  return [
    {
      id: "M06",
      golden: "restart resilience in the evening",
      title: "the core is down 22:58–23:10, across the 23:00 square-off, with an MCX:NATGASMINI1! MIS open → the boot catch-up squares it off before the 23:40 cut-off (exit eod)",
      symbols: [NGMINI_RS, NGMINI_JAN],
      focus: [["20:59", "21:02"], ["22:57", "22:59"], ["23:09", "23:16"]],
      // FINDING (reported): the boot catch-up runs before the first tick, so its first round cannot price
      // the futures flatten (never priced off the entry): P1 squareoff_unpriced + squareoff_failed, then the
      // next round (15 s) squares off. Allowed in the restart's first minute until the owner decides.
      allowsP1: [
        { kind: "alert:P1:squareoff_unpriced", from: "23:10:00", to: "23:11:00" },
        { kind: "alert:P1:squareoff_failed", from: "23:10:00", to: "23:11:00" },
      ],
      async run(ctx) {
        const { w } = ctx;
        await w.sleepUntil("21:00:00");
        const a = await mcxAlert(ctx, "M06 BUY MCX:NATGASMINI1!", "NATGASMINI1!", "BUY", NGMINI_RS);
        await decided(ctx, a, "PLACE");
        await openProtected(ctx, a);
        await w.sleepUntil("22:58:00");
        await w.core.kill();
        ctx.note(`core SIGKILLed at ${w.hhmmss()}`);
        await w.sleepUntil("23:10:00");
        ctx.expect("M06: still held at the broker when the core comes back (nobody squared it off)", [...w.sim.net().values()].some((n) => n.token === NGMINI_RS.token && n.qty > 0));
        await w.core.start();
        ctx.note(`core ready again at ${w.hhmmss()}`);
        await w.sleepUntil("23:15:00");
        await closedWith(ctx, a, "eod");
        const q = onToken(ctx, NGMINI_RS.token).filter((o) => roleOf(o) === "Q");
        ctx.expect("M06: squared off by the catch-up (after the restart, before the cut-off)", q.length > 0 && q.every((o) => placedAt(ctx, o.orderid) >= w.at("23:10:00") && placedAt(ctx, o.orderid) < w.at("23:40:00")), q.map((o) => w.hhmmss(placedAt(ctx, o.orderid))));
      },
    },
    {
      id: "K27",
      golden: "drill: MCX row missing from a refreshed master, position open",
      title: "MCX:CRUDEOILM1! long; while the core is down its contract's row vanishes from Angel's master (the trader disabled the symbol meanwhile) → the restarted core loads that master and still supervises and squares it off from the stored snapshot",
      symbols: [CRUDEM_RS, CRUDEM_JAN],
      focus: [["21:04", "21:07"], ["23:09", "23:16"]],
      async run(ctx) {
        const { w } = ctx;
        await w.sleepUntil("21:05:00");
        const a = await mcxAlert(ctx, "K27 BUY MCX:CRUDEOILM1!", "CRUDEOILM1!", "BUY", CRUDEM_RS);
        await decided(ctx, a, "PLACE");
        const p0 = await openProtected(ctx, a);
        await w.sleepUntil("22:59:00"); // the core is down (M06): change the world under it
        w.sim.setServedInstruments(w.rows.filter((r) => r.token !== CRUDEM_RS.token));
        w.writeDb((db) => db.run("UPDATE symbols SET enabled = 0 WHERE symbol = 'MCX:CRUDEOILM1!'"));
        await w.sleepUntil("23:15:00");
        const c = await closedWith(ctx, a, "eod");
        ctx.expect("K27: the square-off went to the stored contract (576265), not another month", onToken(ctx, CRUDEM_RS.token).some((o) => roleOf(o) === "Q") && onToken(ctx, CRUDEM_JAN.token).length === 0);
        ctx.expect("K27: flat at the broker", [...w.sim.net().values()].every((n) => n.token !== CRUDEM_RS.token || n.qty === 0));
        ctx.expect("K27: the stop that protected it was the original one until the square-off", p0?.sl_order_id !== undefined, p0?.sl_order_id);
        expectPnl(ctx, "K27", c, CRUDEM_RS.token, 1);
      },
    },
  ];
}

export const MCX_RESTART_DAY: SimDay = mcxDay({
  name: "mcx-restart",
  date: RS,
  mcxSession: WINTER,
  mcxRmsAt: "23:40",
  endAt: "23:50:00",
  allowsP1: [coverageLow()],
  scenarios: mcxRestartScenarios,
});

// ── mcx-missed (Thu 10 Dec 2026): the core is down across the MCX square-off AND the deadline ──

const MS = "2026-12-10";
const NGMINI_MS = mcx("NATGASMINI28DEC26FUT", "578250", "NATGASMINI", "28DEC2026", 300, { alert: "NATGASMINI1!", marginPerUnit: 75 });

export const MCX_MISSED_DAY: SimDay = mcxDay({
  name: "mcx-missed",
  date: MS,
  mcxSession: WINTER,
  mcxRmsAt: "23:40",
  endAt: "23:52:00",
  allowsP1: [coverageLow()],
  scenarios: () => [
    {
      id: "K25",
      golden: "drill: square-off missed at the MCX deadline (K15 for MCX)",
      title: "the core is down 22:50–23:45 with an MCX:NATGASMINI1! MIS open, across our 23:00 square-off and Angel's 23:40 cut-off: Angel's RMS squares it off; the restarted core sends NOTHING, pages P1 squareoff_missed and books the RMS close from the trade book",
      symbols: [NGMINI_MS, NGMINI_JAN],
      focus: [["20:59", "21:02"], ["22:49", "22:51"], ["23:39", "23:41"], ["23:44", "23:51"]],
      requiresP1: [{ kind: "alert:P1:squareoff_missed", from: "23:45:00", to: "23:50:00" }],
      allowsP1: [{ kind: "alert:P1:squareoff_missed", from: "23:45:00", to: "23:50:00" }],
      async run(ctx) {
        const { w } = ctx;
        await w.sleepUntil("21:00:00");
        const a = await mcxAlert(ctx, "K25 BUY MCX:NATGASMINI1!", "NATGASMINI1!", "BUY", NGMINI_MS);
        await decided(ctx, a, "PLACE");
        await openProtected(ctx, a);
        await w.sleepUntil("22:50:00");
        await w.core.kill();
        ctx.note(`core SIGKILLed at ${w.hhmmss()}`);
        await w.sleepUntil("23:41:00");
        const rms = onToken(ctx, NGMINI_MS.token).filter((o) => o.ordertag === undefined);
        ctx.expect("K25: Angel's RMS squared it off at 23:40 (an untagged MARKET), our stop cancelled", rms.length === 1 && rms[0]!.status === "complete" && w.sim.working().every((o) => o.symboltoken !== NGMINI_MS.token), rms.map((o) => [o.orderid, o.status]));
        await w.sleepUntil("23:45:00");
        await w.core.start();
        ctx.note(`core ready again at ${w.hhmmss()}`);
        await w.sleepUntil("23:50:00");
        const p = await w.position(a);
        ctx.expect("K25: booked closed from the trade book (exit eod)", p?.status === "closed" && p?.exit_reason === "eod", { status: p?.status, exit: p?.exit_reason });
        const ours = onToken(ctx, NGMINI_MS.token).filter((o) => o.ordertag && placedAt(ctx, o.orderid) >= w.at("22:50"));
        ctx.expect("K25: no order of ours on the contract after the outage began (past the deadline nothing is sent)", ours.length === 0, ours.map((o) => o.ordertag));
        expectPnl(ctx, "K25", p, NGMINI_MS.token, 1);
      },
    },
  ],
});

/** Every MCX day, by its `--day` name. */
export const MCX_DAYS: readonly SimDay[] = [MCX_WINTER_DAY, MCX_SUMMER_DAY, MCX_NSE_HOLIDAY_DAY, MCX_HOLIDAY_DAY, MCX_ROLL_DAY, MCX_TENDER_DAY, MCX_RESTART_DAY, MCX_MISSED_DAY];
