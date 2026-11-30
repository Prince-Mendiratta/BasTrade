// Wave 2 F4 — THE FUTURES DAY (milestone M1: intraday index futures, end to end in angel-sim). One
// simulated trading day, Tue 29 Dec 2026 — the DECEMBER EXPIRY, so the expiry-day entry cut-off is
// exercised the same day — with no human action beyond the morning confirm (capital + the futures
// margin budget). Five index futures, one per underlying (the one-position rule and the lockout match
// by underlying), each 1 lot, MIS, % exits (1% stop / 2% target), bandRef "traded":
//
//   F01 10:00  NIFTY1! BUY → target (a LIMIT entry, SL-L stop + LIMIT target on the same contract)
//   F02 10:20  BANKNIFTY1! SELL (a futures short) → stop-loss → the UNDERLYING is locked out: a second
//              config on the same index ("BANKNIFTY") SKIPs stopped_out_today
//   F03 11:00  FINNIFTY1! BUY; 11:05 the price GAPS below the SL-L's limit (triggered, unfilled — the
//              position is unprotected): the exit watchdog reprices the limit; it fills; booked stop-loss
//   F04 11:30  MIDCPNIFTY1! BUY held → our watchdog squares it off at futSquareOffTime 15:10 (exit eod)
//   F05 10:00  NIFTYNXT50's margin quote stops refreshing → past futMarginMaxAgeS an alert SKIPs
//              margin_unavailable (P1s: margin_refresh_failed, fut_margin_unavailable); restored later
//   F06 14:35  NIFTY1! after the 14:30 expiry cut-off on its contract's expiry day → SKIP expiry_cutoff
//
// THE FUTURES SETTINGS BELOW ARE A SIMULATION'S, NOT THE TRADER'S (they are his decision).

import type { Scenario, ScenarioCtx } from "./golden.ts";
import { closedWith, decided, lockedOut, openProtected } from "./golden.ts";
import type { SimDay } from "./runner.ts";
import type { SimSymbol } from "./world.ts";

export const FUTURES_DATE = "2026-12-29";

/** Every minute from `from` to `to` (IST HH:MM) at `price`: matching re-runs on every scripted point. */
function every(from: string, to: string, price: number, stepS = 10): [string, number][] {
  const out: [string, number][] = [];
  const t0 = Date.parse(`${FUTURES_DATE}T${from}:00Z`);
  const t1 = Date.parse(`${FUTURES_DATE}T${to}:00Z`);
  for (let t = t0; t <= t1; t += stepS * 1000) out.push([new Date(t).toISOString().slice(11, 19), price]);
  return out;
}

/** Sim epoch ms of IST HH:MM:SS on the futures day (a Waypoint may be an epoch). */
const gapAt = (hms: string): number => Date.parse(`${FUTURES_DATE}T${hms}+05:30`);

const fut = (s: Omit<SimSymbol, "nfo"> & { nfo: Omit<NonNullable<SimSymbol["nfo"]>, "expiry"> }): SimSymbol => ({ ...s, nfo: { ...s.nfo, expiry: "29DEC2026" } });

const NIFTY = fut({
  symbol: "NIFTY29DEC26FUT", token: "58875", price: 25_700, tick: 0.1,
  path: [["09:00:00", 25_700], ...every("10:01", "10:02", 25_700), ...every("10:03", "10:04", 26_250), ...every("14:30", "14:40", 25_800, 60)],
  nfo: { underlying: "NIFTY", lotSize: 65, freezeQty: 1801, alertSymbol: "NIFTY1!", marginPerUnit: 2_923 },
});
const BANKNIFTY = fut({
  symbol: "BANKNIFTY29DEC26FUT", token: "58872", price: 51_000, tick: 0.2,
  path: [["09:00:00", 51_000], ...every("10:21", "10:22", 51_000), ...every("10:23", "10:25", 51_700)],
  nfo: { underlying: "BANKNIFTY", lotSize: 30, freezeQty: 901, alertSymbol: "BANKNIFTY1!", alsoAlertAs: ["BANKNIFTY"], marginPerUnit: 6_120 },
});
const FINNIFTY = fut({
  symbol: "FINNIFTY29DEC26FUT", token: "58873", price: 24_000, tick: 0.1,
  // A GAP: the paths are linearly interpolated, so the drop is two waypoints 1 ms apart — the price
  // never trades between 24,000 and 23,500 (through the 23,760 trigger AND the 23,641 limit).
  path: [["09:00:00", 24_000], ...every("11:01", "11:04", 24_000), [gapAt("11:05:00") - 1, 24_000], [gapAt("11:05:00"), 23_500], ...every("11:05", "11:12", 23_500, 5).slice(1)],
  nfo: { underlying: "FINNIFTY", lotSize: 60, freezeQty: 1801, alertSymbol: "FINNIFTY1!", marginPerUnit: 2_880 },
});
const MIDCPNIFTY = fut({
  symbol: "MIDCPNIFTY29DEC26FUT", token: "58874", price: 13_000, tick: 0.05,
  path: [["09:00:00", 13_000], ...every("11:31", "11:33", 13_000), ...every("15:09", "15:13", 13_050, 10)],
  nfo: { underlying: "MIDCPNIFTY", lotSize: 120, freezeQty: 2801, alertSymbol: "MIDCPNIFTY1!", marginPerUnit: 1_560 },
});
const NIFTYNXT50 = fut({
  symbol: "NIFTYNXT5029DEC26FUT", token: "58877", price: 68_000, tick: 0.2,
  path: [["09:00:00", 68_000]],
  nfo: { underlying: "NIFTYNXT50", lotSize: 25, freezeQty: 601, alertSymbol: "NIFTYNXT501!", marginPerUnit: 8_160 },
});

