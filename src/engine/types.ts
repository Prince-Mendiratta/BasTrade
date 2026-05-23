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
