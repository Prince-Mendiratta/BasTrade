// Core domain types for the BasTrade decision engine.
// These encode the alert contract + data model from docs/specs/design-spec.md.
// Entry-only. Since v2 / Batch B: BUY opens a LONG and SELL opens a SHORT (never "close a long").

/**
 * MIS (intraday), CNC (equity delivery) and — since Wave 2 F1 — NRML (F&O carry-forward). NRML is
 * representable so the broker mapping is total; the dashboard still only offers MIS / CNC.
 */
export type Product = "MIS" | "CNC" | "NRML";

// ── Instrument identity (Wave 2 F1) ─────────────────────────────────────────────────
// A position stores the exact contract it traded. Every follow-up order (stop, target,
// flatten, square-off) is keyed by this snapshot, never by re-resolving the alert symbol —
// after a futures roll the symbol maps to a DIFFERENT contract. Types only: the engine does
// not read them yet (F2 adds kind-aware gates).

/**
 * Exchange of an instrument. Tokens are unique only WITHIN an exchange (MCX shares 117 tokens with
 * NSE / NFO: docs/research/2026-11-28-algo/10-mcx-code-impact.md §2.1). MCX M1 — "MCX" is
 * representable everywhere; it cannot trade until the three gates open (MCX M7; src/market/segment.ts).
 */
export type InstrumentExchange = "NSE" | "BSE" | "NFO" | "MCX";

/** The identity of one tradeable contract: exchange + numeric token (stringified "NFO:58875"). */
export interface InstrumentKey {
  exchange: InstrumentExchange;
  token: string;
}

export type ContractKind = "EQ" | "FUT";

/**
 * MCX M1 — what the broker's order `quantity` counts for a contract: "units" = lots × lotSize (NSE
 * equity, NFO, and MCX per 02 §1.1, pending the M0 canary) or "lots".
 */
export type QtyUnit = "units" | "lots";

/** The contract a position traded, frozen at entry (positions.inst_* columns). */
export interface ContractSnapshot extends InstrumentKey {
  kind: ContractKind;
  /** EQ: the symbol itself. FUT: the index/stock the future is on (e.g. NIFTY). */
  underlying: string;
  tradingsymbol: string;
  /** FUT only: expiry date, ISO YYYY-MM-DD. */
  expiry?: string;
  /** Units per lot (EQ: 1). */
  lotSize: number;
  /** Tick in RUPEES (the scrip master stores paise). */
  tickSize: number;
  /**
   * MCX M1 (03 §3.9) — what the order quantity (and `qty` everywhere) counts. Absent = "units" on NSE /
   * NFO (every EQ and NFO snapshot). FAIL-SAFE: absent on MCX, or null (an unusable stored value) =
   * UNKNOWN — every ₹ computation refuses (src/market/segment.ts pointValueOf / qtyUnitOf). FUT only.
   */
  qtyUnit?: QtyUnit | null;
  /**
   * MCX M1 (03 §3.9) — ₹ of P&L per 1.0 price move PER UNIT OF ORDER QUANTITY (per `qtyUnit`) — NOT
   * per lot. Absent = 1 (every EQ and NFO snapshot). On MCX the master's lotsize is not the rupee
   * multiplier (02 §1.4), so per unit = ₹ per point per lot ÷ lotsize: GOLDM 10 / 100 = 0.1; GOLD
   * 100 / 1 = 100; ZINC 5000 / 5 = 1000; CRUDEOIL 100 / 100 = 1. (Feeding the per-lot figure — M3a's
   * `pointValuePerLot` — would be a 100× error on GOLDM.) Every ₹ figure (P&L, notional, risk) is
   * price × qty × pointValue. FUT only; never inferred — the MCX contract-spec table (M3) supplies it.
   * FAIL-SAFE: the absent = 1 default is NSE / NFO only. Absent on MCX (or without a known qtyUnit), or
   * null (an unusable stored value) = UNKNOWN: every ₹ computation refuses, never assumes 1.
   */
  pointValue?: number | null;
}

/**
 * Wave 2 F2 — the resolved contract the engine evaluates a FUT entry against, plus the market
 * inputs only the caller can know. The CALLER (webhook / replay) builds it; the engine never
 * resolves, fetches or caches anything. Every optional field fails closed when it is needed and
 * absent.
 */
