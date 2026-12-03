# 02 — MCX on Angel One SmartAPI and TradingView

Research date: Thu 3 Dec 2026. Scope: MCX commodity **futures** through Angel One SmartAPI, driven by TradingView alerts, intraday first. Exchange-level MCX rules (contract specifications, DPR, session calendar, MCX algo circulars) belong to the exchange report in this folder; this file covers the **broker (Angel)** and **signal (TradingView)** sides, plus the local scrip master.

Method:
- All web access went through the crawl4ai skill: the fetch core, `fetch_urls.py`, Bright Data SERP, and `http_client.py` for raw GitHub files and one TradingView scanner call.
- SmartAPI forum threads were read through the forum's public topic JSON (`/smartapi/forum/api/topic/<id>`). The forum search needs a login, so topics were enumerated through `/api/category/<cid>` (635 topics, up to 3 Dec 2026).
- **No Angel API was contacted.** The MCX rows come from the scrip master already on disk.
- Scratch files are in `/tmp/mcx-angel/`.

Markers: `[M#]` are source IDs (§13) and `[F#]` are sources from `../2026-11-28-algo/06-futures.md`. **UNVERIFIED** marks a claim with no primary source. **CONTRADICTION** marks sources that disagree. **CANARY** marks something only a live session can settle.

Clock note: this VM runs on UTC. Times below are IST unless marked.

---

## 0. Executive summary

1. **The order quantity is in the master's `lotsize` units (lots × `lotsize`), the same rule as NFO.** But on MCX, **`lotsize` is not the rupee multiplier**.
   - Angel staff told users to send Natural Gas quantity 1250 and to use "the lot size mentioned in our instrument file", because Tradetron "has not referred to our MCX multiplier" [M3][M4]. A 2025 user payload sends SILVERM quantity 5, its `lotsize` [M6].
   - For GOLD, `lotsize` is **1** (one 1 kg lot), while ₹ per ₹1 move per lot is **100**. For GOLDM, `lotsize` is **100** (grams), while ₹ per ₹1 move is **10**. ZINC, LEAD and ALUMINIUM have `lotsize` **5** (tonnes) but ₹5,000 per ₹1 move [M1][M32].
   - **BasTrade needs a per-commodity price multiplier that the scrip master does not carry.** Any `(exit − entry) × qty` P&L, risk or max-loss computation is wrong for 12 of the 29 MCX futures underlyings (§1.4).
2. **MCX rows in the master:**
   - `exch_seg: "MCX"`, `instrumenttype: "FUTCOM"`: 163 rows over 29 underlyings. There is also `FUTIDX` (6 rows: MCXBULLDEX and MCXMETLDEX), `OPTFUT`, `OPTIDX`, `AMXIDX` (17 MCX indices) and `COMDTY` (400 spot rows) [M1].
   - The symbol is `<NAME><DD><MMM><YY>FUT` (for example `CRUDEOIL18DEC26FUT`) and the expiry is `DDMMMYYYY`, both exactly as on NFO. `tick_size` is in paise, as on NFO.
   - **`strike` is `"0.000000"` on MCX futures, against `"-1.000000"` on NFO** [M1].
3. **Do not confuse MCX with NCO.** The same master has an `NCO` (NSE commodity) segment, and 18 of its futures underlyings share names with MCX (CRUDEOIL, GOLDM, NATURALGAS, …). NCO uses a different symbol format (`NATURALGAS27APRFUT`).
   - A forum user sent an NCO token and symbol with `exchange: "MCX"` and got "invalid symboltoken" [M8][M1].
   - The resolver must filter on `exch_seg === "MCX"` and `instrumenttype ∈ {FUTCOM, FUTIDX}`, never on `name` alone.
4. **The bullion near month is a trap today.**
   - In the master, GOLD, GOLDM and SILVER's nearest contracts expire **tomorrow, 4 Dec 2026**, and SILVERM's nearest is **Feb 2027** [M1].
   - Angel **blocks commodity contracts for trading five days before the staggered-delivery period**. It also blocks fresh positions from the tender day, and liquidates longs on the first tender day [M21].
   - TradingView has already moved `GOLD1!` to Feb, `GOLDM1!` to Jan and `SILVER1!` to Mar [M32].
   - A "nearest unexpired contract" rule (what `resolveFuture` does for NFO) would choose a contract Angel refuses. MCX needs a per-commodity "last tradable day at Angel" rule.
5. **Angel's MCX intraday auto square-off is 15 minutes before the scheduled close:**
   - **23:15** when MCX closes at 23:30 (US daylight-saving months);
   - **23:40** when it closes at 23:55 (the rest of the year, and therefore today) [M21][M22].
   - **On MCX option-expiry ("devolvement") days it is 45 minutes before the close, for all intraday positions in all contracts** [M21]. The master lists six such dates in December 2026 alone (16, 23, 28, 29, 30 and 31 Dec; §1.9). The fee is ₹20 per executed order [M23].
   - Agri: "Currency & Commodity Agro 4.45 pm" [M21] (ambiguous; see §4).
6. **Order types and protection:**
   - A MARKET order is converted to a LIMIT under Angel's MPP [M2][M18].
   - Angel's own pages disagree on the commodity MPP (**CONTRADICTION**): Gold 0.5% and Crude 1% in the risk policy [M21]; "~1%" for all MCX futures in the 18 Jun 2026 article [M24].
   - IOC is "not allowed for commodities segment" [M2]. ROBO (bracket) orders are not available for commodities [M7][M28]. GTT over the API is NSE/BSE only [F2].
   - **Plan on a marketable LIMIT entry and an SL-L stop, as on NFO.** SL-M on MCX is **UNVERIFIED** (CANARY).
7. **Products:** `INTRADAY` (MIS) and `CARRYFORWARD` (NRML). Both appear in real MCX payloads on the forum [M6][M8]; the enum is in the docs [M2].
8. **WebSocket:**
   - MCX is `exchangeType` **5 (`mcx_fo`)**, in the docs [M2] and in the official SDK [M10]. Modes 1–3 (LTP, Quote, SnapQuote) apply; mode 4 (20-depth) is NSE-cash only in the SDK [M10].
   - Prices are in paise (÷100) [M2].
   - **BasTrade's `EXCHANGE_TYPE` map knows only NSE, NFO and BSE** (`src/broker/feedPlan.ts:25`).
9. **Margins:** `margin/v1/batch` lists `MCX` as an exchange [M2]. The `qty` note ("units in a lot") is written for NFO only, and the response has no explicit exposure field.
   - Since April 2026 the margin call needs `orderType` and fails on MARKET; LIMIT works [M14]. BasTrade already sends LIMIT.
   - Angel reserves the right to demand margin above the exchange's for commodities [M21].
10. **Candles:** `getCandleData` takes `exchange: "MCX"` with the same intervals [M2].
    - **There is no data for expired contracts** [M11][M12].
    - **The 1-minute request is capped at 8000 records** [M12]. With MCX's roughly 870–895-minute day, one request covers **about 9 trading days**, not the documented 30.
    - Rate-limit 403s (AB1021) on `getCandleData` have been widely reported from July to December 2026 [M15].
11. **Costs (Angel):**
    - Brokerage is ₹20 per executed order.
    - **CTT is 0.01% on the sell side, non-agri only.**
    - MCX transaction charges are 0.00210%. Stamp duty is 0.002% on the buy side. The SEBI fee is ₹10 per crore. GST is 18% [M25].
    - A CRUDEOIL round trip costs about **₹184 (1.8 points, 2.3% of a 1% stop)**. CRUDEOILM costs **₹61 (6.1 points, 7.6% of a 1% stop)**, because brokerage dominates on mini contracts (§7).
12. **TradingView MCX data is real-time and free.**
    - TradingView's data-coverage page lists MCX as "Real-time only … Free", while NSE is "Delayed 15 min … Included in paid plans" [M30].
    - An anonymous call to TradingView's scanner returns `update_mode: "streaming"` for every MCX symbol tested, against `"delayed_streaming_900"` for `NSE:NIFTY1!` [M31]. **Delay is not a risk for MCX signals.**
13. **TradingView symbols:**
    - Continuous: `MCX:CRUDEOIL1!`, `MCX:GOLDM1!`. Single contracts: `MCX:CRUDEOILZ2026`, `MCX:GOLDMF2027`, with standard month codes [M32].
    - `{{exchange}}` renders `MCX` and `{{ticker}}` renders `CRUDEOIL1!` or `CRUDEOILZ2026`. **A delayed symbol's exchange gets a `_DL`/`_DLY` suffix** [M33], which gives BasTrade a free stale-data guard.
    - **Pine v6 `syminfo.current_contract` returns the real contract behind a `1!` chart** [M42]. The indicator can therefore tell BasTrade which month produced the signal.
14. **Activation:**
    - The commodity segment is requested in the app (Account → Profile → Manage Segment), with **financial proof if the account holds no equity**: a 6-month bank statement, salary slip, ITR, Form 16, demat statement or passbook. It is e-signed with Aadhaar and **processed in 3 working days** [M26].
    - "Exchange not enabled" on MCX means the **electronic contract note (ECN) consent** is missing [M27].
15. **Outside MCX, but urgent:**
    - Angel's live SmartAPI docs now list **new auto square-off times from 7 Dec 2026: equity MIS 15:25, F&O 15:23, Equity/F&O robo 15:10** [M2]. These supersede the 15:20 F&O time in `06-futures.md`.
    - TradingView serves `NSE:NIFTY1!` **15 minutes delayed** to an unentitled session [M31]. If the trader's TradingView account lacks NSE real-time, the NFO signals are late today.

---

## 1. The scrip master's MCX rows

Source: `/home/prince/BasTrade/data/scripmaster.json`, last written 3 Dec 2026 11:40 UTC (17:10 IST), 164,822 rows, read-only from a copy [M1]. Rows per `exch_seg`: BFO 41,823; NFO 38,517; **NCO 29,397**; **MCX 18,006**; BSE 12,987; CDS 11,768; NSE 10,210; NCDEX 2,114.

