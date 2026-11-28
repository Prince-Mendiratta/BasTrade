# 01: Regulation. SEBI and NSE retail-algo rules, what BasTrade can and cannot do, and the market-order ban

- **Date:** 2026-11-28 (Saturday). All sources were read on this date.
- **Scope:** regulatory batch only. That is Q2 (SEBI and exchange rules), Q3 (what we can and cannot do), Q4 (legitimate ways around the market-order ban), and context items 3–5: SL-M, Angel's market price protection, the 20 Nov 2026 static-IP circular, and mock sessions and sandbox. Landscape, brokers, latency, open source and testing are covered in files 02–04.
- **No code changes. No commits.**
- **Our setup:** BasTrade is self-hosted on Azure Central India with static IPv4 20.219.30.202. The logic is our own: TradingView Pine strategy plus the BasTrade engine. Orders go through Angel One SmartAPI to NSE cash equity. Products are MIS and CNC, long, and soon intraday short. The order rate is well under 10 orders per second (OPS).
- **Labels:**
  - `[Sn]` points to section 5.
  - **VERIFIED** means a primary source says it.
  - **UNVERIFIED** means a secondary source, search snippet or inference.
  - **CONTRADICTION** means sources disagree.

---

## 1. Executive summary

1. **We are a "tech-savvy retail investor".** The framework has applied to every broker since 1 Apr 2026 [S2][S9]. We write our own algo, host it ourselves and send orders from a registered static IP, which is exactly the exception NSE allows to the rule that strategies run on broker servers [S6 Q5][S9]. Below 10 OPS per exchange there is **no exchange registration**. The broker tags our orders as Client Direct API with algo ID "99999" [S3 §B][S4 §8.2.4]. Angel throttles at 9 orders per second [S16]. VERIFIED.
2. **The 20 Nov 2026 circular is real.** NSE/INSP/77559 (BSE Notice 20261123-13 dated 23 Nov 2026 says the same) makes these points [S9][S10]. VERIFIED:
   - static IP is "intended only for 'Tech-savvy Retail Investors' who develop their own algos using programming knowledge";
   - brokers and algo providers "must not, under any circumstances" give static-IP access to anyone else;
   - brokers must take a **written undertaking** from tech-savvy clients that they write their own algos, and that they "shall have no recourse to the Investor Grievance mechanism of the Exchange in the event of losses incurred on account of the logic of Algo used";
   - a broker that fails to take the undertaking is fined ₹5,000 per client, capped at ₹1 lakh, plus 50% for a second instance and 100% from the third.
3. **The 20 Nov circular does not narrow the static-IP rule.** It was always limited to tech-savvy API clients [S6 Q3, Q6]. The circular targets misuse by empanelled algo providers and adds the undertaking [S9].
4. **What Angel requires from us under it is not published.** Angel's SmartAPI docs and its April notice do not mention the undertaking [S15][S16]. Expect a consent step on the SmartAPI portal or by email. UNVERIFIED; see open question 1.
5. **Algo market orders may not reach NSE in the normal session.**
   - The rule: "Algo orders with order type as Market Order are not permitted" (NSE/MSD/67753 §8.1.1.12) [S7].
   - The required risk check: "not placing any algorithmic orders on the Exchange as a market order", meaning the broker attaches a limit price derived from LTP [S4 §11.1 row 5][S7].
   - Enforcement: since **7 Jul 2025**, NSE's system **pre-emptively rejects** algo-flagged market orders in the cash market (NSE/CMTR/68802) [S8]. It identifies them by the 13th digit of the 15-digit NNF code. Penalties apply on top [S11 §7.4.3][S14].
   - Exceptions: market orders from algos are allowed only in pre-open, the closing auction and the post-close session [S8][S11 §7.4.2]. VERIFIED.
6. **The MARKET-order conflict, settled as far as documents allow.**
   - **The SmartAPI Orders page** (Place Orders section) says: *"All the market orders will be converted into limit orders by AngelOne as per the MPP limits specified here."* The link points to Angel's MPP article, which gives about **0.5% of LTP for cash stocks** [S16][S17].
   - **Angel's regulatory notice** (25 Feb 2026, updated 13 Mar 2026) says *"Market orders and IOC orders are now strictly prohibited for algorithmic trading"* [S15].
   - **How they fit:** both are consistent with the exchange rule, since no *exchange* market order is sent. But they describe different broker behaviour: convert versus reject. **CONTRADICTION** inside Angel.
   - **The best evidence for "convert":** it is Angel's technical documentation, read today. OpenAlgo's Angel adapter, which is actively maintained (last push 27 Nov 2026), still sends native `MARKET` with no protection field, while it adds `market_protection=-1` for Zerodha [S57]. That is indirect evidence. Users report no wave of rejections on the Angel forum, but a direct question in Jun 2026 went unanswered [S28].
   - **Conclusion:** Angel **probably converts** an API MARKET order into a LIMIT order about 0.5% away. It can rest **unfilled** if the price runs past the band, staying in the book as a limit order [S17]. UNVERIFIED until a live test or written reply.
7. **SL-M (the top priority).**
   - **NSE:** no circular found names SL-M for cash equity. But a cash-market SL-M becomes a market order at the exchange when it triggers. The algo market-order ban and the MPP check both apply to orders "on the Exchange as a market order" [S4][S7][S8]. Zerodha, an NSE member, states that SL-M via API needs non-zero market protection and calls this "mandated by the exchanges for all algo orders" [S33][S34]. So **an unprotected SL-M is not compliant for an algo.** SL-M was already discontinued for index and stock **options** from 27 Sep 2021 (UNVERIFIED: search snippet only; primary not fetched) [S69].
   - **Angel:** the SmartAPI docs still list `STOPLOSS_MARKET` ("Stop Loss Market Order (SL-M)") as a valid `ordertype` with `variety=STOPLOSS`, and say nothing about how it is handled after April 2026 [S16]. The MPP article covers "market orders" only [S17]. Two forum questions asking exactly this went **unanswered**: t/5597 (Jun 2026) and t/5704 (Oct 2026) [S28]. OpenAlgo still maps SL-M to `STOPLOSS_MARKET` for Angel [S57].
   - **Verdict:** **unknown at Angel.** It is either accepted with protection applied at trigger, or rejected. **Do not build on SL-M.** Use **SL-L (`STOPLOSS_LIMIT`)** with a gap between trigger and limit of at least the MPP band, and a software watchdog. Resolve with a one-share live probe and a written question to Angel (open questions 2–3).
8. **IOC: do not use.** Angel prohibits it [S15]. NSE's explicit IOC ban is in the commodity segment [S4 §11.4.6][S7 §8.1.2.1]. The SmartAPI docs say only "IOC orders are not allowed for commodities segment" [S16] (CONTRADICTION with [S15]; treat as prohibited).
9. **The closing-session rules change on 7 Dec 2026, nine days from now.**
   - NSE's revised Closing Auction Session (CAS) keeps continuous trading until **3:30 pm**. The auction runs **3:30–3:40 pm** for F&O-eligible stocks [S11].
   - **Stop-loss orders are not allowed in CAS and are not carried into it** [S11 §7.3, §8.2].
   - Under the version in force since 3 Aug 2026, Angel moved MIS auto square-off to **3:10 pm** [S16]. Angel's support page still says **3:15 pm** [S19] (stale, CONTRADICTION). Times after 7 Dec are unpublished.
   - Auto square-off costs **₹20 per executed order** [S20].
   - **BasTrade should flatten MIS positions itself before the broker's cut-off.**
