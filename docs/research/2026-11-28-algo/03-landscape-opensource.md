# 03 — Indian retail algo landscape and open-source algo systems

Research date: 2026-11-28. Scope: (1) the Indian retail algo-trading landscape after the SEBI framework, and (2) open-source algo-trading systems, with what BasTrade should borrow from them. Regulation, broker latency and testing strategy are covered in depth by other reports in this folder. This report only touches them where the landscape depends on them.

Citations use `[S#]`, which refers to the Sources list at the end. Unverified items are marked **UNVERIFIED**. Sources dated before 2026 are marked **STALE** in the Sources list. They are still cited where they are the governing text.

---

## Executive summary

1. **Our self-hosted model is the one route the rules explicitly reserve for people like us, and NSE tightened it eight days ago.** NSE circular NSE/INSP/77559 (20 Nov 2026) says static-IP API access is *only* for "Tech-savvy Retail Investors who develop their own algos using programming knowledge". Brokers must now take a signed undertaking from each such client, and the undertaking waives recourse to the exchange's investor-grievance mechanism for losses caused by the algo logic [S3]. **Action:** expect Angel One to ask us for this undertaking, if it has not already, and have the trader sign it knowingly.
2. **Every other retail route now runs on the broker's servers.** Under NSE/INVG/69255, "all the strategies shall be run on the brokers servers". The only carve-out is the tech-savvy client who hosts the algo on their own static IP [S2][S3]. Empanelled platforms (Tradetron, AlgoTest, Quantiply and others) therefore run inside the broker, and the broker's static IP is used [S2][S6].
3. **Broker-hosted platforms lost features that BasTrade depends on.** Quantiply's Angel One deployment (`app.quantiply.angelone.in`) dropped both "Signals" (its TradingView path) and forward testing: "SEBI & Exchanges have not allowed the same under the new Retail Algo Trading regulations" [S8]. Tradetron still accepts TradingView webhooks, but its NSE empanelment is only **Provisional** [S4][S10].
4. **Platform risk is real.** Zerodha's Streak shuts down at 4:00 PM on 10 Dec 2026. All user data will be deleted, and no export tool or successor is named [S12][S13]. Groww users lost Quantiply on 1 Apr 2026 [S9]. A self-built system is immune to this.
5. **As of 19 Nov 2026, NSE has empanelled 21 algo providers.** Of the well-known names, Quantiply is "Final", while Tradetron (Neutrino Trading) and AlgoTest (Oraph) are "Provisional". uTrade Algos and Streak are not on the list [S4].
6. **Market orders.** The NSE FAQ quotes NSE/MSD/67753 §8.1.1.12: "Algo orders with order type as Market Order are not permitted" [S2]. Angel One's own April 2026 FAQ says Market and IOC orders are "strictly prohibited for algorithmic trading" [S7]. Brokers apply this differently: some reject, some require `market_protection`, some convert [S10]. **BasTrade's `src/broker/angel.ts` still sends `ordertype: "MARKET"` for entries.** Another agent is confirming Angel's exact behaviour.
7. **OpenAlgo is the reference open-source implementation for India, and it is very active.** It has 3,060 stars, AGPL-3.0, 39 broker plugins including Angel, release 2.0.3.6 on 26 Nov 2026, and its last commit was on 27 Nov 2026 [S20][S21]. It handles the market-order rule with a central MPP (Market Price Protection) slab module that converts MARKET orders into protected LIMIT orders. Where the broker converts MARKET orders itself, OpenAlgo sends them natively and defers to the broker [S23][S24].
8. **The best single thing to borrow is OpenAlgo's Angel `ordertag` reconciliation.** OpenAlgo puts a unique `ordertag` on every Angel order. When a placement response is empty or unreadable, it looks the order up in the order book by that tag instead of retrying, so the order is never sent twice [S22][S25]. BasTrade sends no `ordertag` today.
9. **Other high-value borrows:**
   - OpenAlgo's webhook validation pipeline, which has 10 ordered stages, a 60 s dedupe window, a 30 s cooling-off, a 16 KB payload cap and an audit row for every rejection [S26].
   - OpenAlgo's latency-stage breakdown into T0–T4 with p50–p99 targets [S27].
   - OpenAlgo's SL-M → protected SL-limit emulation rules [S24].
   - NautilusTrader's adaptive high/low intrabar ordering for bar backtests [S31].
10. **Do not adopt a framework wholesale.** NautilusTrader, Lean, Backtrader, vectorbt, Jesse, Freqtrade and Hummingbot have no Angel One adapter. Lean has Zerodha and Samco adapters only [S33][S34]. Most of them are crypto-first, and adopting any would replace our pure `decide()` engine. Borrow patterns, not runtimes.
11. **The official SmartAPI Node SDK is stale.** `smartapi-javascript` 1.0.27 was published on 26 Sep 2024, and its last commit is from the same week. It had 5,357 npm downloads in the last 30 days [S36][S37]. Our lean `fetch` client (`src/broker/smartApiRest.ts`) remains the right choice. One community package is worth a look: `nsekit` (MIT, TypeScript, Bun-based Angel-protocol mock broker with fault scenarios). Its GitHub repo returns 404, so its provenance is **UNVERIFIED** [S38].
12. **Retail algo share of the market is unknown.** NSE-sourced figures put algo trading at 54.0% of equity cash turnover in FY25 and Q1FY26, and 69% of equity derivatives turnover. These figures do not split out retail, and I found no official retail-only algo share [S16].

---

## Section 1 — The Indian retail algo-trading landscape (2025–2026)

