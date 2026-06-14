# Plan — Realistic cost model for the backtest

## Why

The frictionless 13-month KALYANKJIL backtest showed +₹1,614 gross, but at ~105 intraday round-trips on a ~₹10k position the real-world Angel One costs are large enough to erase the entire edge. An un-costed report is actively misleading for this high-frequency, thin-margin profile. We add a realistic cost model so every report shows **gross AND net (after costs)**, and so future symbols are judged honestly. This is the trader's #1-decision input (is fixed 1%/2% long-only actually profitable?).

## The cost schedule (Angel One, equity INTRADAY / MIS — sourced, June 2026)

All BasTrade backtest trades are intraday (MIS, squared off by 15:15), so the **equity intraday** schedule applies. Per executed order / per round-trip, the components are:

- **Brokerage** — lower of ₹20 or 0.1% of the order value, with a ₹5 minimum, charged on **each** executed order (so both the entry buy and the exit sell). Source: Angel One official pricing page (`angelone.in/exchange-transaction-charges`): "Then lower of ₹20 or 0.1%, minimum ₹5."
- **STT** — 0.025% of the **sell** value only (the exit). Source: same page + Angel One support.
- **NSE exchange transaction charge** — 0.0030699% of turnover, on **both** buy and sell. Source: Angel One official pricing page (verbatim "0.0030699%").
- **SEBI turnover fee** — ₹10 per crore (0.0001%) of turnover, both sides. Source: same page ("₹10/crore").
- **Stamp duty** — 0.003% of the **buy** value only (the entry). Source: same page (uniform pan-India intraday rate).
- **GST** — 18% applied to (brokerage + NSE transaction charge + SEBI fee). STT and stamp duty are NOT GST-taxed. Source: same page.
- **DP charges** — not applicable to intraday (they apply only to delivery sells); excluded.

Worked check (a ₹10,000 buy + ₹10,000 sell round-trip): brokerage ₹10+₹10, STT ₹2.50, NSE ₹0.614, SEBI ₹0.02, stamp ₹0.30, GST ₹3.71 → **total ≈ ₹27.15**. This is the golden number the unit tests should pin.

Rates live as **named constants with a source comment**, so a future rate change is a one-line edit. The third-party figures we rejected (0.25%, 0.03% brokerage) are noted so nobody "re-fixes" them later.

## Design — additive, pure, the engine stays sacred

1. **New pure module `src/backtest/costs.ts`.** A single pure function that takes a round-trip's buy value and sell value (price × qty for each leg) and returns the itemised cost breakdown plus the total. No I/O, no clock, no rounding surprises (round only at display). Equity-intraday only for v1; shape it so a delivery schedule could be added later, but do not build delivery now.

2. **Costs are a REPORTING OVERLAY ONLY — they do NOT touch `decide()` or the replay's decision logic.** This is non-negotiable: the live engine halts/locks-out on gross fills, so the backtest must too, or it stops mirroring live. The replay continues to run exactly as today (gross-based gauntlet, halt, lockout, EOD). Costs are computed *after* each simulated trade is produced, purely to annotate it with cost + net P&L for the report. Do not feed net P&L back into the daily-loss halt or any gate. Verify the engine and `replay.ts` decision path are unchanged.

3. **Report changes (`report.ts`).** The headline table gains, for the BasTrade side: **total costs (₹)**, **net P&L (gross − costs)**, and **net win-rate** (a trade is a net win only if gross P&L > its cost — many tiny EOD gains will flip to net losers, which is the whole point). Keep the existing gross P&L row, clearly labelled "idealised / pre-cost". Per-trade rows gain a cost column and a net-P&L column. The per-day breakdown should report net day-P&L too. The strategy baseline stays TradingView's own reported Net P&L, explicitly labelled "as TradingView reports it — costs unknown; not re-costed" (we cannot reliably re-cost it: some KK round-trips are positional/multi-day, i.e. a different cost schedule we don't have product flags for).

4. **No new CLI flags required** — costs are always computed and shown. (If trivial, an optional documented override for the brokerage percentage is acceptable, but default to the Angel schedule; do not add a "disable costs" flag.)

## TDD

Tests first, separate test commit before the implementation commit (auditable test-first, as this session's discipline requires). Cover:
- The golden ₹10k×₹10k round-trip → ≈₹27.15 (assert each component, not just the total).
- The ₹5 **minimum** brokerage floor (a sub-₹5,000 order: 0.1% < ₹5 → ₹5).
- The ₹20 **cap** (a ≥₹20,000 order: 0.1% > ₹20 → ₹20).
- STT on sell only; stamp on buy only (asymmetric buy/sell values prove the side-attribution).
- GST base excludes STT and stamp.
- A net-win-rate case: a gross-winning trade whose gross P&L is smaller than its cost is a **net loss**.
- A report-level test: net P&L = sum(gross) − sum(costs); gross row unchanged from today.

All hermetic (no network, no Angel URL). Strict TS, `noUncheckedIndexedAccess`. Keep the existing green bar (currently 413 pass on this branch) and add to it.

## Out of scope (do not do)
- Delivery/CNC cost schedule, DP charges, positional multi-day costing.
- Re-costing the strategy baseline.
- Any change to `decide.ts`, the gauntlet, the live order path, or the halt/lockout logic.
- Slippage modelling (separate future decision — note it as a remaining idealisation in the report's caveat text).
