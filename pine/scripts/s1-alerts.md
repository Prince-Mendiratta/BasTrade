# s1 (Anjana Reversal Candle): BasTrade alert setup

**Indicator settings on the chart:** *Timing & display → Signal on* = **Candle close**.
The default "Intrabar" fires mid-candle, on breaks that can vanish by the close, so the backtest and
live trading would see different signals.

Create **one alert per signal on each chart**:
- GO LONG (BUY) and GO SHORT (SELL), always;
- EXIT, on charts whose symbol is set to **Long / short / exit**.

The dashboard's **Setup → TradingView webhook** panel gives the same three messages: pick **Anjana
Reversal (s1)** and the signal, then press Copy.

| Field | BUY alert | SELL alert | EXIT alert |
|---|---|---|---|
| Condition | `Anjana Reversal…` → **1a - BUY signal (with SL)** | `Anjana Reversal…` → **1b - SELL signal (with SL)** | `Anjana Reversal…` → **3 - Exit / book profit** |
| Trigger | **Once Per Bar Close** | **Once Per Bar Close** | **Once Per Bar Close** |
| Webhook URL | `https://bastrade.princem.si/webhook` (or copy it from Setup) | same | same |
| Message | the BUY JSON below | the SELL JSON below | the EXIT JSON below |

Don't wire alert 1 (both directions in one alert) or alert 2 (swing touch/break) to the webhook.

**BUY message**
```json
{"secret":"PASTE-YOUR-WEBHOOK-SECRET-HERE","symbol":"{{ticker}}","exchange":"{{exchange}}","price":{{close}},"barTime":"{{time}}","action":"BUY","strategyId":"anjana-rev","firedAt":"{{timenow}}","sl":{{plot("Stop loss")}},"interval":"{{interval}}"}
```

**SELL message**
```json
{"secret":"PASTE-YOUR-WEBHOOK-SECRET-HERE","symbol":"{{ticker}}","exchange":"{{exchange}}","price":{{close}},"barTime":"{{time}}","action":"SELL","strategyId":"anjana-rev","firedAt":"{{timenow}}","sl":{{plot("Stop loss")}},"interval":"{{interval}}"}
```

**EXIT message**
```json
{"secret":"PASTE-YOUR-WEBHOOK-SECRET-HERE","symbol":"{{ticker}}","exchange":"{{exchange}}","price":{{close}},"barTime":"{{time}}","action":"EXIT","strategyId":"anjana-rev","firedAt":"{{timenow}}","reason":{{plot("Exit code")}},"interval":"{{interval}}"}
```

- **`exchange` is used.** A delayed chart sends `NSE_DLY`: BasTrade refuses its BUY / SELL, and still
  acts on its EXIT. On an MCX chart it sends `MCX`, which routes the alert to the `MCX:` symbol.
- **`sl`, `reason` and `interval` are ignored.** They are sent now so that an optional "use the
  indicator's stop-loss" feature can work later without changing the alerts.
- **Keep `"strategyId":"anjana-rev"` on all three alerts.** An EXIT closes only a trade that an alert
  with the same `strategyId` opened.
- **The secret:** replace `PASTE-YOUR-WEBHOOK-SECRET-HERE` with the webhook secret (ask Prince), and
  keep the quote marks. Never put the secret in the Pine code.
- These messages are pinned to the dashboard's copies by `web/tests/alert-templates.test.tsx`. If you
  change one here, change `web/app/lib/alert-templates.ts` too.

## What BasTrade does with these alerts (from the 5 Dec 2026 update)

Each symbol has a **Signals** choice on the Symbols page (Edit):

- **Entry only** (the default; the v2 rules).
  - BUY opens a long and SELL opens a short.
  - The trade closes at its stop-loss, its target or the end of the day.
  - An opposite alert while a trade is open is ignored.
  - An **EXIT is ignored** (`exit_not_enabled`).
- **Long / short / exit** (the v3 rules, decided 3 Dec 2026; `docs/specs/trading-decisions-v3-signals.md`).
  - **EXIT is acted on**: it closes the open long or short.
  - A SELL while long closes the long, then opens a short, and a BUY while short does the reverse. The
    new side opens only after the close is confirmed, and a short needs the symbol's **Short** switch on.
  - The stop at Angel is 30 points from the entry (set per symbol), and there is no target.
  - An EXIT never closes a trade opened on the same or a later candle. So the indicator's "exit on
    opposite signal" and the new signal can fire together on one candle safely.
