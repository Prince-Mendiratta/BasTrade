// MCX M7 Part B — the MCX golden days (src/sim/goldenMcx.ts) are well formed, and each day's exchange
// facts — angel-sim's NSE and MCX sessions and Angel's MCX cut-off, which the days DECLARE — agree with
// the core's calendars (M2) for that date, including the devolvement days the core derives from the sim
// day's own scrip master. The two are written independently, so a calendar bug cannot hide in the sim.
// Plus the runner's PENDING scenarios (reported, never run) and the CLI's MCX days.

import { describe, it, expect } from "bun:test";
import { MCX_DAYS, MCX_SUMMER_DAY, MCX_WINTER_DAY, PENDING_PART_A } from "../../src/sim/goldenMcx.ts";
import { formatReport, runGoldenDay, type SimDay } from "../../src/sim/runner.ts";
import { SimWorld, MCX_SWITCH_STORED } from "../../src/sim/world.ts";
import { McxCalendar, MCX_DEVOLVEMENT_DAY_LIST, devolvementFromMaster, parseMcxHolidayList } from "../../src/util/mcxCalendar.ts";
import { nseCalendar } from "../../src/util/calendar.ts";
import { brokerCutoff } from "../../src/util/segmentTimes.ts";
import { parseSimRunArgs, simRunMain } from "../../scripts/sim-run.ts";

/** The MCX calendar the core runs on that day: the day's MCX_HOLIDAYS + the devolvement days of its master. */
function coreMcxCalendar(day: SimDay): McxCalendar {
  const w = new SimWorld({ date: day.date, start: "09:00", speed: 10, warpSpeed: 10, focus: [], seed: 1, settings: {}, symbols: day.scenarios().flatMap((s) => s.symbols) });
  const rows = w.rows.map((r) => ({ exch_seg: r.exch_seg, instrumenttype: r.instrumenttype ?? "", name: r.name, expiry: r.expiry ?? "" }));
  void w.shutdown();
  const d = devolvementFromMaster(rows, day.date);
  return new McxCalendar({
    extraHolidays: parseMcxHolidayList(day.coreEnv?.MCX_HOLIDAYS).holidays,
    devolvementDays: [...MCX_DEVOLVEMENT_DAY_LIST, ...d.days],
    devolvementKnown: { from: d.knownFrom, until: d.knownUntil },
  });
}

describe("the MCX golden days", () => {
  it("cover M01–M12 and the MCX drills K25–K27, each exactly once, each with a focus window; symbols owned once per day", () => {
    const ids = MCX_DAYS.flatMap((d) => d.scenarios().map((s) => s.id)).sort();
    expect(ids).toEqual(["K25", "K26", "K27", "M01", "M02", "M03", "M04", "M05", "M06", "M07", "M08", "M09", "M10", "M11", "M12"]);
    expect(new Set(MCX_DAYS.map((d) => d.name)).size).toBe(MCX_DAYS.length);
    for (const d of MCX_DAYS) {
      const s = d.scenarios();
      for (const x of s) expect(x.focus.length).toBeGreaterThan(0);
      const syms = s.flatMap((x) => x.symbols.map((y) => y.symbol));
      expect(new Set(syms).size).toBe(syms.length);
    }
  });

  it("each day's declared sessions and Angel's MCX cut-off agree with the core's calendars for its date", () => {
    for (const day of MCX_DAYS) {
      const cal = coreMcxCalendar(day);
      const s = cal.sessions(day.date);
      const declared = day.mcxSession ?? null;
      expect({ day: day.name, mcx: declared }).toEqual({ day: day.name, mcx: s ? { open: s[0]!.open, close: s[s.length - 1]!.close } : null });
      expect({ day: day.name, nse: day.nseSession === null }).toEqual({ day: day.name, nse: !nseCalendar().isTradingDay(day.date) });
      if (declared) {
        // the day's master makes its devolvement status KNOWN (never the early "assumed" cut-off)
        expect({ day: day.name, dev: cal.devolvement(day.date) }).toEqual({ day: day.name, dev: "no" });
        expect({ day: day.name, rms: day.mcxRmsAt }).toEqual({ day: day.name, rms: brokerCutoff("MCX_FUT", day.date, { nse: nseCalendar(), mcx: cal }) ?? undefined });
      }
    }
    // the regimes the days are for
    expect(MCX_WINTER_DAY.mcxRmsAt).toBe("23:40");
    expect(MCX_SUMMER_DAY.mcxRmsAt).toBe("23:15");
  });

  it("until M7 Part A is in, only the scenarios that need no open gate run (M02, M10); the rest are PENDING with the reason", () => {
    const all = MCX_DAYS.flatMap((d) => d.scenarios());
    const runnable = all.filter((s) => s.pending === undefined).map((s) => s.id).sort();
    if (!MCX_SWITCH_STORED) {
      expect(runnable).toEqual(["M02", "M10"]);
      for (const s of all.filter((x) => x.pending !== undefined)) expect(s.pending).toBe(PENDING_PART_A);
    } else {
      // Part A merged: every MCX scenario must have been enabled.
      expect(all.filter((s) => s.pending !== undefined).map((s) => s.id)).toEqual([]);
    }
  });
});

describe("the runner's pending scenarios", () => {
  const pendingDay: SimDay = {
    name: "pending-only",
    date: "2026-12-07",
    settings: {},
    capital: 1,
    scenarios: () => [{ id: "P01", golden: "x", title: "waits", symbols: [], focus: [["10:00", "10:01"]], pending: "pending: a test", run: async () => {} }],
  };

  it("a day whose every selected scenario is pending boots nothing: PASS with a loud NOTHING RAN warning; the report lists PEND lines", async () => {
    const r = await runGoldenDay({ speed: 10, warpSpeed: 10, seed: 1, orderUpdateShape: "nested", day: pendingDay, log: () => {} });
    expect(r.ok).toBe(true);
    expect(r.counts.coreStarts).toBe(0);
    expect(r.scenarios).toEqual([]);
    expect(r.pending).toEqual([{ id: "P01", title: "waits", note: "pending: a test" }]);
    expect(r.warnings.join(" ")).toMatch(/NOTHING RAN/);
    const text = formatReport(r, pendingDay.scenarios());
    expect(text).toMatch(/PEND {2}P01 +waits {2}\(pending: a test\)/);
    expect(text).toMatch(/— PASS ══/);
  });

  it("sim-run knows the MCX days; --list marks the pending scenarios", async () => {
    expect(parseSimRunArgs(["--day", "mcx-winter", "--only", "M02"]).day?.name).toBe("mcx-winter");
    expect(() => parseSimRunArgs(["--day", "mcx-winter", "--only", "S01"])).toThrow(/unknown scenario/);
    const out: string[] = [];
    const code = await simRunMain(["--day", "mcx-winter", "--list"], { runGoldenDay, writeFile: () => {}, out: (l) => out.push(l), err: () => {} });
    expect(code).toBe(0);
    expect(out.find((l) => l.startsWith("M02"))).not.toMatch(/PENDING/);
    if (!MCX_SWITCH_STORED) expect(out.find((l) => l.startsWith("M01"))).toMatch(/PENDING/);
  });
});