export interface InstrumentContext extends ContractSnapshot {
  /** Exchange margin for ONE lot in ₹ (SPAN + exposure), from the caller's off-hot-path cache. */
  marginPerLot?: number;
  /** When `marginPerLot` was fetched (epoch ms). Absent or older than futMarginMaxAgeS → stale. */
  marginAsOf?: number;
  /** LTP of the underlying index (bandRef = "spot"). */
  underlyingLtp?: number;
  /** LTP of the contract the alert chart shows, e.g. NIFTY1! (bandRef = "chart_contract"). */
  chartContractLtp?: number;
  /**
   * MCX M4 — MCX only (REQUIRED there; NFO ignores it): the first IST date (YYYY-MM-DD) on which no NEW
   * entry may open in this contract — M3a's `mcxContractStatus`: `firstRollDay ?? firstBlockedDay ??
   * expiry` (its roll window, Angel's pre-tender block, or the expiry day). The engine has no calendar,
   * so the caller passes it; absent, malformed, after the expiry, or ≤ today → `contract_unresolved`
   * (M3a picks the next contract; the engine refuses a restricted one it is handed). Never on the intent.
   */
  noEntryFrom?: string;
}

/**
 * MCX M4 — one IST date's MCX times, resolved by the CALLER from M2's time model: pass
 * `mcxDayTimes(istDate(now), offsets)` (src/util/segmentTimes.ts), or null when it returns null (MCX does
 * not trade that day). The engine has no calendar: US summer / winter closes, holiday halves and
 * option-devolvement days all arrive here. Anything missing or malformed → `outside_hours` (fail closed).
 */
export interface McxDayContext {
  /** The IST date these times are for. Not the decision's IST date → outside_hours. */
  date: string;
  /** The day's MCX sessions, "HH:MM" IST, both ends inclusive. Empty → outside_hours. */
  sessions: readonly { open: string; close: string }[];
  /** Angel's intraday auto square-off that day: close − 15 min (− 45 on a devolvement day). */
  brokerCutoff: string;
  /** M2's first entry: the day's first open + the trader's offset (09:15; 17:15 on an evening-only day). */
  entryStart: string;
  /** M2's last entry: Angel's cut-off − the trader's offset (22:30 winter, 22:05 summer; 30 min earlier on a devolvement day). */
  lastEntry: string;
  /**
   * M2's last minute an order of ours may go out: Angel's cut-off − the square-off margin, rounded down
   * (23:38 on a winter day). A v3 CLOSE is allowed up to it; Angel refuses AT the cut-off.
   */
  latestSquareOff: string;
  /**
   * M2's `covered`: every piece of the date's data (holidays, the close, devolvement days) is published
   * and verified. Not true → no NEW entry (outside_hours): never trade on a guessed calendar. A v3 close
   * does not need it (closing reduces risk).
   */
  covered: boolean;
}

/** Which price the band guard compares the alert price against (per symbol). */
export type BandRef = "traded" | "chart_contract" | "spot";

/** Whether the daily ₹ risk budget gate (risk_budget) is enforced. */
export type RiskBudgetMode = "daily" | "off";

// ── Exits (Wave 2 F2) ───────────────────────────────────────────────────────────────

/** How a symbol's stop and target are expressed: a % of the fill, or absolute index points. */
export type ExitMode = "pct" | "points";

/**
 * The exit spec carried on a futures OrderIntent. `sl` / `target` are percentages when
 * mode = "pct" (exactly slPct / targetPct) and absolute price points when mode = "points".
 * Levels are always derived from the ACTUAL fill (src/engine/side.ts:protectiveLevels).
 */
export interface ExitSpec {
  mode: ExitMode;
  sl: number;
  target: number;
  /**
   * v3 — NO profit target (targetMode "none"): only the stop is placed; `target` is 0 and ignored.
   * protectiveLevels then returns a NaN target level (never a price to place).
   */
  noTarget?: true;
}

/** The entry action on the wire. BUY = open a LONG; SELL = open a SHORT. Never an exit. */
export type Action = "BUY" | "SELL";

/**
 * Trading rules v3 — what an alert may say: an entry action, or EXIT (close the position this
 * alert's indicator opened). EXIT is acted on only for a v3 symbol (signalMode v3_long_short_exit).
 */
