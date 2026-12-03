# MCX batch M3b report: live instruments, quantity and scrip refresh

Branch `feat/v2-mcx-m3b`, from M1's final 5437c79, with `feat/v2` d9853e8 merged in, then `feat/v2` 75a9068
(M7a, R5, test tiers) merged in for the M7a hand-off (§2.5). Not pushed.

Scope: `docs/research/2026-12-03-mcx/03-mcx-code-impact.md` §2.4, §3.2, §3.8, §3.9, §4 "M3" (items 1–4)
and the M2 carry-over "each scrip refresh calls `setMcxDevolvementFromMaster`".

**Nothing here makes MCX tradable.** The three gates are unchanged: `TRADED_EXCHANGES` is still NSE + NFO,
the engine's `contractResolved` still accepts NFO only, and the dashboard list is still the four NSE
indices. Because production builds its resolver and refresher from `TRADED_EXCHANGES`, none of the MCX
loading, validation, window or calendar logic below runs in production until M7 adds MCX there.
The one exception is the devolvement hook, which runs on every scrip load and only feeds the MCX calendar.

## 1. Results

### 1.1 Final (after merging `feat/v2` 75a9068 and the M7a hand-off)

| Check | Result |
|---|---|
| New tests alone ×5 (`--rerun-each=5`: mcx.instruments, futuresContracts.mcx, mcx.scripRefresh, mcx.m3b.dailyChecks, worldScripMaster) | 260 pass, 0 fail |
| `bun run test:core` | `batch (8 workers) 29.6 s 267 files, 3467 pass, 0 fail, 1 skip` · `typecheck (tsc) clean` · `latency lane (serial) 5 files, 10 pass, 0 fail` · wall 37.7 s |
| `bun run test:sims` (both golden days, skip clock) | **PASS** equity (59.9 s) and futures (62.4 s). Unexplained P1s: none on either day. Required P1s that never fired: none. |
| `bun run test:web` | **Not run.** `web/node_modules` is missing in this worktree, and agents do not install packages. The only `web/` change is one label string in `web/app/lib/trader-labels.ts`; the core `notify.catalogue` test imports that map and passes. |

### 1.2 First hand-over (before the second merge)

| Check | Result |
|---|---|
| `bunx tsc --noEmit` (after the merge) | clean |
| `bun test --parallel=4` from the root (after the merge) | **3230 pass, 0 fail** (245 files) |
| Futures golden day `bun scripts/sim-run.ts --day futures`, run 1 | All 7 scenarios (F01–F07), the morning checks and invariants I1–I7 + inbox I3 **pass**, but the run **FAILED** on one unexplained P1, `supervisor_stale` at 13:43:19 sim time, inside a 100× warp segment. |
| Futures golden day, run 2 (same code) | **PASS**. P1s: `calendar_coverage_low`, `fut_margin_unavailable`, `margin_refresh_failed`, all explained by the scenarios. Unexplained P1s: none. |

About run 1: R4 documented `supervisor_stale` as load-sensitive in the sim. In a 100× warp, 60 s of sim
time is 600 ms of wall time, so a slow pass trips it (`docs/runbooks/r4-report.md` §11). The host had a
load average of about 4.8, with other builders running suites and sims in parallel. M3b touches nothing on
the supervisor path; its only runtime effect on an NSE/NFO sim day is the boot-time devolvement hook,
which feeds the MCX calendar only. The identical re-run passed. This is reported as a load flake, not
fixed or hidden.

Safety: nothing contacted Angel (including the public scrip-master URL) or production. Every test uses
the committed 3 Dec 2026 master excerpt (`tests/fixtures/mcx/scripmaster-mcx-excerpt.json`) or in-memory
rows, and the refresh tests use an injected `fetch`. `.env` and `/home/prince/BasTrade/data` were not touched.

## 2. What was built

### 2.1 The scrip master loads MCX FUTCOM rows (`src/broker/instruments.ts`, `src/broker/mcxInstruments.ts`)

- When `buildResolver(rows, exchanges)` is asked for `"MCX"`, it collects the `exch_seg "MCX"` +
  `instrumenttype "FUTCOM"` rows and indexes them with M3a's `parseMcxMaster`. `exch_seg` is checked
  first, so the NCO rows that share 18 names (CRUDEOIL, GOLD, GOLDM, ZINC, …) never load. MCX options,
  COMDTY, the MCX index future and test rows (`…NSETEST`) never load either.
