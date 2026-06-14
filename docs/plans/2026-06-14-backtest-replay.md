# BasTrade 1-day backtest (last Friday) — system-vs-strategy validation

> **For agentic workers:** REQUIRED SUB-SKILL: use `superpowers:subagent-driven-development`. One background implementer (opus) per batch, then a consolidated reviewer (opus); loop fixes via SendMessage.
>
> **Prose only — no code in this plan.** TDD throughout (failing test first, separate commits). Hermetic tests: **never hit a real Angel One URL** — mock all broker calls. The core's existing **360 Bun tests must stay green**; everything here is **additive** and must not change `decide()` or any existing runtime behavior.

**Goal:** Show how BasTrade (long-only, fixed 1% SL / 2% target, full risk gauntlet) *would have performed last Friday* on the KK strategy's confirmed-BUY signals, side-by-side with how the strategy itself performed.

**Architecture:** A backtest replay adapter around the pure `decide()` engine (the deliberately-preserved Phase-2 seam — "live and backtest are two adapters around the same engine"). Long entries are taken from the strategy's TradingView **Strategy Tester trade list** (we do NOT re-implement the Pine pivot/trendline/ATR logic). BasTrade's own exits (fixed %) + intraday EOD square-off are simulated over last Friday's real **1-minute Angel candles**. Output is a readable system-vs-strategy report.

**Tech stack:** existing Bun/TS core + `bun:sqlite` + `bun test`. New code under `src/backtest/`; a runnable script under `scripts/`.