export type SignalAction = Action | "EXIT";

/**
 * v3 — per symbol. "v2_entry_only" (the default when absent): BUY opens a long, SELL a short, an
 * opposite alert is skipped, exits only via stop / target / EOD. "v3_long_short_exit": GO LONG / GO
 * SHORT / EXIT with reversal (docs/specs/trading-decisions-v3-signals.md).
 */
export type SignalMode = "v2_entry_only" | "v3_long_short_exit";

/** v3 — "none": no profit target (the default for a v3 symbol); "fixed": targetPoints. v2 ignores it. */
export type TargetMode = "fixed" | "none";

/** Which way a position faces. Persisted as positions.side (default 'LONG'). */
export type PositionSide = "LONG" | "SHORT";

/** The webhook payload TradingView sends. */
export interface Signal {
  secret: string;
  symbol: string; // TradingView ticker, e.g. "RELIANCE"
  price: number; // reference price at signal time (for the band guard)
  barTime: string; // {{time}} — signal bar time; part of the idempotency key
  // BUY = open a LONG, SELL = open a SHORT, EXIT = close (v3 symbols only). The webhook upper-cases
  // the wire value before the engine sees it (case-insensitive contract).
  action: SignalAction;
  // Phase 4 / Batch J.1 — OPTIONAL attribution tag from the alert body. Persisted on
  // positions.strategy_id so the Reports tab can group P&L by strategy. NULL = "default"
  // bucket. Validated upstream in the webhook (length ≤ 32, [A-Za-z0-9_-]+); the engine
  // ignores it — it is metadata only.
  strategyId?: string | null;
  // v2 Batch A — OPTIONAL TradingView `{{timenow}}` (when the alert fired). Recorded on the
  // trace to measure TradingView → server delivery lag. SECOND resolution only. Metadata
  // only: the engine ignores it and it is NOT part of the idempotency key.
  firedAt?: string | null;
  // v3 — OPTIONAL TradingView `{{exchange}}` of the chart that fired. A value ending "_DLY" (e.g.
  // "NSE_DLY") is a DELAYED feed (15 min late): the engine refuses the alert (delayed_data_alert).
  exchange?: string | null;
}

/** Per-symbol configuration (the dashboard's Symbols table). */
export interface SymbolConfig {
  symbol: string;
  enabled: boolean;
  product: Product;
  qty: number; // fixed shares per trade
  slPct: number; // stop-loss %, default 1
  targetPct: number; // target %, default 2
  bandLowerPct: number; // floor = price * (1 - bandLowerPct/100)
  bandUpperPct: number; // ceil  = price * (1 + bandUpperPct/100)
  // Phase 4 — paper routing. paperMode=true routes this symbol's orders to PaperBroker.
  // paperSlippageTicks is the adverse fill offset in TICKS (multiplied by the symbol's
  // tick size at fill time); default 1 = one tick. Both default-safe for older callers
  // (legacy code constructing a SymbolConfig without these still routes live with 1 tick).
  paperMode?: boolean;
  paperSlippageTicks?: number;
  // Batch B — per-side switches. Optional for back-compat with callers that predate shorts:
  // an ABSENT allowLong means ON (existing symbols keep trading long) and an ABSENT allowShort
  // means OFF (fail-safe: shorts are enabled symbol by symbol). Shorts also require MIS.
  allowLong?: boolean;
  allowShort?: boolean;
  // ── Wave 2 F2 — index futures. ALL optional: a symbol with none of these set is equity and
  // decides byte-identically to v2. For FUT, `product` MIS = intraday, NRML = carry-forward.
  /** Instrument kind. Absent = "EQ". */
  kind?: ContractKind;
  /**
   * MCX M4 — the exchange the symbol trades on. Absent = today's meaning (EQ: NSE; FUT: NFO). "MCX" makes
   * it an MCX commodity future (kind must be FUT): segment_disabled until mcxEnabled, its own hours, margin
   * budget, basis bound and lockout key. EQ accepts NSE / BSE, FUT accepts NFO / MCX; anything else →
   * futures_not_configured. When set, a snapshot on another exchange → exchange_mismatch (a legacy FUT row
   * without it keeps today's contract_unresolved for a non-NFO snapshot).
   */
  exchange?: InstrumentExchange;
  /** FUT: the index the alert symbol maps to (e.g. "NIFTY" for "NIFTY1!"). Absent = symbol. */
  underlying?: string;
  /** FUT: fixed lots per trade (positive integer). `qty` is ignored for FUT. */
  lots?: number;
  /** Absent = "pct" (slPct / targetPct). "points" uses slPoints / targetPoints (FUT only). */
  exitMode?: ExitMode;
  slPoints?: number;
  targetPoints?: number;
  /** Band reference. Absent = "traded" for EQ; REQUIRED for FUT (the signal chart is undecided). */
  bandRef?: BandRef;
  /**
   * Wave 2 F3 — FUT: trading days before expiry from which NEW entries trade the next contract
   * (resolveFuture's rollDays; 07 §3.1 roll_days_before_expiry). Absent = 0. The engine ignores it;
   * the feed plan and (F4) the caller that builds the snapshot read it.
   */
  rollDaysBeforeExpiry?: number;
  /**
   * v3 — absent = "v2_entry_only" (unchanged behaviour). "v3_long_short_exit": GO LONG / GO SHORT /
   * EXIT with reversal; the broker stop is in POINTS (slPoints, default 30) for EQ and FUT alike, and
   * there is no target unless targetMode is "fixed".
   */
  signalMode?: SignalMode;
  /** v3 only — absent = "none" for a v3 symbol. "fixed" needs targetPoints > 0. */
  targetMode?: TargetMode;
}

