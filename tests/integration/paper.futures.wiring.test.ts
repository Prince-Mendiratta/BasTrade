// Wave 2 F3 — production wiring of the futures paper broker (hermetic: paper lane only; the live
// REST base is a dead port and no session exists, so no Angel URL is ever contacted).
//
//   • supervisorTick lapses paper NFO DAY orders at the F&O close (even with no Angel session);
//   • the wired PaperBroker gets the master's contract facts, so it refuses an NFO order above the
//     freeze quantity exactly as the live adapter does.

import { describe, it, expect } from "bun:test";
import { wireApp } from "../../src/bootstrap.ts";
import { CURRENT_ORDER_POLICY } from "../../src/execution/orderPolicy.ts";
import { paperOrdersRepo } from "../../src/store/repositories.ts";
import { NIFTY_DEC, nfoResolver, refOf } from "../helpers/nfo.ts";
import { futAlert } from "../helpers/futCore.ts";

function wire(clock: { t: number }) {
  return wireApp({
    dbPath: ":memory:",
    auth: { password: "pw", sessionSecret: "s".repeat(32) },
    angel: { apiKey: "k", clientCode: "c", mpin: "1", totpSecret: "JBSWY3DPEHPK3PXP", restBaseUrl: "http://127.0.0.1:9", wsUrl: "ws://127.0.0.1:9" },
    resolver: nfoResolver(),
    now: () => new Date(clock.t),
    inbox: { autoStart: false },
  });
}

const leg = { symbol: "NIFTY1!", qty: 65, product: "NRML" as const, kind: "FUT" as const, positionSide: "LONG" as const, mode: "paper" as const };

describe("F3 paper futures wiring", () => {
  it("supervisorTick lapses an NRML paper stop at 15:30 IST; not before", async () => {
    const clock = { t: Date.parse("2026-12-01T10:00:00.000+05:30") };
    const w = wire(clock);
    const { orderId } = await w.paper.placeOrder({ ...CURRENT_ORDER_POLICY.stop({ ...leg, level: 25_443.1 }), instrument: refOf(NIFTY_DEC) });
    clock.t = Date.parse("2026-12-01T15:29:00.000+05:30");
    await w.supervisorTick();
    expect(paperOrdersRepo.getById(w.db, orderId)!.status).toBe("open");
    clock.t = Date.parse("2026-12-01T15:30:00.000+05:30");
    await w.supervisorTick();
    expect(paperOrdersRepo.getById(w.db, orderId)!.status).toBe("lapsed");
    await w.app.worker.stop(1000);
    w.tracer.stop();
  });

  it("the wired PaperBroker refuses a 28-lot NIFTY ENTRY (above freeze_qty 1801 − 1) from the master's facts", async () => {
    const clock = { t: Date.parse("2026-12-01T10:00:00.000+05:30") };
    const w = wire(clock);
    let code: string | undefined;
    try {
      // An ENTRY (review LOW-7: an exit above the freeze is let through with a P1, never refused).
      await w.paper.placeOrder({ ...CURRENT_ORDER_POLICY.entry({ ...leg, product: "MIS", qty: 28 * 65, quote: () => 25_700 }), instrument: refOf(NIFTY_DEC) });
    } catch (e) {
      code = (e as { errorcode?: string }).errorcode;
    }
    expect(code).toBe("NFO_FREEZE_QTY");
    expect(paperOrdersRepo.listAll(w.db)).toHaveLength(0);
    await w.app.worker.stop(1000);
    w.tracer.stop();
  });
});

describe("F3 review — the exit watchdog is wired into supervisorTick", () => {
  it("a paper FUT LIMIT entry unfilled 31 s after placement is cancelled and closed 'unfilled' by supervisorTick", async () => {
    const clock = { t: Date.parse("2026-12-01T10:00:00.000+05:30") };
    const w = wire(clock);
    const px = new Map<string, number>([["NFO:58875", 25_700]]);
    const src = { getLtp: (l: string) => px.get(l) ?? (() => { throw new Error("no ltp"); })(), onTick: () => () => {} };
    w.live.setLtpSource(src);
    w.paper.setLtpSource(src);
    const intent = futAlert({ paper: true, lots: 1 });
    const { positionId, entryOrderId } = await w.app.orderManager.placeEntry(intent, { capitalCharge: intent.capitalCharge! });
    clock.t += 31_000;
    await w.supervisorTick();
    expect(paperOrdersRepo.getById(w.db, entryOrderId)!.status).toBe("cancelled");
    expect(w.db.query<{ status: string; exit_reason: string }, [number]>("SELECT status, exit_reason FROM positions WHERE id = ?").get(positionId)).toEqual({ status: "closed", exit_reason: "unfilled" });
    await w.app.worker.stop(1000);
    w.tracer.stop();
  });
});
