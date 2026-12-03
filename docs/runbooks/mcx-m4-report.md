# MCX M4 report: the decision engine for MCX commodity futures

Branch `feat/v2-mcx-m4`, from M1's final `5437c79`. Not pushed. Scope: `docs/research/2026-12-03-mcx/03-mcx-code-impact.md` §4 "M4" (with §2.2, §3.4, §3.5, §3.9). Only `src/engine/*` and its tests were changed. Nothing contacted Angel or production.

**MCX stays shut in live.** `mcxEnabled` is absent (= off) everywhere, so every MCX entry SKIPs `segment_disabled`. No caller yet sets `symbolConfig.exchange` or `market.mcxDay`, and no MCX settings are stored. An NSE or NFO symbol decides byte-for-byte as before.

## 1. Results

`feat/v2` 53c6d5e (with v3) is merged in at `21fea05`. The two conflicts were the `SkipReason` list (v3's reasons, then M4's) and the `decide.ts` header (both blocks); the body auto-merged. The v3-on-MCX tests came next (`79ffe96`, red: 8 of 13 failed), then the close-window fix (`61bb95d`).

| Check | Result |
|---|---|
| `bun run test:core` (after the merge and the fix) | **PASS**: batch 283 files, **3835 pass, 0 fail**, 1 skip; typecheck clean; latency lane 10 pass. `feat/v2` 53c6d5e's gate was 3690; the +145 are M4's 132 + 13 new tests |
| `tests/unit/decide.mcx.test.ts` | 132 pass |
| `tests/unit/decide.mcx.v3.test.ts` | 13 pass (8 failed before the fix) |
| Every existing engine test (`decide.*`, `side*`, v3's `decide.v3`, M1's `mcx.*`) | pass, **unmodified** |
| The F2 golden (`decide.futures.golden.test.ts`: EQ byte-identical to the frozen pre-F2 engine) | pass, unmodified |
| NFO byte-identical with every MCX setting and an MCX day present (11-case grid, JSON-compared) | pass |
| M1's gate-2 test (`mcx.gates.test.ts`: an MCX snapshot on an exchange-less symbol → `contract_unresolved`) | pass, unmodified |

Golden days were not run: the change is the pure engine only, and `test:core` covers it.

Review (`review-mcx-m4`): **APPROVED_WITH_NITS** at `18fc39d`, no wrong-trade bug. The review fixes are in `8d577c7`: the close window ends at M2's `latestSquareOff`, the `contractResolved` spec cross-check, the `covered` gate, the shared `istMinutesOfDay`, and this report.

## 2. What the engine does with an MCX symbol

An **MCX symbol** is a FUT symbol whose config names `exchange: "MCX"`. Its segment comes from the **config**, never from the snapshot. A symbol without `exchange` is exactly today's NSE / NFO symbol.

The MCX gauntlet (`src/engine/decide.ts` header; tests: `tests/unit/decide.mcx.test.ts`):

