// MCX M9a — the MCX backtest runner's pure parts (`--exchange MCX`): CLI parsing, the per-date MCX
// times, the "Exact test setup" listing and the run warnings. The I/O (session, scrip master, candle
// fetches, files) lives in scripts/backtest-run.ts (mainMcx) and mcxPipeline.ts.
//
// Times come from M2 (src/util/mcxCalendar.ts + segmentTimes.ts:mcxDayTimes): the session per date
// (09:00–23:30 / 23:55 by US DST as a dated table, evening-only and morning-only holidays), Angel's
// cut-off (close − 15 min, − 45 on option-devolvement days AND on days whose status is unknown), and
// the entry start / last entry / square-off as OFFSETS from the open and that cut-off. Flags override
// M2's built-in data in M2's own formats: --mcx-holidays (MCX_HOLIDAYS), --mcx-close-switches
// (MCX_CLOSE_SWITCHES), --devolvement-days (MCX_DEVOLVEMENT_DAYS). The MCX_* environment variables
// are NOT read here: every override of a run is a flag, stated in its report.
//
// Fail-closed like the NFO runner: the futures risk settings have no defaults. The ₹ multiplier and
// the contract rules come only from M3a (src/market/mcx): a commodity outside its spec table is
// refused here, never guessed. Intraday only.

import type { EngineSettings, FuturesRiskSettings, SymbolConfig } from "../engine/types.ts";
import type { CandleInterval } from "../broker/candles.ts";
import type { QtyUnit } from "./futuresIngest.ts";
import type { SideFilter } from "./ingest.ts";
import { MCX_COST_SCHEDULES } from "./mcxCosts.ts";
import type { McxDayTimes } from "./mcxReplay.ts";
import {
  MCX_DEFAULT_BLOCK_DAYS_BEFORE_TENDER,
  MCX_DEFAULT_ROLL_DAYS,
  MCX_MIN_BLOCK_DAYS_BEFORE_TENDER,
  MCX_MIN_DELIVERY_ROLL_DAYS,
  isMcxUnderlying,
  mcxSpec,
} from "../market/mcx/index.ts";
import {
  McxCalendar,
  parseMcxCloseSwitches,
  parseMcxHolidayList,
  type McxCloseSwitch,
  type McxHoliday,
} from "../util/mcxCalendar.ts";
import { DEFAULT_MCX_EOD_OFFSETS, mcxDayTimes, validateSegmentEod, type McxEodOffsets } from "../util/segmentTimes.ts";
import { DEFAULT_SQUAREOFF_DEADLINE_MARGIN_S } from "../execution/eodTimes.ts";
import { nseCalendar } from "../util/calendar.ts";

export { DEFAULT_MCX_EOD_OFFSETS, type McxEodOffsets };

/** Default margin: CRUDEOIL/NATURALGAS/SILVER floor 10% + 1% ELM (09 §4.1); gold's is 6% + 1%. */
export const DEFAULT_MCX_MARGIN_PCT = 11;
export const DEFAULT_MCX_MARGIN_AS_OF = "09-mcx.md §4.1 exchange floor (10% + 1% ELM; gold 6% + 1%), not an Angel quote";
/** The engine's margin plausibility floor: a lot's margin ≥ 1/20 of its notional (futures.ts). */
export const MIN_MCX_MARGIN_PCT = 5;
/** Angel's "five days" block before the tender period (M3a's floor for delivery commodities). */
export const MIN_BLOCK_DAYS_BEFORE_TENDER = MCX_MIN_BLOCK_DAYS_BEFORE_TENDER;

/** M2's calendar inputs a run overrides, and the offsets. */
export interface McxTimesFlags {
  /** --mcx-holidays (M2's MCX_HOLIDAYS format), merged over M2's list. */
  holidays: McxHoliday[];
  /** --mcx-close-switches, merged over M2's table. */
  closeSwitches: McxCloseSwitch[];
  /** --devolvement-days: each only ADDS a devolvement day. */
  devolvement: string[];
  offsets: McxEodOffsets;
  /** The raw override flags, for the report. */
  raw: { holidays: string | null; closeSwitches: string | null; devolvement: string | null };
}