- Validated contracts are keyed `MCX:<token>` in `byKey`. The NFO name-only list (`resolveFuture`) is
  untouched, so an MCX name can never merge into it: `resolveFuture("CRUDEOIL")` still throws.
- **Spec cross-check:** M3a's master validation compares every row with the spec table (lotsize, tick,
  symbol, expiry, unique tokens). One bad row poisons that commodity only. Its tokens are not indexed,
  `resolveMcxFuture` refuses it with `master_invalid`, and other commodities still trade. The build never
  throws. `mcxMasterIssue(master)` turns the problems into the P1 payload `mcx_master_invalid`
  (underlyings + per-row reasons). It is raised at boot (`src/index.ts`, after the master loads) and after
  a refresh (once a day). It has a trader label in `web/app/lib/trader-labels.ts`.
- `countMcxFutcom(rows)`: MCX FUTCOM rows only. This is the refresh's plausibility count.

### 2.2 Live resolution (`InstrumentResolver.resolveMcxFuture`)

- `resolveMcxFuture(underlying, onDate, rule?)` accepts `"CRUDEOIL"` or `"MCX:CRUDEOIL"`. It runs M3a's
  `resolveMcxFuture`, which applies Angel's pre-tender block, the roll days, `nth` 1/2 and an explicit
  contract. Trading days are counted on **M2's real McxCalendar** (`mcxResolverCalendar(mcxCalendar())`)
  unless the rule passes a calendar. It throws M3a's `McxError` codes. A resolver built without MCX
  (production) throws `MCX futures are not loaded`.
