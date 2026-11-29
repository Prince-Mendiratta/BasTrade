// Wave 2 F2 — the futures leverage gates (step 13 for FUT). Pure. Filled in by the next commit.

import type { DayState, EngineSettings, InstrumentContext, OpenPosition, SkipReason } from "./types.ts";
import type { FuturesSizing } from "./futures.ts";

export function futuresRiskGate(
  _sizing: FuturesSizing,
  _inst: InstrumentContext,
  _s: EngineSettings,
  _open: readonly OpenPosition[],
  _day: DayState,
  _now: Date,
): SkipReason | null {
  return null;
}
