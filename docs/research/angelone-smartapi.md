# Angel One SmartAPI — Build-Ready Reference

Research for Tasks 1.4 (broker adapter), 1.5 (TOTP session), 1.6 (WebSocket LTP feed).
Sourced from the **installed `smartapi-javascript@1.0.27`** (authoritative, `[SDK]`), official docs (`[docs]`), and community write-ups (`[secondary]`, flagged for Phase-0 live verification).

## 0. Installed SDK `[SDK]`
- `smartapi-javascript@1.0.27`, **CommonJS, no bundled `.d.ts`** (write our own types or use untyped).
- Exports: `SmartAPI`, `WebSocket`/`WebSocketClient` (legacy), **`WebSocketV2`** (current LTP/quote feed), `WSOrderUpdates` (order-update feed).
- REST base: `https://apiconnect.angelone.in` (constructor accepts a `root` override → point at the mock server in tests). Default timeout 7000ms.
- Construct: `new SmartAPI({ api_key })`. ⚠️ Constructor side-effects: resolves public IP (`public-ip`) + local IP/MAC (`address`) in the background → `X-ClientPublicIP` may be `null` on the first call, and these network calls can hang in a sandbox. Earlier Phase-0 spike confirmed *construction* works under Bun; the WS feed is the real risk (see §6/§9).
- Every authed REST call sends `X-PrivateKey`, `X-UserType: USER`, `X-SourceID: WEB`, `X-ClientLocalIP`, `X-ClientPublicIP`, `X-MACAddress`, `Authorization: Bearer <jwt>`.

## 1. Auth / session (TOTP) `[SDK]`+`[docs]`
- Method: `generateSession(client_code, password, totp)` — **positional string args, not an object**. `password` = MPIN/PIN. `totp` = current 6-digit code (generate from the base32 seed in `ANGEL_TOTP_SECRET`; RFC-6238, HMAC-SHA1, 30s, 6 digits — implementable via `node:crypto`).
- On success the SDK auto-stores jwt + refresh and sets client code; subsequent REST calls are authed automatically.
- Response: `{ status, message, errorcode, data: { jwtToken, refreshToken, feedToken } }`.
- ⚠️ The SDK does **not** retain `feedToken` — grab it yourself from the resolved `data.data.feedToken`. The WebSocket feed needs it.
- Refresh: `generateToken(refresh_token)`. Session-expiry errorcode `AG8001` → SDK fires `setSessionExpiryHook(fn)`.
- Token lifetime: per trading day / daily re-auth — **verify exact expiry in Phase 0**.