10. **Intraday shorting is allowed, with conditions.**
    - Retail investors may short sell, but **naked short selling is prohibited** (SEBI framework of 5 Jan 2024) [S70].
    - Retail investors must disclose short sales "by the end of the trading hours on the transaction day". The broker uploads scrip-wise short positions before the next session [S70].
    - Cash-market shorts must be bought back the same day, or the trade goes to exchange auction penalties [S71].
    - SEBI's framework says "securities traded in F&O segment shall be eligible for short selling" [S70]. Whether Angel limits *intraday retail* shorts to F&O stocks is **UNVERIFIED** (open question 9).
11. **Mock sessions and sandbox.**
    - **Mock sessions:** NSE's 2026 calendar has one Saturday a month: 3 Jan, 7 Feb, 7 Mar, 11 Apr, 9 May, 6 Jun, 4 Jul, 1 Aug, 5 Sep, 10 Oct, 14 Nov and 5 Dec [S12]. Extra sessions test the closing auction (e.g. 28 Nov 2026) [S13].
    - **Correction to our earlier list:** "8 Aug" is not a 2026 date; 1 Aug is.
    - **Obligation:** tech-savvy clients are **not required** to take part [S6 Q9][S15].
    - **Access through Angel:** no evidence that Angel lets SmartAPI clients trade in them. Zerodha staff said in 2022 that mocks are generally closed to traders [S39], which is stale.
    - **Sandbox:** Angel has **no sandbox or UAT**; an Angel admin said so on 17 Nov 2025 [S24], and a question on 25 Aug 2026 went unanswered [S25].
    - **Data hazard:** one user reports Saturday drill prices leaking into `getCandleData` [S27].

---

## 2. Q2: SEBI and exchange rules for retail algo trading

### 2.1 The instrument stack and timeline (all VERIFIED unless marked)

| Date | Instrument | What it does | Src |
|---|---|---|---|
| 30 Mar 2012 | SEBI CIR/MRD/DP/09/2012 | Original algo-trading guidelines (cited) | [S1 ¶1] |
| 17 Jan 2023 | NSE/SURV/55281 | Reiterates that algos must not send market orders; penalty structure for algo market orders. Our copy is a scan with no text layer, so we rely on the citation in [S8] | [S8] |
| 5 Jan 2024 | SEBI/HO/MRD/MRD-PoD-3/P/CIR/2024/1 (via NCL/CMPL/60221, 11 Jan 2024) | Short-selling framework | [S70] |
| 4 Feb 2025 | **SEBI/HO/MIRSD/MIRSD-PoD/P/CIR/2025/0000013** | The framework. Broker is principal, provider is agent. Exchange tagging. Static IP plus unique API key. OAuth and 2FA. Exchange registration above the threshold. White-box vs black-box. Exchange kill switch. Go-live 1 Aug 2025 | [S1] |
| 28 Apr 2025 | NSE/CD/67733 | Pre-emptive rejection of algo market orders, currency segment (cited) | [S8] |
| 29 Apr 2025 | **NSE/MSD/67753** (consolidated non-NEAT front-end circular) | §8.1.1.12 bans algo market orders. §8.1.2.1 bans IOC and market orders in commodities. §8.3.1 lists minimum risk controls, including the MPP check | [S7] |
| 5 May 2025 | **NSE/INVG/67858** | Implementation standards: API access, OPS threshold, tagging, risk management, notes on kill switch and DMA | [S3] |
| 28 May 2025 | NSE/COM/68215 | Pre-emptive rejection, commodity segment (cited) | [S8] |
| 30 Jun 2025 | **NSE/CMTR/68802** | Pre-emptive rejection of algo market orders extended to the **cash market**, effective **7 Jul 2025**. Not applied to the closing or post-close session | [S8] |
| 22 Jul 2025 | **NSE/INVG/69255** (Annexure I) | Detailed operational modalities: NNF tagging, categories, empanelment, registration, broker duties, risk management, testing, confidentiality, hosting | [S4] |
| 24 Jul 2025 | NSE/INVG/69289 | Corrigendum (cited) | [S5] |
| 29 Jul 2025 | SEBI circular | Go-live moved to 1 Oct 2025 (cited) | [S2 ¶1] |
| 19 Sep 2025 | **NSE/INVG/70309** | Corrigendum: front-end categories (Client Direct API / Member Frontend / IBT / STWT); empanelment documents | [S5] |
| 30 Sep 2025 | **SEBI/HO/MIRSD/MIRSD-PoD/P/CIR/2025/132** | Ready brokers go live 1 Oct 2025. Milestones on 31 Oct and 30 Nov 2025 and 3 Jan 2026 (mock). Non-compliant brokers barred from onboarding new API-algo clients from 5 Jan 2026. **Applies to all brokers from 1 Apr 2026** | [S2] |
| 3 Nov 2025 | **NSE FAQ** | Static IP only for tech-savvy API clients; tech-savvy hosting; mock exemption; market and IOC restriction | [S6] |
| 24 Dec 2025 | NSE/MSD/71999 | 2026 contingency-drill and mock calendar | [S12] |
| 17 Apr 2026 | NSE/INSP/73792 | Standardised penalty schedule for trading members (cited for algo market orders) | [S14] |
| 3 Aug 2026 | CAS (first version) | 3:15–3:35 pm auction; Angel MIS square-off moves to 3:10 pm | [S16] |
| 15 Oct 2026 | SEBI HO/47/11/11(3)2025-MRD-POD2/I/23843/2026 | Review of CAS and market timings (cited; not fetched) | [S11] |
| 6 Nov 2026 | **NSE/CMTR/77355** | "CAS 2.0": auction 3:30–3:40 pm from **7 Dec 2026**; SL, IOC and disclosed-quantity orders banned in CAS; algo market orders allowed in CAS; MPP not applied during CAS | [S11] |
| 20 Nov 2026 | **NSE/INSP/77559** | Tech-savvy-only static IP; undertaking; penalties | [S9] |
| 23 Nov 2026 | **BSE 20261123-13** | The same for BSE | [S10] |

No SEBI amendment to the 4 Feb 2025 circular itself was found for 2026. The SEBI website did not resolve from our host, so this check is not exhaustive [S1 note].

### 2.2 The rules, one by one, applied to BasTrade

**(a) What counts as an algo order.**
- **SEBI's definition:** algo orders are "orders generated using automated execution logic" [S4 §1.2].
- **API orders:** every order received via API from clients counts as algo and must be tagged, including those below 10 OPS [S4 §2.8][S6 Q8].
- **Manual front ends:** IBT and STWT front ends must capture manual order entry [S4 §2.4].
- **Consequence:** every BasTrade order is an algo order. There is no route to place "non-algo" API orders.

