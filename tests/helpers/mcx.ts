// MCX M3a test helpers: the committed scrip-master excerpt and a deterministic trading calendar.
//
// The excerpt (tests/fixtures/mcx/scripmaster-mcx-excerpt.json) is a verbatim copy of real rows from
// Angel's OpenAPIScripMaster.json as written on 3 Dec 2026. It is never downloaded.

import { readFileSync } from "node:fs";
import { join } from "node:path";
import type { McxMasterRow, McxTradingCalendar } from "../../src/market/mcx/index.ts";

const FIXTURE = join(import.meta.dir, "..", "fixtures", "mcx", "scripmaster-mcx-excerpt.json");

/** A fresh deep copy of the excerpt's rows (tests may mutate it). */
export function loadMcxExcerpt(): McxMasterRow[] {
  const doc = JSON.parse(readFileSync(FIXTURE, "utf8")) as { rows: McxMasterRow[] };
  return doc.rows;
}

/** MCX holidays the test calendar closes fully (25 Dec 2026 is MCX's only full closure left in 2026). */
const TEST_FULL_CLOSURES: ReadonlySet<string> = new Set(["2026-12-25"]);

/**
 * A test stand-in for M2's MCX calendar: weekdays, minus 25 Dec 2026. Split days (morning closed,
 * evening open, or the reverse on 1 Jan) still trade, so they count as trading days.
 */
export function mcxTestTradingDay(isoDate: string): boolean {
  const wd = new Date(`${isoDate}T00:00:00Z`).getUTCDay();
  return wd !== 0 && wd !== 6 && !TEST_FULL_CLOSURES.has(isoDate);
}

/**
 * The test calendar as the resolver takes it. `completeUntil` is set past every fixture expiry so the
 * incomplete-calendar buffer stays out of the way; tests of the buffer pass their own.
 */
export const mcxTestCalendar: McxTradingCalendar = { isTradingDay: mcxTestTradingDay, completeUntil: "2028-12-31" };
