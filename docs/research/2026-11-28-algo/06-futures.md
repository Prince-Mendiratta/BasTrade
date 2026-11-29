# 06 — Futures (F&O) on Angel SmartAPI: what changes for BasTrade

Research date: 28 Nov 2026 (a Saturday; the last session was Fri 27 Nov). Scope: NSE index and stock **futures** (not options) through Angel One SmartAPI, for a self-hosted, TradingView-driven, fixed-lots system. This file adds only F&O-specific facts. The cash-market rules (the algo MARKET-order ban, Angel's MPP conversion, the undocumented SL-M, MIS square-off at 15:10, CAS for cash from 7 Dec 2026) are in `01-regulation.md` and `README.md`.

All web access used the crawl4ai skill (Bright Data SERP plus the fetch core). Scratch files are in `/tmp/bastrade-research/fno/`. Source IDs `[F#]` are listed at the end. **UNVERIFIED** marks a claim with no primary source. **CONTRADICTION** marks sources that disagree.

---

## 1. Executive summary (the facts that most change the design come first)

1. **A MARKET entry is impossible for futures as well.** NSE pre-emptively rejects algo MARKET orders in the F&O segment too (NSE/FAOP/69296, 24 Jul 2025, consolidated into NSE/FAOP/73928 §F) [F14]. Angel converts MARKET orders to LIMIT orders at about **0.5% from LTP for index futures** and about **1% for stock futures** [F2][F8]. NSE also has a **Limit Price Protection (LPP)** check: it rejects any futures limit order priced more than **±2% (index futures) or ±3% (stock futures)** from a 30-second average reference price [F14]. So the entry must be a marketable LIMIT that stays inside both bands.
2. **Stops: use SL-L, with an exchange-capped gap.** The exchange allows SL-M on futures (it bans SL-M only on options), and a triggered SL-M fills within a 1% band for index futures [F14]. Whether an *algo* SL-M survives the pre-emptive market-order rejection when it triggers is **UNVERIFIED**, and Angel does not document it. For an SL-L, NSE rejects a gap between limit and trigger larger than **2% of the trigger (index futures) or 3% (stock futures)** (error 16448) [F14].
3. **Quantity is in units, and lot size belongs to each contract, not to the symbol.** The order quantity is lots × `lotsize` [F2][F34][F35]. Lot sizes change between expiries. In today's scrip master, **36 stocks have a different lot size in the Jan 2027 series** than in Dec 2026; HDFCBANK goes from 650 to 750 and INFY from 400 to 500 [F1]. "Fixed lots per symbol" therefore needs a daily per-contract lookup.
4. **Freeze quantity caps a single order.** NIFTY's freeze limit is 1,800 units, so one order can carry at most 27 lots (Angel's field reads `1801`). The limit depends on the index level: above 27,500 it drops to **1,200** [F1][F14]. Larger orders are rejected and must be sliced.
5. **From 7 Dec 2026, the F&O trading day ends at 15:45.** On expiry day, expiring index contracts stop at 15:30. At 15:30 the futures price band is reset to ±3%, and outstanding futures orders outside it are cancelled [F15]. Angel's documented F&O intraday auto square-off is **15:20 (₹20 per order)** [F2][F4][F5][F6]. Whether Angel moves it after 7 Dec is **UNVERIFIED** (Angel question 1).
6. **INTRADAY gives no extra leverage on futures.** Intraday F&O requires the full SPAN+exposure margin, the same as NRML/CARRYFORWARD [F27][F28]. That is about **11–12% of notional, roughly ₹1.9 lakh per NIFTY lot** at today's price (an estimate; see §5.3). A margin pre-check is feasible: `margin/v1/batch` (10 req/s, up to 50 positions) plus `getRMS` (2 req/s) [F2].
7. **One lot carries a lot of risk.** One NIFTY lot is worth ₹16.7 lakh (25,699.3 × 65). A 1% stop is about 257 points, about **₹16,700 per lot**. The 6-month ATR is 257 points (1.0%) and the 14-day ATR is 367 points (1.43%). Overnight gaps reached 1.74% in the last six months [F26]. The daily max-loss halt must be sized in lots, with a pre-trade "worst case fits the remaining budget" check.
8. **Costs: about ₹992 per NIFTY lot for a round trip**, roughly 15.3 points or 0.059% of notional. STT dominates: **0.05% on the sell side since 1 Apr 2026**, up from 0.02% [F7][F21]. Full working is in §3.
9. **Stock futures are physically settled.** A long stock future held through expiry means taking delivery of the full contract value [F9][F33]. Angel auto-squares **short** futures after 15:10 on expiry day [F4]. The calendar-spread margin benefit is gone on expiry day for index derivatives (from 10 Feb 2025) and for single-stock derivatives (from 5 May 2026) [F17][F23]. **The system must exit or roll before the expiry session.**
10. **The basis breaks a naive price-band check.** On 27 Nov the Dec NIFTY future closed at 25,699.3 and spot at 25,607.2, a basis of **+92 points (0.36%)** [F25][F26]. An alert priced off the spot index will fail a tight band check against the futures LTP. The check must compare an alert with the instrument that produced it.
11. **TradingView's `NIFTY1!` is not back-adjusted by default and rolls on a volume rule.** TradingView's help pages disagree on when the roll happens: one says at expiry, another says N business days before it (**CONTRADICTION**) [F24]. Single contracts exist as symbols: `NSE:NIFTYZ2026`, `NIFTYF2027` and `NIFTYG2027` [F25].
12. **There is no history for expired contracts at Angel, Zerodha or Dhan.** Angel serves NFO candles only for live contracts, at most 30 days per 1-minute request [F2][F3]. Kite gives day candles only, as a continuous series [F29]. Dhan serves active contracts only [F30]. Backtests need our own recorder, a paid vendor, or ICICI Breeze (which claims 3 years, **UNVERIFIED**) [F31].
13. **A carry-forward future is unprotected overnight.** GTT covers NSE/BSE only, with DELIVERY/MARGIN products [F2]. DAY stops expire at the close. The F&O pre-open session (09:00–09:08) refuses stop-loss orders [F14]. So any CARRYFORWARD position is unprotected from the close until we re-arm the stop at 09:15.
14. **Stocks in a ban period are closed to new positions.** A ban starts once market-wide FutEq OI exceeds 95% of MWPL; only reducing trades are allowed [F16][F4]. NSE publishes the list daily. For trade date 30 Nov 2026 it is APLAPOLLO and MANAPPURAM [F20].
15. **Current contracts.** NIFTY lot **65** (also BANKNIFTY 30, FINNIFTY 60, MIDCPNIFTY 120, NIFTYNXT50 25), per NSE/FAOP/70616, in force from the Jan 2026 series. No later index revision was found, and the Feb 2027 contracts still show 65 [F1][F10]. Monthly expiry is the **last Tuesday**, or the previous trading day if that is a holiday [F11][F12]. The near month is **29 Dec 2026**, then 25 Jan 2027 (a Monday, because 26 Jan is Republic Day), then 23 Feb 2027 [F1].

---

## 2. Angel SmartAPI for futures

### 2.1 Segment and product codes