## 2. Place / modify / cancel order `[SDK]`+`[docs]`
- `placeOrder(params)` (single object, **string values**) → `data: { orderid, uniqueorderid, script }`. **`uniqueorderid` is stable across modifies — key tracking on it.**
- `modifyOrder(params)` (needs `orderid`+`variety`+fields; product type can't change). `cancelOrder({ variety, orderid })` — **`variety` must match the live order** (use `STOPLOSS` to cancel an SL order).
- Enums: `variety` ∈ NORMAL|STOPLOSS|AMO|ROBO · `transactiontype` ∈ BUY|SELL · `exchange` ∈ NSE|BSE · `ordertype` ∈ MARKET|LIMIT|STOPLOSS_LIMIT|STOPLOSS_MARKET · `producttype` ∈ INTRADAY(≈MIS)|DELIVERY(≈CNC)|MARGIN|CARRYFORWARD|BO · `duration` ∈ DAY|IOC.

**Our three payloads** (`tradingsymbol` like `"SBIN-EQ"`, `symboltoken` like `"3045"`):
- **MARKET BUY:** `{variety:"NORMAL", ordertype:"MARKET", transactiontype:"BUY", producttype: MIS?"INTRADAY":"DELIVERY", duration:"DAY", price:"0", triggerprice:"0", squareoff:"0", stoploss:"0", quantity:String(qty), tradingsymbol, symboltoken, exchange:"NSE"}`
- **SL-M SELL:** as above but `variety:"STOPLOSS", ordertype:"STOPLOSS_MARKET", transactiontype:"SELL", price:"0", triggerprice:String(roundTick(sl))`. ⚠️ SL-M may be restricted for cash equity on some accounts → fall back to `STOPLOSS_LIMIT` (set both `price` and `triggerprice`). **Verify in Phase 0.**
- **TARGET LIMIT SELL:** `{variety:"NORMAL", ordertype:"LIMIT", transactiontype:"SELL", price:String(roundTick(target)), triggerprice:"0", ...}`

## 3. Fills / order status `[SDK]`+`[secondary]`
- `getOrderBook()` → `data:[orders]`. Use **`orderstatus`** (∈ complete|open|cancelled|rejected|trigger pending|…), **`averageprice`** (actual fill price to record), `filledshares`, `orderid`, `uniqueorderid`. (Top-level `status` only means the API call succeeded.)
- `indOrderDetails(uniqueorderid)` — lower-latency single-order status (10 req/s).
- **Push option:** `WSOrderUpdates` → `wss://tns.angelone.in/smart-order-update`, JSON text ticks (not binary), headers `x-client-code`, `Authorization: Bearer <jwt>`, `x-api-key`, `x-feed-token`. Prefer this (or indOrderDetails) over polling getOrderBook (1 req/s). Confirm payload field names in Phase 0.

## 4. LTP / quote (REST fallback) `[SDK]`
- No `ltpData()` helper in the JS SDK. Use `marketData({ mode:"LTP", exchangeTokens:{ NSE:["3045"] } })` → `data.fetched[]` with `ltp`. `mode` ∈ LTP|OHLC|FULL.
- Prefer the WebSocket warm cache; use REST only for cold-start/fallback (10 req/s).

## 5. Instrument master + tick size `[secondary, confirmed URL]`
- URL: `https://margincalculator.angelbroking.com/OpenAPI_File/files/OpenAPIScripMaster.json` — large JSON array, **refresh daily** (tokens change).
- Row fields: `token`, `symbol` (e.g. `"SBIN-EQ"`), `name`, `exch_seg`, `tick_size`, `lotsize`, `instrumenttype`, `expiry`, `strike`.
- Equity: filter `exch_seg=="NSE"` (and/or BSE), match `symbol` → `token` = `symboltoken`.
- ⚠️ **`tick_size` is in PAISE** (`"5.000000"` = ₹0.05). Divide by 100 → rupees; **round every order `price`/`triggerprice` to a multiple of it** (`roundToTick`), else orders are rejected.

## 6. WebSocket V2 — live LTP `[SDK]`
- Class `WebSocketV2`, URL `wss://smartapisocket.angelone.in/smart-stream`.
- Construct: `new WebSocketV2({ jwttoken, apikey, clientcode, feedtype: feedToken })`. ⚠️ V2 sets `Authorization: <jwt>` **raw (no "Bearer")**; `feedtype` MUST be the **feedToken**. `await ws.connect()`.
- Subscribe: `ws.fetchData({ correlationID, action:1, mode:1, exchangeType:1, tokens:["3045",…] })`. **action 1=subscribe/0=unsub; mode 1=LTP (2=Quote,3=SnapQuote); exchangeType 1=nse_cm (NSE cash), 3=bse_cm.**
- Ticks: **binary, little-endian**, auto-parsed → `on('tick', obj)`. LTP-mode obj: `{ subscription_mode, exchange_type, token, sequence_number, exchange_timestamp, last_traded_price }`. ⚠️ **`last_traded_price` is in PAISE → ÷100**; numeric fields come as strings → `Number(...)`. Match `token` back to symbol.
- Keepalive: SDK pings every 10s; stale >20s → auto-close + reconnect + **re-subscribe**. `ws.close()` stops it.

## 7. Rate limits + IP `[secondary]`
- Orders 20/s · getOrderBook 1/s · data/quote 10/s. Per-min/hour caps exist too → prefer WS for LTP, batch/cache REST.
- **Static IP:** register **`20.219.30.202`** (Azure Central India) in the SmartAPI portal or orders are IP-rejected.

## 8. Error envelope `[SDK]`
- `{ status: boolean, message, errorcode, data }`. `status:false` = failure; `errorcode` e.g. `AG8001` (session expired), `AB1004`, …
- ⚠️ The SDK's interceptor returns `response.data` for BOTH success and business-error (200 + `status:false`) and resolves transport errors to `{status:<http>, message}` — it does **not** throw. **The adapter must check `result.status === true` / `result.errorcode` itself; don't rely on try/catch alone.**

## 9. Bun-compatibility risks (verify EARLY in Task 1.6) `[SDK]`
- `WebSocketV2` uses `ws@8` with **custom handshake headers** (auth is header-based). Bun's native `WebSocket` does NOT support custom request headers — so we rely on the SDK's `ws`, or a WS client that allows handshake headers. **This is the biggest Bun risk — validate the feed under Bun against a mock WS server first.**
- `binary-parser` uses runtime codegen (`new Function`) — confirm under Bun.
- Constructor `public-ip`/`address` network calls can hang in sandbox → may need the lean path.
- **Decision point:** prefer a **lean `fetch`-based REST client** (easy to mock, avoids public-ip side-effects, lower latency) for the adapter; for the feed, use SDK `WebSocketV2` if it works under Bun, else a lean `ws`-based client. Document the choice.

## 10. Port → SmartAPI mapping
| Port method | Call | Notes |
|---|---|---|
| session generate | `generateSession(client_code, mpin, totp)` | positional; grab `feedToken` from resolved `data.data.feedToken` |
| feed setup | `new WebSocketV2({jwttoken,apikey,clientcode,feedtype:feedToken})` → `fetchData({action:1,mode:1,exchangeType:1,tokens})` | LTP ÷100; auto reconnect/re-subscribe |
| `placeMarketBuy` | `placeOrder({...MARKET BUY...})` | product MIS→INTRADAY / CNC→DELIVERY |
| `placeStopLoss` | `placeOrder({variety:STOPLOSS,ordertype:STOPLOSS_MARKET,SELL,triggerprice:roundTick})` | SL-M fallback → STOPLOSS_LIMIT |
| `placeTarget` | `placeOrder({ordertype:LIMIT,SELL,price:roundTick})` | |
| `cancelOrder` | `cancelOrder({variety,orderid})` | variety must match order |
| `getLtp` | WS warm cache (+ `marketData` REST fallback) | |
| `listOpenPositions` | `getPosition()` (+ `getOrderBook()` for fills) | |

## Phase-0 / live-credential verification list
1. `feedToken` nesting from `generateSession`. 2. JWT/feed token expiry + daily re-auth. 3. STOPLOSS_MARKET accepted for NSE cash? (else STOPLOSS_LIMIT). 4. MIS auto-square-off cutoff for cash equity (~3:15-3:20 IST). 5. **Bun ↔ `smartapi-javascript` WebSocketV2 + binary-parser + header-auth handshake** (SDK vs lean). 6. Static IP `20.219.30.202` registered, orders not IP-rejected. 7. `WSOrderUpdates` payload field names.