### 1.1 How retail algo trading works now (brief)

- **Framework.** The framework comes from SEBI circular SEBI/HO/MIRSD/MIRSD-PoD/P/CIR/2025/0000013 of 4 Feb 2025. NSE published implementation standards on 5 May 2025 (NSE/INVG/67858) and detailed modalities on 22 Jul 2025 (NSE/INVG/69255). It applied in full from 1 Apr 2026 [S1][S3][S5].
- **Rules that matter to BasTrade** [S1][S2]:
  - Every API order is treated as an algo order.
  - Every order carries an exchange tag. For client-API retail algos the tag is "444444444444" followed by 0, 2 or 4 [S2 Q7].
  - Below 10 orders per second per exchange segment, no algo registration is needed.
  - The static IP must be whitelisted. A primary and a secondary IP are allowed, and the mapping can change at most once a week. One IP may serve only one client, except within a family.
  - The API session must be logged out daily.
  - The broker is the principal and is liable for all API orders.
- **Three hosting models** [S2 Q5, Q10][S3][S7]:
  - **Tech-savvy client.** The algo logic sits on the client's own server with the client's own static IP. This is BasTrade.
  - **Empanelled algo provider.** The provider's platform is hosted on the broker's server, and the broker's static IP is used.
  - **Broker-built algo.** The broker registers the algo itself and no empanelment is needed. The 22 Jul 2025 circular is reported to say an in-house broker algo needs no empanelment [S13] (**UNVERIFIED** against the circular text).
- **The 20 Nov 2026 tightening** [S3]. NSE said some empanelled providers were handing static IPs to non-coding retail clients "under the guise" of tech-savvy. From now on:
  - The static IP is only for clients who code their own algos.
  - Brokers must obtain a written undertaking, including the waiver of investor-grievance recourse for losses from the algo logic.
  - A broker that does not obtain the undertaking is fined ₹5,000 per client, capped at ₹1 lakh, with 50% and then 100% escalation for repeat breaches. Providers face suspension of their empanelment.

  The "₹100–₹200/month static IP for <broker>" vendors seen in search results are exactly the pattern this circular targets [S17].
- **No monthly mock sessions for us.** An individual tech-savvy client does not have to join the monthly mock-trading sessions [S2 Q9][S7].

### 1.2 The players and how each connects TradingView to Indian brokers

| Player | Type | NSE empanelment (list of 19 Nov 2026) [S4] | TradingView → broker path after April 2026 | Market-order handling | Pricing (as published) |
|---|---|---|---|---|---|
| **Broker APIs (Angel SmartAPI, Kite Connect, DhanHQ, Fyers, Upstox…)** | Raw API | n/a (the broker is the principal) | Your own server on your whitelisted static IP receives the webhook and calls the API. This is the "own server" route [S10] | Varies by broker. Per Tradetron: Zerodha rejects MARKET/SL-M without market protection, Angel blocks MARKET/IOC for algos, Fyers converts to protected orders [S10] | Angel SmartAPI is free [CLAUDE.md]. Zerodha's execution APIs are reported free with data at ₹500/month [S13] (**UNVERIFIED**, secondary) |
| **Dhan native webhooks** | Broker feature | n/a | Dhan → Orders → Webhooks generates a URL and JSON. The alert hits Dhan's own server, so no client static IP is needed for this path. It needs a paid TradingView plan [S14][S15] | Dhan's JSON uses its own fields. Its handling of the MARKET ban is **UNVERIFIED** | Free with a Dhan account [S15] (secondary) |
| **Tradetron** | No-code platform, marketplace | Neutrino Trading Pvt Ltd — **Provisional**, white box, NSE/INVG/71470, 25 Nov 2025 | Alert → strategy's private webhook → "PineBridge" → order through the broker's official integration. Offers a "virtual server" option for brokers that need a fixed address [S10] | Tells users to plan for limit or protected orders [S10] | Free (Live Offline paper only). Starter ₹250/mo (₹3,000/yr) up to Creator+ ₹7,500/mo. Some brokers offer free live deployment [S11] |
| **AlgoTest** | No-code options platform | Oraph Pvt Ltd — **Provisional**, white and black box, 16 Dec 2025 | "AlgoTest Signals": a TradingView indicator webhook → AlgoTest strategy → broker. Forward testing is still advertised [S18] | Not documented in sources read | Signals ₹1,599 for 30 days, ₹6,999 for 180 days. Credits-based backtests from ₹499 [S19] |
| **Quantiply** | No-code platform | **Final**, white and black box | Broker-hosted on Angel One, IIFL, Upstox and Shoonya. On Angel: login with Angel credentials, "No API setup", "No Static IP", free. **Signals (TradingView) and forward testing are unavailable** under the new rules [S8][S9] | Its docs list SL-Limit and limit entry and exit order types (seen in the nav; contents not read) | Free on Angel "till further notice" [S8] |
| **Streak (Zerodha/Rainmatter)** | Scanner and alerts | Not listed | Alert-and-confirm only. Its FAQ of 23 Jan 2026 said automation was not supported [S13]. **Shutting down 10 Dec 2026** [S12] | n/a | Was free for Zerodha clients from Jan 2024 [S13] |
| **uTrade Algos (Share India subsidiary)** | No-code platform | **Not listed** | Not established from sources. Being a broker's subsidiary suggests a broker-algo route (**UNVERIFIED**) | **UNVERIFIED** | Reported ₹99–₹4,999/mo (secondary snippet, **UNVERIFIED**) |
| **PickMyTrade** | TradingView bridge (US) | Not listed | Its homepage lists Tradovate, Rithmic, Interactive Brokers, TradeStation and TradeLocker, and **no Indian brokers** [S39] | n/a | n/a |
| **OpenAlgo (marketcalls)** | Open-source, self-hosted | Not applicable: it is software you run as a tech-savvy client | TradingView/GoCharting/ChartInk webhook → your OpenAlgo server on your static IP → 39 broker plugins [S20]. Its docs tell users to register a static IP, use a Mumbai VPS and use IPv4 [S28][S29] | Central MPP conversion of MARKET to protected LIMIT, or native MARKET where the broker converts [S23][S24] | Free (AGPL-3.0). VPS from about ₹500/mo per its guide [S29] |