### 1.1 MCX row counts by `instrumenttype`

| `instrumenttype` | Rows | What it is |
|---|---|---|
| `OPTFUT` | 16,700 | Options on commodity futures (SILVER, SILVERM, GOLD, CRUDEOIL(M), GOLDM, NATURALGAS, NATGASMINI, COPPER, ZINC) |
| `OPTIDX` | 720 | Options on MCXBULLDEX |
| `COMDTY` | 400 | Spot or reference rows, for example `GOLDCOM` token 114 with `freeze_qty` 99999999. Not tradeable futures |
| **`FUTCOM`** | **163** | **Commodity futures, 29 underlyings** |
| `AMXIDX` | 17 | MCX indices, tokens `99920000`–`99920016` (MCXCRUDEX, MCXGOLDEX, MCXBULLDEX, MCXMETLDEX, MCXCOMDEX, …) |
| `FUTIDX` | 6 | Index futures: MCXBULLDEX (lot 15) and MCXMETLDEX (lot 40), 3 expiries each |

No MCX row looks like a test instrument. The NSE and NFO masters carry `<n>NSETEST` rows, and NCO carries `11NSETEST`; MCX has none [M1].

### 1.2 Field formats: MCX against NFO

| Field | MCX futures | NFO futures (what BasTrade parses today) | Source |
|---|---|---|---|
| `exch_seg` | `MCX` | `NFO` | [M1] |
| `instrumenttype` | `FUTCOM` (commodity), `FUTIDX` (MCX index futures) | `FUTIDX`, `FUTSTK` | [M1] |
| `symbol` | `<NAME><DD><MMM><YY>FUT`, for example `CRUDEOIL18DEC26FUT`, `SILVER10031DEC26FUT`. All 169 FUTCOM and FUTIDX rows match `name + DDMMMYY + FUT` exactly | Same pattern (`NIFTY29DEC26FUT`) | [M1] |
| `name` | The underlying (`CRUDEOIL`, `GOLDM`) | Same | [M1] |
| `expiry` | `DDMMMYYYY` upper case (`18DEC2026`) | Same | [M1] |
| **`strike`** | **`"0.000000"`** | **`"-1.000000"`** | [M1] |
| `lotsize` | A string, in the **exchange's trading unit**: barrels, grams, kg, tonnes, mmBtu, bales. It is not uniform across commodities (§1.4) | Units (shares or index units) | [M1] |
| `tick_size` | Paise. `100.000000` = ₹1 (CRUDEOIL, GOLD), `10.000000` = ₹0.10 (NATURALGAS), `5.000000` = ₹0.05 (COPPER, ZINC), `1000.000000` = ₹10 (COTTON). It matches TradingView's `minmov/pricescale` for every commodity checked | Paise | [M1][M32] |
| `freeze_qty` | Present on every FUTCOM row, in the same unit as `lotsize` (CRUDEOIL 10000, GOLD 10, GOLDM 10000) | Present (NIFTY 1801 = exchange limit + 1) | [M1] |
| `is_cas_enabled` | `false` on every MCX row | `false` | [M1] |

### 1.3 Examples (live rows, 3 Dec 2026)

| Underlying | Nearest symbol / token / expiry | Next symbol / token | `lotsize` | `tick_size` (paise) | `freeze_qty` | Expiry cycle in the master |
|---|---|---|---|---|---|---|
| CRUDEOIL | `CRUDEOIL18DEC26FUT` / 576264 / Fri 18 Dec 2026 | `CRUDEOIL19JAN27FUT` / 580377 | 100 | 100 | 10000 | Monthly, around the 18th–21st. 10 contracts out to Mar 2028 |
| CRUDEOILM | `CRUDEOILM18DEC26FUT` / 576265 | `CRUDEOILM19JAN27FUT` / 580378 | 10 | 100 | 10000 | Same as CRUDEOIL |
| GOLD | `GOLD04DEC26FUT` / 495213 / **Fri 4 Dec 2026** | `GOLD05FEB27FUT` / 559933 | **1** | 100 | 10 | Bi-monthly (Feb, Apr, Jun, Aug, Oct, Dec) |
| GOLDM | `GOLDM04DEC26FUT` / 575011 / **Fri 4 Dec 2026** | `GOLDM05JAN27FUT` / 578779 | **100** | 100 | 10000 | Monthly, around the 5th |
| SILVERM | `SILVERM26FEB27FUT` / 564620 / Fri 26 Feb 2027 | `SILVERM30APR27FUT` / 572773 | 5 | 100 | 600 | Bi-monthly (Feb, Apr, Jun, Aug, Nov) |
| NATURALGAS | `NATURALGAS28DEC26FUT` / 578249 / Mon 28 Dec 2026 | `NATURALGAS25JAN27FUT` / 581135 | 1250 | 10 | 60000 | Monthly, late month |
| COPPER | `COPPER31DEC26FUT` / 581714 / Thu 31 Dec 2026 | `COPPER29JAN27FUT` / 587161 | 2500 | 5 | 70000 | Monthly, last business day |
| ZINC | `ZINC31DEC26FUT` / 581719 | `ZINC29JAN27FUT` / 587164 | **5** | 5 | 100 | Monthly, last business day |
| SILVER | `SILVER04DEC26FUT` / 495214 / **Fri 4 Dec 2026** | `SILVER05MAR27FUT` / 564619 | 30 | 100 | 600 | Every two to three months |
| SILVERMIC | `SILVERMIC26FEB27FUT` / 574843 | `SILVERMIC30APR27FUT` / 581709 | 1 | 100 | 600 | Bi-monthly |
| NATGASMINI | `NATGASMINI28DEC26FUT` / 578250 | `NATGASMINI25JAN27FUT` / 581136 | 250 | 10 | 60000 | Monthly |
| NICKEL | `NICKEL16DEC26FUT` / 581720 | `NICKEL20JAN27FUT` / 584324 | 250 | 10 | 24000 | Monthly, mid-month |

All rows are from [M1]. The full FUTCOM dump (163 rows) is in `/tmp/mcx-angel/futcom.txt`.

**Expiry weekdays are not fixed.** Unlike NFO's last Tuesday, MCX expiries fall on any weekday (CRUDEOIL: Fri 18 Dec, Tue 19 Jan, Fri 19 Feb, Mon 19 Apr …) [M1]. **Read the expiry from the master; never compute it.**

### 1.4 `lotsize` is not the rupee multiplier

TradingView publishes `pointvalue`, defined as "the number of units included in a single contract" when the chart shows the price of one unit [M42]. This is the ₹ P&L per 1.0 price move per lot. The table compares it with Angel's `lotsize` [M1][M32]:

| Underlying | Angel `lotsize` | TradingView `pointvalue` (₹ per 1.0 move per lot) | Multiplier per `lotsize` unit (`pointvalue ÷ lotsize`) | Exchange trading unit (for reading the numbers) |
|---|---|---|---|---|
| **GOLD** | 1 | 100 | **100** | 1 kg, quoted per 10 g |
| **GOLDM** | 100 | 10 | **0.1** | 100 g, quoted per 10 g |
| **GOLDTEN** | 10 | 1 | **0.1** | 10 g |
| **GOLDGUINEA** | 8 | 1 | **0.125** | 8 g |
| GOLDPETAL | 1 | 1 | 1 | 1 g |
| SILVER | 30 | 30 | 1 | 30 kg, quoted per kg |
| SILVERM | 5 | 5 | 1 | 5 kg |
| SILVERMIC | 1 | 1 | 1 | 1 kg |
| **SILVER100** | 100 | 10 | **0.1** | 100 g |
| CRUDEOIL | 100 | 100 | 1 | 100 bbl |
| CRUDEOILM | 10 | 10 | 1 | 10 bbl |
| NATURALGAS | 1250 | 1250 | 1 | 1250 mmBtu |
| NATGASMINI | 250 | 250 | 1 | 250 mmBtu |
| COPPER | 2500 | 2500 | 1 | 2500 kg |
| **ZINC / LEAD / ALUMINIUM** | 5 | 5000 | **1000** | 5 t, quoted per kg |
| **ZINCMINI / LEADMINI / ALUMINI** | 1 | 1000 | **1000** | 1 t, quoted per kg |
| NICKEL | 250 | 250 | 1 | 250 kg |
| MENTHAOIL | 360 | 360 | 1 | 360 kg |
| CARDAMOM | 100 | 100 | 1 | 100 kg |
| COTTON | 25 | 25 | 1 | — |
| KAPAS | 4 | 4 | 1 | — |
| ELECDMBL | 50 | 50 | 1 | 50 MWh |
| STEELREBAR | 5 | 5 | 1 | — |
| MCXBULLDEX / MCXMETLDEX (FUTIDX) | 15 / 40 | 15 / 40 | 1 | Index × multiplier |

What follows:
- **Order quantity = lots × `lotsize`.** The order is in the master's units: GOLD 1 lot → `quantity: "1"`, GOLDM 1 lot → `"100"`, ZINC 1 lot → `"5"`. Evidence: [M3][M4][M6]. CANARY for 2026.
- **P&L per lot = Δprice × `pointvalue`.** This is not Δprice × `lotsize`. For GOLD, `lotsize` understates P&L 100×; for GOLDM it overstates it 10×; for ZINC it understates it 1000×.
- **BasTrade must store `pointValue` (or `priceMultiplier`) per MCX underlying.** The master does not carry it. TradingView's value agrees with the exchange's trading unit in every case checked. The exchange report should confirm it from MCX contract specifications.
- Angel's position and order-book rows carry `multiplier`, `priceden`, `pricenum`, `genden` and `gennum` fields. The docs show them only as `-1` or `1` for equity samples [M2]. Whether they carry the MCX multiplier is a CANARY item (it needs one filled position).