**(b) Algo IDs and tagging.**
- **Client Direct API:** orders use a 15-digit NNF code beginning "444444444444". The 13th digit is "0" (algo), "2" (algo via smart order routing) or "4" (inter-exchange algo) [S4 §2.1][S6 Q7].
- **Below 10 OPS:** the broker sends algo ID **"99999"** with 13th digit "0". It must route all such orders through **one predefined API key** [S3 §A.4][S4 §8.2.4].
- **Angel's version:** "only 1 API key can be used for non registered, client generated algos" (admin, 1 Aug 2025) [S22].
- **Tagging is the broker's job:** we pass no algo ID. The optional `ordertag` field (under 20 characters) is for our own reconciliation only [S16].

**(c) The OPS threshold.**
- **The rule:** 10 orders per second per exchange or segment, on the broker server's calendar second [S3 §B.2, §F]. Above it, the algo must be registered with each exchange through the broker [S3 §C].
- **Who enforces it:** the broker must reject excess orders. It may set a lower per-client limit [S3 §B.5, §F].
- **Angel's limits** [S16][S23]:
  - **9 per second combined** across place, modify and cancel;
  - 500 per minute and **1,000 per hour** per order endpoint;
  - GTT create, modify and cancel are also 9 per second.
- **Cancels count:** Angel applies the limit to cancels too, "to avoid any kind of impact at the exchange" [S22].

**(d) White box vs black box, Research Analyst registration and empanelled providers.**
- **The categories:** white box means the logic is disclosed and replicable. Black box means it is not; black-box providers must register as SEBI Research Analysts, keep a research report per algo, and re-register when the logic changes [S1 §5.V][S4 §13].
- **Empanelment:** algo providers must be empanelled with each exchange [S1 §5.III][S4 §6–7]. Their algos must run on the broker's servers [S6 Q4, Q5].
- **Tech-savvy clients:** "the entire responsibility of the logic of the strategy and RMS requirement … will be ensured by the Tech Savvy client" [S4 §13.1.3].
- **For us:** none of the provider rules apply, as long as BasTrade trades only the account holder's own account. Registered algos may also be used for "family" (self, spouse, dependent children, dependent parents) but not for other investors [S1 §5.I(c)].

**(e) Hosting and the static IP.**
- **The rule:** "all the strategies shall be run on the brokers servers … However, Tech Savvy client is required to host the Algo using a static IP at their end where Algo logic resides" [S6 Q5][S9].
- **When static IP is needed:** for API access by client-generated algos [S3 §A.5]. "Only in case of Tech savvy Investor using API for placing orders" [S6 Q3, Q6].
- **Primary, secondary and changes:** one primary and an optional secondary IP. Changes are allowed at most once per calendar week, with extraordinary exceptions on request [S3 §A.1–A.2, A.6][S15].
- **Sharing:** one IP maps to one client; family members may share on a written or 2FA request [S3 §A.7][S15].
- **Daily logout:** all API sessions must be logged out before the next trading day [S3 §A.8]. Angel logs everyone out at midnight [S23].
- **Angel's implementation:**
  - only order and GTT endpoints check the IP; data and WebSocket do not [S23][S27];
  - IPv4 only, with IPv6 "in the near future", still pending in Sep 2026 [S23];
  - registration through "SmartAPI dashboard → Add App → Primary Static IP" [S15].
- **Since 20 Nov 2026:** see (k).

**(f) Authentication.**
- **SEBI's requirement:** OAuth-based authentication only, with 2FA [S1 §5.I(d)][S4 §10.9]. NSE's text also allows "SEBI mandated 2FA based authentication … or any authentication mechanism allowed / communicated by the Exchange / SEBI" [S4 §10.9].
- **Angel today:** TOTP-based `generateSession` (client code, MPIN and TOTP) is still in use in Nov 2026 [S32]. Angel said OAuth would come "soon" (Jul and Sep 2025) and would run in parallel with the current login for some time [S22][S23]. No OAuth cut-over date was found (UNVERIFIED).

**(g) Order-type restrictions.** This is the heart of Q4 and the SL-M question; see 2.3.

**(h) Risk management the broker must apply.**
- **Per order** [S4 §11.1][S7 §8.3.1]: price band, quantity, order value, trade-price protection, and **market price protection**.
- **Per client:** cumulative open-order value, an automated-execution check (account for all orders and auto-stop on loops), margin and positions, plus position, trading, exposure, turnover and security-wise limits.
- **What it means for us:** Angel's RMS will reject orders that breach these. **Our own engine should mirror them**: price band, max open orders, and a runaway or loop stop. "Algo system shall have pre-defined parameters for an automatic stoppage in event of Algo execution leading to a loop or a runaway situation" [S4 §11.1 row 7].

**(i) Kill switches.**
- **Exchange:** exchanges keep "the ability to use the kill switch for orders emanating from a particular algo id" [S1 §5.IV(a)(iii)] and may kill any rogue algo [S3 §J.3]. Because sub-10-OPS orders share the generic algo ID 99999, an exchange kill would act through the broker, not on BasTrade alone. That is inference, UNVERIFIED.
- **In the closing auction:** from 3:30 to 3:40 pm the exchange-provided Quick Order Cancel, Cancel-on-Logout and kill-switch facilities are restricted [S11, FAQ Q64].
- **Angel:** no Angel kill-switch API was found (UNVERIFIED). BasTrade needs its own halt; it already has a daily-loss halt.

**(j) Mock sessions, simulation and sandbox.**
- **Who must attend:** "All registered retail algos are required to participate in mock/simulation on a monthly basis" [S4 §12.1]. Individual tech-savvy clients are **exempt**, because "the responsibility of outcome (Profit/Loss) is with the Tech-savvy client" [S6 Q9]. Angel repeats this [S15].
- **The 2026 calendar** [S12]:

  | Month | Jan | Feb | Mar | Apr | May | Jun | Jul | Aug | Sep | Oct | Nov | Dec |
  |---|---|---|---|---|---|---|---|---|---|---|---|---|
  | Date | 3 | 7 | 7 | 11 | 9 | 6 | 4 | 1 | 5 | 10 | 14 | 5 |

- **Extra mocks:** for example 24 Oct 2026 [S13], and 28 Nov 2026, which tested the closing-auction revision on a new NEATPlus version [S13]. Search snippets also mention 21 Mar, 23 May, 25 Jul and 26 Sep 2026, and a 7 Nov 2026 special session (UNVERIFIED, snippets only).
- **Session format:** mocks run a compressed primary-site session, then a disaster-recovery (DR) site session. For example, on 10 Oct 2026: normal market 11:15 am to 2:00 pm, then a DR-site session from 3:00 pm to 4:00 pm [S13].
- **Through Angel:** no Angel statement was found on letting SmartAPI clients trade in mocks. Zerodha staff (2022, stale) said exchanges hold mocks on the first Saturday, that "the mock trading session will not be available to participate for traders on most mocks", and that Zerodha would announce any it opens [S39]. **Treat retail participation through Angel as not available unless Angel confirms it** (open question 10).
- **Data hazard:** a SmartAPI user reports that "NSE Saturday DR-drill sessions return MOCK candles at ~10% off real prices through getCandleData as if real" [S27] (SECONDARY). Filter non-trading days out of anything that reads Angel history or ticks.
- **Sandbox:** "Currently we don't have option to test in UAT instead, you can test them in localhost" (Angel admin, 17 Nov 2025) [S24]. A sandbox question on 25 Aug 2026 got no reply [S25].
- **Brokers in general:** they may use NSE's simulated environment (NSE/MSD/67731) for their own testing [S4 §12.2]. That is a member-level facility, not a client sandbox.