Other empanelled names on the NSE list include AlgoBulls (Final), Quantman / Simply Algo (Final), Stratzy (Final), Modern Algos (Final), QuickAlgoPlus (Final), Stockwiz (Final), cirrus.trade / Quartgen (Provisional), returns.trade / Optibase (Final), OptionX / Ratel (Final) and others: 21 rows in total [S4].

**Enforcement history worth noting.** Search results show a SEBI adjudication order dated March 2026 "in the matter of TradeTron and other…" about strategy creators selling algos to subscribers. The PDF could not be fetched: `sebi.gov.in` failed DNS from this host on every attempt. The contents are **UNVERIFIED** and only the snippet was seen [S40].

### 1.3 Adoption and market-share data

- NSE-sourced figures, relayed by a secondary site citing an RHP (red herring prospectus), give algo trading's share of NSE equity cash turnover as 49.2% in FY20, 54.0% in FY25 and 54.0% in Q1FY26. Its share of equity derivatives turnover is 69%. The source notes these figures "do not separately quantify" retail versus institutional [S16]. This is a **SECONDARY** relay, and the RHP was not located.
- SEBI's derivatives study (Aug 2026) was found but could not be fetched because of the DNS failure [S41]. Search snippets suggest around 88% of retail F&O traders lost money in FY26 (**UNVERIFIED**).
- **No official retail-only algo share figure was found.** Treat any such number as unverified.
- Adoption proxies:
  - The OpenAlgo Python SDK had 50,759 PyPI downloads in the last month [S37].
  - `smartapi-javascript` had 5,357 npm downloads in the last 30 days [S36].
  - Angel One claims more than 3.8 crore clients overall, not algo users [S7].

### 1.4 What this means for BasTrade: self-host or empanelled platform?

**Recommendation: keep self-hosting.** The reasons:

1. **It is the explicitly sanctioned path for our profile.** BasTrade is a "client generated algo": we write the logic in TypeScript and run it on our own static IP. That is the definition of a tech-savvy client in NSE/INSP/77559 and NSE's FAQ [S2][S3]. The 20 Nov circular targets *non-coders* using static IPs, not us.
2. **Broker-hosted platforms cannot currently carry our signal path.** The Angel-hosted no-code option (Quantiply) has dropped TradingView signals [S8]. Tradetron still supports them, but it is provisional, a black box to us, and would bypass our pure `decide()` risk engine. Its custom logic, such as day-lockout after SL, the capital re-confirm and price bands, would have to be rebuilt in its no-code builder.
3. **Platform continuity risk.** Streak's shutdown deletes all user data [S12]. Groww users lost Quantiply overnight [S9]. Our code, history and backtests stay ours.
4. **Cost.** Self-hosting costs the Azure VM plus a static IP. Tradetron's live tiers start at ₹250/mo for one bot [S11], so cost alone is not decisive either way.

**What self-hosting obliges us to do (compliance hygiene, no new legal work):**
- Sign the tech-savvy undertaking when Angel asks. Understand that it waives exchange-grievance recourse for algo-logic losses. **Surface this to the trader**, because it is his account and his decision [S3].
- Keep below 10 orders per second per segment. Our flow is orders per day, so this is easy, but a rate guard in `src/broker/` is cheap insurance [S1].
- Honour the market-order ban. The other agent is establishing Angel's exact behaviour. Plan for protected LIMIT entries (see §2.4, item B2).
- Keep the static IP stable. It can change at most once a calendar week, so use a secondary IP for redundancy [S1][S7].

---

## Section 2 — Open-source algo-trading systems

### 2.1 Comparison table

GitHub figures were taken from `gh api` on 2026-11-28 [S20][S30][S32][S35]. "Releases" means GitHub releases or tags.

