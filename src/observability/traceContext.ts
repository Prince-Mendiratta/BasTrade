// Trace context (v2 Batch A). Carries the active Trace across awaits via AsyncLocalStorage so
// the trace id reaches every log line and audit row in a flow without threading a parameter
// through every call site. Measured overhead under Bun: ~0.2 µs per run().
//
// Kept dependency-free (type-only import) so the logger and the store layer can both read it
// without import cycles.

import { AsyncLocalStorage } from "node:async_hooks";
import type { Trace, TraceAttrs } from "./trace.ts";

const als = new AsyncLocalStorage<Trace>();

/** Run `fn` with `trace` as the active trace (propagates across awaits). */
export function runWithTrace<T>(trace: Trace, fn: () => T): T {
  return als.run(trace, fn);
}

/** The active trace, if any. */
export function currentTrace(): Trace | undefined {
  return als.getStore();
}

/** The active trace id, or null outside a trace. */
export function currentTraceId(): string | null {
  return als.getStore()?.id ?? null;
}

/**
 * Mark a stage on the active trace; a silent no-op outside one. Never throws: tracing must
 * not be able to change the outcome of the code it observes (e.g. trip a flatten path).
 *
 * `attrs` may be a THUNK: it is then built inside this try (and only when a trace is active),
 * so an attribute builder that throws can never escape into the caller's control flow.
 */
export function mark(stage: string, attrs?: TraceAttrs | (() => TraceAttrs)): void {
  try {
    const t = als.getStore();
    if (!t) return;
    t.mark(stage, typeof attrs === "function" ? attrs() : attrs);
  } catch {
    /* observability failure — swallowed by design */
  }
}
