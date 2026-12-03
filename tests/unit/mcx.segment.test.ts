// MCX M1 — the segment seam (docs/research/2026-12-03-mcx/03-mcx-code-impact.md §3.1, §4 M1).
// Written BEFORE the code.
//
//   • Segment = "NSE_EQ" | "NSE_FUT" | "MCX_FUT"; segmentOf(instrument) agrees with today's
//     kind === "FUT" split for every NSE / BSE / NFO snapshot, and sends anything on MCX to MCX_FUT.
//   • segmentSql (the SQL twin of segmentOf) selects exactly the rows segmentOf assigns.
//   • SegmentProfile for NSE_EQ / NSE_FUT reproduces today's constants BYTE FOR BYTE: the square-off
//     windows (eodTimes.squareOffWindow), SmartAPI's 15:15–15:20 entry block, the futures-only re-arm
//     hold, the F&O DAY lapse (nfoCloseTime) and NFO's SL-L gap cap. Checked against those functions
//     directly, minute by minute — not against copied literals only.
//   • The MCX_FUT profile is defined but not yet swept: MCX M7a wires its square-off window to M2's
//     time model (its DAY lapse stays a null hook for M6), and it is not one of the segments our
//     square-off runs.

import { describe, it, expect } from "bun:test";
import { openDb } from "../../src/store/db.ts";
import { positionsRepo } from "../../src/store/repositories.ts";
import {
  DERIVATIVE_EXCHANGES,
  INST_EXCHANGES,
  SEGMENTS,
  TRADED_EXCHANGES,
  isDerivativeExchange,
  isInstrumentExchange,
  isQtyUnit,
  pointValueOf,
  pointValueSql,
  storedPointValue,
  qtyPerLot,
  qtyUnitOf,
  segmentOf,
  segmentSql,
  type Segment,
} from "../../src/market/segment.ts";
import { DAY_ORDER_SEGMENTS, SQUARE_OFF_SEGMENTS, profileOf, segmentProfile } from "../../src/market/segmentProfile.ts";
import { MARKET_CLOSE } from "../../src/util/calendar.ts";
import {
  DEFAULT_MCX_EOD_OFFSETS,
  SEGMENTS as SEGMENTS_M2,
  dayOrderLapse as segDayOrderLapse,
  inOrderBlock as segInOrderBlock,
  squareOffWindowFor,
} from "../../src/util/segmentTimes.ts";
import { inSmartApiEntryBlock, nfoCloseTime, squareOffWindow } from "../../src/execution/eodTimes.ts";
import { NFO_SL_LIMIT_GAP_MAX_PCT } from "../../src/broker/orderSpec.ts";
import { EXCHANGE_TYPE } from "../../src/broker/feedPlan.ts";

const ist = (hhmm: string, date: string) => new Date(`${date}T${hhmm}:00.000+05:30`);
const hhmmOf = (m: number) => `${String(Math.floor(m / 60)).padStart(2, "0")}:${String(m % 60).padStart(2, "0")}`;
/** Every minute (and the :30 s inside it) of an IST date. */
function instantsOf(date: string): Date[] {
  const out: Date[] = [];
  for (let m = 0; m < 1440; m++) {
    out.push(ist(hhmmOf(m), date));
    out.push(new Date(ist(hhmmOf(m), date).getTime() + 30_000));
  }
  return out;
}
const DATES = ["2026-12-04", "2026-12-07", "2026-12-25", "2027-01-26"];