| Project | What it does | Language | Indian brokers (Angel?) | Paper / sandbox / replay | Market-order ban handling | Observability | Licence | Activity |
|---|---|---|---|---|---|---|---|---|
| **OpenAlgo** (marketcalls/openalgo) | Self-hosted India trading platform: unified `/api/v1`, TradingView/ChartInk/GoCharting webhooks, no-code Flow, Python strategies, options tools [S20] | Python (Flask) + React 19 | **39 plugins incl. `broker/angel`**, Zerodha, Dhan (+ Dhan sandbox), Upstox, Fyers, Shoonya, Groww… [S21] | **Analyzer Mode**: an app-wide sandbox with orders, positions, holdings, funds, MIS square-off times, T+1 settlement and charges. Fills come from WebSocket LTP with a polling fallback [S25][S27] | `utils/mpp_slab.py` converts MARKET to protected LIMIT (12 brokers). Brokers that convert server-side get native MARKET. The Angel regular-order mapping sends native MARKET [S22][S23][S24] | Latency monitor (T0–T4 stages, p50–p99 SLA, `latency.db`), health monitor, Telegram, audit rows per webhook rejection [S26][S27] | AGPL-3.0 | 3,060★, 1,467 forks. Release 2.0.3.6 on 2026-11-26. Last commit 2026-11-27 |
| **NautilusTrader** | Production event-driven engine, deterministic backtest equals live [S31] | Rust core + Python | No Indian adapter. Adapters: IB, Databento, Binance, Bybit, OKX, Kraken, Betfair, Polymarket, Tardis, a `sandbox` adapter… [S32] | Simulated exchange with pluggable **fill, fee, margin and latency models**. Bar execution with **adaptive high/low ordering** [S31] | n/a (no Indian venue) | Structured logging, Rust `tracing` subscriber, `LiveNode` runner metrics snapshots, startup and continuous **execution reconciliation** [S31] | LGPL-3.0 | 31,878★. Release v2.0.0rc9 on 2026-11-10. Last commit 2026-11-28 |
| **Lean / QuantConnect** | Backtest and live engine, cloud plus Lean CLI | C# (+ Python algos) | **Zerodha and Samco** brokerages (separate repos, commits in Nov 2026). **No Angel** [S33][S34] | Paper brokerage (`Brokerages/Paper`), full backtester [S33] | Not determined | Lean CLI, results JSON; cloud has more | Apache-2.0 | 22,766★. Last commit 2026-11-27. GitHub releases unused (last tag v2.4.0.1 in 2017) |
| **Backtrader** | Python backtest and live library | Python | None in core. README lists IB, Oanda and VisualChart [S35] | Broker simulator (market, limit, stop…) | n/a | Minimal | GPL-3.0 | 23,828★. **Last commit 2023-04-19 (stale)** |
| **vectorbt** | Vectorised research and backtest | Python (NumPy/Numba) | None | Backtest only (portfolio simulation) | n/a | Telegram notifications for data updates [S35] | **Apache-2.0 + Commons Clause** (no selling) | 9,972★. v1.2.2 on 2026-11-28 |
| **Jesse** | Crypto strategy framework: backtest, optimise, live | Python | None (crypto) | Backtest, **paper** and live; Monte Carlo [S35] | n/a | Live logs, Telegram/Slack/Discord, charts [S35] | MIT | 8,843★. Last commit 2026-11-28. No GitHub releases |
| **Freqtrade** | Crypto trading bot | Python | None (crypto) | **Dry-run** mode, backtesting, hyperopt [S35] | n/a | Telegram control, web UI, REST API [S35] | GPL-3.0 | 57,354★. Release 2026.10 on 2026-10-30. Last commit 2026-11-28 |
| **Hummingbot** | Crypto market-making and HFT bots | Python | None (crypto) | **Paper-trade connectors** (e.g. `binance_paper_trade`) on live data [S35] | n/a | Dashboard / Condor (AI harness) [S35] | Apache-2.0 | 21,418★. v2.18.0 on 2026-11-18 |
| **smartapi-javascript** (official) | Angel SmartAPI Node SDK | JavaScript | Angel | None | None | None | No licence file detected by GitHub API | 28★. npm 1.0.27 on 2024-09-26. **Last commit 2024-09-27 (stale)**. 5,357 downloads/30 d [S36] |
| **smartapi-python** (official) | Angel SmartAPI Python SDK | Python | Angel | None | None | None | No licence file detected | 179★. PyPI 1.5.5 on 2025-02-07. Last commit 2025-05-27 (stale) [S36] |
| **nsekit** (npm) | "CCXT-like" unified Indian broker abstraction plus paper broker plus mock broker | TypeScript (mock runs on **Bun**) | Angel One (TOTP, WS 2.0), Zerodha, Shoonya, Flattrade, Groww, Upstox, Fyers, AliceBlue, Dhan, 5paisa [S38] | `PaperBroker` + `paper-fill-engine`. **`mock-broker/`** mimics each broker's HTTP+WS protocol with scenarios `reject-then-fill`, `flash-crash`, `widening-spread`, `opening-bell` [S38] | Market-protection logic found in its Zerodha, Upstox and Fyers mappers, not Angel [S38] | Mock request log, control panel | MIT (npm metadata) | 0.3.34 on 2026-11-27. 2,810 downloads/30 d. **The GitHub repo it names returns 404, so provenance is UNVERIFIED** |
| Other community Angel clients | e.g. `smartapi-typescript` (npm, 2025-04, 81 downloads/month), Rust `dtcm-angel` (2023), C# `AngelOne.SmartApi` (2024) | — | Angel | — | — | — | MIT / various | All low activity [S36][S42] |

### 2.2 OpenAlgo in detail (the one directly comparable system)

- **Shape.** OpenAlgo is a Flask app with five SQLite databases (main, logs, latency, health, sandbox) [S20]. Broker plugins sit in `broker/<name>/{api,mapping,streaming,database}`. Angel's plugin has `api/order_api.py`, `mapping/transform_data.py`, `streaming/smartWebSocketV2.py`, `api/gtt_api.py` and others [S21].
- **Market-order rule** [S23][S24]:
  - **Central module.** `utils/mpp_slab.py` holds the slabs. For EQ/FUT the protection is 2% below ₹100, 1% from ₹100 to ₹500, and 0.5% above ₹500. Options use wider slabs. `calculate_protected_price()` adds the protection for a BUY, subtracts it for a SELL, then rounds to the tick size.
  - **Broker classification.** The `order-type-emulation.md` guide sorts each broker into one of four cases: native support, no MARKET, no SL-M, or server-side MPP conversion. It warns that a broker's own conversion of SL-M can put the limit on the wrong side of the trigger, which makes the stop fill instantly or get rejected.
  - **SL-M emulation ("Pattern B").** SL-M is emulated as a stop-limit:
    - SELL limit strictly below the trigger, BUY limit strictly above it.
    - Floor (SELL) or ceil (BUY) to the tick.
    - At least one full tick past the trigger.
    - Fail closed on a missing or NaN tick size.
  - **Angel today.** OpenAlgo's Angel regular-order mapping still sends MARKET as MARKET, i.e. it treats Angel as converting server-side [S22]. **This conflicts with Angel's FAQ ("strictly prohibited") [S7].** A search snippet from SmartAPI docs says "All the market orders will be converted into limit orders by AngelOne as per the MPP limits" (**UNVERIFIED**, snippet only). The broker agent should settle this with a live or UAT order.