export interface McxSymbolRun {
  symbol: string;
  underlying: string;
  tradesPath: string;
  lots: number;
}

export interface McxRunConfig {
  symbols: McxSymbolRun[];
  qtyUnit: QtyUnit;
  from: string;
  to: string;
  timeframe: CandleInterval;
  sides: SideFilter;
  configs: Record<string, SymbolConfig>;
  /** Caps, capital and the futures risk settings; the per-date MCX times are laid over them. */
  settings: EngineSettings;
  times: McxTimesFlags;
  /** M3a's rollDays. */
  rollDays: number;
  /** M3a's blockDaysBeforeTender (delivery commodities). */
  blockDaysBeforeTender: number;
  marginPct: number;
  marginAsOf: string;
  recordedDir: string | null;
  contractsPath: string | null;
  maxRowsPerRequest: number;
  fetchDelayMs: number;
  out: string;
  futConfigPath: string | null;
}

const DATE = /^\d{4}-\d{2}-\d{2}$/;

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
function list(m: Map<string, string>, key: string): string[] {
  const raw = m.get(key);
  if (raw === undefined || raw === "true") return [];
  return raw.split(",").map((s) => s.trim()).filter(Boolean);
}
function dates(m: Map<string, string>, key: string): string[] {
  const out = list(m, key);
  for (const d of out) if (!DATE.test(d)) bad(`--${key}: "${d}" is not YYYY-MM-DD`);
  return out;
}
/** M2's MCX calendar with the run's overrides merged over its built-in data. THROWS on a day it cannot build. */
export function mcxCalendarFor(t: McxTimesFlags): McxCalendar {
  return new McxCalendar({
    extraHolidays: t.holidays,
    extraCloseSwitches: t.closeSwitches,
    extraDevolvementDays: t.devolvement,
  });
}

/**
 * The run's MCX times per date: M2's mcxDayTimes on M2's calendar with the run's overrides and offsets,
 * or null when MCX does not trade that day (or M2 has no data for it: closed, fail-closed).
 */
export function mcxDayTimesFor(c: Pick<McxRunConfig, "times">, calendar: McxCalendar = mcxCalendarFor(c.times)): (date: string) => McxDayTimes | null {
  const cals = { nse: nseCalendar(), mcx: calendar };
  return (date) => mcxDayTimes(date, c.times.offsets, DEFAULT_SQUAREOFF_DEADLINE_MARGIN_S, cals);
}

const RISK_FLAGS: Record<string, keyof FuturesRiskSettings> = {
  "leverage-cap": "futLeverageCap",
  "max-risk-per-trade": "maxRiskPerTrade",
  "margin-budget": "futMarginBudget",
  "risk-budget": "riskBudgetMode",
  "max-basis-pct": "futMaxBasisPct",
  "margin-max-age-s": "futMarginMaxAgeS",
};
/** The futures risk settings an MCX run reads (the times come from the MCX session instead). */
export const MCX_RISK_KEYS: readonly (keyof FuturesRiskSettings)[] = [
  "futLeverageCap",
  "maxRiskPerTrade",
  "riskBudgetMode",
  "futMarginBudget",
  "futMarginMaxAgeS",
  "futMaxBasisPct",
];