| Field | Futures value | Meaning | Source |
|---|---|---|---|
| `exchange` | `NFO` (NSE F&O); `BFO` for BSE F&O | Order, margin and candle APIs all take `NFO` | [F2] |
| `producttype` | `INTRADAY` | "Margin Intraday Squareoff (MIS)". Squared off by Angel at 15:20 today | [F2][F4] |
| `producttype` | `CARRYFORWARD` | "Normal for futures and options (NRML)". Can be held overnight or to expiry | [F2] |
| `producttype` | `MARGIN` | "Margin Delivery", Angel's margin-funded *cash* product. **Not for F&O**. GTT supports only DELIVERY and MARGIN | [F2] |
| `producttype` | `DELIVERY` | CNC, cash only | [F2] |
| `variety` | `NORMAL`, `STOPLOSS`, `ROBO` | ROBO is a bracket order; Angel squares off "Equity, F&O Robo Orders" at 15:05 | [F2] |
| `ordertype` | `MARKET`, `LIMIT`, `STOPLOSS_LIMIT`, `STOPLOSS_MARKET` | MARKET is converted to LIMIT under MPP. See §2.3 for SL-M | [F2] |
| `duration` | `DAY`, `IOC` | Angel's April notice prohibits IOC for API orders (see 01-regulation) | [F2] |

The `getProfile` sample lists `"exchanges": [..., "NFO"]` and `"products": ["DELIVERY","INTRADAY","MARGIN"]` [F2]. **The F&O segment must be activated on the trading account**, which needs income proof, before NFO orders work. Angel's support pages link "how to activate F&O" [F5]; we did not read the exact requirement.

### 2.2 Scrip master fields for futures

Source: the live file at `https://margincalculator.angelbroking.com/OpenAPI_File/files/OpenAPIScripMaster.json`, downloaded 28 Nov 2026 18:07 IST (38 MB, 160,733 rows, no login) [F1].

- **Fields:** `token`, `symbol`, `name`, `expiry`, `strike`, `lotsize`, `instrumenttype`, `exch_seg`, `tick_size`, `freeze_qty`, `is_cas_enabled`.
- **Futures rows:** `exch_seg = "NFO"`, with `instrumenttype` `FUTIDX` (18 rows: 6 underlyings × 3 expiries) or `FUTSTK` (669 rows, 236 underlyings). The 6 index underlyings are NIFTY, BANKNIFTY, FINNIFTY, MIDCPNIFTY, NIFTYNXT50 and NIFTYFPI. There are 18 more FUTSTK rows named `0x1NSETEST…27NOV2036`; these are NSE test instruments and **must be filtered out** [F1].
- **`symbol`:** `<NAME><DD><MMM><YY>FUT`, for example `NIFTY29DEC26FUT` and `RELIANCE25JAN27FUT`. BFO uses a different pattern without the day, for example `WIPRO26DECFUT` [F1].
- **`name`:** the underlying (`NIFTY`, `BANKNIFTY`, `RELIANCE`) [F1].
- **`expiry`:** `DDMMMYYYY` in upper case, for example `29DEC2026` [F1].
- **`strike`:** `-1.000000` for futures. Options store the strike × 100, for example `2815000.000000` for 28150 [F1].
- **`tick_size`:** in **paise**. `10.000000` means ₹0.10 for NIFTY, `20.000000` means ₹0.20 for BANKNIFTY, and `5.000000` means ₹0.05 for MIDCPNIFTY. This matches NSE's index-level tick ladder: up to 15,000 → 0.05; 15,000–30,000 → 0.10; above 30,000 → 0.20 (NSE/FAOP/67135) [F1][F12]. The index tick changes when the index crosses a slab, so read it daily.
- **`freeze_qty`:** `1801` for NIFTY against an NSE freeze of 1,800. Angel's value appears to be the exchange limit + 1 (**UNVERIFIED** semantics; Angel question 4) [F1][F14].
- **`is_cas_enabled`:** `false` on every NFO row. The closing auction applies to cash only [F1][F15].
- **Spot index rows** (for signal-side LTP): `NSE` token `99926000` "Nifty 50" (`AMXIDX`), `99926009` "Nifty Bank" [F1].
- **A docs mismatch:** the docs' sample row shows `exch_seg: "nse_cm"`, but the live file uses `NSE` and `NFO` [F2][F1]. Code against the live file.

The current contracts are tabulated in **§8**.

### 2.3 Orders

- **Units, not lots.** No SmartAPI page states it outright. The margin-calculator field note says *"in the NFO segment it denotes the no. of units in a lot"*, and its sample uses `qty: 50`, the old NIFTY lot [F2]. OpenAlgo's Angel adapter passes the quantity through unchanged [F34]. An Angel forum moderator (search snippet; the thread now returns 404) wrote that the industry standard is a quantity that is a multiple of the lot size, and the common rejection is "Quantity is not a multiple of lot size" [F35]. **Treat it as units = lots × lotsize, and confirm with a 1-lot probe** (Angel question 4).
- **Freeze limits.** NSE sets index freeze limits by index level: 17,250–27,500 → 1,800; 27,500–40,000 → 1,200; 40,000–55,000 → 900; above 55,000 → 600. Orders above the limit are rejected. Stock freeze limits are the lesser of a contract-count rule and about ₹2.5 crore notional, revised monthly [F14]. Angel's `freeze_qty` today: NIFTY/FINNIFTY 1801, BANKNIFTY 901, MIDCPNIFTY 2801, NIFTYNXT50 601 [F1]. A fixed-lots design for 1–5 NIFTY lots is far below the cap, but the engine must still refuse or slice above it.
- **Order types for F&O via API, after April 2026:**

| Order type | Exchange (NSE F&O) | Angel | Verdict |
|---|---|---|---|
| MARKET (algo) | Pre-emptively rejected (13th NNF digit marks algo) [F14 §F] | "All the market orders will be converted into limit orders by AngelOne as per the MPP limits" [F2]: index futures ~0.5%, stock futures ~1% [F8] | **Don't rely on it.** It may rest unfilled |
| LIMIT | Must lie within LPP: index futures ±2% (minimum ₹200 if the reference is ≤ ₹10,000), stock futures ±3%, around the 30-second average trade price; rejected otherwise [F14 §E] | Supported [F2] | **Use**: a marketable LIMIT at LTP ± a small buffer, inside the 0.5% Angel band and well inside LPP |
| SL-L (`STOPLOSS_LIMIT`) | Allowed. Gap \|limit − trigger\| ≤ 2% of trigger (index futures) / 3% (stock futures), else error 16448. LPP is re-checked when the order triggers [F14] | Supported; Angel advises "a sufficient gap" [F2] | **Use**, with the gap between Angel's ~0.5% band and the exchange's 2% cap |
| SL-M (`STOPLOSS_MARKET`) | Allowed for futures, with the 1% index / 3% stock mark-up applied at trigger. **Banned for options** [F14] | Listed as an enum, behaviour undocumented [F2] | **Avoid.** Whether the algo market-order rejection hits it at trigger is UNVERIFIED |
| IOC | Allowed in the normal market; not in pre-open or CAS [F14][F15] | Prohibited for API orders by Angel's notice (see 01-regulation) | Avoid |

- **Exchange MPP for market orders on futures:** index futures ±1% of LTP (minimum ₹100 if LTP ≤ ₹10,000), stock futures ±3%. A market order is not allowed in a contract that has not traded that day [F14 §B]. This applies to non-algo flow; algo market orders are rejected first.
- **Pre-open for futures.** Since SEBI's 29 May 2025 circular, current-month futures have a pre-open session, and next-month futures join it in the last 5 trading days before expiry [F16 §5.6]. It runs 09:00–09:08 with a random close; only LIMIT and MARKET orders are allowed, with **no SL and no IOC** [F14][F15].
- **Auto square-off.** Angel squares off F&O intraday positions at **15:20** [F4][F5], and the SmartAPI CAS section lists "Equity F&O Orders: 3:20 pm" from 3 Aug 2026 [F2]. The charge is ₹20 per executed order [F6]. Angel also squares off **all** positions across segments when the intraday MTM loss reaches **80%** of funds, and sends SMS warnings at 50% and 70% [F4]. **CONTRADICTION/STALE:** Angel's SmartAPI CAS note says NFO/BFO trading was "extended till 3:40 pm" from 3 Aug [F2]. NSE's CAS 2.0 FAQ says F&O runs until **15:45** from 7 Dec 2026 [F15]. Angel has not said whether the 15:20 square-off moves.