- **Ambiguous-response recovery (Angel)** [S22][S25]:
  - Each order carries `ordertag = "oa" + 16 hex`.
  - If the response is neither a clear success nor a clear rejection, OpenAlgo fetches the order book. It matches on the tag plus symbol, token, exchange, side and quantity.
  - If nothing matches, it returns `status: "unknown"` and advises checking before retrying.
  - It **never resends the POST**.
- **Webhook pipeline** (`services/strategy_module/webhook.py`) [S26]:
  - **Stage order:** token → locked → IP allowlist → payload ≤ 16 KB and is JSON → action → mode → live-enabled gate → dedupe (60 s) → cooling-off (30 s) → engine.
  - **Token handling:** the token is stored only as a SHA-256 digest. Unknown and malformed tokens get byte-identical 404s, so an attacker cannot tell which tokens exist. Each stage writes an audit row.
  - **Design rationale stated in the file:** TradingView retries alerts, so the same signal must not place a second order. Paired alerts can oscillate between start and stop.
- **Analyzer / sandbox** [S25][S27]:
  - It is app-wide and single-user.
  - It fills MARKET orders at ask for a BUY and at bid for a SELL. LIMIT orders fill at the limit when LTP crosses it. SL-M orders trigger on LTP and then fill at bid or ask.
  - It uses a WebSocket engine and treats data older than 30 s as stale. It falls back to polling every 5 s.
  - It runs MIS square-off at 15:15 IST, processes T+1 holdings, and (from 2.0.3.6) charges brokerage plus statutory fees on sandbox fills.
  - Its own docs warn: "Works in analyzer, fails live — Analyzer never calls broker code — it proves nothing here."
- **Latency monitor** [S27]:
  - Stages are T0 request received → validation → broker RTT → response processing → T4. Both `overhead_ms` and `total_ms` are recorded.
  - It reports per endpoint group, with orders as the default.
  - Targets: p50 < 100 ms, p99 < 200 ms. It alerts above 500 ms or on a timeout.
  - The per-broker table in that doc (e.g. "angel avg 85 ms, P95 160 ms") is illustrative with no stated measurement source. **Do not cite it as data.**
- **Other relevant pieces:**
  - **Action Center / semi-auto mode:** every order waits for manual approval, and the analyzer toggle API is blocked in that mode [S20][S25].
  - **Smart-order guard:** a per-symbol lock plus a generation-checked position cache, so concurrent orders never compute against a stale position [S43].
  - **Broker postbacks:** postbacks from Dhan, Fyers, Upstox, Angel and AliceBlue are refused unless the sender can be proven. Order updates come only from the authenticated order feed [S30].

### 2.3 NautilusTrader ideas relevant to our 1-minute replay

- **Bar execution** [S31]:
  - Each bar is split into four synthetic L1 updates: O, H, L, C.
  - With `bar_adaptive_high_low_ordering=True`, the engine visits the extreme nearest the open first. This is described as a "deterministic heuristic, not a reconstruction", and the docs note it matters exactly when a stop and a target lie inside the same bar.
  - Bars must be stamped at the bar *close* to avoid look-ahead.
  - Orders submitted from `on_bar` see only the next bar.
- **Fill models** [S31]: `BestPriceFillModel`, `OneTickSlippageFillModel`, `ProbabilisticFillModel` (with `prob_slippage`), tiered and volume-sensitive models, and others.
- **Latency model:** `StaticLatencyModel` sets base, insert, update and cancel delays [S31].
- **Reconciliation:** at startup, cached state is aligned with venue reports. Continuous checks then cover in-flight orders, open orders and positions [S31].

### 2.4 Borrow / adopt / ignore

Legend: **BORROW** means copy the idea or port the logic into our TypeScript. **ADOPT** means take a dependency. **IGNORE** means skip it. File references are to the upstream repos as of 2026-11-28.