/** Global settings. */
export interface Settings {
  killSwitch: boolean; // true = armed = trading allowed
  maxOpenPositions: number;
  maxDailyLoss: number; // rupees; halt new entries once breached
  totalCapital: number; // rupees; caps total deployment
  tradingStart: string; // "09:15"
  tradingEnd: string; // "15:15"
  webhookSecret: string; // shared secret the alert must carry (compared to signal.secret)
  // Phase 4: global paper-mode override (fail-safe default = TRUE on a fresh DB).
  // When true, EVERY symbol routes to paper regardless of its own paper_mode flag.
  globalPaperMode: boolean;
  // Paper's own capital cap, isolated from totalCapital.
  paperTotalCapital: number;
  /**
   * Wave 2 R3b — END OF DAY. THE TRADER'S DECISION (defaults are a proposal; see
   * docs/runbooks/square-off.md). The store always fills these; a literal without them keeps the
   * pre-R3b behaviour (decide() then ends the entry window at tradingEnd).
   *
   * "HH:MM" IST: no new EQUITY entry after this (inclusive; futures use futLastEntry). The entry
   * window ends at the EARLIER of tradingEnd and this. Default 14:55. Malformed → every equity
   * entry SKIPs outside_hours (fail closed).
   */
  lastEntryTime?: string;
  /**
   * "HH:MM" IST: our own square-off of every open MIS EQUITY position (both lanes). Default 15:00.
   * Must be BEFORE Angel's 15:10 MIS auto square-off (₹20/order; the old 15:15 was after it).
   */
  squareOffTime?: string;
  /** "HH:MM" IST: our own MIS FUTURES square-off. Default 15:10, before Angel's 15:20 F&O cut-off. */
  futSquareOffTime?: string;
}

/**
 * Wave 2 F2 — futures risk settings. ALL optional and FAIL-CLOSED: until every required one is
 * configured, a FUT symbol SKIPs `futures_not_configured` (futures are off by default). Equity
 * never reads them.
 *
 * Kept OUT of `Settings` on purpose: the store's SETTINGS_COLUMNS is a mapped type over
 * `keyof Settings`, so optional keys there would break it before the store has columns for them.
 * `decide()` takes `Settings & FuturesRiskSettings`, which every existing caller already satisfies;
 * the store batch can fold these into `Settings` once it persists them.
 */