/** Parse `--exchange MCX`. `futJson` is the parsed --fut-config file (only MCX_RISK_KEYS are read). */
export function parseMcxArgs(m: Map<string, string>, futJson: Partial<FuturesRiskSettings> = {}): McxRunConfig {
  const symbolsRaw = list(m, "symbols");
  if (symbolsRaw.length === 0) bad("--symbols is required (e.g. CRUDEOIL1! or CRUDEOILM1!,GOLDM1!)");
  const trades = list(m, "trades");
  if (trades.length !== symbolsRaw.length) bad(`--trades needs one TradingView List of Trades CSV per symbol (${symbolsRaw.length}), got ${trades.length}`);
  const date = m.get("date") ?? "";
  const from = m.get("from") ?? date;
  const to = m.get("to") ?? date;
  if (!DATE.test(from) || !DATE.test(to)) bad("--from/--to (or --date) must be YYYY-MM-DD");
  if (from > to) bad(`--from (${from}) must be on or before --to (${to})`);

  const qtyRaw = m.get("qty-unit");
  if (qtyRaw !== "lots" && qtyRaw !== "units") {
    bad(`--qty-unit lots|units is required (got ${qtyRaw === undefined ? "nothing" : `"${qtyRaw}"`}): TradingView's qty column for an MCX future may be contracts (lots) or units; check one real export.`);
  }
  const holding = m.get("holding");
  if (holding !== undefined && holding.toLowerCase() !== "mis") {
    bad(`--holding ${holding}: the MCX backtest is intraday (MIS) only (MCX carry-forward is out of scope, 03 §7)`);
  }
  if (m.has("point-value-per-lot")) bad("--point-value-per-lot does not exist: ₹ per point comes only from M3a's reviewed spec table (mcxSpec)");
  if (m.has("last-entry")) bad("--last-entry is a clock time; MCX times are offsets from Angel's cut-off: use --last-entry-before-cutoff <min>");
  if (m.has("square-off")) bad("--square-off is a clock time; MCX times are offsets from Angel's cut-off: use --square-off-before-cutoff <min>");
  if (m.has("expiry-cutoff")) bad("--expiry-cutoff does not apply to MCX: --roll-days keeps entries off a contract's last day(s)");
  const bandRaw = (m.get("band-ref") ?? "traded").toLowerCase();
  if (bandRaw === "spot") bad("--band-ref spot is refused on MCX: commodities have no spot series (the band compares with the traded contract)");
  if (bandRaw === "chart_contract") {
    bad(
      "--band-ref chart_contract is refused on MCX: TradingView's 1! rolls by volume days before expiry (02 §8.5), so which month the " +
        "chart showed is unknown; the band compares the alert price with the traded contract (traded)",
    );
  }
  const bandRef = oneOf(m, "band-ref", ["traded"] as const, "traded");
  for (const old of ["mcx-close", "mcx-open", "holidays", "evening-only-days", "morning-only-days"]) {
    if (m.has(old)) {
      bad(`--${old} is gone: the MCX calendar is M2's; override it with --mcx-holidays (MCX_HOLIDAYS format: DATE | DATE:E[@HH:MM] | DATE:M), --mcx-close-switches DATE=HH:MM or --devolvement-days`);
    }
  }
  const sides = oneOf(m, "sides", ["both", "long", "short"] as const, "both");
  const exitMode = oneOf(m, "exit", ["pct", "points"] as const, "pct");

  // Lots: one value for every symbol, or one per symbol.
  const lotsRaw = list(m, "lots");
  if (lotsRaw.length > 1 && lotsRaw.length !== symbolsRaw.length) bad(`--lots takes one value or one per symbol (${symbolsRaw.length})`);
  const lotsFor = (i: number): number => {
    const v = Number(lotsRaw.length === 0 ? "1" : lotsRaw.length === 1 ? lotsRaw[0] : lotsRaw[i]);
    if (!Number.isInteger(v) || v <= 0) bad("--lots must be positive integers");
    return v;
  };
  const symbols: McxSymbolRun[] = symbolsRaw.map((symbol, i) => {
    const underlying = (m.get("underlying") && symbolsRaw.length === 1 ? m.get("underlying")! : symbol.replace(/^MCX:/i, "").replace(/\d+!$/, "")).toUpperCase();
    if (!/^[A-Z][A-Z0-9]*$/.test(underlying)) bad(`cannot derive the MCX underlying from "${symbol}" (pass --underlying)`);
    if (!isMcxUnderlying(underlying)) {
      bad(`${underlying} (from "${symbol}") is not in M3a's MCX spec table (mcxSpec): not traded (agri, index futures and unlisted names are out of scope)`);
    }
    return { symbol, underlying, tradesPath: trades[i]!, lots: lotsFor(i) };
  });

  let slPoints: number | undefined;
  let targetPoints: number | undefined;
  if (exitMode === "points") {
    if (!m.has("sl-points")) bad("--exit points needs --sl-points");
    if (!m.has("target-points")) bad("--exit points needs --target-points");
    slPoints = numArg(m, "sl-points", NaN);
    targetPoints = numArg(m, "target-points", NaN);
  }
  const band = numArg(m, "band", 0.5);
  const configs: Record<string, SymbolConfig> = {};
  for (const s of symbols) {
    configs[s.symbol] = {
      symbol: s.symbol,
      enabled: true,
      product: "MIS",
      qty: 0, // ignored for FUT
      slPct: numArg(m, "sl", 1),
      targetPct: numArg(m, "target", 2),
      bandLowerPct: band,
      bandUpperPct: band,
      paperMode: false,
      allowLong: sides !== "short",
      allowShort: sides !== "long",
      kind: "FUT",
      underlying: s.underlying,
      lots: s.lots,
      exitMode,
      ...(slPoints !== undefined ? { slPoints } : {}),
      ...(targetPoints !== undefined ? { targetPoints } : {}),
      bandRef,
    };
  }

  // Futures risk settings: JSON first (MCX-relevant keys only), flags override. No defaults.
  const fut: FuturesRiskSettings = {};
  for (const k of MCX_RISK_KEYS) {
    const v = (futJson as Record<string, unknown>)[k];
    if (v !== undefined && v !== null) (fut as Record<string, unknown>)[k] = v;
  }
  for (const [flag, key] of Object.entries(RISK_FLAGS)) {
    const raw = m.get(flag);
    if (raw === undefined) continue;
    (fut as Record<string, unknown>)[key] = key === "riskBudgetMode" ? raw : numArg(m, flag, NaN);
  }
  const settings: EngineSettings = {
    killSwitch: true,
    maxOpenPositions: numArg(m, "max-open", 5),
    maxDailyLoss: numArg(m, "max-daily-loss", 10_000),
    totalCapital: numArg(m, "capital", 1_000_000),
    // Placeholders: every date's MCX times replace them (mcxReplay.ts).
    tradingStart: "09:15",
    tradingEnd: "23:00",
    webhookSecret: "", // the runner stamps the configured secret
    globalPaperMode: false,
    paperTotalCapital: 0,
    ...fut,
  };

  // MCX times: M2's calendar, with flag overrides in M2's formats (malformed entries are refused).
  const holRaw = m.get("mcx-holidays") ?? null;
  const hol = parseMcxHolidayList(holRaw ?? undefined);
  if (hol.issues.length > 0) bad(`--mcx-holidays: ${hol.issues.join("; ")}`);
  const swRaw = m.get("mcx-close-switches") ?? null;
  const sw = parseMcxCloseSwitches(swRaw ?? undefined);
  if (sw.issues.length > 0) bad(`--mcx-close-switches: ${sw.issues.join("; ")}`);
  const devRaw = m.get("devolvement-days") ?? null;
  const devolvement = list(m, "devolvement-days");
  for (const d of devolvement) {
    const t = DATE.test(d) ? Date.parse(`${d}T00:00:00Z`) : NaN;
    if (!Number.isFinite(t) || new Date(t).toISOString().slice(0, 10) !== d) bad(`--devolvement-days: "${d}" is not a real YYYY-MM-DD date`);
  }
  const offsets: McxEodOffsets = {
    entryStartAfterOpenMin: numArg(m, "entry-start-after-open", DEFAULT_MCX_EOD_OFFSETS.entryStartAfterOpenMin),
    lastEntryBeforeCutoffMin: numArg(m, "last-entry-before-cutoff", DEFAULT_MCX_EOD_OFFSETS.lastEntryBeforeCutoffMin),
    squareOffBeforeCutoffMin: numArg(m, "square-off-before-cutoff", DEFAULT_MCX_EOD_OFFSETS.squareOffBeforeCutoffMin),
  };
  const eodError = validateSegmentEod({ segment: "MCX_FUT", ...offsets });
  if (eodError) bad(`${eodError} (--entry-start-after-open / --last-entry-before-cutoff / --square-off-before-cutoff)`);
  const source = (what: string) => ({ source: `${what} flag` });
  const times: McxTimesFlags = {
    holidays: hol.holidays.map((h) => ({ ...h, name: "--mcx-holidays", ...source("--mcx-holidays") })),
    closeSwitches: sw.switches.map((x) => ({ ...x, ...source("--mcx-close-switches") })),
    devolvement,
    offsets,
    raw: { holidays: holRaw, closeSwitches: swRaw, devolvement: devRaw },
  };
  try {
    mcxCalendarFor(times);
  } catch (e) {
    bad(`the MCX calendar overrides do not fit M2's data: ${e instanceof Error ? e.message : String(e)}`);
  }

  const rollDays = numArg(m, "roll-days", MCX_DEFAULT_ROLL_DAYS);
  if (!Number.isInteger(rollDays) || rollDays < 0) bad("--roll-days must be a non-negative integer");
  const delivery = [...new Set(symbols.map((x) => x.underlying))].filter((u) => mcxSpec(u).settlement === "delivery");
  if (rollDays < MCX_MIN_DELIVERY_ROLL_DAYS && delivery.length > 0) {
    bad(
      `--roll-days ${rollDays} is refused for ${delivery.join(", ")} (compulsory delivery): M3a's resolver needs at least ${MCX_MIN_DELIVERY_ROLL_DAYS} roll day before Angel's ` +
        "pre-tender block, so every signal would skip contract_unresolved. Use --roll-days 1 or more.",
    );
  }
  const blockDaysBeforeTender = numArg(m, "block-days-before-tender", MCX_DEFAULT_BLOCK_DAYS_BEFORE_TENDER);
  if (!Number.isInteger(blockDaysBeforeTender) || blockDaysBeforeTender < MIN_BLOCK_DAYS_BEFORE_TENDER) {
    bad(`--block-days-before-tender must be a whole number ≥ ${MIN_BLOCK_DAYS_BEFORE_TENDER} (Angel blocks fresh positions "five days prior to the staggered period")`);
  }
  const marginPct = numArg(m, "margin-pct", DEFAULT_MCX_MARGIN_PCT);
  if (!(marginPct >= MIN_MCX_MARGIN_PCT && marginPct <= 100)) {
    bad(`--margin-pct must be in [${MIN_MCX_MARGIN_PCT}, 100] (the engine refuses a margin below 1/20 of a lot's notional as implausible)`);
  }
  const maxRowsPerRequest = numArg(m, "max-rows-per-request", 8000);
  if (!Number.isInteger(maxRowsPerRequest) || maxRowsPerRequest <= 0) bad("--max-rows-per-request must be a positive integer");
  const fetchDelayMs = numArg(m, "fetch-delay-ms", 1500);
  if (!(fetchDelayMs >= 0)) bad("--fetch-delay-ms must be ≥ 0");

  return {
    symbols,
    qtyUnit: qtyRaw,
    from,
    to,
    timeframe: (m.get("timeframe") ?? "ONE_MINUTE") as CandleInterval,
    sides,
    configs,
    settings,
    times,
    rollDays,
    blockDaysBeforeTender,
    marginPct,
    marginAsOf: m.get("margin-as-of") ?? DEFAULT_MCX_MARGIN_AS_OF,
    recordedDir: m.get("recorded-dir") ?? null,
    contractsPath: m.get("contracts") ?? null,
    maxRowsPerRequest,
    fetchDelayMs,
    out: m.get("out") ?? "./data/backtest",
    futConfigPath: m.get("fut-config") ?? null,
  };
}

