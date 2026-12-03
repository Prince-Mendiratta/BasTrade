// MCX M9a — the MCX backtest runner's pure parts (`--exchange MCX`): CLI parsing, the per-date
// MCX session times, the "Exact test setup" listing and the run warnings. The I/O (session, scrip
// master, candle fetches, files) lives in scripts/backtest-run.ts (mainMcx).
//
// Times are PARAMETERS until M2's MCX calendar merges (src/util/mcxCalendar.ts + segmentTimes'
// mcxDayTimes): the close per date (`--mcx-close`, or dated `--mcx-close-switches` for the US-DST
// switches: 23:30 in US summer, 23:55 in US winter, 09-mcx.md §2.1–§2.2), the evening-only holidays
// (open 17:00), the full holidays, and the option-devolvement days on which Angel squares off 45
// minutes before the close instead of 15 (§5.5). Entry start, last entry and square-off are
// OFFSETS (M2's names and defaults): 15 min after the open, 70 and 40 min before Angel's cut-off,
// so the square-off moves with the close (winter 23:00, summer 22:35; 09 §12.2).
//
// Fail-closed like the NFO runner: the futures risk settings have no defaults; the ₹ multiplier
// has none either (--point-value-per-lot until M3a's mcxSpec merges). Intraday only.

import type { EngineSettings, FuturesRiskSettings, SymbolConfig } from "../engine/types.ts";
import type { CandleInterval } from "../broker/candles.ts";
import type { QtyUnit } from "./futuresIngest.ts";
import type { SideFilter } from "./ingest.ts";
import { MCX_COST_SCHEDULES } from "./mcxCosts.ts";
import type { McxDayTimes } from "./mcxReplay.ts";
import { lookupMcxSpec } from "./mcxSpec.ts";

/** MCX non-agri open, and the open of an evening-only holiday (09-mcx.md §2.1, §3). Local until M2. */
export const MCX_OPEN = "09:00";
export const MCX_EVENING_OPEN = "17:00";
/** Angel's MCX intraday square-off: 15 min before the close; 45 on option-devolvement days (09 §5.5). */
export const ANGEL_MCX_CUTOFF_BEFORE_CLOSE_MIN = 15;
export const ANGEL_MCX_DEVOLVEMENT_CUTOFF_BEFORE_CLOSE_MIN = 45;
/** The minimum gap between our square-off and Angel's cut-off (M2: 23:38 is the latest at 60 s). */
export const MIN_SQUARE_OFF_BEFORE_CUTOFF_MIN = 2;
export const MAX_OFFSET_MIN = 300;

export interface McxEodOffsets {
  entryStartAfterOpenMin: number;
  lastEntryBeforeCutoffMin: number;
  squareOffBeforeCutoffMin: number;
}
/** M2's DEFAULT_MCX_EOD_OFFSETS (09-mcx.md §12.2: last entry 22:30 / square-off 23:00 in winter). */
export const DEFAULT_MCX_EOD_OFFSETS: McxEodOffsets = {
  entryStartAfterOpenMin: 15,
  lastEntryBeforeCutoffMin: 70,
  squareOffBeforeCutoffMin: 40,
};

/** Default margin: CRUDEOIL/NATURALGAS/SILVER floor 10% + 1% ELM (09 §4.1); gold's is 6% + 1%. */
export const DEFAULT_MCX_MARGIN_PCT = 11;
export const DEFAULT_MCX_MARGIN_AS_OF = "09-mcx.md §4.1 exchange floor (10% + 1% ELM; gold 6% + 1%), not an Angel quote";

export interface McxTimesFlags {
  open: string;
  /** --mcx-close: the close for every date no switch covers. */
  defaultClose: string | null;
  /** --mcx-close-switches: each close applies from its date on (ascending). */
  closeSwitches: { from: string; close: string }[];
  eveningOnly: string[];
  holidays: string[];
  devolvement: string[];
  offsets: McxEodOffsets;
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
  rollDays: number;
  marginPct: number;
  marginAsOf: string;
  /** --point-value-per-lot: ₹ per 1.0 move per lot, by underlying (until M3a's mcxSpec). */
  pointValuePerLot: Record<string, number>;
  recordedDir: string | null;
  contractsPath: string | null;
  maxRowsPerRequest: number;
  fetchDelayMs: number;
  out: string;
  futConfigPath: string | null;
}

