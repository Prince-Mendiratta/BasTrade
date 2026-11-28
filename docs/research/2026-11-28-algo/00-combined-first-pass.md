# India retail algo trading: rules, brokers, latency, open source and testing (research for BasTrade)

- **Date:** 2026-11-28 (Saturday). All web sources were read on this date.
- **Scope:** market and regulatory research only. No code was changed and nothing was committed.
- **Method:** primary documents (SEBI, NSE, BSE, broker docs and broker-staff forum posts) were fetched and read in full where possible. Forum posts, blogs and vendor pages are used only where no primary source exists. Every claim carries a source tag `[Sn]`. Section 7 gives each source's URL, date and PRIMARY or SECONDARY label.
- **Labels used in the text:** **VERIFIED** means a primary source says it. **UNVERIFIED** means only a secondary source, a search snippet, or inference supports it. **CONTRADICTION** means two sources disagree.
- **Setup assumed:** BasTrade is self-hosted on Azure Central India with static IP 20.219.30.202. It uses its own logic, places NSE cash-equity orders (MIS and CNC, long and soon intraday short) through Angel One SmartAPI, sends well under 10 orders per second, and is driven by TradingView Pine-strategy webhooks.

---

## 1. Executive summary

1. **The retail-algo framework has applied to every broker since 1 Apr 2026.** BasTrade falls in the "tech-savvy retail investor" category: the algo logic is ours, it is hosted at our end, and it sends orders from our own static IP. Below 10 orders per second per exchange, the algo needs no exchange registration. The broker tags its orders with a generic algo ID ("99999", 13th NNF digit "0"). VERIFIED [S2][S3][S4][S9][S15].
2. **New on 20 Nov 2026 (NSE) and 23 Nov 2026 (BSE): static-IP access is only for clients who write their own algos.** Brokers must take a written undertaking from such clients. The undertaking also waives the exchange investor-grievance route for losses caused by the algo's logic. A broker that skips it pays ₹5,000 per client, capped at ₹1 lakh, escalating on repeat. VERIFIED [S9][S10]. This **confirms and corrects** the third-party claim we had. The static-IP requirement was always limited to tech-savvy API clients [S6, Q3/Q6]. The new circular does not narrow it. It bans misuse, meaning static IPs handed to non-coders, and adds the undertaking. **Action:** expect Angel to ask for this undertaking. Check that the account holder qualifies (see open question 5 about the family case).
3. **MARKET orders.** The exchange rule is that an algo order must never reach NSE as a market order [S7 §8.1.1.12][S4 §11.1 row 5]. Since 7 Jul 2025, NSE's own system has rejected cash-market orders flagged as algo market orders [S8]. Penalties also apply to such orders [S11 §7.4.3][S14]. Brokers comply by converting market orders to limit orders, a feature called "market price protection" (MPP). **Angel's API docs say every market order is converted to a limit order within its MPP band,** which is about 0.5% for cash stocks [S16][S17]. Angel's own regulatory news page says market and IOC orders are "strictly prohibited" for algos [S15]. **CONTRADICTION.** Either way, BasTrade's MARKET entry is no longer a true market order. It is a limit order about 0.5% away that can sit unfilled [S17].
4. **SL-M, the top-priority question.**
   - **NSE:** no circular names SL-M for cash equity. But an SL-M becomes a market order at the exchange when it triggers, and NSE bans algo market orders in the normal session [S7][S8]. Zerodha says plainly that SL-M orders via API need market protection, "mandated by the exchanges for all algo orders" [S33]. NSE already stopped accepting SL-M for index and stock options in Sep 2021 (UNVERIFIED, search snippet only [S69]).
   - **Angel:** its docs still list `STOPLOSS_MARKET` as a valid order type [S16]. No Angel document says whether an SL-M gets MPP at trigger, is converted to SL-L, or is rejected. Two forum questions on exactly this got no answer [S28].
   - **Indirect evidence:** OpenAlgo, an active open-source bridge, sends MARKET and SL-M to Angel unchanged, but adds `market_protection=-1` for Zerodha [S57]. That suggests Angel accepts both and protects them on its side. UNVERIFIED.
   - **Recommendation:** stop depending on SL-M. Use **SL-L (`STOPLOSS_LIMIT`) with a deliberate gap between trigger and limit price**, plus a software watchdog. Settle Angel's real behaviour with a one-share live test, and ask support (section 6).
5. **IOC is off the table.** Angel says IOC is prohibited for algos [S15]. NSE's explicit ban covers the commodity segment [S4 §11.4.6][S7 §8.1.2.1]. Do not use IOC.
6. **The closing-session rules change on 7 Dec 2026, in nine days.**
   - **New timetable:** NSE's revised Closing Auction Session ("CAS 2.0") keeps continuous trading until **3:30 pm**. A 10-minute auction for F&O stocks runs from **3:30 to 3:40 pm** [S11]. Under the version live since 3 Aug 2026, the auction ran 3:15–3:35 pm [S16].
   - **Stop-loss orders:** they are not allowed in CAS, and unexecuted ones are **not carried into it** [S11 §7.3, §8.2].
   - **Algo market orders:** they *are* allowed inside CAS and pre-open [S11 §7.4.2].
   - **Angel's square-off time:** Angel moved its intraday (MIS) auto square-off to **3:10 pm** from 3 Aug 2026 [S16]. Its support page still says 3:15 pm [S19] (CONTRADICTION/stale). Angel has not published timings after 7 Dec.
   - **Action:** BasTrade should close MIS positions itself, before the broker's cut-off.
7. **Angel SmartAPI facts that bind us:**
   - **Order limits:** place, modify and cancel share a cap of 9 requests per second. Each is also limited to 500 per minute and **1,000 per hour** [S16]. Order book is 1 per second. Candle data is 2 per second, 40 per minute and 2,000 per hour [S16].
   - **Rate-limiter faults:** users report many false "exceeding access rate" 403 errors well under these limits [S26].
   - **Static IP:** IPv4 only. It is enforced only on order and GTT endpoints [S23][S27]. You get a primary and a secondary IP, and may change them once a week [S15].
   - **Sessions:** daily logout at midnight [S23].
   - **No sandbox or UAT:** an Angel admin confirmed this in Nov 2025, and a question in Aug 2026 went unanswered [S24][S25].
8. **Mock sessions: our earlier list was partly wrong.**
   - **The real calendar:** NSE's 2026 calendar has a monthly mock on 3 Jan, 7 Feb, 7 Mar, 11 Apr, 9 May, 6 Jun, 4 Jul, 1 Aug, 5 Sep, 10 Oct, 14 Nov and 5 Dec [S12]. Extra mocks were held for the closing auction (e.g. 28 Nov 2026) [S13]. "25 Jul" was such an extra (UNVERIFIED, search snippet). "8 Aug" is not on the calendar.
   - **Who must take part:** tech-savvy clients are not required to [S6 Q9][S15].
   - **Whether we can take part:** no evidence was found that Angel opens mocks to retail API clients. Zerodha staff said in 2022 that mocks are generally not open to traders [S39], which is stale.
   - **Data hazard:** one user reports that Angel's candle API returned *mock* candles from a Saturday drill, about 10% off real prices, as if they were real [S27]. BasTrade's data loaders should drop non-trading days.
