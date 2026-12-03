// Wave 2 R4 — Telegram message text (src/notify/format.ts). The words come from the dashboard's
// trader labels (web/app/lib/trader-labels.ts, imported, not copied); everything from the payload is
// HTML-escaped; only a short list of safe detail fields is shown, and anything token-shaped is
// scrubbed. Messages never carry secrets or a raw alert body.

import { describe, it, expect } from "bun:test";
import { escapeHtml, formatAlert, formatSummary, htmlToPlain, isActByHand, subjectOf, shortTrace, dedupeKeyOf, dedupeWindowMs } from "../../src/notify/format.ts";
import { ALERT_LABELS } from "../../src/notify/labels.ts";

describe("escaping", () => {
  it("escapes & < > \" for Telegram's HTML mode", () => {
    expect(escapeHtml(`<b>&"x"</b>`)).toBe("&lt;b&gt;&amp;&quot;x&quot;&lt;/b&gt;");
  });
  it("htmlToPlain strips tags and unescapes", () => {
    expect(htmlToPlain("<b>A &amp; B</b>\n<code>x &lt;y&gt;</code>")).toBe("A & B\nx <y>");
  });
});

describe("ACT BY HAND", () => {
  it("the three 'the system has stopped trying' kinds are ACT BY HAND", () => {
    for (const k of ["squareoff_gave_up", "stop_gap_flatten_exhausted", "exit_reprice_exhausted"]) expect(isActByHand(k)).toBe(true);
  });
  it("so is every urgent label whose action is to act by hand (e.g. no stop re-armed)", () => {
    expect(isActByHand("squareoff_stop_not_rearmed")).toBe(true);
    expect(isActByHand("naked_hold_escalation")).toBe(true);
  });
  it("a warning is not", () => {
    expect(isActByHand("ltp_symbol_stale")).toBe(false);
    expect(isActByHand("no_session")).toBe(false);
    expect(isActByHand("unknown_kind")).toBe(false);
  });
});

describe("formatAlert", () => {
  const at = new Date("2026-12-03T05:40:12.000Z"); // 11:10:12 IST

  it("ACT BY HAND: marker, label (prefix not doubled), subject, meaning, action, code line", () => {
    const f = formatAlert(
      { level: "P1", kind: "squareoff_gave_up", payload: { positionId: 7, attempts: 3 }, at, auditId: 99, traceId: "01JF3K0000000000009X2KQ7ZP" },
      { subject: "RELIANCE · position 7", instance: "prod" },
    );
    expect(f.actByHand).toBe(true);
    const lines = f.html.split("\n");
    expect(lines[0]).toBe("<b>ACT BY HAND</b> · BasTrade P1");
    expect(lines[1]).toBe("<b>Square-off gave up</b>");
    expect(f.html).toContain("RELIANCE · position 7");
    expect(f.html).toContain(escapeHtml(ALERT_LABELS.squareoff_gave_up!.meaning));
    expect(f.html).toContain(`<b>Do this:</b> ${escapeHtml(ALERT_LABELS.squareoff_gave_up!.action!)}`);
    expect(f.html).toContain("<code>squareoff_gave_up · #99 · t:9X2KQ7ZP · 11:10 IST</code>");
  });

  it("a non-production instance is tagged in the first line", () => {
    const f = formatAlert({ level: "P1", kind: "no_session", payload: {}, at }, { subject: "", instance: "dev" });
    expect(f.html.split("\n")[0]).toBe("[dev] <b>URGENT</b> · BasTrade P1");
  });

  it("warn-tone P1s say WARNING; unknown kinds still go out with their raw code", () => {
    expect(formatAlert({ level: "P1", kind: "ltp_symbol_stale", payload: {}, at }, { subject: "TCS", instance: "prod" }).html).toMatch(/^<b>WARNING<\/b>/);
    const u = formatAlert({ level: "P1", kind: "brand_new_kind", payload: {}, at }, { subject: "", instance: "prod" });
    expect(u.html).toContain("<b>brand_new_kind</b>");
  });

  it("shows only safe detail fields, escaped, and scrubs token-shaped values", () => {
    const f = formatAlert(
      {
        level: "P1",
        kind: "calendar_coverage_low",
        payload: {
          daysLeft: 20,
          fix: "add <next year> & restart",
          jwtToken: "eyJhbGciOiJIUzUxMiJ9.eyJzdWIiOiJ4In0.c2lnbmF0dXJl",
          lastError: "token eyJhbGciOiJIUzUxMiJ9.eyJzdWIiOiJ4In0.c2lnbmF0dXJl rejected",
          body: '{"secret":"s3cr3t"}',
        },
        at,
      },
      { subject: "", instance: "prod" },
    );
    expect(f.html).toContain("daysLeft: 20");
    expect(f.html).toContain("fix: add &lt;next year&gt; &amp; restart");
    expect(f.html).not.toContain("eyJhbGci");
    expect(f.html).not.toContain("s3cr3t");
    expect(f.html).not.toContain("jwtToken");
  });

  it("merged (×n) and repeated counts are shown", () => {
    const f = formatAlert({ level: "P1", kind: "ltp_no_ticks", payload: {}, at }, { subject: "", instance: "prod", count: 3, repeated: 4 });
    expect(f.html).toContain("×3");
    expect(f.html).toContain("repeated 4× since the last message");
  });
});