const pct = (x: number): string => `${Number((x * 100).toPrecision(6))}%`;
const PENDING = "(default; trader decision pending)";
const DAY_MS = 86_400_000;

/** ₹ per point per lot from M3a's spec, through the rename-stable names (lotsize × per order unit). */
function perLotOf(u: string): number {
  const sp = mcxSpec(u);
  return Math.round(sp.lotsizeExpected * sp.pointValuePerQtyUnit * 1e6) / 1e6;
}

/** Every setting the run used, as [label, value] rows for the report's "Exact test setup". */
export function mcxSetupLines(c: McxRunConfig): [string, string][] {
  const first = c.configs[c.symbols[0]!.symbol]!;
  const s = c.settings;
  const t = c.times;
  const o = t.offsets;
  const cal = mcxCalendarFor(t);
  const exit =
    first.exitMode === "points"
      ? `points: stop ${first.slPoints} pts, target ${first.targetPoints} pts (snapped to the contract tick toward the fill)`
      : `pct: stop ${first.slPct}%, target ${first.targetPct}% of the fill (% levels are not snapped to the tick)`;
  const overrides = [
    t.raw.holidays !== null ? `--mcx-holidays ${t.raw.holidays}` : null,
    t.raw.closeSwitches !== null ? `--mcx-close-switches ${t.raw.closeSwitches}` : null,
    t.raw.devolvement !== null ? `--devolvement-days ${t.raw.devolvement}` : null,
  ].filter(Boolean);
  const underlyings = [...new Set(c.symbols.map((x) => x.underlying))];
  const delivery = underlyings.filter((u) => mcxSpec(u).settlement === "delivery");
  const rows: [string, string][] = [
    ["Exchange", "MCX commodity futures (FUTCOM), intraday (MIS) only; no position is held past a date"],
    ["Symbols", c.symbols.map((x) => `${x.symbol} → ${x.underlying} (lots ${x.lots}, trades ${x.tradesPath})`).join("; ")],
    ["Window", `${c.from} .. ${c.to} (IST), ${c.timeframe} candles`],
    ["TradingView qty unit", `${c.qtyUnit} (verify once on a real export)`],
    ["Sides", `${c.sides} (allowLong ${first.allowLong}, allowShort ${first.allowShort})`],
    ["Exit", `${exit}; a candle touching both levels counts as a stop (pessimistic) ${PENDING}`],
    [
      "Band",
      `±${first.bandLowerPct}% / ±${first.bandUpperPct}% of the alert price, against the traded contract's price (bandRef traded; ` +
        "no spot on MCX; chart_contract refused). On TradingView-roll days the alert price can be the other month's: a month spread beyond the band skips outside_price_band",
    ],
    [
      "Fill",
      "the traded contract's candle open at the signal minute (else the latest earlier close), never the alert price: TradingView's 1! rolls " +
        "by volume days before expiry (02 §8.5), so the alert price can be another month's",
    ],
    [
      "Contract choice",
      `M3a's resolveMcxFuture on M2's McxCalendar (one buffer day added to windows reaching past its completeUntil; contracts past the spec's ` +
        `reviewedThroughExpiry never traded): roll ${c.rollDays} trading day(s) before expiry (cash-settled) or before Angel's block ` +
        `(delivery-settled${delivery.length ? `: ${delivery.join(", ")}` : ""}: the tender period from mcxSpec + Angel's ${c.blockDaysBeforeTender} trading days before it) ${PENDING}`,
    ],
    [
      "MCX session",
      `M2's MCX calendar (src/util/mcxCalendar.ts): holidays complete until ${cal.holidaysCompleteUntil}, closes verified until ${cal.closeVerifiedUntil}, ` +
        `devolvement days known ${cal.devolvementKnownFrom}..${cal.devolvementKnownUntil}, no data after ${cal.dataUntil} (closed); ` +
        `overrides: ${overrides.length ? overrides.join("; ") : "none"}; MCX_* environment variables not read`,
    ],
    [
      "Angel MCX cut-off",
      "15 min before the close; 45 min before on option-devolvement days and on days whose status is unknown (M2; 09-mcx.md §5.5)",
    ],
    ["Entries", `from ${o.entryStartAfterOpenMin} min after the open to ${o.lastEntryBeforeCutoffMin} min before Angel's MCX cut-off ${PENDING}`],
    ["Square-off", `${o.squareOffBeforeCutoffMin} min before Angel's MCX cut-off, at that minute's candle close ${PENDING}`],
    [
      "₹ per point per lot",
      underlyings
        .map((u) => {
          const sp = mcxSpec(u);
          return `${u} ${perLotOf(u)} (= lotsize ${sp.lotsizeExpected} ${sp.lotsizeUnit} × ₹${sp.pointValuePerQtyUnit} per order unit; ${sp.settlement})`;
        })
        .join("; ") + " — mcxSpec (M3a's reviewed table: MCX contract specs, Angel's master, TradingView pointvalue)",
    ],
    ["Order quantity", "lots × Angel's lotsize (M3a qtyUnit \"units\"; canary pending). P&L = Δ × order qty × ₹ per order unit"],
    ["Margin", `${c.marginPct}% of one lot's notional at entry; as of: ${c.marginAsOf}`],
    [
      "Engine",
      "the live decide(); until M1/M4 the MCX contract is shown to it in ₹-per-point units (lot = ₹ per point per lot), " +
        "so sizing, notional, risk at the stop and margin are in rupees",
    ],
    [
      "Data source",
      `Angel getCandleData (exchange MCX, ${c.timeframe}), the full session per date, ≤ ${c.maxRowsPerRequest} rows per request, ` +
        `paced ${c.fetchDelayMs} ms with one retry; expired contracts have no Angel history → recorded ` +
        `(${c.recordedDir ?? "none given"}; sorted and trimmed to the session)${c.contractsPath ? `; extra (expired) contracts: ${c.contractsPath}` : ""}`,
    ],
    ["Capital", `₹${s.totalCapital} (re-confirmed every day)`],
    ["Max open positions", `${s.maxOpenPositions}`],
    ["Daily max loss", `₹${s.maxDailyLoss} (realised P&L only; resets per IST day)`],
  ];
  for (const k of MCX_RISK_KEYS) {
    const v = s[k];
    rows.push([k, v === undefined ? "not set (fail-closed: required ones skip futures_not_configured)" : String(v)]);
  }
  rows.push(["Futures risk config file", c.futConfigPath ?? "none (flags only)"]);
  rows.push([
    "Cost schedule",
    MCX_COST_SCHEDULES.map(
      (x) =>
        `from ${x.effectiveFrom}: ₹${x.brokeragePerOrder}/order, CTT ${pct(x.cttSellRate)} sell (non-agri), MCX ${pct(x.mcxTxnRate)} each side, ` +
        `SEBI ₹10/cr, stamp ${pct(x.stampBuyRate)} buy, GST ${pct(x.gstRate)}`,
    ).join("; ") + " (09-mcx.md §7; 02 §7)",
  ]);
  rows.push(["Slippage", "not modelled (fills at the candle open / the exact level)"]);
  return rows;
}

