# MCX M5 report: the alert contract, webhook and worker for MCX

Branch `feat/v2-mcx-m5`, from `c053c25` (`feat/v2` 168a47a + v3 939dfac). M4 was merged in early to build on its engine types (`6f1ded8`); `feat/v2` was merged in at the end (`154a4be`: v3 final + M4 with its own v3 merge). Not pushed. Scope: `docs/research/2026-12-03-mcx/03-mcx-code-impact.md` §2.1, §3.7, §3.8, §4 "M5". Nothing contacted Angel or production.

**The gates stay shut.** `TRADED_EXCHANGES` is still NSE + NFO, and nothing sets `mcxEnabled`. An MCX alert today is filed under `MCX:<ticker>`. If that row is missing, the worker SKIPs `symbol_not_allowed`; if it exists, it SKIPs `segment_disabled`. Neither path is an error or places an order. An NSE or exchange-less alert is keyed, decided and placed exactly as before.

## 1. Results

Final, after the review fixes (`b28dce9`) and the merge of `feat/v2` a48cf81 (M6 included; `728d03b`).

| Check | Result |
|---|---|
| New tests: `mcx.alertExchange`, `mcx.m5.routing`, `decide.mcx.m5.oneUnderlying` (unit), `mcx.m5.webhook`, `mcx.m5.worker` (integration) | **52 pass, 0 fail**, five runs in a row |
| Contract and emulator additions: `alertContract` (f), `tvEmulate` "MCX M5 scenarios" | pass |
| `bun run test:core` (whole suite, parallel, plus the typecheck and the serial latency lane) | **4019 pass, 0 fail, 1 skip**; typecheck clean; **latency lane 10 pass, 0 fail** |
| `bun run test:sims` (equity and futures golden days) | **both PASS**; no unexplained P1 |
| The v3 golden day (`sim-run --day v3`; M5 touches `{{exchange}}` and EXIT routing) | **V01–V07 PASS** in every run. The day's verdict is **flaky, and the flake is not from M5**: in about half the runs, `exit_capacity_refused` + `rearm_held` P1s fire at 10:40:02 and are not explained by any scenario. The same flake reproduces on plain `feat/v2` c0c0b5b, without M5: 2 of 4 runs. Reported to the lead for v3. |
| Existing webhook, idempotency, v3 and futures-worker tests (unmodified) | pass |
| `test:web` | not run: `web/node_modules` is missing in this worktree. M5 changes nothing under `web/`; `src/server/webhook.ts` changes only `/webhook`, not the dashboard API. |

## 2. What M5 does

### 2.1 The webhook: `exchange` picks the config key

`src/market/alertExchange.ts` (new, pure) is the one parser. The webhook's `parseExchange` now calls it, so there is no second copy.

