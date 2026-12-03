// MCX contract data — the one error type every MCX lookup throws.
//
// Callers map `code` to a decision (the engine's `contract_unresolved` skip, a P1 alert, a 400). An
// McxError never means "try something else": every code is a refusal.

export type McxErrorCode =
  /** Not in the reviewed spec table (src/market/mcx/specs.ts). Agri, index futures and unlisted names. */
  | "unknown_commodity"
  /** A malformed argument: date, option, key or calendar. A programming or configuration error. */
  | "bad_input"
  /** A TradingView ticker that is not `MCX:<ROOT>1!`/`2!` or `MCX:<ROOT><month code><YYYY>`. */
  | "bad_ticker"
  /** The master's rows for this commodity failed validation against the spec table. */
  | "master_invalid"
  /** The master has no MCX futures rows for this (in-scope) commodity. */
  | "no_contracts"
  /** Explicit-contract mode: no such contract in the master. */
  | "unknown_contract"
  /** Explicit-contract mode: the contract belongs to another commodity. */
  | "underlying_mismatch"
  /** Explicit-contract mode: the contract is expired, blocked by Angel, or inside the roll window. */
  | "restricted"
  /** Every listed contract is expired, blocked or in the roll window (or `nth` runs past the list). */
  | "no_tradable_contract";

export class McxError extends Error {
  readonly code: McxErrorCode;
  /** Structured context for logs and audit rows (e.g. `{ state: "blocked", firstBlockedDay }`). */
  readonly details: Readonly<Record<string, unknown>> | undefined;

  constructor(code: McxErrorCode, message: string, details?: Record<string, unknown>) {
    super(message);
    this.name = "McxError";
    this.code = code;
    this.details = details === undefined ? undefined : Object.freeze({ ...details });
  }
}
