// Core domain types for the BasTrade decision engine.
// These encode the alert contract + data model from docs/specs/design-spec.md.
// v1 is entry-only, long-only.

export type Product = "MIS" | "CNC";

/** The webhook payload TradingView sends. */
export interface Signal {
  secret: string;
  symbol: string; // TradingView ticker, e.g. "RELIANCE"
  price: number; // reference price at signal time (for the band guard)
  barTime: string; // {{time}} — signal bar time; part of the idempotency key
  action: "BUY"; // only BUY accepted in v1
  // Phase 4 / Batch J.1 — OPTIONAL attribution tag from the alert body. Persisted on
  // positions.strategy_id so the Reports tab can group P&L by strategy. NULL = "default"
  // bucket. Validated upstream in the webhook (length ≤ 32, [A-Za-z0-9_-]+); the engine
  // ignores it — it is metadata only.
  strategyId?: string | null;
  // v2 Batch A — OPTIONAL TradingView `{{timenow}}` (when the alert fired). Recorded on the
  // trace to measure TradingView → server delivery lag. SECOND resolution only. Metadata
  // only: the engine ignores it and it is NOT part of the idempotency key.
  firedAt?: string | null;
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
}

/** Market snapshot the engine needs. Kept as data so the engine stays pure. */
export interface MarketContext {
  ltp: number; // last traded price (from the warm ticker)
  now: Date; // injected clock (real, or virtual during backtest)
}

export interface OpenPosition {
  symbol: string;
  qty: number;
  entryPrice: number;
  slPrice: number;
  targetPrice: number;
  product: Product;
  openedAt: Date;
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
  | "bad_action"
  | "duplicate" // idempotency key already seen
  | "symbol_not_allowed"
  | "stopped_out_today" // re-entry locked after a stop-loss exit
  | "capital_not_confirmed" // today's capital not yet confirmed
  | "kill_switch_off"
  | "outside_hours"
  | "position_exists"
  | "max_positions"
  | "daily_loss_halt"
  | "outside_price_band"
  | "insufficient_capital";

export interface OrderIntent {
  symbol: string;
  side: "BUY";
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
}

/** What the pure engine returns. */
export type Decision =
  | { type: "SKIP"; reason: SkipReason }
  | { type: "PLACE"; order: OrderIntent };

/**
 * The pure decision function (implemented + unit-tested during the build).
 * No I/O, no network, no wall clock — everything it needs is an argument.
 */
export type DecideFn = (
  signal: Signal,
  market: MarketContext,
  symbolConfig: SymbolConfig | undefined,
  settings: Settings,
  openPositions: readonly OpenPosition[],
  day: DayState,
) => Decision;