**(k) NSE/INSP/77559 (20 Nov 2026): exact content [S9], VERIFIED.**
- **Why it was issued:** "Post April 1, 2026 … Exchanges have been receiving complaints … regarding the misuse of Static IP facilities by certain Exchange empaneled Algo Providers … some Algo Providers are providing Static IPs to retail clients, under the guise of them being 'Tech-savvy' retail clients."
- **Point 1:** "The Static IP is intended only for 'Tech-savvy Retail Investors' who develop their own algos using programming knowledge."
- **Point 2:** "Trading Members and Algo Providers must not, under any circumstances, provide Static IP access to retail clients who do not fall under the category of 'Tech-savvy Retail Investors' … Any such case of misclassification or misuse … will be treated as a violation."
- **Point 3:** brokers "shall take an undertaking from such clients that 'such clients meet the requirements of the SEBI definition of 'Tech-savvy' Retail clients i.e. they are Retail clients who develop their own algos using programming knowledge.'"
- **Point 4:** the undertaking "shall further state that 'As a "Tech Savvy Client" since we are developing our own algos using programming knowledge, we shall have no recourse to the Investor Grievance mechanism of the Exchange in the event of losses incurred on account of the logic of Algo used.'"
- **Penalties:** for brokers, ₹5,000 per client capped at ₹1 lakh; 50% escalation the second time and 100% from the third. For algo providers, empanelment review, suspension or revocation. "Applicable with immediate effect."
- **BSE Notice 20261123-13** (23 Nov 2026) carries the same subject and references [S10]. Press coverage matches [S60][S61].
- **What Angel asks of clients under it:** **not yet published** in any Angel source we read [S15][S16][S32]. UNVERIFIED.
- **A grey area for BasTrade:** the undertaking is the *client's*, meaning the Angel account holder, and it says the client develops the algos. If the account holder does not write the code personally and a family member does, the text does not cover that case. SEBI's family provision (self, spouse, dependent children, dependent parents) appears only for *registered* algos above the threshold [S1 §5.I(c)]. **Ask Angel before signing** (open question 1).

**(l) The closing auction (affects end-of-day exits).** From **7 Dec 2026** [S11]:
- **Timetable:** continuous trading runs until 3:30 pm. 3:30–3:31 pm is the transition and reference-price calculation. 3:31–3:36 pm accepts limit and market orders. 3:36–3:40 pm accepts limit orders only, with a random close in the last two minutes. Matching runs 3:40–3:45 pm and the post-close session 3:50–4:00 pm.
- **Banned in CAS:** stop-loss, IOC and disclosed-quantity orders. Unexecuted stop-loss and iceberg orders from continuous trading, and orders outside the ±3% CAS band, are **not carried into CAS**. Unexecuted CAS orders are cancelled after matching.
- **Algo market orders:** allowed in CAS and pre-open, with no penalty. MPP does not apply during CAS.
- **Which stocks:** CAS applies only to securities with derivatives contracts.
- **The previous version** (3 Aug 2026), per Angel: order entry via SmartAPI is **rejected 3:15–3:20 pm**. Stop-loss and iceberg orders on CAS stocks are disallowed 3:15–3:40 pm. MIS square-off is at 3:10 pm and ROBO at 3:05 pm [S16].

### 2.3 Order-type rules in detail: MARKET, SL-M, IOC and market price protection

**What NSE requires, VERIFIED:**
1. "Algo orders with order type as Market Order are not permitted" [S7 §8.1.1.12].
2. Market-price-protection check: "The pre-set percentage of LTP shall necessarily be accompanied by a limit price. Members are required to adhere to the Market Price Protection check, by not placing any algorithmic orders on the Exchange as a market order" [S4 §11.1 row 5][S7 §8.3.1 row 5].
3. Since 7 Jul 2025, NSE "pre-emptively reject[s] market orders placed by Algos" in the capital market, identified by the 13th NNF digit. This "does not absolve the Trading Members of their obligation". It does not apply in the closing or post-close session [S8].
4. Algo market orders are penalised in the normal session (NSE/SURV/57315 of 27 Jun 2023, and NSE/INSP/73792) [S11 §7.4.3, FAQ Q52][S14].
5. Commodity segment: IOC and market orders are not allowed for algos [S4 §11.4.6][S7 §8.1.2.1].
6. Brokers must ensure their APIs "do not permit clients to place orders for order types … restricted by the Exchange" [S3 §B.4][S4 §10.4].

**How NSE's FAQ puts it** [S6 Q11]: it quotes items 1 and 5. The FAQ does **not** say brokers must *reject* client market orders. The binding obligation is about what reaches the exchange, and brokers can meet it by converting the order with MPP. That reading is supported by Zerodha [S33], Fyers [S44] and Kotak [S46], which all convert, and by ICICI Breeze, which rejects instead [S45]. **The broker chooses between converting and rejecting.**

**Angel, all quoted, VERIFIED as text:**
- **Regulatory notice** [S15], published 25 Feb 2026 and updated 13 Mar 2026: "Prohibited Order Types: To curb volatility and protect retail interests, Market orders and IOC orders are now strictly prohibited for algorithmic trading." FAQ 11: "No. Under the new framework, Market orders and Immediate Or Cancel (IOC) orders are strictly prohibited."
- **SmartAPI docs, Place Orders** [S16], read 28 Nov 2026: "All the orders placed after market hours will be treated as AMO orders. **All the market orders will be converted into limit orders by AngelOne as per the MPP limits** specified [here: the MPP article]. IOC orders are not allowed for commodities segment."
- **The order-type enum in the same docs** [S16]: `MARKET`, `LIMIT`, `STOPLOSS_LIMIT` and `STOPLOSS_MARKET` ("Stop Loss Market Order (SL-M)"). The variety enum is `NORMAL`, `STOPLOSS` and `ROBO`. The duration enum is `DAY` and `IOC`.
- **The MPP article** [S17], updated 18 Jun 2026:
  - "Market Price Protection ensures that your market order is executed within a predefined price range by converting it into a limit order when required."
  - The bands: cash stocks up to about **0.5%**; stock futures about 1%; index futures about 0.5%; options 2.5–40% by premium.
  - "If prices move outside the allowed range, the order may remain partially executed or unexecuted. It will continue to stay in the system as a limit order."
  - "MPP is not applicable to post-market session orders."
  - The article is aimed at app users ("Orderpad … 'Your market order is protected'"), but the API docs link to it for API orders.

