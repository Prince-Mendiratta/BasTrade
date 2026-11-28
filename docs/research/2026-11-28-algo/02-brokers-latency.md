# 02 — Broker comparison and latency for BasTrade

Research date: 2026-11-28. Researcher: background research agent (broker and latency batch).
Scope: research only. No code changed, nothing committed, no broker login, no order sent.
All web access went through the crawl4ai skill (Bright Data SERP plus the shared fetch core).
Source tags such as `[P12]` and `[S4]` point into §5: `P` means PRIMARY (the broker's own docs, exchange or regulator, TradingView, Microsoft), and `S` means SECONDARY. A claim with no tag is my own measurement (§B.1) or my own inference. Inferences are labelled as such.

---

## 1. Executive summary

- **Stay on Angel One SmartAPI.** No broker reviewed is clearly better for our workload: a few TradingView-driven cash-equity orders a day, well under 10 orders per second, unattended. Angel's API and market data are free [P6][S2]. Its login is scriptable (client code, MPIN and TOTP), the static IP is already registered, and it allows 9 orders per second [P9]. Switching would mean new adapter work and a new account for little gain.
- **Angel's real weaknesses.** It has no sandbox. Its intraday brokerage is the highest in the group (lower of ₹20 or 0.1%, minimum ₹5, against 0.03% at Zerodha, Dhan and Fyers) [P10][P16][P28][P39]. Its own staff say SmartAPI "is not meant for latency based trading" [S5]. Its own pages also contradict each other on market orders: see the next bullet.
- **Market orders differ by broker.** Every broker now blocks a true MARKET order from an API. They differ in what happens instead:
  - Angel says it converts market orders into limit orders within a market-price-protection band (about 0.5% for cash stocks) [P6][P8], but its April 2026 FAQ says market orders are "strictly prohibited" for algos [P7].
  - Kite and Upstox need an explicit `market_protection` value, and a value of 0 is rejected [P12][P14][P25].
  - Fyers converts both MARKET and SL-M orders to market-price-protection orders [P37][P38].
  - Shoonya and ICICI reject market orders outright [P42][P52].
  - **BasTrade still sends `MARKET` entries and `STOPLOSS_MARKET` stops to Angel** (`src/broker/angel.ts:4-5,118`).
  - **Recommendation:** send an explicit marketable LIMIT entry (LTP plus a buffer, rounded to the tick) and an SL-LIMIT stop, so behaviour is the same on every broker.
- **The Closing Auction Session moved Angel's square-off earlier.** From 3 Aug 2026:
  - Angel auto-squares equity MIS positions at **15:10**.
  - SmartAPI rejects order entry from 15:15 to 15:20.
  - Stop-loss orders on CAS-eligible stocks are not allowed from 15:15 to 15:40 [P6].
  - **BasTrade's default `tradingEnd` is 15:15** (`src/store/schema.sql:27`), five minutes after Angel's square-off. Check the live setting and move the end-of-day exit to about 15:00–15:05.
- **A second broker as a warm standby is worth it.** Splitting live trading across two brokers is not.
  - **My first choice is Dhan.** Its trading API is free and it has a sandbox [P32][S33]. It generates tokens from PIN and TOTP and can manage the static IP through its API [P31]. Its intraday brokerage is 0.03% and its auto square-off fee is ₹20 [P28]. Its order endpoint runs on AWS CloudFront, not Angel's own network and not Cloudflare (measured).
  - **The cost:** its Data API is ₹499 a month [P29].
  - **The alternative is Upstox.** Its live feed is free and it has an order sandbox and a TOTP token API [P21][P22][P23]. But its API sits behind Cloudflare, like Kite and Fyers (measured), and the 5 Dec 2025 Cloudflare outage took Zerodha, Angel's apps, Groww and Upstox down during market hours [P18][S8].
- **Zerodha Kite is the most transparent on reliability** (an itemised technical-glitch log [P18]) and the best documented, but it fits us badly:
  - Live data costs ₹500 a month (waived from Oct 2026 for clients with ₹2,000 or more in monthly brokerage [S2]).
  - It has no sandbox [P14].
  - Its staff say the exchange requires a manual login at least once a day and they "don't recommend automating login" [P19][S6].
- **The latency budget is dominated by TradingView.** From bar close to webhook arrival, the median is about 4.0 s, p95 9.9 s and p99 16 s (34,174 alerts, Jul–Aug 2026) [S1].
  - TradingView also waits for the first trade of the next bar before it closes a bar [P5].
  - Broker order APIs are reported at 75–500 ms (Kite) [S3] and up to about 1 s (Angel) [S4][S5].
  - Our own network hop from Pune to the broker is about 5 ms (measured).
  - Moving clouds or regions would gain single-digit milliseconds out of a budget of about 4–10 s.
- **Measured from this VM (Azure Central India, Pune):**
  - TCP connect to every Mumbai-hosted broker API took 4–7 ms.
  - A cold HTTPS request to Angel took about 31–37 ms; a request on a reused keep-alive connection took **7.5–9.6 ms**.
  - Angel keeps an idle connection open for at least 125 s (measured).
  - Exceptions: Dhan's REST edge (CloudFront in Chennai, about 15 ms); one of Angel's two order-update WebSocket IPs (Chennai, about 17–20 ms); Kotak's `mis`/`cis` hosts (Radware, about 90–110 ms).
- **TradingView facts that matter to us:**
  - Webhooks go only to ports 80 or 443, over IPv4. They come from 4 fixed IPs in AWS us-west-2 (Oregon) [P1] (location by geo-IP lookup).
  - TradingView cancels a request after **3 s** [P1][P2].
  - It **resends on any HTTP 5xx except 504, every 5 s, up to 3 times** [P3].
  - It presents a client certificate with `CN=webhook-server@tradingview.com` that the receiver can verify [P4].
  - **BasTrade answers 500 when placement fails** (`src/server/webhook.ts:328`), so TradingView resends 3 times. The idempotency key is inserted before placement, so the resends are harmless duplicates, but they add log noise.
- **The top latency and reliability actions, in priority order:**
  1. Fix the order types and the end-of-day time (above).
  2. Put a timeout on every broker REST call. Bun's `fetch` in `smartApiRest.ts` has none.
  3. Tag every order with `ordertag` (the idempotency hash) so a timed-out order can be reconciled.
  4. Keep the HTTPS connection to Angel warm, with a cheap authenticated GET every 30–60 s during market hours.
  5. Optionally, verify TradingView's client certificate in Caddy.
  6. Do **not** spend effort moving region, colocating or chasing HTTP/2.

---

## 2. Section A — Which broker is best for algo trading in India (late 2026)

### A.1 Comparison tables

Notes on reading them:
- "Free" means no API subscription fee.
- Statutory charges (STT, exchange fees, GST) are the same everywhere and are left out.
- Where a broker's pages disagree with each other, both values are shown and marked ⚠.
- All 9 brokers require a static IP for API orders from 1 Apr 2026. That is regulatory and not repeated in every row.

**Table A1: Cost and limits**

| Broker | API and data cost | Intraday equity brokerage | Order rate limit (API) | Other limits |
|---|---|---|---|---|
| **Angel One SmartAPI** | Free, data included [S2] | Lower of ₹20 or 0.1%, minimum ₹5 [P10] | 9/s across place, modify and cancel; 500/min; 1,000/hr [P6] | Order book 1/s; quote 10/s; candles 2/s [P6] |
| **Zerodha Kite Connect** | Personal plan free (no data); Connect ₹500/month per app, with live data and history [P14][P15]. Waived from Oct 2026 if monthly brokerage ≥ ₹2,000 [S2] | Lower of ₹20 or 0.03% [P16] | 10/s; 400/min; 5,000/day; 25 modifications per order [P11] | Quote 1/s; historical 3/s [P11] |
| **Upstox** | Free "standard" plan; "Upstox Plus" adds feed capacity and 30-level depth [P21] | Lower of ₹20 or 0.1% [P27] | 10/s; 500/min; 2,000 per 30 min for regular algos (50/s if SEBI-registered) [P21] | Standard APIs 50/s; 500 instruments per quote call [P21] |
| **Dhan (DhanHQ)** | Trading API free; Data API ₹499/month plus tax [P29][P32] | Lower of ₹20 or 0.03% [P28] | 10/s [P30]. ⚠ Older posts say 25/s, and 5,000 or 7,000/day [S17] | Non-trading 20/s; data 5/s; quote 1/s [P30] |
| **Fyers** | Free "Standard" plan; "Prime" is paid [P34] | Lower of ₹20 or 0.03% [P39]. ⚠ The same page also shows a "₹15 or 0.03%" plan [P39] | Transaction APIs 10/s; 200/min; 100,000/day [P34] | Data 5/s, 50/min, 5,000/day. **Blocked for the rest of the day after 3 per-minute breaches** [P34] |
| **ICICI Direct Breeze** | Free ("no additional cost", SERP snippet of ICICI's page) [S2] | Not verified | 10/s combined [P42] | **100 calls/min and 5,000/day overall** [P42] |
| **Kotak Neo Trade API** | "₹0 API charges"; "free of cost at present" [P43][S2] | ₹0 on the "TFP" plan for API orders [P43]; plan fee not verified | 10/s [P43][P44] | 10 snapshot requests/s [P43] |
| **5paisa Xstream** | Trading API ₹0 [P47] | Not verified | 10/s on the current site [P47]. ⚠ 25/s in a Mar 2025 staff post [S12] | Not verified |
| **Shoonya (Finvasia)** | Free "for eligible users"; eligibility not defined [S2] | Flat ₹5 per order on options [P53]; equity intraday rate not legible on the fetched page | About 10/s [P50] | Not verified |

**Table A2: Orders, static IP, testing and login**

| Broker | MARKET order via API (after Apr 2026) | Static IP handling | Sandbox or UAT | Unattended login |
|---|---|---|---|---|
| **Angel** | Docs say MARKET is converted to LIMIT within the protection band (about 0.5% for cash stocks) [P6][P8]. ⚠ The FAQ says "strictly prohibited" [P7]. No protection parameter is documented | Primary plus optional secondary; change at most once a calendar week; IPv4 only [P7][P9] | **None** (consistent with our earlier finding) | Client code, MPIN and TOTP through `generateSession`. Forced logout daily at midnight [P9]. OAuth was "coming soon" in Sep 2025 [P9] |
| **Kite** | Must send `market_protection` (> 0 up to 100, or −1 for automatic); 0 is rejected; applies to MARKET and SL-M [P12][P14] | Primary plus optional secondary; once per calendar week; IPv4 and IPv6; per developer account [P14] | **None** [P14] | Browser login with TOTP; token valid one trading day [P14]. Staff: the exchange requires a manual login once a day [P19][S6] |
| **Upstox** | `market_protection` −1 (automatic, default), 1–25, or 0 (rejected) [P24][P25] | Required for orders [S2]; secondary not verified (the static-IP doc URL returned 404) | **Yes**: place, modify and cancel order APIs; token valid 30 days; one sandbox app per user [P22][P23] | OAuth 2.0, plus a "Get Token via TOTP" endpoint rate-limited to 1/s [P21] |
| **Dhan** | SDK examples still use `MARKET` [P31]; conversion policy not confirmed (docs site not fetchable) | Set, modify and read the primary IP through the API [P31]; secondary not verified | **Yes**: `sandbox.dhan.co`, no Dhan account needed [P32][S33] | PIN and TOTP token generation (`generate_token`) [P31] |
| **Fyers** | MARKET and SL-M converted to protection orders (staff, Apr 2026) [P37][P38] | One app, one IP [P37] | Not found | OAuth; token expires daily at 06:30 [P36] |
| **ICICI Breeze** | **Not permitted**: place, modify and square-off must be limit or stop-loss [P42] | Primary or secondary; once a week [P42] | `uatapi.icicidirect.com` used in some doc examples [P42]; scope not verified | Not verified |
| **Kotak Neo** | Not verified ("Limit, Stop-loss or AMO" in the IP setup copy) [P43] | Primary plus secondary; once every 7 days; IPv4 now, IPv6 "coming soon"; a new session is needed after a change [P44] | Not found | TOTP plus MPIN [P45] |
| **5paisa** | Not verified | Order APIs only [S13] | Not found | Not verified |
| **Shoonya** | **MKT rejected**; LMT and SL-LMT only; no CO or BO [P52] | Primary plus backup; IPv4 or IPv6; whitelisting is needed **for all requests, including login** [P50] | Not found | OAuth flow (a Selenium helper exists for Python) [P50] |

**Table A3: Data, SDKs, latency, reliability and square-off**

| Broker | WebSocket feed | Historical data | SDK and community size (30-day PyPI downloads, Oct 2026 [S2]) | Measured TCP connect from our VM | Documented or reported latency | Reliability, 2025–26 | Auto square-off |
|---|---|---|---|---|---|---|---|
| **Angel** | Binary; LTP, Quote or SnapQuote (best 5); 1,000 tokens per session; 3 connections per client [P6]. Tick-by-tick not documented | 1-min candles, 30 days per request; daily, 2,000 days [P6] | `smartapi-python` 83,500; JS client used by us | REST 5.1 ms; feed 4.9 ms; order-update feed 5–20 ms (one IP in Chennai) | Users report about 1 s (forum, 2024, stale) [S4][S5]; staff: "not meant for latency based trading" [S5] | Cloudflare outage of 5 Dec 2025 hit its apps [S8]; forum reports 504s (Aug 2026) and "Too many requests" (Sep 2026) [S7] | 15:10 for MIS from 3 Aug 2026 [P6]; fee "same as brokerage, no additional penalty" [P10] |
| **Kite** | 3,000 instruments per connection; 3 connections; 5-level depth [P13]. Snapshot, not tick-by-tick (staff: "only level-2 data", stale) [S16] | Included in the ₹500 plan [P14] | `kiteconnect` 246,433 (largest) | REST 5.3 ms (Cloudflare); WS 5.3 ms (AWS Mumbai) | 75–500 ms, peak times included (user, Oct 2025) [S3]; older reports of 4–15 s at open [S11] | 7 itemised incidents Mar 2025–Jul 2026, including the Cloudflare one (14:26–14:42 on 5 Dec 2025) and margins and positions on 3 Feb 2026 (09:15–09:42) [P18] | CAS stocks 15:12; non-CAS 15:25; ₹50 + GST [P17] |
| **Upstox** | Protobuf; 2 connections (5 on Plus); LTPC 5,000, Full 2,000 keys; first packet is a snapshot, then live updates [P26] | Minute candles from Jan 2022; daily from Jan 2000 [P21] | `upstox-python-sdk` 40,250 | REST 5.2 ms (Cloudflare) | Response includes `metadata.latency` (example value 30 ms) [P24] | Cloudflare outages [S8]; a 2022 hardware-failure outage (stale) [S14] | Time not verified; fee ⚠ ₹50 + GST and ₹75 + GST on the same page [P27] |
| **Dhan** | Ticker, Quote and Full modes; 20-level and 200-level depth [P31] | Intraday and daily; about 5-year intraday history in the Data API [S2] | `dhanhq` 72,173 | REST 14.6 ms (CloudFront Chennai edge); feed 5.6 ms (AWS Mumbai) | Claims average order latency < 50 ms [P32]; one user reports 300–400 ms feed latency [S9] | Public exchange-connectivity status page [S15]; no major API outage found | Time not verified; fee ₹20 + GST [P28] |
| **Fyers** | Data socket: **100 symbols on Standard**, 5,000 on Prime; TBT 50-level depth, 1 symbol on Standard [P34][P35] | Intraday 1 year and daily 5 years on Standard [P34] | `fyers-apiv3` 80,272 | REST 5.2 ms (Cloudflare) | TBT depth reportedly flushed about every 300 ms [S10] | Status pages exist [S15]; nothing major found | CAS stocks 15:05; non-CAS 15:20 [P41]; ₹50 + GST [P40] |
| **ICICI Breeze** | OHLCV stream up to 2,000 scripts; 1-second candles [P42] | Yes, v2 endpoint [P42] | `breeze-connect` 19,877 | 6.1 ms (AWS Mumbai) | Not found | Not found | Not verified |
| **Kotak Neo** | HS feed deprecated on 15 Sep 2026 and replaced [S18] | **"Unavailable at the moment"** (Kotak support snippet) [P46] | `kotakneoapi` 10,843 | `mis`/`cis` hosts about 90–110 ms (Radware); their roles not verified | Claims < 50 ms [P43] | Users call login during volatility "downright horrible" [S19] | Not verified |
| **5paisa** | 3,000 symbols per socket (snippet) [P47] | Yes [S12] | `py5paisa` 7,421 | 4.1 ms (Akamai) | "150 ms average" (snippet) [P47] | Not found | Not verified |
| **Shoonya** | Not verified | Yes (docs menu) [P52] | `NorenRestApiPy` 11,284 (shared with other Noren brokers) | 6.1 ms (AWS Mumbai) | Not found | Users report data-centre outages and intermittent 502s [S20] | Not verified |

### A.2 Contradictions and things not verified

- **Angel and market orders.** The SmartAPI order docs say market orders are converted into limit orders under the protection band [P6][P8]. The April 2026 FAQ says market orders are "strictly prohibited for algorithmic trading" [P7]. BasTrade runs live with `MARKET`, so the conversion behaviour is what we actually see today. Treat the FAQ as a warning that this could tighten without notice.
- **Shoonya's Algo ID page** says every personal script needs a registered, empanelled Algo ID [P51]. Under the NSE framework, as summarised by Angel, Upstox and OpenAlgo, algos below 10 orders per second use a generic exchange ID [P7][P21][S2]. I have not resolved this. It matters only if we pick Shoonya.
- **Dhan's rate limits.** The current support page says 10 orders per second [P30]. Older Dhan material says 25 per second and 5,000 or 7,000 per day [S17]. The docs site (`docs.dhanhq.co`) served its home page for every path to our fetcher, so the authoritative page was not read.
- **Upstox auto square-off fee:** both ₹50 and ₹75 appear on its own charges page [P27].
- **Kite FAQ** says static IP has been required "from 1 April 2025" [P14]. That looks like a typo for 2026, given every other source.
- **Kite forum threads** are often undated in the fetched text. The TOTP and manual-login statements come from a 2022-era thread [P19], so they are dated, but no later reversal was found.

### A.3 Recommendation for BasTrade

Our profile: a few orders a day; TradingView-driven; NSE cash equity; long, plus intraday short (MIS); fully unattended; needs reliability and a good testing story.

1. **Do not switch away from Angel now.**
   - On cost, Angel is the cheapest choice that includes data: free API, free live and historical data [S2]. Zerodha costs ₹500 a month unless we generate ₹2,000 or more in monthly brokerage [S2]. Dhan's data costs ₹499 a month [P29].
   - On automation, Angel's login is scriptable [P9]. Kite's is not, by policy [P19][S6]. Shoonya's is an OAuth browser flow [P50].
   - On latency, Angel's network path from our VM is as fast as anyone's (5 ms). The broker's internal processing (100 ms to 1 s by user reports) is small next to TradingView's 4–10 s [S1].
   - On brokerage, Angel's 0.1% (capped at ₹20) is about ₹6–14 per order more than a 0.03% broker on a ₹10,000–20,000 order, and the same at ₹20 once an order exceeds ₹20,000. At a handful of orders a day that is a real but small cost. **This is a business decision for the trader**, not an engineering one.
2. **Testing story without a sandbox.** BasTrade already has a paper broker and a mock-server e2e harness (per CLAUDE.md). That covers what a broker sandbox would add for our flow. A broker sandbox (Upstox or Dhan) is mainly useful to check a *second* adapter's payloads.
3. **Add a second broker as a warm standby later, not now.** Do it after the order-type and end-of-day fixes. Design it so that:
   - the second broker has its own account, its own API key and the **same static IP** (allowed: "Each broker independently whitelists IPs" [P14]);
   - it uses the same `Broker` port, and failover is **manual** from the dashboard, never automatic. Positions are broker-specific, so an automatic switch mid-position is dangerous (my inference);
   - it covers the realistic failures: Angel API outage, Angel feed outage, Angel session or key problems.

   **First choice: Dhan.** Reasons:
   - free trading API, a sandbox, PIN and TOTP login, and IP management through the API [P31][P32];
   - cheapest intraday brokerage (0.03%) and a ₹20 square-off fee [P28];
   - a different failure domain from Angel and from Cloudflare (CloudFront, measured).

   The cost is ₹499 a month for data if the standby must stand alone. **Alternative: Upstox**, which has free data, an order sandbox and a TOTP token API, but shares Cloudflare's failure domain (measured; [S8]).
4. **If the trader ever wants the most mature and best-documented broker**, Zerodha is it. Accept the daily manual login and the ₹500 a month first. With a 2026 regulatory push toward OAuth and 2FA for every login [S2], Angel's TOTP flow may eventually change too. That is a risk for all scripted-login brokers (my inference from [P9][S2]).

---

## 3. Section B — Minimal latency for retail algo trading in India

### B.1 Measurements from the BasTrade VM

**Method.**
- **Where and when:** from `20.219.30.202` (Azure Central India, Pune per ipinfo) on 2026-11-28 at about 21:50–22:15 IST, after market hours. Daytime load will be higher.
- **What was sent:** only unauthenticated `GET`s to public roots or to an order-book path with no credentials, which returns an auth-error JSON. No login, no order.
- **Tools:** `curl -4 -w` for DNS, TCP connect, TLS handshake and time-to-first-byte (9 runs per host), and a Bun 1.3.14 `fetch` script for cold against keep-alive timing (15 runs).
- **ICMP** is blocked, so `ping` gave no answer. `mtr -T -P 443` showed only the last hop, at 5.2 ms. Host locations are by ipinfo geo-IP and are approximate.

**Results (medians, ms):**

| Host (role) | Hosting (geo-IP) | TCP connect | TLS handshake | TTFB after TLS | Notes |
|---|---|---|---|---|---|
| `apiconnect.angelone.in` (Angel REST) | Angel's own network AS136166, Mumbai | **5.1** | 20.4 | 5.6 | HTTP/1.1, Kong gateway; API path keeps the connection open |
| `smartapisocket.angelone.in` (Angel LTP feed) | AS136166, Mumbai | 4.9 | 20.6 | 4.6 | |
| `tns.angelone.in` (Angel order-update feed) | AS136166, Mumbai **and Pallavaram, Chennai** | 16.9 (5.2–19.8) | 21.1 | 20.5 | DNS returns 2 IPs; the Chennai one adds about 13 ms per round trip |
| `api.kite.trade` (Kite REST) | Cloudflare | 5.3 | 20.4 | 12.2 | HTTP/2; the root page returned 429 after 5 hits, so I stopped |
| `ws.kite.trade` (Kite feed) | AWS ap-south-1, Mumbai | 5.3 | 26.4 | 5.6 | |
| `api.upstox.com` | Cloudflare | 5.2 | 21.3 | 13.9 | HTTP/2 |
| `api.dhan.co` (Dhan REST) | **AWS CloudFront, Chennai edge (`maa50`)** | **14.6** | 20.2 | 38.3 | Root returns 301 |
| `api-feed.dhan.co` (Dhan feed) | AWS ap-south-1 | 5.6 | 20.4 | 7.1 | |
| `api-t1.fyers.in` | Cloudflare | 5.2 | 21.6 | 13.1 | HTTP/2 |
| `breezeapi.icicidirect.com` | AWS ap-south-1 | 6.1 | 20.8 | 17.9 | |
| `mis.kotaksecurities.com` | Radware (AS48851) | **91.9** | 97.0 | 98.9 | `cis.` is similar (about 108 ms). Whether these are the live order hosts was not verified |
| `openapi.5paisa.com` | Akamai | 4.1 | 21.8 | 23.5 | Root returns 503; TTFB ranged 16–300 ms |
| `api.shoonya.com` | AWS ap-south-1 (NLB) | 6.1 | 20.7 | 5.6 | |
| `ec2.us-west-2.amazonaws.com` (TradingView sender region) | AWS Oregon | **202** | 407 | 203 | Pune to Oregon round trip, for comparison |

**Connection reuse (the number that matters on the order path):**

| Path | Cold (DNS + TCP + TLS + request) | Warm (reused connection) |
|---|---|---|
| Angel REST, `curl` keeping one connection for 3 requests | 31.8 ms | **7.4–7.5 ms** |
| Angel REST, Bun `fetch`, 15 requests | 34.3 ms | **9.1 ms** median (8.4–10.7) |
| Angel REST, Bun, reused after **5, 30, 65 and 125 s idle** | 37.2 ms | 9.4, 9.7, 9.6 and 8.6 ms, so the connection survives at least 125 s idle |
| Upstox REST, Bun | 91–115 ms | 12.5–13.7 ms, also survives 125 s idle |
| Shoonya REST, Bun | 132 ms | 5.0 ms |
| Fyers REST, Bun | 37.7 ms | 14.4 ms |

Reading the numbers:
- **Network distance is not our problem.** Pune to the Mumbai broker endpoints is a round trip of about 5 ms.
- **A cold TLS connection costs about 25–30 ms extra.** A warm, reused connection removes it.
- **Angel's API root (`/`) answers `Connection: close`, but its `/rest/...` paths keep the connection alive.** So health probes against the root mislead.
- **The TLS handshake is about 20 ms for every host.** That is roughly 1 round trip plus about 15 ms of crypto and certificate checking, probably on the client side (inference: it is the same for Cloudflare, AWS, Akamai and Angel).

### B.2 Where the servers are, and the cloud-region question

- **NSE's colocation data centre** is at its Exchange Plaza building in Bandra Kurla Complex, Mumbai; NSE planned to grow it to 4,000 racks (Sep 2024, stale but the location is stable) [S21]. Colocation is an institutional channel: 42.8% of cash turnover in FY27 to date [S2]. It is not open to a retail API client.
- **Broker API front doors**, measured: Angel runs its own network in Mumbai, with one order-update IP in Chennai. Kite, Upstox and Fyers REST sit behind Cloudflare. Kite's feed, Dhan's feed, ICICI and Shoonya are on AWS Mumbai. Dhan's REST is on a CloudFront edge that our DNS maps to Chennai.
- **Azure Central India against the alternatives:**
  - Microsoft's region-to-region table (P50, 30-day window, updated 2026-08-20) lists Central India ↔ Jio India West at 29 ms and Central India ↔ South India at 20 ms. It **does not list West India** (Mumbai) [P54]. These are Azure backbone numbers, not paths to a broker.
  - What matters is the measured 5 ms from Pune to the Mumbai brokers.
  - I found **no published round-trip numbers** from Azure West India, AWS ap-south-1 or GCP asia-south1 to the broker APIs.
  - Physics suggests AWS ap-south-1 would save about 4 ms per round trip for brokers hosted in AWS Mumbai (inference), and nothing for Cloudflare-fronted brokers, which terminate at a nearby edge anyway.
  - **Conclusion:** moving region is not worth it. It would also force a new static IP registration, limited to once a week [P7].
- **TradingView's webhook senders** are 4 IPs in AWS us-west-2, Oregon (geo-IP of the IPs listed in [P1]). Every webhook crosses about 200 ms of round trip to Pune.
  - If TradingView opens a fresh TLS connection per alert, which is not documented, delivery spends about 0.4–0.8 s on handshakes (inference from the measured 202 ms round trip).
  - A front proxy near Oregon (for example a Cloudflare-proxied hostname) could cut this, but it would put Cloudflare, a demonstrated single point of failure [P18][S8], in our critical path. **Not recommended for now.**

### B.3 TradingView webhook delivery (official and measured)

- **Rules** [P1][P2][P3][P4]:
  - Ports 80 and 443 only; no IPv6.
  - JSON bodies get `application/json`, anything else gets `text/plain`.
  - Webhooks need two-factor authentication on the TradingView account.
  - Requests are cancelled after 3 s.
  - On any 5xx except 504, TradingView resends after 5 s, at most 3 times (4 sends in total).
  - It presents a client certificate with `CN=webhook-server@tradingview.com`.
- **Bar-close behaviour** [P5]:
  - A "Once Per Bar Close" alert waits for the first trade of the next bar.
  - If there are no trades, the bar is force-closed 1 minute after its formal close, so a session-close alert fires a minute late.
- **Measured delay** [S1]: one 1-minute BTCUSDT chart, 34,174 alerts, 27 Jul–20 Aug 2026, receiver in Europe.
  - Bar close to receipt: median 4.03 s, p90 7.62 s, p95 9.88 s, p99 16.1 s, maximum 40.5 s.
  - 31.8% took more than 5 s.
  - About 27% slower during the US session.
  - The delay is mostly in TradingView's dispatch.
  - Caveat: it is a crypto symbol with a European receiver. Our path is NSE plus about 200 ms to Pune. Treat it as an estimate of the shape, not a number for us.

### B.4 Realistic alert-to-exchange totals

| Stage | Typical | Bad case | Source |
|---|---|---|---|
| Bar close → TradingView fires (engine) | about 1 s | 9–22 s | [S1][P5] |
| TradingView → our server (delivery, Oregon → Pune) | 1.5–3 s | 14–40 s | [S1]; plus about 0.2–0.8 s for the Pune hop (inference) |
| Our pipeline (parse, idempotency, decide, sqlite) | < 5 ms (inference; no blocking I/O except sync sqlite audit writes) | — | code read |
| Our server → broker REST (warm connection) | 7–15 ms | 35–130 ms cold | measured |
| Broker OMS, risk checks, exchange, acknowledgement | 75–500 ms (Kite) | 1 s (Angel users), 4–15 s at the open (Kite, stale) | [S3][S4][S5][S11] |
| **Total, bar close → exchange acknowledgement** | **about 4–5 s** | **10–40 s** | |

### B.5 What actually matters at our scale

- **What matters** (order of seconds, or correctness):
  - TradingView's 4–10 s delivery: design the strategy to tolerate it, using 5-minute or longer bars [S1].
  - Order-type rules: a rejected or silently converted order is worse than any latency.
  - Square-off and CAS timing.
  - Timeouts and reconciliation.
  - Never answering slower than 3 s to TradingView.
- **What helps a little** (tens of milliseconds):
  - a warm keep-alive connection to the broker;
  - the warm WebSocket LTP cache BasTrade already keeps;
  - order-update push rather than polling. Angel's order book is limited to 1 call per second [P6].
- **What is over-engineering for us** (single milliseconds or less):
  - moving region or cloud;
  - colocation-style tuning;
  - HTTP/2 (Angel's API is HTTP/1.1, measured);
  - custom DNS caching. DNS lookups measured 0.4–1 ms warm (from the systemd-resolved cache), with 9–18 ms on occasional cold lookups;
  - faster JSON parsing (payloads are under 1 KB);
  - placing orders over WebSocket instead of REST. No broker reviewed documents WebSocket order placement for retail (not found).

### B.6 Prioritised recommendations for BasTrade

1. **(Correctness, P0) Replace `MARKET` and `STOPLOSS_MARKET`** in `src/broker/angel.ts`:
   - entry: a marketable LIMIT at LTP × (1 + buffer) for buys (× (1 − buffer) for short entries), rounded to the tick, `duration: DAY`;
   - stop: `STOPLOSS_LIMIT` with a limit beyond the trigger;
   - the buffer is a trading decision for the trader (Angel's own band is about 0.5% [P8]).

   This makes behaviour broker-independent: Shoonya and ICICI reject MARKET; Kite and Upstox reject it without a protection value; Angel's FAQ says it is prohibited [P7][P12][P25][P42][P52]. **Who decides:** the trader, because CLAUDE.md locks "MARKET entry" as a v1 rule.
2. **(Correctness, P0) End-of-day timing after CAS.**
   - Move the MIS exit before **15:10** (Angel's auto square-off since 3 Aug 2026), for example 15:00–15:05.
   - Expect SmartAPI to reject order entry from 15:15 to 15:20.
   - Expect stop-loss orders on CAS-eligible stocks to be refused from 15:15 to 15:40 [P6].
   - Use the `is_cas_enabled` flag in the instrument master to tell CAS-eligible stocks apart [P6].
3. **(Reliability, P1) A timeout on every broker REST call.** Use `AbortSignal.timeout(…)`; about 3 s for orders is my suggestion. `smartApiRest.ts` passes no `signal` today.
   - **On a timeout, never blindly retry an order.** Reconcile through the order book or single-order status first.
   - Support that by sending `ordertag` (under 20 characters [P6]) derived from the idempotency key. The Angel payloads do not set it today.
4. **(Latency, P1) Keep the Angel HTTPS connection warm.** Send a cheap authenticated GET (for example `getProfile`, limited to 3/s [P6]) every 30–60 s during market hours. Measured gain: about 25 ms per order (from about 34 ms down to about 9 ms), and the connection survives at least 125 s idle.
5. **(Hygiene, P2) Webhook responses and TradingView retries.**
   - Return 5xx **only** when a TradingView resend is wanted [P3]. Today a failed placement returns 500, which triggers 3 resends that dedup as duplicates.
   - Keep the reply under 3 s. The handler currently awaits the broker call; if Angel stalls, TradingView logs a timeout. It does not resend after a timeout, because only 5xx triggers a resend [P2][P3].
   - Consider answering right after the decision is persisted and placing the order asynchronously.
6. **(Security, P2)** Caddy can request and verify TradingView's client certificate (`CN=webhook-server@tradingview.com`) [P4], and restrict `/webhook*` to the 4 source IPs [P1]. Both add to the shared secret.
7. **(Monitoring, P2)** Log `bar_time → received_at → broker_ack_at` for every alert, to build our own version of the [S1] distribution on NSE symbols. Use the order-update push rather than order-book polling (limited to 1/s [P6]). Prefer Angel's Mumbai order-update IP; one `tns` address is in Chennai (measured), though it is only about 13 ms away.
8. **(Don't)** Move region, add HTTP/2, add custom DNS caching or optimise JSON parsing. The gains are milliseconds against seconds.

Side note, outside scope: this VM's hostname is `prince-remote-dev`. If the trading daemon shares a box with development workloads, a runaway dev process is a bigger latency and reliability risk than anything above. That is my inference and was not investigated.

---

## 4. Open questions

1. Angel: is SL-M (`STOPLOSS_MARKET`) still accepted through SmartAPI after April 2026, and with what protection band? Fyers and Kite say SL-M is converted or needs protection [P12][P38]; Angel's docs are silent. Check on the live account in a controlled, small test (the trader's call).
2. Angel's auto square-off fee: the charges page says "same as brokerage, no additional penalty" [P10]; older Angel material says ₹20 plus GST. Which is current?
3. Does TradingView reuse TLS connections to a webhook receiver? This decides whether the Oregon → Pune handshake (about 0.4–0.8 s) is paid on every alert. Measure it from Caddy's access logs (TLS resumption and connection IDs).
4. Dhan: the authoritative rate limits, MARKET handling and secondary-IP support (`docs.dhanhq.co` could not be read by the fetcher).
5. Upstox: secondary static IP support and the auto square-off time and fee.
6. Kotak Neo: the actual order host and its latency (the measured hosts are 90–110 ms through Radware), and whether historical data is back.
7. Shoonya: whether the "Algo ID for every personal script" requirement is real [P51].
8. Whether `tradingEnd` in the live database is still 15:15.
9. Reddit threads (r/IndiaAlgoTrading and others) were blocked (HTTP 403). Sentiment from them is based on SERP snippets only.

---

## 5. Sources

Fetched or searched on 2026-11-28 unless noted. "Page date" is the date stated on the page, where there was one.

**PRIMARY**

- [P1] TradingView — How to configure webhook alerts (IPs, ports, 3 s, IPv6, 2FA). https://www.tradingview.com/support/solutions/43000529348 (redirects to `…-how-to-configure-webhook-alerts/`). No page date.
- [P2] TradingView — What do errors mean when sending webhooks. https://www.tradingview.com/support/solutions/43000776894-what-do-errors-mean-when-sending-webhooks/
- [P3] TradingView — Webhook resubmission (5xx except 504: resend after 5 s, up to 3 times). https://www.tradingview.com/support/solutions/43000735201-webhook-resubmission/
- [P4] TradingView — Webhook authentication (client certificate). https://www.tradingview.com/support/solutions/43000680459-webhook-authentication/
- [P5] TradingView — Delays in OncePerBarClose alerts. https://in.tradingview.com/support/solutions/43000773948-delays-in-onceperbarclose-alerts/
- [P6] Angel One SmartAPI documentation (orders, MPP note, rate limits, WebSocket v2, historical limits, CAS section). https://smartapi.angelone.in/docs/RateLimit. Page © 2026–2027; CAS effective 3 Aug 2026.
- [P7] Angel One — "What's Changing in Angel One's SmartAPI Access from April 1, 2026". https://www.angelone.in/news/market-updates/what-s-changing-in-angel-one-s-smartapi-access-from-april-1-2026. Published 25 Feb 2026, updated 13 Mar 2026.
- [P8] Angel One — Market Price Protection (MPP) on Angel One. https://www.angelone.in/news/product-updates/market-price-protection-mpp-on-angel-one-safeguarding-your-orders. Updated 18 Jun 2026.
- [P9] SmartAPI forum, admin post — "Static IP based API keys now live". https://smartapi.angelone.in/smartapi/forum/topic/5352/static-ip-based-api-keys-now-live-old-flow-still-supported-temporarily. 26–29 Sep 2025 (predates 2026).
- [P10] Angel One — Brokerage charges and transaction charges. https://www.angelone.in/exchange-transaction-charges
- [P11] Kite Connect docs — Exceptions and rate limits. https://kite.trade/docs/connect/v3/exceptions/. Footer © 2015–2025, may predate 2026.
- [P12] Kite Connect docs — Orders (`market_protection`, autoslice). https://kite.trade/docs/connect/v3/orders/
- [P13] Kite Connect docs — WebSocket streaming. https://kite.trade/docs/connect/v3/websocket/
- [P14] Zerodha — Kite Connect API FAQs (sandbox, static IP, OPS, market orders). https://support.zerodha.com/category/trading-and-markets/general-kite/kite-api/articles/kite-connect-api-faqs
- [P15] Zerodha — Kite Connect product and pricing page. https://zerodha.com/products/api/ (from https://kite.trade/)
- [P16] Zerodha — Charges. https://zerodha.com/charges
- [P17] Zerodha — Auto square-off timings. https://support.zerodha.com/category/trading-and-markets/trading-faqs/market-sessions/articles/intraday-auto-square-off-timings
- [P18] Zerodha — Technical-glitch disclosures. https://zerodha.com/marketintel/disclosures/. Entries to 6 Jul 2026.
- [P19] Kite forum — "Mandatory TOTP for all Kite Connect apps" (Zerodha staff replies). https://kite.trade/forum/discussion/10391/mandatory-totp-for-all-kite-connect-apps. About 2022, stale.
- [P20] Kite forum — "market-protection for Market orders" (staff reply). https://kite.trade/forum/discussion/16013/market-protection-for-market-orders. Dated "May 8"; year not shown, probably 2026.
- [P21] Upstox — Rate limits (orders, standard APIs, feed limits, TOTP login limit). https://upstox.com/developer/api-documentation/rate-limiting
- [P22] Upstox — Sandbox. https://upstox.com/developer/api-documentation/sandbox
- [P23] Upstox — API overview (the sandbox supports place, modify and cancel). https://upstox.com/developer/api-documentation/api-overview/
- [P24] Upstox — Place Order V3 (`market_protection`, `metadata.latency`). https://upstox.com/developer/api-documentation/v3/place-order
- [P25] Upstox — Market Price Protection announcement. https://upstox.com/developer/api-documentation/announcements/market-protection/. Effective 11 Mar 2026.
- [P26] Upstox — Market Data Feed V3. https://upstox.com/developer/api-documentation/v3/get-market-data-feed
- [P27] Upstox — Brokerage charges. https://upstox.com/brokerage-charges/
- [P28] Dhan — Pricing. https://dhan.co/pricing/
- [P29] Dhan support — How the DhanHQ Data API subscription works. https://dhan.co/support/platforms/dhanhq-api/how-does-the-dhanhq-data-api-subscription-work/
- [P30] Dhan support — What are the API rate limits for Dhan? https://dhan.co/support/platforms/dhanhq-api/what-are-the-api-rate-limits-for-dhan/
- [P31] DhanHQ-py README (v2.3.0, v2.4.0rc1; TOTP login, IP management, 20/200 depth). https://github.com/dhan-oss/DhanHQ-py (read from https://raw.githubusercontent.com/dhan-oss/DhanHQ-py/main/README.md)
- [P32] DhanHQ — home page (claims under 50 ms) and the retail page (sandbox link). https://dhanhq.co/ · https://dhanhq.co/trading-apis/individuals-geeks
- [P34] Fyers — Plans & Limits. https://fyers.in/api-docs/v3/getting-started/plans-and-limits/. Updated 14 Oct 2026.
- [P35] Fyers — Tick-by-Tick socket overview. https://fyers.in/api-docs/v3/api/websockets/tick-by-tick-socket/overview/
- [P36] Fyers — Authentication best practices (token expiry 06:30). https://fyers.in/api-docs/v3/api/authentication/individual-app/best-practices/. Updated 14 Oct 2026.
- [P37] Fyers community, staff post — "SEBI's new algo trading rules kick in on April 1". https://fyers.in/community/t/sebis-new-algo-trading-rules-kick-in-on-april-1-here-is-what-changes-for-you/12267
- [P38] Fyers community — "No more stop market orders from api?" (staff reply, 2 Apr 2026). https://fyers.in/community/t/no-more-stop-market-orders-from-api/13689
- [P39] Fyers — Pricing. https://fyers.in/pricing/
- [P40] Fyers — Charges list (admin square-off ₹50 + GST). https://fyers.in/charges-list
- [P41] Fyers support — Intraday square-off timings. https://support.fyers.in/portal/en/kb/articles/what-is-the-intraday-square-off-timings-at-fyers
- [P42] ICICI Direct — Breeze API documentation (limits, static IP, no market orders, UAT host). https://api.icicidirect.com/breezeapi/documents/index.html
- [P43] Kotak Neo — Trade API page (₹0 API, < 50 ms, 10 OPS). https://www.kotakneo.com/platform/kotak-neo-trade-api/
- [P44] Kotak Neo — Static IP details. https://www.kotakneo.com/platform/kotak-neo-trade-api/static-ip-details/
- [P45] Kotak Neo — API documentation guide. https://www.kotakneo.com/investing-guide/trading-account/kotak-neo-trade-api-guide/. Updated 22 May 2026.
- [P46] Kotak Neo support — How do I get historical data? (SERP snippet: "unavailable at the moment"; the fetched page body did not show the text). https://www.kotakneo.com/support/how-do-i-get-historical-data/
- [P47] 5paisa — Xstream API site (₹0, 10 orders/s; the 3,000-symbol socket and 150 ms are from a SERP snippet). https://xstream.5paisa.com/
- [P50] Shoonya — IP whitelisting guide. https://shoonya.com/api-documentation/ip-whitelisting
- [P51] Shoonya — SEBI Algo ID framework page. https://shoonya.com/api-documentation/algo-compliance
- [P52] Shoonya — Place order (MKT not supported). https://shoonya.com/api-documentation/place-order
- [P53] Shoonya — Pricing. https://shoonya.com/pricing
- [P54] Microsoft — Azure network round-trip latency statistics. https://learn.microsoft.com/en-us/azure/networking/azure-network-latency. Updated 2026-08-20.
- (Referenced by [P7] and [P21]; not fetched by me) NSE circular NSE/INVG/67858, 5 May 2025. https://nsearchives.nseindia.com/content/circulars/INVG67858.pdf

**SECONDARY**

- [S1] TradingView Hub — "TradingView Webhook Delay: 34,174 Alerts on Real Latency". https://www.tv-hub.org/blog/tradingview-webhook-latency/. 31 Aug 2026. Vendor-run; one symbol, one account.
- [S2] OpenAlgo (Rajandran R) — "State of Algo Trading in India 2026: Rules, Platforms, Costs". https://blog.openalgo.in/state-of-algo-trading-in-india-2026-rules-platforms-costs-91fcc19a0d20. 10 Oct 2026. The author sells a competing tool and discloses it.
- [S3] TradingQnA — "Latency numbers of kite connect platform". https://tradingqna.com/t/latency-numbers-of-kite-connect-platform/187702. Oct–Dec 2025.
- [S4] SmartAPI forum — "Time delay in placing orders" (about 980 ms; SERP snippet; date unknown, probably stale). https://smartapi.angelone.in/smartapi/forum/topic/198/time-delay-in-placing-orders
- [S5] SmartAPI forum — "Latency in api call serve" (includes the SmartAPI team reply). https://smartapi.angelone.in/smartapi/forum/topic/4568/latency-in-api-call-serve. Apr–May 2024, stale.
- [S6] Kite forum — "Automating retrieval of request token" and "Kite API apps and TOTP requirements" (SERP snippets quoting staff; undated).
- [S7] SmartAPI forum — Bugs category (504 timeouts on 20 Aug 2026; "Too many requests" on 28 Sep 2026; connectivity from a VPS on 27 Aug 2026). https://smartapi.angelone.in/smartapi/forum/category/5/bugs
- [S8] Inc42 and Livemint — Cloudflare outage disrupts Zerodha, Angel One, Groww and Upstox (5 Dec 2025; SERP snippets). https://inc42.com/buzz/cloudflare-outage-disrupts-trading-on-groww-zerodha-angel-one/ · https://www.livemint.com/market/stock-market-news/cloudfare-outage-disrupts-trading-platforms-and-major-websites-groww-zerodha-angel-one-services-hit-
- [S9] Reddit r/IndiaAlgoTrading — "Best broker API for real-time market data" (Dhan 300–400 ms against Kite 500+ ms; SERP snippet; fetch blocked).
- [S10] Third-party Fyers TBT tutorial citing an Oct 2026 Fyers community answer (300 ms flush; SERP snippet only).
- [S11] Kite forum — "Delay in executing orders via API" (4–15 s; SERP snippet; undated, probably stale). https://kite.trade/forum/discussion/8476/delay-in-executing-orders-via-api
- [S12] 5paisa forum — "What is the rate limit for Xstream API?" (25/s). https://tradebetter.5paisa.com/t/what-is-the-rate-limit-for-xstream-api/73. 28 Mar 2025, stale.
- [S13] 5paisa forum — "Important Update: SEBI Algo Compliance Effective 1st April". https://tradebetter.5paisa.com/t/important-update-sebi-algo-compliance-effective-1st-april/761. 26 Sep 2025.
- [S14] News snippet — "Upstox suffers technical outage again; blames it on hardware failure" (2022, stale; SERP snippet).
- [S15] Dhan exchange-connectivity status page https://status-monitor.dhan.co/ ; Fyers status (openstatus) https://www.openstatus.dev/status/fyers
- [S16] Kite forum — "websocket tick by tick data documentation" (staff: "only level-2 data"; SERP snippet; undated).
- [S17] Dhan and madefortrade snippets — "25 orders/second", "5,000 orders/day", "7,000 orders/day", "250/min, 1,000/hr" (various dates; SERP snippets).
- [S18] Kotak Neo — "Trade API Market-Feed Migration Required by 15 September 2026" (SERP snippet).
- [S19] Reddit r/IndiaAlgoTrading — "KOTAK NEO" thread (SERP snippet; fetch blocked).
- [S20] Shoonya-Dev/ShoonyaApi-py GitHub issues (#219, #220, intermittent 502); Shoonya on X, data-centre outage notice (SERP snippets).
- [S21] DatacenterDynamics — "India's National Stock Exchange to triple colocation rack capacity at Mumbai data center". https://www.datacenterdynamics.com/en/news/indias-national-stock-exchange-to-triple-colocation-rack-capacity-at-mumbai-data-center/. 27 Sep 2024, stale.
- [S33] DhanHQ docs — Sandbox (SERP snippet; `docs.dhanhq.co` was not fetchable). https://docs.dhanhq.co/api/v2/sandbox · https://sandbox.dhan.co/v2/ (HTTP 403 to our fetcher)

**Measurement artefacts** (local, not committed): `/tmp/bastrade-research/brokers/lat_run1.txt`, `/tmp/bastrade-research/brokers/scripts/{lat.sh,bunlat/lat.ts,bunlat/idle.ts}`.