### 1.5 Near and next contracts today, and the bullion trap

| Underlying | Angel's nearest (master) | TradingView `1!` front contract | Agree? |
|---|---|---|---|
| CRUDEOIL / CRUDEOILM | Dec 2026 (18 Dec) | `CRUDEOILZ2026` / `CRUDEOILMZ2026` | Yes |
| NATURALGAS / NATGASMINI | Dec 2026 (28 Dec) | `NATURALGASZ2026` / `NATGASMINIZ2026` | Yes |
| COPPER, ZINC, ALUMINIUM, LEAD, NICKEL | Dec 2026 | `…Z2026` | Yes |
| **GOLD** | **`GOLD04DEC26FUT` (expires tomorrow)** | **`GOLDG2027` (Feb)** | **No** |
| **GOLDM** | **`GOLDM04DEC26FUT` (expires tomorrow)** | **`GOLDMF2027` (Jan)** | **No** |
| **SILVER** | **`SILVER04DEC26FUT` (expires tomorrow)** | **`SILVERH2027` (Mar)** | **No** |
| SILVERM / SILVERMIC | Feb 2027 | `SILVERMG2027` / `SILVERMICG2027` | Yes |

Sources: [M1][M32].

Angel's risk policy for commodities says [M21]:
- "Contracts would be blocked for trading five days prior to the staggered period."
- "Clients are blocked for take fresh position on Tender day till Expiry date. Any Long open position will be liquidated on 1st day of the Tender period."
- "Any short side open position will liquidate on Expiry Day."

An intraday system that trades both sides (v2: BUY opens a long, SELL opens an MIS short) therefore must **not** pick a bullion contract that is inside Angel's block window. Longs are liquidated on tender day 1, shorts on expiry day, and fresh positions on either side are blocked from the tender day. The exact first blocked day per contract depends on MCX's staggered-delivery calendar (exchange report). Its relation to "five days prior" is **UNVERIFIED**, and is Angel question 5.

### 1.6 `freeze_qty`

`freeze_qty` is present on every MCX futures row, in `lotsize` units [M1]. Examples:

| Underlying | `freeze_qty` | Equivalent lots |
|---|---|---|
| CRUDEOIL, CRUDEOILM | 10000 | 100 and 1000 lots |
| GOLD | 10 | 10 lots |
| GOLDM | 10000 | 100 lots |
| SILVER, SILVERM | 600 | 20 and 120 lots |
| NATURALGAS | 60000 | 48 lots |
| COPPER | 70000 | 28 lots |
| ZINC, LEAD | 100 | 20 lots |

**Semantics differ from NFO, probably.** On NFO the value reads as the exchange limit + 1 (NIFTY 1801 against 1,800) [F1][F14]. On MCX the numbers look like the exact exchange maximum order size: round numbers, and a press report gives GOLDM options a 100-lot maximum order [M40]. **UNVERIFIED** (Angel question 10).

BasTrade's NFO rule caps an order at `freezeQty − 1` units. For CRUDEOIL that allows floor(9999 / 100) = 99 lots, not 100: conservative, harmless at fixed small lot counts.

### 1.7 The NCO collision

`NCO` (NSE commodity futures and options) rows share names with MCX for 18 underlyings: ALUMINI, ALUMINIUM, COPPER, CRUDEOIL, CRUDEOILM, GOLD, GOLDGUINEA, GOLDM, LEAD, LEADMINI, NATGASMINI, NATURALGAS, NICKEL, SILVER, SILVER100, SILVERM, ZINC and ZINCMINI [M1].

NCO rows differ:
- `instrumenttype` is `FUTENR`, `FUTBLN` or `FUTBAS`;
- the symbol has no day (`NATURALGAS27APRFUT`, `GOLD1G27JANFUT`);
- the strike is `-1.000000`;
- the lot size is `1`.

The forum case [M8] is exactly this mix-up: token 121745 and symbol `NATGASMINI26APRFUT` (an NCO-format row) sent with `exchange: "MCX"` came back as "invalid symbol token". **Filter by `exch_seg` first.**

### 1.8 Indices and spot rows (signal-side LTP)

- The MCX indices are `AMXIDX` rows on `exch_seg: "MCX"`, tokens `99920000` (MCXCRUDEX) to `99920016` (MCXMETAL). Angel's 2023 announcement shows `getLtpData` for MCXCRUDEX on `exchange: "MCX"` [M13][M1].
- `COMDTY` rows (`GOLDCOM` token 114 and so on) look like exchange spot or reference prices. Whether they stream on the WebSocket is **UNVERIFIED** (CANARY).
- **There is no "spot" counterpart for crude or bullion of the kind NIFTY has.** A signal chart must be a futures chart (continuous or single contract); see §8.5.

### 1.9 MCX option expiries in the master (Angel's devolvement days)

Angel squares off **all intraday positions** 45 minutes before the close on "the day of MCX options expiry (the day options devolve into futures) … regardless of whether that specific contract is expiring" [M21]. The master's `OPTFUT` and `OPTIDX` expiries give these dates [M1]:

| Date | Underlyings whose options expire |
|---|---|
| Wed 16 Dec 2026 | CRUDEOIL, CRUDEOILM |
| Wed 23 Dec 2026 | COPPER, NATGASMINI, NATURALGAS, ZINC |
| Mon 28 Dec 2026 | SILVER, SILVERM |
| Tue 29 Dec 2026 | GOLDM |
| Wed 30 Dec 2026 | MCXBULLDEX (index options; whether they count as "devolvement" is UNVERIFIED) |
| Thu 31 Dec 2026 | GOLD |
| Fri 15 Jan 2027 | CRUDEOIL, CRUDEOILM |
| Thu 21 Jan 2027 | COPPER, NATGASMINI, NATURALGAS, ZINC |
| Mon 25 Jan 2027 | SILVER, SILVERM |
| Fri 29 Jan 2027 | GOLD, GOLDM, MCXBULLDEX |

Later dates are in the master too. With a 23:55 close, the square-off on these days is about **23:10** instead of 23:40. **BasTrade's EOD-square-off clock for MCX must be calendar-driven from the master, not a constant.**

---

## 2. SmartAPI orders on MCX

| Field | MCX value | Evidence | Verified |
|---|---|---|---|
| `exchange` | `MCX` ("MCX Commodity") | Order constants [M2]; forum payloads [M6][M8] | Y |
| `tradingsymbol` / `symboltoken` | From the master's MCX row (`CRUDEOIL18DEC26FUT` / `576264`) | [M1][M6] | Y (format) |
| `producttype` | `INTRADAY` (MIS) and `CARRYFORWARD` (NRML). `DELIVERY` and `MARGIN` are cash products | Enum [M2]; `CARRYFORWARD` on SILVERM [M6]; `INTRADAY` on an MCX payload [M8] | Y (accepted shape); CANARY for acceptance |
| `variety` | `NORMAL`, `STOPLOSS`. **`ROBO` is not available for MCX** | [M2]; "Robo orders can only be placed in the cash market segment (Equity and Derivatives)" [M28]; ROBO rejected on MCX [M7] | Y |
| `ordertype` | `LIMIT`, `STOPLOSS_LIMIT`; `MARKET` is converted to LIMIT under MPP; `STOPLOSS_MARKET` undocumented for MCX | [M2][M18] | LIMIT Y; SL-L CANARY; SL-M **UNVERIFIED** |
| `duration` | `DAY`. **IOC is "not allowed for commodities segment"** | [M2] | Y |
| `quantity` | **lots × `lotsize`** in the master's unit (§1.4) | Angel admin: NG "1250", "use the lot size mentioned in our instrument file", "MCX multiplier" [M3][M4]; SILVERM `"quantity": "5"` [M6]; "Quantity is not a multiple of lot size" rejections on MCX [M3][M5] | **N**. The 2021 staff statements are clear, but old. CANARY with a `lotsize > 1` contract (CRUDEOILM) |
| `price` | Must be a multiple of the tick. Angel answered "Invalid Price, it has to be number" (AB1007) to a SILVERM order priced 101239.25 against a ₹1 tick; the admin said the issue was fixed on Angel's side [M6] | [M6] | Partly; round to `tick_size` anyway |
| `ordertag` | Same parameter, under 20 characters (AB4008 otherwise). Nothing MCX-specific found | [M2] | CANARY (echo on MCX) |
| AMO | "All the orders placed after market hours will be treated as AMO orders" | [M2][M41] | MCX AMO release time **UNVERIFIED** |
| Static IP | Place, modify and cancel are validated against the registered static IP. A moderator says static IP is now required "across all SmartAPI app types" | [M2][M16] | Y (BasTrade already has `20.219.30.202`) |

### 2.1 Market orders and MPP for commodities

- Angel converts MARKET orders to LIMIT "as per the MPP limits" [M2]. On the forum an admin adds: "it is better that the user himself sends limit orders so that the algo can predict if the orders are going into pending state" [M18].
- **CONTRADICTION on the commodity MPP.** The risk policy's table, under "MCX and NSE Commodity → Futures", lists **Gold 0.50%** and **CrudeOil 1.00%** [M21]. The MPP article (updated 18 Jun 2026) lists "MCX & NSE Commodity | Futures | **~1%**" [M24]. Neither page covers silver, gas or metals separately.
- Exchange-side: SEBI's 2016 algo norms for commodity exchanges barred IOC orders through algos, and press reports of the time said algo market orders would not be accepted [M38]. Current MCX circulars are the exchange report's job.
- **Recommendation:** send a marketable LIMIT, as BasTrade does on NFO. Price it at LTP plus a buffer rounded to `tick_size`, at most about 0.5% (inside both MPP readings), and validate it against the DPR (§2.2).

### 2.2 Stops and the price band