export interface FuturesRiskSettings {
  /** Max Σ notional of open FUT + the new one, as a multiple of confirmed capital. Required. */
  futLeverageCap?: number;
  /** Max ₹ loss at the stop for ONE trade (lots × lotSize × stop distance). Required. */
  maxRiskPerTrade?: number;
  /** Absent = "daily" (enforced; needs maxDailyLoss > 0). "off" disables risk_budget only. */
  riskBudgetMode?: RiskBudgetMode;
  /** ₹ of exchange margin futures may use, across open FUT positions. Required. */
  futMarginBudget?: number;
  /** "HH:MM" IST: last FUT entry (the FUT window ends at the EARLIER of this and tradingEnd). Required. */
  futLastEntry?: string;
  /** "HH:MM" IST: no new entry in a contract on its expiry day after this time. Required. */
  futExpiryCutoff?: string;
  /** NRML only: % added to the margin charge for overnight margin revisions. Required for NRML. */
  futCarryMarginBufferPct?: number;
  /** NRML only: overnight gap allowance as % of LTP; risk/unit = max(stop, gap). Required for NRML. */
  futOvernightGapPct?: number;
  /** Max age of InstrumentContext.marginPerLot in seconds. Absent = 600. */
  futMarginMaxAgeS?: number;
  /**
   * bandRef spot / chart_contract only: max |traded LTP − reference LTP| as % of the reference
   * (a sanity bound on the traded tick, which sizes the trade). Absent = 2 (NSE's LPP band).
   */
  futMaxBasisPct?: number;
  /**
   * F3 review HIGH-1 — carry-forward (NRML) futures. Absent / false = DISABLED: a FUT symbol with
   * product NRML SKIPs `fut_carry_disabled`. Overnight protection (the lapse, the 09:15 re-arm with
   * a gap check) is F7's; only F7 may turn this on.
   */
  futCarryEnabled?: boolean;
}

/**
 * MCX M4 — the MCX segment's own settings (03 §3.5), resolved by the CALLER (decide() keeps its
 * signature). ALL optional; an NFO or equity symbol never reads them. SHARED with NFO (not repeated
 * here): futLeverageCap, maxRiskPerTrade, riskBudgetMode, futMarginMaxAgeS, maxDailyLoss, the max-open
 * cap and the confirmed capital — one account's money and one risk appetite. NOT read for MCX:
 * futMarginBudget, futLastEntry, futExpiryCutoff, futMaxBasisPct, futCarryEnabled, tradingStart /
 * tradingEnd. THE TRADER CONFIRMS THE DEFAULTS (docs/runbooks/mcx-m4-report.md).
 */
export interface McxSettings {
  /** The MCX master switch. Absent / anything but true = OFF: every MCX entry SKIPs segment_disabled. */
  mcxEnabled?: boolean;
  /** "HH:MM" IST: no MCX entry before this (nor before the day's M2 entryStart). Absent = 09:15. */
  mcxEntryStart?: string;
  /**
   * "HH:MM" IST: no MCX entry after this (inclusive). Absent = 22:30. Never later than the day's M2
   * lastEntry (Angel's cut-off − the offset, 70 min by default), nor than the cut-off − 33 min.
   */
  mcxLastEntry?: string;
  /**
   * ₹ of exchange margin MCX futures may use, across open MCX positions (NFO has futMarginBudget). Absent
   * / 0 = MCX entries refused (futures_not_configured) until the trader sets it.
   */
  mcxMarginBudget?: number;
  /** bandRef chart_contract: max |traded − chart contract| as % of the chart contract's LTP. Absent = 2. */
  mcxMaxBasisPct?: number;
}

/** What `decide()` reads: the persisted settings plus the (optional) futures and MCX settings. */
export type EngineSettings = Settings & FuturesRiskSettings & McxSettings;

/** Market snapshot the engine needs. Kept as data so the engine stays pure. */
export interface MarketContext {
  ltp: number; // last traded price (from the warm ticker); FUT: of the TRADED contract
  now: Date; // injected clock (real, or virtual during backtest)
  /** Wave 2 F2 — the resolved contract for a FUT symbol (required for FUT; EQ ignores it). */
  instrument?: InstrumentContext;
  /**
   * MCX M4 — the MCX times of the decision's IST date (an MCX symbol's entry window; NSE / NFO ignore it).
   * null / absent = MCX does not trade that day (or the caller resolved none): outside_hours.
   */
  mcxDay?: McxDayContext | null;
}

