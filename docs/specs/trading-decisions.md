# Auto-Order System — Trading Decisions

*Pick an option for each (circle/tick it), and fill in any specifics. These choices become the rules the system trades by.*

---

### 1. Are we only doing Intraday and Delivery?

**What this means:** Which kinds of stock trades the system places. *Intraday* = bought and sold the same day (auto-squared-off by close). *Delivery* = held overnight in the demat. *F&O* = options/futures (a different, more complex world).

- **a)** Intraday **and** Delivery *(current plan)*
- **b)** Intraday only
- **c)** Delivery only
- **d)** Also include F&O (options/futures) — *much more complex, would not be in the first version*

**Your choice: ______**

---

### 2. How do we control which symbols to trade?

**What this means:** The system can only act on stocks you allow. This decides the gate — does it trade only from a list you maintain, or anything an indicator signals on?

- **a)** **Approved list only** — it trades *only* stocks on your list; a signal on anything else is ignored *(safest, recommended)*
- **b)** Approved list **with individual on/off switches** — same, but you can pause any single stock without removing it
- **c)** Any stock an indicator signals on — no list, no gate *(maximum reach, least control)*

**Your choice: ______**

---

### 3. How do we decide how much to buy?

**What this means:** When a signal fires, how the system works out the quantity (number of shares).

- **a)** **Fixed shares per stock** — e.g. "RELIANCE = 10 shares" every time *(simplest)*
- **b)** **Fixed rupees per trade** — e.g. "₹20,000 per trade" → it works out the shares from the price
- **c)** **Risk-based** — e.g. "risk ₹500 per trade" → shares worked out from the stop-loss distance
- **d)** **% of total capital per trade** — e.g. "10% of capital per position"

**Your choice: ______**   **Amount/level: ______**

---

### 4. How do we configure the stop-loss?

**What this means:** Every trade gets a protective stop (the price at which it auto-exits to cap the loss). This decides where that price comes from.

- **a)** **Fixed % per stock** — e.g. 2% away from entry
- **b)** **Fixed rupees/points per stock** — e.g. ₹5 away from entry
- **c)** **From the indicator** — the indicator sends a level (swing low/high, ATR-based)
- **d)** **Indicator level if given, otherwise the % fallback** *(most flexible, recommended)*
- **e)** No stop-loss *(not recommended)*

**Your choice: ______**   **Default %: ______**

---

### 5. How do we decide the target?

**What this means:** An optional profit-booking price — where the system auto-exits in profit. (You can also choose to have no fixed target and just let the exit signal / stop-loss handle it.)

- **a)** **No fixed target** — exit only on the indicator's exit signal or the stop-loss *(let winners run)*
- **b)** **Fixed % per stock** — e.g. book profit at +4%
- **c)** **Risk multiple** — e.g. target = 2× the stop-loss distance (a 2:1 reward-to-risk)
- **d)** **From the indicator** — it sends the target level

**Your choice: ______**   **Level: ______**

---

### 6. When does a trade close? *(tick all that should apply)*

**What this means:** The events that cause an open position to be exited.

- **☐ a)** Stop-loss is hit
- **☐ b)** Target is hit *(if a target is set)*
- **☐ c)** The indicator fires an **exit signal**
- **☐ d)** End-of-day auto square-off for intraday positions (~3:20 PM) — *automatic for intraday, can't be turned off*

*(Recommended: a + b + c, with d always applying to intraday.)*

**Your choices: ______**

---

### 7. Are we doing both long and short trades?

**What this means:** *Long* = buy expecting the price to rise. *Short* = sell-first expecting the price to fall, buy back later. Shorting stocks is **intraday-only** (you cannot short a delivery holding) — the system enforces that automatically.

- **a)** **Both long and short**
- **b)** **Long only** *(simplest, safest start)*

**Your choice: ______**

> **v2 update (decided by Prince on 28 Nov 2026; awaiting the trader's sign-off):** the system
> now supports **both** (option a), with these rules:
>
> - A **BUY** alert opens a long. A **SELL** alert opens a short. A SELL **never** closes a long.
>   TradingView still never sends exits: the system closes every trade itself.
> - **One position per stock, either side.** If any trade is open on the stock, a new alert in
>   either direction is ignored.
> - **Shorts are intraday only.** A SELL on a stock set to Delivery is ignored.
> - **Each side is switched on per stock.** Long stays on for existing stocks. **Short starts
>   OFF** and is turned on stock by stock.
> - **Short exits mirror long exits.** The stop-loss sits above the entry price and the target
>   below it. The system buys back at the end of the day.
> - **A stop-loss on either side locks the stock for the rest of the day, for both sides.**
> - Capital check, max open trades, max loss per day, price band and duplicate protection work
>   the same for both sides.
> - **Alerts must come from the indicator's alert conditions** (Condition 3 = BUY, Condition 4 =
>   SELL), **never** from strategy "order fill" alerts. A strategy's "sell" also fires when it
>   closes a long, which would open a short by mistake.

---

### 8. Should we allow more than one trade open per symbol at a time?

**What this means:** If you're already in a position on a stock and another signal fires in the *same* direction — does the system add to it (average / pyramid), or ignore the new signal?

- **a)** **One position per stock at a time** — ignore further same-direction signals until it closes *(simplest, recommended)*
- **b)** **Allow adding up to a limit** — e.g. up to 3 entries in the same stock
- **c)** **Configurable max per stock** — you set the number per stock

**Your choice: ______**   **Max per stock (if b/c): ______**

---

### 9. Should there be a Max Loss Per Day limit?

**What this means:** A circuit-breaker — once the day's losses reach a limit, the system stops opening new trades for the rest of the day (protects against a runaway bad day).

- **a)** **Yes — fixed rupee amount** — e.g. stop for the day after ₹10,000 in losses
- **b)** **Yes — % of capital** — e.g. stop after losing 3% of capital
- **c)** **Yes — max number of losing trades** — e.g. stop after 3 losers
- **d)** **No daily loss limit**

**Your choice: ______**   **Limit: ______**

---

### 10. Is Total Capital configured per day?

**What this means:** How much money the system is allowed to deploy across all positions, and whether that amount is set fresh each morning. This caps total exposure.

- **a)** **Fixed capital limit** — set once (e.g. ₹2,00,000), stays until you change it
- **b)** **Set fresh each morning** — you enter today's amount before trading starts
- **c)** **No capital cap** — exposure is limited only by the per-stock quantities and the max-positions setting
- **d)** **Cap by number of open positions** instead of rupees — e.g. at most 5 positions at once

**Your choice: ______**   **Amount / max positions: ______**

---

*Once these are filled in, the software side turns them into the build. Everything is tested on a paper/practice account before any real money is used.*