- An SL-L that triggers outside the exchange's band is rejected. Angel's answer for checking the band before ordering is the **Market Data Quote API in `FULL` mode**, which carries upper and lower circuit limits [M17][M2]. SnapQuote on the WebSocket also carries them (fields 20–21) [M2].
- An SL-L whose limit is too far from its trigger is rejected with AB1007 ("Difference between limit price and trigger price … beyond the exchange's Permissible range") [M43]. That report is from equity; the MCX value is in the exchange report.
- GTT for MCX exists only in the Angel **app** ("MCX NCDEX derivatives GTT orders can be placed under Carry forward Product type") [M28]. The **API** GTT supports NSE and BSE with DELIVERY or MARGIN only [F2]. **CONTRADICTION between the app and the API.** Do not build on GTT.

### 2.3 Rate limits (unchanged by segment)

| API | Limit | Source |
|---|---|---|
| place / modify / cancel | 9/s combined, 500/min, 1000/h | [M2][M39] |
| `getLtpData` | 10/s | [M2] |
| `market/v1/quote` | 10/s, 50 symbols per request | [M2] |
| `margin/v1/batch` | 10/s | [M2] |
| `getRMS` | 2/s | [M2] |
| `getPosition`, `getOrderBook`, `getTradeBook` | 1/s each | [M2] |
| `getCandleData` | Docs: 2/s, 40/min, 2000/h. A user quotes Angel support as "reduced from 150 to 120 requests per minute … 3 requests per second and 5,000 requests per hour" (**CONTRADICTION**). Persistent 403s and AB1021 at very low rates were reported from July to December 2026 | [M2][M15] |

Limits are counted per client code [M2].

---

## 3. The SmartAPI WebSocket (2.0) for MCX

- **`exchangeType: 5` = `mcx_fo`.** The docs' own subscribe sample mixes type 1 and type 5 tokens [M2]. The official Python SDK defines `NSE_CM=1, NSE_FO=2, BSE_CM=3, BSE_FO=4, MCX_FO=5, NCX_FO=7, CDE_FO=13` [M10], and a forum answer agrees (MCX → `mcx_fo` → 5) [M9]. OpenAlgo's Angel adapter also maps MCX to 5 and NCX to 7 [M37].
- **Modes:**
  - LTP (1), Quote (2) and SnapQuote (3) are per exchange type [M2].
  - The SDK refuses mode 4 (depth) for any exchange type other than 1, with a 50-token cap [M10].
  - OpenAlgo notes "MCX supports only 5 levels" of depth [M37].
- **Prices** "are in paise … for everything else [than currencies] … divided by 100" [M2]. BasTrade's parser reads the LTP as int64 ÷ 100 (`src/broker/wsTick.ts:139`). GOLD at about ₹1.29 lakh (12.9 million paise) fits easily.
- **Limits:** 1000 token subscriptions per session and 3 connections per client code [F2]. Nothing MCX-specific.
- **MCX indices and spot rows on type 5:** **UNVERIFIED** (CANARY). OpenAlgo remaps MCX `AMXIDX` rows to an `MCX_INDEX` exchange internally [M37], which hints that they need separate handling.
- **BasTrade today:** `EXCHANGE_TYPE = { NSE: 1, NFO: 2, BSE: 3 }` (`src/broker/feedPlan.ts:25`), and `futuresContracts.ts` hard-codes `exchangeType: 2`. Both need MCX → 5.

---

## 4. Angel's MCX intraday square-off, RMS rules and activation

### 4.1 Time-based square-off

| Case | Angel's square-off time | Source |
|---|---|---|
| MCX normal day, close 23:30 (US daylight-saving months) | **23:15** | [M22] ("when market closes at 11:30 PM during Daylight Savings Time"); [M21] ("15 mins before") |
| MCX normal day, close 23:55 (otherwise; **today**, since US DST ended on 1 Nov 2026) | **23:40** | [M22][M21] |
| **MCX option-expiry (devolvement) day**, all intraday positions in all contracts | **45 minutes before the scheduled close**: 22:45 or 23:10 | [M21] |
| "Currency & Commodity Agro" | "4.45 pm and closure of the market" | [M21] |
| NSE commodity (NCO) non-agri | 23:15 / 23:40; NCO keeps "normal time" on devolvement days | [M21] |
| The fee if Angel squares off | ₹20 per executed order (+GST) | [M23] |

The NSE-side rows are in the table at [M21]: bracket orders 15:05, cash F&O stocks 15:10, cash non-F&O 15:25, F&O 15:20. The docs' CAS section gives the new times from 7 Dec (§0 item 15) [M2].

Notes:
- The agri line is ambiguous. Several MCX agri contracts trade to 21:00 (exchange report), and Angel's text could mean 16:45 for all of them. Since this concerns only agri, the simplest v1 choice is **non-agri only**. Angel question 3.
- The exact day Angel switches between 23:15 and 23:40 follows MCX's DST circular (exchange report). Both Angel pages tie it to the market close, not to a fixed date.
- "After the positions are squared off … no fresh Intraday positions would be allowed for the day, and all pending orders would be cancelled" [M21]. After 23:40 (or 23:10), BasTrade's MCX entries must stop, and its own EOD exit must run before Angel's.

### 4.2 RMS rules that touch an MCX intraday bot

- **80% MTM rule.** When the intraday MTM loss reaches 80% of total funds, Angel squares off **all positions across all segments**, carry-forward included. SMS warnings go out at 50%, 70% and 80% [M21]. MCX and NSE share one ledger: "Ledger balance calculation will be done by netting off balances across segments i.e. Cash, F&O, Currency and Commodity". Margin is allocated cash first, then "NFO, Currency, MCX & then NCDEX" [M21]. **A loss on MCX at 22:00 can trip a square-off of NSE carry-forward positions, and the reverse.**
- **Derivatives margin square-off.** It triggers when a shortfall exceeds ₹1,000 or utilisation passes 100%, and is "applicable in the Equity and Commodities Derivatives segment" [M21].
- **Commodity margin shortages** are liquidated "including the same day MTM loss", lowest margin and compulsory-delivery contracts first. "AngelOne reserves the right to demand additional margins above the exchange margins … in volatile market or any commodities" [M21].
- **Tender and expiry:**
  - Contracts are blocked "five days prior to the staggered period".
  - Fresh positions are blocked from the tender day to expiry.
  - Longs are liquidated on the first tender day; shorts on expiry day.
  - An SMS is sent two days before [M21].
  - Angel's knowledge centre describes the tender period as the delivery window before expiry, with higher margins [M29].
- **MCX options devolvement:** ITM option positions are liquidated if funds are insufficient [M21] (options are out of scope).
- **Intraday leverage on commodity futures:** Angel describes Intraday as offering a "multiplier … subject to the maximum multiplier limit prescribed for the segment" [M21]. As on NFO, assume **intraday margin = SPAN + ELM (no extra leverage)** until `margin/v1/batch` shows otherwise. **UNVERIFIED** for MCX.
- **Exchange pauses happen.** On 23 Nov 2026 a moderator relayed "Gold 10 Futures & Silver Mini Options trading will be paused at 9:15 PM for 15 mins. Message from Exchange" [M19]. The engine must tolerate rejected orders during such a pause.

### 4.3 Activating the MCX segment on the Angel account

From [M26]:
1. App: Account → Profile → Manage Segment; select Commodity.
2. "If you don't have equity holdings in your account, providing financial proof is mandatory." This can be a 6-month bank statement (fetched automatically or uploaded), or a passbook, salary slip, ITR acknowledgement, Form 16 or demat account statement.
3. E-sign with Aadhaar OTP.
4. "The request will be processed in 3 working days." For F&O, Angel adds a one-working-day wait after activation; for MCX it states none.

**ECN consent:** "I am getting exchange not enabled error … In MCX if electronic contract note (ECN) is not submitted" [M27]. The getProfile sample lists `exchanges` including `MCX` [M2], so after activation BasTrade can confirm the segment by checking that `getProfile.exchanges` contains `"MCX"` (CANARY for the exact string).

---

## 5. Margins via SmartAPI

- **Endpoint:** `POST /rest/secure/angelbroking/margin/v1/batch`, 10/s, up to 50 positions [M2]. `exchange` enumerates `BSE, NSE, NFO, MCX, BFO` [M2]. The 2023 announcement also lists `CDS` and `NCDEX` [M44].
- **`qty`:** the docs note only that "in the NFO segment it denotes the no. of units in a lot" [M2]. For MCX, send the same units as the order quantity (lots × `lotsize`). **UNVERIFIED** (CANARY).
- **`orderType` is required in practice.** From 1 April 2026, calls without it, or with MARKET, returned empty bodies or 400s; LIMIT worked [M14]. `src/broker/marginCache.ts:49` already sends `orderType: "LIMIT"`.
- **Response:** `totalMarginRequired` plus `marginComponents { netPremium, spanMargin, marginBenefit, deliveryMargin, nonNFOMargin, totOptionsPremium }` [M2]. There is **no explicit exposure (ELM) field**. Whether `totalMarginRequired` includes ELM, tender-period margin or delivery margin for MCX is **UNVERIFIED**. `deliveryMargin` may matter for bullion near tender.
- **RMS:** `getRMS` covers "equity and commodity segments" [M2]. A 2026 sample returns `net`, `availablecash`, `m2munrealized` and so on, with `utilisedspan`/`utilisedexposure` sometimes `null` [M14]. There is no per-segment split, which fits Angel's single netted ledger [M21].
- **BasTrade's `marginCache.ts`** error text hard-codes `NFO:` but otherwise reads `contract.exchange`, so it is ready for MCX once the contract snapshot carries `exchange: "MCX"`.

---

## 6. Historical candles (`getCandleData`) for MCX

