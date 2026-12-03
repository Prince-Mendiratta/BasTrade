// MCX futures out of Angel's scrip master (MCX batch M3a). Pure: rows in, an immutable index out.
//
// Facts (docs/research/2026-12-03-mcx/02 §1):
//   • MCX commodity futures are `exch_seg: "MCX"` + `instrumenttype: "FUTCOM"`. The SAME master has an
//     NCO (NSE commodity) segment sharing 18 names (CRUDEOIL, GOLDM, …) with different tokens, symbols
//     and lot sizes; sending an NCO token as MCX is rejected ("invalid symboltoken"). So `exch_seg` is
//     filtered FIRST, then the instrument type; never match on `name` alone. MCX COMDTY (spot/reference)
//     and OPTFUT (options) rows share names too and are never held. MCX index futures (FUTIDX) are out
//     of scope until decided.
//   • symbol = `<NAME><DD><MMM><YY>FUT`, expiry = `DDMMMYYYY`; expiry weekdays vary, so the expiry is
//     READ from the row and never computed. tick_size is paise. strike is "0.000000" (not read).
//
// Validation (fail closed): every FUTCOM row of an in-scope commodity must match the spec table —
// lotsize = lotsizeExpected, tick_size = tickPaise — and be well formed (numeric token, valid expiry,
// symbol consistent with name + expiry; tokens unique across ALL held MCX futures, expiries unique per
// commodity). ONE bad row poisons that commodity: `contracts(u)` throws McxError("master_invalid") and
// none of its contracts are indexed, so a partly-understood list is never traded. Other commodities are
// unaffected (except both sides of a token shared across commodities, which are both poisoned).
//
// freeze_qty is the exception: a value that differs from the spec's maximum order size (e.g. Angel
// switching to an NFO-style "limit + 1") only caps order size, so it is a WARNING, never a poison: the
// contract carries min(master, spec), or the spec's value when the master's is missing or malformed.
//
// FUTCOM rows of commodities outside the spec table are ignored (listed in `ignoredUnderlyings`).

import { McxError } from "./errors.ts";
import {
  MCX_UNDERLYINGS,
  isMcxUnderlying,
  mcxSpec,
  type McxQtyUnit,
  type McxSettlement,
  type McxUnderlying,
} from "./specs.ts";

/**
 * The scrip-master fields read here. Structurally a subset of `ScripMasterRow`
 * (src/broker/instruments.ts), so the broker's rows can be passed straight in.
 */
export interface McxMasterRow {
  token: string;
  symbol: string;
  name: string;
  exch_seg: string;
  tick_size: string;
  expiry?: string;
  lotsize?: string;
  instrumenttype?: string;
  strike?: string;
  freeze_qty?: string;
}

/** The exchange label MCX contracts carry (= M1's widened `InstrumentExchange` "MCX"). */
export type McxExchange = "MCX";

/** The only MCX instrument type held. */
export const MCX_HELD_INSTRUMENT_TYPE = "FUTCOM";

/**
 * One MCX futures contract, with the spec-table facts the master lacks. Field names AND MEANINGS match
 * the broker's `Contract` / M1's `ContractSnapshot` (`qtyUnit`, `pointValue` per unit of quantity), so
 * M3b can pass these through `snapshotOf` unchanged.
 */
export interface McxFutureContract {
  readonly exchange: McxExchange;
  readonly kind: "FUT";
  readonly instrumentType: typeof MCX_HELD_INSTRUMENT_TYPE;
  /** "MCX:<underlying>", e.g. "MCX:CRUDEOIL". */
  readonly key: string;
  readonly underlying: McxUnderlying;
  readonly tradingsymbol: string;
  readonly symboltoken: string;
  /** ISO YYYY-MM-DD, read from the master. */
  readonly expiry: string;
  /** Angel's lotsize (validated = spec.lotsizeExpected). */
  readonly lotSize: number;
  /** Rupees. */
  readonly tickSize: number;
  /** Max units of quantity per order: min(Angel's freeze_qty, MCX's maximum order size), lotsize units. */
  readonly freezeQty: number;
  readonly qtyUnit: McxQtyUnit;
  /**
   * ₹ per 1.0 price move per ONE UNIT of order quantity (= spec.pointValuePerQtyUnit; GOLDM 0.1, ZINC
   * 1000) — M1's `ContractSnapshot.pointValue`. P&L = Δprice × qty × pointValue.
   */
  readonly pointValue: number;
  /** ₹ per 1.0 price move per LOT (= spec.pointValuePerLot; GOLDM 10, ZINC 5000). Display only. */
  readonly pointValuePerLot: number;
  readonly settlement: McxSettlement;
}

export interface McxMasterProblem {
  readonly underlying: McxUnderlying;
  readonly token: string;
  readonly symbol: string;
  readonly reason: string;
}

