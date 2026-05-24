# BasTrade Batch K — Batch J review fixes

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development to implement this plan task-by-task.
>
> **Prose only — no code in this plan.** Test-first throughout. Same `bun test` / `bun run typecheck` green-bar contract: ALL tests must pass and typecheck must be 0 errors at the end of every task's commit.

**Goal:** address the consolidated final-review findings on Batch J before declaring Phase 4 code-complete. One Critical fix (reconciler scope), four Important fixes (capital UI funding paper, resolve-mode-once on the order path, system-report mode filter, strategyId-default collision, atomic mode flip), one polish task (shared percentile helper + cross-lane lockout documentation).

**Out of scope for this batch:**
- I6 (changing cross-lane lockout behaviour from shared → per-lane). The current behaviour is fail-safe (blocks trades, never leaks money); the dad-trader has not asked for the per-lane variant; we document the current behaviour explicitly instead so future readers don't trip the same trap. Reopen if/when the trader asks.
- Charts / equity curves on Reports (Phase 6 candidate).
- Live observability for reconnects / halt minutes / session downtime (the Phase 4 reviewer left these as forward-compatible zero fields).

**Base for this batch:** the Batch J head commit `8e1b71c` (the docs commit). All tasks branch off the current `build/phase-0-1` HEAD.

---

## Task K.1 — Reconciler scope (Critical)

**Files:**
- Modify: `src/execution/reconciler.ts`.
- Test (new): `tests/integration/reconciler.perModeIsolation.test.ts`.

**Why:** today both `reconcileOpen` and `settleProtectFailed` `SELECT … status IN ('open','pending')` with no `mode` filter. The reconciler is the LIVE broker's reconciler — it has no knowledge of paper order ids — so paper rows always look "missing from the broker" and get force-closed with `exit_reason='manual'`, and the released capital / settled-protect P&L gets written against the LIVE `day_state` columns. The bootstrap comment already says paper rows should be left alone; the code disagrees. This violates the J.2 invariant ("paper P&L must never move live counters") and trips on every restart and every 5-minute reconciler loop tick.

