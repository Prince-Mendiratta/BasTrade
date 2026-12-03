// MCX M7 (Part A) — THE MCX SWITCH and the trader's MCX offsets. Written BEFORE the code.
//
//   • mcxEnabled is a STORED setting (MCX M8's column, adopted verbatim), default OFF; the trader's MCX
//     end-of-day offsets (M2's McxEodOffsets) are three new nullable columns (NULL = M2's defaults),
//     validated together by M2's validateSegmentEod on PUT /api/futures-settings;
//   • tradedExchanges(on) is gate 1: NSE + NFO while MCX is off (exactly TRADED_EXCHANGES), + MCX when on;
//   • "MCX supervised" = the switch OR an MCX row still open / pending: switching MCX off never abandons
//     a held MCX position (its square-off, evening cadence and feed watchdog stay on until it is flat).

import { describe, it, expect, beforeEach, afterEach } from "bun:test";
import type { Database } from "bun:sqlite";
import { openDb } from "../../src/store/db.ts";
import { futuresSettingsRepo, settingsRepo } from "../../src/store/repositories.ts";
import { TRADED_EXCHANGES, tradedExchanges } from "../../src/market/segment.ts";
import { mcxEodOffsetsOf, parseFuturesSettings } from "../../src/server/futuresSettings.ts";
import { DEFAULT_MCX_EOD_OFFSETS } from "../../src/util/segmentTimes.ts";
import { mcxEnabledIn, mcxHeldIn, mcxOffsetsIn, mcxSupervisedIn } from "../../src/execution/mcxLive.ts";
import { insertMcxRow } from "../helpers/mcx.ts";

let db: Database;
beforeEach(() => {
  db = openDb(":memory:");
  settingsRepo.ensureDefault(db);
});
afterEach(() => db.close());

describe("gate 1 — tradedExchanges(mcxEnabled)", () => {
  it("MCX off: exactly TRADED_EXCHANGES (NSE + NFO)", () => {
    expect([...tradedExchanges(false)]).toEqual([...TRADED_EXCHANGES]);
    expect([...tradedExchanges(false)]).toEqual(["NSE", "NFO"]);
  });
  it("MCX on: NSE + NFO + MCX", () => {
    expect([...tradedExchanges(true)]).toEqual(["NSE", "NFO", "MCX"]);
  });
});

describe("the stored switch", () => {
  it("a fresh DB: MCX is OFF (mcxEnabled NULL)", () => {
    expect(futuresSettingsRepo.get(db).mcxEnabled).toBeUndefined();
    expect(mcxEnabledIn(db)).toBe(false);
  });
  it("on / off round-trips as a boolean", () => {
    futuresSettingsRepo.update(db, { mcxEnabled: true });
    expect(futuresSettingsRepo.get(db).mcxEnabled).toBe(true);
    expect(mcxEnabledIn(db)).toBe(true);
    futuresSettingsRepo.update(db, { mcxEnabled: false });
    expect(mcxEnabledIn(db)).toBe(false);
    futuresSettingsRepo.update(db, { mcxEnabled: null });
    expect(mcxEnabledIn(db)).toBe(false);
  });
  it("an unreadable settings row is OFF (never a throw on a timer path)", () => {
    db.close();
    expect(mcxEnabledIn(db)).toBe(false);
    db = openDb(":memory:"); // afterEach closes it
  });
});

describe("MCX supervised = the switch OR a held MCX row", () => {
  it("off and nothing held: not supervised", () => {
    expect(mcxHeldIn(db)).toBe(false);
    expect(mcxSupervisedIn(db)).toBe(false);
  });
  it("off, but a live MCX row is still open: supervised (switching MCX off never abandons a position)", () => {
    insertMcxRow(db, { mode: "live" });
    expect(mcxHeldIn(db)).toBe(true);
    expect(mcxHeldIn(db, "live")).toBe(true);
    expect(mcxHeldIn(db, "paper")).toBe(false);
    expect(mcxSupervisedIn(db)).toBe(true);
  });
  it("a pending MCX entry counts as held; a closed one does not", () => {
    const id = insertMcxRow(db, { status: "pending", mode: "paper" });
    expect(mcxHeldIn(db, "paper")).toBe(true);
    db.query("UPDATE positions SET status = 'closed' WHERE id = ?").run(id);
    expect(mcxHeldIn(db)).toBe(false);
  });
  it("NSE / NFO rows never count", () => {
    db.query(
      `INSERT INTO positions (symbol, qty, product, status, mode, side, entry_price, sl_price, target_price, sl_pct, target_pct, opened_at, entry_qty, inst_kind, inst_exchange, inst_token)
       VALUES ('NIFTY1!', 75, 'MIS', 'open', 'live', 'LONG', 25000, 24750, 25500, 1, 2, '2026-12-04T04:00:00.000Z', 75, 'FUT', 'NFO', '58875')`,
    ).run();
    expect(mcxHeldIn(db)).toBe(false);
  });
  it("on: supervised with nothing held", () => {
    futuresSettingsRepo.update(db, { mcxEnabled: true });
    expect(mcxSupervisedIn(db)).toBe(true);
  });
});