describe("MCX M1 — Segment and segmentOf", () => {
  it("three segments, in order", () => {
    expect([...SEGMENTS]).toEqual(["NSE_EQ", "NSE_FUT", "MCX_FUT"]);
  });

  it("NSE / BSE equity → NSE_EQ; an NFO contract → NSE_FUT; anything on MCX → MCX_FUT; no instrument → NSE_EQ", () => {
    expect(segmentOf({ kind: "EQ", exchange: "NSE" })).toBe("NSE_EQ");
    expect(segmentOf({ kind: "EQ", exchange: "BSE" })).toBe("NSE_EQ");
    expect(segmentOf({ kind: "FUT", exchange: "NFO" })).toBe("NSE_FUT");
    expect(segmentOf({ exchange: "NFO" })).toBe("NSE_FUT"); // an orphan's NFO key (no kind)
    expect(segmentOf({ kind: "FUT", exchange: "MCX" })).toBe("MCX_FUT");
    expect(segmentOf({ exchange: "MCX" })).toBe("MCX_FUT"); // an MCX broker row's key (no kind)
    expect(segmentOf({ kind: "EQ", exchange: "MCX" })).toBe("MCX_FUT"); // never swept as NSE equity
    expect(segmentOf(null)).toBe("NSE_EQ"); // a legacy row with no snapshot
    expect(segmentOf(undefined)).toBe("NSE_EQ");
    expect(segmentOf({})).toBe("NSE_EQ");
  });

  it("documented: the two IMPOSSIBLE shapes — exchange NFO with kind NULL or 'EQ' — are futures (NSE_FUT), where today's SQL put them in the EQ lane", () => {
    // No writer produces them (insertPending stores kind and exchange from one snapshot); an NFO token is
    // a derivative whatever the kind column says, so it is never swept at the equity time.
    expect(segmentOf({ exchange: "NFO" })).toBe("NSE_FUT");
    expect(segmentOf({ kind: null, exchange: "NFO" })).toBe("NSE_FUT");
    expect(segmentOf({ kind: "EQ", exchange: "NFO" })).toBe("NSE_FUT");
    const db = openDb(":memory:");
    db.exec("CREATE TEMP TABLE seg (id INTEGER PRIMARY KEY, inst_kind TEXT, inst_exchange TEXT)");
    db.exec("INSERT INTO seg VALUES (1, NULL, 'NFO'), (2, 'EQ', 'NFO')");
    expect(db.query<{ id: number }, []>(`SELECT id FROM seg WHERE ${segmentSql("NSE_FUT")} ORDER BY id`).all().map((r) => r.id)).toEqual([1, 2]);
    expect(db.query<{ id: number }, []>(`SELECT id FROM seg WHERE ${segmentSql("NSE_EQ")}`).all()).toEqual([]);
    db.close();
  });

  it("agrees with today's kind === 'FUT' split for every NSE / BSE / NFO snapshot", () => {
    for (const kind of [undefined, "EQ", "FUT"] as const) {
      for (const exchange of ["NSE", "BSE", "NFO"] as const) {
        if (kind === "EQ" && exchange === "NFO") continue; // no such contract
        const today = kind === "FUT" || exchange === "NFO" ? "NSE_FUT" : "NSE_EQ";
        expect(segmentOf({ ...(kind ? { kind } : {}), exchange })).toBe(today);
      }
    }
  });

  it("segmentSql selects exactly the rows segmentOf assigns (every kind × exchange, NULLs included)", () => {
    const db = openDb(":memory:");
    db.exec("CREATE TEMP TABLE seg (id INTEGER PRIMARY KEY, inst_kind TEXT, inst_exchange TEXT)");
    const kinds = [null, "EQ", "FUT", "JUNK"];
    const exchanges = [null, "NSE", "BSE", "NFO", "MCX", "NCO"];
    const rows: { id: number; kind: string | null; exchange: string | null }[] = [];
    let id = 0;
    for (const k of kinds) for (const e of exchanges) rows.push({ id: ++id, kind: k, exchange: e });
    for (const r of rows) db.query("INSERT INTO seg (id, inst_kind, inst_exchange) VALUES (?, ?, ?)").run(r.id, r.kind, r.exchange);
    for (const seg of SEGMENTS) {
      const sql = db.query<{ id: number }, []>(`SELECT id FROM seg WHERE ${segmentSql(seg)} ORDER BY id`).all().map((r) => r.id);
      const ts = rows.filter((r) => segmentOf({ kind: r.kind, exchange: r.exchange }) === seg).map((r) => r.id);
      expect(sql).toEqual(ts);
    }
    // With a table alias, for joins.
    const aliased = db.query<{ id: number }, []>(`SELECT p.id FROM seg p WHERE ${segmentSql("MCX_FUT", "p")} ORDER BY p.id`).all().map((r) => r.id);
    expect(aliased).toEqual(rows.filter((r) => r.exchange === "MCX").map((r) => r.id));
    db.close();
  });
});

