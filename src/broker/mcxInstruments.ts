// MCX M3b — the broker side of MCX contract data: M3a's pure modules (src/market/mcx) wired into the
// live instrument resolver, the scrip refresh and M2's calendar. 03 §2.4, §3.2, §3.8, §3.9.
//
//   • buildResolver (instruments.ts) indexes MCX futures through parseMcxMaster when "MCX" is among
//     its exchanges, and resolves a new entry's contract with M3a's resolveMcxFuture counted on M2's
//     McxCalendar. mcxContractOf turns M3a's contract into the broker's Contract, so snapshotOf carries
//     its qtyUnit / pointValue (per qty unit: GOLDM 0.1, ZINC 1000) and freezeQty to the position.
//   • THE GATE: production builds the resolver from TRADED_EXCHANGES (NSE + NFO), so none of this loads
//     until MCX M7 adds "MCX" there.
//   • mcxMasterIssue: the spec-table cross-check (lotsize, tick, …) poisons a commodity — it never
//     throws; the caller raises P1 mcx_master_invalid from this report.
//   • refreshMcxDevolvement: after every scrip load, M2's devolvement days from the master
//     (the M2 carry-over: setMcxDevolvementFromMaster(devolvementFromMaster(rows, today, prev))).
//   • enabledMcxFutures: the enabled MCX symbols the refresh must keep resolvable.

import type { SymbolConfig } from "../engine/types.ts";
import {
  MCX_HELD_INSTRUMENT_TYPE,
  mcxContractStatus,
  parseMcxTvTicker,
  type McxFutureContract,
  type McxMaster,
  type McxMasterProblem,
  type McxTradingCalendar,
  type McxUnderlying,
} from "../market/mcx/index.ts";
import {
  devolvementFromMaster,
  mcxDevolvementFromMaster,
  setMcxDevolvementFromMaster,
  type McxCalendar,
  type McxDevolvementData,
  type McxMasterOptionRow,
} from "../util/mcxCalendar.ts";
import type { Contract, InstrumentResolver, ScripMasterRow } from "./instruments.ts";

/** How an MCX contract is picked (M3a's ResolveMcxOptions without the master). */
export interface McxFutureRule {
  /** Auto mode: 1 = front tradable contract (TradingView 1!), 2 = the one after it. Default 1. */
  nth?: 1 | 2;
  /** Explicit mode: an Angel tradingsymbol or a TradingView contract ticker. Refused unless tradable. */
  contract?: string;
  /** Trading days before Angel's block (delivery) / the expiry (cash). M3a default 1; delivery ≥ 1. */
  rollDays?: number;
  /** Delivery only: Angel's pre-tender block in trading days. M3a default 5 (the floor). */
  blockDaysBeforeTender?: number;
  /** Default: the process MCX calendar (mcxResolverCalendar(mcxCalendar())). */
  calendar?: McxTradingCalendar;
}

/** Angel's exchange test instruments ("011NSETEST"; MCX has none today, 02 §1.1): never loaded. */
export function isTestInstrumentRow(row: { name: unknown }): boolean {
  return typeof row.name === "string" && row.name.endsWith("NSETEST");
}

/**
 * An MCX commodity-future row (exch_seg MCX + FUTCOM; never NCO, options, COMDTY or MCX FUTIDX). A row
 * without a string name (a corrupt master) is not one — never a throw (review MED: the boot's onRows
 * must not throw).
 */
export function isMcxFutcomRow(row: ScripMasterRow): boolean {
  if (!row || typeof row !== "object") return false;
  if (row.exch_seg !== "MCX" || row.instrumenttype !== MCX_HELD_INSTRUMENT_TYPE) return false;
  return typeof row.name === "string" && row.name.length > 0 && !isTestInstrumentRow(row);
}

/** The MCX FUTCOM rows of a master (the refresh's plausibility count). */
export function countMcxFutcom(rows: readonly ScripMasterRow[]): number {
  let n = 0;
  for (const r of rows) if (isMcxFutcomRow(r)) n += 1;
  return n;
}

/** What the boot's scrip load does for MCX (index.ts onRows): the baseline count and the devolvement feed. */
export interface McxBootScan {
  /** MCX FUTCOM rows (the refresh's MCX baseline once MCX is enabled). */
  futcomRows: number;
  /** Why a step failed (logged by the caller), or null. */
  error: string | null;
}

/**
 * The boot's MCX work on the master's rows, in ONE call that never throws (index.ts onRows runs before
 * the resolver is built: a throw there would fail the boot, on every restart that day).
 */
export function scanMcxBootRows(rows: readonly ScripMasterRow[], asOf: string): McxBootScan {
  let futcomRows = 0;
  const errors: string[] = [];
  try {
    futcomRows = countMcxFutcom(rows);
  } catch (e) {
    errors.push(`count: ${e instanceof Error ? e.message : String(e)}`);
  }
  try {
    refreshMcxDevolvement(rows, asOf);
  } catch (e) {
    errors.push(`devolvement: ${e instanceof Error ? e.message : String(e)}`);
  }
  return { futcomRows, error: errors.length > 0 ? errors.join("; ") : null };
}