describe("the trader's MCX offsets (stored; NULL = M2's defaults)", () => {
  it("a fresh DB: the defaults (square-off 40, last entry 70 min before Angel's cut-off; entries from open + 15)", () => {
    expect(mcxEodOffsetsOf(futuresSettingsRepo.get(db))).toEqual({ ...DEFAULT_MCX_EOD_OFFSETS });
    expect(mcxOffsetsIn(db)).toEqual({ ...DEFAULT_MCX_EOD_OFFSETS });
  });
  it("stored values override field by field", () => {
    futuresSettingsRepo.update(db, { mcxSquareOffBeforeCutoffMin: 50, mcxLastEntryBeforeCutoffMin: 90 });
    expect(mcxOffsetsIn(db)).toEqual({ entryStartAfterOpenMin: 15, lastEntryBeforeCutoffMin: 90, squareOffBeforeCutoffMin: 50 });
    futuresSettingsRepo.update(db, { mcxEntryStartAfterOpenMin: 30, mcxSquareOffBeforeCutoffMin: null });
    expect(mcxOffsetsIn(db)).toEqual({ entryStartAfterOpenMin: 30, lastEntryBeforeCutoffMin: 90, squareOffBeforeCutoffMin: 40 });
  });
  it("an unreadable settings row gives the defaults (the square-off path never throws on it)", () => {
    db.close();
    expect(mcxOffsetsIn(db)).toEqual({ ...DEFAULT_MCX_EOD_OFFSETS });
    db = openDb(":memory:");
  });

  describe("PUT /api/futures-settings validation (M2's validateSegmentEod, merged with the stored values)", () => {
    const settings = () => settingsRepo.get(db);
    it("accepts whole minutes inside the bounds", () => {
      const r = parseFuturesSettings({ mcxSquareOffBeforeCutoffMin: 45, mcxLastEntryBeforeCutoffMin: 80, mcxEntryStartAfterOpenMin: 20 }, {}, settings());
      expect(r).toEqual({ partial: { mcxSquareOffBeforeCutoffMin: 45, mcxLastEntryBeforeCutoffMin: 80, mcxEntryStartAfterOpenMin: 20 } });
    });
    it("refuses a square-off closer to Angel's cut-off than the undetected-devolvement floor (30 min + the 60 s margin → 32)", () => {
      const r = parseFuturesSettings({ mcxSquareOffBeforeCutoffMin: 20 }, {}, settings());
      expect("error" in r && r.error).toMatch(/squareOffBeforeCutoffMin must be at least 32/);
    });
    it("refuses a last entry at or after the square-off (merged with the stored square-off)", () => {
      const r = parseFuturesSettings({ mcxLastEntryBeforeCutoffMin: 50 }, { mcxSquareOffBeforeCutoffMin: 60 }, settings());
      expect("error" in r && r.error).toMatch(/lastEntryBeforeCutoffMin \(50\) must be more than squareOffBeforeCutoffMin \(60\)/);
    });
    it("refuses a last entry that would come after the DEFAULT square-off when only it is stored", () => {
      const r = parseFuturesSettings({ mcxLastEntryBeforeCutoffMin: 35 }, {}, settings());
      expect("error" in r && r.error).toMatch(/must be more than squareOffBeforeCutoffMin \(40\)/);
    });
    it("refuses fractions, negatives, hours typed as minutes", () => {
      for (const v of [40.5, -1, 400]) {
        const r = parseFuturesSettings({ mcxSquareOffBeforeCutoffMin: v }, {}, settings());
        expect("error" in r).toBe(true);
      }
      expect("error" in parseFuturesSettings({ mcxEntryStartAfterOpenMin: 121 }, {}, settings())).toBe(true);
    });
    it("null clears a stored offset (back to the default)", () => {
      const r = parseFuturesSettings({ mcxSquareOffBeforeCutoffMin: null }, { mcxSquareOffBeforeCutoffMin: 60 }, settings());
      expect(r).toEqual({ partial: { mcxSquareOffBeforeCutoffMin: null } });
    });
  });
});

describe("the dashboard's MCX day view (MCX M8's mcxView) resolves the times with the TRADER'S offsets", () => {
  it("a stored 60-min square-off offset: 22:40 on 4 Dec (Angel's 23:40); unset: M2's 23:00", async () => {
    const { mcxDayView } = await import("../../src/server/mcxView.ts");
    const { McxCalendar } = await import("../../src/util/mcxCalendar.ts");
    const { nseCalendar } = await import("../../src/util/calendar.ts");
    const cals = { nse: nseCalendar(), mcx: new McxCalendar() };
    expect(mcxDayView("2026-12-04", {}, cals)?.squareOffAt).toBe("23:00");
    expect(mcxDayView("2026-12-04", { mcxSquareOffBeforeCutoffMin: 60 }, cals)?.squareOffAt).toBe("22:40");
  });
});
