# MCX M8: the dashboard for MCX (report)

Branch `feat/v2-mcx-m8`, from `016923f` (`feat/v2` c0c0b5b + MCX M6 b64728f). `feat/v2` was merged in twice with no
conflicts: 835bde3 (M6 final with its review, v3-fix, ops-render), then 9b0da2a (**M5**). After M5, `dashboard.ts` uses M5's
`isMcxConfigKey` instead of a local prefix.
Scope: `docs/research/2026-12-03-mcx/03-mcx-code-impact.md` §2.14, §3.5, §4 "M8", and the M8 carry-overs (the `*Unknown`
deployed-capital flag, MCX lockouts, `exposureRupees` and the web hints × `pointValue`). Nothing contacted Angel or production.

**MCX stays shut in live.** The new MCX settings are stored and shown, but nothing feeds them to the alert worker yet
(M7 wires the seam), and the gates (`TRADED_EXCHANGES`, the production resolver) are untouched.

## Results

| Check | Tree | Result |
|---|---|---|
| `bun run test:quick` (`--base feat/v2`) | final (after the M5 merge 9b0da2a and the order-types card) | **PASS**: core 180 files, 1989 pass, 0 fail; core typecheck clean; web vitest (`--changed`) 37 files pass; web typecheck clean |
| `bun run test:core` | before the M5 merge (feat/v2 835bde3 merged) | **PASS**: 291 files, 3970 pass, 0 fail, 1 skip; typecheck clean; latency lane 10 pass |
| `bun run test:web` | before the M5 merge | **PASS**: 52 files (446 tests); web typecheck clean. The order-types tests (+2 files) pass in test:quick |
| `bun run test:sims` | before the M5 merge | **PASS**: equity 65.1 s, futures 60.6 s; no unexplained P1 |
| New core test solo ×5 (`tests/integration/mcx.m8.dashboard.test.ts`) | | 110 pass, 0 fail |
| Playwright (`web/e2e/futures/mcx.spec.ts`) | | **NOT RUN**: no browser on this VM |

Per the lead's speed rule, the full suites were not re-run after the M5 merge: the lead runs one gate at merge.

New tests: `tests/integration/mcx.m8.dashboard.test.ts` (22), `web/tests/mcx-lib.test.ts`, `mcx-symbol-dialog.test.tsx`,
`mcx-settings-card.test.tsx`, `mcx-home.test.tsx`, `mcx-reports.test.tsx`, `order-types.test.tsx`,
`order-types-route.test.tsx` (fixtures: `web/tests/mcx-fixtures.ts`). Changed tests: `web/tests/review-fixes.test.tsx`
(its Settings mocks gain `useMcxOverview`, `useOrderSettings`, `useSaveFuturesSettings`, `useSaveOrderSettings`: the
page's new hooks).

## What the trader sees

### 1. Symbols: "Commodity future (MCX)"

- The Add dialog has a third kind, **Commodity future (MCX)**, next to Shares and Index future.
- **TradingView ticker:** typed as on the chart (`CRUDEOIL1!`, `CRUDEOIL2!`, or one contract like `GOLDMF2027`), shown
  after a fixed `MCX:` prefix and saved as the config key `MCX:<ticker>` (the key an MCX alert reaches, M5). The help
  line says what the ticker means (front month / second month / only that contract).
- **Commodity:** the 18 in-scope commodities from the core's table (M3a's `MCX_UNDERLYINGS`, via `GET /api/mcx`),
  grouped Energy / Gold and silver / Metals. Picking one fills `<ROOT>1!`; typing a ticker picks its commodity. The
  line under it: "1 lot = 100 bbl; a 1-point move is ₹100.00 per lot (price is ₹ per 1 bbl). Settled in cash."
- **Lots**, with MCX's maximum lots per order in the help; **Holding** intraday only (carry-forward shown disabled).
- **Band reference:** "The chart's contract" or "The traded contract". No spot (a commodity has none).
- **Exits:** v2 % or price points; v3's broker stop in points.
- **Roll days:** at least 1 (default 1), worded by settlement: cash commodities roll N trading days before expiry;
  delivery commodities roll N trading days before Angel's block (5 trading days before the 3-day delivery period).
- **₹ hints use the contract's ₹ per point** (`pointValue`): a "₹ per 1-point move" row (CRUDEOIL ₹100 per lot, GOLDM
  ₹10 per lot), contract value, margin, and the stop / target in ₹. GOLDM's 30-point v3 stop shows **₹300**, not ₹3,000.
  While the core has no MCX contracts loaded (production until M7), the panel uses the commodity table and an approximate
  price the trader types; a points stop is shown in ₹ even without a price.