/** M3a's validated contract as the broker's Contract (what snapshotOf freezes into a position). */
export function mcxContractOf(c: McxFutureContract): Contract {
  return {
    tradingsymbol: c.tradingsymbol,
    symboltoken: c.symboltoken,
    tickSize: c.tickSize,
    exchange: "MCX",
    kind: "FUT",
    underlying: c.underlying,
    expiry: c.expiry,
    lotSize: c.lotSize,
    instrumentType: MCX_HELD_INSTRUMENT_TYPE,
    // MCX's maximum order size (min of Angel's and the spec's; no "+1"). M1 caps one order at
    // freezeQty − 1 — conservative until the canary confirms the semantics (M7 carry-over).
    freezeQty: c.freezeQty,
    qtyUnit: c.qtyUnit,
    pointValue: c.pointValue,
  };
}

/**
 * The trading-day view M3a's resolver counts windows on, from M2's McxCalendar. `completeUntil` is how
 * far the TRADING DAYS are known: the holiday list's coverage (bounded by the session data's horizon).
 * McxCalendar.completeUntil also folds in the close-time and devolvement coverage, which never change
 * whether a day trades, so it would add the incomplete-calendar buffer for unrelated reasons.
 */
export function mcxResolverCalendar(cal: McxCalendar): McxTradingCalendar {
  const until = cal.holidaysCompleteUntil < cal.dataUntil ? cal.holidaysCompleteUntil : cal.dataUntil;
  return { isTradingDay: cal.isTradingDay, completeUntil: until };
}

/** The P1 mcx_master_invalid payload: the commodities the spec cross-check poisoned, and why. */
export interface McxMasterIssue {
  underlyings: McxUnderlying[];
  problems: McxMasterProblem[];
}

/** null for a healthy master or none (MCX not loaded). */
export function mcxMasterIssue(master: McxMaster | null | undefined): McxMasterIssue | null {
  if (!master || master.problems.length === 0) return null;
  const underlyings = [...new Set(master.problems.map((p) => p.underlying))];
  return { underlyings, problems: master.problems.map((p) => ({ ...p })) };
}

/**
 * Feed M2's process calendar the devolvement days of this master (`asOf` = the master's IST date),
 * passing the previous derivation along. Never throws on row content.
 */
export function refreshMcxDevolvement(rows: readonly ScripMasterRow[], asOf: string): McxDevolvementData {
  const optionRows: McxMasterOptionRow[] = [];
  for (const r of rows) {
    if (!r || typeof r !== "object" || r.exch_seg !== "MCX") continue;
    if (r.instrumenttype !== "OPTFUT" && r.instrumenttype !== "OPTIDX") continue;
    if (typeof r.name !== "string" || r.name.length === 0) continue; // a corrupt row: no underlying
    optionRows.push({ exch_seg: r.exch_seg, instrumenttype: r.instrumenttype, name: r.name, expiry: typeof r.expiry === "string" ? r.expiry : "" });
  }
  const d = devolvementFromMaster(optionRows, asOf, { previous: mcxDevolvementFromMaster() });
  setMcxDevolvementFromMaster(d);
  return d;
}

/** One enabled MCX symbol the refresh keeps resolvable. */
export interface RequiredMcxFuture {
  symbol: string;
  underlying: string;
  rule: McxFutureRule;
}

/**
 * The enabled FUT symbols named by a TradingView MCX ticker (`MCX:CRUDEOIL1!`, `MCX:GOLDMF2027`).
 * Until the alert contract carries the exchange (M5), the `MCX:` prefix is what marks an MCX symbol.
 * A positive `rollDaysBeforeExpiry` becomes the roll days; otherwise M3a's default applies (NFO's
 * default 0 would be refused for delivery commodities).
 */
export function enabledMcxFutures(symbols: readonly SymbolConfig[]): RequiredMcxFuture[] {
  const out: RequiredMcxFuture[] = [];
  for (const s of symbols) {
    const r = mcxFutureOf(s);
    if (r) out.push(r);
  }
  return out;
}

/**
 * What one MCX symbol trades: its config key's TradingView ticker (`MCX:CRUDEOIL1!` → CRUDEOIL, nth 1;
 * `MCX:GOLDMF2027` → GOLDM, that contract) and the symbol's roll days. null for a non-FUT row, a key
 * without the `MCX:` prefix (M5: the prefix IS the exchange) or a ticker M3a cannot parse.
 */