export interface OpenPosition {
  /** v3 — the positions row id (an EXIT / reversal closes THIS row). Absent = cannot be targeted. */
  id?: number;
  symbol: string;
  qty: number;
  entryPrice: number;
  slPrice: number;
  targetPrice: number;
  product: Product;
  openedAt: Date;
  /** Batch B — LONG or SHORT. Absent = LONG (pre-shorts callers). */
  side?: PositionSide;
  // ── Wave 2 F2 — all optional; absent = an equity position keyed by its symbol.
  /** The underlying (FUT: e.g. "NIFTY"). Absent = symbol. Lockout / one-position match on it. */
  underlying?: string;
  /** Absent = "EQ". Only FUT rows count toward the margin and notional gates. */
  kind?: ContractKind;
  /**
   * MCX M4 — the snapshot's exchange (positions.inst_exchange). It picks the margin budget a FUT row's
   * capitalCharge uses: MCX → mcxMarginBudget; anything else → futMarginBudget. Absent / null = UNKNOWN:
   * the row counts against BOTH budgets (the safe side). An MCX row's pointValue must be set (absent = unknown).
   */
  exchange?: InstrumentExchange | null;
  lotSize?: number;
  /** ₹ this position holds against capital: margin (incl. buffer) for FUT, notional for EQ. */
  capitalCharge?: number;
  /** ₹ loss if the stop fills (FUT NRML: including the overnight gap allowance). */
  riskAtStop?: number;
  // ── v3 — what an EXIT / a reversal checks before closing this row.
  /** The strategyId of the alert that opened it (null = the default bucket). */
  strategyId?: string | null;
  /** True while the entry has not filled (a pending row): it cannot be closed yet. */
  pending?: boolean;
  /** `{{time}}` (bar time) of the alert that opened it; null/absent = unknown (openedAt is used). */
  signalBarTime?: string | null;
  /**
   * `{{timenow}}` (firedAt) of the alert that opened it (a reversal's new side: its own alert);
   * null/absent = unknown. Only the same-bar EXIT tie-break reads it (closeGate).
   */
  signalFiredAt?: string | null;
  /**
   * MCX M1 — the snapshot's ₹ per point per unit of qty (ContractSnapshot.pointValue). Absent = 1 (NSE /
   * NFO); null = UNKNOWN (an MCX row without a usable value): its open risk and notional are unknown, and
   * the futures gates fail closed.
   */
  pointValue?: number | null;
}

export interface DayState {
  date: string;
  realizedPnl: number;
  deployedCapital: number;
  tradesCount: number;
  halted: boolean; // tripped by maxDailyLoss
  capitalConfirmed: boolean; // today's total capital confirmed by the user
  stoppedOutToday: readonly string[]; // symbols locked from re-entry after a stop-loss
  // Phase 4: paper-isolated counters. A paper halt does NOT halt the live lane, and
  // vice versa. The webhook picks the per-mode pair to hand `decide()` based on the
  // resolved routing mode for the symbol.
  paperRealizedPnl: number;
  paperDeployedCapital: number;
  paperTradesCount: number;
  paperHalted: boolean;
}

export type SkipReason =
  | "bad_secret"
  | "bad_action" // action is neither BUY nor SELL
  | "duplicate" // idempotency key already seen
  | "symbol_not_allowed"
  | "short_requires_mis" // SELL (short) on a CNC symbol — shorts are intraday only
  | "side_not_allowed" // the symbol's allowLong / allowShort switch is off for this side
  | "stopped_out_today" // re-entry locked after a stop-loss exit
  | "capital_not_confirmed" // today's capital not yet confirmed
  | "kill_switch_off"
  | "outside_hours"
  | "position_exists"
  | "max_positions"
  | "daily_loss_halt"
  | "outside_price_band"
  | "insufficient_capital"
  // ── Wave 2 F2 (futures) ──
  | "futures_not_configured" // FUT symbol, but the futures risk settings / symbol fields are incomplete
  | "invalid_exit_config" // exit mode / % / points unusable (or points on an EQ symbol)
  | "contract_unresolved" // FUT with no (or an invalid / expired / mismatched) contract snapshot
  | "expiry_cutoff" // the contract expires today and it is past futExpiryCutoff
  | "band_ref_unavailable" // bandRef spot / chart_contract, but that LTP is missing
  | "band_ref_invalid" // an EQ symbol with a bandRef other than traded (or absent)
  | "margin_unavailable" // marginPerLot missing / stale, or an open FUT has no capitalCharge
  | "insufficient_margin" // margin charge exceeds the remaining futures margin budget
  | "notional_cap" // Σ FUT notional would exceed futLeverageCap × confirmed capital
  | "risk_per_trade" // ₹ loss at the stop exceeds maxRiskPerTrade
  | "risk_budget" // realised loss + open risk + this risk would exceed maxDailyLoss
  | "fut_carry_disabled" // F3 review HIGH-1: NRML (carry-forward) futures are off until F7
  // ── Trading rules v3 ──
  | "delayed_data_alert" // {{exchange}} ends _DLY: the chart's data is 15 min late (any symbol)
  | "exit_not_enabled" // an EXIT on a v2 (entry-only) symbol
  | "exit_no_position" // an EXIT with no position to close (e.g. the stop already filled)
  | "exit_strategy_mismatch" // an EXIT / reversal from another strategyId than the position's
  | "exit_older_than_position" // the position came from the SAME or a LATER bar than the EXIT / reversal (or unprovable)
  | "position_pending" // an EXIT / reversal while the position's entry has not filled yet
  | "bar_time_invalid" // a v3 entry whose {{time}} cannot be read (no EXIT could ever close it)
  // ── MCX M4 ──
  | "segment_disabled" // an MCX symbol while MCX is off (mcxEnabled not true)
  | "exchange_mismatch"; // the contract snapshot's exchange is not the one the symbol names