- `exchange: "MCX"` is a documented constant ("Commodities Exchange") [M2]. The 2023 release note confirms MCX history is free and uses the same endpoint [M12].
- **Intervals** (the same for all segments): ONE_MINUTE, THREE, FIVE, TEN, FIFTEEN, THIRTY, ONE_HOUR, ONE_DAY [M2].
- **Maximum days per request:** 30 / 60 / 100 / 100 / 200 / 200 / 400 / 2000 [M2]. But "ONE_MINUTE: 30* (restricted to 8000 records)" [M12], and one user saw a cap of 2000 records [M12]. For MCX (about 870–895 one-minute bars a day), **one ONE_MINUTE request returns about 9 trading days, or about 2 at the 2000 cap.** Page by days, not by the documented 30.
- **Expired contracts: not available.**
  - Moderators wrote "We do not provide historical data for expired futures and options contracts as of now" (2024) [M12].
  - In March 2026 a forum regular: "Currently API does not provide historical data for expired instruments", about commodity options [M11].
  - A user there also claims tokens are re-allotted to the next expiry after a contract expires [M11]. The master shows a distinct token per contract (576264 for Dec crude, 580377 for Jan), so token reuse is **UNVERIFIED**. BasTrade re-resolves from the daily master anyway.
- **Continuity quirk:** a user reported NFO candles for the July future returning the June contract's OHLC before June's expiry [M20]. **UNVERIFIED** on MCX. Treat pre-listing history on a far contract with suspicion.
- **Backtests:** MCX history for the live contract only, recorded forward (as for NFO [F3]).

---

## 7. Angel brokerage and charges for commodity futures

Source: Angel's brokerage and charges page, read 3 Dec 2026 [M25].

| Charge | Commodity futures | Side |
|---|---|---|
| Brokerage | ₹0 up to ₹500 for the first 30 days, then **₹20 per executed order** | Each order |
| **CTT** | **0.01%, non-agri only** | Sell |
| Transaction charges | **MCX 0.00210%** (NSE commodities 0.000100%) | Each side |
| SEBI fee | ₹10 per crore | Each side |
| Stamp duty | 0.002% | Buy |
| GST | 18% (on brokerage + exchange charges + SEBI fee) | — |
| Auto square-off by Angel | ₹20 per executed order (+GST) | If Angel closes it [M23] |

**Worked round trips, 1 lot each, bought and sold at the same price.** Prices are TradingView last prices at about 17:45 IST on 3 Dec 2026 [M31]; ₹ per 1.0 move is `pointvalue` [M32]:

| Contract | Price | ₹ per 1.0 move per lot | Notional per lot | 1% move per lot | Round trip cost | In price points | % of notional | % of a 1% stop |
|---|---|---|---|---|---|---|---|---|
| CRUDEOIL | 7,962 | 100 | ₹7,96,200 | ₹7,962 | ₹184.08 | 1.84 | 0.023% | 2.3% |
| CRUDEOILM | 7,961 | 10 | ₹79,610 | ₹796 | ₹60.89 | 6.09 | 0.076% | **7.6%** |
| GOLD | 1,29,240 | 100 | ₹1,29,24,000 | ₹1,29,240 | ₹2,269.09 | 22.69 | 0.018% | 1.8% |
| GOLDM | 1,28,233 | 10 | ₹12,82,330 | ₹12,823 | ₹267.66 | 26.77 | 0.021% | 2.1% |
| GOLDPETAL | 12,908 | 1 | ₹12,908 | ₹129 | ₹49.42 | 49.42 | 0.383% | **38.3%** |
| SILVER | 1,61,843 | 30 | ₹48,55,290 | ₹48,553 | ₹881.92 | 29.40 | 0.018% | 1.8% |
| SILVERM | 1,63,200 | 5 | ₹8,16,000 | ₹8,160 | ₹187.49 | 37.50 | 0.023% | 2.3% |
| SILVERMIC | 1,63,287 | 1 | ₹1,63,287 | ₹1,633 | ₹75.27 | 75.27 | 0.046% | 4.6% |
| NATURALGAS | 324.2 | 1,250 | ₹4,05,250 | ₹4,052 | ₹116.87 | 0.09 | 0.029% | 2.9% |
| NATGASMINI | 324.5 | 250 | ₹81,125 | ₹811 | ₹61.15 | 0.24 | 0.075% | **7.5%** |
| COPPER | 1,176.25 | 2,500 | ₹29,40,625 | ₹29,406 | ₹552.75 | 0.22 | 0.019% | 1.9% |
| ZINC | 361.3 | 5,000 | ₹18,06,500 | ₹18,065 | ₹357.77 | 0.07 | 0.020% | 2.0% |
| ZINCMINI | 357.85 | 1,000 | ₹3,57,850 | ₹3,578 | ₹108.72 | 0.11 | 0.030% | 3.0% |

Formula: 2 × ₹20 + 0.01% × N (sell) + 0.0021% × 2N + ₹10/cr × 2N + 0.002% × N (buy) + 18% × (brokerage + transaction + SEBI). Compared with a NIFTY futures round trip (about ₹992, 0.059% of notional [F2-§3]), MCX is cheaper per rupee of notional, because CTT is 0.01% against STT's 0.05%. On mini and micro contracts, the flat ₹20 brokerage dominates.

Liquidity (TradingView volume, 3 Dec, partial day) [M31]:

| Contract | Volume |
|---|---|
| CRUDEOILM | 46,351 |
| GOLDM | 57,994 |
| SILVERM | 41,202 |
| NATGASMINI | 61,827 |
| CRUDEOIL | 13,887 |
| COPPER | 7,545 |
| ZINC | 2,409 |
| ALUMINIUM | 831 |
| **LEAD** | **77** |
| **NICKEL** | **14** |
| **MCXBULLDEX** | **0** |

**Thin contracts are poor candidates for a marketable-limit bot.**

---

## 8. TradingView side

### 8.1 Symbol naming

- **Continuous:** `MCX:<ROOT>1!` (front) and `2!`, for example `MCX:CRUDEOIL1!`, `MCX:CRUDEOILM1!`, `MCX:GOLDM1!`, `MCX:SILVERM1!`, `MCX:NATURALGAS1!`, `MCX:COPPER1!` [M32].
  - The page metadata reads `typespecs ["continuous","synthetic"]`, `resolved_symbol "MCX:CRUDEOIL1!"`, `exchange "MCX"`, `timezone "Asia/Kolkata"`, `currency_code "INR"`.
  - The data provider is `provider_id: "ice"` (ICE Data Services) [M32].
- **Single contracts:** `MCX:<ROOT><monthcode><YYYY>`. Today's CRUDEOIL list is `CRUDEOILZ2026` (Dec 2026), `CRUDEOILF2027`, `G2027`, `H2027`, `J2027`, `K2027`, `M2027`, `U2027`, `Z2027`, `H2028`. This matches Angel's 10 CRUDEOIL contracts month for month [M32][M1].
  - Month codes: F Jan, G Feb, H Mar, J Apr, K May, M Jun, N Jul, Q Aug, U Sep, V Oct, X Nov, Z Dec.
  - The scanner returns `expiration: 20261218` for `CRUDEOILZ2026`, Angel's `18DEC2026` [M31][M1].
- **The cotton root is `MCX:COTTON1!`.** `COTTONCNDY1!` returns 404 [M32].
- **Point value and tick** are published per root (§1.4 table): `pointvalue`, `pricescale` and `minmov` (COPPER: pricescale 100, minmov 5 → ₹0.05) [M32]. They match Angel's `tick_size` (paise) for every root checked [M1].

### 8.2 What `{{ticker}}` and `{{exchange}}` render to

- TradingView's placeholder article: `{{ticker}}` is the "ticker of the symbol used in alert"; `{{exchange}}` is the "exchange of the symbol used in alert … for delayed symbols, the exchange will end with '_DL' or '_DLY'" [M33].
- For an MCX chart:
  - `{{exchange}}` → `MCX`. The scanner's `exchange` column reads `MCX` and the data is real-time, so there is no suffix [M31].
  - `{{ticker}}` → `CRUDEOIL1!` on a continuous chart (the symbol's `short_name`), or `CRUDEOILZ2026` on a single-contract chart (the scanner's `name`) [M32][M31].
  - CANARY (TradingView side, free): fire one test alert and log the body.
- **Use the suffix as a guard.** BasTrade should reject any alert whose `exchange` ends in `_DL` or `_DLY` (stale data), for NSE too.
- `{{time}}` is the bar time in UTC, `yyyy-MM-ddTHH:mm:ssZ`, and `{{timenow}}` the fire time [M33]. They are the same as for NSE.

### 8.3 Real-time or delayed?

**Real-time, free.**
- TradingView's data-coverage page, Multi Commodity Exchange row: "Delayed data free — Real-time only | Real-time fees per month — Free". NCDEX is the same. NSE is "Delayed 15 min | Included in paid plans" [M30].
- Measured: an anonymous `scanner.tradingview.com/futures/scan` call returned `update_mode: "streaming"` for CRUDEOIL1!, CRUDEOILM1!, GOLD1!, GOLDM1!, GOLDPETAL1!, SILVER1!, SILVERM1!, SILVERMIC1!, NATURALGAS1!, NATGASMINI1!, COPPER1!, ZINC1!, ZINCMINI1!, ALUMINIUM1!, LEAD1!, NICKEL1!, MCXBULLDEX1! and `CRUDEOILZ2026`. **`NSE:NIFTY1!` returned `delayed_streaming_900`** (900 s = 15 min) [M31].
- A secondary source says the free plan has shown NSE and BSE 15 minutes late since about mid-September 2026 [M36]. TradingView's help confirms NSE F&O needs a signed exchange agreement for real-time [M45].
- **Conclusion:** MCX alerts are not delayed by data entitlement. The NSE side needs the trader's TradingView account to be checked; `{{exchange}}` = `NSE_DLY` would reveal a delay.

### 8.4 Session times on TradingView's MCX charts

