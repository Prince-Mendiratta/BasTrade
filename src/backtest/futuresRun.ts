// Wave 2 F5 — the futures backtest runner's pure parts: CLI parsing and the "Exact test setup"
// listing. The I/O (session, scrip master, candle fetches, files) lives in scripts/backtest-run.ts.
//
// Fail-closed defaults: the futures RISK settings (leverage cap, max ₹ risk per trade, margin
// budget, last entry, expiry cut-off, carry buffer, gap allowance, ...) have NO defaults here,
// exactly like the engine. Leave them out and every signal SKIPs `futures_not_configured`, which
// the report says in so many words. Supply them with --fut-config <json> and/or flags.
//
// Defaults that ARE set are labelled as assumptions in the report; the ones the trader still has
// to decide (07 §5) are marked "(default; trader decision pending)".

import { config as appConfig } from "../config.ts";
import type { EngineSettings, FuturesRiskSettings, SymbolConfig } from "../engine/types.ts";
import type { BasisModel, RollPolicy } from "./futuresReplay.ts";
import { describeBasis } from "./futuresReplay.ts";
import { FUTURES_COST_SCHEDULES } from "./costs.ts";
import type { QtyUnit } from "./futuresIngest.ts";
import type { SideFilter } from "./ingest.ts";
import { NSE_HOLIDAYS_COMPLETE_UNTIL } from "./futuresCalendar.ts";
import { nseCalendar } from "../util/calendar.ts";
import { DEFAULT_FUT_SQUARE_OFF_TIME, validateEodOrder } from "../execution/eodTimes.ts";
import type { BacktestContract } from "./contractResolver.ts";

/** Spot index tokens on NSE for the band reference and the spot + basis fallback (06 §8). */
export const SPOT_TOKENS: Record<string, string> = { NIFTY: "99926000", BANKNIFTY: "99926009" };

/** Margin default: ≈ 11.3% of notional ≈ ₹1.9L per NIFTY lot at 25,699 (06 §10.2, an ESTIMATE). */
export const DEFAULT_MARGIN_PCT = 11.3;
export const DEFAULT_MARGIN_AS_OF = "06-futures.md §10.2 estimate, 28 Nov 2026 (not an Angel quote)";
/** Default basis: linear carry ≈ 4.1%/yr (06 §5.2: +92.1 pts = 0.36% with 32 days left). */
export const DEFAULT_BASIS: BasisModel = { mode: "linear", annualPct: 4.1 };

export interface FuturesRunConfig {
  symbol: string;
  underlying: string;
  tradesPath: string;
  qtyUnit: QtyUnit;
  from: string;
  to: string;
  timeframe: string;
  sides: SideFilter;
  config: SymbolConfig;
  signalChart: "contract" | "spot";
  settings: EngineSettings;
  rollDays: number;
  rollPolicy: RollPolicy;
  rollCutoff: string;
  marginPct: number;
  marginAsOf: string;
  basis: BasisModel;
  recordedDir: string | null;
  holidays: string[];
  /** Lot size / tick for rule-derived (expired) contracts; null = take the nearest live contract's. */
  syntheticLotSize: number | null;
  syntheticTick: number | null;
  spotToken: string | null;
  fetchDelayMs: number;
  out: string;
  /** True when --holidays replaced the built-in NSE calendar. */
  holidaysGiven: boolean;
  /** Path of the --fut-config JSON, if any (for the setup listing). */
  futConfigPath: string | null;
}

/** "--a 1 --b" → Map{a:"1", b:"true"} (the same rules as the equity runner). */
export function argMap(argv: readonly string[]): Map<string, string> {
  const m = new Map<string, string>();
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i]!;
    if (!a.startsWith("--")) continue;
    const next = argv[i + 1];
    m.set(a.slice(2), next !== undefined && !next.startsWith("--") ? argv[++i]! : "true");
  }
  return m;
}