### 2.4 Margin pre-check

- **Margin Calculator:** `POST https://apiconnect.angelone.in/rest/secure/angelbroking/margin/v1/batch`, up to 50 positions per request, 10 req/s (500/min, 5000/h) [F2]. Each position takes `exchange`, `qty` (units), `price`, `productType` (`INTRADAY`/`CARRYFORWARD`), `token`, `tradeType` and `orderType`. The response includes `totalMarginRequired` and `marginComponents` (`spanMargin`, `marginBenefit`, `netPremium`, …) [F2].
- **RMS:** `GET …/user/v1/getRMS`, 2 req/s. It returns `net`, `availablecash`, `availableintradaypayin`, `availablelimitmargin`, `collateral`, `m2munrealized`, `m2mrealized`, `utiliseddebits`, `utilisedspan`, `utilisedexposure`, … [F2]. The docs say it covers "equity and commodity segments", and the field to use for F&O headroom is **UNVERIFIED** (Angel question 6).
- **How BasTrade would pre-check:**
  1. Each morning, at capital confirmation, call `margin/v1/batch` for 1 lot of each configured contract, in both products, and show the trader the margin per lot.
  2. On each entry, run `batch` again with the real quantity and limit price, then check `getRMS.net` (or the field Angel confirms) ≥ required × (1 + a buffer).
  3. Size the buffer for Angel's MPP provisional block: Angel blocks extra funds to cover the protection band [F8].
  4. The `getRMS` limit of 2 req/s is fine at our order rate. Cache it and refresh it on each order-update event.
- **What the broker enforces itself:**
  - The exchange validates margin at order entry, including in pre-open [F14].
  - Angel auto-squares derivatives when the margin shortfall exceeds ₹1,000, and replenishment is required in real time when the exchange raises margins mid-day [F4].
  - Daily MTM losses must be paid by T+1 [F4].

### 2.5 Positions: conversion and expiry

- **Conversion.** `POST …/order/v1/convertPosition` (10 req/s) takes `oldproducttype`/`newproducttype`, plus `instrumenttype`, `boardlotsize`, `quantity` and so on. The docs show only an equity sample [F2]. Converting INTRADAY → CARRYFORWARD is "subject to full margin being made available upfront" [F4]. The exact NFO payload (for example `instrumenttype: "FUTIDX"`, and whether `quantity` is in units) is **UNVERIFIED** (Angel question 8).
- **Positions payload.** `getPosition` (1 req/s) carries `expirydate`, `lotsize`, `cfbuyqty` and `cfsellqty` [F2]. The PositionSupervisor can therefore reconcile carry-forward futures.
- **What happens at expiry:**
  - **Index futures** are cash-settled at a final settlement price equal to the index computed from constituents' VWAP over the **last 30 minutes of the cash market's continuous session** (15:00–15:30 under CAS 2.0) [F15 Q72].
  - **Stock futures** are physically settled at the underlying's VWAP over the same window across exchanges [F15 Q73][F9].
  - At Angel, a long future taken into delivery needs "the entire delivery margin". Futures **shorts** are auto-squared after 15:10 on expiry day, on a best-effort basis [F4].
  - Under CAS 2.0, expiring index contracts **stop trading at 15:30** on expiry day, and stock derivatives trade until 15:45 [F15 Q14–15].

### 2.6 Data and feed

- **Candles.** `POST …/historical/v1/getCandleData` takes `exchange: "NFO"` and the contract token. The maximum span per request is 30 days for `ONE_MINUTE` (100 days for 5-minute, 2000 for daily). Rate limits: 2/s, 40/min, 2000/h [F2]. The response is `[timestamp, o, h, l, c, volume]`, with no OI.
- **OI history.** `…/historical/v1/getOIData`: "Historical OI Data is available for live F&O contracts" [F2].
- **Expired contracts.** Moderators wrote "We do not provide historical data for expired F&O contracts as of now" (15 Jan 2024) [F3]. No newer announcement was found.
- **WebSocket 2.0.** `exchangeType` **2 = `nse_fo`** (1 = nse_cm, 3 = bse_cm, 4 = bse_fo, 5 = mcx_fo). Each session has a cap of 1000 token subscriptions and up to 3 connections per client code [F2]. Subscribe to the futures token on type 2 and the spot index (99926000) on type 1. The Snap-Quote packet carries open interest; the "OI change %" field is documented as garbage [F2].

---

## 3. Costs for futures at Angel (2026)

| Charge | Rate (futures) | Side | Source |
|---|---|---|---|
| Brokerage | **₹20 per executed order** (flat; not "lower of ₹20 or 0.1%" as in cash) | Each order | [F7] |
| STT | **0.05%** of turnover (up from 0.02%, in Budget 2026, effective 1 Apr 2026) | Sell | [F7][F21] |
| NSE transaction charge | **₹182.99 per crore** (0.0018299%) + IPFT ₹0.01 per crore (0.0000001%) from 1 Mar 2026. The total of ₹183 per crore is unchanged from before | Each side | [F19][F7] |
| SEBI turnover fee | ₹10 per crore | Each side | [F7] |
| Stamp duty | 0.002% | Buy | [F7] |
| GST | 18% on brokerage + exchange charges + SEBI fee | — | [F7] |
| Auto square-off by Angel | ₹20 per executed order (+GST) | If Angel closes it | [F6] |

STT's primary source, the Finance Act 2026, was not fetched. The rate is confirmed by Angel's own price list [F7] and by ICICI Direct [F21].

**Worked round trip: 1 lot of NIFTY Dec 2026 futures**, bought and sold at 25,699.30 (the 27 Nov close [F25]). Notional = 25,699.30 × 65 = **₹16,70,454.50** per side.

| Item | Calculation | ₹ |
|---|---|---|
| Brokerage | 2 × ₹20 | 40.00 |
| STT | 0.05% × 16,70,454.50 (sell) | 835.23 |
| Exchange transaction | 0.0018299% × 33,40,909 | 61.14 |
| IPFT | 0.0000001% × 33,40,909 | 0.00 |
| SEBI fee | ₹10/cr × 33,40,909 | 3.34 |
| Stamp duty | 0.002% × 16,70,454.50 (buy) | 33.41 |
| GST | 18% × (40 + 61.14 + 3.34) | 18.81 |
| **Total** | | **≈ ₹991.92** |

That is about **15.3 NIFTY points** per round trip, or 0.059% of notional. Against a 1% stop (≈ ₹16,700) it is about 6% of the risk; against a 2% target (≈ ₹33,400), about 3%. At the old 0.02% STT the total would have been about ₹490. If Angel squares the position off, add ₹23.60 (₹20 + GST).

---

## 4. NSE / SEBI F&O rules as of late 2026

### 4.1 Lot sizes and the revision schedule
- **Current index lots:** NIFTY 65, BANKNIFTY 30, FINNIFTY 60, MIDCPNIFTY 120 and NIFTYNXT50 25 (unchanged).
  - Source: NSE/FAOP/70616 (3 Oct 2025), issued under SEBI's periodic-review circular of 30 Dec 2024 [F10].
  - Contract value was computed on September 2025 average prices.
  - The circular applied from 28 Oct 2025 EOD. Weekly and monthly contracts kept the old lot until the 30 Dec 2025 expiry; the first expiries with the new lot were 6 Jan 2026 (weekly) and 27 Jan 2026 (monthly) [F10].
