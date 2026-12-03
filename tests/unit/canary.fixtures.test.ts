// T0b / F0 — golden canary fixtures. Every file in tests/fixtures/canary/ is a (redacted)
// capture written by scripts/live-canary.ts. The checked-in `dry-run-*.json` come from the mock;
// once Prince runs the live canary, copy its fixture here (`live-<mode>-<date>.json`) and this
// suite pins it:
//   • it is a well-formed canary capture with nothing secret-looking in it;
//   • re-running the CURRENT mapOrderUpdate over every captured order-update message gives the
//     verdicts recorded at capture time. A change to the order-update parser that alters how a
//     real message is read fails here, so the change is deliberate and reviewed.

import { describe, it, expect } from "bun:test";
import { readdirSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { mapOrderUpdate } from "../../src/broker/orderUpdates.ts";
import { summariseMapOrderUpdate } from "../../src/canary/canary.ts";

const DIR = join(import.meta.dir, "../fixtures/canary");
const files = readdirSync(DIR).filter((f) => f.endsWith(".json"));

describe("canary fixtures", () => {
  it("at least the dry-run fixtures are present", () => {
    expect(files.some((f) => f.startsWith("dry-run-equity"))).toBe(true);
    expect(files.some((f) => f.startsWith("dry-run-nfo"))).toBe(true);
    expect(files.some((f) => f.startsWith("dry-run-mcx"))).toBe(true);
  });

  for (const f of files) {
    describe(f, () => {
      const text = readFileSync(join(DIR, f), "utf8");
      const fx = JSON.parse(text) as {
        kind: string;
        version: number;
        mode: string;
        ordertag: string;
        orderUpdates: { recv_ts_us: number; message: unknown }[];
        observed: { mapOrderUpdateResults: unknown[]; ordertagEchoed: Record<string, boolean> };
        session?: { name: string; istTime: string };
        mcx?: { qtyUnit: string; lotSize: number };
      };

      it("is a v1 canary capture", () => {
        expect(fx.kind).toBe("bastrade-live-canary");
        expect(fx.version).toBe(1);
        expect(["equity", "nfo", "mcx"]).toContain(fx.mode);
        expect(fx.ordertag.length).toBeLessThanOrEqual(20);
        expect(typeof fx.observed.ordertagEchoed.orderBook).toBe("boolean");
      });

      if (fx.mode === "mcx") {
        it("an MCX capture records its session (day / evening) and the quantity unit it ran with", () => {
          expect(["day", "evening"]).toContain(fx.session?.name ?? "");
          expect(["units", "lots"]).toContain(fx.mcx?.qtyUnit ?? "");
          expect(Number.isInteger(fx.mcx?.lotSize)).toBe(true);
        });
      }

      it("contains nothing that looks like a JWT or bearer token", () => {
        expect(text).not.toMatch(/eyJ[A-Za-z0-9_-]{10,}\./);
        expect(text).not.toMatch(/Bearer [A-Za-z0-9]/);
      });

      it("the current mapOrderUpdate reads every captured message as it did at capture time", () => {
        const now = fx.orderUpdates.map((u) => summariseMapOrderUpdate(mapOrderUpdate(u.message)));
        expect(now).toEqual(fx.observed.mapOrderUpdateResults as typeof now);
      });
    });
  }
});