describe("MCX M1 — MCX is representable", () => {
  it("MCX is an instrument exchange and a derivative exchange; NSE / BSE are not derivative", () => {
    expect([...INST_EXCHANGES]).toEqual(["NSE", "BSE", "NFO", "MCX"]);
    for (const e of INST_EXCHANGES) expect(isInstrumentExchange(e)).toBe(true);
    expect(isInstrumentExchange("NCO")).toBe(false);
    expect(isInstrumentExchange(undefined)).toBe(false);
    expect([...DERIVATIVE_EXCHANGES]).toEqual(["NFO", "MCX"]);
    expect(isDerivativeExchange("MCX")).toBe(true);
    expect(isDerivativeExchange("NFO")).toBe(true);
    expect(isDerivativeExchange("NSE")).toBe(false);
    expect(isDerivativeExchange("BSE")).toBe(false);
    expect(isDerivativeExchange(null)).toBe(false);
  });

  it("the websocket exchangeType of MCX is 5 (mcx_fo; 02 §2); NSE / NFO / BSE are unchanged", () => {
    expect(EXCHANGE_TYPE).toEqual({ NSE: 1, NFO: 2, BSE: 3, MCX: 5 });
  });

  it("FAIL-SAFE: an MCX snapshot with no usable pointValue AND qtyUnit is UNKNOWN (null) — never 1 (GOLDM's 1 would be 10× too big)", () => {
    expect(pointValueOf({ exchange: "MCX" })).toBeNull(); // nothing stored
    expect(pointValueOf({ exchange: "MCX", qtyUnit: "units" })).toBeNull(); // no point value
    expect(pointValueOf({ exchange: "MCX", pointValue: 0.1 })).toBeNull(); // per WHAT unit? unknown
    expect(pointValueOf({ exchange: "MCX", pointValue: 0, qtyUnit: "units" })).toBeNull();
    expect(pointValueOf({ exchange: "MCX", pointValue: -10, qtyUnit: "units" })).toBeNull();
    expect(pointValueOf({ exchange: "MCX", pointValue: Number.NaN, qtyUnit: "units" })).toBeNull();
    expect(pointValueOf({ exchange: "MCX", pointValue: null, qtyUnit: "units" })).toBeNull(); // marked unusable
    expect(pointValueOf({ exchange: "MCX", pointValue: 0.1, qtyUnit: null })).toBeNull();
    expect(pointValueOf({ exchange: "MCX", pointValue: 0.1, qtyUnit: "units" })).toBe(0.1);
    expect(pointValueOf({ exchange: "MCX", pointValue: 10, qtyUnit: "lots" })).toBe(10);
    expect(qtyUnitOf({ exchange: "MCX" })).toBeNull();
    expect(qtyPerLot({ exchange: "MCX", lotSize: 100 })).toBeNull();
    // NSE / NFO keep NULL → 1 (legacy rows); a stored unusable value is unknown there too.
    expect(pointValueOf({ exchange: "NFO" })).toBe(1);
    expect(pointValueOf({ exchange: "NSE" })).toBe(1);
    expect(pointValueOf({ exchange: "NFO", pointValue: 0 })).toBeNull();
    expect(pointValueOf({ exchange: "NFO", pointValue: null })).toBeNull();
    expect(pointValueOf({ pointValue: null })).toBeNull(); // an OpenPosition marked unusable
    expect(qtyUnitOf({ exchange: "NFO" })).toBe("units");
  });

  it("storedPointValue / pointValueSql (the SQL twin) agree with pointValueOf(the stored snapshot) for every stored combination", () => {
    const db = openDb(":memory:");
    const kinds = ["EQ", "FUT"];
    const exchanges = ["NSE", "BSE", "NFO", "MCX"];
    const pvs = [null, 0.1, 1, 1000, 0, -5];
    const units = [null, "units", "lots", "grams"];
    let n = 0;
    for (const kind of kinds) for (const exchange of exchanges) for (const pv of pvs) for (const unit of units) {
      if (kind === "EQ" && exchange === "NFO") continue;
      db.query(
        `INSERT INTO positions (symbol, qty, product, status, mode, inst_kind, inst_underlying, inst_exchange, inst_token, inst_tradingsymbol, inst_expiry, inst_lot_size, inst_tick_size, inst_point_value, inst_qty_unit)
         VALUES (?, 1, 'MIS', 'pending', 'live', ?, 'U', ?, '1', 'T', '2027-01-05', 1, 0.05, ?, ?)`,
      ).run(`S${++n}`, kind, exchange, pv, unit);
    }
    const rows = db.query<{ id: number; k: string; e: string; v: number | null; u: string | null; sql: number | null }, []>(
      `SELECT id, inst_kind AS k, inst_exchange AS e, inst_point_value AS v, inst_qty_unit AS u, ${pointValueSql()} AS sql FROM positions ORDER BY id`,
    ).all();
    expect(rows.length).toBe(n);
    for (const r of rows) {
      const snap = positionsRepo.getById(db, r.id)!.instrument;
      const ts = pointValueOf(snap);
      expect({ id: r.id, k: r.k, e: r.e, v: r.v, u: r.u, sql: r.sql }).toEqual({ id: r.id, k: r.k, e: r.e, v: r.v, u: r.u, sql: ts });
      expect(storedPointValue({ kind: r.k, exchange: r.e, pointValue: r.v, qtyUnit: r.u })).toBe(ts);
    }
    db.close();
  });

  it("quantity semantics: an absent qtyUnit / pointValue is units / 1 (every NSE and NFO snapshot)", () => {
    expect(pointValueOf(undefined)).toBe(1);
    expect(pointValueOf(null)).toBe(1);
    expect(pointValueOf({})).toBe(1);
    expect(pointValueOf({ pointValue: 0.1 })).toBe(0.1);
    expect(qtyUnitOf(undefined)).toBe("units");
    expect(qtyUnitOf({})).toBe("units");
    expect(qtyUnitOf({ qtyUnit: "lots" })).toBe("lots");
    expect(isQtyUnit("units")).toBe(true);
    expect(isQtyUnit("lots")).toBe(true);
    expect(isQtyUnit("grams")).toBe(false);
    // The broker quantity of ONE lot: lotSize in units, 1 in lots.
    expect(qtyPerLot({ lotSize: 65 })).toBe(65);
    expect(qtyPerLot({ lotSize: 100, qtyUnit: "units" })).toBe(100);
    expect(qtyPerLot({ lotSize: 100, qtyUnit: "lots" })).toBe(1);
  });
});