**The resolution.**
- **NSE level:** the exchange never sees a market order from BasTrade either way.
- **What Angel does:** its docs (technical, current, linked from the order endpoint) say **convert**. Its news page says **prohibited**. One reading reconciles them: "prohibited" means at the exchange, and Angel prevents that by converting. Read literally, though, they still conflict. **Most likely behaviour: convert with ~0.5% MPP. Residual risk: rejection.** Settle with a one-share test (L6 in file 04) and open question 2.
- **Corroboration:** OpenAlgo's Angel mapping (`broker/angel/mapping/transform_data.py`) maps `MARKET`→`MARKET` and `SL-M`→`STOPLOSS_MARKET` with no protection field. Its Zerodha mapping sets `"market_protection": "-1"` [S57]. That suggests MARKET via Angel works server-side, but it is UNVERIFIED as evidence of Angel's behaviour.

**SL-M specifically: the reasoning.**
- **Exchange mechanics:** an SL-M order sits as a stop and, when triggered, enters the book as a *market* order. Items 1–3 above forbid an algo's order from reaching NSE "as a market order" in the normal session. **So an unprotected SL-M from an algo is non-compliant at trigger time.** That is inference from [S4][S7][S8].
- **What NSE has not said:** whether its pre-emptive rejection [S8] runs when the SL-M is *entered* or when it *triggers*. No NSE circular explicitly addresses cash-market SL-M for algos. UNVERIFIED.
- **Zerodha's answer** [S33] (staff post, 25 Mar 2026): "Market orders will require market protection. Orders placed with market protection set to '0' will be rejected. **This includes SL-M orders.** … (This is mandated by the exchanges for all algo orders)." Kite's docs: "Market protection is only applicable for MARKET and SL-M order types" [S34]. **This is the clearest member-level statement that SL-M is treated like a market order.**
- **Angel:** docs silent; enum unchanged; the forum question is open [S16][S28].
- **Options:** NSE stopped SL-M for options in Sep 2021 [S69] (UNVERIFIED). Not relevant to cash equity, but it shows the direction regulators are moving.
- **CAS:** no stop-loss orders of any kind are allowed in the auction [S11].

**Bottom line on SL-M for BasTrade:**
- **Compliance:** an unprotected SL-M is not compliant. A broker-protected SL-M is compliant if Angel protects it, which is unknown.
- **Engineering:** an SL-L with our own buffer is compliant everywhere, behaves the same at every broker, and is explicitly supported by Angel. **Switch the stop to `STOPLOSS_LIMIT`.**

---

## 3. Q3: Can / Cannot table for BasTrade

Setup: self-hosted, static IPv4, Angel SmartAPI, NSE cash equity, MIS and CNC, long and intraday short, under 10 OPS.

| # | Item | Verdict | Detail and what BasTrade should do | Sources |
|---|---|---|---|---|
| 1 | Use API automation driven by TradingView webhooks | **CAN** | A client-generated algo. Our server makes the decision and sends the order from our static IP. TradingView is a signal source, not an algo provider placing orders. Condition: the logic must be "own algo", not a third party's paid black-box script. | [S1][S6 Q5][S9] |
| 2 | Exchange algo registration | **NOT NEEDED** | Below 10 OPS, generic ID 99999, one predefined API key. Above 10 OPS registration is mandatory, and Angel blocks it anyway at 9 per second. | [S3 §B–C][S4 §8.2.4][S16][S22] |
| 3 | Tech-savvy undertaking | **MUST (when Angel asks)** | It waives exchange-grievance recourse for losses from the algo's logic. Check the account-holder and family question first. | [S9][S10] |
| 4 | Static IP | **MUST (done)** | IPv4; primary plus secondary; at most one change per calendar week; one client per IP (family sharing on request). Enforced on place, modify, cancel and GTT only. | [S3 §A][S15][S23][S27] |
| 5 | Daily re-login | **MUST** | Sessions are logged out daily (Angel: midnight). Our 08:xx TOTP login is correct. | [S3 §A.8][S23] |
| 6 | Monthly mock participation | **NOT REQUIRED** | Tech-savvy exemption. | [S6 Q9][S15] |
| 7 | MARKET entry or exit | **AVOID** | Angel converts it to a limit about 0.5% away (docs), or calls it prohibited (notice): CONTRADICTION. It can rest unfilled. NSE rejects true algo market orders. **Send our own marketable LIMIT.** | [S7][S8][S15][S16][S17] |
| 8 | LIMIT | **CAN** | Default for entry, target and our own end-of-day exit. Round to the tick. Stay inside the price band and the exchange's limit-price-protection range, or NSE rejects the order. | [S4 §11.1][S16] |
| 9 | SL-L (`STOPLOSS_LIMIT`, variety `STOPLOSS`) | **CAN (use this)** | Set a gap between trigger and limit (at least the MPP band or several ticks). Angel's app default is a limit 2 ticks from the trigger. Add a watchdog: if the stop triggers but is unfilled for N seconds, modify the limit. | [S16][S18] |
| 10 | SL-M (`STOPLOSS_MARKET`) | **DO NOT RELY ON IT** | Still in Angel's enum. Treatment after April 2026 is undocumented: protection at trigger, or rejection? Zerodha requires protection for SL-M "mandated by the exchanges". Probe once with one share. | [S16][S28][S33][S34] |
| 11 | IOC duration | **CANNOT** | Angel: prohibited for algos. Not needed. | [S15] |
| 12 | AMO | **CAN** | Orders placed after hours are AMO automatically. Postback fires at 9:00 am. MPP does not apply to post-market session orders. Use AMO **LIMIT** for safe off-hours path tests. | [S16][S17] |
| 13 | GTT | **CAN, CNC ONLY** | Angel GTT accepts NSE and BSE, `DELIVERY` and `MARGIN` only, so **not for MIS**. Needs static IP; 9 per second. A Java-SDK route bug was reported in Jun 2026. Sell-side GTT on holdings may need DDPI or eDIS authorisation (UNVERIFIED). | [S16][S29-GTT: t/5602] |
| 14 | Bracket order (ROBO, product `BO`) | **CAN, NOT RECOMMENDED** | Still placed by users after 1 Apr 2026. Trailing stop-loss reported not to work. ROBO auto square-off 3:05 pm (from 3 Aug 2026). Its stop leg is opaque. | [S16][S31] |
| 15 | Cover order | **CANNOT** | Not among SmartAPI's varieties. | [S16] |
| 16 | Intraday short (MIS: sell first, buy same day) | **CAN** | Retail short selling is permitted. It must be covered the same day (cash shorts cannot be carried overnight). Retail short-sale disclosure is by end of day; the broker uploads it. Stock eligibility at Angel is UNVERIFIED: the framework names F&O stocks as eligible. | [S70][S71] |
| 17 | CNC short (selling shares not held) | **CANNOT** | Naked short selling is prohibited. Failing to deliver goes to the exchange auction and penalties. | [S70][S71] |
| 18 | Rely on broker auto square-off | **AVOID** | Angel MIS square-off is 3:10 pm per the developer docs (from 3 Aug 2026), or 3:15 pm per the support page (stale). ₹20 per executed order. Post-7-Dec times are unknown. **Our own exit should finish by about 3:00–3:05 pm.** | [S16][S19][S20] |
| 19 | Hold a stop-loss order on an F&O-eligible stock into the close | **CANNOT** | From 7 Dec 2026 such stops are not carried into CAS at 3:30 pm. Before that, stop-loss orders were disallowed from 3:15 to 3:40 pm, and SmartAPI order entry was rejected from 3:15 to 3:20 pm. | [S11][S16] |
| 20 | Use algo market orders in the closing auction | **CAN (not needed)** | Allowed with no penalty in CAS and pre-open. Fills at the single equilibrium price. Only for CAS stocks. | [S11 §7.4] |
| 21 | Reprice or chase unfilled limits | **CAN, BOUNDED** | Each modify counts towards 9 per second, 500 per minute and 1,000 per hour. Keep it to a few reprices. Exchanges monitor order-to-trade ratios (thresholds not verified). | [S16] |
| 22 | Multiple API keys or apps for live orders | **CANNOT (unregistered)** | One predefined API key for non-registered algos. | [S3 §A.4][S22] |
| 23 | Trade for non-family third parties | **CANNOT** | That would make us an algo provider: empanelment and broker hosting required. | [S1 §5.III][S6 Q4][S23 admin 1 Oct 2025] |
| 24 | Exchange or broker kill switch | **N/A, BUILD OUR OWN** | The exchange can kill by algo ID. No Angel kill-switch API found. We must stop ourselves on runaways and loops. | [S1][S4 §11.1 row 7] |
| 25 | Sandbox or UAT at Angel | **NONE** | Use our own mock server and replay. | [S24][S25] |

