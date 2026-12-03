// R4 review HIGH-1 — background failures that used to be log-only now page (audit 05 R10: the
// supervisor failed every 5 minutes for 14 days and nobody heard).
//
// failurePager — a repeating job (the supervisor pass, the REST order poller): page `kind` once
//   `threshold` failures in a row have happened OR nothing has succeeded for `maxSilentMs`, and only
//   while `active()` (market hours). Once per episode, re-paged every `realertMs`; a success ends it.
// Throttle — a tick-level P1 (square-off / exit-watchdog / paper-lapse error) at most once per window
//   per key, so a failure on every 15 s tick does not write an audit row every 15 s.

export interface FailurePagerOptions {
  kind: string;
  alert: (kind: string, payload: Record<string, unknown>) => void;
  now?: () => number;
  active?: () => boolean;
  threshold?: number;
  maxSilentMs?: number;
  realertMs?: number;
}

export interface FailurePager {
  onError(e: unknown): void;
  onSuccess(): void;
}

export function failurePager(o: FailurePagerOptions): FailurePager {
  const now = o.now ?? (() => Date.now());
  const threshold = o.threshold ?? 3;
  const maxSilentMs = o.maxSilentMs ?? 60_000;
  const realertMs = o.realertMs ?? 10 * 60_000;
  let consecutive = 0;
  let lastSuccessAt = now();
  let lastPageAt: number | null = null;
  return {
    onError(e) {
      consecutive += 1;
      const t = now();
      const silentMs = t - lastSuccessAt;
      let active = true;
      try {
        active = o.active ? o.active() : true;
      } catch {
        active = true;
      }
      if (!active) return;
      if (consecutive < threshold && silentMs <= maxSilentMs) return;
      if (lastPageAt !== null && t - lastPageAt < realertMs) return;
      lastPageAt = t;
      const message = (e instanceof Error ? e.message : String(e)).slice(0, 300);
      try {
        o.alert(o.kind, { consecutive, sinceLastSuccessS: Math.round(silentMs / 1000), message });
      } catch {
        /* an alarm must not break the job that raised it */
      }
    },
    onSuccess() {
      consecutive = 0;
      lastSuccessAt = now();
      lastPageAt = null;
    },
  };
}

export class Throttle {
  private readonly last = new Map<string, number>();
  constructor(
    private readonly windowMs: number,
    private readonly now: () => number = () => Date.now(),
  ) {}

  allow(key: string): boolean {
    const t = this.now();
    const prev = this.last.get(key);
    if (prev !== undefined && t - prev < this.windowMs) return false;
    this.last.set(key, t);
    return true;
  }
}