- **No newer index revision found.** The live master still lists 65 for the Feb 2027 NIFTY contract [F1]. SEBI's ₹15 lakh minimum contract value [F36] fits: 25,699 × 65 = ₹16.7 lakh.
- **Stock lots change with the Jan 2027 series:**
  - 36 underlyings have a Jan 2027 lot that differs from Dec 2026, for example APOLLOHOSP 125→75, INFY 400→500, ITC 1725→1975, VEDL 1150→1975, HDFCBANK 650→750 and TCS 225→250.
  - INOXWIND has no Jan contract, so it is leaving F&O [F1].
  - The NSE circular behind this was **not fetched (UNVERIFIED reference)**.

### 4.2 Expiry days
- NSE moved all index and stock derivatives expiries to **Tuesday** for contracts expiring on or after 1 Sep 2025 (NSE/FAOP/68747, 25 Jun 2025) [F11].
- NSE's contract specifications (updated 11 Aug 2026) say expiry is "Tuesday of the expiry period. If the Tuesday is a trading holiday, then the expiry day is the previous trading day" [F12].
- Index futures run a 3-month cycle (near, mid, far) [F12].
- No 2026 change to the expiry day was found. The scrip master confirms 29 Dec 2026 (Tue), 25 Jan 2027 (Mon, because 26 Jan is a holiday) and 23 Feb 2027 (Tue) [F1].

### 4.3 SEBI's retail F&O measures, 2024–2026

| Measure | Effective | Relevance to long index futures | Source |
|---|---|---|---|
| Minimum index contract size ₹15 lakh (→ larger lots) | Nov 2024 (later revisions semi-annual) | Sets lot = 65 | [F10][F36] |
| Upfront collection of option premium | Feb 2025 | Options only | [F36] (SECONDARY) |
| Weekly expiries limited to one benchmark index per exchange | 20 Nov 2024 | Options only; futures are monthly | [F36] (SECONDARY) |
| +2% ELM on short options on expiry day | 20 Nov 2024 | Options only | [F36] (SECONDARY) |
| **Calendar-spread benefit removed on expiry day, index derivatives** | **10 Feb 2025** | Holding the expiring and next-month futures together on expiry day means paying both margins in full. **Roll before expiry day** | [F17] |
| **Same rule for single-stock derivatives** (SEBI, 5 Feb 2026) | **5 May 2026** | Same, for stock futures | [F23] (SECONDARY; SEBI URL cited) |
| Intraday monitoring of index-derivative position limits (≥ 4 random snapshots); no penalty "until further directions" | 1 Apr 2025 | Limits are ₹500 crore+ per client for index futures, irrelevant at 1–5 lots | [F18][F16 §5.5.2] |
| FutEq (delta-based) OI; MWPL = min(15% free float, 65 × average daily delivery value), floor 10% | 2025 (SEBI 29 May 2025) | Drives stock ban periods | [F16 §5.1–5.2] |
| Pre-open session for current-month futures (next month too in the last 5 days) | 2025 (NSE/FAOP/71092, 3 Nov 2025) | 09:00–09:08; no SL orders | [F16 §5.6][F14] |

The SEBI website did not resolve from our host (DNS), so SEBI/HO/MRD/TPD-1/P/CIR/2024/132 (1 Oct 2024) was read only through the exchange circulars that quote it [F17][F18]. The rows marked SECONDARY rely on press summaries.

### 4.4 End of day: no auction for F&O, but new hours (from 7 Dec 2026)
NSE/CMTR/77355 with NSE/FAOP/77356 ("CAS 2.0"), via its FAQ [F15]:
- **CAS applies only to the equity cash segment** (Q6).
- **F&O trading hours:**
  - The normal market runs 09:15–**15:45** on all days (Q7, Q13).
  - On expiry day, **expiring index contracts stop at 15:30** (Q15). Stock derivatives run to 15:45 even on expiry day (Q14).
  - Futures pre-open runs 09:00–09:10, closing randomly in the last 2 minutes (Q13).
- **15:30 band reset:**
  - At 15:30 the stock and index futures price band is reset to **±3%** of a fresh reference price, and orders outside it are cancelled (Q6, Q28).
  - The reference is the VWAP of 15:15–15:30, or the theoretical price if there were no trades (Q20–23). It is broadcast "as and when computed", not at the stroke of 15:30 (Q28, Q30).
  - Dynamic flexing is suspended 15:30–15:45 (Q29), and LPP is recomputed on the new reference (Q32, Q34).
- **Closing prices:**
  - The daily closing price of a futures contract is the VWAP of **15:15–15:45** (Q42–43).
  - The final settlement price uses the underlying's VWAP over the last 30 minutes of the *cash* continuous session (Q72–73).
- **Between 3 Aug and 6 Dec 2026** (CAS 1.0), Angel documented F&O trading until 15:40 [F2]. This becomes moot on 7 Dec.

### 4.5 Price bands, MWPL and ban periods
- **Index and stock futures have no fixed circuit.** They have an **operating (dynamic) range of 10% of the base price** [F12][F13]. It is relaxed to 15%, then 20%, and so on, when trades print at ≥ 9.90% of base with breadth conditions met (≥ 50 trades, 10 UCCs, 3 members) or when the underlying's band flexes. Pending orders outside the new band are cancelled [F14].
- **On top of that, LPP rejects limit orders more than ±2% (index futures) or ±3% (stock futures) from the 30-second reference** [F14 §E]. LPP is the binding constraint for our limit prices.
- **Stock ban period:**
  - Once market-wide FutEq OI exceeds 95% of MWPL, members may only trade to reduce positions [F16 §5.2.6, §5.3].
  - Angel: "During ban period, no fresh positions/trades will be permitted" [F4].
  - The daily list is at `https://nsearchives.nseindia.com/content/fo/fo_secban.csv`. For 30 Nov 2026 it lists APLAPOLLO and MANAPPURAM [F20].
  - Index futures have no MWPL.

### 4.6 Stock futures are physically settled: what the system must do
- All stock F&O is compulsorily physically settled; index F&O is cash-settled [F9][F33].
- **Margins rise as expiry nears.**
  - Zerodha raises stock-futures margin on expiry day to the lower of 50% of contract value or 1.5 × NRML [F33].
  - Angel says "the entire delivery margin will have to be provided" to take a future into delivery [F4].
  - Angel auto-squares futures shorts after 15:10 on expiry day, best effort [F4]. Its policy for an under-funded long is not stated.