- The symbols table shows MCX symbols by their ticker with a "CRUDEOIL MCX" badge; the edit dialog's badge reads
  "Commodity future (MCX)". The commodity is fixed once the symbol exists (it is part of the key).

### 2. Settings → MCX (a new card under Day-end times)

- **MCX trading switch** (ON / OFF). Turning it on asks first (and names any live MCX symbols); turning it off applies at once.
- **What keeps MCX off:** the switch, the MCX margin budget, and the shared futures dials (leverage cap, ₹ risk per
  trade, the daily max-loss when the risk budget is on).
- **Entry times:** First MCX entry and Last MCX entry, with a table of the **resolved clock times** for **today** and the
  **next US daylight-saving switch date** (from 15 Mar 2027 MCX closes 23:30): MCX open, new trades (the window the
  engine really applies: the later start, the earliest last entry, cut-off − 33 min), our square-off, Angel's square-off.
  The table follows the typed (unsaved) values. Notes per day: evening-only, option-expiry day (Angel 30 min earlier),
  "assumed" option dates, a close not yet confirmed by MCX, a calendar not confirmed (no MCX trades that day), and
  "your last entry is later than this day allows".
- **Expiry and roll:** the rule in one paragraph (no new trade on a contract's expiry day or in its roll window; cash vs
  delivery; intraday only).
- **Money:** MCX margin budget (₹), max price gap to the chart's contract (%).
- **Order prices** (M6's keys): entry buffer, exit buffer (≤ 0.5%), stop-loss limit gap (< 2%), cancel an unfilled entry after (s).
- **Saving validates the server's bounds** before the round-trip (times 09:00–23:07, the last entry after the first,
  basis 0–10%, budget > ₹0, the M6 policy bounds); the core's 400 is reworded (`friendlyMcxError`).

### 3. Home

- **MCX card** (shown whenever the core reports `mcx`): ON / OFF, and the segment line, for example
  "MCX open until 23:55" / "Square-off 23:00; last entry 22:30." Other states: "MCX opens at 17:00" (evening-only day),
  "No new MCX trades now; open ones are squared off at 23:00", "Past our square-off", "MCX closed for today",
  "MCX closed today" (holiday). The day's notes as above.
- **MCX lockouts** in that card: "CRUDEOIL (MCX) — Every MCX CRUDEOIL symbol is locked until midnight."
- **Deployed capital** reads the core's `deployedCapitalUnknown`: **"Unknown"** in red with "an open MCX position has no
  ₹ value per point, so new live entries are refused. Tell Prince." (before: "—").