| # | Item | Verdict | Where (upstream) | Where (BasTrade) | Why |
|---|---|---|---|---|---|
| B1 | **`ordertag` on every Angel order plus order-book reconciliation on an ambiguous response; never retry the POST** | **BORROW — highest priority** | `marketcalls/openalgo: broker/angel/api/order_api.py` (around L191–305) | `src/broker/angel.ts` `place()`, `src/execution/orderManager.ts` | Today a lost or garbled response risks a duplicate or an orphaned order. Derive the tag from our idempotency key (`symbol+action+barTime` hash, within Angel's tag-length limit, **UNVERIFIED**) so the tag ties back to the signal |
| B2 | **MPP-slab protected LIMIT entry instead of MARKET** (EQ: 2% / 1% / 0.5% by price band; tick rounding) | **BORROW** (pending the broker agent's confirmation of Angel behaviour) | `utils/mpp_slab.py` | `placeMarketBuy` / `placeMarketSell` in `src/broker/angel.ts`; `src/broker/paper.ts` fill rule | Complies with "Market orders not permitted" [S2][S7]. Paper and backtest must apply the same rule so results stay comparable |
| B3 | **SL-M → protected SL-limit emulation ("Pattern B")**: limit beyond the trigger, floor/ceil to the tick, at least one tick past, fail closed on a bad tick size | **BORROW if** Angel rejects or mangles `STOPLOSS_MARKET` for algos | `.claude/skills/broker-integration/references/order-type-emulation.md`; `broker/dhan/` (issue #1647) | `placeStopLoss` in `src/broker/angel.ts` | Our OCO exit relies on `STOPLOSS_MARKET`. If Angel's MPP rewrites it, stops could fill instantly or be rejected |
| B4 | **Ordered webhook validation pipeline with audit row per rejection**; 60 s dedupe; 16 KB cap; uniform 404s for bad tokens; optional TradingView source-IP allowlist | **BORROW** | `services/strategy_module/webhook.py` | `src/server/` webhook handler | We already have an idempotency key. Add the explicit stage order, a body cap, per-stage reason codes (feed `metrics.incWebhook(reason)`) and a constant-time secret compare |
| B5 | **Latency stage breakdown** (receive → validate → decide → broker RTT → ack) with p50/p95/p99 | **BORROW** | `docs/design/25-latency-monitor/README.md`, `database/latency_db.py` | `src/observability/metrics.ts` (counters only today) | Gives the latency NFR (non-functional requirement) a measured number. Keep it in memory or async so the hot path is not blocked |
| B6 | **Paper fills at bid/ask (not LTP), stale-feed guard (30 s), charges on paper fills** | **BORROW** | `sandbox/execution_engine.py`, `sandbox/websocket_execution_engine.py`, `sandbox/charges.py` | `src/broker/paper.ts`, `src/backtest/costs.ts` | Our paper fills at LTP ± a tick offset. Bid/ask is closer to reality, and a stale feed should block fills instead of using old prices |
| B7 | **Adaptive high/low intrabar ordering** as a second tie-break mode alongside our pessimistic "SL first" | **BORROW** | NautilusTrader `docs/concepts/backtesting/bar-execution.md` | `walkToExit()` in `src/backtest/replay.ts` | Report both pessimistic and adaptive results, plus a count of same-bar straddles. Per the standing rule, the trader-facing doc must state which mode was used |
| B8 | **Latency and slippage models in replay** (static entry delay; one-tick slippage) | **BORROW** | NautilusTrader `StaticLatencyModel`, `OneTickSlippageFillModel` | `src/backtest/replay.ts` | Makes "system vs strategy" gaps explainable |
| B9 | **Mock-broker scenarios** (reject-then-fill, flash-crash, widening spread, opening bell) driven by a control endpoint | **BORROW the idea**; review the code before reuse | `nsekit` npm tarball `mock-broker/scenarios/*.json`, `mock-broker/src/brokers/angelone` | `src/broker/mock.ts` and the e2e mock SmartAPI server required by CLAUDE.md | Same runtime (Bun) and same broker. Provenance is **UNVERIFIED** (GitHub 404), so read it rather than vendor it |
| B10 | **Startup and continuous reconciliation invariants** | BORROW concepts | NautilusTrader `docs/concepts/execution/reconciliation.md`; OpenAlgo `services/strategy_module/ack_reconciliation.py` | `src/execution/reconciler.ts` | We already have a reconciler. Use these as a checklist (in-flight orders, orphan broker orders, fill corrections) |
| B11 | **Refuse unauthenticated broker postbacks**; trust only the authenticated order feed | BORROW (as policy) | OpenAlgo CHANGELOG 2.0.3.4 | `src/broker/orderUpdates.ts` | Only matters if we ever expose a postback URL |
| B12 | **Semi-auto "approve each order" mode** | IGNORE for v1; note it as a possible kill-switch posture | OpenAlgo Action Center | — | We are fully automatic by design. Our dashboard halt already covers emergencies |
| A1 | **Adopt OpenAlgo as the runtime** (run it as our bridge) | **IGNORE** | — | — | It would replace our pure engine and risk rules. It is Python/Flask and AGPL-3.0. Its Angel MARKET handling is unresolved |
| A2 | **OpenAlgo as a parity oracle** (run its Analyzer on the same signals for comparison) | Optional, low priority | — | — | Only useful if our paper results look suspicious |
| A3 | **Official `smartapi-javascript`** | **IGNORE** (keep our lean `fetch` client) | — | `src/broker/smartApiRest.ts` | Stale since Sep 2024 [S36] |
| A4 | **`nsekit` as a dependency** | IGNORE for now | — | — | Unverified provenance, a single maintainer and a young project (Feb 2026) |
| A5 | NautilusTrader / Lean / Backtrader / vectorbt / Jesse / Freqtrade / Hummingbot as runtimes | **IGNORE** | — | — | No Angel adapter. Most are crypto-first. Backtrader is stale. vectorbt's Commons Clause is fine for personal research only |
| A6 | Freqtrade-style Telegram control | IGNORE for now (possible later) | Freqtrade docs | — | Nice to have, but a remote control channel is extra attack surface |

---

## Sources

Fetch dates are all 2026-11-28 unless noted. **PRIMARY** means a regulator, exchange, broker, vendor or repository speaking for itself. **SECONDARY** means a third party. **STALE** means the source was published before 2026.

| # | Source | URL | Date | Type |
|---|---|---|---|---|
| S1 | NSE circular NSE/INVG/67858, Implementation Standards (Annexure) | https://nsearchives.nseindia.com/content/circulars/INVG67858.pdf | 2025-05-05 (STALE, still in force) | PRIMARY |
| S2 | NSE FAQ, Safer participation of Retail investors in Algorithmic trading | https://nsearchives.nseindia.com/web/sites/default/files/inline-files/FAQ_Retail_Algo_03112025_NSE.pdf | 2025-11-03 (STALE, still in force) | PRIMARY |
| S3 | NSE circular NSE/INSP/77559, Tech-savvy Retail Investors | https://nsearchives.nseindia.in/content/circulars/INSP77559.pdf | 2026-11-20 | PRIMARY |
| S4 | NSE, Empanelled Algo Providers (page and xlsx "updated 19/11/2026") | https://www.nseindia.in/static/trade/empanelled-algo-providers-exchange ; https://nsearchives.nseindia.in//web/mediaattachment/2026-11/ap_vendors__20261119161549.xlsx | 2026-11-19 | PRIMARY |
| S5 | Tradetron blog, "SEBI's Algo-ID Mandate Is Now Live" (timeline) | https://tradetron.tech/blog/sebis-algo-id-mandate-is-now-live-what-retail-traders-need-to-do | 2026 (undated; mentions FY25 study) | SECONDARY (vendor) |
| S6 | Quantiply docs, "Regulations – A Brief Overview" | https://quantiply.tech/documentation/sebi-regulations-on-algo-trading-2026/regulations-an-introduction/ | 2026 | PRIMARY (vendor) |
| S7 | Angel One, "What's Changing in Angel One's SmartAPI Access from April 1, 2026" | https://www.angelone.in/news/market-updates/what-s-changing-in-angel-one-s-smartapi-access-from-april-1-2026 | published 2026-02-25, updated 2026-03-13 | PRIMARY (broker) |
| S8 | Quantiply docs, AngelOne broker setup (Signals and forward testing unavailable) | https://quantiply.tech/documentation/broker-setup/angel-one/ | 2026 (asset dated 05-05-2026) | PRIMARY (vendor) |
| S9 | Quantiply docs, "Brokers supported 1st April 2026 onwards" (+ Groww notice in SERP) | https://quantiply.tech/documentation/sebi-regulations-on-algo-trading-2026/brokers-supported-1st-april-onwards/ | 2026 | PRIMARY (vendor) |
| S10 | Tradetron blog, "Is TradingView Auto Trading Legal in India? (2026 Rules)" | https://tradetron.tech/blog/is-tradingview-auto-trading-legal-in-india | 2026-10-20 ("rules as of October 2026") | SECONDARY (vendor) |
| S11 | Tradetron pricing | https://tradetron.tech/pages/pricing | 2026-11-28 | PRIMARY (vendor) |
| S12 | Streak discontinuation notice | https://www.streak.tech/notice | 2026-11-19 | PRIMARY |
| S13 | Marketcalls, "Zerodha Streak Shutdown: Is an In-House Algo Platform Next?" | https://www.marketcalls.in/fintech/zerodha-streak-shutdown.html | 2026-11-28 | SECONDARY (AI-written, editor-reviewed per byline) |
| S14 | Dhan support, TradingView webhooks | https://dhan.co/support/platforms/dhanhq-api/how-can-i-connect-tradingview-with-dhan-using-webhooks-and-automate-trades-based-on-my-strategy/ | fetched 2026-11-28 (undated) | PRIMARY (broker) |
| S15 | Jayadev Rana, "Dhan API + TradingView: Webhook Automation Setup (2026)" | https://jayadevrana.com/dhan-api-tradingview-webhook-automation-2026/ | 2026-07-24 | SECONDARY |
| S16 | Multibagg, "Algorithmic Trading Leads NSE Cash Turnover, Holds 69% Derivatives" (cites an RHP) | https://www.multibagg.ai/market-pulse/articles/ipo/algorithmic-trading-nse-turnover-leads-rhp-cmueathcw001wdgqthkcyv2ga | 2026 (Q1FY26 data) | SECONDARY |
| S17 | SERP results for "static IP for <broker>" vendors (₹100–200/mo) | (Bright Data SERP, query "Tradetron virtual server static IP broker April 2026") | 2026-11-28 | SECONDARY (snippets only) |
| S18 | AlgoTest docs, Connecting Your TradingView Indicator | https://docs.algotest.in/signals/signal-connection/ | fetched 2026-11-28 (undated) | PRIMARY (vendor) |
| S19 | AlgoTest docs, Signals pricing; algotest.in/pricing (SERP) | https://docs.algotest.in/getting-started/pricing-breakdown/signals-pricing/ ; https://algotest.in/pricing | fetched 2026-11-28 | PRIMARY (vendor) |
| S20 | OpenAlgo README + repo metadata (`gh api repos/marketcalls/openalgo`) | https://github.com/marketcalls/openalgo | 2026-11-28 | PRIMARY |
| S21 | OpenAlgo repo tree (broker list, Angel plugin files) | https://github.com/marketcalls/openalgo/tree/main/broker | 2026-11-28 | PRIMARY |
| S22 | OpenAlgo `broker/angel/api/order_api.py`, `broker/angel/mapping/transform_data.py` | https://github.com/marketcalls/openalgo/blob/main/broker/angel/api/order_api.py | 2026-11-28 | PRIMARY |
| S23 | OpenAlgo `utils/mpp_slab.py` | https://github.com/marketcalls/openalgo/blob/main/utils/mpp_slab.py | 2026-11-28 | PRIMARY |
| S24 | OpenAlgo `.claude/skills/broker-integration/references/order-type-emulation.md`; Zerodha/Upstox `transform_data.py` (`market_protection`) | https://github.com/marketcalls/openalgo/blob/main/.claude/skills/broker-integration/references/order-type-emulation.md | 2026-11-28 | PRIMARY |
| S25 | OpenAlgo `docs/CHANGELOG.md` (2.0.2.7 Angel ordertag recovery; 2.0.3.6 sandbox charges) and `docs/userguide/15-analyzer-mode/README.md` | https://github.com/marketcalls/openalgo/blob/main/docs/CHANGELOG.md | 2026-11-26 | PRIMARY |
| S26 | OpenAlgo `services/strategy_module/webhook.py` | https://github.com/marketcalls/openalgo/blob/main/services/strategy_module/webhook.py | 2026-11-28 | PRIMARY |
| S27 | OpenAlgo `docs/design/07-sandbox/README.md`, `docs/prd/sandbox-execution-engine.md`, `docs/design/25-latency-monitor/README.md` | https://github.com/marketcalls/openalgo/tree/main/docs/design | 2026-11-28 | PRIMARY |
| S28 | OpenAlgo docs, Static IP | https://docs.openalgo.in/installation-guidelines/static-ip | "last updated 8 months ago" (around Mar 2026) | PRIMARY |
| S29 | OpenAlgo, Static IP & Server Hosting guide | https://openalgo.in/static-ip | fetched 2026-11-28 | PRIMARY |
| S30 | GitHub API repo/release/commit metadata for all listed projects (`gh api repos/<r>`, `/releases`, `/commits`) | https://api.github.com | 2026-11-28 | PRIMARY |
| S31 | NautilusTrader docs: `concepts/behavioral_models.md`, `backtesting/bar-execution.md`, `backtesting/fill-models.md`, `live.md`, `logging.md` | https://github.com/nautechsystems/nautilus_trader/tree/develop/docs/concepts | 2026-11-28 | PRIMARY |
| S32 | NautilusTrader `crates/adapters` listing | https://github.com/nautechsystems/nautilus_trader/tree/develop/crates/adapters | 2026-11-28 | PRIMARY |
| S33 | Lean `Brokerages/` directory listing | https://github.com/QuantConnect/Lean/tree/master/Brokerages | 2026-11-28 | PRIMARY |
| S34 | QuantConnect/Lean.Brokerages.Zerodha and Lean.Brokerages.Samco (commits Nov 2026) | https://github.com/QuantConnect/Lean.Brokerages.Zerodha ; https://github.com/QuantConnect/Lean.Brokerages.Samco | 2026-11-28 | PRIMARY |
| S35 | READMEs: freqtrade, hummingbot, jesse, backtrader, vectorbt (+ vectorbt LICENSE) | https://github.com/freqtrade/freqtrade etc. | 2026-11-28 | PRIMARY |
| S36 | npm registry / npm downloads API (`smartapi-javascript`, `smartapi-typescript`); PyPI JSON (`smartapi-python`) | https://registry.npmjs.org/smartapi-javascript ; https://pypi.org/pypi/smartapi-python/json | 2026-11-28 (package dates 2024-09-26 / 2025-02-07: STALE) | PRIMARY |
| S37 | pypistats, `openalgo` recent downloads | https://pypistats.org/api/packages/openalgo/recent | 2026-11-28 | PRIMARY |
| S38 | `nsekit` npm metadata, README and tarball contents (0.3.34); repo URL github.com/ilampirai/nsekit returns 404 | https://registry.npmjs.org/nsekit | 2026-11-27 | PRIMARY (package), provenance UNVERIFIED |
| S39 | PickMyTrade homepage | https://pickmytrade.com/ | fetched 2026-11-28 | PRIMARY (vendor) |
| S40 | SEBI adjudication order "in the matter of TradeTron and other…" (SERP snippet only; fetch failed DNS) | https://www.sebi.gov.in/sebi_data/attachdocs/mar-2026/ORDER_1774428858.pdf | 2026-03 | PRIMARY (unread, UNVERIFIED) |
| S41 | SEBI study, Profitability of Individual Traders in Equity Derivatives (SERP only; fetch failed DNS) | https://www.sebi.gov.in/sebi_data/attachdocs/aug-2026/1787233506209.pdf | 2026-08 | PRIMARY (unread, UNVERIFIED) |
| S42 | GitHub repo search, SmartAPI community clients (`gh search repos`) | https://github.com/search?q=smartapi | 2026-11-28 | PRIMARY (metadata) |
| S43 | OpenAlgo `utils/smart_order_guard.py` | https://github.com/marketcalls/openalgo/blob/main/utils/smart_order_guard.py | 2026-11-28 | PRIMARY |

### Gaps and caveats

- `sebi.gov.in` failed DNS resolution from this host on every attempt, so S40 and S41 are unread. SEBI's own circular text was not re-read here; S1–S3 quote it.
- **Angel's actual treatment of MARKET and STOPLOSS_MARKET orders from an algo is contested across sources** [S7] vs [S22] vs a SmartAPI docs snippet. It must be settled by the broker agent or a live test before implementing B2 and B3.
- No official figure exists for retail algo users or turnover. S16 is an industry-wide share relayed second-hand.
- Pricing for uTrade Algos, and the details of Dhan's and AlgoTest's handling of the market-order rule, were not verified.