describe("subjects, dedupe keys and windows", () => {
  it("subject: symbol, contract, position (looked up), lane", () => {
    expect(subjectOf({ symbol: "TCS" })).toBe("TCS");
    expect(subjectOf({ symbol: "NIFTY", contract: "NIFTY26DECFUT" })).toBe("NIFTY · NIFTY26DECFUT");
    const lookup = (id: number) => (id === 7 ? { symbol: "RELIANCE", tradingsymbol: null, mode: "paper" } : undefined);
    expect(subjectOf({ positionId: 7 }, lookup)).toBe("RELIANCE · position 7 · paper");
    expect(subjectOf({ positionId: 8 }, lookup)).toBe("position 8");
    expect(subjectOf({ lane: "live", segment: "EQ" })).toBe("live · EQ");
    expect(subjectOf({})).toBe("");
    expect(subjectOf({ symbol: "<x>" })).toBe("<x>"); // escaped by formatAlert, not here
  });
  it("dedupe key = kind + symbol/contract + position/order", () => {
    expect(dedupeKeyOf("ltp_symbol_stale", { symbol: "TCS" })).toBe("ltp_symbol_stale|TCS|");
    expect(dedupeKeyOf("squareoff_gave_up", { symbol: "TCS", positionId: 4 })).toBe("squareoff_gave_up|TCS|4");
    expect(dedupeKeyOf("no_session", {})).toBe("no_session||");
  });
  it("kinds with no symbol / position key on lane, segment, intent or the position ids (R4 review MED-2)", () => {
    const eq = dedupeKeyOf("squareoff_missed", { lane: "live", segment: "EQ", positions: [{ positionId: 4, symbol: "TCS" }] });
    const fut = dedupeKeyOf("squareoff_missed", { lane: "live", segment: "FUT", positions: [{ positionId: 9, symbol: "NIFTY" }] });
    expect(eq).not.toBe(fut);
    expect(dedupeKeyOf("squareoff_error", { lane: "live", segment: "EQ" })).not.toBe(dedupeKeyOf("squareoff_error", { lane: "paper", segment: "EQ" }));
    expect(dedupeKeyOf("duplicate_broker_order_id", { intentId: 1, otherIntentId: 2 })).not.toBe(dedupeKeyOf("duplicate_broker_order_id", { intentId: 5, otherIntentId: 6 }));
    expect(dedupeKeyOf("excess_unknown_resolve_failed", { ordertag: "A1" })).not.toBe(dedupeKeyOf("excess_unknown_resolve_failed", { ordertag: "B2" }));
  });

  it("the day-level kinds key on the IST date of the event (R4 review LOW-1)", () => {
    const d1 = dedupeKeyOf("no_session", {}, new Date("2026-12-03T14:30:00.000Z")); // 20:00 IST
    const d2 = dedupeKeyOf("no_session", {}, new Date("2026-12-04T03:40:00.000Z")); // 09:10 IST next day
    expect(d1).not.toBe(d2);
    expect(d1).toContain("2026-12-03");
  });

  it("a positions list becomes the subject (symbols, lane, segment); the deadline is shown", () => {
    const lookup = (id: number) => (id === 7 ? { symbol: "INFY", tradingsymbol: null, mode: "live" } : undefined);
    expect(subjectOf({ lane: "live", segment: "EQ", positions: [{ positionId: 4, symbol: "TCS" }, { positionId: 5, symbol: "SBIN" }] })).toBe("TCS, SBIN · positions 4, 5 · live · EQ");
    expect(subjectOf({ lane: "live", segment: "EQ", positions: [7, 8] }, lookup)).toBe("INFY, #8 · positions 7, 8 · live · EQ");
    const f = formatAlert({ level: "P1", kind: "squareoff_missed", payload: { lane: "live", segment: "FUT", deadline: "15:15", positions: [{ positionId: 9, symbol: "NIFTY" }] }, at: new Date() }, { subject: subjectOf({ lane: "live", segment: "FUT", positions: [{ positionId: 9, symbol: "NIFTY" }] }), instance: "prod" });
    expect(f.html).toContain("NIFTY · position 9 · live · FUT");
    expect(f.html).toContain("deadline: 15:15");
  });

  it("daily kinds get a long window; others the default", () => {
    expect(dedupeWindowMs("calendar_coverage_low", 600_000)).toBeGreaterThanOrEqual(18 * 3_600_000);
    expect(dedupeWindowMs("no_session", 600_000)).toBeGreaterThanOrEqual(18 * 3_600_000);
    expect(dedupeWindowMs("ltp_symbol_stale", 600_000)).toBe(600_000);
  });
  it("shortTrace keeps the last 8 characters", () => {
    expect(shortTrace("01JF3K0000000000009X2KQ7ZP")).toBe("9X2KQ7ZP");
    expect(shortTrace(null)).toBeNull();
  });
});

describe("formatSummary", () => {
  it("groups by kind (urgent first) with subjects and counts", () => {
    const html = formatSummary(
      [
        { kind: "ltp_symbol_stale", subject: "TCS", count: 1, level: "P1" },
        { kind: "ltp_symbol_stale", subject: "INFY", count: 2, level: "P1" },
        { kind: "order_updates_down", subject: "", count: 1, level: "P1" },
      ],
      { instance: "prod", at: new Date("2026-12-03T05:40:12.000Z") },
    );
    expect(html).toMatch(/4 alerts/);
    const lines = html.split("\n");
    const iUrgent = lines.findIndex((l) => l.includes("Order updates down"));
    const iStale = lines.findIndex((l) => l.includes("Price stale for a symbol"));
    expect(iUrgent).toBeGreaterThan(0);
    expect(iUrgent).toBeLessThan(iStale);
    expect(lines[iStale]).toContain("TCS");
    expect(lines[iStale]).toContain("INFY ×2");
  });
});