const FUT_FLAGS: Record<string, keyof FuturesRiskSettings> = {
  "leverage-cap": "futLeverageCap",
  "max-risk-per-trade": "maxRiskPerTrade",
  "margin-budget": "futMarginBudget",
  "last-entry": "futLastEntry",
  "expiry-cutoff": "futExpiryCutoff",
  "carry-buffer-pct": "futCarryMarginBufferPct",
  "gap-pct": "futOvernightGapPct",
  "risk-budget": "riskBudgetMode",
  "max-basis-pct": "futMaxBasisPct",
  "margin-max-age-s": "futMarginMaxAgeS",
};
const STRING_KEYS = new Set<keyof FuturesRiskSettings>(["futLastEntry", "futExpiryCutoff", "riskBudgetMode"]);

/** Every futures risk setting, in display order. */
export const FUTURES_RISK_KEYS: readonly (keyof FuturesRiskSettings)[] = [
  "futLeverageCap",
  "maxRiskPerTrade",
  "riskBudgetMode",
  "futMarginBudget",
  "futLastEntry",
  "futExpiryCutoff",
  "futCarryMarginBufferPct",
  "futOvernightGapPct",
  "futMarginMaxAgeS",
  "futMaxBasisPct",
];

function bad(msg: string): never {
  throw new Error(msg);
}
function numArg(m: Map<string, string>, key: string, dflt: number): number {
  const raw = m.get(key);
  if (raw === undefined) return dflt;
  const n = Number(raw);
  if (!Number.isFinite(n)) bad(`--${key} must be a number (got "${raw}")`);
  return n;
}
function oneOf<T extends string>(m: Map<string, string>, key: string, allowed: readonly T[], dflt: T): T {
  const v = (m.get(key) ?? dflt).toLowerCase() as T;
  if (!allowed.includes(v)) bad(`--${key} must be one of ${allowed.join(" | ")} (got "${m.get(key)}")`);
  return v;
}

export function parseBasis(raw: string | undefined): BasisModel {
  if (raw === undefined) return DEFAULT_BASIS;
  const m = /^(constant|linear):(-?\d+(?:\.\d+)?)$/.exec(raw.trim());
  if (!m) bad(`--basis must be constant:<points> or linear:<annual %> (got "${raw}")`);
  return m[1] === "constant" ? { mode: "constant", points: Number(m[2]) } : { mode: "linear", annualPct: Number(m[2]) };
}