export interface OrderIntent {
  symbol: string;
  /** The ENTRY order side: BUY opens a LONG, SELL opens a SHORT. */
  side: Action;
  qty: number;
  product: Product;
  // Protective levels are derived from the ACTUAL fill price after entry:
  slPct: number;
  targetPct: number;
  // Phase 4 / Batch J.1 — optional attribution carried from the Signal to positions.strategy_id.
  // The engine doesn't use it; it's threaded through so OrderManager can persist it.
  strategyId?: string | null;
  // Batch K.3 — the routing lane the gauntlet evaluated against. The engine derives this
  // from the SAME (settings, symbolConfig) snapshot that produced the rest of the decision
  // and stamps it here. RoutingBroker.placeMarketBuy honours an explicit mode when present,
  // closing the race window where global_paper_mode could flip between the webhook's
  // mode-resolution read and the broker's own re-read. Optional only for back-compat with
  // any test that builds an intent inline; live + paper code paths SHOULD always set it.
  mode?: "paper" | "live";
  // Wave 2 F1 — the contract to trade, when the caller resolved it (F4 wires futures). Absent →
  // the order manager snapshots the equity contract itself (or falls back to the legacy
  // symbol-resolved path when it has no instrument source).
  instrument?: ContractSnapshot;
  // ── Wave 2 F2 — set ONLY for FUT intents (an EQ intent has none of these keys). `qty` stays in
  // UNITS = lots × lotSize.
  lots?: number;
  lotSize?: number;
  /** ₹ margin reserved for this entry: lots × marginPerLot × (1 + buffer). */
  capitalCharge?: number;
  /** ₹ loss at the stop the gauntlet sized against (persist it as positions.risk_at_stop). */
  riskAtStop?: number;
  /** The exit spec; for mode "pct" sl / target equal slPct / targetPct. */
  exit?: ExitSpec;
}

/** v3 — the open position an EXIT / a reversal closes. */
export interface CloseTarget {
  positionId: number;
  symbol: string;
  side: PositionSide;
}

/**
 * What the pure engine returns.
 *   SKIP     no order
 *   PLACE    open a position (the full entry gauntlet passed)
 *   EXIT     (v3) close `close` — the caller uses the cancel-proven → flatten path
 *   REVERSE  (v3) close `close`; the new side (`to`) is NOT decided here: once the close is CONFIRMED
 *            the caller decides the same alert again, and (now flat) the full gauntlet runs for it.
 */
export type Decision =
  | { type: "SKIP"; reason: SkipReason }
  | { type: "PLACE"; order: OrderIntent }
  | { type: "EXIT"; close: CloseTarget }
  | { type: "REVERSE"; close: CloseTarget; to: PositionSide };

/**
 * The pure decision function (implemented + unit-tested during the build).
 * No I/O, no network, no wall clock — everything it needs is an argument.
 */
export type DecideFn = (
  signal: Signal,
  market: MarketContext,
  symbolConfig: SymbolConfig | undefined,
  settings: EngineSettings,
  openPositions: readonly OpenPosition[],
  day: DayState,
) => Decision;