## Trader-confirmed decisions (do not re-litigate)
- Signal that feeds BasTrade = **Condition 3** ("BUY — Breakout Retest Confirmed", i.e. `buySignal`). So BasTrade's long entries correspond to the strategy's long entries.
- BasTrade exits = **locked 1% SL / 2% target** (honest system behavior; the most informative delta vs the strategy's ATR exits).
- **Long-only** — the strategy's SELL/short trades are dropped (out of v1 scope); the report notes how many were dropped.
- Product = **MIS intraday**, so an open position at trading_end (15:15 IST) is squared off.

## Inputs (supplied at run time, not needed to build)
- The **symbol(s) + chart timeframe** the strategy ran on last Friday.
- The **Strategy Tester "List of Trades" export** for last Friday (entry time, entry price, direction; plus the strategy's own exit/P&L for the baseline). This is the historical signal source (alerts only fire forward).
- Angel One creds (already validated) to fetch historical candles.

## Ground rules (every batch)
- Work in the git worktree `/.worktrees/backtest-replay` on branch `feat/backtest-replay` (created at dispatch).
- Additions are **additive and read-only with respect to existing behavior**. You may ADD a historical-candle method to the Angel REST client and a new `src/backtest/` module; you must NOT modify `decide()`, the order manager, the webhook, or any existing test's expectations. If something seems to require changing existing behavior, STOP and report.
- Hermetic tests only (mock Angel). Commit per task (separate failing-test and impl commits). `bun test` (incl. new tests) green + `bun run typecheck` 0 at every commit.

---

## Batch B1 — Historical candle fetch (additive, read-only)

**Outcome:** the Angel client can fetch a day of 1-minute OHLCV candles for a symbol, reusing existing auth + error handling.

**Tasks**
- Add a `getCandleData` capability to the lean Angel REST path (in `src/broker/angel.ts` / its `SmartApiRest` usage): POST the SmartAPI historical-candle endpoint with `{exchange, symboltoken, interval, fromdate, todate}` and parse the response into a typed OHLCV array (timestamp, open, high, low, close, volume). Reuse the existing headers, JWT auth, and `BrokerError` semantics. Read `docs/research/angelone-smartapi.md` and the existing `angel.ts` for the established request pattern; confirm the exact endpoint/interval token names against the research doc.
- Add a thin helper that resolves a symbol to its `symboltoken` via the existing instrument-master resolver and fetches a given day's 1-minute candles (with a small configurable buffer around the session).
- Test FIRST (hermetic, mocked fetch): request shape (path, body, interval, date format), envelope parsing into OHLCV, and error propagation on a `status:false` envelope. No real network.

**Done when:** candle fetch is covered by passing mocked unit tests; typecheck clean; no existing behavior changed.

---

## Batch B2 — Replay harness around `decide()`

**Outcome:** a pure replay engine that, given time-ordered BUY signals + per-symbol 1-minute candles + settings + per-symbol config, reproduces what BasTrade would have done — entries, skips (with reasons), exits, and P&L.

**Tasks**
- Build a pure replay function in `src/backtest/` that steps through the BUY signals in time order and, for each, calls the real `decide()` with faithfully reconstructed arguments: the market snapshot (LTP taken from the candle at the signal time, for the price-band guard), the symbol config (qty, 1% SL, 2% target, band), settings (capital, max-open, daily-loss, trading window, kill-switch, paper/live), the current open positions, and the day state (date, lockout set). It must use `decide()` unchanged.
- Simulate execution for a PLACE decision: fill at the signal's reference price (MARKET on the confirmed bar), set SL at −1% and target at +2%, then walk subsequent 1-minute candles to the first level touched (document the intrabar tie-break — when a single candle spans both levels, resolve conservatively as SL-first and note it), else square off at trading_end (15:15 IST). Record entry, exit, exit reason (target/stop_loss/eod), and P&L. Update the running day state (deployed capital, realized P&L, daily-loss halt) and the lockout set (a stop-loss locks that symbol for the rest of the day; a target does not), and the open-positions list.
- For a SKIP decision, record the reason exactly as `decide()` returns it (duplicate, locked out, max-open, halted, outside band, insufficient capital, kill-switch, outside hours).
- Test FIRST (hermetic, synthetic candles + signals): target-hit, stop-hit, EOD square-off, lockout blocks a same-day re-entry after an SL, max-open cap blocks an entry, daily-loss halt blocks subsequent entries, and a duplicate signal is deduped. Assert the engine's decisions and the simulated P&L/day-state transitions.

**Done when:** the harness reproduces BasTrade semantics over synthetic data with passing tests; `decide()` untouched; typecheck clean.

---

## Batch B3 — Signal ingest + system-vs-strategy report + runner

**Outcome:** a runnable end-to-end backtest that ingests the strategy's trade list, runs the harness over real candles, and prints/saves a system-vs-strategy report.

**Tasks**
- A parser that turns the Strategy Tester trade-list export into (a) normalized BasTrade BUY signals (long entries only — Condition 3) and (b) the strategy's own trade results (entries, exits, P&L) for the baseline. Be tolerant of the export's columns; document the expected format. Test FIRST with a small fixture export.
- A reporter that aggregates the harness output into: BasTrade trades taken vs skipped (with reason counts), per-trade rows (symbol, entry, exit, reason, P&L), and aggregates (net P&L, win-rate, max drawdown) — presented alongside the strategy's long-trade results, with an explicit line on how many short trades were dropped (long-only). Output to console and a markdown/JSON artifact under a backtest output dir. Test FIRST on synthetic harness output.
- A runner script (`scripts/backtest-run.ts` or similar) that wires it together: mint an Angel session, fetch each symbol's last-Friday 1-minute candles via Batch B1, parse the trade list, run the harness (Batch B2), render the report (B3). Parameterized by symbol(s), date, timeframe, and the trade-list file path. This script is a one-off tool — it is NOT wired into the production server.

**Done when:** running the script with a real trade list + creds produces a clear system-vs-strategy report; ingest + report covered by hermetic tests; core's 360 tests still green; typecheck clean.

---

## Out of scope
- Re-implementing the Pine strategy (we use its trade list).
- Short trades / reversals (long-only v1).
- Wiring the backtest into the production server (one-off CLI tool only).
- Multi-day / parameter-sweep backtesting (this is a single-day validation; the harness is reusable later).

## Definition of done (whole backtest)
- B1–B3 reviewer-approved; new hermetic tests green; **core `bun test` still 360/0**; typecheck 0.
- End-to-end run on last Friday's data yields a readable report quantifying BasTrade-system vs strategy performance.
