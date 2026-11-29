// Wave 2 R3a — jittered exponential backoff (audit 05 §4.4: from 0.5 s up to a 30 s cap).
//
// The n-th delay is drawn uniformly from [base, min(cap, base·2ⁿ)]. The floor is the base (not 0,
// as in "full jitter"): a reconnect loop can never spin hot against Angel from our registered IP,
// and the jitter still de-synchronises the two sockets (and the next restart) from each other.

export interface BackoffOptions {
  /** First (and minimum) delay, ms. */
  baseMs: number;
  /** Maximum delay, ms. */
  capMs: number;
  /** Injectable for tests; default Math.random. */
  random?: () => number;
}

export class Backoff {
  private n = 0;
  private readonly baseMs: number;
  private readonly capMs: number;
  private readonly random: () => number;

  constructor(opts: BackoffOptions) {
    this.baseMs = Math.max(1, opts.baseMs);
    this.capMs = Math.max(this.baseMs, opts.capMs);
    this.random = opts.random ?? Math.random;
  }

  /** The next delay (ms); each call advances the exponent. */
  next(): number {
    const ceiling = Math.min(this.capMs, this.baseMs * 2 ** Math.min(this.n, 30));
    this.n += 1;
    const r = Math.min(1, Math.max(0, this.random()));
    return Math.round(this.baseMs + r * (ceiling - this.baseMs));
  }

  /** Delays handed out since the last reset. */
  get attempts(): number {
    return this.n;
  }

  reset(): void {
    this.n = 0;
  }
}