export interface McxMaster {
  /**
   * The validated contracts of `underlying` (bare "CRUDEOIL" or key "MCX:CRUDEOIL"), sorted by expiry
   * ascending. Frozen. THROWS McxError: "unknown_commodity" (not in the spec table), "bad_input"
   * (another exchange's key), "master_invalid" (a row failed validation), "no_contracts" (no rows).
   * Includes contracts past the spec's reviewedThroughExpiry; the resolver refuses those.
   */
  contracts(underlying: string): readonly McxFutureContract[];
  /** A validated contract by its MCX token; undefined if unknown, out of scope or poisoned. */
  byToken(token: string): McxFutureContract | undefined;
  /** Validation failures, one per bad row (empty for a healthy master). Each poisons its commodity. */
  readonly problems: readonly McxMasterProblem[];
  /** Non-fatal findings (freeze_qty differing from the spec), one per row. */
  readonly warnings: readonly McxMasterProblem[];
  /** In-scope commodities with at least one contract and no problems, in spec-table order. */
  readonly heldUnderlyings: readonly McxUnderlying[];
  /** Names of MCX FUTCOM rows outside the spec table (agri, GOLDTEN, …), sorted. */
  readonly ignoredUnderlyings: readonly string[];
}

/** "MCX:<underlying>". */
export function mcxKey(underlying: string): string {
  return `MCX:${underlying}`;
}

const MONTHS: Readonly<Record<string, string>> = {
  JAN: "01", FEB: "02", MAR: "03", APR: "04", MAY: "05", JUN: "06",
  JUL: "07", AUG: "08", SEP: "09", OCT: "10", NOV: "11", DEC: "12",
};

/** "05JAN2027" → "2027-01-05"; undefined when malformed or not a real date. */
function parseExpiry(raw: string | undefined): string | undefined {
  const m = /^(\d{2})([A-Z]{3})(\d{4})$/.exec(raw ?? "");
  if (!m) return undefined;
  const month = MONTHS[m[2]!];
  if (month === undefined) return undefined;
  const iso = `${m[3]}-${month}-${m[1]}`;
  const t = Date.parse(`${iso}T00:00:00Z`);
  return Number.isFinite(t) && new Date(t).toISOString().slice(0, 10) === iso ? iso : undefined;
}

/** A strict positive-integer read of a master string field ("100", not "100.5", "", "1e2"). */
function positiveInt(raw: string | undefined): number | undefined {
  if (raw === undefined || !/^\d+$/.test(raw)) return undefined;
  const n = Number(raw);
  return Number.isSafeInteger(n) && n > 0 ? n : undefined;
}

/** The master's paise tick ("100.000000") as an exact integer, or undefined. */
function tickPaiseOf(raw: string): number | undefined {
  if (!/^\d+(\.0+)?$/.test(raw)) return undefined;
  const n = Number(raw);
  return Number.isSafeInteger(n) && n > 0 ? n : undefined;
}

type Checked = { contract: McxFutureContract; warning?: string } | { reason: string };

/** Validate one in-scope FUTCOM row. */
function validate(row: McxMasterRow, u: McxUnderlying): Checked {
  const spec = mcxSpec(u);
  if (!/^\d+$/.test(row.token)) return { reason: `token "${row.token}" is not numeric` };
  const expiry = parseExpiry(row.expiry);
  if (expiry === undefined) return { reason: `expiry "${row.expiry ?? ""}" is not DDMMMYYYY` };
  const e = row.expiry!;
  const expectedSymbol = `${u}${e.slice(0, 2)}${e.slice(2, 5)}${e.slice(7, 9)}FUT`;
  if (row.symbol !== expectedSymbol) {
    return { reason: `symbol "${row.symbol}" disagrees with name + expiry (expected "${expectedSymbol}")` };
  }
  const lot = positiveInt(row.lotsize);
  if (lot !== spec.lotsizeExpected) {
    return {
      reason:
        `lotsize "${row.lotsize ?? ""}" ≠ expected ${spec.lotsizeExpected} (${spec.lotsizeUnit}): Angel's quantity/lotsize ` +
        `semantics may have changed; the spec table must be re-reviewed before trading ${u}`,
    };
  }
  const tick = tickPaiseOf(row.tick_size);
  if (tick !== spec.tickPaise) {
    return { reason: `tick_size "${row.tick_size}" ≠ expected ${spec.tickPaise} paise` };
  }
  const masterFreeze = positiveInt(row.freeze_qty);
  const freeze = masterFreeze === undefined ? spec.freezeQtyExpected : Math.min(masterFreeze, spec.freezeQtyExpected);
  const warning =
    masterFreeze === spec.freezeQtyExpected
      ? undefined
      : `freeze_qty "${row.freeze_qty ?? ""}" ≠ MCX's maximum order size ${spec.freezeQtyExpected} (no +1); using ${freeze}`;
  const contract: McxFutureContract = Object.freeze({
    exchange: "MCX",
    kind: "FUT",
    instrumentType: MCX_HELD_INSTRUMENT_TYPE,
    key: mcxKey(u),
    underlying: u,
    tradingsymbol: row.symbol,
    symboltoken: row.token,
    expiry,
    lotSize: lot,
    tickSize: tick / 100,
    freezeQty: freeze,
    qtyUnit: spec.qtyUnit,
    pointValue: spec.pointValuePerQtyUnit,
    pointValuePerLot: spec.pointValuePerLot,
    settlement: spec.settlement,
  });
  return warning === undefined ? { contract } : { contract, warning };
}

