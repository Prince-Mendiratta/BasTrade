// MCX M5 — the alert contract's `exchange` field and the CONFIG KEY it selects (pure).
// docs/research/2026-12-03-mcx/03-mcx-code-impact.md §3.7.
//
//   • accepted (trimmed, upper-cased): absent / "" / NSE / BSE / MCX, each optionally with TradingView's
//     delayed-data suffix _DL or _DLY (02 §8.2 [M33]); anything else is invalid (webhook 400);
//   • configKey = "MCX:" + symbol for an MCX alert (MCX, MCX_DL, MCX_DLY); the bare symbol otherwise;
//   • no fall-back: a key and an alert agree on "MCX or not" (keyMatchesAlert), or the alert is refused;
//   • a delayed chart is "_DL" as well as "_DLY" (isDelayedExchange: the v3 entry refusal).

import { describe, expect, it } from "bun:test";
import {
  MCX_KEY_PREFIX,
  configKeyOf,
  isMcxAlertExchange,
  isMcxConfigKey,
  keyMatchesAlert,
  parseAlertExchange,
  tickerAllowed,
  symbolExchangeOfKey,
} from "../../src/market/alertExchange.ts";
import { isDelayedExchange } from "../../src/engine/signals.ts";
import { parseExchange, parseSignal } from "../../src/server/webhook.ts";

describe("parseAlertExchange — fail closed on anything TradingView would not send for our segments", () => {
  it("absent, null and the empty string are ABSENT (today's exchange-less alert)", () => {
    for (const raw of [undefined, null, "", "   "]) expect(parseAlertExchange(raw)).toEqual({ kind: "absent" });
  });

  it("NSE / BSE / MCX, with or without _DL / _DLY, are accepted — trimmed and upper-cased", () => {
    const cases: [unknown, string][] = [
      ["NSE", "NSE"],
      ["BSE", "BSE"],
      ["MCX", "MCX"],
      ["NSE_DLY", "NSE_DLY"],
      ["NSE_DL", "NSE_DL"],
      ["BSE_DLY", "BSE_DLY"],
      ["MCX_DLY", "MCX_DLY"],
      ["MCX_DL", "MCX_DL"],
      [" mcx ", "MCX"],
      ["nse_dly", "NSE_DLY"],
    ];
    for (const [raw, value] of cases) expect(parseAlertExchange(raw)).toEqual({ kind: "ok", value });
  });

  it("anything else is INVALID: other exchanges, broker segment names, junk, non-strings", () => {
    for (const raw of ["NFO", "NCO", "CDS", "NSEIX", "CBOT", "COMEX", "MCX_X", "MCXDLY", "MCX:", "NSE MCX", "X".repeat(40), 123, 0, true, {}, []]) {
      expect(parseAlertExchange(raw)).toEqual({ kind: "invalid" });
    }
  });

  it("the webhook's parseExchange is the same parser: the normalised value, or null (absent / invalid)", () => {
    expect(parseExchange(" mcx_dly ")).toBe("MCX_DLY");
    expect(parseExchange("NSE")).toBe("NSE");
    expect(parseExchange("")).toBeNull();
    expect(parseExchange("NFO")).toBeNull();
    expect(parseExchange(42)).toBeNull();
    // parseSignal carries the normalised exchange; the symbol stays the raw ticker.
    const s = parseSignal({ symbol: "CRUDEOIL1!", exchange: "mcx", action: "buy", price: 6000, barTime: "t" }, null);
    expect(s.symbol).toBe("CRUDEOIL1!");
    expect(s.exchange).toBe("MCX");
  });
});