| `exchange` on the wire (trimmed, upper-cased) | Result | Config key = inbox `symbol` | Idempotency key |
|---|---|---|---|
| absent, `null`, `""` | accepted | the ticker (today's key) | `ticker:action:barTime` (today's) |
| `NSE`, `BSE`, `NSE_DLY`, `NSE_DL`, `BSE_DLY`, `BSE_DL` | accepted | the ticker (today's key) | today's |
| `MCX`, `MCX_DLY`, `MCX_DL` | accepted | `MCX:<ticker>` | `MCX:<ticker>:action:barTime` |
| anything else (`NFO`, `NCO`, `NSEIX`, `CBOT`, `MCX_X`, a number, …) | **400 `invalid_exchange`**; nothing stored, no key burned | — | — |

- **Same idempotency key for NSE and absent.** `exchange: "NSE"` and no `exchange` both give `RELIANCE:BUY:<bar>`, so each dedupes the other, as before.
- **MCX never dedupes NSE.** The same ticker and bar on MCX and without an exchange are two rows with two keys.
- **Still one commit per alert.** The new work is a regex and a string concatenation; there is no new I/O. Tested with `countCommits`, and the latency lane passes.
- **No rewriting.** A ticker that already carries a prefix is keyed as given. `MCX:CRUDEOIL1!` sent with `exchange: MCX` becomes `MCX:MCX:CRUDEOIL1!`, which matches no row, so the alert SKIPs.

### 2.2 The worker

`src/execution/alertWorker.ts`. Gates run in this order, after the staleness check:

1. **No fall-back (new).** `keyMatchesAlert(row.symbol, row.exchange)`: an `MCX:` key must come from an MCX alert, and a bare key from a non-MCX one. Otherwise the alert SKIPs `symbol_not_allowed`. This catches:
   - a bare or NSE alert whose ticker is literally `MCX:CRUDEOIL1!` (it would otherwise reach the MCX row);
   - an inbox row written before M5 and replayed on boot, with `exchange: MCX` and a bare key.
2. **The calendar gate, by the symbol's segment, after its config lookup.** `symbolSegment(symbolsRepo.get(key))`, falling back to the key prefix when the row is missing.
   - NSE / NFO: the NSE `isTradingDay`, exactly as before.
   - MCX: M2's `mcxDayTimes(date, offsets)`. `null` (MCX closed that day, or a calendar failure) SKIPs `outside_hours`.
   - So an MCX alert on an evening-only day (an NSE holiday) is accepted, and on an MCX holiday that is an NSE trading day it is skipped, while that day's NSE alert trades.
3. The session gate, then `decide()`. For an MCX symbol the worker builds these inputs:
   - **The contract** comes from `resolveMcxEntry` (new, `src/broker/mcxInstruments.ts`). It uses M3b's `resolveMcxFuture` on M2's calendar (roll days, Angel's pre-tender block, and `1!` / `2!` / an explicit contract taken from the key's TradingView ticker) and returns:
     - M4's `noEntryFrom` = `firstRollDay ?? firstBlockedDay ?? expiry`, from M3a's `mcxContractStatus` with the same rule;
     - the contract the chart shows, for `bandRef: chart_contract`: the 1st or 2nd unexpired contract, or the explicit one.

     A row whose `underlying` is not the ticker's root resolves nothing, and `decide()` SKIPs `contract_unresolved`. Production's resolver has no MCX, so it also resolves nothing; that SKIP comes after `segment_disabled`.
   - **The LTP** is read by the contract's label `MCX:<token>`.
   - **The margin quote** comes from the cache (`quoteFor`, as for NFO).
   - **`market.mcxDay`** = `mcxDayTimes(today, offsets)`. It is passed whole, because M4's `McxDayContext` is a structural subset of it, and it carries `covered` and `latestSquareOff`.
   - **The settings** are the lane settings, plus the shared futures risk settings, plus the MCX settings from the new `mcx.settings` seam (`McxSettings` keys only).
4. **Readiness by contract label.** A live MCX PLACE asks `ensureLiveEntriesReady("MCX:<token>")`. This is tested with the gate opened through the seam: 9 Dec asks `MCX:576264` (CRUDEOIL Dec); 18 Dec, Dec's expiry day and therefore its roll day, asks `MCX:580377` (Jan).

**New `AppDeps.mcx` / `AlertWorkerDeps.mcx`** (`McxWorkerDeps`). Every member is optional and is re-read for each alert:
- `calendar()`: default `mcxCalendar()`, the process calendar with the `MCX_*` overrides;
- `offsets()`: default M2's `DEFAULT_MCX_EOD_OFFSETS`;
- `settings()`: default none, which means MCX is off.

Production (`bootstrap.ts`) passes none of them yet, so it runs on the defaults. **M7 wires the stored MCX settings and the trader's offsets here.**

### 2.3 v3 EXIT / reversal on an MCX symbol, routed by exchange

- **An MCX EXIT (or `MCX_DLY` EXIT, with its P2) reaches the MCX position.** It is decided `EXIT` in the MCX evening (20:00) with the gate shut, because a close needs no entry gate. At 23:45 it is `outside_hours`, because M4's close window ends at M2's `latestSquareOff`, 23:38 on 9 Dec. An MCX GO SHORT against the open MCX long is a `REVERSE`, and its close starts for that row.
- **v3's `positionFor` no longer matches across MCX and non-MCX by underlying** (`src/engine/signals.ts`). Before this change, a bare `CRUDEOIL1!` FUT row's EXIT matched the MCX CRUDEOIL position by underlying and would have closed it. Now:
  - an MCX config matches only MCX rows;
  - a non-MCX config matches only non-MCX rows;
  - a legacy row with no exchange counts as non-MCX, which is today's behaviour.
- **One MCX underlying, two tickers (the lead's guard).** `MCX:CRUDEOIL1!`, `MCX:CRUDEOIL2!` and `MCX:CRUDEOILF2027` all trade CRUDEOIL. Only one position per underlying may exist, and a ticker's alerts act only on its own position:
  - an entry on another ticker of a held underlying is `position_exists`. Gate 9 already matched FUT rows by underlying, so this holds for v2 and v3, either side, pending rows included;
  - an MCX symbol's v3 close matches **its own key only** (`positionFor`). So the other ticker's opposite signal is not a reversal: it falls to the entry path and gets `position_exists`. Its EXIT is `exit_no_position`. The ticker that holds the position still reverses and exits it;
  - NSE / NFO keep F2's cross-ticker underlying match (`NIFTY2!` can still reverse a `NIFTY1!` position; unchanged, see §4);
  - refusing a second **enabled** MCX symbol on the same underlying when it is saved is **MCX M8's**, in `src/server/dashboard.ts`: 400 `mcx_underlying_taken: <OTHER KEY> already trades <U>`, on `POST /api/symbols` and on the enable route. M8 owns that file's MCX validation, which avoids a merge clash. Tests: `tests/unit/decide.mcx.m5.oneUnderlying.test.ts` and the worker test "one underlying, two tickers".
- **For that, positions carry their exchange.** `positionsRepo` `f2Fields` sets `OpenPosition.exchange` from `inst_exchange`. M4 had logged this for M5–M7; it also gives M4's per-segment margin budget its real split. NFO decisions are unchanged: an NFO entry charged NFO rows and unknown rows before, and NFO rows now.
- **The close order itself is M6's.** Before M6 the square-off round refused the MCX close (P1 `exit_close_failed`, the stop kept). With M6 merged, the round passes the policy and reaches v3's broker-held check. In the test the row was written straight into the store, so the mock broker holds nothing and the round ends `exit_broker_flat` with nothing sent. The test asserts the routing (the close started for the MCX row id), not the round's outcome.

### 2.4 The store: an `MCX:` key IS an MCX symbol

`symbolsRepo` `toSymbolConfig` sets `exchange: "MCX"` for a key that starts with `MCX:`. Every other row gets no `exchange` key and reads back byte for byte as before.
- There is no new column. The key alone decides the exchange, so 03 §3.7 rule 3 ("never an MCX-kind symbol under a bare key, never an `MCX:` key on a non-MCX symbol") holds by construction.
- An `MCX:` row of kind EQ is refused by the engine (`segment_disabled`; with MCX on, `futures_not_configured`).
- M3b's `enabledMcxFutures` and the worker share one ticker parser (`mcxFutureOf`).

### 2.5 Delayed charts: `_DL` as well as `_DLY`

TradingView's placeholder help names both suffixes (02 §8.2 [M33]). v3's `isDelayedExchange` matched only `_DLY`, so before this change an `NSE_DL` entry would have been **traded as real-time**. It now matches both. The webhook accepts both, so a delayed EXIT still closes.

### 2.6 The contract, the emulator and the setup doc

- **`contracts/tv-alert.mcx-examples.json` (new).** It holds what TradingView sends from these charts, rendered with the three templates, together with the config key and the idempotency key each alert is filed under:
  - `MCX:CRUDEOIL1!` (BUY / SELL / EXIT);
  - `MCX:GOLDMF2027`;
  - a delayed `MCX_DLY` EXIT;
  - `NSE:RELIANCE`;
  - `NSE:NIFTY1!`.

  It is pinned by `tests/contract/alertContract.test.ts` (f), which also checks each example end to end through `createApp`.
- **No new templates.** One template set serves every exchange: v3 already put `"exchange": "{{exchange}}"` in all three, and `{{exchange}}` renders `MCX` on an MCX chart. A template with `"exchange": "MCX"` hard-coded would hide a delayed `MCX_DLY` chart, and a test now forbids one.
- **`scripts/tv-emulate.ts`.**
  - The plan line prints the config key, for example `BUY CRUDEOIL1! → config key MCX:CRUDEOIL1!`.
  - `--one` with an exchange the core does not accept now **expects** `400 invalid_exchange`. A known exchange that gets a 400 is still a failure.
  - The new scenarios are listed in the setup doc.
- **`docs/specs/tradingview-alert-setup.md`.**
  - "Futures (later)" is replaced by an "Index futures" section and an "MCX commodity futures" section. The MCX section covers:
    - the `MCX:<ticker>` dashboard row and the no-fall-back rule;
    - `1!`, `2!` and single-contract charts;
    - delayed `MCX_DLY` / `MCX_DL` charts;
    - **widening KK v9's Intraday Session input (`0915-1500` by default) on MCX charts**, for example `0900-2300`;
    - "MCX is not switched on yet".
  - The `{{exchange}}` bullet lists the accepted values.

### 2.7 Review fixes (review-mcx-m5: APPROVED_WITH_NITS; `b28dce9`)

1. **A 400 `invalid_exchange` is diagnosable.** The clipped exchange and symbol go into a sampled warn (`junkLog`, like every unauthenticated reject) and into the `webhook.parsed` trace mark. It is the one new way a live alert can be dropped.
2. **One symbol read per alert.** The first decide reuses the calendar gate's symbol row: it was read in the same synchronous run, with no await in between. A decide made again after the readiness await still re-reads it, so a symbol disabled during the wait is not traded (tested).
3. **A `:` in a non-MCX ticker is 400 `invalid_symbol`**, before anything is stored (`tickerAllowed`), so a bare alert can never burn an MCX alert's idempotency key. TradingView's `{{ticker}}` has no `:`. In an MCX alert's ticker a `:` is harmless: it only builds a key no row has. The worker's key/exchange check stays as the backstop for inbox rows written before M5; it is now tested on such rows.

## 3. Decisions and interpretations (please check)

| # | Decision | Why |
|---|---|---|
| 1 | **The config key is `MCX:<ticker>`** (`MCX:CRUDEOIL1!`), not `MCX:<underlying>` as the brief wrote. | 03 §3.7 / §4 M5, and M3b's `enabledMcxFutures`, already key MCX rows by the ticker. The ticker keeps `1!` / `2!` / the explicit contract. The worker maps it to the underlying and the rule with M3a's parser. |
| 2 | Accepted exchanges: `NSE` / `BSE` / `MCX`, each optionally with `_DL` or `_DLY`. | Those are the exchanges we trade or could chart. Anything else fails closed (400) before a key is burned. |
| 3 | **Behaviour change for NSE:** any other `{{exchange}}` value, previously accepted as metadata, is now 400 `invalid_exchange`. | After deploy, watch TradingView's alert log ("Webhook status") and the coalesced `invalid_exchange` reject row. A chart on an exchange we do not trade (e.g. `NSEIX` GIFT Nifty) is now refused instead of being decided against the NSE row of the same ticker. |
| 4 | `_DL` counts as delayed. | Before this, an `NSE_DL` entry was traded as real-time. |
| 5 | An `MCX:` key is the MCX marker; no `symbols.exchange` column. | 03 §3.7 rule 5: no migration, and the key and the exchange cannot disagree. |
| 6 | The no-fall-back check is in the worker (SKIP `symbol_not_allowed`), not the webhook (400). | The refused alert stays in the inbox and the audit, and the webhook keeps no extra branch. |
| 7 | The `mcx.settings` seam rather than storage. | M7 opens the gates and wires the stored settings. The seam lets the tests prove the MCX PLACE path (contract, label, readiness) without opening anything in production. |
| 8 | `qtyUnit` / `pointValue` come from the snapshot as M3b builds it (the spec table). | M4's "only when confirmed (canary C2/C3)" is enforced operationally: `mcxEnabled` stays off until the canary settles `MCX_SPEC_UNVERIFIED`. M4's `contractResolved` cross-checks the pair against the spec table. |
| 9 | One MCX underlying, two tickers: an MCX v3 close acts on its own key only; the other ticker's opposite signal is `position_exists`, its EXIT `exit_no_position`. | The lead's guard. The save-time refusal is M8's. NFO's v3 still reverses across tickers of one underlying (F2); changing that would change live v3 behaviour, so that is the lead's call. |

## 4. Left for later batches

- **M6:**
  - the MCX order policy. Today a v3 MCX close is refused by the policy (P1 `exit_close_failed`, the stop kept);
  - `MarginCache.quoteFor`'s **paper fallback** is `lotSize × ltp × pct`, with no `pointValue`. That is 10× too high for GOLDM; the live lane never uses the fallback.
- **M7:**
  - wire `mcx.settings` (stored `mcx_*` settings plus the morning-confirmed `mcxMarginBudget`) and `mcx.offsets` (the trader's offsets) in `bootstrap.ts`;
  - add `"MCX"` to `TRADED_EXCHANGES`;
  - on an evening-only day (an NSE holiday), the SessionManager's auto-mint still follows the NSE calendar, so an MCX alert would SKIP `no_session` until a session exists. The union calendar is M7's.
- **M8 (dashboard):**
  - trader labels for `segment_disabled` / `exchange_mismatch`;
  - saving an `MCX:<ticker>` row with `underlying` set to the ticker's root. Without it, the engine refuses `contract_unresolved`;
  - URI-encoding `:` and `!` in symbol routes.
- **The one-position rule (gate 9)** still matches FUT rows by underlying across exchanges. It over-blocks, which is the safe side; M4 noted it. Only v3's close match was made exchange-aware (and, on MCX, ticker-scoped).
- **NFO v3 across tickers (for the lead):** a v3 `NIFTY2!` GO SHORT still reverses an open `NIFTY1!` long, and its EXIT closes it, through F2's underlying match. M5 left that unchanged on purpose (NSE byte-identical). Apply MCX's own-key rule to NFO too only if the trader wants it.
- **The v3 golden day's flake** (`exit_capacity_refused` + `rearm_held` at 10:40:02, about 1 run in 2, also on `feat/v2` without M5) belongs to v3.
- **The trader:** widen the Intraday Session input on MCX charts (now in the setup doc).

## 5. Files

- **New:**
  - `src/market/alertExchange.ts`
  - `contracts/tv-alert.mcx-examples.json`
  - `tests/unit/mcx.alertExchange.test.ts`
  - `tests/unit/mcx.m5.routing.test.ts`
  - `tests/unit/decide.mcx.m5.oneUnderlying.test.ts`
  - `tests/integration/mcx.m5.webhook.test.ts`
  - `tests/integration/mcx.m5.worker.test.ts`
  - this report
- **Changed:**
  - `src/server/webhook.ts`
  - `src/execution/alertWorker.ts`
  - `src/broker/mcxInstruments.ts` (`mcxFutureOf`, `resolveMcxEntry`)
  - `src/store/repositories.ts`
  - `src/engine/signals.ts` (`isDelayedExchange`, `positionFor`)
  - `scripts/tv-emulate.ts`
  - `docs/specs/tradingview-alert-setup.md`
  - `tests/contract/alertContract.test.ts`
  - `tests/integration/tvEmulate.test.ts`
