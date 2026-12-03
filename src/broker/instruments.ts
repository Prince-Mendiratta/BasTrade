// Instrument resolution: symbol → SmartAPI order identifiers, and (Wave 2 F1) the instrument
// identity seam.
//
// SmartAPI orders need a `tradingsymbol` (e.g. "RELIANCE-EQ"), a numeric `symboltoken`
// ("2885"), and the `tickSize` (in rupees) to round prices to. These come from the
// published instrument master (OpenAPIScripMaster.json), refreshed daily — see
// research §5. The adapter only depends on this small port so tests inject a tiny
// fixture instead of downloading the real (large) scrip master.
//
// Identity (F1): a position stores the contract it traded (its InstrumentKey + snapshot).
// Follow-up orders are placed by KEY (`byKey`), never by re-resolving the alert symbol: once
// futures exist, "NIFTY" maps to a different contract after every roll. `resolve(symbol)` stays
// for equity entries and legacy specs. `resolveFuture` picks the contract a NEW futures entry
// should trade; it is not wired into the webhook yet (batch F4).
//
// Scrip-master facts (checked against a real file, Nov 2026):
//   • tick_size is in PAISE ("10.000000" = ₹0.10); lotsize is a string ("65").
//   • expiry is "DDMMMYYYY" ("29DEC2026"); blank for equity.
//   • the exchange publishes "<n>NSETEST" test instruments on NSE and NFO — never tradeable,
//     filtered out of every index here.

import type { ContractKind, ContractSnapshot, InstrumentExchange, InstrumentKey, QtyUnit } from "../engine/types.ts";
import { nseCalendar } from "../util/calendar.ts";
import { mcxCalendar } from "../util/mcxCalendar.ts";
import { parseMcxMaster, resolveMcxFuture as resolveMcxContract, type McxMaster, type McxMasterRow } from "../market/mcx/index.ts";
import { isMcxFutcomRow, mcxContractOf, mcxResolverCalendar, type McxFutureRule } from "./mcxInstruments.ts";

export type { McxFutureRule } from "./mcxInstruments.ts";

export type { ContractKind, ContractSnapshot, InstrumentKey } from "../engine/types.ts";

export type Exchange = InstrumentExchange;

export interface Instrument {
  /** SmartAPI trading symbol, e.g. "RELIANCE-EQ". */
  tradingsymbol: string;
  /** Numeric instrument token as a string, e.g. "2885". */
  symboltoken: string;
  /** Tick size in RUPEES (the scrip master stores it in paise; the resolver converts). */
  tickSize: number;
  exchange: Exchange;
}

/** A fully described contract: the order identifiers plus what a position snapshots. */
export interface Contract extends Instrument {
  kind: ContractKind;
  /** EQ: the bare symbol. FUT: the underlying name (e.g. "NIFTY"). */
  underlying: string;
  /** FUT only: ISO YYYY-MM-DD. */
  expiry?: string;
  /** Units per lot (EQ: 1). */
  lotSize: number;
  /** FUT only: the scrip-master instrument type (NFO index futures; MCX M3b: MCX commodity futures). */
  instrumentType?: "FUTIDX" | "FUTCOM";
  /**
   * Wave 2 F3 — FUT only: Angel's `freeze_qty` (units). It reads as the exchange freeze limit + 1
   * (NIFTY 1801 vs NSE's 1,800; semantics UNVERIFIED, Angel question 4), so ONE order may carry at most
   * `freezeQty − 1` units. Absent when the master row lacks it → futures ENTRIES fail closed.
   */
  freezeQty?: number;
  /**
   * MCX M1 — what the order quantity counts, and the ₹ per point PER UNIT OF ORDER QUANTITY (not per
   * lot; ContractSnapshot.pointValue: GOLDM 0.1, GOLD 100, ZINC 1000).
   * Absent on every NSE / NFO contract (= "units" / 1). MCX M3 fills them from the MCX contract-spec
   * table (the master does not carry the multiplier: 02 §1.4); snapshotOf carries them to the position.
   */
  qtyUnit?: QtyUnit;
  pointValue?: number;
}

export interface ResolveFutureOptions {
  /** ISO date → is the exchange open that day. Default: the NSE calendar (src/util/calendar.ts). */
  isTradingDay?: (isoDate: string) => boolean;
}

