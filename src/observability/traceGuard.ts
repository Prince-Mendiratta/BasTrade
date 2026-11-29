// Guarded trace handles (moved out of webhook.ts for Wave 2 R2, shared by the webhook intake and
// the alert worker). Tracing must never be able to change the outcome of the code it observes:
// a broken recorder or a monkey-patched trace degrades to a discarding handle, never a throw.

import { TraceRecorder, type Trace } from "./trace.ts";

/** A trace even when the recorder is broken (a discarding one), so the caller always runs. */
export function newTraceSafe(tracer: TraceRecorder): Trace {
  try {
    return tracer.newTrace();
  } catch {
    return new TraceRecorder({}).newTrace();
  }
}

/** A handle on an existing trace id (the worker resumes the alert's trace); never throws. */
export function resumeTraceSafe(tracer: TraceRecorder, traceId: string | null): Trace {
  try {
    return traceId ? tracer.resume(traceId) : tracer.newTrace();
  } catch {
    return new TraceRecorder({}).newTrace();
  }
}

/**
 * The same trace, with every recording call guarded (a monkey-patched / broken trace cannot throw
 * into the caller). Reads (id, outcome, elapsedUs) pass through to the real handle.
 */
export function guardTrace(t: Trace): Trace {
  const g = Object.create(t) as Trace;
  const safe =
    <A extends unknown[]>(fn: (...a: A) => void) =>
    (...a: A): void => {
      try {
        fn.apply(t, a);
      } catch {
        /* observability failure — swallowed by design */
      }
    };
  g.mark = safe(t.mark);
  g.markAt = safe(t.markAt);
  g.measure = safe(t.measure);
  g.setOutcome = safe(t.setOutcome);
  g.elapsedUs = () => {
    try {
      return t.elapsedUs();
    } catch {
      return 0;
    }
  };
  return g;
}