/** F07 — a contract angel-sim NEVER quotes a margin for (margin/v1/batch answers no total). */
const NIFTYFPI = fut({
  symbol: "NIFTYFPI29DEC26FUT", token: "58899", price: 20_000, tick: 0.1,
  path: [["09:00:00", 20_000]],
  nfo: { underlying: "NIFTYFPI", lotSize: 50, freezeQty: 1801, alertSymbol: "NIFTYFPI1!" },
});

const at = (ctx: ScenarioCtx, sym: SimSymbol) => ctx.w.sim.ltp(sym.symbol) ?? sym.price;

export function futuresScenarios(): Scenario[] {
  return [
    {
      id: "F01",
      golden: "F1 (long → target)",
      title: "NIFTY1! BUY → a 1-lot LIMIT entry on NIFTY29DEC26FUT → SL-L + target on the same contract → target",
      symbols: [NIFTY],
      focus: [["09:58", "10:06"]],
      async run(ctx) {
        const { w } = ctx;
        await w.sleepUntil("10:00:00");
        const a = await w.alert("F01 BUY NIFTY1!", { symbol: "NIFTY1!", action: "BUY", price: at(ctx, NIFTY) });
        await decided(ctx, a, "PLACE");
        const entry = w.sim.orders.find((o) => o.symboltoken === "58875" && o.transactiontype === "BUY");
        ctx.expect("F01: the entry is a LIMIT of 65 units on NFO 58875 (never MARKET)", entry?.ordertype === "LIMIT" && entry.quantity === 65 && entry.exchange === "NFO", entry);
        const p = await openProtected(ctx, a);
        const sl = w.sim.orders.find((o) => o.orderid === p?.sl_order_id);
        ctx.expect("F01: the stop is an SL-L on the same contract", sl?.ordertype === "STOPLOSS_LIMIT" && sl.symboltoken === "58875", sl);
        await w.sleepUntil("10:05:00");
        const c = await closedWith(ctx, a, "target");
        ctx.expect("F01: P&L > 0 (points × 65)", Number(c?.pnl) > 0, c?.pnl);
      },
    },
    {
      id: "F02",
      golden: "F2 (short → stop + lockout by underlying)",
      title: "BANKNIFTY1! SELL → stop-loss → BANKNIFTY locked out: another BANKNIFTY config SKIPs stopped_out_today",
      symbols: [BANKNIFTY],
      focus: [["10:18", "10:28"]],
      async run(ctx) {
        const { w } = ctx;
        await w.sleepUntil("10:20:00");
        const a = await w.alert("F02 SELL BANKNIFTY1!", { symbol: "BANKNIFTY1!", action: "SELL", price: at(ctx, BANKNIFTY) });
        await decided(ctx, a, "PLACE");
        await openProtected(ctx, a);
        await w.sleepUntil("10:26:00");
        const c = await closedWith(ctx, a, "stop_loss");
        ctx.expect("F02: it was a SHORT, P&L < 0", c?.side === "SHORT" && Number(c?.pnl) < 0, { side: c?.side, pnl: c?.pnl });
        ctx.expect("F02: the UNDERLYING BANKNIFTY is locked out (FUT:BANKNIFTY)", lockedOut(w, "FUT:BANKNIFTY"));
        const b = await w.alert("F02 BUY BANKNIFTY (another config, same index)", { symbol: "BANKNIFTY", action: "BUY", price: at(ctx, BANKNIFTY) });
        await decided(ctx, b, "SKIP", "stopped_out_today");
      },
    },
    {
      id: "F03",
      golden: "F3 (gap-through → reprice)",
      title: "FINNIFTY1! BUY; the price gaps below the SL-L limit → the exit watchdog reprices it → it fills (stop-loss)",
      symbols: [FINNIFTY],
      focus: [["10:58", "11:14"]],
      allowsP1: [{ kind: "alert:P1:stop_gapped_through", from: "11:05:00", to: "11:14:00" }],
      async run(ctx) {
        const { w } = ctx;
        await w.sleepUntil("11:00:00");
        const a = await w.alert("F03 BUY FINNIFTY1!", { symbol: "FINNIFTY1!", action: "BUY", price: at(ctx, FINNIFTY) });
        await decided(ctx, a, "PLACE");
        await openProtected(ctx, a);
        await w.sleepUntil("11:12:00");
        const c = await closedWith(ctx, a, "stop_loss");
        ctx.expect("F03: P&L < 0", Number(c?.pnl) < 0, c?.pnl);
        const repriced = w.readDb((db) => db.query<{ n: number }, []>("SELECT COUNT(*) AS n FROM audit_log WHERE reason IN ('stop_repriced', 'stop_gap_flatten_sent')").get()!.n);
        ctx.expect("F03: the exit watchdog acted on the gapped stop (repriced / flattened)", repriced > 0, repriced);
        ctx.expect("F03: FINNIFTY locked out (FUT:FINNIFTY)", lockedOut(w, "FUT:FINNIFTY"));
      },
    },
    {
      id: "F04",
      golden: "F4 (square-off at 15:10)",
      title: "MIDCPNIFTY1! BUY held → our watchdog squares it off at futSquareOffTime 15:10 (exit eod)",
      symbols: [MIDCPNIFTY],
      focus: [["11:28", "11:36"], ["15:08", "15:14"]],
      async run(ctx) {
        const { w } = ctx;
        await w.sleepUntil("11:30:00");
        const a = await w.alert("F04 BUY MIDCPNIFTY1!", { symbol: "MIDCPNIFTY1!", action: "BUY", price: at(ctx, MIDCPNIFTY) });
        await decided(ctx, a, "PLACE");
        await openProtected(ctx, a);
        await w.sleepUntil("15:09:30");
        const still = await w.position(a);
        ctx.expect("F04: still open before 15:10", still?.status === "open", still?.status);
        await w.sleepUntil("15:12:30");
        const c = await closedWith(ctx, a, "eod");
        ctx.expect("F04: squared off flat at the broker", w.sim.working().every((o) => o.symboltoken !== "58874"), w.sim.working().filter((o) => o.symboltoken === "58874"));
        ctx.expect("F04: P&L ≥ 0 (13,050 vs 13,000)", Number(c?.pnl) >= 0, c?.pnl);
      },
    },
    {
      id: "F05",
      golden: "F5 (margin stale → skip)",
      title: "NIFTYNXT50's margin quote stops refreshing → past futMarginMaxAgeS an alert SKIPs margin_unavailable",
      symbols: [NIFTYNXT50],
      focus: [["10:14", "10:16"]],
      allowsP1: [
        { kind: "alert:P1:margin_refresh_failed", from: "10:00:00", to: "10:20:00" },
        { kind: "alert:P1:fut_margin_unavailable", from: "10:14:00", to: "10:16:00" },
      ],
      requiresP1: [{ kind: "alert:P1:fut_margin_unavailable", from: "10:14:00", to: "10:16:00" }],
      async run(ctx) {
        const { w } = ctx;
        await w.sleepUntil("09:59:00");
        w.sim.marginPerUnit.delete(NIFTYNXT50.token); // margin/v1/batch stops answering for this contract
        await w.sleepUntil("10:15:00"); // > futMarginMaxAgeS (7 min) after its last good refresh
        const a = await w.alert("F05 BUY NIFTYNXT501! (margin stale)", { symbol: "NIFTYNXT501!", action: "BUY", price: at(ctx, NIFTYNXT50) });
        await decided(ctx, a, "SKIP", "margin_unavailable");
        w.sim.marginPerUnit.set(NIFTYNXT50.token, NIFTYNXT50.nfo!.marginPerUnit!);
      },
    },
    {
      id: "F07",
      golden: "F7 (live, NO margin quote → skip; never the paper fallback)",
      title: "NIFTYFPI1! (live) whose contract never gets a margin quote → SKIP margin_unavailable; no fallback, no order",
      symbols: [NIFTYFPI],
      focus: [["10:38", "10:42"]],
      // The contract's refresh fails from the 08:45 session on (the episode's one P1). When F05 runs
      // first the day's fut_margin_unavailable P1 has already fired (once per day), so it is allowed here.
      requiresP1: [{ kind: "alert:P1:margin_refresh_failed", from: "08:44:00", to: "09:00:00" }],
      allowsP1: [
        { kind: "alert:P1:margin_refresh_failed", from: "08:44:00", to: "09:00:00" },
        { kind: "alert:P1:fut_margin_unavailable", from: "10:39:00", to: "10:42:00" },
      ],
      async run(ctx) {
        const { w } = ctx;
        await w.sleepUntil("10:40:00");
        const a = await w.alert("F07 BUY NIFTYFPI1! (live, no margin quote)", { symbol: "NIFTYFPI1!", action: "BUY", price: at(ctx, NIFTYFPI) });
        await decided(ctx, a, "SKIP", "margin_unavailable");
        const count = (sql: string) => w.readDb((db) => db.query<{ n: number }, []>(sql).get()!.n);
        ctx.expect("F07: no fut_margin_fallback row for the live lane (the paper fallback never sizes live)", count("SELECT COUNT(*) AS n FROM audit_log WHERE reason = 'fut_margin_fallback' AND payload LIKE '%\"lane\":\"live\"%'") === 0);
        ctx.expect("F07: the fallback never even reached the reserve step (no fut_margin_fallback_live_blocked)", count("SELECT COUNT(*) AS n FROM audit_log WHERE reason = 'alert:P1:fut_margin_fallback_live_blocked'") === 0);
        ctx.expect("F07: no order on the contract", w.sim.orders.every((o) => o.symboltoken !== NIFTYFPI.token), w.sim.orders.filter((o) => o.symboltoken === NIFTYFPI.token));
        ctx.expect("F07: no position", count("SELECT COUNT(*) AS n FROM positions WHERE symbol = 'NIFTYFPI1!'") === 0);
      },
    },
    {
      id: "F06",
      golden: "F6 (expiry-day cut-off)",
      title: "NIFTY1! after the 14:30 cut-off on its contract's expiry day → SKIP expiry_cutoff",
      // A disabled equity symbol: Angel's real scrip master always has equity rows, and the daily
      // refresh refuses a download without any (src/broker/scripMasterRefresh.ts).
      symbols: [{ symbol: "RELIANCE", token: "2885", price: 1000, config: { enabled: false } }],
      focus: [["14:33", "14:37"]],
      // The sim date (29 Dec 2026) is within 30 days of the end of the published NSE holiday calendar:
      // the square-off watchdog pages calendar_coverage_low once at boot (R3b) — expected on this date.
      allowsP1: [{ kind: "alert:P1:calendar_coverage_low", from: "08:40:00", to: "09:00:00" }],
      async run(ctx) {
        const { w } = ctx;
        await w.sleepUntil("14:35:00");
        const a = await w.alert("F06 BUY NIFTY1! (expiry day, after 14:30)", { symbol: "NIFTY1!", action: "BUY", price: at(ctx, NIFTY) });
        await decided(ctx, a, "SKIP", "expiry_cutoff");
      },
    },
  ];
}

/** The futures day. THE NUMBERS ARE A SIMULATION'S (the trader decides the real ones). */
export const FUTURES_DAY: SimDay = {
  name: "futures",
  date: FUTURES_DATE,
  settings: {
    globalPaperMode: false,
    killSwitch: true,
    maxOpenPositions: 5,
    maxDailyLoss: 200_000,
    totalCapital: 5_000_000,
    tradingStart: "09:15",
    tradingEnd: "15:15",
  },
  capital: 5_000_000,
  futMarginBudget: 2_000_000,
  futuresSettings: {
    futLeverageCap: 5,
    maxRiskPerTrade: 20_000,
    riskBudgetMode: "daily",
    futLastEntry: "15:00",
    futExpiryCutoff: "14:30",
    futMarginMaxAgeS: 420,
  },
  scenarios: futuresScenarios,
  endAt: "15:14:00",
};