**Charges relevant to shorting and square-off** [S20][S21]:
- **Intraday brokerage:** the lower of ₹20 or 0.1% per executed order, minimum ₹5.
- **Auto square-off:** ₹20 per executed order. The charges page says it is "same as brokerage".
- **STT on intraday:** 0.025%, sell side.
- **Stamp duty on intraday:** 0.003%, buy side.
- **NSE transaction charge:** 0.0030699%.
- **GST:** 18%.

---

## 4. Q4: Working legitimately around the market-order ban

**The principle:** every order BasTrade sends must reach NSE as a *limit* order during the normal session [S4][S7][S8]. The patterns below meet that rule. The evasion patterns further down do not.

### 4.1 Legitimate compliance patterns

| Pattern | How it works | Who documents it | Risk or cost | For BasTrade |
|---|---|---|---|---|
| **Broker MPP (automatic)** | Send MARKET; the broker converts it to LIMIT at LTP ± band | Angel (~0.5% cash) [S16][S17]; Fyers [S44]; Kotak (2% below ₹100, 1% for ₹100–500, …; also for AMO) [S46] | We don't choose or see the limit in advance. It can rest unfilled. Behaviour is undocumented for SL-M at Angel. | Fallback only |
| **Broker MPP (client sets it)** | MARKET or SL-M plus `market_protection` (%) or −1 (automatic); 0 is rejected | Zerodha [S33][S34] | The protection is capped by circuit limits and still subject to the exchange's limit-price-protection range [S34] | Not at Angel; no such parameter is documented [S16] |
| **Our own marketable limit** | LIMIT at best ask (buy) or bid (sell), or LTP, ± buffer, rounded to the tick, inside the band | QuantGrid on ICICI ("a limit order 5% through ICICI's own quote") [S64]; OpenAlgo MPP slabs of 2%, 1% and 0.5% for equity [S57] | May not fill in a fast market ("can rest unfilled, including on a square-off") [S64]. Needs a timeout and cancel or reprice. | **Recommended** for entry and our own exit. Suggested buffer: the smaller of the MPP band and our 1% stop distance. |
| **SL-L instead of SL-M** | Stop-limit with the limit beyond the trigger | Angel: keep "a sufficient gap between the trigger price and limit price"; app default 2 ticks [S18]. Zerodha CEO advice on SL-L "as an SL-M" (search snippet, UNVERIFIED) | A gap through the limit leaves the stop unfilled, which is the residual risk | **Recommended** stop. Buffer = max(MPP band, k ticks). |
| **Watchdog or repricing** | After trigger or timeout, cancel and replace, or modify the limit towards the market | Standard practice; forum users describe cancelling and re-placing SL orders [search snippet] | Rate limits (9/s, 1,000/hr at Angel) [S16]; order-to-trade monitoring; unverified per-order modify caps | Implement it, bounded (e.g. 3 reprices, then alert) |
| **Broker-held conditional orders (GTT)** | A trigger stored at the broker, which fires a LIMIT | Angel GTT: NSE and BSE, DELIVERY and MARGIN only [S16] | Not for MIS. Fires a limit, so the same non-fill risk. | CNC overnight protection only |
| **Auction windows** | Market orders allowed in pre-open and CAS for algos | NSE [S11 §7.4.2, FAQ Q50–52] | Single-price uncross; CAS stocks only; stop-loss orders not allowed in CAS | Not needed. Do not schedule exits into CAS. |

### 4.2 Evasion: reported, not recommended

- **Static IPs handed to non-coders** by platforms "under the guise" of tech-savvy status. This is now explicitly penalised for brokers, and for providers by suspension of empanelment [S9][S10].
- **Disguising API orders as manual or non-algo orders** (IBT, STWT or front-end routes for automated flow). All API orders are algo by definition, and IBT and STWT must capture manual entry [S4 §2.4, §2.8]. The risk falls on the broker, which will cut off API access, and on the client, who may breach the broker's terms.
- **Several unrelated clients on one IP, or several API keys** to beat the per-key or OPS limits. One IP maps to one client except within a family; one key is allowed for unregistered algos [S3 §A.4, §A.7].
- **Splitting a strategy across accounts or keys to stay under 10 OPS.** Not seen in primary sources. It would conflict with the threshold's purpose. Only a speculative risk.

---

## 5. Open questions for Angel One support

Send to smartapi@angelone.in. A forum user suggests also partners@angelone.in [S29]. Ask for answers in writing.

1. **Tech-savvy undertaking (NSE/INSP/77559, 20 Nov 2026):**
   - How and when will Angel collect it from SmartAPI clients?
   - What exact wording will it use?
   - Does an account holder qualify when the algo code is written and maintained by a family member as SEBI defines it (self, spouse, dependent children, dependent parents)?
2. **MARKET orders via SmartAPI (NSE cash equity, MIS and CNC):**
   - Your docs say they "will be converted into limit orders … as per the MPP limits" [S16]. Your 13 Mar 2026 notice says they are "strictly prohibited" [S15]. Which is current?
   - If converted: what is the exact protection percentage for NSE equity?
   - Is the converted limit price returned in the order book's `price` field?
   - Does an unfilled order stay open until we cancel it?
3. **SL-M (`ordertype=STOPLOSS_MARKET`, `variety=STOPLOSS`) via SmartAPI for NSE cash equity:**
   - Is it accepted after 1 Apr 2026?
   - If yes, is MPP applied when it triggers, converting it to stop-limit, and at what limit?
   - If no, what error code is returned?