const problemOf = (underlying: McxUnderlying, token: string, symbol: string, reason: string): McxMasterProblem =>
  Object.freeze({ underlying, token, symbol, reason });

/** Index the MCX futures of an in-memory scrip master. Never throws on row content. */
export function parseMcxMaster(rows: readonly McxMasterRow[]): McxMaster {
  const lists = new Map<McxUnderlying, McxFutureContract[]>();
  const problemsBy = new Map<McxUnderlying, McxMasterProblem[]>();
  const warnings: McxMasterProblem[] = [];
  const ignored = new Set<string>();
  const addProblem = (p: McxMasterProblem): void => {
    const list = problemsBy.get(p.underlying) ?? [];
    list.push(p);
    problemsBy.set(p.underlying, list);
  };

  for (const row of rows) {
    if (row.exch_seg !== "MCX") continue; // NCO and every other segment: out, before anything else
    if (row.instrumenttype !== MCX_HELD_INSTRUMENT_TYPE) continue; // COMDTY, OPTFUT, OPTIDX, AMXIDX, FUTIDX
    const name = row.name;
    if (!isMcxUnderlying(name)) {
      ignored.add(name);
      continue;
    }
    const r = validate(row, name);
    if ("reason" in r) {
      addProblem(problemOf(name, row.token, row.symbol, r.reason));
      continue;
    }
    if (r.warning !== undefined) warnings.push(problemOf(name, row.token, row.symbol, r.warning));
    const list = lists.get(name) ?? [];
    list.push(r.contract);
    lists.set(name, list);
  }

  // Uniqueness: an expiry repeated within a commodity, or a token repeated anywhere among the held MCX
  // futures, makes the lookup ambiguous. Every commodity involved is poisoned.
  const tokenOwners = new Map<string, McxFutureContract[]>();
  for (const [u, list] of lists) {
    const expiries = new Set<string>();
    for (const c of list) {
      if (expiries.has(c.expiry)) addProblem(problemOf(u, c.symboltoken, c.tradingsymbol, `two contracts expire on ${c.expiry}`));
      expiries.add(c.expiry);
      const owners = tokenOwners.get(c.symboltoken) ?? [];
      owners.push(c);
      tokenOwners.set(c.symboltoken, owners);
    }
  }
  for (const [token, owners] of tokenOwners) {
    if (owners.length < 2) continue;
    const names = owners.map((c) => c.tradingsymbol).join(", ");
    for (const c of owners) addProblem(problemOf(c.underlying, token, c.tradingsymbol, `token ${token} appears ${owners.length} times (${names})`));
  }

  const validLists = new Map<McxUnderlying, readonly McxFutureContract[]>();
  const tokenIndex = new Map<string, McxFutureContract>();
  for (const [u, list] of lists) {
    if (problemsBy.has(u)) continue; // poisoned: index nothing for this commodity
    const sorted = [...list].sort((a, b) => (a.expiry < b.expiry ? -1 : a.expiry > b.expiry ? 1 : 0));
    validLists.set(u, Object.freeze(sorted));
    for (const c of sorted) tokenIndex.set(c.symboltoken, c);
  }

  const frozenProblemsBy = new Map<McxUnderlying, readonly McxMasterProblem[]>(
    [...problemsBy].map(([u, list]) => [u, Object.freeze([...list])]),
  );
  const problems = Object.freeze(MCX_UNDERLYINGS.flatMap((u) => frozenProblemsBy.get(u) ?? []));

  return {
    contracts(underlying: string): readonly McxFutureContract[] {
      let u = underlying;
      const colon = u.indexOf(":");
      if (colon >= 0) {
        if (u.slice(0, colon) !== "MCX") {
          throw new McxError("bad_input", `MCX: "${underlying}" is not an MCX key (expected "MCX:<underlying>")`, {
            underlying,
          });
        }
        u = u.slice(colon + 1);
      }
      const spec = mcxSpec(u); // unknown_commodity
      const bad = frozenProblemsBy.get(spec.underlying);
      if (bad !== undefined) {
        throw new McxError(
          "master_invalid",
          `MCX: the scrip master's ${spec.underlying} futures failed validation; ${spec.underlying} is not tradable: ` +
            bad.map((p) => `${p.symbol} (${p.token}): ${p.reason}`).join("; "),
          { underlying: spec.underlying, problems: bad },
        );
      }
      const list = validLists.get(spec.underlying);
      if (list === undefined || list.length === 0) {
        throw new McxError("no_contracts", `MCX: the scrip master lists no MCX futures for ${spec.underlying}`, {
          underlying: spec.underlying,
        });
      }
      return list;
    },
    byToken(token: string): McxFutureContract | undefined {
      return tokenIndex.get(token);
    },
    problems,
    warnings: Object.freeze(warnings),
    heldUnderlyings: Object.freeze(MCX_UNDERLYINGS.filter((u) => validLists.has(u))),
    ignoredUnderlyings: Object.freeze([...ignored].sort()),
  };
}