- The readiness strip's "Market window" is now "NSE market window" (it always was NSE's).
- **System health:** MCX feed rows read "CRUDEOIL1!" with an MCX badge and the `MCX:<token>` feed label; MCX margin rows
  carry an MCX badge (M6's `exchange`).

### 4. Reports

- **Market** column in the Strategy table (NSE / NSE F&O / MCX) and a **Market** filter (All / NSE shares / NSE index
  futures / MCX commodities) that reaches the core as `exchange`. MCX symbols read as their ticker.
- The Futures tab names each contract's market and labels MCX cards "(MCX)"; it honours the Market filter.

### 5. Settings → Share order types, and Home's order-types line (added for Monday)

- A **Share order types** card on Settings over the core's existing `GET / PUT /api/order-settings`
  (`docs/runbooks/order-types.md`): two choices, **"LIMIT entry + stop-limit (default)"** and **"MARKET + stop-market
  (fallback)"**, with "In use" on the current one. Choosing the other asks first ("Share trades opened from now on use …
  Positions already open keep the order types they started with … No restart is needed.") and then PUTs
  `{orderPolicy}`; the core audits it and re-reads it on every order.
- The LIMIT entry buffer, exit buffer (0.05–0.5%), stop-limit gap (< 2%) and the entry time limit (5–600 s), checked
  against the core's bounds before saving; the core's 400 is reworded.
- **Home** shows "Order types: LIMIT + stop-limit" in the Readiness card; on the fallback it reads "Order types:
  MARKET + stop-market (fallback)" in red.

### 6. Positions and labels

- Positions show MCX rows as "GOLDM1! · MCX"; P&L, lots and points were already × `pointValue` (M1).
- Lockout labels know `FUT:MCX:<u>` and `MCX:<ticker>` keys (until midnight).
- `trader-labels.ts`: `segment_disabled` ("MCX is switched off"), `exchange_mismatch`; MCX wording in
  `stopped_out_today`, `outside_hours`, `contract_unresolved`, `exit_reprice_exhausted`.

## The core's API (added in `src/server/`, with tests)

| Route | Change |
|---|---|
| `PUT/GET /api/futures-settings` | New keys `mcxEnabled` (boolean), `mcxEntryStart`, `mcxLastEntry` (HH:MM, 09:00–23:07, last > start merged with the defaults 09:15 / 22:30), `mcxMaxBasisPct` (0–10), `mcxMarginBudget` (₹ > 0). Stored in new nullable `settings` columns (`schema.sql` + `db.ts` migration). `mcxEngineSettingsOf(stored)` returns M4's `McxSettings`. |
| `POST /api/symbols` | An `MCX:` key must be kind FUT; its ticker must parse (M3a's `parseMcxTvTicker`); the underlying is the ticker's root (filled when omitted, refused when different); `bandRef: spot` refused; a bare key on an MCX commodity refused; **one enabled MCX symbol per commodity** (`mcx_underlying_taken: <other key> already trades <U> …`). |
| `POST /api/symbols/:s/enabled` | Enabling an MCX symbol runs the same one-per-commodity check. |
| `GET /api/status` | New `mcx`: `{enabled, date, today, inSession, phase}`; `today` = M2's `mcxDayTimes` (default offsets) with the trader's window applied as the engine applies it. `deployedCapitalUnknown` was already sent (M1). |
| `GET /api/mcx` (new) | The commodity table (lot, unit, ₹ per point per lot and per unit, tick, quotation, max lots, roll basis, tender days), defaults, bounds, `today`, `nextSwitch` (the next close change and its first MCX day). `src/server/mcxView.ts`. |
| `GET /api/futures-quote` | `exchange=MCX` (+ optional `ticker`): the contract M3a's resolver picks, `pointValue`, `qtyUnit`, `qtyPerLot`, `pointValuePerLot`. MCX not loaded → 503 `mcx_not_loaded`. NFO answers gain the same three fields (1 / lotSize / lotSize). |
| `GET /api/reports/strategy` | Each row gains `exchange` (snapshot exchange; a legacy row: `MCX` for an `MCX:` key, else `NSE`); `?exchange=` filter; the CSV gains the column. **`exposureRupees` = price × qty × ₹ per point**, and `null` when a trade's ₹ per point is unknown. |
| `GET /api/reports/futures` | Rows and `byUnderlying` gain `exchange` (NFO / MCX); `?exchange=` filter. |

## Decisions taken here (check them)

1. **The MCX margin budget is a standing setting** in the MCX card (as the lead asked), not a morning confirmation like
   NFO's `futMarginBudget` (the plan's §4 M8 put it on Setup's morning confirm). The engine still caps by the confirmed
   capital. If it must be re-confirmed daily, move it to `day_state` in M7.
2. **The square-off is not a trader setting.** M2's default offsets apply (our square-off 40 min before Angel's cut-off,
   last entry ≤ 70 min before it); the card shows them as resolved times. Making the offsets editable is a later batch.
3. **The MCX switch applies immediately** (with a confirmation to turn it on), like the kill switch and global paper mode.
4. **`exposureRupees` can now be `null`** (unknown ₹ per point), following the M1 fail-safe convention. The dashboard does
   not display it; the CSV prints an empty cell.

## M5 (merged)

- M5 keys MCX symbols as `MCX:<ticker>` and `toSymbolConfig` returns `exchange: "MCX"` for that key. The web derives MCX
  from the key prefix, so it works with or without that field.
- **The save-time MCX symbol checks in `src/server/dashboard.ts` are M8's** (agreed with `mcx-m5-impl`): the
  one-enabled-symbol-per-commodity refusal `mcx_underlying_taken: <other key> already trades <U> …` on both
  `POST /api/symbols` and `POST /api/symbols/:symbol/enabled`. M5's runtime backstop (gate 9 `position_exists`, v3's
  match by the symbol's own key) is separate and stays.

## For M7

- Wire the worker's seam: `mcx: { settings: () => mcxEngineSettingsOf(futuresSettingsRepo.get(db)) }` (M5's `McxWorkerDeps`).
  Until then the MCX switch, window, basis and budget are stored but inert.
- Once the production resolver loads MCX, the symbol editor's quote shows the real contract, live price and Angel's margin.
- If the MCX offsets become trader settings, pass them to `mcxStatus` / `mcxOverview` (they take the default offsets now).

## Not done / UNVERIFIED

- **Playwright not run** (no browser on this VM). `web/e2e/futures/mcx.spec.ts` covers creating an MCX symbol, setting the
  MCX times and viewing an open evening MCX position; `web/e2e/futures/real-core.ts` now seeds an open GOLDM paper
  position and an MCX lockout. Run `bun run test:web -- --e2e` where a browser is installed. If that run happens after
  23:00 IST, the paper MCX sweep may square the seeded GOLDM row off before the positions step.
- The phase on Home uses the process MCX calendar; a day M2 does not cover (from 1 Jan 2027 until MCX's 2027 holiday
  list is set) shows "No new MCX trades now (MCX's calendar for today is not confirmed)".