const HHMM = /^([01]\d|2[0-3]):[0-5]\d$/;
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
const hm = (s: string): number => Number(s.slice(0, 2)) * 60 + Number(s.slice(3, 5));
const fmt = (min: number): string => `${String(Math.floor(min / 60)).padStart(2, "0")}:${String(min % 60).padStart(2, "0")}`;
const DAY_MS = 86_400_000;
function weekday(date: string): boolean {
  const dow = new Date(Date.parse(`${date}T00:00:00Z`)).getUTCDay();
  return dow !== 0 && dow !== 6;
}

/** The MCX close on `date` from the flags, or null when none covers it. */
export function mcxCloseFor(date: string, t: McxTimesFlags): string | null {
  let close = t.defaultClose;
  for (const s of t.closeSwitches) if (s.from <= date) close = s.close;
  return close;
}

/**
 * The date's MCX times from the flags, or null when MCX is closed (weekend or full holiday).
 * Matches M2's mcxDayTimes for the same facts (tests pin the values M2's tests use).
 */
export function mcxDayTimesFromFlags(date: string, t: McxTimesFlags): McxDayTimes | null {
  if (!weekday(date) || t.holidays.includes(date)) return null;
  const close = mcxCloseFor(date, t);
  if (close === null) return null;
  const open = t.eveningOnly.includes(date) ? MCX_EVENING_OPEN : t.open;
  const cutoffMin =
    hm(close) - (t.devolvement.includes(date) ? ANGEL_MCX_DEVOLVEMENT_CUTOFF_BEFORE_CLOSE_MIN : ANGEL_MCX_CUTOFF_BEFORE_CLOSE_MIN);
  return {
    open,
    close,
    brokerCutoff: fmt(cutoffMin),
    entryStart: fmt(hm(open) + t.offsets.entryStartAfterOpenMin),
    lastEntry: fmt(cutoffMin - t.offsets.lastEntryBeforeCutoffMin),
    squareOffAt: fmt(cutoffMin - t.offsets.squareOffBeforeCutoffMin),
  };
}

