# s1 (Anjana Reversal Candle): BasTrade alert setup

**Indicator settings on the chart:** *Timing & display → Signal on* = **Candle close**.
The default "Intrabar" fires mid-candle, on breaks that can vanish by the close, so the backtest and
live trading would see different signals.

Create **two alerts per chart**: one for BUY, one for SELL.

| Field | BUY alert | SELL alert |
|---|---|---|
| Condition | `Anjana Reversal…` → **1a - BUY signal (with SL)** | `Anjana Reversal…` → **1b - SELL signal (with SL)** |
| Trigger | **Once Per Bar Close** | **Once Per Bar Close** |
| Webhook URL | `https://bastrade.princem.si/webhook` | same |
| Message | the BUY JSON below | the SELL JSON below |

Don't wire alert 2 (swing touch/break) or alert 3 (exit) to the webhook. BasTrade acts only on
entries; it manages exits itself.

**BUY message**
```json
{"secret":"PASTE-YOUR-WEBHOOK-SECRET-HERE","symbol":"{{ticker}}","exchange":"{{exchange}}","price":{{close}},"barTime":"{{time}}","action":"BUY","strategyId":"anjana-rev","firedAt":"{{timenow}}","sl":{{plot("Stop loss")}},"interval":"{{interval}}"}
```

**SELL message**
```json
{"secret":"PASTE-YOUR-WEBHOOK-SECRET-HERE","symbol":"{{ticker}}","exchange":"{{exchange}}","price":{{close}},"barTime":"{{time}}","action":"SELL","strategyId":"anjana-rev","firedAt":"{{timenow}}","sl":{{plot("Stop loss")}},"interval":"{{interval}}"}
```

- `exchange`, `sl` and `interval` are extra fields that BasTrade **ignores today**. They are sent now
  so that MCX routing and an optional "use the indicator's stop-loss" feature can work later without
  changing the alerts.
- The secret is the `WEBHOOK_SECRET` from the server's `.env` (ask Prince). Never put it in the
  Pine code.

## EXIT alert (v3 rules, decided 3 Dec 2026)

BasTrade now also acts on the indicator's **exit** alert. Add a third alert per chart:

| Field | EXIT alert |
|---|---|
| Condition | `Anjana Reversal…` → **3 - Exit / book profit** |
| Trigger | **Once Per Bar Close** |
| Webhook URL | `https://bastrade.princem.si/webhook` |

**EXIT message**
```json
{"secret":"PASTE-YOUR-WEBHOOK-SECRET-HERE","symbol":"{{ticker}}","exchange":"{{exchange}}","price":{{close}},"barTime":"{{time}}","action":"EXIT","strategyId":"anjana-rev","firedAt":"{{timenow}}","reason":{{plot("Exit code")}},"interval":"{{interval}}"}
```

⚠️ **BasTrade does not act on EXIT alerts yet.** Until the v3 build ships, an EXIT alert is rejected.
Set it up only after Prince confirms the v3 build is live. With v3, a SELL signal while long closes
the long and opens a short, and vice versa.
