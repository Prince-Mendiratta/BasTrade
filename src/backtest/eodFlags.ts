// Wave 2 R3b — the end-of-day CLI flags of the equity backtest (pure). They default to the LIVE
// defaults (src/execution/eodTimes.ts) so a backtest squares off when live would. Pass
// `--square-off 15:15` to reproduce the pre-R3b runs (the June 2026 equity results used 15:15).

import { ANGEL_EQ_MIS_SQUAREOFF, DEFAULT_LAST_ENTRY_TIME, DEFAULT_SQUARE_OFF_TIME } from "../execution/eodTimes.ts";

const HHMM = /^([01]\d|2[0-3]):[0-5]\d$/;

export interface EqEodFlags {
  squareOffTime: string;
  lastEntryTime: string;
  warnings: string[];
}

/** `--square-off HH:MM` (default 15:00) and `--last-entry HH:MM` (default 14:55). Throws on bad input. */
export function eqEodFlags(m: ReadonlyMap<string, string>): EqEodFlags {
  const squareOffTime = m.get("square-off") ?? DEFAULT_SQUARE_OFF_TIME;
  const lastEntryTime = m.get("last-entry") ?? DEFAULT_LAST_ENTRY_TIME;
  if (!HHMM.test(squareOffTime)) throw new Error(`--square-off must be HH:MM (got "${squareOffTime}")`);
  if (!HHMM.test(lastEntryTime)) throw new Error(`--last-entry must be HH:MM (got "${lastEntryTime}")`);
  if (lastEntryTime > squareOffTime) throw new Error(`--last-entry (${lastEntryTime}) must not be after --square-off (${squareOffTime})`);
  const warnings: string[] = [];
  if (squareOffTime >= ANGEL_EQ_MIS_SQUAREOFF) {
    warnings.push(`--square-off ${squareOffTime} is at/after Angel's ${ANGEL_EQ_MIS_SQUAREOFF} MIS auto square-off: live could never square off then (it would clamp to before ${ANGEL_EQ_MIS_SQUAREOFF}).`);
  }
  return { squareOffTime, lastEntryTime, warnings };
}