/** Run-level warnings for the report's banners. */
export function mcxRunWarnings(c: McxRunConfig): string[] {
  const out: string[] = [];
  const times = mcxDayTimesFor(c);
  const uncovered: string[] = [];
  for (let ms = Date.parse(`${c.from}T00:00:00Z`); ms <= Date.parse(`${c.to}T00:00:00Z`); ms += DAY_MS) {
    const d = new Date(ms).toISOString().slice(0, 10);
    const t = times(d);
    if (t && t.covered === false) uncovered.push(`${d}${t.devolvement === "assumed" ? " (devolvement assumed)" : ""}${t.closeVerified === false ? " (close inferred)" : ""}`);
  }
  if (uncovered.length > 0) {
    const shown = uncovered.slice(0, 8).join(", ") + (uncovered.length > 8 ? `, … (${uncovered.length} in all)` : "");
    out.push(
      `MCX trading days not fully covered by M2's calendar data: ${shown}. A devolvement-assumed day uses Angel's early (45-min) cut-off; ` +
        "an unpublished holiday list may miss a closure (see the Days table).",
    );
  }
  const gas = c.symbols.filter((x) => x.underlying === "NATURALGAS" || x.underlying === "NATGASMINI").map((x) => x.underlying);
  if (gas.length > 0) {
    out.push(
      `${[...new Set(gas)].join(", ")}: natural-gas month spreads can exceed 2%. On days TradingView's 1! already shows another month than the ` +
        "traded contract, the alert price differs from the traded price by that spread, and the signal skips outside_price_band.",
    );
  }
  const delivery = [...new Set(c.symbols.map((x) => x.underlying))].filter((u) => mcxSpec(u).settlement === "delivery");
  if (delivery.length > 0) {
    out.push(
      `${delivery.join(", ")}: compulsory delivery. M3a's resolver never enters a contract in its last tender + ${c.blockDaysBeforeTender} (Angel's block) + ` +
        `${c.rollDays} (roll) MCX trading days; entries trade the next contract instead.`,
    );
  }
  return out;
}