- TradingView's symbol pages do not publish the MCX session string in the HTML [M32].
- Indirect evidence: a Pine script calibrated on TradingView MCX charts uses "Summer — 870 minutes (9:00 AM – 11:30 PM IST)" and "Winter — 895 minutes (9:00 AM – 11:55 PM IST)" [M35]. This matches Angel's 23:30/23:55 closes [M22].
- **The evening session is on the chart: probably yes, UNVERIFIED** from a primary source. The ₹0 check is to open `MCX:CRUDEOIL1!` on a 1-minute chart after 17:00 and confirm bars to 23:55. In Pine, `syminfo.session` and `session.ismarket` can confirm it.
- **Daylight saving changes the session length twice a year.** Any bar-count logic in the indicator (for example "N bars = one day") is off by 25 minutes for part of the year.

### 8.5 Continuous contracts, rolls, and which contract BasTrade trades

- **TradingView's roll rule** is volume-based: "the excess of the daily volume of the next contract over the daily volume of the current futures contract". The rule is set statistically per symbol, for example "6 business days before the expiration" [M34]. **TradingView does not roll on expiry.**
- **Today's evidence:** `GOLD1!`, `GOLDM1!` and `SILVER1!` have already switched, while their December contracts still trade until 4 Dec. Crude, gas and metals are still on December [M32]. TradingView's front contract cannot be inferred from the expiry date.
- **The fix: Pine v6 `syminfo.current_contract`.** It is "the ticker identifier of the underlying contract, if the current symbol is a continuous futures contract; na otherwise" (type *simple string*) [M42].
  - The indicator can put it in the alert JSON (for example `"contract":"CRUDEOILZ2026"`).
  - BasTrade can then map root + month code + year to the Angel row: `name = CRUDEOIL`, `exch_seg = MCX`, expiry in Dec 2026. It can also refuse the trade if that row is inside Angel's block window, and compare the band guard against **the same contract's** LTP.
  - Because it is a *simple* string, a long-running server-side alert may keep the contract it started with until re-created. **UNVERIFIED** (test on the next roll).
  - The non-continuous counterpart is `syminfo.expiration_date` ("only compatible with non-continuous futures symbols") [M42].
- **Webhook alerts on continuous contracts work like any other symbol.** Nothing in TradingView's alert or webhook docs restricts `1!` symbols [M33][M46]. The risks are the price gap at the switch, unless back-adjustment is on [F24], and the mismatch above.

### 8.6 Angel's own TradingView integration

Angel offers a TradingView broker connection for manual chart trading [M47]. It is **not** a webhook path and does not replace BasTrade.

---

## 9. Other things that bite MCX algo trading through Angel

1. **Mini contracts are brokerage-heavy.** The flat ₹20 per order is 7.5% (CRUDEOILM, NATGASMINI) to 38% (GOLDPETAL) of a 1% stop's risk (§7) [M25].
2. **The 80% MTM rule spans segments and runs until midnight.** An MCX loss late in the evening can liquidate NSE carry-forward positions [M21].
3. **Square-off time is calendar-dependent:** DST (23:15 or 23:40) and devolvement days (22:45 or 23:10) [M21][M22].
4. **Contract blocking before delivery (bullion, and any physically settled contract).** The near month in the master may be untradeable at Angel [M21][M1].
5. **NCO tokens look like MCX.** Filter `exch_seg` [M8][M1].
6. **The scrip master download can stall.** In October 2026 a full download kept timing out at about 36 MB; Angel fixed it [M41b]. BasTrade already validates refreshes (F4). An MCX row-count floor should join the NFO FUTIDX check.
7. **Exchange-side pauses and DPR rejections.** A 15-minute pause in Gold 10 futures on 23 Nov 2026 [M19]. Circuit-limit rejections need a FULL quote before pricing [M17].
8. **The order WebSocket reports MARKET orders as `LIMIT`** after MPP conversion [M48]. BasTrade's order-status normaliser must not treat that as a mismatch.
9. **`getCandleData` 403s and AB1021.** Throttle hard and cache [M15].
10. **Holidays with an evening-only session** (MCX opens at 17:00 on some Indian holidays) and **thin evening liquidity in agri**: exchange report.

---

## 10. Facts BasTrade must encode

| Field | Value | Source | Verified |
|---|---|---|---|
| Order `exchange` | `"MCX"` | [M2][M6] | Y |
| Master filter for MCX futures | `exch_seg === "MCX"` and `instrumenttype ∈ {"FUTCOM","FUTIDX"}`; never match on `name` alone (NCO collision) | [M1][M8] | Y |
| Futures `strike` on MCX | `"0.000000"` (not `"-1.000000"` as on NFO) | [M1] | Y |
| Symbol format | `<NAME><DD><MMM><YY>FUT`; expiry `DDMMMYYYY` | [M1] | Y |
| `tick_size` unit | Paise (÷100 → ₹) | [M1][M32] | Y |
| `lotsize` unit | The exchange trading unit (bbl, g, kg, t, mmBtu …), different per commodity | [M1] | Y |
| Order `quantity` | lots × `lotsize` (master units) | [M3][M4][M6] | N (2021 staff statements; CANARY) |
| **Rupee multiplier (₹ per 1.0 move per lot)** | Per underlying: GOLD 100, GOLDM 10, GOLDPETAL 1, SILVER 30, SILVERM 5, SILVERMIC 1, CRUDEOIL 100, CRUDEOILM 10, NATURALGAS 1250, NATGASMINI 250, COPPER 2500, ZINC/LEAD/ALUMINIUM 5000, minis 1000, NICKEL 250 (§1.4). **Not in the master** | [M32] (TradingView `pointvalue`) | N (cross-check against MCX contract specs) |
| `freeze_qty` | In `lotsize` units; probably the exact exchange maximum (not +1 as on NFO) | [M1][M40] | N |
| Expiry weekday | Varies; read from the master, never compute | [M1] | Y |
| `producttype` | `INTRADAY` (v1) / `CARRYFORWARD` | [M2][M6][M8] | Y (shape); CANARY (acceptance) |
| Entry `ordertype` | Marketable `LIMIT`, rounded to tick, ≤ about 0.5% from LTP, inside the DPR | [M2][M18][M21][M24] | Y (policy); band value CANARY |
| Stop `ordertype` | `STOPLOSS_LIMIT` with `variety: "STOPLOSS"`; avoid SL-M | [M2] | N (CANARY) |
| IOC | Never on MCX | [M2] | Y |
| ROBO / GTT via API | Not available for MCX | [M7][M28][F2] | Y |
| MPP on MCX futures (if MARKET were sent) | ~1% (article) / Gold 0.5%, Crude 1% (policy) | [M24][M21] | CONTRADICTION |
| WebSocket `exchangeType` | 5 (`mcx_fo`); modes 1–3; prices ÷100 | [M2][M10] | Y (docs/SDK); CANARY (ticks) |
| Intraday square-off (normal day) | 23:15 if the close is 23:30; 23:40 if the close is 23:55 | [M21][M22] | Y |
| Intraday square-off (devolvement day) | Close − 45 min (22:45 / 23:10) for **all** intraday positions; dates = MCX `OPTFUT` expiries in the master | [M21][M1] | Y (rule); index-option days N |
| Agri square-off | 16:45 ("and closure of the market") | [M21] | N (ambiguous) |
| Auto square-off fee | ₹20 per executed order + GST | [M23] | Y |
| After a time-based square-off | No fresh intraday orders that day; pending orders cancelled | [M21] | Y |
| Bullion and physical-delivery block | Blocked 5 days before the staggered period; no fresh positions from the tender day; longs liquidated on tender day 1 | [M21] | Y (rule); exact dates N |
| 80% MTM | Cross-segment square-off, carry-forward included | [M21] | Y |
| Margin API | `margin/v1/batch`, `exchange: "MCX"`, `orderType: "LIMIT"` required, qty in order units | [M2][M14] | N (qty and ELM content CANARY) |
| Historical | `exchange: "MCX"`; no expired contracts; 1-minute ≤ 8000 rows/request (about 9 MCX days) | [M2][M11][M12] | Y (docs); row cap CANARY |
| Charges | ₹20/order; CTT 0.01% sell (non-agri); MCX transaction charges 0.0021%; stamp 0.002% buy; SEBI ₹10/cr; GST 18% | [M25] | Y |
| Segment check | `getProfile.exchanges` contains `"MCX"`; ECN consent needed | [M2][M27] | N (CANARY) |
| TradingView exchange string | `MCX` (a `_DL`/`_DLY` suffix means delayed: reject) | [M33][M31] | Y (docs); alert body CANARY |
| TradingView ticker | `<ROOT>1!` or `<ROOT><M><YYYY>`; the real contract via Pine `syminfo.current_contract` | [M32][M42] | Y |
| TradingView MCX data | Real-time, free | [M30][M31] | Y |
| TradingView roll | Volume-based, ahead of expiry; bullion already rolled on 3 Dec | [M34][M32] | Y |

---

## 11. The ₹0 canary items for MCX (what only a live session or order can settle)

"₹0" means a resting LIMIT priced far from the market (inside the DPR) and then cancelled, or a read-only call. Use **CRUDEOILM**: lotsize 10, so lots and units are distinguishable, and it is liquid. GOLD (lotsize 1) cannot tell lots from units.

