// MCX contract data (MCX batch M3a): the public surface other batches import. Pure modules, no I/O,
// not wired into the webhook, engine or broker yet.
//
//   specs.ts    — the sourced per-commodity spec table; `mcxSpec(u)` throws for an unknown commodity.
//   master.ts   — MCX futures out of Angel's scrip master, validated against the table (fail closed).
//   resolve.ts  — which contract a new entry trades: Angel's restricted window, roll days, explicit mode.
//   tvTicker.ts — TradingView `CRUDEOIL1!` / `CRUDEOIL2!` / `CRUDEOILZ2026` → underlying / contract.
//   errors.ts   — McxError and its codes.

export { McxError, type McxErrorCode } from "./errors.ts";
export {
  MCX_SPECS,
  MCX_SPEC_UNVERIFIED,
  MCX_UNDERLYINGS,
  isMcxUnderlying,
  mcxSpec,
  type McxGroup,
  type McxMeasure,
  type McxQtyUnit,
  type McxSettlement,
  type McxSource,
  type McxSourceKind,
  type McxSpec,
  type McxUnderlying,
  type McxUnit,
} from "./specs.ts";
export {
  MCX_HELD_INSTRUMENT_TYPE,
  mcxKey,
  parseMcxMaster,
  type McxExchange,
  type McxFutureContract,
  type McxMaster,
  type McxMasterProblem,
  type McxMasterRow,
} from "./master.ts";
export {
  MCX_DEFAULT_BLOCK_DAYS_BEFORE_TENDER,
  MCX_DEFAULT_ROLL_DAYS,
  MCX_INCOMPLETE_CALENDAR_BUFFER_DAYS,
  MCX_MIN_BLOCK_DAYS_BEFORE_TENDER,
  MCX_MIN_DELIVERY_ROLL_DAYS,
  firstBlockedDayOf,
  mcxContractStatus,
  resolveMcxFuture,
  resolveMcxTvTicker,
  tenderStartOf,
  type McxContractState,
  type McxContractStatus,
  type McxTradingCalendar,
  type McxWindowOptions,
  type ResolveMcxOptions,
} from "./resolve.ts";
export { parseMcxTvTicker, tvContractTicker, type McxTvTicker } from "./tvTicker.ts";
