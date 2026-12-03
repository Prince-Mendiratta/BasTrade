# 09 — MCX commodity futures on Angel SmartAPI: what changes for BasTrade

Research date: 3 Dec 2026 (a Thursday; MCX is in its US-winter timetable, closing at 23:55). Scope: MCX commodity **futures** (not options) through Angel One SmartAPI, for a self-hosted, TradingView-driven, fixed-lots system, **intraday first**. This file is the MCX counterpart of `06-futures.md`. It adds only MCX-specific facts. The NSE cash and NFO rules are in `01-regulation.md`, `06-futures.md` and `README.md`.

All web access used the crawl4ai skill (Bright Data SERP plus the fetch core). Scratch files are in `/tmp/bastrade-research/mcx/`. Source IDs `[M#]` are listed in §14. **UNVERIFIED** marks a claim with no primary source. **CONTRADICTION** marks sources that disagree. **(T)** marks a trading decision that belongs to the trader.

---

## 1. Executive summary (the facts that most change the design come first)

1. **MCX refuses algo MARKET and IOC orders at the exchange.** MCX's CTCL master circular says "Market Orders and IOC orders shall not be allowed to place Algo orders in Commodity Segment" (§11.4.6). It also says "only Limit Order will be allowed" from algo software (§5.8.1.7) [M13]. The exchange "validates orders for Algo user for restriction related to submission of Market price order and Immediate or Cancel orders" [M12 §5.4]. The rule goes back to SEBI's 2016 commodity-algo circular [M20 §11a, §5e]. Angel's docs say all MARKET orders are converted to LIMIT under its MPP, and that "IOC orders are not allowed for commodities segment" [M2]. Angel's MPP for MCX futures is about **1%** (gold 0.5%, crude oil 1%) [M3][M6]. **The NFO design carries over unchanged:** a marketable LIMIT entry, an SL-L stop and a LIMIT target. Do not use SL-M, because at trigger it is a market order.
2. **The trading day is 09:00 to 23:55 today and shifts with US daylight saving.** Non-agri commodities trade **09:00–23:30** during US summer time and **09:00–23:55** during US winter time. The current winter timetable runs **2 Nov 2026 to 12 Mar 2027** (MCX/TRD/550/2026) [M10]. "Select agri" (cotton, cotton oil, kapas) trade 09:00–21:00 and all other agri 09:00–17:00, with no DST shift [M10][M11]. There is no pre-open auction. A 15-minute "special session" before 09:00 allows only cancellation of carried GTD/GTC orders [M12 §1.4]. Expected next switches: **Mon 15 Mar 2027** back to 23:30 and **Mon 8 Nov 2027** to 23:55 (inferred from the US dates [M25]; the MCX circulars are not yet out).
3. **Angel squares off MCX intraday 15 minutes before the close, and 45 minutes before it on any MCX option-devolvement day.** The normal times are **23:15 (summer) and 23:40 (winter)** [M3]. On the day any MCX option devolves into futures, Angel squares off **all** intraday commodity positions 45 minutes early, at **22:45 / 23:10**, "regardless of whether that specific contract is expiring" [M3]. That happens about 4–5 days a month: in Dec 2026 on the 16th, 23rd, 28th, 29th and 31st (from the scrip master's OPTFUT expiries) [M1]. The charge is ₹20 per order (CONTRADICTION: the price list says "same as brokerage … no additional penalty") [M4][M5]. **BasTrade needs a per-day square-off time computed from the option-expiry calendar.**
4. **Quantity semantics are unresolved, and Angel's `lotsize` is not a price multiplier.**
   - In the live scrip master, MCX `lotsize` is the trading unit in its own physical unit: CRUDEOIL **100** (barrels), GOLD **1** (kg), GOLDM **100** (grams), ZINC **5** (tonnes), COPPER **2500** (kg) [M1].
   - The price is quoted per barrel, per 10 g or per kg. So the rupee value of a 1.00 price move per lot (the **point value**) equals `lotsize` for crude, natural gas, silver, copper, nickel, cotton and mentha. It does **not** for GOLD (1 vs 100), GOLDM (100 vs 10), ZINC/ALUMINIUM/LEAD (5 vs 5,000) and their minis (1 vs 1,000) [M1][M17][M22].
   - `freeze_qty` is MCX's maximum order size in the same unit as `lotsize`, with no "+1" as on NFO [M1][M17].
   - The evidence points to quantity = lots × `lotsize`, as on NFO:
     - OpenAlgo passes the quantity through unchanged [M30].
     - The MCX rejection users report is "Quantity is not a multiple of the Lot size" [M29].
     - `freeze_qty` uses the same units.
   - **UNVERIFIED.** Settle it with a zero-risk margin-API probe before any order (§12.3).
5. **Algo trading in mini and micro contracts may be restricted.** MCX requires brokers to be able to "restrict Algo order placement in Mini and Micro contract as defined by the Exchange from time to time" [M13 §11.4.7]. SEBI's 2016 circular told commodity exchanges to allow algos in minis only with caution [M20 §6]. Whether any MCX mini (CRUDEOILM, GOLDM, SILVERM, NATGASMINI…) is restricted for algo orders today is **UNVERIFIED**. That matters, because the minis are the only contracts small enough for 1%/2% fixed-lot risk (§7).
6. **The retail-algo framework applies to MCX in full.** It took effect on 1 Apr 2026 [M14]. It covers:
   - a static IP and a client-specific API key, with no open APIs [M15 §7];
   - the generic Algo ID `99999` for unregistered algos under 10 OPS [M13 §8.2.4];
   - since **25 Nov 2026**, a written **tech-savvy undertaking** collected by the broker, which waives exchange-grievance recourse for losses from the algo's logic. The broker pays ₹5,000 per client if it fails to collect one [M14].
   Angel may need a separate MCX undertaking in addition to the NSE one (`README.md` item 6).
7. **Compulsory-delivery contracts lock up near expiry.**
   - Gold, silver, base metals, cotton and mentha are compulsory-delivery contracts. Their tender period is the **last 3 trading days** including expiry [M16][M17].
   - Angel blocks fresh positions "on Tender day till Expiry date" and liquidates long positions on the first tender day [M3]. Another line of the same policy says contracts are "blocked for trading five days prior to the staggered period" (CONTRADICTION or ambiguity; Angel question 6) [M3].
   - Crude oil and natural gas are **cash-settled** against the NYMEX front-month settlement price [M17].
   - GOLD, GOLDM and SILVER Dec 2026 expire **tomorrow (4 Dec)**, so they are already in tender. The tradable gold mini is GOLDM05JAN27 [M1][M18].
8. **Daily price limits:** non-agri has a 4% operating range (3% for gold and its variants), relaxed to 6% at once, to 9% after a 15-minute cooling-off, then in 3% steps if world prices move further. Agri (cotton, mentha) is 4% + 2% [M12 §3.2][M17]. A marketable LIMIT 0.1–0.5% from LTP is far inside these limits.
9. **Costs are low per rupee of notional, but brokerage dominates on minis.** CTT is 0.01% on non-agri sales, MCX charges ₹2.10 per lakh on each side, stamp duty is 0.002% on buys, plus ₹20 per order [M4][M19]. One round trip costs **≈ ₹184 for 1 CRUDEOIL lot** (1.8 points, 0.023%), **≈ ₹61 for 1 CRUDEOILM lot** (6.1 points, 0.076%) and **≈ ₹265 for 1 GOLDM lot** (26.5 points, 0.021%) (§7).
10. **Commodities move much more than NIFTY within a session.** Using COMEX/NYMEX hourly data as a proxy over MCX hours (Jul 2024–Dec 2026):
    - crude's median daily high–low is **2.8%** (3.8% in the last 12 months);
    - natural gas's is **4.4%**;
    - gold's is **1.6%** [M28].
    NIFTY's is 0.9% (`06-futures.md` §10.7). A 1% stop on crude or gas is inside a normal day's noise. **The SL/target percentages must be set per commodity (T).**
11. **Evening US data drives spikes.** In winter IST the times are:
    - EIA crude inventories: Wednesdays **21:00** (20:00 in summer), moved to Thursday 22:30 in US-holiday weeks [M26];
    - US payrolls: first Friday, **19:00** (18:00 in summer); the next one is **4 Dec 2026** [M27].
12. **Market data:**
    - **WebSocket** `exchangeType` **5 = `mcx_fo`**. Prices are in paise (divide by 100) [M2][M29].
    - **Candles:** `getCandleData` takes `exchange: "MCX"` (30 days per 1-minute request) [M2]. **Expired contracts are not served**, as on NFO [M29].
    - **TradingView:** MCX data is real-time for registered users [M22][M23]. The symbols are `MCX:CRUDEOIL1!` and `MCX:CRUDEOILZ2026`, with `pointvalue` 100 for CRUDEOIL and 10 for GOLDM [M22].
13. **Holidays:**
    - The 2026 calendar has 16 holidays. **Eleven** are morning-closed, evening-open days, on which trading starts at 17:00.
    - The only remaining 2026 holiday is **25 Dec** (fully closed) [M9].
    - **The 2027 calendar is not yet published.** The 2026 list came out on 15 Dec 2025 [M31].

---

## 2. Trading hours (question 1)

### 2.1 Sessions in 2026–27

| Group | Start | Close in US summer (2nd Sun Mar → 1st Sun Nov) | Close in US winter | Client-code modification | Source |
|---|---|---|---|---|---|
| Non-agri (bullion, energy, base metals, indices) | 09:00 | **23:30** | **23:55** | to 23:45 / 23:59 | [M10][M11][M12 §1.1] |
| Select agri: cotton, cotton oil (cotton seed wash oil), kapas | 09:00 | 21:00 | 21:00 | to 21:15 | [M10][M11] |
| All other agri (mentha oil, cardamom, sun oil…) | 09:00 | 17:00 | 17:00 | to 17:15 | [M10][M11]; mentha spec "9.00 a.m. to 5.00 p.m." [M17] |

- **Morning and evening are one continuous session for non-agri.** The "morning 09:00–17:00 / evening 17:00–close" split matters only for holidays [M9].
- **Current timetable:** winter, **Mon 2 Nov 2026 – Fri 12 Mar 2027** inclusive (MCX/TRD/550/2026, 29 Sep 2026) [M10].
- **The last summer timetable** ran from **Mon 9 Mar 2026** (MCX/TRD/068/2026, 9 Feb 2026) [M11].
- **The pattern:** MCX switches on the Monday after the US clock change.

### 2.2 DST switch dates

| US clock change [M25] | MCX effect | Status |
|---|---|---|
| Sun 8 Mar 2026: DST starts | 23:30 close from Mon 9 Mar 2026 | Done [M11] |
| Sun 1 Nov 2026: DST ends | 23:55 close from Mon 2 Nov 2026 | Done [M10] |
| **Sun 14 Mar 2027**: DST starts | 23:30 close expected from **Mon 15 Mar 2027** | The circular ends winter hours on 12 Mar 2027 [M10]; the circular for the new timetable is **not yet issued** |
| **Sun 7 Nov 2027**: DST ends | 23:55 close expected from **Mon 8 Nov 2027** | **Projected** from the pattern |

**Design consequence:** do not derive the close from a timezone library. Store an `mcxSessionCalendar` table of `{from, to, nonAgriClose}` rows taken from MCX circulars. Alert the operator when today falls outside the known range.

### 2.3 Pre-open, special sessions, Muhurat

- **No pre-open auction.** A "Special Session" runs for 15 minutes before the continuous session each day (08:45–09:00). "Only cancellation of pending carry forward GTD/GTC orders will be allowed. New order placement or order modification is not allowed" [M12 §1.4]. Our first order can go at 09:00.
- **No closing auction.** Trading is continuous to the close, then client-code modification runs for 15 minutes (§2.1).
- **Muhurat trading:** Sun 8 Nov 2026, 14:20–15:30 (MCX/TRD/590/2026, per a secondary source) [M31]. MCX may also "extend, advance or reduce trading hours" by notice [M12 §1.3].
- **Extra holidays by circular:** MCX/TRD/017/2026 closed the morning of 15 Jan 2026 for the Maharashtra municipal elections. That day is absent from MCX's own page today [M31][M9].
- BasTrade should trade only on days and hours in its own calendar, and treat any special session as "do not trade" (T).

---

## 3. Holiday calendar (question 2)

Source: the MCX "Trading Holidays" page, as on 2 Dec 2026, which carries circular MCX/TRD/636/2025 of 15 Dec 2025 [M9][M31]. "Open/Closed" refers to the morning session (09:00–17:00) and the evening session (17:00–close).

| # | Holiday | Date (day) | Morning | Evening |
|---|---|---|---|---|
| 1 | New Year Day | 1 Jan 2026 (Thu) | Open | **Closed** |
| — | Maharashtra municipal elections (MCX/TRD/017/2026; not on MCX's page) | 15 Jan 2026 (Thu) | Closed | Open | 
| 2 | Republic Day | 26 Jan 2026 (Mon) | Closed | Closed |
| 3 | Holi | 3 Mar 2026 (Tue) | Closed | Open |
| 4 | Shri Ram Navmi | 26 Mar 2026 (Thu) | Closed | Open |
| 5 | Shri Mahavir Jayanti | 31 Mar 2026 (Tue) | Closed | Open |
| 6 | Good Friday | 3 Apr 2026 (Fri) | Closed | Closed |
| 7 | Dr Ambedkar Jayanti | 14 Apr 2026 (Tue) | Closed | Open |
| 8 | Maharashtra Day | 1 May 2026 (Fri) | Closed | Open |
| 9 | Bakri Id | 28 May 2026 (Thu) | Closed | Open |
| 10 | Moharram | 26 Jun 2026 (Fri) | Closed | Open |
| 11 | Ganesh Chaturthi | 14 Sep 2026 (Mon) | Closed | Open |
| 12 | Mahatma Gandhi Jayanti | 2 Oct 2026 (Fri) | Closed | Closed |
| 13 | Dassera | 20 Oct 2026 (Tue) | Closed | Open |
| 14 | Diwali-Balipratipada | 10 Nov 2026 (Tue) | Closed | Open |
| 15 | Guru Nanak Jayanti | 24 Nov 2026 (Tue) | Closed | Open |
| 16 | **Christmas** | **25 Dec 2026 (Fri)** | **Closed** | **Closed** |

Weekend holidays: Mahashivratri 15 Feb, Id-ul-Fitr 21 Mar, Independence Day 15 Aug, Diwali Laxmi Pujan 8 Nov (Muhurat) [M31].

**Patterns that matter for the code:**
- **Split days are the norm.** Eleven of the 16 holidays are morning-closed, evening-open. The day's first tradable minute is 17:00, and the 09:00 feed-warm and capital confirmation must not assume 09:00.
- **New Year is the reverse.** The morning is open and the evening closed, so an intraday position must be closed by **about 16:45**, not 23:40.
- **MCX and NSE differ.** For example, NSE trades on 1 Jan while MCX closes at 17:00. Keep **separate calendars per exchange**.
- **2027: not published.** MCX normally issues the calendar in mid-December [M31]. Until then BasTrade should refuse MCX entries on any 2027 date not confirmed by the operator (T).

---

## 4. Contracts (question 3)

### 4.1 Specifications of the liquid contracts

Specifications come from MCX's contract-specification PDFs (the versions covering the Dec 2026–Mar 2027 contracts) [M17]. Angel fields come from the live scrip master of 3 Dec 2026 [M1]. **Point value** = ₹ per 1.00 move in the quoted price, per lot = trading unit ÷ quotation unit (TradingView's `pointvalue` agrees for CRUDEOIL and GOLDM [M22]). Angel's `tick_size` is in paise; the column gives rupees.

| Symbol | Trading unit (1 lot) | Quoted per | Tick | ₹/tick/lot | Point value | Angel `lotsize` | Angel `freeze_qty` (= MCX max order) | Max lots per order | Initial margin floor (+1% ELM) |
|---|---|---|---|---|---|---|---|---|---|
| CRUDEOIL | 100 barrels | barrel | ₹1 | 100 | 100 | 100 | 10,000 | 100 | 10% or SPAN |
| CRUDEOILM | 10 barrels | barrel | ₹1 | 10 | 10 | 10 | 10,000 | 1,000 | 10% or SPAN |
| NATURALGAS | 1,250 mmBtu | mmBtu | ₹0.10 | 125 | 1,250 | 1250 | 60,000 | 48 | 10% or SPAN |
| NATGASMINI | 250 mmBtu | mmBtu | ₹0.10 | 25 | 250 | 250 | 60,000 | 240 | 10% or SPAN |
| GOLD | 1 kg | 10 g | ₹1 | 100 | 100 | **1** | 10 | 10 | 6% or SPAN |
| GOLDM | 100 g | 10 g | ₹1 | 10 | 10 | **100** | 10,000 | 100 | 6% or SPAN |
| GOLDPETAL | 1 g | 1 g | ₹1 | 1 | 1 | 1 | 10,000 | 10,000 | not read |
| SILVER | 30 kg | kg | ₹1 | 30 | 30 | 30 | 600 | 20 | 10% or SPAN |
| SILVERM | 5 kg | kg | ₹1 | 5 | 5 | 5 | 600 | 120 | 10% or SPAN |
| SILVERMIC | 1 kg | kg | ₹1 | 1 | 1 | 1 | 600 | 600 | 10% or SPAN |
| COPPER | 2,500 kg | kg | ₹0.05 | 125 | 2,500 | 2500 | 70,000 | 28 | 8% or SPAN |
| ZINC | 5 MT | kg | ₹0.05 | 250 | 5,000 | **5** | 100 | 20 | 10% or SPAN |
| ZINCMINI | 1 MT | kg | ₹0.05 | 50 | 1,000 | **1** | 100 | 100 | 10% or SPAN |
| ALUMINIUM | 5 MT | kg | ₹0.05 | 250 | 5,000 | **5** | 150 | 30 | 8% or SPAN |
| ALUMINI | 1 MT | kg | ₹0.05 | 50 | 1,000 | **1** | 150 | 150 | 8% or SPAN |
| LEAD | 5 MT | kg | ₹0.05 | 250 | 5,000 | **5** | 100 | 20 | not read |
| LEADMINI | 1 MT | kg | ₹0.05 | 50 | 1,000 | **1** | 100 | 100 | not read |
| NICKEL | 250 kg | kg | ₹0.10 | 25 | 250 | 250 | 24,000 | 96 | 10% or SPAN |
| COTTON (was COTTONCNDY) | 25 bales | bale (170 kg) | ₹10 | 250 | 25 | 25 | 1,200 | 48 | 8% or SPAN |
| MENTHAOIL | 360 kg (2 drums) | kg | ₹0.10 | 36 | 360 | 360 | 18,000 | 50 | 12% or SPAN |

**Bold** `lotsize` values are where Angel's `lotsize` ≠ point value. **P&L = (exit − entry) × point value × lots.** Computing (exit − entry) × quantity is wrong for gold, gold mini and every base metal. The scrip master has no multiplier field [M1]. `getPosition` returns `multiplier`, `priceden`, `pricenum`, `genden`, `gennum` and `precision`, but the docs show only an equity sample (`multiplier: -1`) [M2]. Whether they encode the MCX point value is **UNVERIFIED**.

Also live, but not in the list: GOLDTEN (10 g, quoted per 10 g), GOLDGUINEA (8 g), SILVER100 (100 g, quoted per 10 g), STEELREBAR, CARDAMOM, COTTONOIL, SUNOIL, KAPAS, ELECDMBL (electricity), and the index futures MCXBULLDEX and MCXMETLDEX (`FUTIDX`) [M1]. MENTHAOIL is still active, with contracts to May 2027 [M1][M18].

### 4.2 Expiry, settlement and the tender period

| Contract | Last trading day | Settlement | Tender / delivery | Next expiries [M1][M17][M18] |
|---|---|---|---|---|
| CRUDEOIL, CRUDEOILM | Set by the launch calendar, near NYMEX CL expiry (~19th) | **Cash**: DDR = NYMEX CL front-month settlement × last RBI USDINR rate | None | **18 Dec 2026**, 19 Jan, 19 Feb, 19 Mar, 19 Apr, 19 May, 21 Jun 2027 |
| NATURALGAS, NATGASMINI | Launch calendar | **Cash**: DDR = NYMEX NG front-month settlement | None | **28 Dec 2026**, 25 Jan, 23 Feb, 25 Mar, 27 Apr 2027 |
| GOLD (bi-monthly: Feb/Apr/Jun/Aug/Oct/Dec) | **5th** of the month, or the preceding working day | Compulsory delivery; FSP = average of polled spot prices | Staggered tender: **last 3 trading days**, including expiry | **4 Dec 2026** (in tender now), 5 Feb, 5 Apr 2027 |
| GOLDM (monthly) | 5th | Compulsory delivery | Last 3 trading days | **4 Dec 2026** (in tender), **5 Jan 2027**, 5 Feb 2027 |
| GOLDPETAL, GOLDTEN, GOLDGUINEA (monthly) | Last calendar day | Compulsory delivery | Last 3 trading days | 31 Dec 2026, 29 Jan 2027 |
| SILVER (Mar/May/Jul/Sep/Dec) | 5th | Compulsory delivery | Last 3 trading days | **4 Dec 2026** (in tender), 5 Mar 2027 |
| SILVERM (Feb/Apr/Jun/Aug/Nov), SILVERMIC (Feb/Apr/Jun/Aug) | Last calendar day | Compulsory delivery | Last 3 trading days | **26 Feb 2027** (no Dec or Jan contract) |
| COPPER, ZINC, ALUMINIUM, LEAD and minis (monthly) | Last calendar day | Compulsory delivery; FSP = average of the last 3 polled spot prices | Last 3 trading days (cut from 5 days for Jan 2025 and later expiries) [M16] | 31 Dec 2026, 29 Jan 2027 |
| NICKEL (monthly) | **Third Wednesday** | Compulsory delivery | Last 3 trading days | 16 Dec 2026, 20 Jan 2027 |
| COTTON, MENTHAOIL | Last calendar day | Compulsory delivery | Last 3 trading days | 31 Dec 2026 |

- **Tender-period margin:** an extra **8.34%** on all open positions during the last 3 trading days (base metals) [M17]. Precious metals moved from a 5-day to a 3-day tender period for GOLDM from Nov 2025, GOLD from Aug 2026 and SILVER from Sep 2026 [M16].
- **Angel's handling** [M3]:
  - **Tender:** an SMS is sent 2 days before the tender period. Clients "are blocked for take fresh position on Tender day till Expiry date", and "any Long open position will be liquidated on 1st day of the Tender period".
  - **Expiry:** an SMS is sent 2 days before expiry, and short positions are liquidated on expiry day.
  - **Delivery** needs the full contract value in the ledger.
  - **CONTRADICTION or ambiguity:** the same policy says commodity contracts "would be blocked for trading five days prior to the staggered period".
- **Expiry-day trading hours** for the expiring contract are **UNVERIFIED**. The products master says "Trading will be allowed only up to 5:00 p.m. on the date of expiry" for the Gold Ten and Cotton launches [M16]. Whether this applies to every compulsory-delivery contract was not confirmed. It does not matter to us, because Angel blocks those contracts days earlier.

### 4.3 Daily price limits (circuit filters)

| Group | Operating range | First relaxation | Second | Beyond | Source |
|---|---|---|---|---|---|
| Non-agri (crude, gas, metals, silver) | **4%** | to 6%, no cooling-off | to 9% after 15 minutes | +3% steps if world prices move more, with notice | [M12 §3.2.6][M17] |
| Gold and its variants | **3%** | to 6% | to 9% after 15 minutes | +3% steps | [M12][M17] |
| Agri (cotton, cotton oil, kapas, mentha) | 4% | +2% to 6% after 15 minutes | — | — | [M12 §3.2.5][M17] |

- **The base** is the previous day's closing price [M12 §3.2.1].
- **No algo or API order may breach the DPL.** Brokers must check it before release, along with the maximum order size and position limits [M13 §5.8.1.8].

### 4.4 Freeze quantity and maximum order size

- **Quantity cap:** MCX's maximum order size per contract is in §4.1. Angel's `freeze_qty` equals it exactly, in `lotsize` units (CRUDEOIL 10,000 barrels = 100 lots; GOLD 10 kg = 10 lots) [M1][M17].
- **Value cap:** a separate member-level cap applies to order value (₹65 lakh up to ₹6.5 crore depending on the clearing member's deposit) [M12 §5.5]. It is irrelevant at 1–5 mini lots.

---

## 5. Angel SmartAPI for MCX (question 4)

### 5.1 Segment and product codes

| Field | MCX value | Notes | Source |
|---|---|---|---|
| `exchange` | `MCX` ("MCX Commodity") | Same field in placeOrder, getLtpData, getCandleData and margin/v1/batch | [M2] |
| `producttype` | `INTRADAY` (MIS) | "Product available for … Commodities Futures"; time-based square-off at 23:15/23:40 | [M3] |
| `producttype` | `CARRYFORWARD` (NRML) | Documented as "Normal for futures and options"; nothing MCX-specific. That it works for MCX is **UNVERIFIED but very likely** | [M2] |
| `ordertype` | `LIMIT`, `STOPLOSS_LIMIT` | MARKET is converted to LIMIT under MPP (~1%). SL-M is a market order at trigger, which MCX refuses for algos | [M2][M3][M13] |
| `duration` | `DAY` only | "IOC orders are not allowed for commodities segment" | [M2] (re-read 3 Dec 2026) |
| `variety` | `NORMAL`, `STOPLOSS` | ROBO (bracket) is reportedly not supported for MCX (forum topic title, 28 Mar 2025; SECONDARY) | [M29] |

- **Is MCX tradable via SmartAPI for retail? Yes.**
  - Angel is an MCX member (ID 12685) [M6].
  - The docs list `MCX` as an order exchange, and `getProfile` returns an `exchanges` array that includes `"MCX"` once enabled [M2].
- **Activation is a separate step:**
  - Derivative segments need **financial proof** (6 months of bank statements, ITR and so on), unless the account already has holdings, which "will suffice as financial proof".
  - Activation is online with an Aadhaar e-sign and takes **2–3 working days**.
  - Commodity is offered on NSE, MCX and NCDEX [M8].

### 5.2 Scrip master rows for MCX futures

Source: `OpenAPIScripMaster.json`, downloaded 3 Dec 2026 17:27 IST (164,822 rows, of which 18,006 are MCX) [M1].

- **`exch_seg`:** `"MCX"`.
- **`instrumenttype`:**
  - `FUTCOM`: 163 commodity futures rows, 29 underlyings.
  - `FUTIDX`: 6 rows (MCXBULLDEX, MCXMETLDEX).
  - `OPTFUT`: 16,700 options-on-futures rows.
  - `OPTIDX`: 720 rows.
  - `AMXIDX`: 17 MCX index rows, tokens `99920000`–`99920016` (MCXCRUDEX, MCXGOLDEX, MCXSILVDEX, MCXCOPRDEX, MCXBULLDEX, …).
  - `COMDTY`: 400 spot-price reference rows (`GOLDCOM`, `WHEATCOM`…, `freeze_qty 99999999`). **These are not tradable; filter them out.**
- **`symbol`:** `<NAME><DD><MMM><YY>FUT`, for example `CRUDEOIL18DEC26FUT` and `GOLDM05JAN27FUT`.
- **`expiry`:** `DDMMMYYYY` (`18DEC2026`), the same as NFO.
- **`strike`:** `"0.000000"` on MCX futures. **NFO futures use `"-1.000000"`** (`06-futures.md` §2.2). A resolver that keys futures on `strike == -1` will miss MCX.
- **`tick_size`:** in paise (100 = ₹1; 5 = ₹0.05; 1000 = ₹10 for COTTON).
- **`lotsize`:** the trading unit in the commodity's physical unit (barrels, kg, grams, tonnes, mmBtu, bales). This is **not** the rupee point value (§4.1).
- **`freeze_qty`:** MCX's maximum order size, in `lotsize` units, with no "+1" (NFO shows exchange limit + 1).
- **`is_cas_enabled`:** `false` on every MCX row.
- **Several contracts per underlying:** the master lists 3–10 expiries per underlying, out to Mar 2028 for crude. The resolver must pick by date (§12).

### 5.3 Orders: quantity, types and the evening cut-offs

- **Quantity:** probably units = lots × `lotsize`, as on NFO. See §1 item 4 for the evidence: OpenAlgo pass-through [M30], the "not a multiple of the Lot size" error [M29], and `freeze_qty` units [M1]. The docs say only that the margin calculator's `qty` is "the no. of units in a lot" **in the NFO segment** [M2]. **UNVERIFIED for MCX.**
  - For GOLD, GOLDPETAL, SILVERMIC, the mini metals and LEADMINI, `lotsize` is 1, so both readings give the same result.
  - Prove it on CRUDEOILM, where 10 units = 1 lot.
- **Order types for MCX via API:**

| Order type | MCX rule | Angel | Verdict |
|---|---|---|---|
| MARKET | Algo market orders not allowed; exchange validates [M12][M13] | Converted to LIMIT under MPP: "MCX & NSE Commodity Futures ~1%" [M6]; policy table: gold 0.5%, crude 1% [M3] | **Don't rely on it** |
| LIMIT | Allowed; must be inside the DPL [M13 §5.8.1.8] | Supported | **Use**: a marketable LIMIT at LTP ± a small buffer |
| SL-L (`STOPLOSS_LIMIT`) | Allowed; MCX supports Stop Loss order type [M12 §6.2] | Supported | **Use**. Any MCX cap on the trigger–limit gap (like NSE's 2%) is **UNVERIFIED** |
| SL-M (`STOPLOSS_MARKET`) | A market order at trigger, which MCX refuses for algos [M13 §11.4.6] | Enum exists | **Avoid** |
| IOC | Not allowed for algo [M13 §5.8.1.6][M20] | Not allowed for commodities [M2] | Never |

- **The 15:15–15:20 rule:** SmartAPI's "no order entry 15:15–15:20" belongs to NSE cash's closing auction (CAS) [M2]. **MCX has no auction and no such window.** Its real cut-offs are:
  1. Angel's time-based intraday square-off (23:15/23:40, or 22:45/23:10 on devolvement days). After it, "no fresh orders will be accepted in Intraday" and pending intraday orders are cancelled [M3].
  2. The exchange close (23:30/23:55), followed by a modification-only window [M10].
- **AMO:** "All the orders placed after market hours will be treated as AMO orders" [M2]. MCX's 08:45–09:00 special session accepts no new orders [M12]. So an evening order placed after the close reaches MCX at 09:00 at best (**UNVERIFIED** for MCX).

### 5.4 Market data, order updates, margin

- **SmartStream WebSocket 2.0:**
  - `exchangeType` **5 = `mcx_fo`**. The docs list 1–5 [M2]. Forum answers add 7 = `ncx_fo` and 13 = `cde_fo` and confirm `MCX → mcx_fo` [M29].
  - "All prices are in paise … For everything else [not currencies] … divide by 100" [M2].
  - Subscribe the futures token on type 5. The MCX index tokens (`99920000`…) are `AMXIDX` rows; which exchange type serves them is **UNVERIFIED**.
- **Order updates:** `wss://tns.angelone.in/smart-order-update` (3 connections per client code). The payload carries `exchange`, `instrumenttype`, `lotsize` and `expirydate`, with no segment restriction stated [M2]. That MCX orders appear on it is **UNVERIFIED but expected** (canary C4).
- **Margin calculator:** `margin/v1/batch` documents `exchange` values BSE, NSE, NFO, **MCX** and BFO [M2]. It is therefore the safe way to settle quantity semantics and get the margin per lot.
- **Margin size, from the spec floors** (initial margin floor + 1% ELM) [M17]:
  - CRUDEOILM ≥ 11% of ₹79,750 ≈ **₹8,800 per lot**;
  - CRUDEOIL ≈ ₹88,000;
  - GOLDM ≥ 7% of ₹12.7 lakh ≈ ₹89,000.
  - SPAN can be higher, and MCXCCL adds margins in volatile spells. Use the API figure.
- **RMS:** `getRMS` "returns fund, cash and margin information … for equity and commodity segments" [M2]. Angel's ledger nets balances across segments; cash gets first preference, then NFO, currency, **MCX**, then NCDEX [M3]. **The trader's MCX buying power is whatever remains after equity and NFO use.**
- **No extra intraday leverage:** whether MCX INTRADAY needs less margin than CARRYFORWARD is **UNVERIFIED**. Peak-margin rules make the two equal on NFO (`06-futures.md` §5.3). Read both products from `margin/v1/batch`.

### 5.5 Auto square-off and fee

From Angel's Risk Management Policy, intraday square-off table [M3]:

| Case | Angel square-off |
|---|---|
| Normal MCX day | "15 mins before as per standard time": **23:15** (summer) / **23:40** (winter, close 23:55) |
| **MCX option-devolvement day**: any day on which MCX options devolve into futures | **45 minutes before the scheduled close**, for **all** intraday positions in all contracts: **22:45 / 23:10** |
| "Currency & Commodity Agro" | **16:45** "and closure of the market". Whether cotton, cotton oil and kapas, which trade to 21:00, are squared at 16:45 or at 20:45 is **UNVERIFIED** |
| NSE commodity (non-agri) | 23:15 / 23:40; the devolvement rule does not apply to NSE commodity |
| 80% MTM loss | All positions in **all segments** are squared off at once, including CNC/carry-forward holdings [M3] |
| Margin shortfall > ₹1,000 | Derivatives auto square-off, which "will be currently applicable in the Equity and Commodities Derivatives segment" [M3] |

- **Fee:** ₹20 per executed order [M5]. The price list instead says "Auto Square off Charges: Same as brokerage charges. No additional penalty" [M4] (CONTRADICTION in wording; in effect the same ₹20).
- **Option-devolvement days, Dec 2026–Feb 2027**, from the scrip master's `OPTFUT` expiries [M1]:
  - **Dec 2026:** 16 (CRUDEOIL/M options), 23 (COPPER, NATURALGAS/MINI, ZINC), 28 (SILVER/M), 29 (GOLDM), 31 (GOLD).
  - **Jan 2027:** 15, 21, 25, 29.
  - **Feb 2027:** 17, 19, 26.
  - Whether index options (MCXBULLDEX, cash-settled) count as "devolvement" is **UNVERIFIED**; treat them as early days to be safe.

---

## 6. Regulation for algos on MCX (question 5)

| Rule | MCX position | Source |
|---|---|---|
| SEBI retail-algo framework (4 Feb 2025) | Applies. MCX implementation standards MCX/CTCL/235/2025 and SOP MCX/CTCL/364/2025; **in force since 1 Apr 2026** | [M14][M15] |
| Static IP + unique API key, no open APIs, 2FA/OAuth | Mandatory; "Trading Member shall not permit open APIs and allow access only through a unique vendor client specific API key and static IP whitelisted by the broker" | [M15 §7, §14][M13 §10.8] |
| Algo-ID tagging | Under 10 OPS: unregistered client algos run through a predefined API key, Algo ID **`99999`**, 13th digit of the terminal ID = `1`. Above 10 OPS: register the algo and get an exchange Algo ID | [M13 §8.2.3–8.2.4][M15 §4] |
| Tech-savvy self-hosting | Static IP is "only for 'Tech-savvy Retail Investors' who develop their own algos". Broker must take an **undertaking** that waives exchange-grievance recourse for losses from the algo logic. **Immediate effect, 25 Nov 2026**; ₹5,000 per client penalty on the broker (max ₹1 lakh) | [M14] |
| Market and IOC orders from algos | **Not allowed** in the commodity segment; limit orders only | [M13 §5.8.1.6–7, §11.4.6][M12 §5.4][M20 §5e, §11a] |
| Order-level checks before release | DPL, maximum order size, position limits, MPP (a price limit as a pre-set % of LTP), algo identifier, a runaway-loop kill switch | [M13 §5.8.1.8][M20 §11] |
| Mini and micro contracts | Brokers must be able to "restrict Algo order placement in Mini and Micro contract as defined by the Exchange from time to time" | [M13 §11.4.7]; SEBI caution [M20 §6] |
| Exchange OPS cap per CTCL/ATS ID | 120 OPS, with disincentives above. Irrelevant to us | [M13 §5.8.1.10] |
| Order-message surveillance | Since 24–27 Nov 2026 MCX watches order/modify/cancel message ratios and may cut OPS limits intraday | [M21] |
| Market price protection (non-algo) | Exchange default MPP "1% or one tick … whichever is higher"; a partly filled protected market order becomes a resting order at its last traded price | [M12 §6.2] |

- **The market-order rule** is the same pre-emptive rejection as NSE's, sourced to SEBI's 2016 commodity circular, so it predates the 2025 retail framework.
- **MCX-specific items to watch:**
  - the mini/micro restriction;
  - the tech-savvy undertaking (an MCX circular separate from NSE/INSP/77559).
- **No MCX LPP band was found.** The CTCL master refers to "Pre-Trade risk controls – Limit Price Protection" [M13 §row 4], but no band like NSE's ±2% was found (**UNVERIFIED**).

---

## 7. Costs at Angel for MCX futures, 2026 (question 6)

| Charge | Rate | Side | Source |
|---|---|---|---|
| Brokerage | **₹20 per executed order** (commodity futures) | Each order | [M4] |
| CTT | **0.01%** of the traded price × quantity, **non-agri only** (listed agri commodities are exempt) | Sell | [M19][M4] |
| MCX transaction fee | **₹2.10 per lakh (0.0021%)** of turnover, since 1 Oct 2024 | Each side | [M19][M4] |
| SEBI fee | ₹10 per crore | Each side | [M4] |
| Stamp duty | 0.002% | Buy | [M4] |
| GST | 18% on brokerage + transaction + SEBI fees | — | [M4] |
| Auto square-off | ₹20 per order (+GST) | If Angel closes | [M5] |

- **No CTT change in Budget 2026.** STT on equity futures rose from 0.02% to 0.05% from 1 Apr 2026. A secondary source says the Finance Bill 2026 brought "No revision in Commodity Transaction Tax" [M33], and Angel's current price list still shows 0.01% [M4]. The Finance Act text was not fetched.
- **CTT costs much less than STT.** The commodity seller pays a fifth of the futures STT.

**Worked round trips.** Prices are from TradingView's symbol pages, read 3 Dec 2026 about 17:45 IST [M22]: CRUDEOIL1! (Dec 2026) **₹7,975/bbl**; GOLDM1! (Dec 2026) **₹1,26,950 per 10 g**. GOLDM Dec is in tender; Jan 2027 trades close to it.

| Item | CRUDEOIL, 1 lot (₹7,97,500/side) | CRUDEOILM, 1 lot (₹79,750/side) | GOLDM, 1 lot (₹12,69,500/side) |
|---|---|---|---|
| Brokerage (2 × ₹20) | 40.00 | 40.00 | 40.00 |
| CTT 0.01% (sell) | 79.75 | 7.98 | 126.95 |
| MCX 0.0021% × both sides | 33.49 | 3.35 | 53.32 |
| SEBI ₹10/cr × both sides | 1.59 | 0.16 | 2.54 |
| Stamp 0.002% (buy) | 15.95 | 1.60 | 25.39 |
| GST 18% | 13.52 | 7.83 | 17.25 |
| **Total** | **≈ ₹184.31** | **≈ ₹60.91** | **≈ ₹265.45** |
| In price points | 1.84 ₹/bbl (1.8 ticks) | 6.09 ₹/bbl (6.1 ticks) | 26.5 ₹/10 g (26.5 ticks) |
| % of notional | 0.023% | **0.076%** | 0.021% |
| 1% stop per lot | ₹7,975 | ₹798 | ₹12,695 |
| 2% target per lot | ₹15,950 | ₹1,595 | ₹25,390 |

- **Comparison with NIFTY:** a NIFTY lot costs 0.059%, or about ₹992 (`06-futures.md` §3). Large MCX lots are cheaper per rupee because CTT is low.
- **Minis pay more** because the flat ₹40 of brokerage dominates. For CRUDEOILM the round trip is ~7.6% of a 1% stop.
- **For scale, one GOLD (1 kg) lot** has ₹1.27 crore of notional. A 1% stop costs **₹1.27 lakh**, far beyond fixed-lot retail risk. GOLD, SILVER and ZINC/ALUMINIUM/LEAD full lots should be off by default (T).

---

## 8. TradingView (question 7)

- **Symbols:**
  - Continuous: `MCX:CRUDEOIL1!`, `MCX:CRUDEOILM1!`, `MCX:GOLDM1!` (also `2!`).
  - Single contracts: `MCX:CRUDEOILZ2026`, `MCX:CRUDEOILMZ2026`, `MCX:GOLDMZ2026`. The month codes are the usual F/G/H/…/Z, as on NSE [M22].
- **Metadata:**
  - CRUDEOIL: `pointvalue` 100, `pricescale` 1 (₹1 tick), unit "barrel (US)", timezone Asia/Kolkata.
  - GOLDM: `pointvalue` 10, unit "decagram".
  - The CRUDEOIL contract list has expirations 20261218, 20270119, 20270219… matching MCX's calendar [M22][M17].
- **`{{ticker}}` should render the symbol without the exchange prefix** (`CRUDEOIL1!`), and `{{exchange}}` should render `MCX`. That is TradingView's general placeholder behaviour (see `04-testing-strategy.md`, the alert-placeholder notes). An MCX-specific test was **not done (UNVERIFIED)**.
- **Data:** "MCX provides data to our registered users only" [M22]. TradingView announced on 30 Apr 2020 that "All our users now have access to real-time market data on all MCX-listed derivatives" [M23]. Whether a free account still gets **real-time** MCX intraday in Dec 2026 was not re-checked on a chart (**UNVERIFIED**; check that no "D" delayed badge shows).
- **Roll behaviour of `1!`:**
  - TradingView's general rule switches on a volume crossover, N business days before expiry, or at expiry (CONTRADICTION, `06-futures.md` §5.1 [F24]; help article re-read [M24]).
  - On MCX this matters more than on NFO. GOLDM1! still points at the Dec 2026 contract (**GOLDMZ2026**) the day before expiry [M22], while Angel stopped fresh positions in it at the start of its 3-day tender [M3].
  - Backtests on GOLDM1! therefore splice the expiring, illiquid tender days into the series.
- **Recommended signal chart (T):**
  - **Crude and natural gas** (cash-settled, no tender): `MCX:CRUDEOIL1!` or `CRUDEOILM1!` is acceptable. Our roll (§12) happens 1–2 days before expiry, close to TradingView's.
  - **Bullion and base metals:** chart the specific next contract (`MCX:GOLDMF2027`), or an underlying whose roll we control. Treat the band guard as "signal instrument = what the alert chart shows".
  - **The basis between consecutive MCX months** (contango in crude, gold carry) was not measured; check it before relying on `1!` across a roll.

---

## 9. Practical risks (question 8)

### 9.1 Overnight and weekend gaps (relevant only if carry-forward is ever enabled)

Proxy: NYMEX/COMEX front-month futures (CL=F, GC=F, NG=F) on Yahoo's hourly series, 15 Jul 2024 – 2 Dec 2026. "Close" is the price at 23:30 IST and "open" the price at 09:30 IST on the next MCX day. The figures are in USD terms, so the USDINR move is excluded. **Computed by us; SECONDARY data** [M28].

| Proxy | Weeknight \|gap\|: median / p90 / p99 / max | Weekend (Fri→Mon): median / p90 / p99 / max | Notes |
|---|---|---|---|
| Crude (CL) | 0.57% / 1.75% / 5.00% / 15.3% (7→8 Apr 2026) | 0.70% / 3.47% / 6.88% / **25.2%** (6→9 Mar 2026: $92.4 → $115.7) | 61 weeknights and 20 weekends opened more than 1% lower |
| Gold (GC) | 0.35% / 1.29% / 2.83% / 4.59% | 0.45% / 1.60% / 4.08% / 4.83% | |
| Natural gas (NG) | 0.79% / 2.20% / 5.07% / 11.8% | 1.85% / 5.90% / 10.1% / 14.4% | The continuous series includes month-roll jumps, which overstate the gaps |

**Intraday-only removes this risk.** BasTrade is flat by 23:00. The only exposure is a failure in which our square-off and Angel's both miss, which belongs to the R3 watchdog and dead-man alert. The March 2026 crude weekend shows what a carried position can face.

### 9.2 How much commodities move within the MCX session

Same proxy, high–low over the 09:00–23:30 IST window [M28]:

| Proxy | Median | p75 | p90 | p95 | Last 12 months: median / p90 |
|---|---|---|---|---|---|
| Crude | 2.80% | 3.97% | 5.57% | 6.86% | 3.82% / 6.82% |
| Gold | 1.55% | 2.16% | 2.93% | 3.50% | 1.79% / 3.21% |
| Natural gas | 4.39% | 5.73% | 7.52% | 9.25% | 3.99% / 7.11% |

- **NIFTY moves far less:** its daily range is 0.9% median and 1.6% p90 (`06-futures.md` §10.7).
- **The 1%/2% rule must be recalibrated:**
  - On crude and gas, a 1% stop is hit by ordinary noise.
  - On gold, the rule fits roughly as on NIFTY.
  - Points-mode SL/target per symbol, already decided for index futures, fits here (T).

### 9.3 US data in the evening session

| Event | US time | IST, US winter (now to 12 Mar 2027) | IST, US summer | Source |
|---|---|---|---|---|
| EIA Weekly Petroleum Status Report (crude) | Wed 10:30 ET | **Wed 21:00** | Wed 20:00 | [M26] |
| Same report, US-holiday weeks | Thu 12:00 ET | **Thu 22:30** | Thu 21:30 | [M26]: next shifts 21 Jan 2027 (MLK), 18 Feb 2027 (Presidents' Day) |
| US Employment Situation (NFP) | 1st Fri 08:30 ET | **Fri 19:00** | Fri 18:00 | [M27]: **4 Dec 2026**, 8 Jan, 5 Feb, 5 Mar, 2 Apr 2027 |
| EIA natural-gas storage report | Thu 10:30 ET (commonly known) | Thu 21:00 | Thu 20:00 | **UNVERIFIED** (not fetched) |

- **The US/India offset is 10.5 hours in winter and 9.5 in summer.** The IST time of every US event moves by an hour at each DST switch, in the same direction as MCX's close.
- **Suggested filter (T):** no new crude entries from 10 minutes before to 15 minutes after the EIA release; no new entries in any non-agri contract around NFP.

### 9.4 Mini-contract liquidity after 21:00

- **No primary data** on intraday liquidity by hour was found. MCX publishes only daily totals (on 2 Dec 2026: 1.63 crore lots, 71 lakh trades) [M9]. Commentary that 19:30–21:00 IST is the most active window is SECONDARY.
- **Measure it ourselves:** add the near CRUDEOILM, GOLDM and NATGASMINI tokens to the tick recorder and compute spread and depth by half-hour before go-live.

### 9.5 Expiry day and the tender period

- **Cash-settled crude and natural gas** can be traded intraday up to and on expiry day. The DDR is the NYMEX settlement price, which comes after the MCX close in winter (14:30 ET = 01:00 IST), so the final settlement is unknown while MCX trades.
- **Behaviour on expiry day** (thin book, convergence to NYMEX) was not measured. Rolling to the next month **at least 1–2 trading days before expiry** is the conservative choice (T).
- **Compulsory-delivery contracts** (bullion, base metals, cotton, mentha): Angel stops fresh positions at the tender start and liquidates longs on the first tender day [M3]. The resolver must therefore move to the next contract **before the tender period, plus Angel's possible 5-day margin**. Use 8 trading days before expiry to be safe until Angel answers question 6.
- **Option-devolvement days** move Angel's square-off 45 minutes earlier for everything (§5.5).

---

## 10. Historical data (question 9)

| Source | MCX futures 1-minute, live contracts | Expired contracts | Notes | Source |
|---|---|---|---|---|
| Angel `getCandleData`, `exchange: "MCX"` | Yes. Max 30 days per `ONE_MINUTE` request (60 for 3-minute, 100 for 5-minute, 400 for hourly, 2000 for daily) | **No.** "We do not provide historical data of expired F&O contracts as of now" (15 Jan 2024) | MCX history added in Oct 2023 for free. Live contracts include far months (crude to Mar 2028), whose history starts at listing and is thin early on | [M2][M29] |
| Angel MCX index tokens (`AMXIDX` 99920000 MCXCRUDEX, 99920003 MCXGOLDEX…) | Possibly a long continuous series (the iCOMDEX indices roll their futures) | n/a | Whether `getCandleData` serves them, and how far back, is **UNVERIFIED** (canary C6). If it does, it is a rolled crude/gold proxy for backtests | [M1] |
| TradingView export of `MCX:CRUDEOIL1!` | Up to the plan's bar limit (20k intraday bars on Premium ≈ 22 sessions of 900 one-minute bars) | Included in `1!`, unadjusted | MCX sessions run ~14.5–15 hours, so the same bar limit covers fewer days than NSE | `06-futures.md` [F24e] |
| Paid vendors (TrueData, Global Datafeeds…) | Yes | Yes | Not researched | — |

**Recommendation:**
1. Add the near and next CRUDEOILM, GOLDM and NATGASMINI tokens to the **tick and candle recorder** now, so we capture our own expired-contract history.
2. Probe the MCX index tokens for history (canary C6).
3. For crude and natural gas, also keep the NYMEX proxy (CL/NG via TradingView) as a long-history sanity check. Over MCX hours the two series track each other except for USDINR.

---

## 11. What we can and cannot do (self-hosted, static IP, Angel SmartAPI, under 10 OPS)

| # | Action | Verdict | Notes | Source |
|---|---|---|---|---|
| 1 | Trade MCX futures via `exchange=MCX` | **CAN**, after segment activation | Financial proof unless the account has holdings; 2–3 days | [M2][M8] |
| 2 | Fixed lots per symbol | **CAN** | Quantity probably lots × `lotsize`; settle first | [M1][M30] |
| 3 | Compute ₹ P&L as (exit − entry) × quantity | **CANNOT** for gold, gold mini or base metals | Use a per-symbol point-value table | [M1][M17] |
| 4 | MARKET entry | **CANNOT rely on** | MCX refuses algo MARKET orders; Angel converts at ~1% | [M13][M3][M6] |
| 5 | Marketable LIMIT entry | **CAN** | Inside the DPL | [M13] |
| 6 | SL-L stop | **CAN** | Gap cap UNVERIFIED | [M2][M12] |
| 7 | SL-M stop, IOC | **CANNOT** | Market or IOC for algos | [M13][M2] |
| 8 | Trade CRUDEOILM, GOLDM and other minis by algo | **PROBABLY CAN** | MCX may restrict minis for algos; check | [M13 §11.4.7] |
| 9 | Hold INTRADAY past 23:40 (winter) / 23:15 (summer) | **CANNOT** | 22:45/23:10 on option-devolvement days | [M3] |
| 10 | Place a new order at 08:45–09:00 | **CANNOT** | Special session: cancel only | [M12] |
| 11 | Trade on a morning-closed holiday | **CAN, from 17:00** | Eleven such days in 2026 | [M9] |
| 12 | Hold a compulsory-delivery contract into its tender period | **CANNOT (Angel blocks it)** | Longs are liquidated on tender day 1 | [M3] |
| 13 | Hold crude or natural gas to expiry | **CAN** | Cash-settled at DDR; not recommended intraday-first | [M17] |
| 14 | Live MCX ticks | **CAN** | `exchangeType` 5; prices /100 | [M2] |
| 15 | MCX order updates over WebSocket | **PROBABLY CAN** | Not stated per segment | [M2] |
| 16 | 1-minute history of live MCX contracts | **CAN** | 30 days per request | [M2] |
| 17 | History of expired MCX contracts from Angel | **CANNOT** | — | [M29] |
| 18 | Exchange algo registration | **NOT NEEDED** under 10 OPS | Algo ID 99999 | [M13] |
| 19 | Self-host the algo | **CAN**, with the tech-savvy undertaking | MCX/COMP/663/2026 | [M14] |
| 20 | Shorts (v2 shorts) | **CAN** | No short-sale restriction; Angel liquidates shorts on expiry day for delivery contracts | [M3] |

---

## 12. What this means for BasTrade (one page)

### 12.1 Design constraints

1. **Segment model.** MCX is a third exchange with its own calendar, sessions, square-off rule and contract logic. Do not fold it into `NFO`. Add a separate `MCX` path in the resolver, the session clock and the cost model.
2. **Session clock as data, not code.** Store:
   - `mcxSessions`: date ranges with `nonAgriClose` 23:30/23:55 and `selectAgriClose` 21:00;
   - `mcxHolidays`: per-date `{morningOpen, eveningOpen}`;
   - `mcxDevolvementDays`, derived daily from `OPTFUT` expiries in the scrip master.
   - Today's close, Angel's square-off and our own square-off and last-entry times are all computed from these tables. Refuse to trade MCX on a date not covered (2027 is not yet covered).
3. **Contract resolver** `mcxContract(underlying, now)`:
   - Use `exch_seg == "MCX"` and `instrumenttype == "FUTCOM"`, keyed on `name` + `expiry`. Ignore `strike`, which is 0 here and −1 on NFO.
   - **Cash-settled** (CRUDEOIL/M, NATURALGAS/MINI): use the near month until **R = 2 trading days** before expiry (T).
   - **Compulsory-delivery:** move to the next contract **≥ 8 trading days** before expiry (Angel's tender block plus the possible "5 days prior"), until Angel answers question 6 (T).
   - Note that GOLD and SILVER have only bi-monthly or 5-monthly contracts.
4. **Point value per symbol.** Add `pointValue` to the symbol config, validated against the table in §4.1. Use it in the risk gate, P&L, the daily-loss halt and the dashboard. Never use `lotsize` as the multiplier.
5. **Quantity** = lots × `lotsize`, provisionally. Gate MCX live trading on canary C2. Validate against `freeze_qty` (an exact maximum, not +1).
6. **Order policy.** As for NFO:
   - entry: a LIMIT at LTP ± buffer (0.1–0.2%, inside Angel's ~1% MPP and the 3–4% DPL);
   - stop: SL-L with a gap of ~0.5%;
   - target: a resting LIMIT;
   - duration: `DAY`, never IOC;
   - product: `INTRADAY`.
   The change goes only in `src/execution/orderPolicy.ts`.
7. **Risk sizing.**
   - Default to **mini/micro contracts only** (CRUDEOILM, GOLDM, SILVERM/MIC, NATGASMINI, ZINCMINI/ALUMINI/LEADMINI). Lock full lots of GOLD, SILVER and base metals behind an explicit per-symbol override (T).
   - Run the worst-case-loss gate with `pointValue`.
   - Our daily-loss halt must sit far below Angel's 80% MTM trigger, which squares **every segment**, including CNC.
8. **Margin.** Call `margin/v1/batch` (`exchange: "MCX"`) per lot each morning. Show it next to NFO usage, because cash is consumed first by equity, then NFO, then MCX.
9. **Data.** Subscribe on WebSocket type 5. Add the MCX minis to the recorder now. Log quotes in the 23:00–close window to see Angel's square-off behaviour.

### 12.2 Recommended default times (non-agri, intraday; all (T))

| Setting | US winter (now to 12 Mar 2027; close 23:55) | US summer (from 15 Mar 2027; close 23:30) | Why |
|---|---|---|---|
| First entry | 09:15 | 09:15 | The book is thin in the first minutes, and the special session accepts no orders before 09:00 |
| On morning-closed holidays | 17:15 | 17:15 | Trading starts at 17:00 |
| **Last new entry** | **22:30** | **22:05** | Leaves 30 minutes before our square-off |
| **Our square-off** | **23:00** | **22:35** | 10 minutes before Angel's **earliest** square-off (option-devolvement day: 23:10 / 22:45). One time every day is simpler than a per-day rule |
| Per-day variant on non-devolvement days (optional) | 23:25 | 23:00 | 15 minutes before Angel's normal 23:40 / 23:15 |
| 1 Jan-type days (evening closed) | 16:30 square-off, 16:00 last entry | — | Session ends at 17:00 |
| Event blackout | EIA Wed 20:50–21:15 (crude); NFP Fri 18:50–19:15 | EIA Wed 19:50–20:15; NFP Fri 17:50–18:15 | §9.3 |
| Agri (cotton, mentha) | Out of v1 scope | — | Thin; Angel's 16:45 square-off unclear for cotton |

### 12.3 Canary checks before MCX goes live (each costs ₹0 or one tiny lot)

| # | Check | Expected result |
|---|---|---|
| C1 | `getProfile` → `exchanges` contains `"MCX"`; `getRMS` shows commodity headroom | Segment active |
| C2 | `margin/v1/batch`, `exchange: MCX`, CRUDEOILM token, `INTRADAY`, **qty = 10**, then **qty = 1** | If qty = 10 returns about one lot's margin (~₹9k), quantity is in units. If qty = 1 does, it is in lots, and `freeze_qty` semantics need rethinking. Repeat with `CARRYFORWARD` |
| C3 | Place a LIMIT BUY on 1 lot of CRUDEOILM at LTP − 3% (inside the 4% DPL, will not fill), then cancel | Accepted (no mini/micro algo block, no LPP rejection) |
| C4 | During C3, the order-update WebSocket emits events for the MCX order | Same event shape as NFO |
| C5 | Place a STOPLOSS_LIMIT SELL far below the market (trigger −3%, limit −3.5%), then cancel | Accepted, so stops can rest |
| C6 | `getCandleData` MCX `ONE_MINUTE` for the CRUDEOIL near token and for index token `99920000` | How far back each goes |
| C7 | WebSocket type 5, CRUDEOILM token: LTP/100 matches TradingView `MCX:CRUDEOILM1!` | Feed and scaling correct |
| C8 | After a real 1-lot fill: `getPosition` fields `multiplier`, `priceden`, `pricenum`, `genden`, `gennum`, `lotsize` for the MCX row | Does Angel expose the point value? |

### 12.4 Open questions for Angel support

1. **Quantity for MCX `placeOrder`.** Is it units (lots × scrip-master `lotsize`) or lots? Give an example for CRUDEOILM and GOLDM.
2. **Algo restriction on minis.** Under MCX/CTCL/256/2026 §11.4.7, are any MCX mini or micro contracts currently blocked or restricted for API (Algo ID 99999) orders?
3. **MARKET orders on MCX via SmartAPI.** Are they converted under MPP (which %: 1% for all futures, or 0.5% for gold) or rejected? Is STOPLOSS_MARKET accepted for MCX?
4. **The MCX tech-savvy undertaking** (MCX/COMP/663/2026, 25 Nov 2026). Do we need to sign one for MCX separately from the NSE undertaking? Is anything else needed to enable MCX on an existing static-IP API key?
5. **Square-off times.** Confirm 23:15/23:40 on normal days and 45 minutes before the close on option-devolvement days:
   - Which days count (index options too)?
   - Is there a published calendar?
   - What time applies to cotton, cotton oil and kapas (16:45 or 20:45)?
6. **Tender/expiry blocks.** For compulsory-delivery contracts, from which day exactly is a fresh INTRADAY position blocked: the first tender day, or five days before the staggered period? Does the block apply to INTRADAY too, or only to CARRYFORWARD?
7. **MCX intraday margin.** Is INTRADAY margin on MCX futures the same as CARRYFORWARD (SPAN + ELM)? Does Angel add margin above the exchange's?
8. **`getPosition` multipliers.** Do `multiplier`, `priceden`, `pricenum`, `genden` and `gennum` give the MCX point value (e.g. GOLD = 100 per lot)?
9. **Order-update WebSocket and postback.** Do they cover MCX orders?
10. **Expired MCX contracts.** Is `getCandleData` available for them? Do the MCX index tokens (`999200xx`) return history?
11. **Auto square-off fee.** Is it ₹20 per order or "same as brokerage"?
12. **AMO for MCX.** Can a LIMIT or STOPLOSS_LIMIT be placed as an AMO after 23:55? When is it released (09:00)?

---

## 13. UNVERIFIED items

| # | Item | Why it matters | How to settle |
|---|---|---|---|
| U1 | MCX `quantity` = lots × `lotsize` (units) rather than lots | A wrong reading could send 10× the intended size on CRUDEOILM | Canary C2; Angel Q1 |
| U2 | Whether any MCX mini or micro contract is restricted for algo/API orders | Minis are the only sizes compatible with our risk rules | Canary C3; Angel Q2 |
| U3 | Angel's MPP % for MCX via API (1% vs 0.5% gold) and SL-M handling | Order-policy defaults | Angel Q3 |
| U4 | Whether a separate MCX tech-savvy undertaking is needed | Account enablement | Angel Q4 |
| U5 | Which days count as "option devolvement" for Angel's 45-minute-early square-off; the time for cotton and kapas | Our square-off clock | Angel Q5 |
| U6 | Angel's tender block: tender day 1 vs "5 days prior to the staggered period"; INTRADAY vs CARRYFORWARD | Resolver roll date for delivery contracts | Angel Q6 |
| U7 | MCX INTRADAY margin vs CARRYFORWARD | Morning capital confirmation | Canary C2; Angel Q7 |
| U8 | `getPosition` multiplier fields as point value | P&L from the broker | Canary C8; Angel Q8 |
| U9 | Order-update WebSocket covering MCX | Fill tracking | Canary C4 |
| U10 | History for the MCX index tokens (`999200xx`) | Backtest proxy | Canary C6 |
| U11 | Dates of the MCX timetable switch in Mar 2027 (15 Mar) and Nov 2027 (8 Nov) | Session clock | Watch for MCX circulars (Feb and Sep–Oct 2027) |
| U12 | The 2027 MCX holiday calendar | Session clock | Expected mid-Dec 2026 |
| U13 | Expiry-day trading cut-off (17:00?) for compulsory-delivery contracts | Edge case if Angel allows trading | Contract-wise circulars |
| U14 | An MCX limit-price-protection band, or an SL-L trigger–limit gap cap | Stop-gap sizing | Canary C5; MCX circulars |
| U15 | TradingView real-time MCX for free accounts in Dec 2026; `{{ticker}}` = `CRUDEOIL1!` | Signal latency and contract mapping | Open a chart; send a test alert |
| U16 | EIA natural-gas storage report Thu 10:30 ET | Event blackout for natural gas | EIA schedule page |
| U17 | Liquidity and spreads of the minis after 21:00 | Entry and exit slippage | Our recorder |
| U18 | CTT unchanged by the Finance Act 2026 (secondary evidence only) | Cost model | Finance Act text |
| U19 | 15 Jan 2026 holiday circular MCX/TRD/017/2026 and Muhurat circular MCX/TRD/590/2026 | Past dates; shows that extra closures happen | Secondary only [M31] |

---

## 14. Sources

| ID | Source | URL | Date | Type |
|---|---|---|---|---|
| M1 | Angel One OpenAPI scrip master (live JSON; 164,822 rows, 18,006 MCX) | https://margincalculator.angelbroking.com/OpenAPI_File/files/OpenAPIScripMaster.json | Downloaded 3 Dec 2026 17:27 IST | PRIMARY |
| M2 | Angel SmartAPI documentation (single page): Order Constants, Place Orders (MPP; "IOC orders are not allowed for commodities segment"), getProfile, RMS, WebSocket 2.0 (`mcx_fo` = 5; prices in paise), WebSocket Order Status, Historical (MCX; max days per interval), Margin Calculator (exchange MCX), getPosition fields | https://smartapi.angelbroking.com/docs/Orders | Rendered and re-read 3 Dec 2026 | PRIMARY |
| M3 | Angel One Risk Management Policy (intraday square-off table incl. MCX 23:15/23:40 and the 45-minute devolvement rule; commodity tender/expiry process; MPP table: gold 0.5%, crude 1%; 80% MTM; cross-segment ledger) | https://www.angelone.in/riskpolicy | Read 3 Dec 2026 | PRIMARY |
| M4 | Angel brokerage and charges page (commodity futures ₹20/order; MCX 0.00210%; CTT 0.01% non-agri sell; stamp 0.002%; SEBI ₹10/cr; GST 18%; auto square-off "same as brokerage") | https://www.angelone.in/exchange-transaction-charges | Read 3 Dec 2026 | PRIMARY |
| M5 | Angel support, "Auto Square Off Charges" (₹20 per executed order) | https://www.angelone.in/support/charges-and-cashbacks/auto-square-off-charges | Read 3 Dec 2026 | PRIMARY |
| M6 | Angel One, "Market Price Protection (MPP) on Angel One" (MCX & NSE commodity futures ~1%); footer: MCX member ID 12685 | https://www.angelone.in/news/product-updates/market-price-protection-mpp-on-angel-one-safeguarding-your-orders | Updated 18 Jun 2026 | PRIMARY |
| M7 | Angel Knowledge Center, "Commodity Market Timing" | https://www.angelone.in/knowledge-center/commodities-trading/commodity-market-timing | Updated 25 Feb 2026 | PRIMARY (broker educational) |
| M8 | Angel Knowledge Center, "How You Can Activate a Segment" (financial proof; holdings suffice; 2–3 working days) | https://www.angelone.in/knowledge-center/trading-account/heres-how-you-can-activate-a-segment-in-angel-one | Updated 24 Jun 2026 | PRIMARY |
| M9 | MCX "Trading Holidays" page (2026 list; sessions; Muhurat note; daily turnover/volume) | https://www.mcxindia.com/market-operations/trading-surveillance/trading-holidays | As on 2 Dec 2026 | PRIMARY |
| M10 | MCX/TRD/550/2026 "Revision in Trading Hours" (2 Nov 2026 – 12 Mar 2027: non-agri 09:00–23:55; select agri 09:00–21:00; other agri 09:00–17:00). Copy on a broker's site | https://bigul.co/assets/Revision-in-Trading-Hours.pdf | 29 Sep 2026 | PRIMARY (mirror) |
| M11 | MCX/TRD/068/2026 "Revision in Trading Hours" (from 9 Mar 2026: non-agri 23:30) | https://www.mcxindia.com/docs/default-source/circulars/english/2026/february/circular---068---2026.pdf | 9 Feb 2026 | PRIMARY |
| M12 | MCX/TRD/208/2025 "Master Circular – Market Operations" (§1 sessions and special session; §3.2 DPL; §5.4 algo market/IOC validation; §5.5 order size; §6.2 MPP). Copy on a compliance vendor's CDN | https://avantiscdnprodstorage.blob.core.windows.net/legalupdatedocs/42000/MCX-issued-the-Master-Circular-Market-Operations-APRIL262025.pdf | 25 Apr 2025 | PRIMARY (mirror) |
| M13 | MCX/CTCL/256/2026 "Master Circular – Computer to Computer Link (CTCL)" (§5.8.1.6–8 ATF rules; §8.2.3–8.2.4 Algo ID 99999; §10.8 static IP; §11.4.6 no market/IOC algo orders; §11.4.7 mini/micro restriction) | https://www.mcxindia.com/docs/default-source/circulars/english/2026/april/mcxctcl2562026-master-circular---computer-to-computer-link-(ctcl).pdf | 30 Apr 2026 | PRIMARY |
| M14 | MCX/COMP/663/2026 "Compliance with the guidelines on 'Safer participation of Retail investors in Algorithmic trading' – Tech-savvy Retail Investors" (framework live 1 Apr 2026; undertaking; penalties) | https://www.mcxindia.com/docs/default-source/circulars/english/2026/november/circular-663-2026.pdf | 25 Nov 2026 | PRIMARY |
| M15 | MCX/CTCL/581/2026 "Advisory on implementation of Retail Algo Facility" (empanelled providers, 10 OPS, no open APIs, static IP, 2FA/OAuth). Copy on a compliance vendor's CDN | https://avantiscdnprodstorage.blob.core.windows.net/legalupdatedocs/60402/MCX-issued-a-circular-regarding-an-advisory-on-the-implementation-of-the-Retail-Algo-Facility-October152026.pdf | 15 Oct 2026 | PRIMARY (mirror) |
| M16 | MCX/PMT/254/2026 "Master Circular – Products" (tender period cut to 3 days for base and precious metals; launch notes "Trading will be allowed only up to 5:00 p.m. on the date of expiry"). Copy on a compliance vendor's CDN | https://avantiscdnprodstorage.blob.core.windows.net/legalupdatedocs/55448/MCX-Issued-Master-Circular-on-Commodity-Derivatives-Products-May022026.pdf | 30 Apr 2026 | PRIMARY (mirror) |
| M17 | MCX contract-specification PDFs, linked from the product pages: crude oil (Jan 2027 / Mar 2027 onwards), crude oil mini, natural gas and mini (Jan 2027), gold (Aug 2026 / Feb 2027), gold mini (May / Aug 2026), gold petal, gold ten, gold guinea (Jul 2026), silver (Sep 2026 / Mar 2027), silver mini and micro (Aug 2026), silver100, copper (Jan 2027), zinc and mini (Nov 2026), aluminium and mini (Jan 2027), lead and mini (Nov 2026), nickel (May 2026), cotton (Nov 2026), mentha oil (Jan 2027) | https://www.mcxindia.com/products/energy/crude-oil (and /bullion/gold, /bullion/silver, /energy/natural-gas, /metals/*, /agri-commodities/cotton, /agri-commodities/mentha-oil) | Read 3 Dec 2026 | PRIMARY |
| M18 | MCX/TRD/678/2026 "Futures and Options Contracts Launch Calendar for the month of December 2026" | https://www.mcxindia.com/docs/default-source/circulars/english/2026/november/circular-678-2026.pdf | 30 Nov 2026 | PRIMARY |
| M19 | MCX/F&A/226/2025 "Master Circular – Finance and Accounts" (futures transaction fee ₹2.10/lakh from 1 Oct 2024; CTT table). Copy on a compliance vendor's CDN | https://avantiscdnprodstorage.blob.core.windows.net/legalupdatedocs/42171/MCX-issued-the-Master-Circular--Finance-and-Accounts-May022025.pdf | 30 Apr 2025 | PRIMARY (mirror) |
| M20 | SEBI/HO/CDMRD/DMP/CIR/P/2016/97 "Broad Guidelines on Algorithmic Trading for National Commodity Derivatives Exchanges" (§5e no IOC; §6 mini/micro caution; §11a no market orders) | https://www.sebi.gov.in/sebi_data/attachdocs/1474982588460.pdf | 27 Sep 2016 | PRIMARY |
| M21 | MCX/S&I/668/2026 "Order Based Surveillance Measure" | https://www.mcxindia.com/docs/default-source/circulars/english/2026/november/circular---668---20266a2be0bc-b3c2-4f53-8cb9-64be8f8701e6.pdf | 27 Nov 2026 | PRIMARY |
| M22 | TradingView symbol pages MCX:CRUDEOIL1!, MCX:CRUDEOILM1!, MCX:GOLDM1! (embedded metadata: pointvalue, pricescale, expirations, close 7,975 / 1,26,950; "MCX provides data to our registered users only") | https://in.tradingview.com/symbols/MCX-CRUDEOIL1!/ | Read 3 Dec 2026 ~17:45 IST | PRIMARY (vendor) |
| M23 | TradingView blog, "MCX Exchange Listed Derivatives Now Available" ("All our users now have access to real-time market data on all MCX-listed derivatives") | https://www.tradingview.com/blog/en/mcx-exchange-listed-derivatives-now-available-18180/ | 30 Apr 2020 | PRIMARY (vendor), *stale* |
| M24 | TradingView Help Center, "What are 1! and 2! continuous futures contracts?" (same article as `06-futures.md` F24a) | https://in.tradingview.com/support/solutions/43000483493-what-are-1-and-2-continuous-futures-contracts/ | Read 3 Dec 2026 | PRIMARY (vendor docs) |
| M25 | timeanddate.com, US time-change dates (8 Mar / 1 Nov 2026; 14 Mar / 7 Nov 2027) | https://www.timeanddate.com/time/change/usa?year=2027 | Read 3 Dec 2026 | SECONDARY (reference) |
| M26 | EIA, Weekly Petroleum Status Report release schedule (Wed 10:30 ET; holiday shifts to Thu 12:00 ET) | https://www.eia.gov/petroleum/supply/weekly/schedule.php | Read 3 Dec 2026 | PRIMARY |
| M27 | BLS, Employment Situation release schedule (08:30 ET; 4 Dec 2026, 8 Jan 2027…) | https://www.bls.gov/schedule/news_release/empsit.htm | Read 3 Dec 2026 | PRIMARY |
| M28 | Yahoo Finance chart API, CL=F, GC=F, NG=F hourly, 15 Jul 2024 – 2 Dec 2026 (gap and range statistics computed by us) | https://query1.finance.yahoo.com/v8/finance/chart/CL=F?range=730d&interval=1h | Read 3 Dec 2026 | SECONDARY (data) |
| M29 | SmartAPI forum: t/5451 (exchange types incl. `ncx_fo` 7, `cde_fo` 13; Dec 2025 – Feb 2026); t/778 "MCX Lot size problem" ("Quantity is not a multiple of the Lot size", 2021); t/4012 release note on MCX historical data (Oct 2023) and "We do not provide historical data of expired F&O contracts" (15 Jan 2024); SERP title "Robo order not support MCX" (28 Mar 2025) | https://smartapi.angelone.in/smartapi/forum/topic/5451 ; /topic/778 ; /topic/4012 | As dated | PRIMARY (broker staff) for t/4012; SECONDARY (users) otherwise |
| M30 | OpenAlgo Angel adapter: `transform_data.py` (quantity passed through) and `master_contract_db.py` (MCX FUTCOM/AMXIDX handling) | https://github.com/marketcalls/openalgo/tree/main/broker/angel | Read 3 Dec 2026 | SECONDARY (code) |
| M31 | Groww, "MCX Holidays 2026" (incl. 15 Jan 2026); AlgoTest blog, "MCX Holiday List 2026" (cites MCX/TRD/636/2025, MCX/TRD/017/2026, Muhurat MCX/TRD/590/2026 14:20–15:30; 2027 list expected in December) | https://groww.in/p/mcx-holidays ; https://algotest.in/blog/mcx-holidays/ | Read 3 Dec 2026 | SECONDARY |
| M32 | ICICI Direct, "MCX – Revision in Trading Hours from March 09, 2026" | https://www.icicidirect.com/ilearn/commodity/articles/mcx-revision-in-trading-hours-from-march-09-2026 | 25 Feb 2026 | SECONDARY |
| M33 | LinkedIn post, "Budget 2026 Tax Changes: STT vs CTT" ("No revision in Commodity Transaction Tax announced in the Finance Bill") | https://www.linkedin.com/posts/rajesh-agrawal-56165049_budget-2026-tax-changes-stt-vs-ctt-bullet-activity-7424273817235034112-TsAp | Feb 2026 | SECONDARY, UNVERIFIED |
| M34 | NCDEX Member Compliance Guide, "Guidelines on Algorithmic Trading (ATS)/HFT" (quotes SEBI's mini/micro language; context only) | https://www.ncdex.com/downloads/Membership/membercomplianceguide/7_Guidelines%20on%20Algorithmic%20Trading%20High%20Frequency%20Trade_June%2030,%202026.pdf | 30 Jun 2026 | SECONDARY (other exchange) |

**Gaps and caveats:**
- **Mirrors:** four MCX master circulars were read from a compliance vendor's CDN copy (avantiscdnprodstorage), and MCX/TRD/550/2026 from a broker's copy. Each carries MCX's circular number and signature block.
- **The SmartAPI forum's search API needs a login.** Forum evidence came from SERP plus the public topic JSON.
- **No Angel login** was used, per the brief. Margin per lot, quantity semantics and the multiplier fields stay open until the canaries run.
- **The MCX-equivalent gap and range figures** are proxies from US futures in USD. MCX's own figures differ by the USDINR move and local liquidity.
- **The holiday circular MCX/TRD/636/2025 itself returned 404** at the URL pattern we tried. The MCX holiday page (M9) carries its content.
