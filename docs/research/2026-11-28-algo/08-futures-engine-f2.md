# 08 — Futures Batch F2: the pure decision engine for index futures

Branch `feat/v2-f2` (based on `feat/v2` 15efc03). Scope: `src/engine/*` and its tests only.
Spec: `07-futures-code-impact.md` §3.2, §3.4, §4 F2; facts from `06-futures.md` §5.3–5.4, §10.

## 1. Result

- 3 test-first pairs:
  - `bb4958a` / `d2b4965`: points exits.
  - `61dc7dd` / `82be319`: the type additions, the kind-aware gates and the golden pin.
  - `b4ec6a6` / `bfa83a1`: the leverage gates and worked examples.
- Review round 1 (FIX_REQUIRED: H1, H2, M1–M3, M5, L1, L2, L4, the golden gap), also test-first: `613844c` / `29a01ae`. §8 lists the fixes.
- `bun test` (full suite) passed twice after the review fixes: 1633 pass, 0 fail (the base had 1351; before the review, 1580). `bun run typecheck` is clean.
- No existing test file was modified (`git diff 15efc03` on `tests/unit/decide.*`, `side.test.ts` and `timezone.test.ts` is empty).
- No file outside `src/engine/*` and the new tests was touched.

**The golden rule is pinned mechanically.**
- `tests/fixtures/legacyDecide.v2.ts` is a verbatim, frozen copy of the pre-F2 `decide()`.
- `tests/unit/decide.futures.golden.test.ts` compares the new engine against it over 38 EQ cases, covering every gate and its boundaries.
- The Decision must be deep-equal and JSON-identical (same key order).
- An EQ intent must carry none of the new keys.
- Setting `kind: "EQ"`, `exitMode: "pct"` and `bandRef: "traded"` explicitly gives the same result.
- The futures settings and a stray instrument are ignored for EQ.
- After review: EQ cases with open FUT rows present, and with a stray `underlying` / `kind` / NaN charges on an EQ position, are also identical. EQ lockout and one-position match by **symbol only**, as before F2; only a FUT symbol matches by underlying.

**Files:**
- `src/engine/types.ts`: the additive types.
- `src/engine/side.ts`: `protectiveLevels` overload.
- `src/engine/futures.ts`: pure helpers (validation, sizing, band reference, IST date).
- `src/engine/futuresRisk.ts`: the leverage gates.
- `src/engine/decide.ts`: wiring.
- Tests:
  - `tests/unit/side.points.test.ts`
  - `tests/unit/decide.futures.gates.test.ts`
  - `tests/unit/decide.futures.leverage.test.ts`
  - `tests/unit/decide.futures.golden.test.ts`
  - `tests/helpers/futures.ts`

## 2. Type additions (all additive and optional)