export function mcxFutureOf(s: Pick<SymbolConfig, "symbol" | "kind" | "rollDaysBeforeExpiry">): RequiredMcxFuture | null {
  if (s.kind !== "FUT" || !s.symbol.startsWith("MCX:")) return null;
  let t;
  try {
    t = parseMcxTvTicker(s.symbol);
  } catch {
    return null; // not an MCX ticker we can resolve: nothing to keep resolvable
  }
  const rule: McxFutureRule = t.form === "continuous" ? { nth: t.nth } : { contract: t.ticker };
  const roll = s.rollDaysBeforeExpiry;
  if (typeof roll === "number" && Number.isInteger(roll) && roll > 0) rule.rollDays = roll;
  return { symbol: s.symbol, underlying: t.underlying, rule };
}

/** MCX M5 — the contract a new entry of an MCX symbol trades today (resolveMcxEntry). */
export interface McxEntryContract {
  /** M3a's pick (Angel's pre-tender block, the roll days, nth / explicit contract) as the broker's Contract. */
  contract: Contract;
  /**
   * M4's InstrumentContext.noEntryFrom: the first IST date on which no NEW entry may open in it —
   * `firstRollDay ?? firstBlockedDay ?? expiry` of M3a's mcxContractStatus (same calendar, same rule).
   */
  noEntryFrom: string;
  /**
   * The contract the alert's chart shows (bandRef chart_contract, 03 §3.8): for `<ROOT>1!` / `2!` the
   * 1st / 2nd UNEXPIRED contract (TradingView's continuous series, not our roll); for an explicit
   * contract ticker, that contract. null when the master has none.
   */
  chart: Contract | null;
}

/**
 * MCX M5 — resolve what a NEW entry of the MCX symbol `cfg` trades on `today` (IST), on `calendar`
 * (M3b's mcxResolverCalendar of M2's McxCalendar). THROWS (McxError / Error) when it cannot be
 * resolved — the resolver has no MCX (production until M7), the ticker is not an MCX one, the row's
 * `underlying` is not the ticker's root, no tradable contract: the worker then leaves the snapshot
 * absent and decide() SKIPs contract_unresolved. Memory only (the master is loaded at boot).
 */
export function resolveMcxEntry(
  resolver: Pick<InstrumentResolver, "resolveMcxFuture" | "mcxMaster">,
  cfg: Pick<SymbolConfig, "symbol" | "kind" | "underlying" | "rollDaysBeforeExpiry">,
  today: string,
  calendar: McxTradingCalendar,
): McxEntryContract {
  const req = mcxFutureOf(cfg);
  if (req === null) throw new Error(`MCX: "${cfg.symbol}" is not an MCX futures symbol (an MCX: key with a TradingView MCX ticker, kind FUT)`);
  if (cfg.underlying !== undefined && cfg.underlying !== req.underlying) {
    throw new Error(`MCX: "${cfg.symbol}" names ${req.underlying} but its row's underlying is ${cfg.underlying}`);
  }
  if (!resolver.resolveMcxFuture) throw new Error("InstrumentResolver: MCX futures are not loaded (MCX is not a traded exchange)");
  const master = resolver.mcxMaster?.() ?? null;
  if (master === null) throw new Error("InstrumentResolver: MCX futures are not loaded (MCX is not a traded exchange)");
  const contract = resolver.resolveMcxFuture(req.underlying, today, { ...req.rule, calendar });
  const picked = master.byToken(contract.symboltoken);
  if (picked === undefined) throw new Error(`MCX: ${contract.tradingsymbol} (${contract.symboltoken}) is not in the validated MCX master`);
  const st = mcxContractStatus(picked, today, {
    calendar,
    ...(req.rule.rollDays !== undefined ? { rollDays: req.rule.rollDays } : {}),
    ...(req.rule.blockDaysBeforeTender !== undefined ? { blockDaysBeforeTender: req.rule.blockDaysBeforeTender } : {}),
  });
  const noEntryFrom = st.firstRollDay ?? st.firstBlockedDay ?? picked.expiry;
  const chart: Contract | null = req.rule.contract !== undefined ? contract : mcxChartContract(master, req.underlying, today, req.rule);
  return { contract, noEntryFrom, chart };
}

/**
 * MCX M7 (F1) — THE chart contract of an auto-mode MCX ticker ("1!" / "2!"): TradingView's series, i.e. the
 * nth UNEXPIRED listed contract (expiry ≥ today) — NOT our roll-aware pick, which moves to the next month
 * on a roll or a tender-block day while the chart still shows the front one. The alert worker prices
 * bandRef chart_contract with it and the feed plan subscribes it: one definition, so they always agree.
 * (An explicit-contract ticker's chart is that contract.) null = none listed. Throws on a poisoned commodity.
 */
export function mcxChartContract(master: Pick<McxMaster, "contracts">, underlying: string, today: string, rule: Pick<McxFutureRule, "nth">): Contract | null {
  const u = underlying.startsWith("MCX:") ? underlying.slice(4) : underlying;
  const live = [...master.contracts(u)].filter((c) => c.expiry >= today).sort((a, b) => (a.expiry < b.expiry ? -1 : a.expiry > b.expiry ? 1 : 0));
  const c = live[(rule.nth ?? 1) - 1];
  return c ? mcxContractOf(c) : null;
}