9. **TradingView webhooks:**
   - **Source and limits:** they come from four IPs, all in **AWS us-west-2 (Oregon)** (checked against AWS's published IP ranges) [S50][S54]. Only ports 80 and 443 work, and IPv6 is not supported [S50]. TradingView gives up after **3 seconds** [S50][S51].
   - **Resends:** on any 5xx except 504, TradingView sends the webhook again after 5 seconds, up to 3 times, so one alert can arrive **four times** [S52].
   - **Late alerts:** "Once Per Bar Close" alerts can fire seconds late. At a session close they fire about a minute late [S53].
   - **Consequence:** answer within milliseconds, never return a 5xx for a business rejection, and keep the idempotency key.
10. **Latency at our scale is decided by TradingView, not by our server or Angel.**
    - **TradingView to us:** Azure's published median round trip from West US 2 to Central India is **210 ms** [S55].
    - **Us to the brokers:** from an Azure Central India VM, a TCP connect to Angel's order API took a median **7.4 ms**. Kite, Upstox, Dhan and Fyers edges took 5.7–6.1 ms [S56].
    - **Consequence:** moving to a Mumbai region would save single milliseconds and is not worth doing.
11. **Broker recommendation: stay on Angel for now. Zerodha Kite Connect is the best fallback.**
    - **Angel:** free, with a working integration. Its weak points are no sandbox, unclear MPP and SL-M behaviour, a flaky rate limiter and slow support.
    - **Zerodha Kite Connect:**
      - an explicit `market_protection` parameter that also covers SL-M [S34];
      - a sandbox at `sandbox.kite.trade` [S37] (Zerodha's own FAQ still says no sandbox [S38]: CONTRADICTION);
      - the ₹500/month fee is waived from Oct 2026 for months with ₹2,000 or more of brokerage [S35];
      - the best documentation.
    - **Upstox:** the strongest free option, with a sandbox and kill-switch and static-IP APIs [S40][S41][S42].
    - **ICICI Breeze is unsuitable for us.** It rejects market orders and forbids intraday margin orders via the API [S45].
    - **When to switch:** only if the one-share test shows Angel's stop-loss handling cannot be made safe.
12. **Open source.** OpenAlgo is the most relevant project: AGPL-3.0, 39 broker plugins including Angel One, an "API Analyzer" sandbox with ₹1 crore of virtual capital, and MPP-slab code [S57][S58]. **Borrow ideas, not code**, because AGPL-3.0 code would bring AGPL-3.0 obligations into BasTrade. NautilusTrader and Lean show how one engine can drive backtest and live; Lean also has an Apache-2.0 Zerodha brokerage [S58][S59]. None of the others targets Angel.
13. **Testing.**
    - **What exists:** BasTrade already has a pure engine plus replay.
    - **What is missing:** a replay feed so paper mode runs outside market hours; a mock SmartAPI server that models MPP, SL-L, partial fills and the auction window; safe live probes; and a one-share live ladder (section 5). Probes means AMO or far-away limit orders that never fill.
    - **TradingView:** alerts do not fire in Bar Replay (UNVERIFIED [S67]). Test the webhook end to end with a 24x7 symbol, such as a crypto pair, pointed at a staging endpoint.

---

## 2. Findings by research question

### 2.1 Q1: The retail algo-trading landscape in India (2026)

**How it works now.**
- **The model:** SEBI's 4 Feb 2025 circular made the broker the "principal" and any algo provider its "agent". Every API order must carry an exchange-issued identifier. "Open APIs" are banned; access goes only through a unique client API key plus a whitelisted static IP, with OAuth and two-factor authentication [S1 §5.I–II].
- **Who must register:** algos written by tech-savvy retail investors register with the exchange only if they exceed the orders-per-second threshold [S1 §5.I(c)].
- **Third-party algo providers:** they must be empanelled with the exchanges [S1 §5.III]. NSE requires their strategies to run on the broker's servers [S4 §14][S6 Q5]. Black-box algo providers must also register as SEBI Research Analysts [S1 §5.V][S6 Q4].
- **Practical effect:** retail users fall into three groups. The first is no-code or empanelled platforms hosted in broker infrastructure. The second is broker-built algos. The third is self-coders with a static IP, which is us [S15][S44].

**Players.**
- **Brokers with APIs:** Angel One SmartAPI, Zerodha Kite Connect, Upstox, Dhan (DhanHQ), Fyers, ICICI Breeze, Kotak Neo, 5paisa and Shoonya/Finvasia (section 4).
- **Tradetron:** Neutrino Trading Pvt Ltd is listed by NSE as an empanelled white-box algo provider (provisional, since 25 Nov 2025) and by BSE as final (from 5 Oct 2026). This is the vendor's own claim and cites NSE/INVG/71470 and BSE 20261005-38 [S62] (SECONDARY; NSE list not fetched). A SEBI adjudication order dated Mar 2026 concerns Tradetron strategies "offering assured returns" (title and snippet only; the SEBI site did not resolve from our host) (UNVERIFIED).
- **Streak (Zerodha-backed):** Streak announced on 19 Nov 2026 that the whole platform shuts at 4:00 pm on 10 Dec 2026 [S63] (SECONDARY).
- **AlgoTest:** sells TradingView-signal automation and paper trading (vendor pages via search; UNVERIFIED).
- **uTrade, Quantiply and others:** marketing pages only. Empanelment status was not verified against NSE's list.
- **Fyers:** offers "FYERS Automate", hosted inside its own infrastructure, as the compliant path for non-coders [S44].

**Adoption and costs.**
- **Adoption:** no primary 2026 statistic on retail algo adoption was found. One secondary post claims 53.8% of NSE cash turnover was algorithmic in FY25 (UNVERIFIED). Medianama reports retail users moving to AI agents and broker MCP tools, and being blocked for dynamic IPs [S60].
- **Costs for a self-coder:**
  - broker API fees, usually ₹0 now (section 4);
  - a static IP, e.g. a cloud VM or an ISP add-on;
  - brokerage plus statutory charges. At Angel, intraday brokerage is the lower of ₹20 or 0.1% per executed order (minimum ₹5). STT is 0.025% on the sell side. NSE transaction charge is 0.0030699%. Stamp duty is 0.003% on the buy side. GST is 18% [S21].
- **Broker fees allowed:** brokers may charge API fees on top of brokerage, and may pass on exchange algo-registration fees [S3 §J.2].

### 2.2 Q2: SEBI and exchange rules for retail algo trading

**Timeline (VERIFIED).**

| Date | Event | Source |
|---|---|---|
| 4 Feb 2025 | SEBI circular SEBI/HO/MIRSD/MIRSD-PoD/P/CIR/2025/0000013 "Safer participation of retail investors in Algorithmic trading". Original go-live 1 Aug 2025. | [S1] |
| 29 Apr 2025 | NSE/MSD/67753, the consolidated circular for non-NEAT front ends. §8.1.1.12: "Algo orders with order type as Market Order are not permitted." §8.1.2.1 (commodity): IOC and market orders not allowed. | [S7] |
| 5 May 2025 | NSE/INVG/67858 implementation standards (API access, OPS threshold, tagging, kill switch). | [S3] |
| 30 Jun 2025 | NSE/CMTR/68802: NSE pre-emptively rejects algo market orders in the capital market segment from 7 Jul 2025. This does not apply to the closing session or post-close. | [S8] |
| 22 Jul 2025 | NSE/INVG/69255 detailed operational modalities (Annexure I). | [S4] |
| 29 Jul 2025 | SEBI extended go-live to 1 Oct 2025 (cited inside [S2]). | [S2] |
| 19 Sep 2025 | NSE/INVG/70309 corrigendum (empanelment documents and order-tag wording). | [S5] |
| 30 Sep 2025 | SEBI/HO/MIRSD/MIRSD-PoD/P/CIR/2025/132. Ready brokers go live 1 Oct 2025. Milestones on 31 Oct and 30 Nov 2025 and 3 Jan 2026 (mock participation). Non-compliant brokers barred from onboarding new API clients from 5 Jan 2026. **Applies to all brokers from 1 Apr 2026.** | [S2] |
| 3 Nov 2025 | NSE FAQ (static IP only for tech-savvy clients, mock exemption, market and IOC). | [S6] |
| 17 Apr 2026 | NSE/INSP/73792: standardised penalties for brokers (cited for algo market orders). | [S14][S11] |
| 20 Nov 2026 | NSE/INSP/77559: static IP only for tech-savvy clients, a mandatory undertaking, and penalties on brokers. | [S9] |
| 23 Nov 2026 | BSE Notice 20261123-13, the same content as NSE/INSP/77559. | [S10] |
| 7 Dec 2026 | NSE closing auction session revised ("CAS 2.0", 3:30–3:40 pm). | [S11] |

**Each rule, applied to us.**

- **Algo IDs and tagging.**
  - **What the exchange requires:** every order arriving via API counts as an algo order and must be tagged [S4 §2.8][S6 Q8]. Client Direct API orders use NNF prefix "444444444444", with the 13th digit "0", "2" or "4" for algo [S4 §2.1][S6 Q7].
  - **Below 10 OPS:** the broker sends algo ID "99999" with 13th digit "0" [S4 §8.2.4].
  - **What we do:** the broker does the tagging. We do not send an algo ID.
  - **API keys:** non-registered algos may use only one predefined API key [S3 §A.4][S22, admin 1 Aug 2025].
- **White box, black box and Research Analyst registration.** White box means the logic is disclosed and replicable. Black box means it is not. Black-box *providers* must register as SEBI Research Analysts, keep a research report per algo, and re-register when the logic changes [S1 §5.V][S4 §13]. When a tech-savvy client writes the algo, "the entire responsibility of the logic … and RMS requirement … will be ensured by the Tech Savvy client" [S4 §13.1.3]. **Not applicable to BasTrade**, since we are not a provider.
- **Empanelled algo providers.** Only empanelled providers may serve other people's algos. They must host on the broker's servers and may not run strategies for several third-party Research Analysts [S1 §5.III][S6 Q1, Q4, Q5]. **Not applicable**, but it means BasTrade must never place orders for anyone outside the account holder's family.
- **Static IP and API key.**
  - **Mandatory:** static IP is required for client-generated algos [S3 §A.5].
  - **Primary, secondary and changes:** one primary and an optional secondary IP. The mapping may change at most once per calendar week, with exceptions on request [S3 §A.1–A.2, A.6][S15].
  - **Sharing:** one IP maps to one client, but family members as defined by SEBI may share one on a written or 2FA request [S3 §A.7][S15].
  - **Sessions:** all API sessions must be logged out before the next trading day [S3 §A.8].
  - **Who may have one:** since 20 Nov 2026, only clients who "develop their own algos using programming knowledge" [S9][S10].
- **OPS thresholds.** The threshold order rate (TOPS) is 10 orders per second per exchange or segment, measured on the broker server's calendar second. Brokers may set lower per-client limits and must reject excess orders [S3 §B.2, B.5, F]. Angel enforces 9 per second [S16][S23]. Zerodha returns HTTP 429 above 10 [S33].
- **Order-type restrictions.**
  - **Algo market orders, normal session:** not permitted [S7]. Pre-emptively rejected by NSE in the cash market [S8]. Penalised [S11 §7.4.3].
  - **Market-price-protection check:** brokers must apply "a pre-set percentage of LTP … accompanied by a limit price" [S4 §11.1 row 5][S7].
  - **Commodity segment:** market and IOC are barred outright [S4 §11.4.6].
  - **Broker duty:** brokers must block whatever the exchange restricts [S3 §B.4][S4 §10.4].
  - **In CAS:** stop-loss, IOC and disclosed-quantity orders are not allowed, while algo market orders are [S11].
- **Broker hosting versus tech-savvy self-hosting.** NSE says strategies must run on broker servers, except that a tech-savvy client "is required to host the Algo using a static IP at their end where Algo logic resides" [S6 Q5][S9]. **This is exactly our model.**
- **Kill switches.** Exchanges keep "the ability to use the kill switch for orders emanating from a particular algo id" [S1 §5.IV(a)(iii)]. They may kill any rogue algo [S3 §J.3]. Each algo system must also stop itself automatically in a loop or runaway [S4 §11.1 row 7][S7 §8.1.1.6].
  - **Broker-side kill switches:** Upstox exposes a kill-switch API [S42]. No Angel kill-switch API was found (UNVERIFIED).
  - **Auction window:** the exchange kill switch, cancel-on-logout and quick order cancel do not work from 3:30 to 3:40 pm [S11, FAQ Q64].
- **Mock-session obligations.** Registered retail algos must join monthly mocks [S4 §12.1]. Individual tech-savvy clients are exempt [S6 Q9][S15].
- **2026 amendments.** The 1 Apr 2026 go-live [S2]. The 17 Apr 2026 penalty rationalisation [S14]. The 20 Nov 2026 tech-savvy circular (NSE) and the 23 Nov 2026 notice (BSE) [S9][S10]. The closing-auction changes of 3 Aug 2026 and 7 Dec 2026, which matter for end-of-day exits [S11][S16]. **No 2026 SEBI amendment to the 4 Feb 2025 algo circular itself was found.** The SEBI website did not resolve from our host, so this is not exhaustive.

### 2.3 Q3: What we can and cannot do

See the **Can / Cannot table in section 3**. In short:
- Use LIMIT orders, SL-L orders and AMO.
- GTT is fine for CNC only.
- Do not rely on MARKET, SL-M or IOC.
- Intraday shorts are allowed if squared off the same day.
- Close MIS positions ourselves, before Angel's auto square-off.

### 2.4 Q4: How people work around the market-order ban, legitimately

**Compliant patterns, where every order reaches the exchange as a limit order:**

1. **Broker market protection (MPP).** The client sends MARKET and the broker converts it to a limit order inside a band.
   - **Zerodha:** requires `market_protection` > 0 (a custom percentage) or −1 (automatic). Zero is rejected, "This includes SL-M orders" [S33][S34].
   - **Angel:** converts automatically at about 0.5% for cash stocks. The order stays open as a limit order if price runs past the band [S16][S17].
   - **Fyers:** auto-converts market orders into MPP orders [S44].
   - **Kotak:** auto-converts to limit at 2% of LTP below ₹100, 1% between ₹100 and ₹500, and less above that [S46].
   - **Risk:** the order may not fill in a fast market. With automatic conversion you also do not control or know the limit price in advance.
2. **Your own marketable limit order.** The client computes LTP or best ask plus a buffer, rounds it to the tick, and sends LIMIT.
   - **QuantGrid:** for ICICI, where market orders are rejected outright, it "sends a limit order 5% through ICICI's own quote instead". It warns that "the order can rest unfilled, including on a square-off" [S64].
   - **OpenAlgo:** has an MPP-slab helper: equity and futures at 2%, 1% and 0.5%; options at 5%, 3%, 2% and 1% by price band [S57].
   - **This is what we recommend** for BasTrade entries and exits.
3. **SL-L instead of SL-M.** Place a stop-limit with a gap between trigger and limit. Angel's own support page advises "a sufficient gap between the trigger price and limit price". Angel's app defaults the limit 2 ticks beyond the trigger [S18].
4. **Repricing or "chasing".** Modify or cancel and replace an unfilled limit order towards the market.
   - **Rate limits:** each modify counts towards Angel's 9 per second, 500 per minute and 1,000 per hour [S16].
   - **Order-to-trade penalties:** exchanges fine high order-to-trade ratios (SECONDARY, figures not verified).
   - **Modification caps:** one user reports a 25-modification cap on an SL order (SECONDARY, broker unclear).
   - **Our case:** keep chasing bounded, e.g. at most 3 reprices.
5. **GTT or broker-side triggers** for CNC stops and targets. Angel GTT supports only NSE and BSE, and only `DELIVERY` and `MARGIN` products [S16]. **It cannot be used for MIS.**
6. **The auction window.** Algo market orders are allowed in pre-open and in the closing auction, with no penalty [S11 §7.4.2–7.4.3, FAQ Q50–52]. This is a sanctioned window, not a workaround. But it only applies to auction-eligible (F&O) stocks, and orders fill at the auction's single equilibrium price.

**Rule evasion (reported here, not recommended).** Search snippets mention:
- routing order flow so it is not tagged as algo, for example passing automation through IBT or STWT front ends meant for manual entry;
- third-party platforms handing out static IPs to non-coders;
- several clients on one IP.

The second is exactly what NSE/INSP/77559 now penalises [S9]. Orders via the API are algo orders by definition [S4 §2.8]. IBT and STWT front ends must capture manual order entry [S4 §2.4]. **Risk:** penalties on the broker, which it will pass on to the client by suspending API access; loss of exchange grievance protection; and possible SEBI action.

### 2.5 Q5: The best broker for algo trading in 2026

The full matrix is in **section 4**. The recommendation for BasTrade:

- **Stay on Angel One now.** Switching costs a new adapter, new symbol tokens, new auth and a new static-IP registration. The things that hurt us at Angel are fixable on our side:
  - send our own marketable LIMIT;
  - use SL-L plus a watchdog;
  - handle MIS square-off ourselves;
  - back off on false 403 rate-limit errors.
- **Angel's structural weaknesses:**
  - no sandbox or UAT [S24];
  - unclear MPP and SL-M behaviour [S15 vs S16][S28];
  - a rate limiter with reported false positives [S26];
  - WAF and empty-body 400 errors on `placeOrder` [S29];
  - support that is slow or silent on the forum [S25][S28];
  - an official JS SDK last pushed 23 Apr 2025 [S58].
- **If we switch, choose Zerodha Kite Connect.** It documents MPP clearly, including for SL-M [S34], has a sandbox [S37], publishes the 10-OPS rule as a 429 response [S33], and is free in months with ₹2,000 or more of brokerage [S35].
- **Upstox is second.** It is free, with a sandbox, a 50/s standard API limit, 10/s orders, and kill-switch and static-IP APIs [S40][S41][S42].
- **Dhan is third.** The trading API is free and there is a sandbox, but the data API costs ₹499/month [S48].
- **When to switch:** only if the one-share live test (section 5, L6) shows Angel's stop handling cannot be made safe, or Angel's 403 errors start blocking exits.

### 2.6 Q6: Minimal latency for retail algo trading in India

**Where things are.**
- **Our VM:** reports `location=CentralIndia` (Azure Central India is Pune; South India is Chennai; West India is Mumbai) [S55][S56].
- **Angel's endpoints:** they resolve to Angel-owned 103.82.178.x addresses, not a CDN. Order API: `apiconnect.angelone.in` → 103.82.178.77. WebSocket: `smartapisocket.angelone.in` → 103.82.178.35–39 [S56].
- **Other brokers:** Kite, Upstox and Fyers REST sit behind Cloudflare. Dhan sits behind CloudFront [S56]. A low connect time to a CDN edge does not show the latency to the broker's own servers.
- **Exchange:** NSE's colocation is in Mumbai, but retail API orders always pass through the broker's systems, so the exchange's location does not matter to us.

**Measured on 28 Nov 2026 at 22:06 IST, market closed: 15 TCP connects per host from our Azure Central India VM [S56].**

| Endpoint | Median TCP connect | Min–max |
|---|---|---|
| apiconnect.angelone.in:443 | 7.4 ms | 5.8–9.8 ms |
| Angel WebSocket IP :443 | 5.3 ms | 4.6–7.2 ms |
| api.kite.trade (Cloudflare) | 5.7 ms | 5.3–6.4 ms |
| api.upstox.com (Cloudflare) | 6.0 ms | 4.6–6.4 ms |
| api.dhan.co (CloudFront) | 6.1 ms | 5.3–6.6 ms |
| api-t1.fyers.in (Cloudflare) | 5.8 ms | 4.8–6.7 ms |

These figures are a TCP handshake only. They do not include TLS, broker processing, risk checks or the exchange's acknowledgement. Market-hours numbers may differ.

**What reported order latencies look like.**
- **Angel:** one user measured about 980 ms on average for order placement and cancellation from AWS Mumbai (100+ orders, 920–1,424 ms) **in Jan 2021** [S30]. That is stale; no 2026 measurement was found.
- **Kotak:** claims "less than 50 milliseconds" [S47] (vendor claim).
- **What to do:** measure our own `placeOrder` round trip during market hours with a far-away limit order and log it (section 5, L5).

**TradingView webhook delivery.**
- **Source:** the four sender IPs (52.89.214.238, 34.212.75.30, 54.218.53.128 and 52.32.178.7) all sit in AWS **us-west-2 (Oregon)** [S50][S54].
- **Distance:** Azure's published median round trip from West US 2 to Central India is **210 ms** [S55]. That is Azure-to-Azure; the AWS-to-Azure internet path will be similar or worse (UNVERIFIED).
- **Connection cost:** a fresh TCP plus TLS 1.3 connection costs about 2 round trips before the request, so roughly 0.4–0.6 s per webhook. That is an estimate; whether TradingView reuses connections is undocumented.
- **Limits and retries:** TradingView cancels after 3 seconds [S50][S51] and resends on 5xx except 504, after 5 seconds, up to 3 times [S52].
- **Late alerts:** "Once Per Bar Close" alerts wait for the first trade of the next bar, so they can be seconds late. With no trades they close the bar 1 minute after its formal close [S53].
- **Other rules:** no IPv6, ports 80 and 443 only, and TradingView 2FA required [S50].

**REST versus WebSocket for orders.**
- **Placing orders:** Angel accepts orders only via REST [S16].
- **Fills and status:** they arrive via the WebSocket order-status feed or postback. Postback is HTTPS on port 443 only; for AMO orders it fires at 9:00 am [S16].
- **What helps:** keep one keep-alive HTTPS connection to `apiconnect.angelone.in`, which saves the TCP and TLS round trips on each order (about 10–15 ms here). Keep the market-data WebSocket warm, with a heartbeat `ping` every 30 seconds [S16].
- **Reconnects:** after one, resubscribe explicitly. A user saw no ticks after an SDK auto-reconnect [S32-related; t/5594, SECONDARY].

**Realistic end to end.**
1. The bar closes, and TradingView fires the alert: 0 to several seconds [S53].
2. The webhook reaches us: about 0.3–0.7 s (estimate).
3. BasTrade decides: well under 10 ms, since the engine does no I/O.
4. Angel processes the order and NSE acknowledges it: unknown, measure it.
5. **Expected total:** about 1–3 s from bar close to exchange acknowledgement.

**What actually matters at our scale:**
- answering TradingView fast, with no 5xx, to avoid duplicates;
- idempotency;
- choosing the right limit buffer so orders fill;
- correct behaviour near the close;
- detecting a stale feed.

It is not worth chasing milliseconds by moving regions.

### 2.7 Q7: Open-source algo trading systems

GitHub metadata was read on 2026-11-28 [S58].

| Project | What it is | Indian brokers | Paper / sandbox / replay | Licence | Activity |
|---|---|---|---|---|---|
| **OpenAlgo** (marketcalls) | Self-hosted Flask + React bridge and platform with a unified REST API (`/api/v1`), TradingView, Amibroker and ChartInk webhooks, a no-code "Flow" builder, and a latency monitor | 39 plugins incl. **AngelOne**, Zerodha, Upstox, Dhan (live and sandbox), Fyers, Kotak Neo, Shoonya, 5paisa [S57] | **API Analyzer mode**: ₹1 crore sandbox capital; MARKET, LIMIT, SL and SL-M; margin model; configurable square-off; separate DB [S57] | AGPL-3.0 | 3,061 stars; pushed 2026-11-27 |
| NautilusTrader | Rust-core event-driven engine; same strategy code in backtest and live; nanosecond backtests with order-book, tick and bar data | None Indian; Interactive Brokers is multi-venue [S59] | Backtest engine with fill and latency models; sandbox venues | LGPL-3.0 | 31.9k stars; pushed 2026-11-28 |
| Lean (QuantConnect) | C#/Python engine; backtest and live | **Zerodha and Samco brokerages** (separate Apache-2.0 repos, pushed 2026-11-27) [S58] | Backtest and paper | Apache-2.0 | 22.8k stars; active |
| Backtrader | Python backtesting library | Community adapters only | Backtest; broker simulation | GPL-3.0 | **Stale**: last push 2024-08-19 |
| vectorbt | Vectorised NumPy and Numba research and backtesting | None | Fast parameter sweeps | GitHub reports "NOASSERTION". **Read LICENSE before reuse** (UNVERIFIED terms) | 9.9k stars; active |
| Jesse | Crypto bot and backtester | None | Backtest and paper | MIT | 8.8k stars; active |
| Freqtrade | Crypto bot | None | "dry-run" paper mode; backtesting; hyperopt | GPL-3.0 | 57k stars; active |
| Hummingbot | Crypto market-making framework | None | Paper exchange connectors | Apache-2.0 | 21k stars; active |
| smartapi-javascript (Angel) | Official Node SDK | Angel | none | none declared | **Last push 2025-04-23**; 28 stars [S58] |
| smartapi-python (Angel) | Official Python SDK | Angel | none | none declared | Last push 2025-05-27 [S58] |
| pykiteconnect, DhanHQ-py | Official SDKs | Zerodha; Dhan | Kite sandbox [S37]; Dhan sandbox [S48] | MIT; MIT | Pushed 2026-09-15; 2026-11-26 |

**What to borrow:**
- **OpenAlgo:**
  - the MPP-slab idea (`utils/mpp_slab.py`: price-banded protection percentages, tick rounding, separate option slabs) for our own marketable-limit pricing [S57];
  - "Analyzer mode" as a model for a broker-shaped paper adapter with its own database and a scheduled square-off;
  - its per-broker mapping, e.g. Angel's `SL-M`→`STOPLOSS_MARKET` and `variety: STOPLOSS` [S57].
  - **Do not copy AGPL code** into BasTrade.
- **NautilusTrader and Lean:** BasTrade's architecture already matches their "one engine, two adapters" idea. Borrow their *fill-model* and *latency-model* concepts for the replay simulator: queue position, a slippage model, and a delay between "sent" and "acknowledged". From Lean's Zerodha brokerage (Apache-2.0), take its fee model and order-state mapping.
- **Freqtrade:** its dry-run mode, which uses the same code path on live data with simulated fills, is the pattern for our paper mode.

### 2.8 Q8: Testing (sandbox, paper, off-hours, live)

**Which brokers have a real sandbox or UAT:**
- **Upstox:** yes. `sandbox.upstox.com` with a 30-day sandbox token, for order APIs flagged "Sandbox enabled". Rolled out in phases; one sandbox app per user [S41][S42].
- **Dhan:** yes. `sandbox.dhan.co`, usable without a Dhan account (docs and search snippets; the docs site did not render for our fetcher) [S48].
- **Zerodha:** a sandbox at `sandbox.kite.trade` with shared demo credentials [S37]. Zerodha's support FAQ still says "No" [S38]. **CONTRADICTION**; treat the docs page as current.
- **Fyers:** one secondary review claims a sandbox. **UNVERIFIED**; Fyers' own pages did not show one.
- **Angel:** **none** [S24][S25].
- **ICICI, Kotak, 5paisa, Shoonya:** none found (UNVERIFIED).

**NSE mock sessions:**
- **When:** the monthly calendar is in [S12]. Mocks run two sessions (primary site and DR site) on a compressed timetable. For example, normal market 11:15 am to 2:00 pm, then a DR session that opens at 3:00 pm [S13].
- **Who:** tech-savvy clients are not required to attend [S6].
- **Through Angel:** no evidence that Angel opens them to SmartAPI clients. The next calendared mock is **5 Dec 2026** [S12]. Ask Angel (section 6).
- **Hazard:** mock prices may leak into Angel's candle data [S27].

**Market replay and simulated exchanges:**
- **What we have:** BasTrade already replays TradingView trade lists over Angel 1-minute candles.
- **Next step:** drive the **live code path** from a replay clock and feed, so the paper broker fills against replayed bars as well as live LTP. Then paper mode works off-hours.
- **Fill model for 1-minute bars:**
  - assume a price path within each bar: open, then the nearer of high or low, then the other, then close;
  - a limit fills only if the bar trades through the price by at least one tick;
  - apply MPP bands so a marketable limit beyond the band does not fill;
  - SL-L triggers on touch but fills only if the limit is reachable;
  - gaps at the open fill at the open, not at the trigger;
  - drop the auction window and stop-loss orders around the close according to the date: the 3 Aug 2026 rules, then the 7 Dec 2026 rules [S11][S16].

**Safe testing against the real broker:**
- **Far-away limit orders:** a buy limit well below LTP but inside the daily price band, cancelled within seconds. This exercises auth, static IP, tagging, rate limits and cancel, with zero fill risk. Prices outside the band or the exchange's limit-price-protection range are rejected, which is itself a useful negative test.
- **AMO:** orders placed after hours become AMO automatically [S16]. Place an AMO limit far from the market and cancel it before 9:00 am. That tests the order path on any evening. Postback for AMO only fires at 9:00 am [S16].
- **One share, live:** buy one share of a liquid, low-priced stock with a marketable limit, then attach SL-L and target LIMIT orders and exercise the OCO cancel. Repeat with SL-M once, to observe what Angel actually does (order-book `ordertype` and `price` after trigger). This is the only way to answer the SL-M question for certain until Angel replies.

**End-to-end TradingView testing:**
- **No manual trigger:** TradingView has no "trigger now" button (feature request, SECONDARY).
- **No alerts in replay:** alerts are real-time only and do not fire in Bar Replay (SECONDARY [S67]).
- **The workaround:** create alerts on a fast-firing condition on a 24x7 symbol (a crypto pair) pointed at a **staging** BasTrade endpoint, such as a separate path with a separate secret and paper broker. Check the Alert Log's "Webhook status" column [S50]. Test the 3-second timeout and the resend behaviour deliberately: make staging return a 500 and confirm we receive four copies but act once [S52].

---

## 3. Can / Cannot table for BasTrade

Setup: self-hosted on Azure with a static IPv4, Angel SmartAPI, NSE cash equity, MIS and CNC, long and intraday short, under 10 OPS.

| Item | Status for us | Detail and action | Sources |
|---|---|---|---|
| Algo registration with NSE | **Not needed** | Below 10 OPS (Angel caps at 9 per second) the broker tags orders with generic algo ID 99999. Only one API key may be used for these orders. | [S3][S4 §8.2.4][S16][S22] |
| Static IP | **Required (have it)** | IPv4 only, primary plus secondary, change at most weekly. Enforced on place, modify, cancel and GTT only; data and WebSocket work from any IP. | [S15][S23][S27] |
| Tech-savvy undertaking | **Expected (new)** | The broker must take it from us: we write our own algos, and we have no exchange grievance recourse for losses from the algo's logic. Wait for Angel's process (open question 5). | [S9][S10] |
| TradingView-webhook automation | **Permitted** | It is a client-generated algo. The orders come from our static IP and the logic is ours (Pine plus BasTrade). Not permitted if the Pine logic is a third party's paid black box (the "own algo" test). | [S1][S6 Q5][S9] |
| Monthly mock participation | **Not required** | Tech-savvy clients are exempt. | [S6 Q9][S15] |
| MARKET order | **Avoid** | Angel converts it to a limit about 0.5% away, or calls it prohibited (CONTRADICTION). NSE rejects true algo market orders. It may not fill. **Replace with our own marketable LIMIT.** | [S7][S8][S15][S16][S17] |
| LIMIT order | **Yes** | The default for entries, targets and exits. | [S16] |
| SL-L (`STOPLOSS_LIMIT`, variety `STOPLOSS`) | **Yes (recommended stop)** | Set a gap between trigger and limit (at least the MPP band or N ticks). Add a watchdog that reprices if it triggers but does not fill. | [S16][S18] |
| SL-M (`STOPLOSS_MARKET`) | **Unclear, do not rely on it** | Still in Angel's enum. Whether MPP applies at trigger, or the order is rejected, is undocumented. Zerodha requires protection for SL-M by exchange mandate. Test with one share and ask Angel. | [S16][S28][S33][S57] |
| IOC | **No** | Angel says prohibited for algos. | [S15] |
| AMO | **Yes** | Automatic after hours. MPP does not apply to post-market session orders. Use AMO **LIMIT** for off-hours path tests. | [S16][S17] |
| GTT | **CNC only** | Angel GTT supports NSE and BSE with `DELIVERY` or `MARGIN` products only, so not MIS. It shares the 9 OPS budget. | [S16] |
| Bracket (ROBO, product `BO`) | **Exists, not recommended** | Users placed ROBO orders after 1 Apr 2026. Reports say trailing stop-loss does not work, and errors appeared on stale keys. ROBO auto square-off is 3:05 pm (from 3 Aug 2026). | [S16][S31] |
| Cover order | **No** | Not in SmartAPI's varieties (NORMAL, STOPLOSS, ROBO). | [S16] |
| Intraday short (MIS sell first) | **Yes, with care** | SEBI allows retail short selling; naked short selling (a delivery default) is prohibited. Retail short-sale disclosure is due by end of day (broker process; ask Angel). Not every stock may be shortable intraday at Angel (ask). Always cover the same day. | [S66] |
| CNC short (sell without holdings) | **No** | It would be a naked short and go to auction penalties. | [S66] |
| Broker auto square-off (MIS) | **Avoid relying on it** | 3:10 pm since 3 Aug 2026 per Angel docs; 3:15 pm per the support page (stale). ₹20 per executed order. Times may change on 7 Dec 2026. **Exit ourselves before about 3:00–3:05 pm.** | [S16][S19][S20] |
| SL orders near the close | **Constrained** | From 7 Dec 2026, stop-loss orders on auction-eligible stocks are not carried into the auction at 3:30 pm. Before that, SL was disallowed from 3:15 to 3:40 pm. | [S11][S16] |
| Order rate | **Fine** | 9 per second combined for place, modify and cancel; 500 per minute and 1,000 per hour each; order book 1 per second. Plan for spurious 403 errors. | [S16][S26] |
| Daily session | **Re-login daily** | Tokens expire at midnight. TOTP `generateSession` still in use (Nov 2026). | [S23][S32] |
| Sandbox | **None at Angel** | Use our own mock server and replay (section 5). | [S24] |
| Kill switch | **Build our own** | No Angel kill-switch API found (UNVERIFIED). The exchange can kill our algo ID. Our system must self-halt on loops and runaways. | [S1][S4 §11.1 row 7] |

---

## 4. Broker comparison (API facts as of Nov 2026)

"n/v" means not verified from a primary source.

| Broker | API cost | Order rate limit | Data limits | WebSocket and depth | Historical data | MARKET and SL-M via API after Apr 2026 | Sandbox | Static IP | Latency, reliability and SDK notes |
|---|---|---|---|---|---|---|---|---|---|
| **Angel One SmartAPI** | Free (brokerage: lower of ₹20 or 0.1%, minimum ₹5) [S21] | 9/s combined for place, modify and cancel; 500/min and 1,000/hr each [S16] | Quote 1/s, 50 symbols; candles 2/s, 40/min, 2,000/hr [S16] | 3 connections per client; 1,000 token-modes per session; best-5 depth in SnapQuote; ping every 30 s [S16] | 1-minute candles, 30 days per request [S16]; total history n/v | MARKET converted by MPP (~0.5% cash) per docs [S16][S17] vs "strictly prohibited" [S15]; SL-M **unclear** [S28] | **No** [S24] | IPv4; primary plus secondary; weekly change; orders only [S15][S23] | 2021 user report of ~980 ms orders (stale) [S30]; 2026 false 403s and WAF 400s [S26][S29]; JS SDK stale (Apr 2025) [S58] |
| **Zerodha Kite Connect** | Personal free (no data); Connect ₹500/mo with data; waived from Oct 2026 if brokerage ≥ ₹2,000/mo [S35][S36] | 10/s, 429 above that [S33] | n/v | Kite Ticker; depth n/v | Included in the ₹500 plan [S36] | MARKET and **SL-M allowed with `market_protection`** (>0 or −1); 0 rejected [S33][S34] | **Yes**, `sandbox.kite.trade` [S37] (FAQ says no [S38]) | Orders only; one IP per developer profile shared across that profile's accounts [S33] | Best-documented; large forum; SDKs in 8 languages [S36] |
| **Upstox** | Free; "Upstox Plus" paid for D30 depth and expired contracts [S40] | 10/s, 500/min, 2,000/30 min for regular algos; 50/s registered [S40] | Standard APIs 50/s; 500 keys per quote [S40] | 5,000 keys per feed; 2 connections standard, 5 on Plus; D30 depth on Plus [S40] | Interval-dependent ranges [S40] | n/v | **Yes**, orders [S41] | Static IP and kill-switch APIs [S42] | Repeated breaches can suspend access [S40] |
| **Dhan (DhanHQ)** | Trading API free; Data API ₹499 + GST/month [S48] | ~10/s (SECONDARY) | n/v | n/v | n/v | n/v | **Yes**, `sandbox.dhan.co` [S48] | Required (forum: DH-905 "Invalid IP", SECONDARY) | "Super orders" and forever orders; first-party MCP server [S48] |
| **Fyers** | Standard free; Prime paid [S43] | Transactions 10/s, 1,00,000/day [S43] | Data 5/s, 5,000/day; **3 per-minute breaches block you for the day** [S43] | Data socket 100 symbols; tick-by-tick 1 symbol (Standard) [S43] | Intraday 1 year, daily 5 years (Standard) [S43] | MARKET auto-converted to MPP [S44]; SL-M n/v | n/v | Orders only from the app ID mapped to the IP; daily 2FA [S44] | Rate limits revised 16 Oct 2026 (snippet) |
| **ICICI Breeze** | Free | 10/s combined; 100 calls/min, 5,000/day (FAQ) [S45] | see left | n/v | n/v | **MARKET not permitted**; **margin (intraday) and Option Plus orders prohibited via Breeze** [S45] | n/v | Weekly change; one key for unregistered algos [S45] | **Unsuitable for MIS** |
| **Kotak Neo** | Free; ₹0 brokerage on trade-free plans for API orders [S47] | 10/s [S47] | n/v | n/v | n/v | MARKET converted to limit (2% below ₹100, 1% for ₹100–500, …), also for AMO [S46] | n/v | 2 IPs; change every 7 days; IPv4 [S46] | Claims "<50 ms" [S47] |
| **5paisa** | n/v | n/v | n/v | n/v | n/v | n/v | n/v | n/v | Not verified (searches blocked) |
| **Shoonya (Finvasia)** | Free | n/v | n/v | n/v | n/v | n/v | n/v | **IP whitelist needed for login and every endpoint**, data included [S49] | Supported by OpenAlgo [S57] |

**Verdict.** For a low-frequency, TradingView-driven, NSE cash-equity system, the brokers that behave predictably are those with **explicit** MPP semantics and a sandbox: Zerodha, then Upstox, then Dhan. Angel is acceptable if BasTrade sends its own LIMIT and SL-L orders. **Switching is not worth it today.** Re-evaluate after the one-share live test and Angel's support answers.

---

## 5. Recommended testing strategy for BasTrade

Each layer must pass before the next one runs.

- **L0. Pure engine unit tests (exists).** Add cases for:
  - SL-L versus target OCO;
  - the end-of-day exit cut-off as a date-dependent rule (before and after 3 Aug 2026, and after 7 Dec 2026);
  - short-side mirror math;
  - "entry unfilled after N seconds, then cancel" decisions;
  - idempotency under a four-times resend [S52].
- **L1. Broker-adapter contract tests.** Use fixtures recorded from real SmartAPI responses:
  - success;
  - AB1020 invalid order type;
  - AB4045 ROBO error;
  - 403 "exceeding access rate";
  - an empty-body 400;
  - AG8004 invalid key [S16][S26][S27][S29][S31].

  Assert the adapter never emits MARKET or IOC, and rounds every limit price to the tick.
- **L2. A mock SmartAPI server (end to end), with:**
  - REST order endpoints;
  - the WebSocket order-status and LTP feed;
  - a fill simulator that models MPP conversion (configurable band), SL-L trigger-then-limit, partial fills and rejections;
  - closing-auction behaviour (stop-loss cancelled at the auction start);
  - 9/s and 1,000/hr throttles that return 403;
  - midnight session expiry.

  Run the full TradingView, webhook, engine, order and exit pipeline against it in CI.
- **L3. Off-hours replay through the live code path.**
  - Drive the paper broker from a replay feed (Angel 1-minute candles, with Saturday and holiday bars dropped [S27]) through the same adapter interface as the live WebSocket.
  - Use the 1-minute fill model from section 2.8.
  - Gate it: a replay of a known day must reproduce TradingView's trade list within the agreed tolerance.
- **L4. Live, read-only (any market day):** login, getProfile, order book, positions, WebSocket subscribe, and a stale-feed detector. Log the static IP check and latency.
- **L5. Live orders that never fill:**
  - **During market hours:** a far-away LIMIT inside the price band, placed and cancelled within 2 seconds. Measure the `placeOrder` and `cancelOrder` round trips. Check the order-status WebSocket and postback events.
  - **After hours:** an AMO LIMIT, cancelled before 9:00 am [S16].
  - **Negative tests:** an order from a non-whitelisted IP is rejected; an 11th order in a second is throttled.
- **L6. Live with one share:**
  - **Long cycle:** a marketable-LIMIT entry, then SL-L and target LIMIT as OCO, then the target fills and the SL is cancelled, or the other way round; then our own end-of-day exit at the cut-off.
  - **SL-M probe, once:** record exactly what Angel does with `STOPLOSS_MARKET`: rejected, converted, and which limit price.
  - **Short cycle:** a one-share MIS short with mirrored SL and target.
  - **Checks:** brokerage and statutory charges match [S21].
- **L7. TradingView end to end:**
  - point a 24x7-symbol alert at the staging endpoint;
  - verify the response is well under 3 seconds;
  - make staging return a 500 and confirm four deliveries cause one action;
  - then switch the production Pine alerts on with the one-share configuration.
- **L8. Scale up:** move from one share to the configured share counts symbol by symbol, after N clean days at each step. Watch fill rates of the marketable limits, SL-L non-fills and 403s.

**Mock sessions.** Ask Angel whether SmartAPI clients may trade in the **5 Dec 2026** NSE mock [S12]. If yes, run L5 and L6 there. If not, skip mocks; we are exempt [S6].

---

## 6. Open questions for Angel One support

Send to smartapi@angelone.in. A forum user also suggests partners@angelone.in [S29].

1. **SL-M:** after 1 Apr 2026, does SmartAPI accept `ordertype=STOPLOSS_MARKET` for NSE cash equity (MIS and CNC)? If yes, is Market Price Protection applied at trigger, i.e. converted to SL-L, and with what limit? If no, what error is returned?
2. **MARKET:** your docs say API market orders "will be converted into limit orders … as per the MPP limits" [S16]. Your 13 Mar 2026 notice says market orders are "strictly prohibited" [S15]. Which is current for NSE equity? Is the converted limit price visible in the order book? Does an unfilled converted order stay open until we cancel it?
3. Can an API client set its own protection percentage, like Zerodha's `market_protection`? What is the field name?
4. Is **IOC** rejected for NSE equity via the API?
5. **Tech-savvy undertaking (NSE/INSP/77559, 20 Nov 2026):** when and how will Angel collect it from SmartAPI clients? Does an account holder qualify when the algo code is written by a SEBI-defined family member (self, spouse, dependent children, dependent parents)?
6. **CAS 2.0 from 7 Dec 2026:** what are the new MIS and ROBO auto square-off times? Will Angel cancel open MIS stop-loss orders before auto square-off? The support page still shows 3:15 pm [S19]; the developer docs show 3:10 pm [S16].
7. Confirm that our orders are tagged as client-direct API, algo ID 99999 with 13th digit "0", and that we send nothing extra.
8. **Rate limits:** is the 9/s limit per client code across all endpoints, or per order endpoint? Why do 403 "exceeding access rate" errors occur at around 0.3 requests per second on getOrderBook and getCandleData [S26]?
9. Is a sandbox or UAT on the roadmap? Can SmartAPI clients trade in NSE mock sessions (next: 5 Dec 2026)? Should we expect mock prices on the WebSocket and in candles on Saturdays [S27]?
10. When will IPv6 static IPs be supported [S23]? Is an Azure Central India IP acceptable? (We assume yes.)
11. **Shorting:** which NSE stocks may be shorted intraday via the API? How is the retail short-sale disclosure from SEBI's 5 Jan 2024 framework handled [S66]?
12. Is there a cap on modifications per order? Does Angel monitor order-to-trade ratio for API clients?
13. Is there a kill-switch API, or only the app or web kill switch?
14. What is the OAuth migration timeline? Will TOTP `generateSession` keep working [S22][S23][S32]?
15. Can GTT be used with `INTRADAY` products? Docs say DELIVERY and MARGIN only [S16].
16. Is the WebSocket order-status feed the recommended source of fills, rather than postback? Are fills guaranteed in order?

---

## 7. Sources

All read on 2026-11-28 unless stated. **PRIMARY** means a regulator, the exchange, the broker's own docs, or broker staff on the broker's own forum. **SECONDARY** means users, blogs, vendors or press. Sources more than about 9 months old are marked *stale*.

| ID | Source | URL | Source date | Type |
|---|---|---|---|---|
| S1 | SEBI circular SEBI/HO/MIRSD/MIRSD-PoD/P/CIR/2025/0000013 "Safer participation of retail investors in Algorithmic trading". The copy read is the one enclosed in NCDEX/TRADING-003/2025. Canonical: https://www.sebi.gov.in/legal/circulars/feb-2025/safer-participation-of-retail-investors-in-algorithmic-trading_91614.html (did not resolve from our host) | https://ncdex.com/public/uploads/circulars/Safer%20participation%20of%20retail%20investors%20in%20Algorithmic%20trading_1738763308.pdf | 4 Feb 2025 | PRIMARY |
| S2 | SEBI/HO/MIRSD/MIRSD-PoD/P/CIR/2025/132, extension and glide path (copy on CSE site) | https://www.cse-india.com/upload/upload/Sep_302025.pdf | 30 Sep 2025 | PRIMARY |
| S3 | NSE/INVG/67858 implementation standards | https://nsearchives.nseindia.com/content/circulars/INVG67858.pdf | 5 May 2025 | PRIMARY |
| S4 | NSE/INVG/69255 detailed operational modalities (Annexure I in zip) | https://nsearchives.nseindia.com/content/circulars/INVG69255.zip | 22 Jul 2025 | PRIMARY |
| S5 | NSE/INVG/70309 corrigendum | https://nsearchives.nseindia.com/content/circulars/INVG70309.zip | 19 Sep 2025 | PRIMARY |
| S6 | NSE FAQ, retail algo | https://nsearchives.nseindia.com/web/sites/default/files/inline-files/FAQ_Retail%20Algo_03112025_NSE.pdf | 3 Nov 2025 | PRIMARY |
| S7 | NSE/MSD/67753 consolidated non-NEAT front-end circular (third-party mirror) | https://www.ricago.com/assets/front/base/file/file_management/3598.pdf | 29 Apr 2025 | PRIMARY (mirror) |
| S8 | NSE/CMTR/68802 "Algo Market Order pre-emptive cancellation" | https://nsearchives.nseindia.com/content/circulars/CMTR68802.pdf | 30 Jun 2025 (effective 7 Jul 2025) | PRIMARY |
| S9 | NSE/INSP/77559 tech-savvy retail investors | https://nsearchives.nseindia.in/content/circulars/INSP77559.pdf | 20 Nov 2026 | PRIMARY |
| S10 | BSE Notice 20261123-13 (same subject) | https://www.bseindia.com/downloads/UploadDocs/Notices/20261123-13/20261123-13.pdf | 23 Nov 2026 | PRIMARY |
| S11 | NSE/CMTR/77355 revised closing auction session (CAS 2.0, effective 7 Dec 2026) plus Annexure B FAQ | https://nsearchives.nseindia.com/content/circulars/CMTR77355.zip | 6 Nov 2026 | PRIMARY |
| S12 | NSE/MSD/71999 contingency-drill and mock calendar 2026 | https://nsearchives.nseindia.com/content/circulars/MSD71999.pdf | 24 Dec 2025 | PRIMARY |
| S13 | NSE/CMTR/76826 (mock 10 Oct 2026); NSE/CMTR/77047 (mock 24 Oct 2026); NSE/CMTR/77645 (mock 28 Nov 2026, CAS 2.0 testing) | https://nsearchives.nseindia.com/content/circulars/CMTR76826.pdf ; https://nsearchives.nseindia.com/content/circulars/CMTR77047.pdf ; https://nsearchives.nseindia.com/content/circulars/CMTR77645.pdf | 9 Oct, 22 Oct and 27 Nov 2026 | PRIMARY |
| S14 | NSE/INSP/73792 penalty rationalisation | https://nsearchives.nseindia.com/content/circulars/INSP73792.zip | 17 Apr 2026 | PRIMARY |
| S15 | Angel One, "What's Changing in Angel One's SmartAPI Access from April 1, 2026" | https://www.angelone.in/news/market-updates/what-s-changing-in-angel-one-s-smartapi-access-from-april-1-2026 | Published 25 Feb 2026, updated 13 Mar 2026 | PRIMARY |
| S16 | Angel SmartAPI documentation (single-page docs: Orders, Rate Limit, CAS, WebSocket 2.0, GTT, Historical, Postback) | https://smartapi.angelbroking.com/docs/Orders (also /docs/RateLimit, /docs/WebSocket2) | Undated; read 28 Nov 2026 | PRIMARY |
| S17 | Angel One, "Market Price Protection (MPP) on Angel One" | https://www.angelone.in/news/product-updates/market-price-protection-mpp-on-angel-one-safeguarding-your-orders | Published 22 Nov 2024, updated 18 Jun 2026 | PRIMARY |
| S18 | Angel support, Stop Loss Order | https://www.angelone.in/support/your-orders/stop-loss-order | Undated | PRIMARY |
| S19 | Angel support, Square Off (3:15 pm; likely stale) | https://www.angelone.in/support/your-orders/square-off | Undated | PRIMARY |
| S20 | Angel support, Auto Square Off Charges (₹20 per executed order) | https://www.angelone.in/support/charges-and-cashbacks/auto-square-off-charges | Undated | PRIMARY |
| S21 | Angel brokerage and charges | https://www.angelone.in/exchange-transaction-charges | Read 28 Nov 2026 | PRIMARY |
| S22 | SmartAPI forum t/5254 "Important Updates … SEBI Guidelines" (admin posts), read via the forum JSON API | https://smartapi.angelone.in/smartapi/forum/topic/5254 | 21 Jul to 1 Aug 2025 | PRIMARY (broker staff), *stale-ish* |
| S23 | SmartAPI forum t/5352 "Static IP based API keys now live" (admin: 9 orders/s, IPv4 only, midnight logout, static IP for orders and GTT only) | https://smartapi.angelone.in/smartapi/forum/topic/5352 | 26 Sep to 16 Oct 2025; user post 9 Sep 2026 | PRIMARY (staff) |
| S24 | SmartAPI forum t/5413 "UAT" (admin: no UAT) | https://smartapi.angelone.in/smartapi/forum/topic/5413 | 17 Nov 2025 | PRIMARY (staff) |
| S25 | SmartAPI forum t/5655 "Sandbox" (unanswered) | https://smartapi.angelone.in/smartapi/forum/topic/5655 | 25 Aug 2026 | SECONDARY |
| S26 | SmartAPI forum t/5560 and t/5639, rate-limit false positives | https://smartapi.angelone.in/smartapi/forum/topic/5560 ; https://smartapi.angelbroking.com/smartapi/forum/topic/5639 | 13 Apr to 28 Aug 2026 | SECONDARY |
| S27 | SmartAPI forum t/5635 (portal migration; static IP for orders only; Saturday mock candles) | https://smartapi.angelone.in/smartapi/forum/topic/5635 | 10 to 26 Aug 2026 | SECONDARY |
| S28 | SmartAPI forum t/5597 (market orders after the circular) and t/5704 (SL and SL-M), both unanswered | https://smartapi.angelone.in/smartapi/forum/topic/5597 ; https://smartapi.angelone.in/smartapi/forum/topic/5704 | 4 Jun 2026; 17 Oct 2026 | SECONDARY |
| S29 | SmartAPI forum t/5537 (static IP issues from 1 Apr), t/5565 (WAF 400), t/5656 (empty 400) | https://smartapi.angelone.in/smartapi/forum/topic/5537 ; /topic/5565 ; /topic/5656 | 1 to 7 Apr; 20 to 24 Apr; 26 Aug 2026 | SECONDARY |
| S30 | SmartAPI forum t/198 "Time delay in placing orders" (~980 ms) | https://smartapi.angelone.in/smartapi/forum/topic/198/time-delay-in-placing-orders | 21 Jan 2021 | SECONDARY, *stale* |
| S31 | SmartAPI forum t/5573 (ROBO trailing SL) and t/5539 (AB4045) | https://smartapi.angelone.in/smartapi/forum/topic/5573 ; /topic/5539 | 28 Apr to 13 Aug 2026; 1 to 6 May 2026 | SECONDARY |
| S32 | SmartAPI forum t/5725 (TOTP login, redirect URL) and t/5738 (data-only key) | https://smartapi.angelone.in/smartapi/forum/topic/5725 ; /topic/5738 | 1 to 6 Nov 2026; 20 to 26 Nov 2026 | SECONDARY |
| S33 | Kite Connect forum d/15912 "Preparing to comply with SEBI's retail algo rules" (Zerodha staff) | https://kite.trade/forum/discussion/15912/preparing-to-comply-with-sebis-retail-algo-rules-static-ip-ratelimits-order-types | 25 to 27 Mar 2026 | PRIMARY (broker staff) |
| S34 | Kite Connect v3 docs, Orders (market protection) | https://kite.trade/docs/connect/v3/orders/ | Read 28 Nov 2026 | PRIMARY |
| S35 | Kite forum d/16294 "Free API subscription for active users" | https://kite.trade/forum/discussion/16294/free-api-subscription-for-active-users | 7 Oct 2026 | PRIMARY (staff) |
| S36 | Zerodha Kite Connect product page | https://zerodha.com/products/api/ | Read 28 Nov 2026 | PRIMARY |
| S37 | Kite Connect v3 docs, Sandbox | https://kite.trade/docs/connect/v3/sandbox/ | Read 28 Nov 2026 | PRIMARY |
| S38 | Zerodha support, Kite Connect API FAQs ("No sandbox") | https://support.zerodha.com/category/trading-and-markets/general-kite/kite-api/articles/kite-connect-api-faqs | Read 28 Nov 2026 | PRIMARY (contradicts S37) |
| S39 | Kite forum d/11707 "Mock tests on API" (staff) | https://kite.trade/forum/discussion/11707/mock-tests-on-api | Aug 2022 | PRIMARY (staff), *stale* |
| S40 | Upstox, Rate Limits | https://upstox.com/developer/api-documentation/rate-limiting/ | Read 28 Nov 2026 | PRIMARY |
| S41 | Upstox, Sandbox | https://upstox.com/developer/api-documentation/sandbox | Read 28 Nov 2026 | PRIMARY |
| S42 | Upstox, API Overview (kill switch and static IP APIs) | https://upstox.com/developer/api-documentation/api-overview/ | Read 28 Nov 2026 | PRIMARY |
| S43 | FYERS, Plans and Rate Limits | https://fyers.in/api-docs/v3/getting-started/plans-and-limits/ | Updated 14 Oct 2026 | PRIMARY |
| S44 | FYERS notice "New SEBI Framework for Retail Algo Trading from April 01, 2026" | https://fyers.in/notice-board/new-sebi-framework-for-retail-algo-trading-from-april-01-2026 | 10 Mar 2026 | PRIMARY |
| S45 | ICICI Direct Breeze API docs ("Regulatory Changes") | https://api.icicidirect.com/breezeapi/documents/index.html | Read 28 Nov 2026 | PRIMARY |
| S46 | Kotak Neo, Static IP whitelisting for retail algo trading | https://www.kotakneo.com/platform/kotak-neo-trade-api/static-ip-details/ | Read 28 Nov 2026 | PRIMARY |
| S47 | Kotak Neo Trade API page and API guide | https://www.kotakneo.com/platform/kotak-neo-trade-api/ ; https://www.kotakneo.com/investing-guide/trading-account/kotak-neo-trade-api-guide/ | Read 28 Nov 2026 | PRIMARY (vendor claims) |
| S48 | DhanHQ: docs home (rendered); Dhan support "How does the DhanHQ Data API subscription work?" (search snippet); Sandbox docs (search snippet) | https://docs.dhanhq.co/api/v2/ ; https://dhan.co/support/platforms/dhanhq-api/how-does-the-dhanhq-data-api-subscription-work/ ; https://docs.dhanhq.co/api/v2/sandbox | Read 28 Nov 2026 | PRIMARY (partly snippet-level) |
| S49 | Shoonya API docs, IP Whitelisting Guide | https://shoonya.com/api-documentation/ip-whitelisting | Read 28 Nov 2026 | PRIMARY |
| S50 | TradingView, "How to configure webhook alerts" (IPs, 3 s, ports, IPv6, 2FA) | https://www.tradingview.com/support/solutions/43000529348-how-to-configure-webhook-alerts/ | Read 28 Nov 2026 | PRIMARY |
| S51 | TradingView, "What do errors mean when sending webhooks?" | https://www.tradingview.com/support/solutions/43000776894-what-do-errors-mean-when-sending-webhooks/ | Read 28 Nov 2026 | PRIMARY |
| S52 | TradingView, "Webhook resubmission" | https://www.tradingview.com/support/solutions/43000735201-webhook-resubmission/ | Read 28 Nov 2026 | PRIMARY |
| S53 | TradingView, "Delays in OncePerBarClose alerts" | https://www.tradingview.com/support/solutions/43000773948-delays-in-onceperbarclose-alerts/ | Read 28 Nov 2026 | PRIMARY |
| S54 | AWS ip-ranges.json (all 4 TradingView IPs map to us-west-2 EC2) | https://ip-ranges.amazonaws.com/ip-ranges.json | createDate 2026-11-28-13-37-05 | PRIMARY |
| S55 | Microsoft Learn, "Azure network round-trip latency statistics" (West US 2 to Central India 210 ms; Central India to Jio India West 29 ms, to South India 20 ms) | https://learn.microsoft.com/en-us/azure/networking/azure-network-latency | Last updated 2026-08-20 | PRIMARY |
| S56 | Our own measurement: Azure IMDS location, DNS resolution, and 15 TCP connects per host from the research VM | n/a (run locally) | 28 Nov 2026, 22:06 IST, market closed | PRIMARY (first-hand, small sample) |
| S57 | OpenAlgo repository: README, `broker/angel/mapping/transform_data.py`, `broker/zerodha/mapping/transform_data.py`, `utils/mpp_slab.py` | https://github.com/marketcalls/openalgo | Read 28 Nov 2026 (last push 27 Nov 2026) | SECONDARY (code) |
| S58 | GitHub repository metadata via api.github.com (stars, licence, last push) for openalgo, nautilus_trader, Lean, Lean.Brokerages.Zerodha and Samco, backtrader, vectorbt, jesse, freqtrade, hummingbot, smartapi-javascript, smartapi-python, pykiteconnect, DhanHQ-py | https://api.github.com/repos/{owner}/{repo} | Read 28 Nov 2026 | PRIMARY (metadata) |
| S59 | NautilusTrader README (integrations) | https://github.com/nautechsystems/nautilus_trader | Read 28 Nov 2026 | PRIMARY (project) |
| S60 | Medianama, "NSE & BSE limit algorithmic trading to 'tech-savvy' traders with static IP address" | https://www.medianama.com/2026/11/223-nse-bse-algorithmic-trading-tech-savvy-traders-static-ip-address/ | 24 Nov 2026 | SECONDARY |
| S61 | CNBC-TV18, "NSE tightens retail algo trading compliance, restricts static IP access to self-coding investors" | https://www.cnbctv18.com/market/nse-tightens-retail-algo-trading-compliance-restricts-static-ip-access-to-self-coding-investors-20039395.htm | Nov 2026 | SECONDARY |
| S62 | Tradetron, "Is it safe to use a third-party algo platform like Tradetron?" | https://tradetron.tech/pages/is-tradetron-safe | Updated 24 Oct 2026 | SECONDARY (vendor) |
| S63 | Marketcalls, "Zerodha Streak Shutdown: Is an In-House Algo Platform Next?" | https://www.marketcalls.in/fintech/zerodha-streak-shutdown.html | Nov 2026 | SECONDARY |
| S64 | QuantGrid, ICICI Direct broker page (Breeze rejects market orders; it uses a limit 5% through the quote) | https://quantgrid.in/brokers/icici-direct | Read 28 Nov 2026 | SECONDARY |
| S65 | Paytm Money, "SEBI Closing Auction Session (CAS) explained" (7 Dec 2026 timings) | https://www.paytmmoney.com/blog/sebi-closing-auction-session-cas-explained/ | Read 28 Nov 2026 | SECONDARY (consistent with S11) |
| S66 | Indbank, "Broad Framework for Short Selling", summarising SEBI/HO/MRD/MRD-PoD-3/P/CIR/2024/1 dated 5 Jan 2024 | https://www.indbankonline.com/v/?v=2026/06/Policy-on-Short-Selling.pdf | Jun 2026 (summarises a Jan 2024 circular) | SECONDARY |
| S67 | Pine-script author notes in search results ("alerts are designed to work in realtime. In replay mode … no system alert messages"); Reddit feature request for a manual alert trigger | https://www.reddit.com/r/TradingView/comments/1b19tr9/allow_manually_trigger_an_alert_regardless_of_the/ (author notes: search snippet only) | Undated / 2024 | SECONDARY, UNVERIFIED |
| S69 | Search snippet: "Stop loss – Market (SL-M) Orders for Index & Stock Options will be discontinued from 27-Sep-21 onwards" (NSE primary circular not fetched) | (search result; link did not resolve) | Sep 2021 | SECONDARY, UNVERIFIED, *stale* |

**Gaps and caveats.**
- The SEBI website did not resolve from our host. SEBI circulars were read from exchange-hosted copies [S1][S2].
- Dhan's documentation site did not render for our fetcher. Dhan facts are snippet-level [S48].
- madefortrade.in (Dhan's forum) returned HTTP 403.
- 5paisa searches were blocked.
- No systematic 2026 outage history for any broker was found. The reliability notes come from forum anecdotes only.
- The latency figures are TCP connects outside market hours, not order round trips.