/** Parse the futures CLI. `futJson` is the parsed --fut-config file (FuturesRiskSettings keys). */
export function parseFuturesArgs(m: Map<string, string>, futJson: Partial<FuturesRiskSettings> = {}): FuturesRunConfig {
  const symbols = (m.get("symbols") ?? "").split(",").map((s) => s.trim()).filter(Boolean);
  if (symbols.length !== 1) bad("--kind fut takes exactly one --symbols entry (e.g. NIFTY1!)");
  const symbol = symbols[0]!;
  const tradesPath = m.get("trades") ?? bad("--trades <TradingView List of Trades CSV> is required");
  const date = m.get("date") ?? "";
  const from = m.get("from") ?? date;
  const to = m.get("to") ?? date;
  if (!/^\d{4}-\d{2}-\d{2}$/.test(from) || !/^\d{4}-\d{2}-\d{2}$/.test(to)) bad("--from/--to (or --date) must be YYYY-MM-DD");
  if (from > to) bad(`--from (${from}) must be on or before --to (${to})`);

  const qtyRaw = m.get("qty-unit");
  if (qtyRaw !== "lots" && qtyRaw !== "units") {
    bad(
      `--qty-unit lots|units is required for --kind fut (got ${qtyRaw === undefined ? "nothing" : `"${qtyRaw}"`}). ` +
        "TradingView's qty column for NIFTY1! may be lots or units: check one real export (1 lot shows 1 if lots, 65 if units).",
    );
  }
  const underlying = m.get("underlying") ?? symbol.replace(/\d+!$/, "");
  const holding = oneOf(m, "holding", ["mis", "nrml"] as const, "mis");
  const exitMode = oneOf(m, "exit", ["pct", "points"] as const, "pct");
  const signalChart = oneOf(m, "signal-chart", ["contract", "spot"] as const, "contract");
  const bandRef = oneOf(m, "band-ref", ["traded", "chart_contract", "spot"] as const, signalChart === "spot" ? "spot" : "chart_contract");
  const sides = oneOf(m, "sides", ["both", "long", "short"] as const, "both");
  const rollPolicy = oneOf(m, "rollover", ["close-at-cutoff", "auto-roll"] as const, "close-at-cutoff");
  if (rollPolicy === "auto-roll") {
    bad("--rollover auto-roll is not implemented: trader decision pending (07 §5 items 3–6). Use close-at-cutoff.");
  }
  const lots = numArg(m, "lots", 1);
  if (!Number.isInteger(lots) || lots <= 0) bad("--lots must be a positive integer");
  let slPoints: number | undefined;
  let targetPoints: number | undefined;
  if (exitMode === "points") {
    if (!m.has("sl-points")) bad("--exit points needs --sl-points");
    if (!m.has("target-points")) bad("--exit points needs --target-points");
    slPoints = numArg(m, "sl-points", NaN);
    targetPoints = numArg(m, "target-points", NaN);
  }
  const band = numArg(m, "band", 0.5);

  const config: SymbolConfig = {
    symbol,
    enabled: true,
    product: holding === "nrml" ? "NRML" : "MIS",
    qty: 0, // ignored for FUT
    slPct: numArg(m, "sl", 1),
    targetPct: numArg(m, "target", 2),
    bandLowerPct: band,
    bandUpperPct: band,
    paperMode: false,
    allowLong: sides !== "short",
    allowShort: sides !== "long",
    kind: "FUT",
    underlying,
    lots,
    exitMode,
    ...(slPoints !== undefined ? { slPoints } : {}),
    ...(targetPoints !== undefined ? { targetPoints } : {}),
    bandRef,
  };

  // Futures risk settings: JSON first, flags override. No defaults (fail closed).
  const fut: FuturesRiskSettings = {};
  for (const k of FUTURES_RISK_KEYS) {
    const v = (futJson as Record<string, unknown>)[k];
    if (v !== undefined && v !== null) (fut as Record<string, unknown>)[k] = v;
  }
  for (const [flag, key] of Object.entries(FUT_FLAGS)) {
    const raw = m.get(flag);
    if (raw === undefined) continue;
    (fut as Record<string, unknown>)[key] = STRING_KEYS.has(key) ? raw : numArg(m, flag, NaN);
  }
  const settings: EngineSettings = {
    killSwitch: true,
    maxOpenPositions: numArg(m, "max-open", 5),
    maxDailyLoss: numArg(m, "max-daily-loss", 10_000),
    totalCapital: numArg(m, "capital", 1_000_000),
    tradingStart: "09:15",
    tradingEnd: "15:15",
    webhookSecret: "", // the runner stamps the configured secret
    globalPaperMode: false,
    paperTotalCapital: 0,
    // R3b — MIS futures square off when live would: --square-off, default the live 15:10.
    futSquareOffTime: m.get("square-off") ?? DEFAULT_FUT_SQUARE_OFF_TIME,
    ...fut,
  };
  if (!/^([01]\d|2[0-3]):[0-5]\d$/.test(settings.futSquareOffTime!)) bad(`--square-off must be HH:MM (got "${settings.futSquareOffTime}")`);
  // R3b review L5 / nit N3 — the shared end-of-day order checks (no futures entry the square-off
  // would have to undo).
  const eodError = validateEodOrder({ futLastEntry: settings.futLastEntry, futSquareOffTime: settings.futSquareOffTime }, appConfig.squareOffDeadlineMarginS);
  if (eodError) bad(`${eodError} (--last-entry / --square-off)`);

  const rollDays = numArg(m, "roll-days", 3);
  if (!Number.isInteger(rollDays) || rollDays < 0) bad("--roll-days must be a non-negative integer");
  const rollCutoff = m.get("roll-cutoff") ?? settings.futExpiryCutoff ?? "15:00";
  if (!/^([01]\d|2[0-3]):[0-5]\d$/.test(rollCutoff)) bad(`--roll-cutoff must be HH:MM (got "${rollCutoff}")`);
  const marginPct = numArg(m, "margin-pct", DEFAULT_MARGIN_PCT);
  if (!(marginPct > 0 && marginPct <= 100)) bad("--margin-pct must be in (0, 100]");

  const synthLot = m.get("lot-size");
  const synthTick = m.get("tick");
  return {
    symbol,
    underlying,
    tradesPath,
    qtyUnit: qtyRaw,
    from,
    to,
    timeframe: m.get("timeframe") ?? "ONE_MINUTE",
    sides,
    config,
    signalChart,
    settings,
    rollDays,
    rollPolicy,
    rollCutoff,
    marginPct,
    marginAsOf: m.get("margin-as-of") ?? DEFAULT_MARGIN_AS_OF,
    basis: parseBasis(m.get("basis")),
    recordedDir: m.get("recorded-dir") ?? null,
    // Built-in NSE calendar unless --holidays replaces it (review N1).
    holidays: m.has("holidays")
      ? (m.get("holidays") ?? "").split(",").map((s) => s.trim()).filter((s) => s !== "" && s !== "true")
      : nseCalendar().holidays(), // R3b review L3 — the merged calendar live uses (built-in + NSE_HOLIDAYS)
    holidaysGiven: m.has("holidays"),
    syntheticLotSize: synthLot !== undefined ? numArg(m, "lot-size", NaN) : null,
    syntheticTick: synthTick !== undefined ? numArg(m, "tick", NaN) : null,
    spotToken: m.get("spot-token") ?? SPOT_TOKENS[underlying] ?? null,
    fetchDelayMs: numArg(m, "fetch-delay-ms", 1500),
    out: m.get("out") ?? "./data/backtest",
    futConfigPath: m.get("fut-config") ?? null,
  };
}