| # | Test | What it settles | Cost |
|---|---|---|---|
| C1 | `getProfile`: does `exchanges` include `"MCX"`? | Segment active, and the exact string | ₹0 |
| C2 | BUY LIMIT CRUDEOILM `quantity: "10"`, INTRADAY, DAY, priced about 3% below LTP and rounded to ₹1, with an `ordertag`. Then cancel | Accepted? Order book `quantity` echo (10 or 1?), `lotsize` field, `ordertag` echo, `variety`, order-update WebSocket payload for MCX | ₹0 |
| C3 | The same with `quantity: "1"` | Expect "Quantity is not a multiple of lot size". **Settles lots against units** | ₹0 |
| C4 | The same with a price off the ₹1 tick (for example 7900.50) | The tick-rejection message | ₹0 |
| C5 | BUY `STOPLOSS_LIMIT`, `variety: "STOPLOSS"`, INTRADAY, trigger and limit well above LTP (inside the DPR), then cancel | Whether an MCX SL-L is accepted (this is the stop shape a v2 short uses), and the limit/trigger gap-rule message if the gap is set too wide | ₹0 |
| C6 | BUY LIMIT priced outside the DPR (above the upper circuit from a FULL quote) | Rejection text and code for circuit breaches | ₹0 |
| C7 | `STOPLOSS_MARKET` BUY with a far trigger, then cancel | Is SL-M accepted on MCX via the API? | ₹0 |
| C8 | `margin/v1/batch` for 1 lot CRUDEOILM (`qty: 10`) and GOLDM (`qty: 100`), INTRADAY and CARRYFORWARD | qty semantics; whether `totalMarginRequired` ≈ SPAN + ELM; whether intraday = carry | ₹0 |
| C9 | WebSocket subscribe, `exchangeType: 5`, mode 3: a FUTCOM token, an AMXIDX token (99920000) and a COMDTY token (114) | Ticks arrive; paise scaling; SnapQuote circuit fields; whether index and spot rows stream | ₹0 |
| C10 | **One real round trip** of 1 lot CRUDEOILM (about ₹61 in costs + slippage): marketable LIMIT entry, SL-L placed, then exit | `getPosition` fields for MCX (`multiplier`, `pricenum`/`priceden`, `lotsize`, P&L sign and size). Settles the multiplier question for P&L reconciliation | About ₹61 + spread |
| C11 | `getCandleData` MCX token, ONE_MINUTE, a 30-day span | The actual row cap (8000? 2000?) | ₹0 |
| C12 | A LIMIT order at 21:00 IST (evening session) | Normal order (not AMO) in the evening | ₹0 |
| C13 | A LIMIT INTRADAY order after Angel's 23:40 square-off | Rejection message (no fresh intraday after square-off) | ₹0 |
| C14 | An attempt on a blocked bullion contract (the GOLDM near month while blocked) | The exact rejection text, so BasTrade can classify it | ₹0 |
| C15 | TradingView: a test alert on `MCX:CRUDEOIL1!` whose message includes `{{exchange}}`, `{{ticker}}` and Pine `syminfo.current_contract` | Exact rendered strings | ₹0 (TradingView only) |

---

## 12. Open questions for Angel support

1. **Quantity:** for every MCX future, is `quantity` = lots × `lotsize` as in OpenAPIScripMaster (GOLD 1, GOLDM 100, ZINC 5, CRUDEOIL 100)? Has anything changed since the 2021 forum answers [M3][M4]?
2. **Multiplier:** the master's `lotsize` is not the rupee multiplier (GOLD lotsize 1, but ₹100 per ₹1 move). Is there an official field or file for the MCX price multiplier? Do the `multiplier`, `pricenum`, `priceden`, `gennum` and `genden` fields in `getPosition` and the order book carry it for MCX?
3. **Square-off times:**
   - Confirm 23:40 while MCX closes at 23:55, and the switch date to 23:15.
   - For agri contracts trading to 21:00, is the square-off 16:45 or 20:45?
   - On "devolvement days", do MCX **index** option expiries (MCXBULLDEX) count?
4. **Devolvement calendar:** is the 45-minute-early square-off published per day? Is it every MCX `OPTFUT` expiry date in the master?
5. **Bullion blocking:** "blocked five days prior to the staggered period". What is the first blocked trading day for GOLDM05JAN27FUT and GOLD05FEB27FUT? Does the block also stop INTRADAY? What error does the API return?
6. **MPP for MCX futures:** the risk policy says Gold 0.5% and Crude 1%; the MPP article says ~1% for all. Which applies to an API MARKET order, and for silver, natural gas and base metals?
7. **SL-M on MCX:** accepted through the API? Converted? Is there an exchange restriction?
8. **Margin API for MCX:** confirm `qty` units. Does `totalMarginRequired` include ELM, tender-period and delivery margins? Does Angel add margin above the exchange's for any commodity today?
9. **`getRMS`:** with one netted ledger, which field is the headroom for a new MCX order?
10. **`freeze_qty` on MCX:** is it the exact maximum order size (CRUDEOIL 10000 = 100 lots), or maximum + 1 as on NFO?
11. **Historical:** is the ONE_MINUTE cap 8000 rows per request? How far back is MCX history for a live contract?
12. **AMO on MCX:** allowed? Released at 09:00? Can SL-L be an AMO?
13. **`ordertag`:** echoed on MCX orders in the order book and the order-update WebSocket?
14. **WebSocket:** do MCX `AMXIDX` (9992000x) and `COMDTY` tokens stream on `exchangeType` 5?
15. **GTT:** the app supports MCX GTT under Carry Forward, but the API docs say NSE/BSE only. Is MCX GTT on the API roadmap?
16. **NSE (not MCX):** the docs' CAS section gives F&O intraday square-off at 15:23 and equity MIS at 15:25 from 7 Dec 2026, while the risk policy still says 15:20 and 15:10/15:25. Which governs from Monday?

---

## 13. Sources

