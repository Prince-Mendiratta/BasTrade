// TradingView MCX tickers → MCX underlying / contract (MCX batch M3a). Pure grammar; no master.
//
// Formats (docs/research/2026-12-03-mcx/02 §8.1–§8.2):
//   • continuous: `MCX:<ROOT>1!` (front) and `MCX:<ROOT>2!` (next). `{{ticker}}` renders without the
//     exchange (`CRUDEOIL1!`); `{{exchange}}` is `MCX`.
//   • single contract: `MCX:<ROOT><month code><YYYY>`, month codes F Jan, G Feb, H Mar, J Apr, K May,
//     M Jun, N Jul, Q Aug, U Sep, V Oct, X Nov, Z Dec. `CRUDEOILZ2026` is Angel's CRUDEOIL18DEC26FUT:
//     the code is the contract's EXPIRY month (checked month for month for CRUDEOIL's ten contracts).
//   • Pine v6 `syminfo.current_contract` names the contract behind a `1!` chart (e.g. GOLDMF2027);
//     whether it carries the `MCX:` prefix is UNVERIFIED, so an `MCX:` prefix is optional everywhere.
// The root is Angel's `name` for every in-scope commodity. The month letter is the one right before the
// year, so `GOLDM2027` is GOLD June 2027 and `GOLDMF2027` is GOLDM January 2027.
//
// Refused (fail closed): any other exchange prefix — including TradingView's delayed-data `MCX_DL` /
// `MCX_DLY` — other forms (`3!`, two-digit years, Angel tradingsymbols), lower case, and roots outside
// the spec table (unknown_commodity).

import { McxError } from "./errors.ts";
import { mcxSpec, type McxUnderlying } from "./specs.ts";

export type McxTvTicker =
  | {
      readonly form: "continuous";
      readonly underlying: McxUnderlying;
      /** 1 = the front contract BasTrade would trade, 2 = the one after it. */
      readonly nth: 1 | 2;
      /** The ticker without the exchange prefix. */
      readonly ticker: string;
    }
  | {
      readonly form: "contract";
      readonly underlying: McxUnderlying;
      readonly year: number;
      /** 1–12: the contract's expiry month. */
      readonly month: number;
      readonly ticker: string;
    };

const MONTH_CODES = "FGHJKMNQUVXZ";

/** Strip an optional `MCX:` prefix; undefined for any other prefix. */
export function stripMcxPrefix(raw: string): string | undefined {
  const i = raw.indexOf(":");
  if (i < 0) return raw;
  return raw.slice(0, i) === "MCX" ? raw.slice(i + 1) : undefined;
}

/** Grammar only: `<ROOT><month code><YYYY>` → parts, or undefined. The root is NOT checked. */
export function splitTvContract(s: string): { root: string; year: number; month: number } | undefined {
  const m = /^([A-Z][A-Z0-9]*)([FGHJKMNQUVXZ])(\d{4})$/.exec(s);
  if (!m) return undefined;
  const year = Number(m[3]);
  if (year < 2000 || year > 2099) return undefined;
  return { root: m[1]!, year, month: MONTH_CODES.indexOf(m[2]!) + 1 };
}

/**
 * Parse a TradingView MCX ticker (`{{ticker}}`, optionally `MCX:`-prefixed). THROWS McxError:
 * "bad_ticker" for an unrecognised form or prefix, "unknown_commodity" for a root outside the spec table.
 */
export function parseMcxTvTicker(raw: string): McxTvTicker {
  const s = typeof raw === "string" ? stripMcxPrefix(raw) : undefined;
  if (s === undefined) {
    throw new McxError("bad_ticker", `MCX: "${String(raw)}" is not an MCX TradingView ticker (prefix must be "MCX:" or none)`, {
      ticker: raw,
    });
  }
  const cont = /^([A-Z][A-Z0-9]*)([12])!$/.exec(s);
  if (cont) {
    const spec = mcxSpec(cont[1]!);
    return Object.freeze({ form: "continuous", underlying: spec.underlying, nth: cont[2] === "1" ? 1 : 2, ticker: s });
  }
  const k = splitTvContract(s);
  if (k) {
    const spec = mcxSpec(k.root);
    return Object.freeze({ form: "contract", underlying: spec.underlying, year: k.year, month: k.month, ticker: s });
  }
  throw new McxError(
    "bad_ticker",
    `MCX: "${raw}" is not a TradingView MCX ticker (expected <ROOT>1!, <ROOT>2! or <ROOT><month code><YYYY>)`,
    { ticker: raw },
  );
}

/** Angel contract → TradingView contract ticker (no prefix): GOLDM, 2027-01-05 → "GOLDMF2027". */
export function tvContractTicker(c: { readonly underlying: string; readonly expiry: string }): string {
  const m = /^(\d{4})-(\d{2})-\d{2}$/.exec(c.expiry);
  const month = m ? Number(m[2]) : NaN;
  if (!m || !(month >= 1 && month <= 12)) {
    throw new McxError("bad_input", `MCX: expiry "${c.expiry}" is not YYYY-MM-DD`, { expiry: c.expiry });
  }
  return `${c.underlying}${MONTH_CODES[month - 1]}${m[1]}`;
}