const PENDING = "(default; trader decision pending)";

/** Every setting the run used, as [label, value] rows for the report's "Exact test setup". */
export function futuresSetupLines(c: FuturesRunConfig): [string, string][] {
  const cfg = c.config;
  const s = c.settings;
  const exit =
    cfg.exitMode === "points"
      ? `points: stop ${cfg.slPoints} pts, target ${cfg.targetPoints} pts (snapped to the tick toward the fill)`
      : `pct: stop ${cfg.slPct}%, target ${cfg.targetPct}% of the fill`;
  const rows: [string, string][] = [
    ["Symbol", `${c.symbol} → underlying ${c.underlying}, index futures (NFO FUTIDX)`],
    ["Window", `${c.from} .. ${c.to} (IST), ${c.timeframe} candles`],
    ["Trade list", `${c.tradesPath}`],
    ["TradingView qty unit", `${c.qtyUnit} (verify once on a real export)`],
    ["Sides", `${c.sides} (allowLong ${cfg.allowLong}, allowShort ${cfg.allowShort})`],
    ["Holding", `${cfg.product === "NRML" ? "carry-forward (NRML)" : `intraday (MIS), squared off at ${s.futSquareOffTime ?? s.tradingEnd} IST (--square-off; live default 15:10)`} ${PENDING}`],
    ["Lots", `${cfg.lots} per trade; units = lots × the contract's lot size`],
    ["Exit", `${exit} ${PENDING}`],
    ["Band", `±${cfg.bandLowerPct}% / ±${cfg.bandUpperPct}%`],
    ["Signal chart", `${c.signalChart === "contract" ? "futures contract chart (NIFTY1!)" : "spot index chart"} ${PENDING}`],
    ["Band reference", `${cfg.bandRef}`],
    [
      "Fill",
      (c.signalChart === "contract"
        ? "signal price when the traded contract is NIFTY1!'s front month with real candles; else the traded contract's candle open at the signal minute"
        : "the traded contract's candle open at the signal minute") +
        ". On APPROXIMATE (spot + basis) days fill, exits and band share one series: the front contract's basis is calibrated" +
        " from the day's first contract-chart signal (signal price − spot at that minute); with no calibration point" +
        " (spot-chart signal, next-month contract) the modelled basis is used and the fill comes from that synthetic candle",
    ],
    ["Roll days", `${c.rollDays} trading days before expiry, expiry day = 1 (0 = never early) ${PENDING}`],
    ["Rollover policy", `${c.rollPolicy} ${PENDING}`],
    ["Roll / expiry cut-off", `${c.rollCutoff} IST`],
    ["Margin", `${c.marginPct}% of one lot's notional at entry; as of: ${c.marginAsOf}`],
    ["Basis model", `${describeBasis(c.basis)} (used only where contract candles are unavailable)`],
    ["Data sources", `live contract (Angel NFO) → recorded${c.recordedDir ? ` (${c.recordedDir})` : " (none given)"} → spot + basis (spot token ${c.spotToken ?? "none"})`],
    ["Synthetic contracts", `expired months: last-Tuesday rule; lot ${c.syntheticLotSize ?? "nearest live contract's"}, tick ${c.syntheticTick ?? "nearest live contract's"}`],
    [
      "Holidays",
      c.holidaysGiven
        ? `--holidays: ${c.holidays.join(", ") || "none (weekends only)"}`
        : `built-in NSE calendar (2026: NSE circular of 12 Dec 2025; 2027: only 26 Jan, list not yet published) — ${c.holidays.length} dates`,
    ],
    ["Capital", `₹${s.totalCapital} (re-confirmed every day)`],
    ["Max open positions", `${s.maxOpenPositions}`],
    ["Daily max loss", `₹${s.maxDailyLoss} (realised P&L only; resets per IST day)`],
    ["Trading window", `${s.tradingStart}–${s.tradingEnd} IST`],
  ];
  for (const k of FUTURES_RISK_KEYS) {
    const v = s[k];
    rows.push([k, v === undefined ? "not set (fail-closed: required ones skip futures_not_configured)" : String(v)]);
  }
  rows.push(["Futures risk config file", c.futConfigPath ?? "none (flags only)"]);
  rows.push([
    "Cost schedule",
    FUTURES_COST_SCHEDULES.map((x) => `from ${x.effectiveFrom}: STT ${x.sttSellRate * 100}% sell, ₹${x.brokeragePerOrder}/order`).join("; ") +
      " (06-futures.md §3)",
  ]);
  rows.push(["Slippage", "not modelled (fills at the signal / candle open / exact level)"]);
  return rows;
}