**Behavior:**
- Both `reconcileOpen` and `settleProtectFailed` MUST only consider positions where `mode = 'live'`. Add the predicate to the SELECT, not as a post-filter — we don't want the queries to even materialise paper rows.
- The `OpenRow` / `ProtectFailedRow` row shapes can stay unchanged (no need to add `mode` to them) — the SELECT clause guarantees the filter.
- Defensive: add a single short code comment on each SELECT explaining WHY the filter is there (so a future reader doesn't "fix" it by removing it). Reference the Batch K finding.
- The boot-time call (`src/index.ts` startup reconcile) and the periodic loop (`reconcilerLoop`) need no changes — they already delegate to the same functions.

**Test (failing first):**
- Open both a paper and a live position for two different symbols today. Insert today's `day_state` row with both lanes at zero. Make the live broker's open-order map empty (so live position would be reconciled-closed).
- Call `reconcile(db, broker, dateString)`.
- Assert: (a) live position is closed with `exit_reason='manual'`; (b) `day_state.deployed_capital` and `day_state.realized_pnl` reflect the live close; (c) paper position is **still open**, untouched (`exit_reason IS NULL`, no `closed_at`); (d) `day_state.paper_deployed_capital`, `paper_realized_pnl`, `paper_halted`, `paper_trades_count` are **all unchanged** (zero).
- Repeat the assertions for the `settleProtectFailed` path: seed a paper row with `status='protect_failed'` AND a live row with `status='protect_failed'`. After `reconcile`, only the live row should be settled and only the live P&L counters should move; the paper protect_failed row stays untouched.

---

## Task K.2 — Capital UI mode support (Important — UX-blocking)

**Files:**
- Modify: `src/dashboard/index.html`, `src/dashboard/app.js`, `src/dashboard/styles.css` (only if needed for the new control).
- Test (new): `tests/e2e/dashboard.capital.test.ts` (or extend `tests/integration/capital.test.ts` if an existing test fits — pick whichever keeps the file under ~300 lines).

**Why:** today `confirmCapital` posts `{amount}` only. The server defaults the mode to `live`, so the call always writes `total_capital`. Fresh DBs default to `global_paper_mode = 1` and `paper_total_capital = 0`, so out-of-the-box paper trading is unfundable through the UI and the capital-fit gate trips on every signal. The README already promises a mode-aware capital control; the UI just hasn't been written.

**Behavior (UI):**
- The capital card in `index.html` gains a mode selector (segmented control or `<select>` — match the existing dashboard styling; the Symbols tab uses a `<select>`-style pattern, follow that).
- The selector has two values: `paper` and `live`.
- Default selection on page load: `paper` when `settings.globalPaperMode === true` (or `1`); `live` otherwise.
- Submitting the form posts `{amount, mode}`. The existing backend (`src/server/capital.ts`) already accepts `mode` — no server change needed beyond defensive validation it might already have (verify and add a small test if not).
- After a successful post, the displayed "current capital" line reflects the selected mode (paper amount when paper selected; live when live). Re-rendering already happens via the status refresh — verify it reads both `totalCapital` and `paperTotalCapital` and shows the right one.

**Behavior (validation):**
- Client-side: reject empty / non-numeric / negative; show inline error. The existing flow likely already does this — extend, don't replace.
- Server-side: confirm `mode` is one of `'paper' | 'live'`; reject otherwise with a clear 400 (`capital.ts` should already do this — verify).

**Test (failing first):**
- e2e (or integration) test that boots the app, logs in (or uses the existing auth fixture), POSTs `/api/capital {amount: 50000, mode: 'paper'}`, and asserts `settings.paper_total_capital` is 50000 and `settings.total_capital` is untouched. Repeat the symmetric assertion for `mode: 'live'`. Also assert that posting with no `mode` is rejected, OR (if the server defaults to live for backward compat) that the test of the new UI ALWAYS sends `mode` so we never accidentally regress to the wrong lane.

---

## Task K.3 — Resolve mode once on the order path (Important — race fix)

**Files:**
- Modify: `src/engine/types.ts` (extend `OrderIntent`), `src/server/webhook.ts` (compute mode once + put on the intent), `src/broker/routing.ts` (`placeMarketBuy` honours an explicit mode when present; falls back to `resolveMode(symbol)` only when not provided — keeps cancelOrder + getLtp behaviour unchanged).
- Tests:
  - Unit: extend `tests/unit/decide.gauntlet.test.ts` or add `tests/unit/orderIntent.mode.test.ts` to assert the engine writes mode into the intent.
  - Integration: `tests/integration/perModeIsolation.test.ts` — add a case that flips `global_paper_mode` between gauntlet evaluation and broker placement and asserts both sides agree on the same lane (i.e. the routing decision uses the lane the gauntlet evaluated against, not the lane the toggle is in NOW).

**Why:** `resolveMode(symbol)` is called twice on every signal — once in `webhook.ts` for day-state lane selection, once again inside `RoutingBroker.placeMarketBuy`. A `PUT /api/settings { globalPaperMode }` landing between them lets the gauntlet evaluate paper capital + paper halt but the order go live (or vice versa). Narrow window, real bug, easy fix.

**Behavior:**
- `OrderIntent` gains an optional `mode: 'paper' | 'live'` field (optional only for backward compat with any test that constructs an intent inline — but live + paper code paths SHOULD always set it).
- The webhook resolves `mode = resolveMode(db, signal.symbol)` once, alongside the existing day-state pick (which must use the SAME resolved value — read it once into a local and feed both the day-state assembly AND the intent).
- `RoutingBroker.placeMarketBuy` accepts the intent and, if `intent.mode` is present, routes by that. If absent (legacy call), falls back to the existing `resolveMode(symbol)` call so no other call sites break.
- `cancelOrder` and `getLtp` routing stay as-is (cancel uses the `paper-` order-id prefix; LTP is broker-agnostic).
- `OrderManager.modeFromOrderId` stays as the source of truth for `positions.mode` (the broker has the final word on what the order id is) — but it should NEVER disagree with `intent.mode` because the intent's mode is what chose the broker. Add an assertion (test-time or `dev`-only) or at minimum a code comment documenting that invariant.

**Test (failing first):**
- The integration test seeds `global_paper_mode = 0`, ingests a signal, then between the webhook's day-state read and the broker's `placeMarketBuy` it flips `global_paper_mode = 1` (achievable in-test by stubbing one of the seam reads or by ordering DB writes in a controlled fixture). Assert the order placed is LIVE (matches the lane the gauntlet evaluated). Without the fix the test should observe the post-flip lane.

---

## Task K.4 — System report mode filter + strategyId-default reservation + atomic mode flip (Important — three small correctness fixes)

**Files:**
- Modify: `src/server/reports.ts` (system report honours `mode`), `src/server/webhook.ts` (strategyId validator rejects `default`), `src/server/dashboard.ts` (mode-flip handler wraps two writes in a transaction).
- Tests:
  - `tests/integration/reports.test.ts` — extend or add a case for `?mode=paper` and `?mode=live` on the system report; assert webhook counts and skip histogram + open-position counts respect the filter.
  - `tests/integration/strategyAttribution.test.ts` — extend to assert `POST /webhook` with `strategyId: "default"` returns a 400 (or whatever the existing validator's error shape is). Also extend to confirm `strategyId: null` (literal JSON null) is treated identically to absent.
  - `tests/integration/perModeIsolation.test.ts` or a new `tests/integration/modeFlipAtomicity.test.ts` — assert the mode-flip endpoint either commits both `symbols.paper_mode` AND the audit row, or commits neither. Easiest demonstration: stub the audit insert to throw, call the endpoint, assert the symbol's `paper_mode` is unchanged.

**Why:** three small money-or-trust-adjacent bugs the reviewer found.

**Behavior — system report mode filter:**
- `src/server/reports.ts` `buildSystemReport` reads `filters.mode` (already parsed) and applies it where the underlying data carries mode:
  - `positions` aggregations (`openPositionsCount` etc.) filter by `positions.mode = ?` when `filters.mode` is set.
  - Webhook counts, error counts, latency p50/p95, skip histogram: today these aggregate `audit_log` which does NOT carry mode. Two options — pick (b) for now:
    - (a) extend `audit_log` to carry mode (schema change + migration + writes everywhere → too big for this batch).
    - (b) leave audit-derived fields unfiltered AND document in the response payload that those fields are always cross-lane (small `note: 'webhook + latency metrics are cross-lane until audit_log carries mode'` field, or per-field meta — implementer's call which shape is least churny). The dashboard renderer should surface that fact in the UI so the operator isn't misled — at minimum a small grey note under the system report.
- If neither option lands cleanly, drop the `?mode=` param from `/api/reports/system` entirely and from the dashboard UI for that report. Pick whichever path keeps the contract honest with the smallest diff.

**Behavior — strategyId="default" reservation:**
- `src/server/webhook.ts`'s `parseStrategyId` (regex `^[A-Za-z0-9_-]+$`) MUST also reject the case-insensitive literal `default`. Return the validator's existing error shape.
- Reason: `repositories.ts` (strategy report repo) treats the filter string `"default"` as the NULL bucket. Allowing it as a stored value makes that exact strategy unfilterable via the API.
- The empty/missing → NULL bucket behaviour stays the same.

**Behavior — atomic mode flip:**
- The mode-flip handler in `src/server/dashboard.ts` currently calls `symbolsRepo.setPaperMode(...)` then `auditRepo.append(...)` as two separate statements. Wrap both in a `db.transaction(() => { … })()`.
- Verify the same pattern is used elsewhere in `dashboard.ts` for symbol enable/disable etc. — if so, extend the wrapping to keep the pattern consistent, but only as a small follow-on; don't expand scope.

---

## Task K.5 — Polish: shared percentile helper + cross-lane lockout documentation

**Files:**
- New: `src/util/percentile.ts` (tiny pure helper).
- Modify: `src/server/reports.ts`, `src/server/dashboard.ts` (use the new helper), `src/execution/orderManager.ts` (update the comment near `lockoutRepo.add`), `src/dashboard/index.html` or `app.js` (modal copy for the mode-flip confirm dialog).
- Test (new): `tests/unit/percentile.test.ts`.

**Why:**
- M4: percentile arithmetic is duplicated between `reports.ts` (`buildSystemReport`) and `dashboard.ts` (`status` endpoint). They use slightly different out-of-range fallbacks (`reports.ts` floors to `samples - 1`, `dashboard.ts` uses `Math.max(0, …)`). Tiny, but drift waiting to happen.
- I6 (doc-only): the current shared-lockout behaviour (a paper SL today locks out the LIVE lane for that symbol for the rest of today, and vice versa) is fail-safe but only correct under the assumption "mode is fixed for the day". Operators can flip the mode mid-day via the promote-to-live UX. Make the assumption explicit in code AND surface it in the UI so the operator isn't surprised.

**Behavior — percentile helper:**
- `src/util/percentile.ts` exports a pure function `percentile(samples: number[], q: number): number` returning `0` (or `NaN` — pick one and stick with it; consider what the callers expect) for empty input. Defines the index convention explicitly in a one-line comment (nearest-rank vs linear-interpolation — match whichever the current implementations are doing, just unify them).
- Replace the inline computations in `reports.ts` and `dashboard.ts` with calls to the helper. The output values for the existing tests MUST NOT change — pin behaviour by running the existing tests first, then refactoring, then re-running.

**Behavior — lockout documentation:**
- Update the comment block near `orderManager.ts:329` (the `lockoutRepo.add` call) to explicitly state: lockout is keyed `(date, symbol)` with NO mode column. Cross-lane spillage on a mid-day mode flip is intentional and fail-safe (blocks trades, never leaks money). To change to per-lane, add a `mode` column to `day_lockout`, update the schema migration, and have `decide()` read the lane-specific list — that's a future-batch change.
- Update the promote-to-live modal copy in the dashboard ("Promote `SYMBOL` to live?") to include a short note: "Any stop-loss lockouts for this symbol from earlier today will continue to apply across both modes for the rest of today." Keep it under one short paragraph.

**Test (failing first):**
- `tests/unit/percentile.test.ts`: empty input, single sample, two samples (p50, p95), many samples (p50, p95). Match the convention you chose. Mirror the values the current `dashboard.ts` and `reports.ts` would emit.

---

## Definition of done for Batch K

- All 5 tasks committed (one commit per task; commit message follows the existing `feat(...)` / `fix(...)` / `chore(...)` convention).
- `bun test` reports all-pass (333 prior + new tests added by this batch).
- `bun run typecheck` reports 0 errors.
- A consolidated review subagent (opus) has reviewed the batch diff and reports APPROVE or APPROVE_WITH_NOTES (no FIX_REQUIRED).
- `auto-order-system.md` memory file updated to reflect Phase 4 + Batch K completion.