describe("configKeyOf — the symbol row an alert reaches", () => {
  it("an MCX alert (also delayed) is keyed MCX:<ticker>", () => {
    expect(MCX_KEY_PREFIX).toBe("MCX:");
    expect(configKeyOf("CRUDEOIL1!", "MCX")).toBe("MCX:CRUDEOIL1!");
    expect(configKeyOf("GOLDMF2027", "MCX")).toBe("MCX:GOLDMF2027");
    expect(configKeyOf("CRUDEOIL1!", "MCX_DLY")).toBe("MCX:CRUDEOIL1!");
    expect(configKeyOf("CRUDEOIL1!", "MCX_DL")).toBe("MCX:CRUDEOIL1!");
  });

  it("NSE, BSE, delayed NSE and an absent exchange keep the bare symbol: byte-identical to before M5", () => {
    for (const ex of [null, "NSE", "BSE", "NSE_DLY", "NSE_DL", "BSE_DLY"]) {
      expect(configKeyOf("RELIANCE", ex)).toBe("RELIANCE");
      expect(configKeyOf("NIFTY1!", ex)).toBe("NIFTY1!");
      expect(configKeyOf("M_M", ex)).toBe("M_M");
    }
  });

  it("never strips or rewrites: a ticker that already carries a prefix is keyed as given (no guessing)", () => {
    expect(configKeyOf("MCX:CRUDEOIL1!", "MCX")).toBe("MCX:MCX:CRUDEOIL1!");
    expect(configKeyOf("NSE:RELIANCE", "NSE")).toBe("NSE:RELIANCE");
  });
});

describe("no fall-back across exchanges", () => {
  it("isMcxAlertExchange: MCX and its delayed forms only", () => {
    expect(isMcxAlertExchange("MCX")).toBe(true);
    expect(isMcxAlertExchange("MCX_DLY")).toBe(true);
    expect(isMcxAlertExchange("MCX_DL")).toBe(true);
    for (const ex of [null, undefined, "", "NSE", "BSE", "NSE_DLY", "mcx", "MCXX"]) expect(isMcxAlertExchange(ex)).toBe(false);
  });

  it("isMcxConfigKey / symbolExchangeOfKey: an MCX: key IS an MCX symbol; nothing else is", () => {
    expect(isMcxConfigKey("MCX:CRUDEOIL1!")).toBe(true);
    expect(symbolExchangeOfKey("MCX:CRUDEOIL1!")).toBe("MCX");
    for (const k of ["CRUDEOIL1!", "RELIANCE", "NIFTY1!", "mcx:CRUDEOIL1!", "XMCX:A", ""]) {
      expect(isMcxConfigKey(k)).toBe(false);
      expect(symbolExchangeOfKey(k)).toBeUndefined();
    }
  });

  it("keyMatchesAlert: an MCX: key needs an MCX alert, a bare key a non-MCX one", () => {
    expect(keyMatchesAlert(configKeyOf("CRUDEOIL1!", "MCX"), "MCX")).toBe(true);
    expect(keyMatchesAlert("RELIANCE", null)).toBe(true);
    expect(keyMatchesAlert("RELIANCE", "NSE")).toBe(true);
    // A bare alert whose ticker happens to be "MCX:…" would otherwise hit the MCX row: refused.
    expect(keyMatchesAlert("MCX:CRUDEOIL1!", null)).toBe(false);
    expect(keyMatchesAlert("MCX:CRUDEOIL1!", "NSE")).toBe(false);
    // An MCX alert never reaches a bare row (and configKeyOf never produces one).
    expect(keyMatchesAlert("CRUDEOIL1!", "MCX")).toBe(false);
  });
});

describe("tickerAllowed — a ':' only in an MCX alert's ticker (review 3)", () => {
  it("a non-MCX ticker with ':' could spell an MCX key: refused; an MCX one is harmless (MCX:MCX:…)", () => {
    for (const ex of [null, "NSE", "BSE", "NSE_DLY"]) {
      expect(tickerAllowed("MCX:CRUDEOIL1!", ex)).toBe(false);
      expect(tickerAllowed("NSE:RELIANCE", ex)).toBe(false);
      expect(tickerAllowed("RELIANCE", ex)).toBe(true);
      expect(tickerAllowed("NIFTY1!", ex)).toBe(true);
    }
    for (const ex of ["MCX", "MCX_DLY"]) {
      expect(tickerAllowed("CRUDEOIL1!", ex)).toBe(true);
      expect(tickerAllowed("MCX:CRUDEOIL1!", ex)).toBe(true);
    }
  });
});

describe("isDelayedExchange — TradingView marks a delayed chart _DL or _DLY (02 §8.2 [M33])", () => {
  it("both suffixes are delayed, on every exchange", () => {
    for (const ex of ["NSE_DLY", "NSE_DL", "MCX_DLY", "MCX_DL", "BSE_DL", " nse_dl "]) expect(isDelayedExchange(ex)).toBe(true);
  });
  it("a real-time exchange is not", () => {
    for (const ex of ["NSE", "MCX", "BSE", "", null, undefined, 5]) expect(isDelayedExchange(ex)).toBe(false);
  });
});