| Type | New field | Meaning / default |
|---|---|---|
| `ExitMode` (new) | `"pct" \| "points"` | |
| `ExitSpec` (new) | `{ mode, sl, target }` | `sl` and `target` are % in pct mode and absolute points in points mode |
| `BandRef` (new) | `"traded" \| "chart_contract" \| "spot"` | |
| `RiskBudgetMode` (new) | `"daily" \| "off"` | |
| `InstrumentContext` (new) | extends F1's `ContractSnapshot` (`exchange`, `token`, `kind`, `underlying`, `tradingsymbol`, `expiry`, `lotSize`, `tickSize`) plus `marginPerLot?`, `marginAsOf?` (epoch ms), `underlyingLtp?`, `chartContractLtp?` | Built by the caller. The engine never resolves anything |
| `SymbolConfig` | `kind?` | Absent = `"EQ"` |
| | `underlying?` | Absent = the symbol (e.g. `"NIFTY"` for `"NIFTY1!"`) |
| | `lots?` | FUT: a positive integer. `qty` is ignored for FUT |
| | `exitMode?` | Absent = `"pct"` |
| | `slPoints?`, `targetPoints?` | Points mode |
| | `bandRef?` | Absent = `"traded"` for EQ. **Required for FUT** |
| | `product` | Already includes `NRML` (F1). FUT: MIS = intraday, NRML = carry-forward |
| `MarketContext` | `instrument?: InstrumentContext` | Required for FUT. `ltp` is the traded contract's LTP |
| `OpenPosition` | `underlying?` | Absent = the symbol |
| | `kind?` | Absent = `"EQ"`. Only FUT rows count toward margin and notional |
| | `lotSize?` | |
| | `capitalCharge?` | ₹ margin (including the buffer) for FUT |
| | `riskAtStop?` | ₹ loss at the stop. Absent → derived as `qty × \|entry − stop\|` |
| `OrderIntent` (set only on FUT intents) | `instrument` | The ContractSnapshot only, with no market fields |
| | `lots`, `lotSize` | `qty` stays in units = lots × lotSize |
| | `capitalCharge` | `lots × marginPerLot × (1 + buffer%)`, rounded to paise |
| | `riskAtStop` | ₹ at the stop the gauntlet sized against, rounded to paise (half-up; the gates use the same rounded value) |
| | `exit: ExitSpec` | **The exit spec is authoritative for FUT.** `slPct` / `targetPct` are copied verbatim from the config |
| `FuturesRiskSettings` (new; see §6) | `futLeverageCap?` | Required, > 0 |
| | `maxRiskPerTrade?` | Required, > 0 (₹) |
| | `riskBudgetMode?` | Absent = `"daily"` (enforced) |
| | `futMarginBudget?` | Required, > 0 (₹) |
| | `futLastEntry?` | Required, strict `"HH:MM"` IST |
| | `futExpiryCutoff?` | Required, strict `"HH:MM"` IST |
| | `futCarryMarginBufferPct?` | Required for NRML, ≥ 0 |
| | `futOvernightGapPct?` | Required for NRML, ≥ 0 (% of LTP) |
| | `futMarginMaxAgeS?` | Absent = 600 s. If set, > 0 |
| | `futMaxBasisPct?` | Absent = 2 (NSE's LPP band). If set, > 0. Non-traded band reference only (§3, step 12) |
| `EngineSettings` (new) | `Settings & FuturesRiskSettings` | The type of `decide()`'s `settings` parameter |
| `SkipReason` | 11 new values | See §3 |

**`side.ts`: `protectiveLevels(side, fill, exit, tickSize?)`.**
- It is an overload; the legacy `(side, fill, slPct, targetPct)` form is unchanged.
- **pct mode:** exactly the legacy expressions, with no snapping. The broker layer rounds, as today.
- **points mode:**
  - A LONG's stop is `fill − sl` and its target is `fill + target`. A SHORT is the mirror image.
  - Both levels snap to the tick toward the fill:
    - LONG: the stop rounds up and the target rounds down.
    - SHORT: the stop rounds down and the target rounds up.
  - So a stop never risks more than the configured points, and a target never asks for more.
  - Float noise is tolerated (1e-9 ticks).
  - It throws on: a missing or non-positive tick; points ≤ 0; a non-finite fill; a level ≤ 0.

## 3. Gauntlet order

An earlier gate shadows every later one. Steps marked F2 are new or changed.

| # | Reason | Rule |
|---|---|---|
| 1 | `bad_secret` | unchanged |
| 2 | `bad_action` | unchanged |
| (3) | idempotency | in the webhook, unchanged |
| 4 | `symbol_not_allowed` | unchanged |
| 4c | **`futures_not_configured`** (F2) | An unknown `kind` (anything but absent, `EQ` or `FUT`; it never falls into the EQ path). FUT: the risk settings or the symbol's futures fields are incomplete (§5) |
| 4d | **`invalid_exit_config`** (F2) | Unknown exit mode. FUT pct: slPct or targetPct not > 0. FUT points: slPoints or targetPoints not > 0. EQ in points mode (refused until the order manager reads `exit`) |
| 4d' | **`band_ref_invalid`** (F2) | EQ only: a `bandRef` other than absent or `traded` (closes the EQ basis gap) |
| 4e | **`contract_unresolved`** (F2) | FUT only, if any of these hold: no `market.instrument`; `kind ≠ FUT`; exchange ≠ NFO; an empty token; the underlying ≠ the config's underlying; lotSize not a positive integer; tick not > 0; expiry missing, not `YYYY-MM-DD`, or not a real calendar date (`Date.UTC` round-trip: `2026-13-45`, `2027-02-29`); expiry before today (IST) |
| 4a | `short_requires_mis` | **EQ only** (F2). A FUT short is allowed under MIS and NRML |
| 4b | `side_not_allowed` | unchanged (`allowShort` absent = off, for FUT too) |
| 5 | `stopped_out_today` | F2: a FUT symbol matches the symbol **or** its underlying. EQ: symbol only (unchanged) |
| 6 | `capital_not_confirmed` | unchanged |
| 7 | `kill_switch_off` | unchanged |
| 8 | `outside_hours` | F2: for FUT the window ends at `min(tradingEnd, futLastEntry)`. Inclusive |
| 8a | **`expiry_cutoff`** (F2) | FUT, `instrument.expiry` = today (IST): **NRML at any time**; MIS when now > `futExpiryCutoff` |
| 9 | `position_exists` | F2: a FUT symbol matches the symbol **or** the underlying, either side. EQ: symbol only (unchanged) |
| 10 | `max_positions` | unchanged. **Shared** between EQ and FUT |
| 11 | `daily_loss_halt` | unchanged |
| 12 | `outside_price_band` / **`band_ref_unavailable`** (F2) | The traded LTP must be finite (and > 0 for FUT), because it sizes the trade. The band compares `signal.price` with the LTP the band reference selects: `traded` → `ltp`, `spot` → `underlyingLtp`, `chart_contract` → `chartContractLtp`. A missing reference → `band_ref_unavailable`. FUT with a non-traded reference: the traded LTP must also satisfy `\|ltp − ref\| ≤ ref × futMaxBasisPct / 100` (default 2%), else `outside_price_band`. This is the sanity bound on the traded tick, which the band never saw but which sizes the trade |
| 13 (EQ) | `insufficient_capital` | unchanged: qty × LTP ≤ totalCapital − deployedCapital |
| 13.1 (FUT) | **`margin_unavailable`** | `marginPerLot` missing or not > 0; `marginAsOf` missing, or its age outside **−5 s … `futMarginMaxAgeS`**; `marginPerLot` outside **5%–100% of one lot's notional** (lotSize × LTP; catches a per-unit figure mistaken for per-lot); or an open FUT whose `capitalCharge` is missing, NaN or < 0 |
| 13.2 (FUT) | **`insufficient_margin`** | `lots × marginPerLot × (1 + buffer%) > futMarginBudget − Σ capitalCharge(open FUT)`. The buffer is `futCarryMarginBufferPct` for NRML and 0 for MIS |
| 13.3 (FUT) | `insufficient_capital` | `totalCapital` not finite and > 0, or `deployedCapital` not finite and ≥ 0 (a NaN would make every comparison pass); or the margin charge > totalCapital − deployedCapital |
| 13.4 (FUT) | **`notional_cap`** | `Σ qty × entryPrice (open FUT) + lots × lotSize × LTP > futLeverageCap × totalCapital`. Open futures are valued **at entry**, not marked to market. An open FUT with no usable entry price fails closed |
| 13.5 (FUT) | **`risk_per_trade`** | `lots × lotSize × perUnit > maxRiskPerTrade`. perUnit is `slPoints` in points mode and `LTP × slPct / 100` in pct mode. NRML: `max(perUnit, LTP × futOvernightGapPct / 100)` |
| 13.6 (FUT) | **`risk_budget`** | Only when `riskBudgetMode` is `"daily"` (the default): `max(0, −realizedPnl) + Σ riskAtStop(all open) + thisRisk > maxDailyLoss`. An open position whose risk is unknown fails closed |
| 14 | PLACE | FUT: `qty = lots × lotSize`, plus the snapshot, `lots`, `lotSize`, `capitalCharge`, `riskAtStop` and `exit`. A FUT symbol always returns from its own block, so it can never reach the EQ capital check |

The order inside step 13 follows a rule: data availability first, then the broker's hard constraint (margin), then the trader's dials.

## 4. Worked examples

NIFTY, 1 lot = 65 units, tick ₹0.10, LTP 25,700, margin ₹1,90,000 per lot. All of these are asserted in `decide.futures.leverage.test.ts` and `side.points.test.ts`.

| Case | Numbers |
|---|---|
| Size | qty 65 · notional 65 × 25,700 = **₹16,70,500** · margin charge (MIS) **₹1,90,000** |
| 1% stop | 257 points → 65 × 257 = **₹16,705** at the stop |
| 60-point stop | 65 × 60 = **₹3,900** |
| NRML margin, 10% carry buffer | 1,90,000 × 1.10 = **₹2,09,000.00** (rounded to paise; the raw float is 209000.00000000003) |
| NRML, 60-point stop, 1% gap allowance | per unit = max(60, 257) = 257 → **₹16,705** (the gap dominates) |
| NRML, 1% stop, 1.5% gap allowance | per unit = 385.5 → **₹25,057.50** |
| 2 lots, 1% stop | **₹33,410** > ₹20,000 per trade → `risk_per_trade` |
| 2 lots, 60-point stop | qty 130 · **₹7,800** at the stop · margin **₹3,80,000** |
| Leverage cap 1× on ₹10L | ₹16.7L > ₹10L → `notional_cap`. At 2×, ₹20L fits |
| Daily budget, maxDailyLoss ₹50,000 | ₹30,000 already lost + ₹17,100 open (BANKNIFTY) + ₹16,705 = ₹63,805 → `risk_budget` |
| Points levels, fill 25,700, 60 / 120 points | LONG: stop **25,640**, target **25,820** · SHORT: stop **25,760**, target **25,580** |
| Off-tick points 60.25 / 120.25 | LONG: stop 25,639.8 (rounded up), target 25,820.2 (rounded down) · SHORT: stop 25,760.2, target 25,579.8 |
| Margin plausibility (one lot ₹16,70,500) | Accepted from ₹83,525 (5%) to ₹16,70,500 (100%). Refused: ₹1.50, and the per-unit ₹2,923 (= 1,90,000 / 65) |
| Basis bound, spot reference 25,600 | Traded LTP accepted from 25,088 to 26,112 (±512 points = 2%). Refused: a bad tick of 100, BANKNIFTY's 57,000 |

## 5. Trader decisions the defaults assume (all fail-closed)

Each of these needs the trader's confirmation (via Prince) before futures go live. Every default refuses to trade rather than guess.

1. **Futures are off by default.** A FUT symbol SKIPs `futures_not_configured` until all of these are set and valid:
   - `futLeverageCap`, `maxRiskPerTrade` and `futMarginBudget` (each > 0);
   - `futLastEntry` and `futExpiryCutoff` (strict HH:MM).
2. **The daily risk budget is ON by default** (`riskBudgetMode` absent = `"daily"`). It requires `maxDailyLoss > 0`; otherwise the result is `futures_not_configured`. The trader must explicitly choose `"off"`.
3. **NRML (carry-forward) needs two more settings:**
   - `futCarryMarginBufferPct`, the margin buffer for overnight revisions;
   - `futOvernightGapPct`, the gap allowance, as a % of LTP. Risk per unit is the larger of the stop distance and the gap allowance.

   0 is accepted as an explicit choice; absent is refused.
4. **The band reference has no default for FUT.** The signal chart is undecided, so `bandRef` must be set (`spot` | `chart_contract` | `traded`). A missing reference LTP is refused.
5. **FUT last entry** = the earlier of `tradingEnd` and `futLastEntry`. The futures window never extends past the equity window.
6. **The expiry cut-off applies only on the contract's own expiry day (IST).** Entries the day before expiry are allowed. An already-expired contract is always refused. To block all of expiry day, set the cut-off to 09:15.
7. **The max-open cap is shared** between equity and futures (open item 11 in `07`).
8. **Lockout and one position are matched by the symbol or its underlying.** A stop-out on any NIFTY contract locks NIFTY for the day, either side.
9. **The margin charge also counts against the morning-confirmed capital** (`insufficient_capital`), on top of the futures margin budget. This keeps the locked rule "total capital re-confirmed each morning" binding for futures.
10. **The leverage cap is measured on entry notional** (qty × entry price), not mark-to-market.
11. **A realised profit does not enlarge the daily risk budget** (`max(0, −realizedPnl)`).
12. **The daily risk budget counts the open risk of equity positions too.** Without a stored `riskAtStop` it is derived as `qty × |entry − stop|`.
13. **Risk at the stop has no slippage or cost allowance.** The ≈15-point round-trip cost and a slippage buffer are not added; `06` §5.3 suggests both. Adding them later is a stricter change.
14. **pct-mode risk uses the current traded LTP**, not the future fill. The actual stop comes from the fill.
15. **Points exits are FUT-only for now.** An EQ symbol in points mode is refused (`invalid_exit_config`).
16. **Margin data older than 600 s is stale** (`futMarginMaxAgeS`; operational). A missing `marginAsOf` is stale. A timestamp up to 5 s in the future is tolerated (caller clock ordering); further in the future is refused.
17. **No NRML (carry-forward) entry on the contract's expiry day, at any time** (decided in review, M5). The position could only be carried into cash settlement. MIS on expiry day keeps the cut-off-time rule (`futExpiryCutoff`).
18. **With a spot or chart-contract band reference, the traded LTP must be within 2% of the reference** (`futMaxBasisPct`, default 2 = NSE's LPP band). The NIFTY basis is tens to ~100 points (≈0.4%), so 2% only catches bad data.
19. **Margin per lot must be 5%–100% of one lot's notional.** NIFTY is ≈11%; anything outside the range is treated as bad data, not as a real margin.

## 6. The `EngineSettings` deviation, and what the store batch must do

**Why.** `src/store/repositories.ts:256` declares:

```ts
const SETTINGS_COLUMNS: { [K in keyof Settings]: { col: string; toDb: (v: Settings[K]) => unknown } }
```

That mapped type keeps the `?` of each key. Adding optional keys to `Settings` makes `SETTINGS_COLUMNS[key]` possibly `undefined`, which breaks `settingsRepo.update` (TS18048 at lines 297 and 299). That file belongs to R2 and was out of F2's scope.

**What F2 did instead.** The new fields live in `FuturesRiskSettings`, and `EngineSettings = Settings & FuturesRiskSettings`. `DecideFn` takes `settings: EngineSettings`. Every existing caller passes a plain `Settings`, which satisfies it, so nothing else changed.

**What the store batch must do to merge it** (F4, or R2's store work):
1. **Schema:** add nullable `settings` columns:
   - `fut_leverage_cap`, `max_risk_per_trade`, `risk_budget_mode`, `fut_margin_budget`, `fut_last_entry`, `fut_expiry_cutoff`;
   - `fut_carry_margin_buffer_pct`, `fut_overnight_gap_pct`, `fut_margin_max_age_s`.

   **No defaults: NULL means "not configured".**
2. **Reads:** `settingsRepo.get` must map NULL → `undefined`, never to 0, `""` or a guessed value. The fail-closed behaviour depends on absent meaning absent. (0 already fails the > 0 checks, but `futOvernightGapPct` and `futCarryMarginBufferPct` accept 0 as an explicit choice.)
3. **Writes:** add a `SETTINGS_COLUMNS` entry for every new key. Either add `-?` to the mapped type (`[K in keyof Settings]-?:`) or keep an entry for every optional key; `toDb` should pass `undefined`/`null` through as NULL.
4. **Types:** fold the fields into `Settings`, e.g. `interface Settings extends FuturesRiskSettings { … }`, and keep `EngineSettings` as an alias (`= Settings`), so `decide()`'s signature and the tests need no change.
5. **Dashboard PUT:** validate the same way the engine does:
   - leverage cap, max risk and margin budget > 0;
   - strict HH:MM for the two times;
   - buffer and gap ≥ 0;
   - `riskBudgetMode` ∈ {daily, off}.
6. **Paper lane:** the webhook already swaps `totalCapital` for `paperTotalCapital`. Decide whether `futMarginBudget` needs a paper twin (`paperFutMarginBudget`) for lane isolation.

## 7. Notes for F4 (wiring) and reviewers

**The webhook / worker must:**
- build `market.instrument`, with `marginAsOf` from the off-hot-path margin cache, plus `underlyingLtp` / `chartContractLtp` for the band reference;
- populate `underlying`, `kind`, `lotSize`, `capitalCharge` and `riskAtStop` on `OpenPosition` (`getActive`).

Until it does, every FUT alert skips as `contract_unresolved` (the safe state).

**Pending rows:**
- `getActive` reports a pending row with `entryPrice` = 0 (when unknown) and `slPrice` = 0.
- A pending row with no `riskAtStop` fails the daily risk budget closed. A pending FUT row with no entry price fails `notional_cap` closed.
- **Fix:** store the intent's `riskAtStop`, `capitalCharge` and an entry estimate on the pending row.

**Both lanes counted:** `openPositions` currently spans both lanes. The margin, notional and risk totals can only over-count, which is the safe direction.

**F4 requirements from the review:**
- **L3 — exits:** for FUT the order manager must derive levels from `intent.exit` and the snapshot tick, `protectiveLevels(side, fill, exit, instrument.tickSize)`. **Never from `slPct` / `targetPct`** in points mode; those are only copied from the config. It must also persist `riskAtStop`, `capitalCharge` and the exit spec on the position, so a restart re-derives the same levels.
- **L6 — lockout:** a FUT stop-out must also record the **underlying** in `day_lockout` (e.g. `NIFTY`, not only `NIFTY1!` or the contract's tradingsymbol). The engine checks both keys for FUT, but an EQ symbol matches by symbol only, and a lockout stored under a contract tradingsymbol would not lock the next contract after a roll.
- **M4 — notional:** open-position notional is taken **at entry** (`qty × entryPrice`), not marked to market. Notional is qty × price on either side, so any position whose price has risen since entry is under-counted against the leverage cap, long or short (a fall over-counts). If MTM is wanted, F4 passes a current notional per position (a new optional field) and the gate uses it.
- **Tick sanity:** with a spot or chart-contract band reference, the only check on the traded LTP is the basis bound (`futMaxBasisPct`, default 2%). F4 should also refuse a stale traded tick (tick age), as the equity feed does.
- **EQ with a non-traded band reference** is refused (`band_ref_invalid`, step 4d'), so equity can never skip the check on the price that sizes it.

**Dashboard (F6):** `web/app/lib/latency.ts` needs trader-facing labels for the 10 new reasons.

**Out of F2's scope, as briefed:** `rearmPlan`, `decideRoll` and `shiftLevels` (`07` §3.2, items 4–5 of §4 F2).

## 8. Review round 1 fixes (`613844c` tests, `29a01ae` fix)

| Item | Fix | Reason on failure |
|---|---|---|
| H1 | FUT requires `totalCapital` finite and > 0 and `deployedCapital` finite and ≥ 0. A NaN previously made the capital and leverage checks pass | `insufficient_capital` |
| H2 | With bandRef `spot` / `chart_contract`, the traded LTP must be within `futMaxBasisPct` (default 2%) of the reference. Previously ltp 100 placed with ₹65 of risk instead of ≈₹16.7k | `outside_price_band` |
| M1 | Margin age must be within −5 s … `futMarginMaxAgeS`. A future-dated `marginAsOf` was fresh forever | `margin_unavailable` |
| M2 | `marginPerLot` must be 5%–100% of one lot's notional | `margin_unavailable` |
| M3 | An unknown `kind` is refused instead of falling into the EQ path | `futures_not_configured` |
| M5 | No NRML entry on the contract's expiry day, at any time (trader decision #17) | `expiry_cutoff` |
| L1 | A FUT symbol always returns from its own step-13 block | `contract_unresolved` (defensive; unreachable after 4e) |
| L2 | Expiry validated by a `Date.UTC` round-trip | `contract_unresolved` |
| L4 | `capitalCharge` and `riskAtStop` rounded to paise, once, in `sizeFutures` (the gates and the intent agree) | — |
| Golden gap | EQ lockout and one-position match by symbol only; golden cases with open FUT rows and stray `underlying` / `kind` / NaN charges | — |
| L3 / L6 / M4 | F4 requirements recorded in §7 | — |

