// v2 Batch A (folded-in fix) — the periodic reconciler must skip cleanly without an Angel
// session, and real errors must still surface as errors.
//
// Today (bug): with no session the reconciler calls getOrderBook with an empty bearer; Angel
// answers with a non-JSON / null body and the loop logs `reconciler_loop_error "Failed to
// parse JSON"` every 5 minutes (boot: `null is not an object (evaluating 'envelope.status')`).
//
// Covers:
//   • SmartApiRest turns a non-JSON body / a null envelope into a typed BrokerError (a real,
//     diagnosable error — not a TypeError);
//   • wireApp().reconcileOnce() with no session → "skipped_no_session", ZERO broker calls;
//     with a session → it really calls the broker ("ok");
//   • ReconcilerLoop: consecutive no-session skips → exactly ONE info log, no error, no
//     errors_total bump, no last_reconcile_at; a later success re-arms the note; a real
//     throw is still logged at error level.
//
// HERMETIC: a local Bun.serve mock of the SmartAPI REST surface (never the real Angel URLs).

import { describe, it, expect, beforeAll, afterAll, beforeEach, afterEach } from "bun:test";
import { SmartApiRest, BrokerError } from "../../src/broker/smartApiRest.ts";
import { wireApp } from "../../src/bootstrap.ts";
import { buildResolver } from "../../src/broker/instruments.ts";
import { angelSessionRepo } from "../../src/store/repositories.ts";
import { ReconcilerLoop } from "../../src/execution/reconcilerLoop.ts";
import { Logger, setLogger, getLogger } from "../../src/observability/logger.ts";
import { Metrics, setMetrics, getMetrics } from "../../src/observability/metrics.ts";

function restWith(body: string, status = 200): SmartApiRest {
  return new SmartApiRest({
    baseUrl: "http://mock.invalid",
    apiKey: "k",
    getJwt: () => "",
    fetchImpl: (async () => new Response(body, { status })) as unknown as typeof fetch,
  });
}

describe("SmartApiRest — malformed envelopes are typed BrokerErrors", () => {
  it("non-JSON body → BrokerError INVALID_JSON", async () => {
    const err = await restWith("<html>Invalid Token</html>").post("/x", {}).catch((e: unknown) => e);
    expect(err).toBeInstanceOf(BrokerError);
    expect((err as BrokerError).errorcode).toBe("INVALID_JSON");
  });
  it("JSON null / non-object → BrokerError EMPTY_RESPONSE", async () => {
    for (const body of ["null", "", "42"]) {
      const err = await restWith(body).post("/x", {}).catch((e: unknown) => e);
      expect(err).toBeInstanceOf(BrokerError);
      expect(["EMPTY_RESPONSE", "INVALID_JSON"]).toContain((err as BrokerError).errorcode);
    }
  });
  it("a well-formed status:false envelope is unchanged", async () => {
    const err = await restWith(JSON.stringify({ status: false, message: "Invalid Token", errorcode: "AG8001", data: null }))
      .post("/x", {})
      .catch((e: unknown) => e);
    expect((err as BrokerError).errorcode).toBe("AG8001");
  });
});

describe("wireApp().reconcileOnce — session gate", () => {
  let server: ReturnType<typeof Bun.serve>;
  let hits = 0;
  beforeAll(() => {
    server = Bun.serve({
      port: 0,
      fetch() {
        hits += 1;
        return Response.json({ status: true, message: "SUCCESS", errorcode: "", data: [] });
      },
    });
  });
  afterAll(() => server.stop(true));
  beforeEach(() => {
    hits = 0;
  });

  function wire() {
    return wireApp({
      dbPath: ":memory:",
      auth: { password: "pw", sessionSecret: "s" },
      angel: {
        apiKey: "k",
        clientCode: "C",
        mpin: "1",
        totpSecret: "JBSWY3DPEHPK3PXP",
        restBaseUrl: `http://127.0.0.1:${server.port}`,
        wsUrl: "ws://127.0.0.1:1",
      },
      resolver: buildResolver([]),
    });
  }

  it("no session → skipped_no_session without touching the broker", async () => {
    const w = wire();
    expect(await w.reconcileOnce()).toBe("skipped_no_session");
    expect(hits).toBe(0);
    w.tracer.stop();
    w.db.close();
  });

  it("with a session → really reconciles", async () => {
    const w = wire();
    angelSessionRepo.set(w.db, { jwtToken: "j", feedToken: "f", generatedAt: "x" });
    expect(await w.reconcileOnce()).toBe("ok");
    expect(hits).toBeGreaterThan(0);
    w.tracer.stop();
    w.db.close();
  });
});

describe("ReconcilerLoop — no-session skip is one quiet info note", () => {
  let lines: Record<string, unknown>[];
  let prevLogger: ReturnType<typeof getLogger>;
  let prevMetrics: ReturnType<typeof getMetrics>;
  beforeEach(() => {
    lines = [];
    prevLogger = getLogger();
    prevMetrics = getMetrics();
    setLogger(new Logger({ sink: { write: (s) => lines.push(JSON.parse(s) as Record<string, unknown>) } }));
    setMetrics(new Metrics());
  });
  afterEach(() => {
    setLogger(prevLogger);
    setMetrics(prevMetrics);
  });

  it("logs once per no-session stretch, never as an error, and does not mark reconciled", async () => {
    const outcomes: ("ok" | "skipped_no_session")[] = [
      "skipped_no_session",
      "skipped_no_session",
      "skipped_no_session",
      "ok",
      "skipped_no_session",
    ];
    const loop = new ReconcilerLoop({ reconcileOnce: async () => outcomes.shift()! });
    for (let i = 0; i < 3; i += 1) await loop.runOnce();
    expect(lines.filter((l) => l.event === "reconciler_skipped")).toEqual([
      expect.objectContaining({ level: "info", event: "reconciler_skipped", reason: "no_session" }),
    ]);
    expect(lines.some((l) => l.level === "error")).toBe(false);
    expect(getMetrics().snapshot().errors_total).toBe(0);
    expect(getMetrics().snapshot().last_reconcile_at).toBeNull();

    await loop.runOnce(); // ok
    expect(getMetrics().snapshot().last_reconcile_at).not.toBeNull();
    await loop.runOnce(); // skipped again → a fresh note
    expect(lines.filter((l) => l.event === "reconciler_skipped").length).toBe(2);
  });

  it("a real failure is still logged at error level", async () => {
    const loop = new ReconcilerLoop({
      reconcileOnce: async () => {
        throw new BrokerError("AG8001", "Invalid Token");
      },
    });
    await loop.runOnce();
    const err = lines.find((l) => l.event === "reconciler_loop_error")!;
    expect(err.level).toBe("error");
    expect(err.message).toBe("Invalid Token");
    expect(getMetrics().snapshot().errors_total).toBe(1);
  });
});