describe("MCX M1 — NSE profiles reproduce today's constants byte for byte", () => {
  it("SmartAPI's order-entry block [15:15, 15:20): both NSE segments, every minute of several days", () => {
    for (const d of DATES) {
      for (const at of instantsOf(d)) {
        expect(segmentProfile("NSE_EQ").inOrderBlock(at)).toBe(inSmartApiEntryBlock(at));
        expect(segmentProfile("NSE_FUT").inOrderBlock(at)).toBe(inSmartApiEntryBlock(at));
      }
    }
  });

  it("the re-arm hold: futures wait out the block (today's FUT-only rule); equity never holds", () => {
    for (const d of DATES) {
      for (const at of instantsOf(d)) {
        expect(segmentProfile("NSE_FUT").inRearmHold(at)).toBe(inSmartApiEntryBlock(at));
        expect(segmentProfile("NSE_EQ").inRearmHold(at)).toBe(false);
      }
    }
  });

  it("the square-off window is eodTimes.squareOffWindow for every settings shape (EQ ignores expiry day)", () => {
    const shapes = [
      {},
      { squareOffTime: "15:00", futSquareOffTime: "15:10" },
      { squareOffTime: "14:50", futSquareOffTime: "15:05" },
      { squareOffTime: "15:09", futSquareOffTime: "15:14" },
      { squareOffTime: "15:30", futSquareOffTime: "15:20" }, // past the deadlines → clamped
      { squareOffTime: "bad", futSquareOffTime: "25:99" }, // malformed → clamped
    ];
    for (const s of shapes) {
      for (const d of DATES) {
        for (const expiry of [false, true]) {
          expect(segmentProfile("NSE_EQ").squareOffWindow(d, { settings: s, expiryToday: expiry })).toEqual(squareOffWindow("EQ", s));
          expect(segmentProfile("NSE_FUT").squareOffWindow(d, { settings: s, expiryToday: expiry })).toEqual(squareOffWindow("FUT", s, expiry));
        }
      }
    }
    expect(segmentProfile("NSE_EQ").squareOffWindow("2026-12-04", {})).toEqual({ at: "15:00", deadline: "15:10" });
    expect(segmentProfile("NSE_FUT").squareOffWindow("2026-12-04", {})).toEqual({ at: "15:10", deadline: "15:15" });
    // MCX offsets in the input are M7's (the MCX profile); they never move an NSE window.
    expect(segmentProfile("NSE_FUT").squareOffWindow("2026-12-04", { mcx: { ...DEFAULT_MCX_EOD_OFFSETS, squareOffBeforeCutoffMin: 90 } })).toEqual({ at: "15:10", deadline: "15:15" });
  });

  it("DAY orders lapse at the close: F&O at nfoCloseTime (15:30, 15:45 from 7 Dec 2026), cash at 15:30; equity PAPER orders carry no DAY validity", () => {
    for (const d of ["2026-12-04", "2026-12-06", "2026-12-07", "2027-03-01"]) {
      expect(segmentProfile("NSE_FUT").dayOrderLapse(d)).toBe(nfoCloseTime(d));
      expect(segmentProfile("NSE_EQ").dayOrderLapse(d)).toBe(MARKET_CLOSE);
    }
    expect(segmentProfile("NSE_FUT").dayOrderLapse("2026-12-04")).toBe("15:30");
    expect(segmentProfile("NSE_FUT").dayOrderLapse("2026-12-07")).toBe("15:45");
    // The paper book lapses only the futures segments' DAY orders (equity: unchanged since v1).
    expect([...DAY_ORDER_SEGMENTS]).toEqual(["NSE_FUT", "MCX_FUT"]);
  });

  it("agrees with MCX M2's time model (src/util/segmentTimes.ts) on every NSE answer", () => {
    const shapes = [{}, { squareOffTime: "14:50", futSquareOffTime: "15:05" }, { squareOffTime: "15:30", futSquareOffTime: "15:20" }];
    for (const seg of ["NSE_EQ", "NSE_FUT"] as const) {
      for (const d of DATES) {
        expect(segmentProfile(seg).dayOrderLapse(d)).toBe(segDayOrderLapse(seg, d));
        for (const settings of shapes) {
          for (const expiryToday of [false, true]) {
            expect(segmentProfile(seg).squareOffWindow(d, { settings, expiryToday })).toEqual(squareOffWindowFor(seg, d, { settings, expiryToday }));
          }
        }
      }
      for (const at of instantsOf("2026-12-07")) expect(segmentProfile(seg).inOrderBlock(at)).toBe(segInOrderBlock(seg, at));
    }
    // One canonical Segment: segmentTimes re-exports this module's.
    expect(SEGMENTS_M2).toBe(SEGMENTS);
  });

  it("the SL-L limit-gap cap: NFO's 2% (error 16448); equity has none known", () => {
    expect(segmentProfile("NSE_FUT").slLimitGapMaxPct).toBe(NFO_SL_LIMIT_GAP_MAX_PCT);
    expect(segmentProfile("NSE_FUT").slLimitGapMaxPct).toBe(2);
    expect(segmentProfile("NSE_EQ").slLimitGapMaxPct).toBeNull();
  });

  it("identity: exchanges, futures mechanics, the eod_run label and the calendar", () => {
    expect(segmentProfile("NSE_EQ")).toMatchObject({ segment: "NSE_EQ", exchanges: ["NSE", "BSE"], futures: false, eodLabel: "EQ", calendar: "NSE" });
    expect(segmentProfile("NSE_FUT")).toMatchObject({ segment: "NSE_FUT", exchanges: ["NFO"], futures: true, eodLabel: "FUT", calendar: "NSE" });
  });

  it("our square-off runs the NSE segments only, in today's order (EQ, then FUT)", () => {
    expect([...SQUARE_OFF_SEGMENTS]).toEqual(["NSE_EQ", "NSE_FUT"]);
  });

  it("profileOf(instrument) = segmentProfile(segmentOf(instrument))", () => {
    const cases = [null, { kind: "EQ", exchange: "NSE" }, { kind: "FUT", exchange: "NFO" }, { kind: "FUT", exchange: "MCX" }] as const;
    for (const c of cases) expect(profileOf(c)).toBe(segmentProfile(segmentOf(c)));
  });
});