4. Can API clients set their own protection percentage, like Zerodha's `market_protection`? If so, what is the field?
5. Is **IOC** rejected for NSE equity via SmartAPI? Your docs mention only commodities [S16].
6. **Tagging:** please confirm our orders go out as Client Direct API with 13th NNF digit "0" and algo ID 99999. Do we need to send anything ourselves?
7. **Closing auction from 7 Dec 2026:**
   - What are the new MIS and ROBO auto square-off times? (Support page: 3:15 pm; docs: 3:10 pm.)
   - Will Angel cancel open MIS stop-loss orders before auto square-off?
   - Is SmartAPI order entry still rejected during the 3:30–3:31 pm transition?
8. Is a **₹20 auto square-off charge** levied per leg, and is GST extra?
9. **Shorting:** which NSE stocks may be shorted intraday via SmartAPI? Only F&O stocks? How does Angel handle the retail end-of-day short-sale disclosure under SEBI's 5 Jan 2024 framework [S70]?
10. **Mock sessions:** can SmartAPI clients place orders in NSE mock sessions (next: 5 Dec 2026)? Do the WebSocket and `getCandleData` serve mock prices on Saturdays [S27]?
11. Is a **sandbox or UAT** for SmartAPI planned?
12. What is the **OAuth migration** timeline? Will TOTP `generateSession` keep working?
13. Is there a **kill-switch API**, or a cap on modifications per order?
14. Can GTT use `INTRADAY` products? Docs say DELIVERY and MARGIN only [S16].
15. **IPv6** static IP support date [S23].

---

## 6. Sources

All read on 2026-11-28 unless stated. **PRIMARY** means a regulator, the exchange, a broker's own documentation, or broker staff on the broker's own forum. **SECONDARY** means users, blogs, vendors, press or search snippets. *Stale* means older than about 9 months and possibly out of date.

