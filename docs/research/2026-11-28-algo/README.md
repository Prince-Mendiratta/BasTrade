# Research synthesis — 28 Nov 2026

This file consolidates five research reports plus an earlier combined draft. All web research used the crawl4ai skill, and every claim is cited in the source file. Read this page first; go to a numbered file when you need the evidence.

| File | Scope |
|---|---|
| `01-regulation.md` | SEBI/NSE rules, a 25-row can/cannot table, compliant ways around the market-order ban, 15 questions for Angel |
| `02-brokers-latency.md` | 9-broker comparison, latency measured from this VM, TradingView delivery facts |
| `03-landscape-opensource.md` | Retail algo landscape, empanelled platforms, open-source systems, what to borrow |
| `04-testing-strategy.md` | Sandboxes, NSE mocks, off-hours replay (`angel-sim`), black-box TradingView, safe live tests, layered plan |
| `05-restart-resilience-audit.md` | 28 ranked crash/restart findings, the hardened single-VM design, build batches R0–R5, 24 chaos drills |
| `00-combined-first-pass.md` | The first single-agent pass over all 8 questions, kept for reference |

## What changes our plans (by urgency)

1. **The current order types will not behave as designed on the live lane.**
   - Since 7 Jul 2025, NSE rejects algo MARKET orders (NSE/MSD/67753 §8.1.1.12; NSE/CMTR/68802).
   - Angel contradicts itself. Its API docs say it converts MARKET to a LIMIT about 0.5% away (MPP), and that LIMIT can rest unfilled. Its April notice says MARKET is "strictly prohibited".
   - SL-M's status at Angel is undocumented. Zerodha says SL-M needs protection "by exchange mandate".
   - All three reports agree on the fix: a **marketable LIMIT entry, an SL-LIMIT stop and a repricing watchdog**, then settle Angel's real behaviour with a ₹0 far-LIMIT canary and a 1-share probe.
   - Batch B's order-type policy seam makes this a policy swap. **Prince's decision, pending.**
2. **End-of-day timing is wrong for today's market.**
   - Since 3 Aug 2026, Angel auto-squares MIS at **15:10**, for ₹20 per order.
   - SmartAPI rejects order entry 15:15–15:20.
   - Stop-loss orders on closing-auction (CAS) stocks are refused 15:15–15:40.
   - From **7 Dec 2026** the normal market runs to 15:30, with the auction 15:30–15:40; stops are not carried into it.
   - Our `tradingEnd` and EOD square-off are 15:15. **Our own square-off must finish around 15:00–15:05, and entries should stop earlier.** This is the trader's call on the exact times.
3. **The system is not safe to take live yet.** The audit has 5 Critical findings, all "naked position" or "untracked order" risks. No symbol goes Live until R1–R3 are merged and drills K1–K18 pass.
4. **The alert contract is broken as written.**
   - `script.pine`'s `alertcondition` messages are plain text. The webhook expects JSON and would return `400 invalid_json`.
   - We need one checked-in JSON alert template plus a contract test, and the trader must paste that template into the TradingView alert dialog.
5. **TradingView behaviour we must design for.**
   - It cancels a request after **3 s**, and resends on any 5xx except 504, up to 3 times.
   - BasTrade currently awaits the Angel round trip before replying, and returns 500 on a placement failure, which triggers resends.
   - Fix (R2): commit the alert durably, reply 200 at once, process asynchronously, and never send a 5xx for a business rejection.
   - Optional hardening: verify TradingView's client certificate (`CN=webhook-server@tradingview.com`) and its 4 source IPs in Caddy.
6. **A new regulatory paperwork step.**
   - NSE/INSP/77559 (20 Nov 2026), with BSE following on 23 Nov, makes brokers collect a written undertaking from "tech-savvy" self-hosting clients.
   - The undertaking says they write their own algos, and it **waives exchange-grievance recourse for losses from the algo's logic**.
   - Expect Angel to ask. The account holder (the trader) should sign it knowingly. It is unclear whether code written by a family member qualifies (Angel question 1).
7. **Shorts are allowed intraday, with conditions.** No naked shorting, cover the same day, end-of-day disclosure handled by the broker. Which stocks Angel allows for intraday shorting (only F&O stocks?) is unverified (Angel question 9).

## What stays the same