describe("MCX M1 — the MCX_FUT profile is defined but unused (hooks for M2 / M6 / M7)", () => {
  const mcx = segmentProfile("MCX_FUT");

  it("identity: MCX, futures mechanics, its own eod_run label and calendar", () => {
    expect(mcx).toMatchObject({ segment: "MCX_FUT", exchanges: ["MCX"], futures: true, eodLabel: "MCX", calendar: "MCX" });
  });

  it("MCX M7a — the square-off window is wired to M2's squareOffWindowFor (the MCX day's times, the caller's offsets); MCX M6 — the DAY lapse is M2's dayOrderLapse (the MCX close)", () => {
    const tight = { ...DEFAULT_MCX_EOD_OFFSETS, squareOffBeforeCutoffMin: 90 };
    for (const d of DATES) {
      expect(mcx.squareOffWindow(d, {})).toEqual(squareOffWindowFor("MCX_FUT", d, {}));
      expect(mcx.squareOffWindow(d, { mcx: tight })).toEqual(squareOffWindowFor("MCX_FUT", d, { mcx: tight }));
      expect(mcx.dayOrderLapse(d)).toBe(segDayOrderLapse("MCX_FUT", d));
    }
    expect(mcx.squareOffWindow("2026-12-04", {})).toEqual({ at: "23:00", deadline: "23:40" }); // winter, devolvement "no"
    expect(mcx.squareOffWindow("2026-12-04", { mcx: tight })).toEqual({ at: "22:10", deadline: "23:40" });
    expect(mcx.squareOffWindow("2026-12-25", {})).toBeNull(); // Christmas: MCX closed all day
  });

  it("no SmartAPI order block exists for MCX (02 §4; M2's orderBlocks): the NSE 15:15–15:20 block never holds an MCX row", () => {
    for (const at of instantsOf("2026-12-04")) {
      expect(mcx.inOrderBlock(at)).toBe(false);
      expect(mcx.inOrderBlock(at)).toBe(segInOrderBlock("MCX_FUT", at));
      // MCX M7 — the re-arm hold is Angel's MCX cut-off (23:40 on 4 Dec), never NSE's block.
      const hhmm = new Date(at.getTime() + 5.5 * 3600_000).toISOString().slice(11, 16);
      expect(mcx.inRearmHold(at)).toBe(hhmm >= "23:40");
    }
  });

  it("MCX M6 — the SL-L gap cap is MCX_SL_LIMIT_GAP_MAX_PCT (2%, UNVERIFIED); not a segment our LIVE square-off runs (paper only, M6)", () => {
    expect(mcx.slLimitGapMaxPct).toBe(2);
    expect(SQUARE_OFF_SEGMENTS.includes("MCX_FUT" as Segment)).toBe(false);
  });

  it("GATE 1 stays shut: the resolver loads NSE + NFO only", () => {
    expect([...TRADED_EXCHANGES]).toEqual(["NSE", "NFO"]);
  });
});