| Step | Skip reason | MCX rule |
|---|---|---|
| 4s (new) | `segment_disabled` | `mcxEnabled !== true`. Runs right after the symbol gate, before any MCX setting, contract or time is read. |
| 4c | `futures_not_configured` | `mcxConfigured`: the **shared** futures dials (`futLeverageCap`, `maxRiskPerTrade`, `riskBudgetMode` + `maxDailyLoss`, `futMarginMaxAgeS`), `mcxMarginBudget > 0` (absent / 0 = refused), well-formed `mcxEntryStart` / `mcxLastEntry` / `mcxMaxBasisPct` when set, whole lots, and a band reference. NFO's `futMarginBudget` / `futLastEntry` / `futExpiryCutoff` are **not** needed. This step also refuses an exchange that does not fit the kind, for every symbol: EQ takes NSE / BSE, FUT takes NFO / MCX. |
| 4c' | `fut_carry_disabled` | MCX NRML is **always** refused, whatever `futCarryEnabled` says. MCX has no carry-forward. |
| 4d' | `band_ref_invalid` | `bandRef: "spot"` on MCX (a commodity has no spot). `traded` and `chart_contract` are accepted. |
| 4x (new) | `exchange_mismatch` | A FUT symbol that names its exchange is handed a snapshot on another exchange. A legacy FUT row with no `exchange` is NFO and keeps today's `contract_unresolved` for a non-NFO snapshot (M1's gate-2 test, unmodified). |
| 4e | `contract_unresolved` | `contractResolved(inst, cfg, today, settings)` accepts MCX **only** when all of these hold: MCX is enabled; the snapshot has an explicit, usable `qtyUnit` **and** `pointValue` (never NFO's default of 1); the underlying is in M3a's reviewed table (`MCX_UNDERLYINGS`) and the snapshot agrees with its spec (`qtyUnit`, `pointValue === pointValuePerQtyUnit`, `lotSize === lotsizeExpected`; review: a point value 10× too low would otherwise understate every ₹ gate 10×); `noEntryFrom` is a real date, not after the expiry, and today is **before** it. So the engine refuses any contract inside its roll window, inside Angel's pre-tender block, or **on its expiry day (the whole day)**. The pre-M4 3-argument call never resolves MCX. |
| 5 | `stopped_out_today` | Matches the symbol, `FUT:MCX:<underlying>`, and (on the safe side) a legacy `FUT:<underlying>`. NFO is unchanged: `FUT:<underlying>` only, never `FUT:MCX:…`. |
| 8 | `outside_hours` | The MCX window of the date (`src/engine/mcx.ts`). NSE's `tradingStart` / `tradingEnd` / `futLastEntry` are never read. |
| 8a | `expiry_cutoff` | NFO only. MCX's expiry day is already refused at 4e. |
| 12 | `outside_price_band` | The basis bound for a `chart_contract` band reads `mcxMaxBasisPct` (default 2) for MCX and `futMaxBasisPct` for NFO, never each other's. |
| 13 | `insufficient_margin` | The margin budget is **per segment** (see §2.3). |

### 2.1 Hours: the MCX entry window of a date

The engine has no MCX calendar. The **caller** passes the date's times as `market.mcxDay`: exactly `mcxDayTimes(istDate(now), offsets)` from M2, or null when that returns null. An MCX entry at minute `now` (both ends inclusive) needs **all** of the following:

- `mcxDay.date` is the decision's IST date, and the day data is well-formed. Otherwise the entry is refused (fail closed).
- The day is **covered** (M2's `covered`: its holidays, close and devolvement status are published and verified). An uncovered day takes no new entry at any minute: the engine never trades on a guessed calendar.
- `now` is at or after the **later** of the trader's `mcxEntryStart` (default **09:15**) and M2's `entryStart` (09:15; **17:15** on an evening-only day).
- `now` is at or before the **earliest** of:
  - the trader's `mcxLastEntry` (default **22:30**);
  - M2's `lastEntry` (Angel's cut-off − the offset, 70 min by default);
  - Angel's cut-off − **33 min**. This hard floor is the latest last entry M2's validator can produce. A test pins it to M2's constants.
- `now` is inside one of the day's sessions.

With the default settings and offsets (table-driven test, every boundary minute):

| Day | MCX close | Angel's cut-off | Our square-off (M2) | Entries |
|---|---|---|---|---|
| US winter, normal (9 Dec 2026) | 23:55 | 23:40 | 23:00 | 09:15 – **22:30** |
| US winter, devolvement (16 Dec 2026) | 23:55 | 23:10 | 22:30 | 09:15 – **22:00** |
| US summer, normal (10 Jun 2026*) | 23:30 | 23:15 | 22:35 | 09:15 – **22:05** |
| US summer, devolvement (24 Jun 2026*) | 23:30 | 22:45 | 22:05 | 09:15 – **21:35** |
| Evening-only day (17 Dec 2026†) | 23:55 | 23:40 | 23:00 | **17:15** – 22:30 |
| Morning-only day (18 Dec 2026†) | 17:00 | 16:45 | 16:05 | 09:15 – **15:35** |
| Full MCX holiday (25 Dec), Saturday | — | — | — | none |
| **Not covered** (e.g. 24 Nov 2026, New Year 2026, any day from 1 Jan 2027 for now) | | | | **none** |

\* The test calendar declares June 2026's devolvement days. The built-in list only knows 3 Dec 2026 – 29 Jan 2027, and every unknown day is "assumed" to be a devolvement day (the early side).

† Test holidays declared inside the covered range. The real holiday halves (Guru Nanak on 24 Nov 2026, New Year 2026) fall before the devolvement data begins, so M2 does not cover them, and the engine refuses entries on them.

**Consequence for live (Prince):** MCX's 2027 holiday list is not published, so M2 covers no date after 31 Dec 2026. With MCX enabled, MCX entries stop on 1 Jan 2027 until `MCX_HOLIDAYS` and `MCX_CALENDAR_COMPLETE_UNTIL=2027-12-31` are set from MCX's circular (expected mid-December; 00-facts §5 upkeep). The same happens after 29 Jan 2027 until the scrip-master devolvement hook (`setMcxDevolvementFromMaster`) is wired.

A second test sweeps every date from 3 Dec 2026 to 31 Jan 2027 and checks the window ends at min(22:30, M2's `lastEntry`). Nothing is entered at our square-off, at Angel's cut-off, at the close, or after midnight.

### 2.2 The contract: the roll / tender window

`InstrumentContext.noEntryFrom` (new; MCX only, **required** there) is the first IST date on which no new entry may open in the contract. The caller takes it from M3a's `mcxContractStatus`: `firstRollDay ?? firstBlockedDay ?? expiry`. M3a picks the next contract; the engine refuses a restricted one if it is handed one. The field is never copied onto the intent's snapshot.

### 2.3 Money

- **`pointValue` in every ₹ gate.** Risk at the stop, the notional cap and margin plausibility use it on the new entry (M1's `sizeFutures`). The notional cap and open risk use it on open positions. Tests cover GOLDM (0.1 per unit: risk ₹13,000, not ₹1.3 L; a correct ₹90k margin is plausible only with the multiplier), GOLD (100 per unit, 1 kg lot), ZINC (1000 per unit), and `qtyUnit: "lots"` (the broker quantity counts lots).
- **The margin budget per segment.**
  - An MCX entry is charged against `mcxMarginBudget` and the open MCX rows' charges.
  - An NFO entry is charged against `futMarginBudget` and the open non-MCX rows' charges.
  - A row's segment is the new `OpenPosition.exchange`. A row of **unknown** exchange counts against **both** budgets (the safe side, and today's behaviour for every row).
  - An unknown charge on a row of the segment is `margin_unavailable`. An MCX row's unknown charge does not block NFO.
- **Shared across segments:**
  - the leverage (notional) cap;
  - `maxRiskPerTrade`;
  - the daily risk budget and `maxDailyLoss`;
  - the max-open cap;
  - the confirmed capital (`insufficient_capital`).

  It is one account's money and one risk appetite (03 §3.5).
- `openPointValue(p)`: an open row's ₹ per point. The caller already resolved it from the stored snapshot. Absent = 1, except on a row the caller marks MCX, where absent = unknown. For a row without `exchange` it is exactly M1's `pointValueOf(p)`.

### 2.4 v3 on MCX

v3 (`signalMode: "v3_long_short_exit"`, merged from `feat/v2` 53c6d5e) works on MCX symbols too. Tests: `tests/unit/decide.mcx.v3.test.ts`. The gate order after the merge is: the symbol gate, the v3 close path (4v), v3's entry-side checks (delayed chart, `enabled`, `bar_time_invalid`), then M4's `segment_disabled` and the rest. M5's own resolution (`feat/v2-mcx-m5` 6f1ded8) has the same order.

- **A close** is an EXIT, or the close half of a REVERSE. It reduces risk, so no entry gate applies: not `mcxEnabled`, not the MCX settings, not the kill switch, the daily-loss halt or the day's coverage. On MCX it needs the MCX **session, up to M2's `latestSquareOff`** (`mcxCloseWindowOpen`). That is Angel's cut-off minus the 60 s square-off margin, rounded down: 09:00 – 23:38 on a winter day, 09:00 – 23:08 on a winter devolvement day, nothing on a closed day. From the cut-off Angel accepts no fresh intraday order and its RMS owns the position (00-facts A8); review: never AT the cut-off.
  - Before this fix, v3's close path used NSE's `tradingStart..tradingEnd`, which would have refused an MCX EXIT at 20:00.
  - NSE / NFO symbols keep `tradingStart..tradingEnd`.
- **An entry** (and a reversal's new side, decided again once flat) runs every MCX gate: `segment_disabled`, the MCX hours, the margin budget, the roll window.
- **v3's points stop** (default 30) is × `pointValue` at the stop: CRUDEOIL 100 × 30 × 1 = ₹3,000; GOLDM 100 × 30 × 0.1 = ₹300. **The trader should set `slPoints` per commodity.** 30 points is ₹3,000 on a CRUDEOIL lot but ₹300 on GOLDM, where 30 points is about 0.02% of the price.
- A delayed MCX chart (`{{exchange}}` `MCX_DLY`) opens nothing (`delayed_data_alert`), like any other. Its EXIT still closes (v3's rule).
- The supervisor's trading window (`src/execution/supervisor.ts`) is not engine code. It is left for M7.

## 3. New types and exports (`src/engine/*`)

- `SymbolConfig.exchange?: InstrumentExchange`
- `InstrumentContext.noEntryFrom?: string`
- `McxDayContext` (`date`, `sessions`, `brokerCutoff`, `latestSquareOff`, `entryStart`, `lastEntry`, `covered`: a structural subset of M2's `McxDayTimes`) and `MarketContext.mcxDay?: McxDayContext | null`
- `McxSettings` (`mcxEnabled`, `mcxEntryStart`, `mcxLastEntry`, `mcxMarginBudget`, `mcxMaxBasisPct`), folded into `EngineSettings`
- `OpenPosition.exchange?: InstrumentExchange | null`
- `SkipReason`: `segment_disabled`, `exchange_mismatch`
- `futures.ts`:
  - `lockoutKeyFor(underlying, exchange?)`
  - `symbolSegment`, `knownSymbolExchange`, `mcxConfigured`
  - `contractResolved(…, settings?)`
  - `basisWithinBound(…, segment?)`
  - `openPointValue`, `chargesSegment`
  - `DEFAULT_MCX_MAX_BASIS_PCT`
- `mcx.ts` (new):
  - `mcxEntryWindowOpen`, `mcxCloseWindowOpen`
- `futures.ts` also exports `istMinutesOfDay`, moved from `decide.ts` and shared with `mcx.ts`.
  - `DEFAULT_MCX_ENTRY_START`, `DEFAULT_MCX_LAST_ENTRY`, `MCX_MIN_LAST_ENTRY_BEFORE_CUTOFF_MIN`

`decide()` keeps its signature.

## 4. Defaults the trader must confirm (via Prince)

| # | Setting | Default in the engine | Note |
|---|---|---|---|
| 1 | `mcxEnabled` | off | Turned on only after the paper period (03 §7 trader item 13) and M5–M7. |
| 2 | `mcxMarginBudget` | **0 = every MCX entry refused** | The trader sets a ₹ figure, confirmed each morning with the capital (03 §7 item 7). Required if Angel keeps commodity funds as a separate ledger. |
| 3 | `mcxEntryStart` | 09:15 | MCX's 09:00 open + 15 min. On an evening-only day, entries start at 17:15 (M2's offset). |
| 4 | `mcxLastEntry` | 22:30 | Also capped per date at Angel's cut-off − 70 min (M2's offset). Result: 22:30 in winter, 22:05 in summer, 22:00 / 21:35 on a devolvement day, 15:05 on New Year. |
| 5 | The expiry day / roll window | **no new entry at any time on a contract's expiry day**, nor from `noEntryFrom` | Unlike NFO there is no expiry-day cut-off time: the whole day is refused, and entries trade the next contract (M3a). M3a's defaults: roll 1 trading day; delivery commodities blocked 5 trading days before the tender period (Angel's rule, UNVERIFIED). |
| 6 | `mcxMaxBasisPct` | 2% | No MCX month-spread data was measured. Natural gas in a roll window may need it wider (03 §6 item 9). |
| 7 | Shared dials | one leverage cap, one ₹ risk per trade, one daily max-loss, one max-open cap, **one margin max age (`futMarginMaxAgeS`, default 600 s)** | 03 §7 items 5–6 (recommended: shared). The margin age is shared with NFO (§3.5 proposed an `mcx_margin_max_age_s`; not built). For Prince: the MCX margin cache must be refreshed through the evening, or every MCX entry after 10 minutes without a refresh SKIPs `margin_unavailable`. |
| 7a | Day coverage | no MCX entry on a day M2 does not cover | See §2.1: the 2027 holiday list (by 1 Jan 2027) and the devolvement hook (by 29 Jan 2027). |
| 8 | Exposure grouping | CRUDEOIL and CRUDEOILM (GOLD / GOLDM) are **separate** underlyings | Separate lockout and one-position keys. Grouping them is a trader decision (03 §7 item 8), not built. |
| 9 | Band reference | `traded` or `chart_contract`; `spot` refused | |
| 10 | MCX carry-forward | refused | No setting exists. |

## 5. What later batches must wire (outside the engine)

- **M5 (webhook / worker):**
  - read `symbolConfig.exchange` from the symbols row;
  - pass `market.mcxDay = mcxDayTimes(istDate(now), the trader's offsets)` (null when M2 returns null);
  - build the MCX `InstrumentContext` with `qtyUnit` / `pointValue` **only when confirmed** (canary C2/C3; M3a's `MCX_SPEC_UNVERIFIED`) and `noEntryFrom` from `mcxContractStatus`;
  - store and resolve the `mcx_*` settings.
- **The caller's MCX day:** `market.mcxDay` must carry M2's `latestSquareOff` and `covered`. Passing `mcxDayTimes(...)` as is does this.
- **Open positions (logged by the review for M5–M7):** `src/store/repositories.ts` `f2Fields` / `toOpenPosition` should set `OpenPosition.exchange` from `inst_exchange`. Until then every FUT row counts against both budgets, which is safe but double-counts.
- **Lockout writers (logged by the review for M5–M7):** `src/execution/orderManager.ts` (`lockoutKeyFor(pos.instrument.underlying)`), `futuresReplay.ts` and `mcxReplay.ts` should pass the exchange, so they write `FUT:MCX:<u>`. Until then they write `FUT:<u>`, which the engine also honours for MCX.
- **M8 (dashboard):** labels for `segment_disabled` and `exchange_mismatch` in `web/app/lib/trader-labels.ts`.
- **M9 (backtest):** `src/backtest/mcxReplay.ts` still presents MCX to the engine as an NFO-shaped snapshot in ₹-per-point units (its header, point 3). It can now switch to the real path:
  - config `exchange: "MCX"`;
  - `mcxEnabled` and `mcxMarginBudget`;
  - `market.mcxDay` = its `dayTimes(date)`;
  - an MCX snapshot with `qtyUnit` / `pointValue` / `noEntryFrom`.
- **One-position rule:** it still matches a FUT symbol by underlying across exchanges (an MCX "GOLD" and an NFO "GOLD" would block each other). No such NFO underlying is traded; over-blocking is the safe side.
