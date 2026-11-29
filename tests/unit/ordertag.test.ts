// Wave 2 R1a — the client ordertag (audit 05 §4.2.1), written BEFORE implementation.
//
// Shape: "B" + YYMMDD (IST) + role (E entry / S stop / T target / F flatten / Q square-off)
//        + 6-char base36 id (the position id) + 1-char base36 attempt = 15 alphanumerics,
//        under Angel's 20-char limit. Every physical order gets a unique tag; a re-placed stop
//        bumps the attempt char.

import { describe, it, expect } from "bun:test";
import { ORDERTAG_LENGTH, buildOrdertag, istYYMMDD, parseOrdertag, roleForPurpose } from "../../src/execution/ordertag.ts";

const AT = new Date("2026-11-29T04:30:00.000Z"); // 10:00 IST

describe("buildOrdertag", () => {
  it("matches the audit's shape: B + IST date + role + base36 id + attempt", () => {
    expect(buildOrdertag({ at: AT, role: "E", seq: 12, attempt: 0 })).toBe("B261129E00000C0");
    expect(buildOrdertag({ at: AT, role: "S", seq: 12, attempt: 1 })).toBe("B261129S00000C1");
    expect(buildOrdertag({ at: AT, role: "T", seq: 36 ** 6 - 1, attempt: 35 })).toBe("B261129TZZZZZZZ");
    expect(buildOrdertag({ at: AT, role: "F", seq: 1, attempt: 10 })).toBe("B261129F000001A");
    expect(buildOrdertag({ at: AT, role: "Q", seq: 46655, attempt: 0 })).toBe("B261129Q000ZZZ0");
  });

  it("is always 15 alphanumeric characters (Angel allows ≤ 20)", () => {
    const tag = buildOrdertag({ at: AT, role: "E", seq: 987654, attempt: 3 });
    expect(ORDERTAG_LENGTH).toBe(15);
    expect(tag).toHaveLength(15);
    expect(tag).toMatch(/^[A-Z0-9]{15}$/);
  });

  it("uses the IST trading date, not UTC", () => {
    // 20:00 UTC on the 28th is 01:30 IST on the 29th.
    expect(istYYMMDD(new Date("2026-11-28T20:00:00.000Z"))).toBe("261129");
    expect(istYYMMDD(new Date("2026-11-28T18:29:59.000Z"))).toBe("261128");
    expect(buildOrdertag({ at: new Date("2026-11-28T20:00:00.000Z"), role: "E", seq: 1, attempt: 0 })).toBe(
      "B261129E0000010",
    );
  });

  it("rejects an id or attempt that does not fit (never truncates into a colliding tag)", () => {
    expect(() => buildOrdertag({ at: AT, role: "E", seq: 0, attempt: 0 })).toThrow();
    expect(() => buildOrdertag({ at: AT, role: "E", seq: -1, attempt: 0 })).toThrow();
    expect(() => buildOrdertag({ at: AT, role: "E", seq: 36 ** 6, attempt: 0 })).toThrow();
    expect(() => buildOrdertag({ at: AT, role: "E", seq: 1.5, attempt: 0 })).toThrow();
    expect(() => buildOrdertag({ at: AT, role: "E", seq: 1, attempt: 36 })).toThrow();
    expect(() => buildOrdertag({ at: AT, role: "E", seq: 1, attempt: -1 })).toThrow();
  });
});

describe("parseOrdertag", () => {
  it("round-trips", () => {
    expect(parseOrdertag("B261129S00000C1")).toEqual({ yymmdd: "261129", role: "S", seq: 12, attempt: 1 });
  });

  it("returns null for anything that is not one of our tags (manual orders)", () => {
    for (const t of ["", "B261129X00000C1", "A261129E00000C0", "B261129E00000C", "b261129e00000c0", "MANUAL-1", "B261129E00000C00"]) {
      expect(parseOrdertag(t)).toBeNull();
    }
  });
});

describe("roleForPurpose", () => {
  it("maps each order purpose to its role char", () => {
    expect(roleForPurpose("entry")).toBe("E");
    expect(roleForPurpose("stop")).toBe("S");
    expect(roleForPurpose("target")).toBe("T");
    expect(roleForPurpose("flatten")).toBe("F");
  });
});