/**
 * Resolves instruments. `resolve` is the v1 equity lookup (throws if unknown). `byKey` and
 * `resolveFuture` are optional on the port so small test fixtures stay valid; the real
 * resolver (buildResolver) implements all three.
 */
export interface InstrumentResolver {
  resolve(symbol: string): Instrument;
  /** The contract behind an exchange + token. Throws if unknown. */
  byKey?(key: InstrumentKey): Contract;
  /**
   * The futures contract a new entry on `underlying` should trade on `onDate` (IST, YYYY-MM-DD):
   * the nearest unexpired contract, or the next one when the nearest is within `rollDays`
   * trading days of expiry (expiry day included). Throws if there is none.
   */
  resolveFuture?(underlying: string, onDate: string, rollDays: number, opts?: ResolveFutureOptions): Contract;
  /**
   * MCX M3b — the MCX futures contract a new entry on `underlying` ("CRUDEOIL" or "MCX:CRUDEOIL")
   * trades on `onDate` (IST): M3a's resolveMcxFuture (Angel's pre-tender block, roll days, nth /
   * explicit contract) counted on M2's McxCalendar. THROWS McxError (M3a's codes), or an Error when
   * the resolver was built without "MCX" (production until M7: the gate).
   */
  resolveMcxFuture?(underlying: string, onDate: string, rule?: McxFutureRule): Contract;
  /** MCX M3b — the validated MCX futures index (problems, held/ignored underlyings); null without "MCX". */
  mcxMaster?(): McxMaster | null;
}

/** The resolver buildResolver returns: every lookup implemented. */
export type FullInstrumentResolver = Required<InstrumentResolver>;

/** A minimal subset of an OpenAPIScripMaster.json row (the fields we consume). */
export interface ScripMasterRow {
  token: string;
  symbol: string; // e.g. "RELIANCE-EQ", "NIFTY29DEC26FUT"
  name: string; // e.g. "RELIANCE", "NIFTY"
  exch_seg: string; // e.g. "NSE", "NFO"
  tick_size: string; // PAISE, e.g. "5.000000" = ₹0.05
  /** "29DEC2026" for derivatives, "" for equity. */
  expiry?: string;
  /** Units per lot as a string, e.g. "65". */
  lotsize?: string;
  /** "FUTIDX" | "FUTSTK" | "OPTIDX" | "OPTSTK" | "" (equity). */
  instrumenttype?: string;
  strike?: string;
  /** Wave 2 F3 — NFO: Angel's per-order freeze quantity in units, e.g. "1801" (exchange limit + 1). */
  freeze_qty?: string;
}

/** "NSE:2885" — the stringified key (feed maps, logs, trace attrs). */
export function instrumentKeyString(k: InstrumentKey): string {
  return `${k.exchange}:${k.token}`;
}

/** The key of a snapshot / contract. */
export function keyOf(c: { exchange: Exchange; token: string } | Instrument): InstrumentKey {
  return "symboltoken" in c ? { exchange: c.exchange, token: c.symboltoken } : { exchange: c.exchange, token: c.token };
}

/** Freeze a contract into the snapshot a position stores. */
export function snapshotOf(c: Contract): ContractSnapshot {
  const s: ContractSnapshot = {
    kind: c.kind,
    underlying: c.underlying,
    exchange: c.exchange,
    token: c.symboltoken,
    tradingsymbol: c.tradingsymbol,
    lotSize: c.lotSize,
    tickSize: c.tickSize,
  };
  if (c.expiry !== undefined) s.expiry = c.expiry;
  if (c.qtyUnit !== undefined) s.qtyUnit = c.qtyUnit;
  if (c.pointValue !== undefined) s.pointValue = c.pointValue;
  return s;
}

/** The EQ snapshot of an equity instrument resolved for `symbol` (lot size 1). */
export function equitySnapshot(symbol: string, inst: Instrument): ContractSnapshot {
  return {
    kind: "EQ",
    underlying: symbol,
    exchange: inst.exchange,
    token: inst.symboltoken,
    tradingsymbol: inst.tradingsymbol,
    lotSize: 1,
    tickSize: inst.tickSize,
  };
}

/** The exchange's never-tradeable test instruments ("011NSETEST", "N1NSETEST", …). */
function isExchangeTestRow(row: ScripMasterRow): boolean {
  return row.name.endsWith("NSETEST");
}

