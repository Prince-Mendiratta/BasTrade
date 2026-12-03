// The canary's guard error, in its own module so canary.ts and mcx.ts can both throw it without a
// circular import. Re-exported from canary.ts (existing callers import it from there).

/** A guard said no. `code` is stable for tests and exit handling. */
export class CanaryRefused extends Error {
  constructor(
    readonly code: string,
    message: string,
  ) {
    super(message);
    this.name = "CanaryRefused";
  }
}