- `mcxResolverCalendar` passes the calendar's `isTradingDay` and uses `min(holidaysCompleteUntil,
  dataUntil)` as `completeUntil`. `McxCalendar.completeUntil` also folds in close-time and devolvement
  coverage, and those never change whether a day trades: using it would add the incomplete-calendar
  buffer day for unrelated reasons, for example after a partial devolvement derivation.
- The result is a broker `Contract` (`mcxContractOf`) with `exchange "MCX"`, `kind "FUT"`,
  `instrumentType "FUTCOM"`, tick in rupees, `lotSize`, `freezeQty`, `qtyUnit` and `pointValue`, so
  M1's `snapshotOf` carries them to a position unchanged:

  | Commodity | lotSize | tick | qtyUnit | pointValue (per qty unit) | freezeQty |
  |---|---|---|---|---|---|
  | CRUDEOIL | 100 | ₹1 | units | 1 | 10,000 |
  | GOLD | 1 | ₹1 | units | 100 | 10 |
  | GOLDM | 100 | ₹1 | units | 0.1 | 10,000 |
  | ZINC | 5 | ₹0.05 | units | 1000 | 100 |

- `freezeQty` is passed through as the master/spec maximum order size, with no "+1". M1 caps one order
  at `freezeQty − 1`, which is conservative (M7 carry-over: revisit after the canary).
- `DeferredResolver` forwards `resolveMcxFuture` and `mcxMaster()`. `mcxMaster()` is null before boot
  and when MCX is not loaded.
- **Not wired into callers.** The alert worker, the feed plan, `futuresView` and the margin cache still
  call only the NFO `resolveFuture`. Choosing MCX per symbol needs the alert contract's `exchange` (M5).
  Opening the path is M7's job, together with the gates.

### 2.3 The refresh (`src/broker/scripMasterRefresh.ts`)

MCX counts as enabled when the refresher's `exchanges` include `"MCX"` (production: not until M7). Only
then:
- **Validation:** the download must have MCX FUTCOM rows and at least `minMcxFraction` (default 0.9) of
  the previous master's (boot baseline: `noteMcxFutures`). Every enabled MCX symbol that the master in
  use resolves today must still resolve in the new master. Otherwise the refresh is refused: the old
  master stays and P1 `scrip_master_refresh_failed` names the lost symbols. A symbol the master in use
  cannot resolve either is not a regression and does not block the refresh.
- **A poisoned commodity that no enabled symbol needs** does not block the refresh. The master is
  applied and P1 `mcx_master_invalid` is raised once a day.
- **Window:** the daily run ends at `min(SCRIP_REFRESH no-later-than (09:15), the MCX open of the day)`,
  which is 09:00 on a normal day. It never runs mid-session.
- **Days:** the daily run happens on NSE ∪ MCX trading days, so an NSE holiday with an MCX evening
  session (for example 24 Nov 2026) gets its refresh.
- **The enabled MCX symbols** (`enabledMcxFutures`, wired in `index.ts`) are the enabled FUT symbols
  named by a TradingView MCX ticker (`MCX:CRUDEOIL1!` → nth 1, `MCX:GOLD2!` → nth 2,
  `MCX:GOLDMF2027` → explicit contract). Until M5 adds `exchange` to the symbol config, the `MCX:` prefix
  is what marks an MCX symbol. A positive `rollDaysBeforeExpiry` becomes the roll days. Otherwise M3a's
  default (1) applies, because NFO's default of 0 would be refused for delivery commodities.

With MCX disabled (production today), the refresh behaves exactly as before. `isTradingDay`, the 09:15
end, and the NSE/NFO validation are the same code path, and the MCX tests cover this.

**Devolvement days (the M2 carry-over).** After every successful refresh, MCX enabled or not, the
refresher calls `mcxDevolvement(rows, today)`. `index.ts` wires that to `refreshMcxDevolvement`, which is
`setMcxDevolvementFromMaster(devolvementFromMaster(optionRows, today, { previous }))`. The boot master
feeds it too (`index.ts` `onRows`). It only changes the MCX calendar, and NSE never reads that (M1's
`NSE_ONLY` calendars). A throw is logged (`mcx_devolvement_refresh_failed`) and never fails a refresh or
the boot. It is a dependency rather than a hard-coded call so that tests do not leak process-global
calendar state; a test checks that `index.ts` wires it.

### 2.4 `futuresContracts.ts` generalised (recorder, canary)

- A futures name is a bare NFO underlying (`"NIFTY"`, as before) or `"MCX:<underlying>"`
  (`parseFuturesName`). `FutureContract.exchange` is `"NFO" | "MCX"`, `exchangeType` is `2 | 5` (mcx_fo),
  and `instrumentType` adds `"FUTCOM"`.
- `pickFutures(rows, { exchange, underlying, today, count })` picks NFO FUTIDX or MCX FUTCOM.
  `pickIndexFutures` now delegates to it and stays NFO-only, with identical answers.
  `extractFuturesRows` keeps MCX FUTCOM rows for `MCX:` names. A bare name still means NFO.
- The tick recorder accepts `RECORDER_FUT_UNDERLYINGS=NIFTY,MCX:CRUDEOIL` and records the MCX near and
  next contracts on exchangeType 5. The canary's MCX mode keeps M0's own picker (`src/canary/mcx.ts`,
  which also covers MCX FUTIDX and a days-to-expiry floor). Its NFO mode is unchanged.

### 2.5 The M7a hand-off (`src/bootstrap.ts`)

- `new McxDailyChecks({ db, now, master: () => cfg.resolver.mcxMaster?.() ?? null })`. The daily
  review-date check reads the MCX index of the resolver in use: the boot load, or the last refresh,
  through `DeferredResolver`. It is null while MCX is not a traded exchange, which is when M7a's checks
  are silent anyway. With MCX enabled, it no longer pages P2 `mcx_review_check_failed` every day.
- Check (b), `mcx_devolvement_expected_missing`, reads `mcxDevolvementFromMaster()` by default. M3b's
  scrip loads (boot + every refresh) feed it through `refreshMcxDevolvement`.
- Tested in `tests/integration/mcx.m3b.dailyChecks.test.ts`, against M3b's real resolver and refresh hook:
  - with the master: no page;
  - without one: P2;
  - with a partial master (the excerpt has options for CRUDEOIL and GOLDM only): P1 naming the missing
    underlyings;
  - plus the bootstrap wiring itself.

### 2.6 The sim world (`src/sim/world.ts`, `src/sim/angelSim.ts`)

- A sim day with no MCX FUTCOM row gets one inert row, exactly like the inert NFO FUTIDX row from 23a91b2.
  Its values are `SIMCOM<DD><MMM><YY>FUT`, token 99990002, expiry a year after the sim day, and a name
  outside the MCX spec table, so it can never resolve or trade. Once MCX is enabled (M7), the refresh's
  "no MCX FUTCOM rows" check can therefore never fail a golden day.
- angel-sim maps `MCX` to exchangeType 5, so an MCX token never lands in the NSE (1) token map.

## 3. Tests (TDD: failing tests 6edbcd1 → implementation dae52f4; hand-off: failing test → wiring 32a6383)

| File | Covers |
|---|---|
| `tests/unit/mcx.instruments.test.ts` (new) | MCX FUTCOM rows load keyed `MCX:<token>` with tick/lot/freeze/qtyUnit/pointValue. NCO tokens never load. **A name on two exchanges** (CRUDEOIL MCX vs NCO) resolves to MCX only, and never into the NFO list. Agri/GOLDTEN/options/COMDTY/FUTIDX are ignored, and test rows are dropped. **CRUDEOIL monthly** (front, roll on expiry day, nth 2). **GOLD bi-monthly** (Dec blocked on 3 Dec → Feb; next = Apr). **A tender-window date** (GOLDM on 4 Jan 2027 → Feb; naming Jan → `restricted`; the 23 Dec block). The default calendar is the process McxCalendar (an extra holiday moves the window), and a rule calendar wins. The snapshot carries GOLDM 0.1 / ZINC 1000 / GOLD 100 / CRUDEOIL 1, and freezeQty passes through. A lotsize mismatch poisons GOLDM only, never throws, and `mcxMasterIssue` gives the P1 payload. Gate: TRADED_EXCHANGES keeps no MCX. NSE/NFO are identical with or without MCX. DeferredResolver forwards. Devolvement derivation, `previous` and the no-MCX master. `enabledMcxFutures`. |
| `tests/integration/mcx.scripRefresh.test.ts` (new) | **MCX enabled:** good download applied and devolvement hook called; no FUTCOM rows → refused; < 90% → refused; an enabled MCX underlying lost → refused, naming it; not-a-regression; a poisoned unused commodity → applied + one P1 a day; window ends 09:00; union days (24 Nov 2026 runs; Saturday does not). **MCX disabled:** no MCX rows → applied; a poisoned MCX row → no alert; the devolvement hook still runs; window 09:15; an NSE holiday is skipped. Also checks the `index.ts` wiring. |
| `tests/unit/futuresContracts.mcx.test.ts` (new) | `parseFuturesName`; MCX picks (exchangeType 5, FUTCOM, never NCO/options/FUTIDX); the NFO default equals `pickIndexFutures`; `extractFuturesRows` with `MCX:` keys; the recorder records MCX on type 5. |
| `tests/integration/mcx.m3b.dailyChecks.test.ts` (new) | The M7a hand-off: McxDailyChecks with M3b's resolver master (no page) or none (P2); the refresh hook's partial derivation → P1 `mcx_devolvement_expected_missing`; bootstrap's wiring. |
| `tests/sim/worldScripMaster.test.ts` | Equity and NFO days carry one inert MCX FUTCOM row that M3a's master ignores. |
| `tests/unit/mcx.gates.test.ts` | GATE 1 rewritten: the gate is that production builds from `TRADED_EXCHANGES`, which keeps no MCX. Asking for MCX now loads it (M3b's job), and the NFO name-only lookup still never sees it. |

## 4. Carried forward

- **Before merging into `feat/v2`:** run `bun run test:web` on this branch once `web/node_modules` is
  present (one label was added).
- **M5/M7:** wire `resolveMcxFuture` into the alert worker, the feed plan (`feedSubscriptions` /
  `enabledSymbolLabels` / `futuresContractsToday`), `futuresView` and the margin cache, keyed by the
  symbol's exchange; then open the gates. Until then `enabledMcxFutures` reads the `MCX:` ticker prefix.
- **M7:** if `SCRIP_REFRESH_AT` is set to 09:00 or later with MCX enabled, the daily window is empty and
  only the boot catch-up refreshes. Validate it together with the other MCX times.
- **Done by M7a, now fed by M3b (§2.5):** the P1 `mcx_devolvement_expected_missing` and the
  `reviewedThroughExpiry` P2/P1 warnings (`src/execution/mcxChecks.ts`).
- The canary's MCX picker (`src/canary/mcx.ts`) could move onto `pickFutures` once MCX FUTIDX and its
  days-to-expiry floor are wanted there. It was left as M0 wrote it.