- **Stay on Angel One.** It is the cheapest option with data included, has a scriptable TOTP login, and is as fast as anyone from our VM (about 5 ms TCP, about 9 ms on a warm HTTPS request).
  - Downsides: the highest intraday brokerage in the group (lower of ₹20 or 0.1%) and no sandbox.
  - A *manual-failover* warm standby later, Dhan first, is optional.
- **Self-hosting is right.** It is the only route that keeps our TradingView signals. Broker-hosted platforms dropped TradingView, and Streak shuts on 10 Dec. Borrow patterns from OpenAlgo and NautilusTrader; don't adopt a framework.
- **Latency is dominated by TradingView**, not by us.
  - TradingView takes a median of about 4 s (p95 about 10 s) from bar close to webhook. Oregon → Pune is about 210 ms. Our handler takes about 0.4 ms. Angel's REST call takes tens to hundreds of ms.
  - Don't move region or chase microseconds.
  - Worth doing: REST timeouts, a warm keep-alive to Angel (about 25 ms saved per order), order tags, a fast 200.
- **Testing.** No broker sandbox can stand in for Angel. The off-hours answer is **`angel-sim`**: a fake SmartAPI (REST plus both WebSockets plus a matching engine) driven by a simulated clock and replayed ticks or candles. The unmodified production binary runs against it, in LIVE routing. Our config already has the seams (`ANGEL_*_URL`, injected `now`).
  - TradingView Bar Replay does **not** fire webhooks.
  - For real TradingView off-hours, use a test alert on a 24×7 crypto symbol, with a hard-coded NSE test symbol in the message, pointed at staging.
  - NSE mock sessions are monthly (next: 5 Dec). We are exempt from them, and whether Angel routes API orders in them is unverified.

## Proposed sequence (Wave 2 onward)

1. **Wave 1 review and merge:** Batch A (tracing) + Batch B (shorts) → `feat/v2`.
2. **Testing P0 (cheap, now):**
   - the alert template + contract test
   - a tick and order-update **recorder**, so we start collecting replay fixtures every market day
   - `scripts/live-canary.ts`: a far-LIMIT place, modify and cancel, which pins the real order-update field names (₹0)
3. **R1, never naked:** an order-intent write-ahead table + `ordertag`, REST timeouts, an adopt-first fill handler, a PositionSupervisor that reads broker positions every 15 s, and routing by the persisted lane.
4. **R2, durable intake:** an alert inbox, 200 after commit, a serial decide-and-reserve worker (closes the concurrency cap bypass), listen-first boot, SIGTERM drain, SQLite WAL.
5. **R3:** auto-mint the session at 08:45, a FeedManager, a daily scrip-master refresh, **our own square-off watchdog** (on the order policy), CNC overnight protection, an IST date helper.
6. **Testing P1–P2:** `angel-sim` + simulated clock, `tv-emulate`, 15 golden scenarios, a full-day dress rehearsal.
7. **R4:** Telegram + Healthchecks.io dead-man's switch, health endpoints, a daily digest.
8. **R5:** release-directory deploys with a market-hours guard, an offsite encrypted backup + restore drill, the Caddy allowlist.
9. **Go-live ladder:** live canary → 1 share per symbol → scaled, with the trader's sign-off at each step.

## Decisions needed

**Prince (tech/ops):**
- Order types: LIMIT + SL-L with a watchdog (recommended), now that all three research reports agree.
- Auto-minting the Angel session at 08:45 (capital confirmation stays a manual click).
- Alert channel: Telegram + Healthchecks.io.
- Deploy window: block core deploys 08:40–15:40 IST on trading days.
- Backup storage account and key custody.
- The shared VM: keep it for now with systemd priority, or move to a small dedicated VM later (Angel's secondary IP makes this possible).
- A weekend slot for the pending reboot.
- Sending the 15 questions to Angel support.

**The trader (via Prince):**
- The end-of-day square-off time and the last entry time, under the new 15:10 / CAS rules.
- The order-type buffer: how far past the price a marketable LIMIT may go (Angel's own band is about 0.5%), and the repricing schedule.
- The alert age limit after a restart: how stale may an alert be and still be acted on (30/60/120 s)?
- The orphan-position policy: protect at SL% and alert (recommended), flatten, or alert only.
- CNC: GTT protection, a 09:15 re-arm, or keep CNC off Live.
- Signing Angel's tech-savvy undertaking.
- Sign-off on the v2 short rules.
