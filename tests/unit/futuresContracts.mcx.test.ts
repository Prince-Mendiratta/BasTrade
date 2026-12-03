// MCX M3b — futuresContracts.ts generalised so the recorder and the canary can name MCX contracts
// (03 §2.4: `FutureContract.exchange: "NFO"`, `exchangeType: 2`, FUTIDX only). Written BEFORE the code.
//
//   • A futures name is a bare NFO underlying ("NIFTY", as today) or an MCX key "MCX:<underlying>".
//   • MCX contracts are exch_seg "MCX" + instrumenttype "FUTCOM" (never the NCO rows sharing the name,
//     never options, never the MCX index future), WebSocket exchangeType 5 (mcx_fo).
//   • Every NFO answer is unchanged: pickIndexFutures / extractFuturesRows with bare names are
//     byte-identical, and a bare name never picks an MCX row.

import { describe, it, expect } from "bun:test";
import {
  FUTURES_EXCHANGE_TYPE,
  extractFuturesRows,
  parseFuturesName,
  pickFutures,
  pickIndexFutures,
} from "../../src/broker/futuresContracts.ts";
import type { ScripMasterRow } from "../../src/broker/instruments.ts";
import { recorderStreams } from "../../src/observability/recorders.ts";
import { recorderConfigFromEnv } from "../../src/config.ts";
import { buildResolver } from "../../src/broker/instruments.ts";
import { openDb } from "../../src/store/db.ts";
import { NFO_ROWS } from "../helpers/nfo.ts";
import { loadMcxExcerpt } from "../helpers/mcx.ts";

const ROWS: ScripMasterRow[] = [...NFO_ROWS, ...(loadMcxExcerpt() as unknown as ScripMasterRow[])];

describe("parseFuturesName", () => {
  it("a bare name is NFO (as today); MCX:<underlying> is MCX", () => {
    expect(parseFuturesName("NIFTY")).toEqual({ exchange: "NFO", underlying: "NIFTY" });
    expect(parseFuturesName("MCX:CRUDEOIL")).toEqual({ exchange: "MCX", underlying: "CRUDEOIL" });
    expect(FUTURES_EXCHANGE_TYPE).toEqual({ NFO: 2, MCX: 5 });
  });
});

describe("pickFutures — MCX", () => {
  it("near + next MCX CRUDEOIL futures: exchange MCX, exchangeType 5, FUTCOM, tick in rupees", () => {
    const got = pickFutures(ROWS, { exchange: "MCX", underlying: "CRUDEOIL", today: "2026-12-03" });
    expect(got).toEqual([
      { exchange: "MCX", exchangeType: 5, token: "576264", tradingsymbol: "CRUDEOIL18DEC26FUT", underlying: "CRUDEOIL", expiry: "2026-12-18", lotSize: 100, tickSize: 1, instrumentType: "FUTCOM" },
      { exchange: "MCX", exchangeType: 5, token: "580377", tradingsymbol: "CRUDEOIL19JAN27FUT", underlying: "CRUDEOIL", expiry: "2027-01-19", lotSize: 100, tickSize: 1, instrumentType: "FUTCOM" },
    ]);
  });

  it("never the NCO contract sharing the name, never an MCX option or the MCX index future", () => {
    const tokens = pickFutures(ROWS, { exchange: "MCX", underlying: "CRUDEOIL", today: "2026-12-03", count: 10 }).map((c) => c.token);
    expect(tokens).not.toContain("135332"); // NCO CRUDEOIL26DECFUT
    expect(tokens).not.toContain("585916"); // MCX OPTFUT
    expect(pickFutures(ROWS, { exchange: "MCX", underlying: "MCXBULLDEX", today: "2026-12-03" })).toEqual([]);
  });

  it("the default exchange is NFO, and NFO answers equal pickIndexFutures'", () => {
    expect(pickFutures(ROWS, { underlying: "NIFTY", today: "2026-11-30" })).toEqual(pickIndexFutures(ROWS, { underlying: "NIFTY", today: "2026-11-30" }));
    expect(pickFutures(ROWS, { underlying: "CRUDEOIL", today: "2026-12-03" })).toEqual([]); // a bare name never picks MCX
    expect(pickIndexFutures(ROWS, { underlying: "MCX:CRUDEOIL", today: "2026-12-03" })).toEqual([]); // unchanged: NFO only
  });
});

describe("extractFuturesRows — MCX keys", () => {
  it("MCX:<underlying> keeps that commodity's MCX FUTCOM rows only; bare names keep NFO FUTIDX as today", () => {
    const kept = extractFuturesRows(ROWS, ["NIFTY", "MCX:CRUDEOIL"]);
    expect(kept.filter((r) => r.exch_seg === "NFO").map((r) => r.token).sort()).toEqual(["54749", "58875", "67118"]);
    expect(kept.filter((r) => r.exch_seg === "MCX").map((r) => r.token).sort()).toEqual(["576264", "580377", "582828"]);
    expect(kept.some((r) => r.exch_seg === "NCO")).toBe(false);
    expect(extractFuturesRows(ROWS, ["CRUDEOIL"])).toEqual([]); // a bare MCX name is NFO: nothing
  });
});

describe("the tick recorder names MCX contracts (RECORDER_FUT_UNDERLYINGS=NIFTY,MCX:CRUDEOIL)", () => {
  it("records near + next MCX futures on exchangeType 5, next to NFO's on 2", () => {
    const cfg = recorderConfigFromEnv({ RECORDER_ENABLED: "1", RECORDER_FUT_UNDERLYINGS: "NIFTY,mcx:crudeoil" });
    const streams = recorderStreams({
      cfg,
      db: openDb(":memory:"),
      resolver: buildResolver([]),
      futuresRows: () => extractFuturesRows(ROWS, cfg.futUnderlyings),
      today: "2026-12-03",
    });
    const keys = streams.map((s) => `${s.exchangeType}:${s.token}`);
    expect(keys).toEqual(["1:99926000", "2:58875", "2:54749", "5:576264", "5:580377"]);
    expect(streams.find((s) => s.token === "576264")!.label).toBe("CRUDEOIL18DEC26FUT");
  });
});