- **Required behaviour:**
  1. Never open a stock-futures position on expiry day for the expiring contract.
  2. Close or roll stock-futures positions **no later than the session before expiry** (the trader's call; T-1 is the conservative default).
  3. Treat the next-month contract as the tradable contract from the roll date.

### 4.7 Algo rules specific to F&O
- **The pre-emptive rejection of algo market orders applies to F&O** (NSE/FAOP/69296, 24 Jul 2025). NNF ID / Algo ID consistency checks were added, with a stricter version from 12 Oct 2026 (NSE/FAOP/76748) [F14][F37].
- **Pre-trade risk controls stricter than in cash:**
  - LPP of ±2% / ±3% on every limit order.
  - An SL-L gap cap of 2% / 3%.
  - SL-M banned on options [F14].
- **OPS:** the 10-OPS threshold and the tech-savvy rules apply per exchange and segment, as in cash (01-regulation). Angel throttles at 9 orders/s across place, modify and cancel [F2]. Nothing F&O-specific was found.

---

## 5. Signals, contracts, risk

### 5.1 TradingView symbols and rollover
- **Symbols.** Continuous: `NSE:NIFTY1!` (front) and `NSE:NIFTY2!` (second). Single contracts: `NSE:NIFTYZ2026` (Dec 2026), `NSE:NIFTYF2027` and `NSE:NIFTYG2027`. TradingView's metadata gives `pointvalue` 65, `pricescale` 10 (a 0.1 tick) and a 27 Nov price of 25,699.3 [F25].
- **When `1!` rolls (CONTRADICTION):**
  - The "1! and 2!" article says 1! "rolls over to the next contract when the current front-month contract expires" [F24a].
  - The "switching date" article says the switch happens when the next contract's daily volume exceeds the current one's. This is set per symbol from history, for example "6 business days before the expiration", and applied throughout the series [F24b].
  - Switch icons and contract separators can be shown on NSE charts [F24c].
  - **Verify NIFTY1!'s actual switch day on a chart before relying on it.**
- **No back-adjustment by default.** It can be enabled with *B-ADJ* / "Adjust for contracts changes". When on, previous contracts are shifted by the close difference at the switch [F24d].
- **Typical roll timing:** "rollover" is the next month's share of total OI. Final NIFTY rollovers run about 73–80% by expiry [F32] (SECONDARY). SEBI notes "in the last five trading days before expiry … liquidity shifts from one expiry to the other" [F16 §5.6.2].

### 5.2 Spot vs futures signals, and the basis problem
- **The basis today:**
  - Dec future 25,699.3 vs spot 25,607.2 = **+92.1 points (0.36%)** with 32 days to expiry [F25][F26].
  - It decays to about 0 at expiry, and it jumps by roughly a month's carry (about 0.5–0.6%) at each roll (SECONDARY snippet [F32]).
- **Why it breaks the current guard:**
  - If the Pine alert runs on `NSE:NIFTY` (spot) and sends `{{close}}`, our per-symbol price-band guard compares a spot price with the futures LTP. It will spuriously reject, or worse, spuriously pass, every signal once the basis exceeds the band.
  - Running on `NIFTY1!` while BasTrade trades a contract that `1!` has already switched away from (or not yet switched to) creates a roll-sized mismatch for several days.
- **What practitioners do:**
  - Chart the index and trade options or futures, with stops on the traded instrument and only a time exit tied to the chart [F38] (SECONDARY).
  - Or chart the futures series directly.
- **Recommendation for BasTrade:**
  1. Per symbol, configure a **signal instrument** (spot token 99926000, or the same futures contract) and a separate **execution instrument** (the mapped futures contract).
  2. Run the band guard against the LTP of the **signal** instrument. Both stay warm on the WebSocket: type 1 for the index, type 2 for the future.
  3. Compute SL and target from the **futures fill price**, never from the alert price.

### 5.3 Margin, leverage and the daily-loss halt
- **Margin:**
  - Intraday F&O margin = SPAN + exposure, the same as NRML. No broker may give extra intraday leverage on F&O [F27].
  - Zerodha's public futures-margin feed shows MIS margin = NRML margin, about 11.3% of notional for NIFTY. The feed is a **stale snapshot** (Apr–Jun 2026 contracts) [F28].
  - Applied to today's notional, that is **≈ ₹1.89 lakh per NIFTY lot (ESTIMATE; get the real figure from `margin/v1/batch`)**.
- **Typical NIFTY movement**, computed from daily OHLC for 27 May – 27 Nov 2026 [F26]:

  | Measure | Value |
  |---|---|
  | ATR(14) | 367 points (1.43%) |
  | ATR(60) | 295 points (1.15%) |
  | 6-month ATR | 257 points (1.00%) |
  | Average high–low, 60 days | 266 points |
  | Overnight gaps | median 0.24%, p90 0.80%, max 1.74% (5 Nov 2026) |

  Six gaps exceeded 1% in six months.
- **What the fixed 1%/2% rule means per lot:**
  - A 1% stop is about 1 day's ATR, ≈ ₹16,700 per lot. A 2% target is ≈ ₹33,400.
  - A gap through a carried stop can add about ₹13,000–29,000 per lot (0.8–1.74%).
- **Daily max-loss halt:**
  - One NIFTY lot stopped out uses ≈ ₹17,700 including costs. A halt set below that cannot stop the first loss. It only blocks the next trade.
  - The engine should reject an entry whose worst-case loss (lots × lotsize × stop distance + costs + a slippage allowance of a few ticks to 0.5%) exceeds the **remaining** daily-loss budget.
  - Angel's own **80% MTM-loss trigger squares off all positions across segments** [F4]. Our halt must sit far below that, or one bad futures day could liquidate the trader's CNC holdings.
- **Peak margin:**
  - Margin is collected upfront.
  - Exchange-raised margins must be met in real time, and Angel auto-squares derivatives when the shortfall exceeds ₹1,000 [F4].
  - Short-collection penalties pass through to the client [F4].

### 5.4 Concrete recommendations (fixed lots, TradingView-driven)

Trading-rule items are **the trader's decisions**. They are marked (T).

1. **Start with INTRADAY only, 1 lot of NIFTY**, the most liquid contract.
   - CARRYFORWARD needs overnight protection, which NFO lacks: no GTT, DAY stops expire, and pre-open rejects SL orders [F2][F14]. Add it only with a 09:15 re-arm, a gap-risk budget, and the trader's sign-off (T).
   - Leave out stock futures in v1, because of the physical-settlement logic (§4.6) and ban checks.
2. **Contract mapping:**
   - Keep a `futuresContract(underlying, now)` resolver over the daily scrip master. It picks the near month until **R trading days before expiry**, then the next month. R = 3–5 is suggested, in line with SEBI's 5-day liquidity note (T).
   - Never open a new position in a contract on its expiry day.
   - Close or roll intraday positions in the expiring contract before 15:15 on expiry day (expiring index contracts stop at 15:30).
3. **Quantity** = configured lots × `lotsize` of the *resolved contract*.
   - Validate it against `freeze_qty − 1` and slice if larger.
   - Snap prices to `tick_size / 100`.
4. **Orders:**
   - Entry: a LIMIT at LTP ± buffer. Keep the buffer inside Angel's 0.5% and the exchange's 2% LPP; 0.1–0.2% (≈ 25–50 points) with a repricing watchdog (T).
   - Stop: SL-L with the trigger at the SL level and a limit gap of about 0.5% (inside the 2% cap).
   - Target: a resting LIMIT.
   - The same policy seam as cash (Batch B).
5. **End of day after 7 Dec:**
   - Our own square-off at about 15:10, before Angel's 15:20, unless Angel confirms a new time.
   - Last entry about 15:00 (T).
   - No reliance on 15:30–15:45 liquidity, because of the band reset and order cancellation.
6. **Margin gate:** a `margin/v1/batch` + `getRMS` check before each entry. Show the morning capital confirmation as margin per lot × configured lots.
7. **Risk gate:** reject an entry whose worst-case loss exceeds the remaining daily-loss budget. Keep the halt well below Angel's 80% MTM trigger (T: the ₹ value).
8. **Signals:** separate signal and execution instruments and run the band guard on the signal instrument (§5.2). Prefer charting `NSE:NIFTY` spot, or `NIFTY1!` *with* its switch date verified. Either way, compute SL and target from the futures fill.
9. **Stock futures (later):** check the daily `fo_secban.csv` and refuse new positions in ban; force an exit by T-1 of expiry; watch the lot-size changes between series.

---

## 6. Backtest data

| Source | NIFTY futures 1-minute, current contracts | Expired contracts | Notes | Source |
|---|---|---|---|---|
| Angel `getCandleData` (NFO) | Yes, 30 days per request, 2 req/s, 40/min | **No** ("as of now") | Live contracts include the mid and far month, whose history runs back to listing (thinner liquidity) | [F2][F3] |
| Angel, spot index (NSE 99926000) | Yes | n/a | Long 1-minute history of spot; model the basis separately | [F2] |
| Zerodha Kite | Live contracts only | Day candles only, via `continuous=1` | — | [F29] |
| Dhan API | 1-minute up to 5 years, **active contracts only** | No | — | [F30] |
| ICICI Breeze | Yes | Claims "3 years of Futures and Options historical data"; 1-minute | **UNVERIFIED** (search snippets; needs an ICICI account) | [F31] |
| Paid vendors (TrueData, Global Datafeeds) | Yes | Sold, as authorised NSE vendors | Pricing not researched | [F31] |
| TradingView export of `NIFTY1!` / `NIFTYZ2026` | Up to the plan's bar limit: 5k (Basic), 10k (Essential/Plus), **20k (Premium)**, 25k (Expert), 40k (Ultimate) intraday bars | Continuous series include past contracts, unadjusted unless B-ADJ is on | 20k 1-minute bars ≈ 53 sessions at 375 bars per day (≈ 51 at 390 from 7 Dec). "Download chart data" exports what the chart has loaded | [F24e][F24f] |

**Recommendation:**
1. Add the near-month and next-month NIFTY futures tokens to the **tick/candle recorder** now (Testing P0 in README), so that from now on we capture our own expired-contract history.
2. Backtest on spot 1-minute data plus a simple basis model, cross-checked against the TradingView `NIFTY1!` export for the overlapping window.
3. Buy vendor data only if the trader wants years of contract-accurate history.

---

## 7. What we can and cannot do (our setup: self-hosted, static IP, Angel SmartAPI, under 10 OPS)

| # | Action | Verdict | Notes | Source |
|---|---|---|---|---|
| 1 | Trade NIFTY/BANKNIFTY/FINNIFTY/MIDCPNIFTY/NIFTYNXT50 monthly futures via `exchange=NFO` | **CAN** | Needs the F&O segment activated on the account | [F1][F2] |
| 2 | Fixed lots per symbol | **CAN** | quantity = lots × the contract's `lotsize`; refresh daily | [F1][F2] |
| 3 | MARKET entry | **CANNOT rely on** | Exchange rejects algo market orders; Angel converts at ~0.5%/1% and may not fill | [F14][F2][F8] |
| 4 | Marketable LIMIT entry | **CAN** | Must stay within LPP (±2% index, ±3% stock) | [F14] |
| 5 | SL-L stop | **CAN** | Gap ≤ 2% (index) / 3% (stock) of trigger | [F14] |
| 6 | SL-M stop | **AVOID** | Allowed by NSE for futures; algo treatment at trigger and Angel behaviour UNVERIFIED | [F14][F2] |
| 7 | Extra intraday leverage on futures | **CANNOT** | INTRADAY margin = NRML | [F27][F28] |
| 8 | Pre-check margin before ordering | **CAN** | `margin/v1/batch` + `getRMS` | [F2] |
| 9 | One order above the freeze quantity (NIFTY 1800 units / 27 lots today) | **CANNOT** | Slice; the limit falls to 1200 above index 27,500 | [F1][F14] |
| 10 | Hold INTRADAY past 15:20 | **CANNOT** | Angel squares off at 15:20 (₹20/order); time after 7 Dec UNVERIFIED | [F4][F5][F6] |
| 11 | Trade 15:30–15:45 (from 7 Dec) | **CAN, risky** | ±3% band reset, orders outside cancelled; expiring index contracts closed | [F15] |
| 12 | Convert INTRADAY ↔ CARRYFORWARD | **CAN** | Full margin upfront; NFO payload UNVERIFIED | [F2][F4] |
| 13 | Protect a CARRYFORWARD position overnight with GTT | **CANNOT** | GTT is NSE/BSE, DELIVERY/MARGIN only | [F2] |
| 14 | Place a stop in the F&O pre-open (09:00–09:08) | **CANNOT** | SL and IOC not allowed in pre-open | [F14] |
| 15 | Hold index futures to expiry | **CAN** | Cash-settled at the final settlement price; not recommended (stops at 15:30, no spread benefit) | [F15][F17] |
| 16 | Hold stock futures to expiry | **CANNOT (by policy)** | Physical delivery at full contract value; Angel squares shorts after 15:10 | [F4][F9] |
| 17 | New positions in a ban-period stock | **CANNOT** | Reduce-only | [F4][F16][F20] |
| 18 | Live NFO ticks | **CAN** | WebSocket `exchangeType` 2 | [F2] |
| 19 | 1-minute history of live NFO contracts | **CAN** | 30 days per request | [F2] |
| 20 | History of expired NFO contracts from Angel | **CANNOT** | — | [F3] |
| 21 | Short futures intraday (v2 shorts) | **CAN** | Futures carry no cash-style short-sale restriction; physical-settlement rules apply to stock futures. Not researched in depth | [F4][F33] |
| 22 | Use a spot-index alert price for the futures band check | **CANNOT (as designed)** | The 0.36% basis breaks it; split signal and execution instruments | [F25][F26] |
| 23 | Exchange algo registration for futures | **NOT NEEDED** below 10 OPS | Same as cash | 01-regulation |

---

## 8. Current index futures contracts (from Angel's scrip master, 28 Nov 2026)

Tick size is in ₹ (the file stores paise). Freeze is Angel's `freeze_qty` field; the NSE limit is one less. All rows: `exch_seg NFO`, `instrumenttype FUTIDX`, `strike -1` [F1].

| Underlying | Symbol | Token | Lot | Tick (₹) | Freeze | Expiry |
|---|---|---|---|---|---|---|
| NIFTY | NIFTY29DEC26FUT | 58875 | 65 | 0.10 | 1801 | Tue 29 Dec 2026 |
| NIFTY | NIFTY25JAN27FUT | 54749 | 65 | 0.10 | 1801 | Mon 25 Jan 2027 |
| NIFTY | NIFTY23FEB27FUT | 67118 | 65 | 0.10 | 1801 | Tue 23 Feb 2027 |
| BANKNIFTY | BANKNIFTY29DEC26FUT | 58872 | 30 | 0.20 | 901 | 29 Dec 2026 |
| BANKNIFTY | BANKNIFTY25JAN27FUT | 54746 | 30 | 0.20 | 901 | 25 Jan 2027 |
| BANKNIFTY | BANKNIFTY23FEB27FUT | 67070 | 30 | 0.20 | 901 | 23 Feb 2027 |
| FINNIFTY | FINNIFTY29DEC26FUT | 58873 | 60 | 0.10 | 1801 | 29 Dec 2026 |
| FINNIFTY | FINNIFTY25JAN27FUT | 54747 | 60 | 0.10 | 1801 | 25 Jan 2027 |
| FINNIFTY | FINNIFTY23FEB27FUT | 67088 | 60 | 0.10 | 1801 | 23 Feb 2027 |
| MIDCPNIFTY | MIDCPNIFTY29DEC26FUT | 58874 | 120 | 0.05 | 2801 | 29 Dec 2026 |
| MIDCPNIFTY | MIDCPNIFTY25JAN27FUT | 54748 | 120 | 0.05 | 2801 | 25 Jan 2027 |
| MIDCPNIFTY | MIDCPNIFTY23FEB27FUT | 67089 | 120 | 0.05 | 2801 | 23 Feb 2027 |
| NIFTYNXT50 | NIFTYNXT5029DEC26FUT | 58877 | 25 | 0.20 | 601 | 29 Dec 2026 |
| NIFTYNXT50 | NIFTYNXT5025JAN27FUT | 54751 | 25 | 0.20 | 601 | 25 Jan 2027 |
| NIFTYNXT50 | NIFTYNXT5023FEB27FUT | 67120 | 25 | 0.20 | 601 | 23 Feb 2027 |

Spot index tokens for signal-side LTP: NIFTY `99926000`, BANKNIFTY `99926009` (`NSE`, `AMXIDX`) [F1]. NIFTYFPI futures also exist, and NSE waives their transaction charges until 28 Feb 2027 [F7].

**Stock futures examples** (`FUTSTK`) [F1]:

| Underlying | Dec 2026 (token, lot) | Jan 2027 (token, lot) | Feb 2027 (token, lot) | Tick (₹) | Freeze |
|---|---|---|---|---|---|
| RELIANCE | 59097, 500 | 55121, 500 | 67655, 500 | 0.10 | 20001 |
| HDFCBANK | 58979, **650** | 54958, **750** | 67337, 750 | 0.05 | 30001 |
| TCS | 59132, **225** | 55151, **250** | 67720, 250 | 0.10 | 10001 |
| SBIN | 59109, 750 | 55127, 750 | 67661, 750 | 0.05 | 22501 |
| KALYANKJIL (our backtest symbol) | 59011, 1350 | 55039, 1350 | 67370, 1350 | 0.05 | 40501 |

---

## 9. Open questions for Angel support

1. **F&O intraday square-off time from 7 Dec 2026.** NSE extends F&O to 15:45, and expiring index contracts stop at 15:30. Will Angel's 15:20 auto square-off for NFO INTRADAY change? Is it earlier on expiry day?
2. **MARKET orders on NFO via SmartAPI.** Are they converted under MPP (~0.5% for index futures, ~1% for stock futures) or rejected? What happens to the unfilled remainder?
3. **`STOPLOSS_MARKET` on NFO futures via API.** Is it accepted? At trigger, is it sent as a protected limit, or does NSE's algo market-order rejection hit it?
4. **Quantity semantics.** Confirm that `quantity` for NFO is in units (lots × lotsize). Confirm that `freeze_qty` in the scrip master is the exchange freeze + 1. Does Angel auto-slice orders above the freeze limit?
5. **`margin/v1/batch` for a single FUTIDX leg.** Does it return SPAN+exposure for both `INTRADAY` and `CARRYFORWARD`? Does it include the MPP provisional block?
6. **`getRMS` for F&O headroom.** Which field (`net`, `availablecash`, `availablelimitmargin`) is the F&O-usable margin, and does it include pledged collateral?
7. **Physical settlement of long stock futures.** Does Angel auto-square long stock futures on or before expiry, and at what time? What is the delivery-margin schedule for futures?
8. **`convertPosition` for NFO.** What is the exact payload: `instrumenttype` = `FUTIDX`? `boardlotsize` = lot? `quantity` in units?
9. **Expired NFO history.** Is `getCandleData` still unavailable for expired futures (moderator answer dated Jan 2024)?
10. **Ban-period securities.** What error code does SmartAPI return for a fresh order in a ban-period stock?
11. **The tech-savvy undertaking** (NSE/INSP/77559). Does it cover the F&O segment as well, and is anything separate needed to enable NFO for an existing static-IP API key?
12. **The 15:30 band reset.** Will Angel cancel or modify our resting SL-L and target orders that fall outside the new ±3% band, and will it send an order-update event?

---

## 10. Sources

| ID | Source | URL | Date | Type |
|---|---|---|---|---|
| F1 | Angel One OpenAPI scrip master (live JSON, 160,733 rows) | https://margincalculator.angelbroking.com/OpenAPI_File/files/OpenAPIScripMaster.json | Downloaded 28 Nov 2026 18:07 IST | PRIMARY |
| F2 | Angel SmartAPI documentation (single page): Order Constants, Place Orders (MPP), Convert Position, Get Position, RMS, WebSocket 2.0, Historical, getOIData, Margin Calculator, Rate Limit, GTT, CAS section | https://smartapi.angelbroking.com/docs/Orders | Undated; read 28 Nov 2026 | PRIMARY |
| F3 | SmartAPI forum t/4012, moderator replies "We do not provide historical data of expired F&O contracts" | https://smartapi.angelone.in/smartapi/forum/topic/4012 | 15 Jan 2024 | PRIMARY (broker staff), *stale* |
| F4 | Angel One Risk Management Policy (intraday square-off table, 80% MTM rule, derivatives auto square-off, ban period, physical settlement) | https://www.angelone.in/riskpolicy | Undated; read 28 Nov 2026 | PRIMARY |
| F5 | Angel support "Square Off" (F&O 3:20 pm) | https://www.angelone.in/support/your-orders/square-off | Undated | PRIMARY |
| F6 | Angel support "Auto Square Off Charges" (₹20 per executed order) | https://www.angelone.in/support/charges-and-cashbacks/auto-square-off-charges | Undated | PRIMARY |
| F7 | Angel brokerage and charges page (F&O ₹20/order; futures STT 0.05% sell; NSE txn 0.0018299%; stamp 0.002%; SEBI ₹10/cr; GST 18%; NIFTYFPI waiver) | https://www.angelone.in/exchange-transaction-charges | Read 28 Nov 2026 | PRIMARY |
| F8 | Angel One, "Market Price Protection (MPP) on Angel One" (index futures ~0.5%, stock futures ~1%) | https://www.angelone.in/news/product-updates/market-price-protection-mpp-on-angel-one-safeguarding-your-orders | Updated 18 Jun 2026 | PRIMARY |
| F9 | Angel Knowledge Center, "Physical settlement: Futures & Options Contracts" | https://www.angelone.in/knowledge-center/derivatives/settlement-procedure | Undated | PRIMARY (broker educational) |
| F10 | NSE/FAOP/70616 "Revision in Market Lot of Derivative Contracts on Indices" | https://nsearchives.nseindia.com/content/circulars/FAOP70616.pdf | 3 Oct 2025 | PRIMARY |
| F11 | NSE/FAOP/68747 "Revision in Expiry Day of Index and Stock Derivatives Contracts – Update" | https://nsearchives.nseindia.com/content/circulars/FAOP68747.pdf | 25 Jun 2025 | PRIMARY |
| F12 | NSE Equity Derivatives contract specifications (expiry rule, tick ladder NSE/FAOP/67135, 10% operating range) | https://www.nseindia.com/static/products-services/equity-derivatives-contract-specifications | Updated 11 Aug 2026 | PRIMARY |
| F13 | NSE Equity Derivatives "Price Bands" | https://www.nseindia.com/products-services/equity-derivatives-price-bands | Updated 3 Jan 2023 | PRIMARY |
| F14 | NSE/FAOP/73928 "F&O Consolidated Circular" (§1.9 freeze; pre-open; dynamic band flexing; MPP for futures; LPP §E; SL-L gap validation; §F algo market-order pre-emptive cancellation; §G NNF/Algo ID). Copy on a compliance vendor's CDN | https://avantiscdnprodstorage.blob.core.windows.net/legalupdatedocs/55288/NSE-issued-the-F-O-Consolidated-Circular-APRIL282026.pdf | 28 Apr 2026 | PRIMARY (mirror) |
| F15 | NSE/CMTR/77355 with Annexure B "FAQs for CM and FO for CAS 2.0" (F&O to 15:45; expiring index to 15:30; ±3% futures band reset; closing and final settlement prices) | https://nsearchives.nseindia.com/content/circulars/CMTR77355.zip | 6 Nov 2026 (effective 7 Dec 2026) | PRIMARY |
| F16 | SEBI/HO/MRD/TPD-1/P/CIR/2025/79 "Measures for Enhancing Trading Convenience and Strengthening Risk Monitoring in Equity Derivatives" (copy on the CSE site) | https://www.cse-india.com/upload/upload/May_292025.pdf | 29 May 2025 | PRIMARY (mirror) |
| F17 | NSE Clearing NCL/CMPT/66047 "Removal of calendar spread treatment on the Expiry Day" (effective 10 Feb 2025; cites SEBI 2024/132) | https://nsearchives.nseindia.com/content/circulars/CMPT66047.pdf | 9 Jan 2025 | PRIMARY |
| F18 | NSE/SURV/67436 "SOP – Intraday Position Monitoring for Index Derivatives" (from 1 Apr 2025; 4 snapshots; no penalty) | https://nsearchives.nseindia.com/content/circulars/SURV67436.pdf | 3 Apr 2025 | PRIMARY |
| F19 | NSE/FA/73061 "Revision in Transaction Charges" (equity futures ₹182.99/cr + IPFT ₹0.01/cr from 1 Mar 2026) | https://nsearchives.nseindia.com/content/circulars/FA73061.pdf | 27 Feb 2026 | PRIMARY |
| F20 | NSE "Securities in Ban For Trade Date 30-NOV-2026" | https://nsearchives.nseindia.com/content/fo/fo_secban.csv | Read 28 Nov 2026 | PRIMARY |
| F21 | ICICI Direct, "STT Changes in Budget 2026: What F&O Traders Need to Know" (futures 0.02% → 0.05% from 1 Apr 2026) | https://www.icicidirect.com/futures-and-options/articles/stt-changes-in-budget-2026-what-f-o-traders-need-to-know | 2026 | SECONDARY (broker) |
| F23 | Groww, "SEBI Removes Calendar Spread Margin Benefit for Single-Stock Derivatives on Expiry Day from May 05, 2026" (cites the SEBI circular of 5 Feb 2026) | https://groww.in/blog/sebi-removes-calendar-spread-margin-benefit-expiry-day | 25 May 2026 | SECONDARY |
| F24 | TradingView Help Center: (a) "What are 1! and 2! continuous futures contracts?" 43000483493; (b) "How is the switching date of contracts determined…" 43000691027; (c) "Switching continuous futures contracts" 43000689313; (d) "How can I enable backadjustment…" 43000685266; (e) "Historical intraday data: bars and limits explained" 43000480679; (f) "How to export chart data" 43000537255 | https://in.tradingview.com/support/solutions/43000483493/ (and the others by ID) | Undated; read 28 Nov 2026 | PRIMARY (vendor docs) |
| F25 | TradingView symbol page NSE:NIFTY1! (contract list NIFTYZ2026/F2027/G2027, pointvalue 65, pricescale 10, price 25,699.3) | https://in.tradingview.com/symbols/NSE-NIFTY1!/ | Read 28 Nov 2026 | PRIMARY (vendor) |
| F26 | Yahoo Finance chart API, ^NSEI daily OHLC 27 May – 27 Nov 2026 (ATR and gap statistics computed by us; last close 25,607.20) | https://query1.finance.yahoo.com/v8/finance/chart/%5ENSEI?range=6mo&interval=1d | Read 28 Nov 2026 | SECONDARY (data) |
| F27 | Zerodha Z-Connect, "Intraday leverages reduced across the board" (F&O MIS margin = SPAN+Exposure) | https://zerodha.com/z-connect/general/intraday-leverages-reduced-across-the-board | 2 Jan 2020 | SECONDARY (broker), *stale but the rule is still in force* |
| F28 | Zerodha public futures-margin feed (NIFTY MIS = NRML ≈ 11.3%) | https://api.kite.trade/margins/futures | Snapshot covering Apr–Jun 2026 contracts | SECONDARY, *stale* |
| F29 | Kite Connect forum d/15660 (expired futures: day candles via continuous only) | https://kite.trade/forum/discussion/15660 | Dec 2025 | PRIMARY (broker staff) |
| F30 | Dhan support, "How can I retrieve data for expired futures contracts using the APIs?" | https://dhan.co/support/platforms/dhanhq-api/how-can-i-retrieve-data-for-expired-futures-contracts-using-the-apis/ | Undated | PRIMARY (broker) |
| F31 | Search snippets: ICICI Breeze "3 years of Futures and Options historical data"; r/algotrading on Breeze 1-minute expired data; TrueData and Global Datafeeds home pages | (SERP 28 Nov 2026) | — | SECONDARY, UNVERIFIED |
| F32 | Search snippets on NIFTY rollover (~73–80% final; roll cost 0.59%) | (SERP 28 Nov 2026) | Nov 2026 | SECONDARY, UNVERIFIED |
| F33 | Zerodha support, "What is Zerodha's policy on the physical settlement of equity derivatives on expiry?" | https://support.zerodha.com/category/trading-and-markets/trading-faqs/f-otrading/articles/policy-on-physical-settlement | Undated | SECONDARY (another broker) |
| F34 | OpenAlgo `broker/angel/mapping/transform_data.py` (quantity passed through) | https://github.com/marketcalls/openalgo | Read 28 Nov 2026 (prior pass) | SECONDARY (code) |
| F35 | Search snippets from SmartAPI forum t/3038 and t/3758 ("quantity should be … a multiple of lot size"); both threads now return 404 | https://smartapi.angelone.in/smartapi/forum/topic/3038 | Undated | SECONDARY, UNVERIFIED |
| F36 | Press summaries of SEBI/HO/MRD/TPD-1/P/CIR/2024/132 (Hindustan Times, Hans India). The SEBI primary did not resolve from our host | https://www.hindustantimes.com/business/sebi-tightens-f-o-rules-to-curb-derivatives-market-frenzy-what-has-changed-101727837635751.html | Oct 2024 | SECONDARY |
| F37 | NSE/FAOP/76827 (mock of 10 Oct 2026; NNF-Algo ID validation live from 12 Oct 2026 per NSE/FAOP/76748) | https://nsearchives.nseindia.com/content/circulars/FAOP76827.pdf | 9 Oct 2026 | PRIMARY |
| F38 | QuantPower, "TradingView Algo Trading in India" (charting the index while trading derivatives) | https://quantpower.tech/tradingview-algo-trading | Read 28 Nov 2026 | SECONDARY |

**Gaps and caveats:**
- The SEBI site (sebi.gov.in) did not resolve from the VM, so SEBI's 2024 and Feb 2026 circulars were read only through exchange or press copies.
- The NSE circular behind the Jan 2027 stock lot changes was not located.
- The Finance Act 2026 text for STT was not fetched; Angel's price list is the evidence.
- An item from pareeksha.in (6 Oct 2026) describing "new" SEBI index-derivative measures repeats the Oct 2024 measures nearly verbatim and was **discarded as unreliable**.
- Search hits about an "NSE trading hours to 4 pm from Jan 2027" are about the **Nairobi** Securities Exchange (CMA approval) and are not relevant.
- The margin per lot is an estimate. Confirm it with `margin/v1/batch` after login (we did not log in to Angel, per the brief).