| ID | Source | URL | Source date | Type |
|---|---|---|---|---|
| S1 | SEBI/HO/MIRSD/MIRSD-PoD/P/CIR/2025/0000013 "Safer participation of retail investors in Algorithmic trading". The copy read is the one enclosed in NCDEX/TRADING-003/2025. The canonical SEBI URL https://www.sebi.gov.in/legal/circulars/feb-2025/safer-participation-of-retail-investors-in-algorithmic-trading_91614.html did not resolve from our host. | https://ncdex.com/public/uploads/circulars/Safer%20participation%20of%20retail%20investors%20in%20Algorithmic%20trading_1738763308.pdf | 4 Feb 2025 | PRIMARY |
| S2 | SEBI/HO/MIRSD/MIRSD-PoD/P/CIR/2025/132, extension and glide path (copy on the CSE site) | https://www.cse-india.com/upload/upload/Sep_302025.pdf | 30 Sep 2025 | PRIMARY |
| S3 | NSE/INVG/67858, implementation standards | https://nsearchives.nseindia.com/content/circulars/INVG67858.pdf | 5 May 2025 | PRIMARY |
| S4 | NSE/INVG/69255, Annexure I "Detailed operational modalities" (zip) | https://nsearchives.nseindia.com/content/circulars/INVG69255.zip | 22 Jul 2025 | PRIMARY |
| S5 | NSE/INVG/70309, corrigendum (zip) | https://nsearchives.nseindia.com/content/circulars/INVG70309.zip | 19 Sep 2025 | PRIMARY |
| S6 | NSE FAQ, safer participation of retail investors in algo trading | https://nsearchives.nseindia.com/web/sites/default/files/inline-files/FAQ_Retail%20Algo_03112025_NSE.pdf | 3 Nov 2025 | PRIMARY |
| S7 | NSE/MSD/67753, consolidated non-NEAT front-end circular (third-party mirror) | https://www.ricago.com/assets/front/base/file/file_management/3598.pdf | 29 Apr 2025 | PRIMARY (mirror) |
| S8 | NSE/CMTR/68802 "Algo Market Order pre-emptive cancellation" | https://nsearchives.nseindia.com/content/circulars/CMTR68802.pdf | 30 Jun 2025 (effective 7 Jul 2025) | PRIMARY |
| S9 | NSE/INSP/77559, tech-savvy retail investors | https://nsearchives.nseindia.in/content/circulars/INSP77559.pdf | 20 Nov 2026 | PRIMARY |
| S10 | BSE Notice 20261123-13 (same subject) | https://www.bseindia.com/downloads/UploadDocs/Notices/20261123-13/20261123-13.pdf | 23 Nov 2026 | PRIMARY |
| S11 | NSE/CMTR/77355 revised CAS (effective 7 Dec 2026), plus "Annexure B FAQs for CM and FO for CAS 2.0" (zip) | https://nsearchives.nseindia.com/content/circulars/CMTR77355.zip | 6 Nov 2026 | PRIMARY |
| S12 | NSE/MSD/71999, contingency-drill and mock calendar 2026 | https://nsearchives.nseindia.com/content/circulars/MSD71999.pdf | 24 Dec 2025 | PRIMARY |
| S13 | NSE/CMTR/76826 (mock 10 Oct 2026); NSE/CMTR/77047 (mock 24 Oct 2026); NSE/CMTR/77645 (mock 28 Nov 2026, CAS 2.0 testing) | https://nsearchives.nseindia.com/content/circulars/CMTR76826.pdf ; https://nsearchives.nseindia.com/content/circulars/CMTR77047.pdf ; https://nsearchives.nseindia.com/content/circulars/CMTR77645.pdf | 9 Oct, 22 Oct and 27 Nov 2026 | PRIMARY |
| S14 | NSE/INSP/73792, rationalisation of penalties (zip) | https://nsearchives.nseindia.com/content/circulars/INSP73792.zip | 17 Apr 2026 | PRIMARY |
| S15 | Angel One, "What's Changing in Angel One's SmartAPI Access from April 1, 2026" | https://www.angelone.in/news/market-updates/what-s-changing-in-angel-one-s-smartapi-access-from-april-1-2026 | Published 25 Feb 2026, updated 13 Mar 2026 | PRIMARY |
| S16 | Angel SmartAPI documentation: Place Orders (MPP sentence), Order Constants, Rate Limit, GTT, CAS section, Postback | https://smartapi.angelbroking.com/docs/Orders (same single-page docs at /docs/RateLimit) | Undated; read 28 Nov 2026 | PRIMARY |
| S17 | Angel One, "Market Price Protection (MPP) on Angel One: Safeguarding Your Orders" | https://www.angelone.in/news/product-updates/market-price-protection-mpp-on-angel-one-safeguarding-your-orders | Published 22 Nov 2024, updated 18 Jun 2026 | PRIMARY |
| S18 | Angel support, "Stop Loss Order" | https://www.angelone.in/support/your-orders/stop-loss-order | Undated | PRIMARY |
| S19 | Angel support, "Square Off" (3:15 pm equity) | https://www.angelone.in/support/your-orders/square-off | Undated (likely stale) | PRIMARY |
| S20 | Angel support, "Auto Square Off Charges" (₹20 per executed order) | https://www.angelone.in/support/charges-and-cashbacks/auto-square-off-charges | Undated | PRIMARY |
| S21 | Angel brokerage and charges | https://www.angelone.in/exchange-transaction-charges | Read 28 Nov 2026 | PRIMARY |
| S22 | SmartAPI forum t/5254 "Important Updates to SmartAPI in Compliance with SEBI Guidelines" (admin posts), read via the forum JSON API | https://smartapi.angelone.in/smartapi/forum/topic/5254 | 21 Jul to 1 Aug 2025 | PRIMARY (broker staff), *stale* |
| S23 | SmartAPI forum t/5352 "Static IP based API keys now live" (admin: 9 orders/s, static IP for orders and GTT only, IPv4 only, midnight logout, provider vs tech-savvy) | https://smartapi.angelone.in/smartapi/forum/topic/5352 | 26 Sep to 16 Oct 2025; user post 9 Sep 2026 | PRIMARY (staff) |
| S24 | SmartAPI forum t/5413 "UAT" (admin: no UAT) | https://smartapi.angelone.in/smartapi/forum/topic/5413 | 17 Nov 2025 | PRIMARY (staff) |
| S25 | SmartAPI forum t/5655 "Sandbox" (unanswered) | https://smartapi.angelone.in/smartapi/forum/topic/5655 | 25 Aug 2026 | SECONDARY |
| S27 | SmartAPI forum t/5635 (static IP for orders only; Saturday mock candles in getCandleData) | https://smartapi.angelone.in/smartapi/forum/topic/5635 | 10 to 26 Aug 2026 | SECONDARY |
| S28 | SmartAPI forum t/5597 "Market order placement post new circular from SEBI" and t/5704 "NFO options via SmartAPI: SL / SL-M orders…", both unanswered | https://smartapi.angelone.in/smartapi/forum/topic/5597 ; https://smartapi.angelone.in/smartapi/forum/topic/5704 | 4 Jun 2026; 17 Oct 2026 | SECONDARY |
| S29 | SmartAPI forum t/5537 (support contacts; static IP problems from 1 Apr 2026) and t/5602 (GTT route error from the Java SDK) | https://smartapi.angelone.in/smartapi/forum/topic/5537 ; https://smartapi.angelone.in/smartapi/forum/topic/5602 | 1 to 7 Apr 2026; 14 to 19 Jun 2026 | SECONDARY |
| S31 | SmartAPI forum t/5573 (ROBO trailing SL) and t/5539 (ROBO error) | https://smartapi.angelone.in/smartapi/forum/topic/5573 ; https://smartapi.angelone.in/smartapi/forum/topic/5539 | 28 Apr to 13 Aug 2026; 1 Apr to 6 May 2026 | SECONDARY |
| S32 | SmartAPI forum t/5725 (TOTP-based login in use) | https://smartapi.angelone.in/smartapi/forum/topic/5725 | 1 to 6 Nov 2026 | SECONDARY |
| S33 | Kite Connect forum d/15912 "Preparing to comply with SEBI's retail algo rules" (Zerodha staff) | https://kite.trade/forum/discussion/15912/preparing-to-comply-with-sebis-retail-algo-rules-static-ip-ratelimits-order-types | 25 to 27 Mar 2026 | PRIMARY (broker staff) |
| S34 | Kite Connect v3 docs, Orders → Market protection | https://kite.trade/docs/connect/v3/orders/ | Read 28 Nov 2026 | PRIMARY |
| S39 | Kite forum d/11707 "Mock tests on API" (Zerodha staff) | https://kite.trade/forum/discussion/11707/mock-tests-on-api | Aug 2022 | PRIMARY (staff), *stale* |
| S44 | FYERS notice "New SEBI Framework for Retail Algo Trading from April 01, 2026" (market orders converted to MPP) | https://fyers.in/notice-board/new-sebi-framework-for-retail-algo-trading-from-april-01-2026 | 10 Mar 2026 | PRIMARY |
| S45 | ICICI Direct Breeze API docs, "Regulatory Changes" (market orders not permitted) | https://api.icicidirect.com/breezeapi/documents/index.html | Read 28 Nov 2026 | PRIMARY |
| S46 | Kotak Neo, "Static IP Whitelisting for Retail Algo Trading" (market orders converted to limit with LTP-based protection) | https://www.kotakneo.com/platform/kotak-neo-trade-api/static-ip-details/ | Read 28 Nov 2026 | PRIMARY |
| S57 | OpenAlgo repository: `broker/angel/mapping/transform_data.py`, `broker/zerodha/mapping/transform_data.py`, `utils/mpp_slab.py` | https://github.com/marketcalls/openalgo | Read 28 Nov 2026 (last push 27 Nov 2026) | SECONDARY (code) |
| S60 | Medianama, "NSE & BSE limit algorithmic trading to 'tech-savvy' traders with static IP address" | https://www.medianama.com/2026/11/223-nse-bse-algorithmic-trading-tech-savvy-traders-static-ip-address/ | 24 Nov 2026 | SECONDARY |
| S61 | CNBC-TV18, "NSE tightens retail algo trading compliance, restricts static IP access to self-coding investors" | https://www.cnbctv18.com/market/nse-tightens-retail-algo-trading-compliance-restricts-static-ip-access-to-self-coding-investors-20039395.htm | Nov 2026 | SECONDARY |
| S64 | QuantGrid, ICICI Direct broker page (marketable limit "5% through the quote"; may rest unfilled) | https://quantgrid.in/brokers/icici-direct | Read 28 Nov 2026 | SECONDARY |
| S69 | Search snippet: "Stop loss – Market (SL-M) Orders for Index & Stock Options will be discontinued from 27-Sep-21 onwards" (the NSE primary was not fetched; the link did not resolve) | (search result) | Sep 2021 | SECONDARY, UNVERIFIED, *stale* |
| S70 | SEBI/HO/MRD/MRD-PoD-3/P/CIR/2024/1 "Framework for Short Selling", enclosed in NSE Clearing NCL/CMPL/60221 (11 Jan 2024) | https://nsearchives.nseindia.com/content/circulars/CMPL60221.pdf | 5 Jan 2024 | PRIMARY |
| S71 | Angel One Knowledge Center, "Why You Should Never Short A Stock" (cash shorts are intraday only; auction penalties) and Zerodha support "How to short sell stocks" (intraday only; brokers report short positions before the next day) | https://www.angelone.in/knowledge-center/intraday-trading/why-you-should-never-short-sell-stocks ; https://support.zerodha.com/category/trading-and-markets/trading-faqs/general/articles/short-sell-shares-in-eq-and-f-o-segments | Updated 15 Oct 2026; undated | PRIMARY (broker educational) |

**Source IDs** match the earlier combined draft, so some numbers are skipped.

**Gaps:**
- The SEBI website did not resolve from our host; SEBI circulars were read from exchange-hosted copies.
- NSE/SURV/55281 is a scanned PDF with no text layer.
- NSE/SURV/57315 (penalty amounts for algo market orders) was not fetched; the search was blocked.
- The NSE primary circular on the 2021 discontinuation of SL-M for options was not found.
- Angel has not published how it will collect the tech-savvy undertaking.