/** "MCX:CRUDEOIL" → "CRUDEOIL"; a bare name or another exchange's key is left for mcxSpec to refuse. */
function mcxUnderlyingOf(u: string): string {
  return u.startsWith("MCX:") ? u.slice(4) : u;
}

/** Futures types the resolver holds. Stock futures (FUTSTK) are a trader decision (F7). */
const HELD_FUTURE_TYPES: ReadonlySet<string> = new Set(["FUTIDX"]);

const MONTHS: Record<string, string> = {
  JAN: "01", FEB: "02", MAR: "03", APR: "04", MAY: "05", JUN: "06",
  JUL: "07", AUG: "08", SEP: "09", OCT: "10", NOV: "11", DEC: "12",
};

/** "29DEC2026" → "2026-12-29"; undefined when malformed. */
function parseExpiry(raw: string | undefined): string | undefined {
  const m = /^(\d{2})([A-Z]{3})(\d{4})$/.exec(raw ?? "");
  if (!m) return undefined;
  const month = MONTHS[m[2]!];
  return month === undefined ? undefined : `${m[3]}-${month}-${m[1]}`;
}

const ISO_DATE_RE = /^\d{4}-\d{2}-\d{2}$/;

/** R3b — default trading-day rule: the NSE calendar (holidays + NSE_HOLIDAYS), not weekdays only. */
function isNseTradingDay(isoDate: string): boolean {
  return nseCalendar().isTradingDay(isoDate);
}

/** Trading days d with from ≤ d ≤ to (ISO dates, UTC-calendar arithmetic). */
function tradingDaysInclusive(from: string, to: string, isTradingDay: (d: string) => boolean): number {
  let n = 0;
  const end = Date.parse(`${to}T00:00:00Z`);
  for (let t = Date.parse(`${from}T00:00:00Z`); t <= end; t += 86_400_000) {
    if (isTradingDay(new Date(t).toISOString().slice(0, 10))) n += 1;
  }
  return n;
}

const EQUITY_EXCHANGES: ReadonlySet<string> = new Set(["NSE", "BSE"]);

/**
 * Build an in-memory resolver from scrip-master rows.
 *
 * Equity: keyed by the row `name` (the bare ticker the alert carries), filtered to `-EQ` rows on
 * the requested equity exchanges; if two rows share a name the first wins. Futures (only when
 * "NFO" is requested): FUTIDX rows with a valid expiry, a positive integer lot size and a
 * positive tick — malformed rows are skipped, never guessed. `tick_size` is paise → rupees.
 *
 * MCX M3b — futures (only when "MCX" is requested): exch_seg "MCX" + FUTCOM rows, indexed by M3a's
 * parseMcxMaster (validated against the spec table; a commodity with a bad row is poisoned — its
 * tokens never load and resolveMcxFuture refuses it; nothing throws here). Keyed by exchange, so an
 * NCO row or an MCX name never reaches the NFO name-only list.
 */