function wholeMinutes(m: Map<string, string>, key: string, dflt: number): number {
  const v = numArg(m, key, dflt);
  if (!Number.isInteger(v)) bad(`--${key} must be a whole number of minutes (got ${v})`);
  if (v < 0 || v > MAX_OFFSET_MIN) bad(`--${key} must be between 0 and ${MAX_OFFSET_MIN} minutes (got ${v})`);
  return v;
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
  if (m.has("last-entry")) bad("--last-entry is a clock time; MCX times are offsets from Angel's cut-off: use --last-entry-before-cutoff <min>");
  if (m.has("square-off")) bad("--square-off is a clock time; MCX times are offsets from Angel's cut-off: use --square-off-before-cutoff <min>");
  if (m.has("expiry-cutoff")) bad("--expiry-cutoff does not apply to MCX: --roll-days keeps entries off a contract's last day(s)");
  if ((m.get("band-ref") ?? "").toLowerCase() === "spot") bad("--band-ref spot is refused on MCX: commodities have no spot series (use chart_contract or traded)");
  const bandRef = oneOf(m, "band-ref", ["chart_contract", "traded"] as const, "chart_contract");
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

  // MCX session times (until M2): the close per date, evening-only days, holidays, devolvement days.
  const open = m.get("mcx-open") ?? MCX_OPEN;
  if (!HHMM.test(open)) bad(`--mcx-open must be HH:MM (got "${open}")`);
  const defaultClose = m.get("mcx-close") ?? null;
  if (defaultClose !== null && !HHMM.test(defaultClose)) bad(`--mcx-close must be HH:MM (got "${defaultClose}")`);
  const closeSwitches = list(m, "mcx-close-switches").map((x) => {
    const mm = /^(\d{4}-\d{2}-\d{2})=(\d{2}:\d{2})$/.exec(x);
    if (!mm || !HHMM.test(mm[2]!)) bad(`--mcx-close-switches entries are YYYY-MM-DD=HH:MM (got "${x}")`);
    return { from: mm[1]!, close: mm[2]! };
  });
  closeSwitches.sort((a, b) => (a.from < b.from ? -1 : a.from > b.from ? 1 : 0));
  if (defaultClose === null && closeSwitches.length === 0) {
    bad(
      "--mcx-close HH:MM (or --mcx-close-switches YYYY-MM-DD=HH:MM,...) is required until M2's MCX calendar merges: " +
        "23:55 for US-winter dates (2 Nov 2026 – 12 Mar 2027), 23:30 for US-summer dates (9 Mar – 1 Nov 2026) (09-mcx.md §2.2)",
    );
  }
  const offsets: McxEodOffsets = {
    entryStartAfterOpenMin: wholeMinutes(m, "entry-start-after-open", DEFAULT_MCX_EOD_OFFSETS.entryStartAfterOpenMin),
    lastEntryBeforeCutoffMin: wholeMinutes(m, "last-entry-before-cutoff", DEFAULT_MCX_EOD_OFFSETS.lastEntryBeforeCutoffMin),
    squareOffBeforeCutoffMin: wholeMinutes(m, "square-off-before-cutoff", DEFAULT_MCX_EOD_OFFSETS.squareOffBeforeCutoffMin),
  };
  if (offsets.squareOffBeforeCutoffMin < MIN_SQUARE_OFF_BEFORE_CUTOFF_MIN) {
    bad(`--square-off-before-cutoff must be at least ${MIN_SQUARE_OFF_BEFORE_CUTOFF_MIN} min (our square-off must finish before Angel's MCX cut-off)`);
  }
  if (offsets.lastEntryBeforeCutoffMin <= offsets.squareOffBeforeCutoffMin) {
    bad("--last-entry-before-cutoff must be larger than --square-off-before-cutoff (the last entry comes before the square-off)");
  }
  const times: McxTimesFlags = {
    open,
    defaultClose,
    closeSwitches,
    eveningOnly: dates(m, "evening-only-days"),
    holidays: dates(m, "holidays"),
    devolvement: dates(m, "devolvement-days"),
    offsets,
  };
  for (let ms = Date.parse(`${from}T00:00:00Z`); ms <= Date.parse(`${to}T00:00:00Z`); ms += DAY_MS) {
    const d = new Date(ms).toISOString().slice(0, 10);
    if (weekday(d) && !times.holidays.includes(d) && mcxCloseFor(d, times) === null) {
      bad(`no MCX close is known for ${d}: add --mcx-close or a --mcx-close-switches entry on or before it`);
    }
  }

  // ₹ per point per lot: M3a's spec when merged, else --point-value-per-lot (never guessed).
  const pointValuePerLot: Record<string, number> = {};
  for (const x of list(m, "point-value-per-lot")) {
    const mm = /^([A-Za-z][A-Za-z0-9]*)=(\d+(?:\.\d+)?)$/.exec(x);
    const v = mm ? Number(mm[2]) : NaN;
    if (!mm || !Number.isInteger(v) || v <= 0) bad(`--point-value-per-lot entries are UNDERLYING=<whole ₹ per 1.0 move per lot> (got "${x}")`);
    pointValuePerLot[mm[1]!.toUpperCase()] = v;
  }
  for (const s of symbols) {
    if (lookupMcxSpec(s.underlying) === undefined && pointValuePerLot[s.underlying] === undefined) {
      bad(
        `--point-value-per-lot is required for ${s.underlying} until M3a's mcxSpec merges: ₹ per 1.0 price move per lot ` +
          "(TradingView's pointvalue; 02 §1.4: CRUDEOIL=100, CRUDEOILM=10, GOLDM=10, NATURALGAS=1250, SILVERM=5). The master lotsize is NOT it.",
      );
    }
  }

  const rollDays = numArg(m, "roll-days", 1);
  if (!Number.isInteger(rollDays) || rollDays < 0) bad("--roll-days must be a non-negative integer");
  const marginPct = numArg(m, "margin-pct", DEFAULT_MCX_MARGIN_PCT);
  if (!(marginPct > 0 && marginPct <= 100)) bad("--margin-pct must be in (0, 100]");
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
    marginPct,
    marginAsOf: m.get("margin-as-of") ?? DEFAULT_MCX_MARGIN_AS_OF,
    pointValuePerLot,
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

/** Every setting the run used, as [label, value] rows for the report's "Exact test setup". */
export function mcxSetupLines(c: McxRunConfig): [string, string][] {
  const first = c.configs[c.symbols[0]!.symbol]!;
  const s = c.settings;
  const t = c.times;
  const o = t.offsets;
  const exit =
    first.exitMode === "points"
      ? `points: stop ${first.slPoints} pts, target ${first.targetPoints} pts (snapped to the contract tick)`
      : `pct: stop ${first.slPct}%, target ${first.targetPct}% of the fill`;
  const closes = [
    ...(t.defaultClose !== null ? [`${t.defaultClose} (--mcx-close)`] : []),
    ...t.closeSwitches.map((x) => `${x.close} from ${x.from}`),
  ].join("; ");
  const rows: [string, string][] = [
    ["Exchange", "MCX commodity futures (FUTCOM), intraday (MIS) only; no position is held past a date"],
    ["Symbols", c.symbols.map((x) => `${x.symbol} → ${x.underlying} (lots ${x.lots}, trades ${x.tradesPath})`).join("; ")],
    ["Window", `${c.from} .. ${c.to} (IST), ${c.timeframe} candles`],
    ["TradingView qty unit", `${c.qtyUnit} (verify once on a real export)`],
    ["Sides", `${c.sides} (allowLong ${first.allowLong}, allowShort ${first.allowShort})`],
    ["Exit", `${exit} ${PENDING}`],
    ["Band", `±${first.bandLowerPct}% / ±${first.bandUpperPct}%; reference ${first.bandRef} (no spot on MCX)`],
    [
      "Fill",
      "the signal price when the traded contract is the front contract (what <UNDERLYING>1! shows); else the traded contract's candle open at the signal minute",
    ],
    [
      "Contract roll",
      `${c.rollDays} MCX trading day(s) before expiry, expiry day = 1 (0 = never early) ${PENDING}; ` +
        "bullion's tender roll (M3a) is not modelled: use ≥ 4 for GOLD*/SILVER*",
    ],
    [
      "MCX session",
      `open ${t.open} (${MCX_EVENING_OPEN} on evening-only days: ${t.eveningOnly.join(", ") || "none given"}); close ${closes}; ` +
        `full holidays: ${t.holidays.join(", ") || "none given"} (flags; M2's MCX calendar is not merged)`,
    ],
    [
      "Angel MCX cut-off",
      `${ANGEL_MCX_CUTOFF_BEFORE_CLOSE_MIN} min before the close; ${ANGEL_MCX_DEVOLVEMENT_CUTOFF_BEFORE_CLOSE_MIN} min before on option-devolvement days: ` +
        `${t.devolvement.join(", ") || "none given"} (09-mcx.md §5.5)`,
    ],
    ["Entries", `from ${o.entryStartAfterOpenMin} min after the open to ${o.lastEntryBeforeCutoffMin} min before Angel's MCX cut-off ${PENDING}`],
    ["Square-off", `${o.squareOffBeforeCutoffMin} min before Angel's MCX cut-off, at that minute's candle close ${PENDING}`],
    [
      "₹ per point per lot",
      c.symbols
        .map((x) => {
          const flag = c.pointValuePerLot[x.underlying];
          return flag !== undefined ? `${x.underlying} ${flag} (--point-value-per-lot; TradingView pointvalue, 02 §1.4)` : `${x.underlying} from mcxSpec (M3a)`;
        })
        .join("; "),
    ],
    ["Broker quantity", "lots × the master lotsize (02 §2: MCX order quantity is in lotsize units; canary pending)"],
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
        `(${c.recordedDir ?? "none given"})${c.contractsPath ? `; extra (expired) contracts: ${c.contractsPath}` : ""}`,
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
  rows.push(["Slippage", "not modelled (fills at the signal / candle open / exact level)"]);
  return rows;
}

/** Run-level warnings for the report's banners. */
export function mcxRunWarnings(c: McxRunConfig): string[] {
  const out: string[] = [];
  if (c.times.devolvement.length === 0) {
    out.push(
      "No --devolvement-days given: on MCX option-devolvement days Angel squares off intraday positions 45 min before the close " +
        "(Dec 2026: 16, 23, 28, 29, 31; 09-mcx.md §5.5). This run assumes the normal 15-min cut-off on every date.",
    );
  }
  const bullion = c.symbols.filter((x) => /^(GOLD|SILVER)/.test(x.underlying)).map((x) => x.underlying);
  if (bullion.length > 0 && c.rollDays < 4) {
    out.push(
      `${bullion.join(", ")}: bullion is delivery-settled; Angel blocks fresh positions from the first tender day (the last 3 trading days incl. expiry, ` +
        `09-mcx.md §1 item 7). --roll-days ${c.rollDays} may trade a contract Angel would refuse: use ≥ 4.`,
    );
  }
  if (Object.keys(c.pointValuePerLot).length > 0) {
    out.push("₹ per point per lot comes from --point-value-per-lot, not a reviewed spec table (M3a's mcxSpec is not merged yet).");
  }
  out.push("MCX session times come from flags (M2's MCX calendar is not merged): check each date's close against the US-DST switches.");
  return out;
}