/**
 * Known index lot revisions (06-futures.md §4.1): NSE/FAOP/70616 (3 Oct 2025) changed the index
 * lots; the first monthly expiry with the new lot was 27 Jan 2026.
 */
export const INDEX_LOT_REVISIONS: readonly { firstExpiry: string; source: string }[] = [
  { firstExpiry: "2026-01-27", source: "NSE/FAOP/70616 (06-futures.md §4.1)" },
];

/** Run-level warnings for the report's banners (review N1, N2). */
export function futuresRunWarnings(c: FuturesRunConfig, contracts: readonly BacktestContract[]): string[] {
  const out: string[] = [];
  const synth = contracts.filter((k) => k.synthetic);
  if (synth.length > 0 && c.syntheticLotSize === null) {
    let msg =
      `Synthetic (expired) contracts ${synth.map((k) => k.tradingsymbol).join(", ")} use today's master lot size ` +
      `(${synth[0]!.lotSize}) because --lot-size was not given. Check the lot size those months actually had.`;
    for (const rev of INDEX_LOT_REVISIONS) {
      if (synth.some((k) => k.expiry < rev.firstExpiry)) {
        msg += ` The window predates a known index lot revision (${rev.source}; new lot from the ${rev.firstExpiry} expiry), so the lot size is probably WRONG for the earlier months.`;
      }
    }
    out.push(msg);
  }
  if (!c.holidaysGiven && c.to > NSE_HOLIDAYS_COMPLETE_UNTIL) {
    out.push(
      `The built-in NSE holiday list is complete only through ${NSE_HOLIDAYS_COMPLETE_UNTIL} (the 2027 circular was not published as of 29 Nov 2026; only 26 Jan 2027 is included). Pass --holidays for later dates.`,
    );
  }
  return out;
}