export function buildResolver(
  rows: readonly ScripMasterRow[],
  exchanges: readonly Exchange[] = ["NSE"],
): FullInstrumentResolver {
  const allowed = new Set<string>(exchanges);
  const byName = new Map<string, Instrument>();
  const byKeyMap = new Map<string, Contract>();
  const futuresByUnderlying = new Map<string, Contract[]>();
  const mcxRows: McxMasterRow[] = [];

  for (const row of rows) {
    // MCX M3b — MCX rows never reach the equity / NFO branches below; route them first, through the
    // name-guarded isMcxFutcomRow (a corrupt MCX row is skipped, never a throw — review MED).
    if (row?.exch_seg === "MCX") {
      if (allowed.has("MCX") && isMcxFutcomRow(row)) mcxRows.push(row as McxMasterRow);
      continue;
    }
    if (!allowed.has(row.exch_seg) || isExchangeTestRow(row)) continue;
    const tickSize = Number(row.tick_size) / 100;

    if (EQUITY_EXCHANGES.has(row.exch_seg)) {
      if (!row.symbol.endsWith("-EQ")) continue;
      const exchange = row.exch_seg as Exchange;
      const inst: Instrument = { tradingsymbol: row.symbol, symboltoken: row.token, tickSize, exchange };
      if (!byName.has(row.name)) byName.set(row.name, inst);
      const key = instrumentKeyString({ exchange, token: row.token });
      if (!byKeyMap.has(key)) byKeyMap.set(key, { ...inst, kind: "EQ", underlying: row.name, lotSize: 1 });
      continue;
    }

    if (row.exch_seg === "NFO") {
      if (!HELD_FUTURE_TYPES.has(row.instrumenttype ?? "")) continue;
      const expiry = parseExpiry(row.expiry);
      const lotSize = Number(row.lotsize);
      if (expiry === undefined || !Number.isInteger(lotSize) || lotSize <= 0 || !(tickSize > 0)) continue;
      const contract: Contract = {
        tradingsymbol: row.symbol,
        symboltoken: row.token,
        tickSize,
        exchange: "NFO",
        kind: "FUT",
        underlying: row.name,
        expiry,
        lotSize,
        instrumentType: "FUTIDX",
      };
      const freeze = Number(row.freeze_qty);
      if (Number.isInteger(freeze) && freeze > 1) contract.freezeQty = freeze;
      const key = instrumentKeyString({ exchange: "NFO", token: row.token });
      if (byKeyMap.has(key)) continue;
      byKeyMap.set(key, contract);
      const list = futuresByUnderlying.get(row.name) ?? [];
      list.push(contract);
      futuresByUnderlying.set(row.name, list);
    }
  }
  const mcx: McxMaster | null = allowed.has("MCX") ? parseMcxMaster(mcxRows) : null;
  if (mcx) {
    for (const u of mcx.heldUnderlyings) {
      for (const c of mcx.contracts(u)) {
        const key = instrumentKeyString({ exchange: "MCX", token: c.symboltoken });
        if (!byKeyMap.has(key)) byKeyMap.set(key, mcxContractOf(c));
      }
    }
  }
  for (const list of futuresByUnderlying.values()) {
    list.sort((a, b) => (a.expiry! < b.expiry! ? -1 : a.expiry! > b.expiry! ? 1 : 0));
  }

  return {
    resolve(symbol: string): Instrument {
      const inst = byName.get(symbol);
      if (!inst) {
        throw new Error(`InstrumentResolver: no equity instrument for symbol "${symbol}"`);
      }
      return inst;
    },

    byKey(key: InstrumentKey): Contract {
      const c = byKeyMap.get(instrumentKeyString(key));
      if (!c) throw new Error(`InstrumentResolver: no instrument for key "${instrumentKeyString(key)}"`);
      return c;
    },

    resolveFuture(underlying: string, onDate: string, rollDays: number, opts: ResolveFutureOptions = {}): Contract {
      if (!ISO_DATE_RE.test(onDate) || !Number.isFinite(Date.parse(`${onDate}T00:00:00Z`))) {
        throw new Error(`InstrumentResolver.resolveFuture: onDate must be YYYY-MM-DD, got "${onDate}"`);
      }
      if (!Number.isInteger(rollDays) || rollDays < 0) {
        throw new Error(`InstrumentResolver.resolveFuture: rollDays must be a non-negative integer, got ${rollDays}`);
      }
      const live = (futuresByUnderlying.get(underlying) ?? []).filter((c) => c.expiry! >= onDate);
      const near = live[0];
      if (!near) throw new Error(`InstrumentResolver: no unexpired future for "${underlying}" on ${onDate}`);
      if (rollDays === 0) return near;
      const left = tradingDaysInclusive(onDate, near.expiry!, opts.isTradingDay ?? isNseTradingDay);
      if (left > rollDays) return near;
      const next = live[1];
      if (!next) {
        throw new Error(
          `InstrumentResolver: "${underlying}" ${near.tradingsymbol} is inside its roll window and no next contract exists`,
        );
      }
      return next;
    },

    resolveMcxFuture(underlying: string, onDate: string, rule: McxFutureRule = {}): Contract {
      if (!mcx) throw new Error(`InstrumentResolver: MCX futures are not loaded (MCX is not a traded exchange)`);
      const { calendar, nth, contract, rollDays, blockDaysBeforeTender } = rule;
      const c = resolveMcxContract(mcxUnderlyingOf(underlying), onDate, {
        master: mcx,
        calendar: calendar ?? mcxResolverCalendar(mcxCalendar()),
        ...(nth !== undefined ? { nth } : {}),
        ...(contract !== undefined ? { contract } : {}),
        ...(rollDays !== undefined ? { rollDays } : {}),
        ...(blockDaysBeforeTender !== undefined ? { blockDaysBeforeTender } : {}),
      });
      return mcxContractOf(c);
    },

    mcxMaster(): McxMaster | null {
      return mcx;
    },
  };
}
