// Wave 2 R2 — an InstrumentResolver whose real master is supplied later. The listen-first boot
// builds the app (and starts accepting alerts into the inbox) BEFORE the 39 MB scrip master is
// parsed; every lookup throws until set() is called. Nothing trades before then: the alert worker
// starts only after recovery, and recovery loads the master first.

import type { Contract, Instrument, InstrumentResolver, ResolveFutureOptions } from "./instruments.ts";
import type { InstrumentKey } from "../engine/types.ts";

export class DeferredResolver implements InstrumentResolver {
  private inner: InstrumentResolver | null = null;

  /** Supply the loaded master (once). */
  set(resolver: InstrumentResolver): void {
    this.inner = resolver;
  }

  isReady(): boolean {
    return this.inner !== null;
  }

  private get(): InstrumentResolver {
    if (!this.inner) throw new Error("instrument master not loaded yet (boot in progress)");
    return this.inner;
  }

  resolve(symbol: string): Instrument {
    return this.get().resolve(symbol);
  }

  byKey(key: InstrumentKey): Contract {
    const r = this.get();
    if (!r.byKey) throw new Error("instrument master has no key lookup");
    return r.byKey(key);
  }

  resolveFuture(underlying: string, onDate: string, rollDays: number, opts?: ResolveFutureOptions): Contract {
    const r = this.get();
    if (!r.resolveFuture) throw new Error("instrument master has no futures lookup");
    return r.resolveFuture(underlying, onDate, rollDays, opts);
  }
}