| ID | Source | URL / path | Date | Type |
|---|---|---|---|---|
| M1 | Angel One OpenAPI scrip master, local copy (164,822 rows; MCX 18,006; NCO 29,397) | `/home/prince/BasTrade/data/scripmaster.json` (live: https://margincalculator.angelbroking.com/OpenAPI_File/files/OpenAPIScripMaster.json) | File written 3 Dec 2026 11:40 UTC | PRIMARY |
| M2 | Angel SmartAPI documentation (single page): Order constants, Place Orders (MPP, IOC), static IP, Rate Limit, WebSocket 2.0, Market Data, Historical, Margin Calculator, getProfile, RMS, **CAS section with auto square-off times from 7 Dec 2026** | https://smartapi.angelbroking.com/docs/Orders | Read 3 Dec 2026 | PRIMARY |
| M3 | SmartAPI forum t/161, "Order rejecting for Naturl Gas and Nickel" (admin: NG quantity 1250, Nickel 1500; use the scrip master) | https://smartapi.angelone.in/smartapi/forum/topic/161 | 12 Jan 2021 | PRIMARY (broker staff), *old* |
| M4 | SmartAPI forum t/232, "Error in Commodity order placement through Tradetron" (admin: "has not referred to our MCX multiplier … use the lot size mentioned in our instrument file"; SilverMic works) | https://smartapi.angelone.in/smartapi/forum/topic/232 | 29 Jan 2021 | PRIMARY (broker staff), *old* |
| M5 | SmartAPI forum t/778, "MCX Lot size problem" (admin: team working on it) | https://smartapi.angelone.in/smartapi/forum/topic/778 | May 2021 | PRIMARY (thread) |
| M6 | SmartAPI forum t/5199, "Getting error when Place MCX Limit Order" (SILVERM payload `quantity: "5"`, CARRYFORWARD; AB1007; admin: resolved) | https://smartapi.angelone.in/smartapi/forum/topic/5199 | 18–21 Mar 2025 | PRIMARY (thread) |
| M7 | SmartAPI forum t/5208, "Robo order not support MCX" | https://smartapi.angelone.in/smartapi/forum/topic/5208 | 28 Mar 2025 | SECONDARY (user) |
| M8 | SmartAPI forum t/5553, "Invalid symboltoken for commodities" (NCO-format token sent as MCX; INTRADAY) | https://smartapi.angelone.in/smartapi/forum/topic/5553 | 9–14 Apr 2026 | PRIMARY (thread) |
| M9 | SmartAPI forum t/5451, exch_seg → WebSocket exchangeType (MCX_FO = 5, NCX_FO = 7, CDE_FO = 13) | https://smartapi.angelone.in/smartapi/forum/topic/5451 | Dec 2025 – Feb 2026 | SECONDARY (users) |
| M10 | Official SDK `smartapi-python/SmartApi/smartWebSocketV2.py` (exchange-type constants; mode 4 only for type 1; 50-token depth quota) | https://github.com/angel-one/smartapi-python/blob/main/SmartApi/smartWebSocketV2.py | Read 3 Dec 2026 | PRIMARY (broker code) |
| M11 | SmartAPI forum t/5511, "How to get historical expired commodity option chart?" (no expired data; a user claims token reuse) | https://smartapi.angelone.in/smartapi/forum/topic/5511 | 13–17 Mar 2026 | SECONDARY (forum regulars) |
| M12 | SmartAPI forum t/4012, historical release note (MCX included; ONE_MINUTE 30 days "restricted to 8000 records"; moderators: no expired F&O; a user sees a 2000-row cap) | https://smartapi.angelone.in/smartapi/forum/topic/4012 | 9 Oct 2023 – 2024 | PRIMARY (broker staff) |
| M13 | SmartAPI forum t/3986, "real-time market data for 120 indices across NSE, BSE, and MCX" (MCXCRUDEX 99920000 sample) | https://smartapi.angelone.in/smartapi/forum/topic/3986 | 22 Sep 2023 | PRIMARY (broker staff) |
| M14 | SmartAPI forum t/5551, t/5561, t/5571 (margin batch broken without `orderType` / with MARKET since 1 Apr 2026; getRMS sample with null `utilisedspan`) | https://smartapi.angelone.in/smartapi/forum/topic/5551 (and /5561, /5571) | Apr – May 2026 | SECONDARY (users), consistent |
| M15 | SmartAPI forum t/5708 (support quoted on getCandleData limits) and t/5611 … t/5748 (403/AB1021 reports) | https://smartapi.angelone.in/smartapi/forum/topic/5708 | Jul – Dec 2026 | SECONDARY |
| M16 | SmartAPI forum t/5671 (moderator: static IP required across all app types) | https://smartapi.angelone.in/smartapi/forum/topic/5671 | 7 Oct 2026 | PRIMARY (broker staff) |
| M17 | SmartAPI forum t/5439, "Circuit limit error" (admin: use the Market Data Quote API in FULL mode for limits) | https://smartapi.angelone.in/smartapi/forum/topic/5439 | 9–15 Dec 2025 | PRIMARY (broker staff) |
| M18 | SmartAPI forum t/5519 (admin: market orders converted with MPP; better to send limit orders) | https://smartapi.angelone.in/smartapi/forum/topic/5519 | 24–30 Mar 2026 | PRIMARY (broker staff) |
| M19 | SmartAPI forum t/5740, "Gold 10 Fut & Silver Mini Option new orders paused" (moderator relays an exchange message) | https://smartapi.angelone.in/smartapi/forum/topic/5740 | 23 Nov 2026 | PRIMARY (broker staff) |
| M20 | SmartAPI forum t/5234, "Historical API returns JUN contract when JUL month is expected" | https://smartapi.angelone.in/smartapi/forum/topic/5234 | 30 Jun 2025 | SECONDARY (user) |
| M21 | Angel One Risk Management Policy: intraday square-off table (MCX 23:15/23:40, agro 16:45), MCX devolvement-day square-off (−45 min), 80% MTM, ledger netting, commodity blocking, tender and expiry, margin shortage, MPP table (Gold 0.5%, Crude 1%), physical settlement | https://www.angelone.in/riskpolicy | Undated; read 3 Dec 2026 | PRIMARY |
| M22 | Angel support, "Square Off" (Commodity 11:15 PM when the close is 11:30 PM during DST; 11:40 PM when the close is 11:55 PM) | https://www.angelone.in/support/your-orders/square-off | Undated; read 3 Dec 2026 | PRIMARY |
| M23 | Angel support, "Auto Square Off Charges" (₹20 per executed order) | https://www.angelone.in/support/charges-and-cashbacks/auto-square-off-charges | Read 3 Dec 2026 | PRIMARY |
| M24 | Angel One, "Market Price Protection (MPP) on Angel One" (MCX & NSE Commodity futures ~1%) | https://www.angelone.in/news/product-updates/market-price-protection-mpp-on-angel-one-safeguarding-your-orders | Updated 18 Jun 2026 | PRIMARY |
| M25 | Angel brokerage and charges page (commodity futures: ₹20/order, CTT 0.01% non-agri sell, MCX 0.00210%, stamp 0.002%, SEBI ₹10/cr, GST 18%) | https://www.angelone.in/exchange-transaction-charges | Read 3 Dec 2026 | PRIMARY |
| M26 | Angel support, "Activate Trading Segments" (commodity: financial proof, e-sign, 3 working days) | https://www.angelone.in/support/your-account/segment-activation | Read 3 Dec 2026 | PRIMARY |
| M27 | Angel support, "Order Rejection" ("exchange not enabled": MCX ECN not submitted) | https://www.angelone.in/support/your-orders/order-rejection | Read 3 Dec 2026 | PRIMARY |
| M28 | Angel support, "Robo order" (cash-market segment only) and "Types of Orders" (MCX GTT in the app under Carry forward) | https://www.angelone.in/support/your-orders/robo-order ; https://www.angelone.in/support/your-orders/types-of-orders | Read 3 Dec 2026 | PRIMARY |
| M29 | Angel Knowledge Center, "What is the Tender Period in MCX?" | https://www.angelone.in/knowledge-center/commodities-trading/what-is-tender-period-in-mcx | Updated 17 Jul 2026 | PRIMARY (broker educational) |
| M30 | TradingView "Market Data — Global Coverage" (MCX: real-time only, free; NCDEX the same; NSE delayed 15 min, included in paid plans) | https://in.tradingview.com/data-coverage/ | Read 3 Dec 2026 | PRIMARY (vendor) |
| M31 | TradingView scanner API, anonymous POST `futures/scan` (`update_mode` streaming for MCX vs `delayed_streaming_900` for NSE:NIFTY1!; last prices; volume; expiration) | https://scanner.tradingview.com/futures/scan | 3 Dec 2026, about 12:15 UTC | PRIMARY (vendor endpoint) |
| M32 | TradingView symbol pages `MCX:<ROOT>1!` (embedded `pointvalue`, `pricescale`, `minmov`, `front_contract`, `provider_id: "ice"`, contract lists) for 29 roots | https://in.tradingview.com/symbols/MCX-CRUDEOIL1!/ (and the other roots) | Read 3 Dec 2026 | PRIMARY (vendor) |
| M33 | TradingView Help, "How to use a variable value in alert" (`{{ticker}}`, `{{exchange}}` with `_DL`/`_DLY` for delayed data, `{{time}}` UTC) | https://in.tradingview.com/support/solutions/43000531021-how-to-use-a-variable-value-in-alert/ | Read 3 Dec 2026 | PRIMARY (vendor docs) |
| M34 | TradingView Help, "How is the switching date of contracts determined in continuous futures" (volume-based; for example 6 business days before expiry) | https://in.tradingview.com/support/solutions/43000691027-how-is-the-switching-date-of-contracts-determined-in-continuous-futures/ | Read 3 Dec 2026 | PRIMARY (vendor docs) |
| M35 | TradingView community script "Daily MAs on Intraday Charts (Indian Market)" v2.0 notes (MCX 870 min summer / 895 min winter) | https://www.tradingview.com/script/1jwIuf1R-Daily-MAs-on-Intraday-Charts-Indian-Market/ | Read 3 Dec 2026 | SECONDARY |
| M36 | marketseasy.in, "TradingView Now Shows NSE Prices 15 Minutes Late…" (since about mid-Sep 2026) | https://marketseasy.in/blog/tradingview-15-minute-delay-nse-free-live-charts-india | 2026 | SECONDARY |
| M37 | OpenAlgo Angel adapter: `transform_data.py` (quantity passed through), `streaming/angel_mapping.py` (MCX 5, NCX 7; MCX depth 5 levels), `database/master_contract_db.py` (MCX AMXIDX → MCX_INDEX; tick ÷100) | https://github.com/marketcalls/openalgo/tree/main/broker/angel | Read 3 Dec 2026 | SECONDARY (code) |
| M38 | Times of India, "Sebi issues norms on 'algo' trade for commodity bourses" (no IOC via algos), and the SERP snippet of an FMC-era report (algo market orders not accepted) | https://timesofindia.indiatimes.com/city/delhi/sebi-issues-norms-on-algo-trade-for-commodity-bourses/articleshow/54548750.cms | 2016 | SECONDARY, *old*; current rules in the exchange report |
| M39 | SmartAPI forum t/5352, "Static IP based API keys now live" (orders capped at 9/s) | https://smartapi.angelone.in/smartapi/forum/topic/5352 | 26 Sep 2025 | PRIMARY (broker staff) |
| M40 | SERP snippet, "MCX to launch Gold Mini Options … maximum single order size will be of 100 lots" | (Google result, 3 Dec 2026) | — | SECONDARY, UNVERIFIED |
| M41 | SmartAPI forum t/5359 (admin: orders after market hours go as AMO) | https://smartapi.angelone.in/smartapi/forum/topic/5359 | 3 Oct 2025 | PRIMARY (broker staff) |
| M41b | SmartAPI forum t/5708, "Issue with Angel One Scrip Master Download" (stalled downloads, fixed) | https://smartapi.angelone.in/smartapi/forum/topic/5708 | 21–22 Oct 2026 | SECONDARY (user), closed by a moderator |
| M42 | Pine Script v6 reference: `syminfo.current_contract`, `syminfo.expiration_date`, `syminfo.pointvalue` | https://www.tradingview.com/pine-script-reference/v6/#var_syminfo.current_contract | Read 3 Dec 2026 | PRIMARY (vendor docs) |
| M43 | SmartAPI forum t/5280, "Price Band Error" (AB1007 SL-L limit/trigger gap) | https://smartapi.angelone.in/smartapi/forum/topic/5280 | 8 Aug 2025 | SECONDARY (user) |
| M44 | SmartAPI forum t/4010, Margin Calculator announcement (exchanges NSE, BSE, NFO, CDS, MCX, NCDEX, BFO; 10/s; 50 positions) | https://smartapi.angelone.in/smartapi/forum/topic/4010 | 9 Oct 2023 | PRIMARY (broker staff) |
| M45 | TradingView Help, "Can I access real-time futures and options data from NSE and BSE?" (delayed by default; exchange agreement required) | https://in.tradingview.com/support/solutions/43000777677-can-i-access-real-time-futures-and-options-data-from-nse-and-bse/ | Read 3 Dec 2026 | PRIMARY (vendor docs) |
| M46 | TradingView Help, "How to configure webhook alerts" | https://in.tradingview.com/support/solutions/43000529348-how-to-configure-webhook-alerts/ | Read 3 Dec 2026 | PRIMARY (vendor docs) |
| M47 | Angel One, "Angel One Integrates TradingView Access for Clients" (broker panel for manual trading) | https://www.angelone.in/news/product-updates/angel-one-integrates-tradingview-access-for-clients-here-is-what-the-new-trading-setup-includes | 2026 | PRIMARY |
| M48 | SmartAPI forum t/5266, "Why does WebSocket return LIMIT ordertype when MARKET order was placed?" | https://smartapi.angelone.in/smartapi/forum/topic/5266 | 29 Jul 2025 | SECONDARY (user) |

**Gaps and caveats:**
- Angel's forum **search** needs a login. Topics were found through SERP, the sitemap (topics ≤ 1110) and the category API (635 topics). Threads deleted or moved out of public categories were not seen.
- The 2021 staff answers on MCX quantity are the strongest evidence and are five years old. C2/C3 settle it at ₹0.
- The multiplier table uses TradingView's `pointvalue`, not MCX's contract specifications. The exchange report should confirm it.
- MCX exchange rules (current algo market-order and IOC rules, DPR, SL-L gap limits, session calendar, staggered-delivery dates, maximum order sizes) are deliberately left to the exchange report.
- Prices in §7 are intraday last prices at about 17:45 IST on 3 Dec 2026, not closes.
