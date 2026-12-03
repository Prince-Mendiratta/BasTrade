# BasTrade — Dashboard Deploy Runbook

How to cut the public dashboard over from the **core's built-in dashboard** (served
by the Bun/TS core on `:8080`) to the **new TanStack Start control plane** (Node on
`:3000`), and how to roll back.

> These are the operator's cutover steps. The build batch produced the artifacts in
> this folder and made the app runnable — it does **not** touch the live system
> (no Caddy reload, no systemd install, no core restart, no `.env` edits).

---

## 1. Topology (two processes, one domain)

```
                         ┌────────────────────────────────────────────┐
 TradingView  ──POST──►  │  Caddy  (public TLS @ bastrade.princem.si :443) │
 Browser      ──GET──►   │                                              │
                         │   /webhook*  /health*  ─► 127.0.0.1:8080     │  core daemon  (Bun/TS)
                         │   everything else      ─► 127.0.0.1:3000     │  dashboard    (Node/TanStack Start)
                         └────────────────────────────────────────────┘
                                                          │
                                  dashboard ──HTTP──► 127.0.0.1:8080  (core REST, server-side only)
```

- **Core daemon** (`:8080`, unchanged): owns trading — receives TradingView alerts on
  `/webhook`, exposes `/health`, and serves the core REST API the dashboard consumes.
- **Dashboard** (`:3000`, new): TanStack Start app. SSRs the operator UI and talks to
  the core via a **server-only** core-client (the browser never reaches `:8080`).
- **Caddy**: terminates TLS for `bastrade.princem.si` and splits traffic by path.

Both processes bind to **loopback only**; Caddy is the sole public entry point.

---

## 2. The production build & run model

This TanStack Start build (Vite 8) is **self-hosted on Node**. It does **not** emit a
Nitro `.output/` bundle. `npm run build` produces:

- `web/dist/client/` — static client assets (hashed JS/CSS, favicon)
- `web/dist/server/server.js` — a universal **fetch handler** (`{ fetch(req) => Response }`)

`web/server.mjs` is the runnable entry: it imports `dist/server/server.js`, serves
`dist/client` statically via `srvx`, forwards everything else to the fetch handler, and
listens on `PORT` (default 3000), bound to `127.0.0.1`.

```bash
# from web/
npm ci                # install (uses package-lock.json)
npm run build         # emits web/dist/{client,server}
npm start             # == node server.mjs  → http://127.0.0.1:3000
```

`web/.env` is already configured (operator creds, BETTER_AUTH_SECRET,
CORE_DASHBOARD_PASSWORD, CORE_BASE_URL=http://127.0.0.1:8080, PORT=3000,
NODE_ENV=production, AUTH_DB_PATH=./data/auth.db) and `web/data/auth.db` is already
seeded with the operator account. Do **not** overwrite or re-seed them.

---

## 3. Artifacts in this folder

| File | Install target | Purpose |
|------|----------------|---------|
| `bastrade-web.service` | `/etc/systemd/system/bastrade-web.service` | runs `node server.mjs` as `prince`, env from `web/.env`, `Restart=always` |
| `Caddyfile`            | `/etc/caddy/Caddyfile` | path-split routing for `bastrade.princem.si` |

The systemd unit uses the absolute fnm-managed Node path
(`/home/prince/.local/share/fnm/node-versions/v24.16.0/installation/bin/node`).
If Node is upgraded, update `ExecStart` to the new absolute path (find it with
`which node` / `readlink -f "$(which node)"`).

---

## 4. Cutover (operator)

Run from the worktree: `/home/prince/BasTrade/.worktrees/tanstack-control-plane`.

```bash
cd /home/prince/BasTrade/.worktrees/tanstack-control-plane/web

# 4.1 Build the production bundle (creates web/dist/).
npm ci
npm run build

# 4.2 Install + start the web service (binds 127.0.0.1:3000, NOT yet public).
sudo cp ../docs/deploy/bastrade-web.service /etc/systemd/system/bastrade-web.service
sudo systemctl daemon-reload
sudo systemctl enable --now bastrade-web
systemctl status bastrade-web --no-pager        # expect: active (running)

# 4.3 Verify the dashboard is up locally BEFORE touching Caddy.
curl -sS -o /dev/null -w '%{http_code} %{redirect_url}\n' http://127.0.0.1:3000/        # 307 -> /login?redirect=%2F
curl -sSL -o /dev/null -w 'login %{http_code} %{content_type}\n' http://127.0.0.1:3000/  # 200 text/html
curl -sS -o /dev/null -w 'auth %{http_code}\n' http://127.0.0.1:3000/api/auth/get-session # 200

# 4.4 Flip Caddy (keep a backup of the current config first).
sudo cp /etc/caddy/Caddyfile /etc/caddy/Caddyfile.bak.$(date +%Y%m%d-%H%M%S)
sudo cp ../docs/deploy/Caddyfile /etc/caddy/Caddyfile
sudo caddy validate --config /etc/caddy/Caddyfile --adapter caddyfile   # expect: Valid configuration
sudo systemctl reload caddy

# 4.5 Verify end-to-end through the public domain.
curl -sSL -o /dev/null -w 'dash %{http_code}\n'    https://bastrade.princem.si/         # 200 (login)
curl -sS  -o /dev/null -w 'health %{http_code}\n'  https://bastrade.princem.si/health   # 200 (CORE)
# /webhook stays pointed at the core — do NOT send a synthetic trade alert to test it.
```

The core daemon is **never stopped or restarted** during cutover; `/webhook` and
`/health` keep hitting `:8080` throughout.

---

## 5. Rollback (revert to the core's built-in dashboard)

If the new dashboard misbehaves, point Caddy back at the core — its built-in dashboard
on `:8080` serves everything again. This is a single Caddy change; trading is unaffected.

```bash
# 5.1 Restore Caddy to "everything -> core" (the pre-cutover config).
#     Either restore the backup from step 4.4 ...
sudo cp /etc/caddy/Caddyfile.bak.<timestamp> /etc/caddy/Caddyfile
#     ... or write the known-good fallback explicitly:
sudo tee /etc/caddy/Caddyfile >/dev/null <<'EOF'
bastrade.princem.si {
	reverse_proxy 127.0.0.1:8080
}
EOF

sudo caddy validate --config /etc/caddy/Caddyfile --adapter caddyfile   # expect: Valid configuration
sudo systemctl reload caddy

# 5.2 Confirm the core's dashboard is back.
curl -sSL -o /dev/null -w 'dash %{http_code}\n' https://bastrade.princem.si/   # 200 from CORE

# 5.3 (optional) Stop the web service while you investigate.
sudo systemctl disable --now bastrade-web
```

Because the new dashboard is read-mostly and proxies all writes to the core (which keeps
all the safety guards), rolling back the Caddy route fully reverts the operator surface
with no data migration.

---

## 6. Operating the web service

```bash
systemctl status bastrade-web --no-pager
journalctl -u bastrade-web -f            # live logs
sudo systemctl restart bastrade-web      # after a rebuild (npm run build) to pick up new dist/
```

After deploying new code: `git pull` → `npm ci` → `npm run build` → `sudo systemctl restart bastrade-web`.

## SQLite durability (Wave 2 R1b)

Since R1b the core opens `data/bastrade.db` in **WAL mode** with `synchronous=FULL` and a
5 s `busy_timeout` (`src/store/db.ts`). The first boot on the new code converts the file in
place (persistent; no data change). Consequences for operations:

- **Backups must include the WAL.** While the core runs, committed data can live in
  `bastrade.db-wal` (+ `bastrade.db-shm`). Copy all three files together, or — preferred —
  take a consistent snapshot with `sqlite3 data/bastrade.db "VACUUM INTO '/path/backup.db'"`
  (works while the core is running; the snapshot is a single self-contained file).
- **Graceful shutdown checkpoints.** On SIGINT/SIGTERM the core runs
  `PRAGMA wal_checkpoint(TRUNCATE)` before exiting, so after a clean stop `bastrade.db` alone
  is complete. After a crash/kill the `-wal` file is replayed automatically on the next open —
  never delete it by hand.
- Measured on this VM: one commit ≈ 3.1 ms (WAL + FULL) vs ≈ 12.6 ms before (rollback journal).

## PositionSupervisor (Wave 2 R1b) — what it does on its own

The supervisor (`src/execution/supervisor.ts`) replaces the reconciler. It runs at boot, on every
LTP / order-update feed reconnect, and every 15 s in market hours (5 min otherwise). It will:

- protect an entry that filled while the core was down (place its stop + target);
- re-arm a missing stop/target on a position the broker still holds (adopting a tagged order
  first); if a stop cannot be re-armed it **flattens** the position and raises a P1;
- book a stop/target that filled while the core was down (sibling cancelled, lockout written);
- close a row only when the broker is flat on it (P&L from the trade book when available);
- cancel working orders carrying our `B…` tag that no live position owns; **orders tagged
  `BTCANARY…` (the canary) and untagged orders are never touched** (untagged → alert only);
- orphan positions (broker quantity no row explains): **alert only** by default.

**protect_failed settlement caveat.** When a flatten failed to place, the row is settled from the
trade book: first our own tagged flatten, otherwise an untracked exit-side execution of the same
symbol and quantity — usually the operator's manual square-off, but it could be an unrelated
manual trade of the same size. Check the audit row (`protect_failed_settled`) against the broker
statement. A row whose flatten is in an earlier day's book is audited once
(`protect_failed_unsettled:stale_previous_day`) and then left for the operator.

### Supervisor safety rules added by the R1 review (part 2)

- **Freshness grace (30 s).** A position whose entry, fill or legs changed within 30 s of a pass's
  snapshot is left to the next pass — the snapshot (4 sequential REST reads) can predate them.
- **Two flat passes + corroboration.** A row is closed as an external (manual / RMS) exit only when
  the broker is flat on it on two consecutive passes AND either an untracked exit-side execution
  is in the trade book or none of its legs is still working. Otherwise a P1 `flat_uncorroborated`.
- **Held quantity.** After a partial exit every new stop / target / flatten is sized from what is
  still held (filled entry − executed exit legs); no working exit order may exceed it (I7).
- **Never cancelled by the orphan pass:** our own working flatten, or any order that would reduce
  a position the broker holds — those raise a P1 instead.
- **Mixed account.** If today's trade book shows trades in a symbol that are not ours, the
  supervisor holds (P1 `mixed_account_hold`) rather than placing legs against the trader's shares.
- **Canary note (unverified):** whether `getHolding` quantity is already reduced by today's
  DELIVERY sale. The supervisor assumes it is NOT (holdings − today's sale = held).

### Exit-capacity guard and the R1 review round 3 rules

- **One central guard** (`OrderManager.exitCapacity`): no stop / target / flatten / square-off /
  re-arm / re-place / re-send may exceed `held − Σ unfilled working exit qty` of its OCO slot
  (held = filled entry − every exit fill, superseded legs included; unknown intents count as
  working). One stop + one target may coexist; a flatten next to a working stop may not. A refusal
  is a P1 `exit_capacity_refused` and the caller HOLDS (never a blind flatten).
- **One missed read is never proof:** a stop missing from one order-book snapshot is re-armed only
  if it is missing again on the next pass (or its id shows a terminal status; legs from an earlier
  day are known expired).
- **No order placement outside 09:15–15:30 IST on an NSE trading day** (R3b: the built-in NSE
  calendar, `src/util/calendar.ts`, plus `NSE_HOLIDAYS`; a custom window can be injected via
  `inTradingWindow`). A failed flatten never closes a row the broker still holds.
- **Same-day DB restore:** live entries wait (503 `tag_sequence_unverified`) until today's order
  and trade books were read and the positions sequence moved past every ordertag seen.
- **Partly filled entry + failed stop:** the entry is cancelled first and the final filled qty is
  flattened; any fill that still arrives later is flattened too (role X), P1.
- **Canary notes (unverified on Angel):** (1) `modifyOrder` quantity is the order's TOTAL quantity
  (filled + remaining) — we send `leg.filled + held`; (2) the order book's time fields (we do not
  yet parse a placement time from Angel's book; the "placed before the intent" check is active
  only where the broker reports one); (3) whether `getHolding` is reduced by today's sale.

### The live-lane switch: `ORDERTAG_ECHO_VERIFIED` (R1 re-verify N1)

- **Default: the LIVE lane is closed.** With `LIVE_REQUIRES_ORDERTAG_ECHO` on (the default) and
  `ORDERTAG_ECHO_VERIFIED` off (the default), every LIVE entry is skipped with
  `live_blocked_echo_unverified` (a P1 once a day). Paper trading is unaffected.
- **The canary flips it.** Once the live canary has proven that Angel's order book (and the push
  feed) echo `ordertag`, set `ORDERTAG_ECHO_VERIFIED=1` and restart. Only then do live entries flow.
  Setting `LIVE_REQUIRES_ORDERTAG_ECHO=0` instead is a deliberate override: an ambiguous live order
  can then be found / proven absent only by shape.
- **Never stranded.** Without echo proof an unknown stop is proven absent by SHAPE (the broker holds
  the qty, no working/complete order of the stop's shape, no matching execution) and re-placed. A
  held position with no working stop for longer than `NAKED_MAX_MS` (default 2 min) is flattened
  (P1 `naked_deadline_flatten`).
- **Flat but our legs still working:** corroborated by the trade book's net; otherwise after ~5 min
  the legs are cancelled (P1 `flat_uncorroborated_cancel`) and the next pass closes or re-arms.
  That blind cancel applies ONLY when the trade book is unreadable or ambiguous (R1 final, G1).
- **Position book contradicted (G1):** if the position book shows flat but today's readable trade
  book still nets to the row's held qty (beyond our other rows), the position book is taken to be
  wrong: the legs stay, the row stays open, and P1 `position_book_contradicted` re-pages every
  `NAKED_MAX_MS` until the books agree. Check Angel's position book by hand when this fires.
- **Re-open safety net (G1b):** a row the supervisor closed `manual` within the last 30 min whose
  exact held qty the broker shows again (same symbol / side / product, one such row, and no
  untracked trade by the trader in that symbol today) is re-opened, the close's day-state money
  math is reversed (exactly what the close subtracted from deployed capital — it clamps at 0), and its protection is re-armed through the guard (P1 `row_reopened_held`). A
  `halted` flag the close may have set is NOT undone automatically.
- **Manual reset of a halt caused by an erroneous close (operator).** The re-open reverses the
  close's P&L and deployed capital, but if that P&L had tripped the daily max-loss halt, the day
  stays halted (no new entries). After checking on Angel that the position really is held and the
  day's real P&L is above the limit: stop the core (`systemctl stop` the service), take a backup of
  the DB, then run, with the date the dashboard shows for today:
  `sqlite3 data/bastrade.db "UPDATE day_state SET halted = 0 WHERE date = 'YYYY-MM-DD';"`
  (`paper_halted` for the paper lane), and start the core again. There is no dashboard control for
  this yet (R2). Never do it while the real P&L is at or below the limit.
- **Order of a pass:** snapshot → resurrect late working legs (counted by the guard from the start)
  → stale intents → leftover entry intents → pending rows → open rows → protect_failed settlement →
  unknown excess / non-current legs → orphan POSITIONS (re-open safety net) → orphan ORDERS (the
  surplus rule). A re-open therefore always sees a still-working stop before the surplus rule
  could cancel it.
- **`getPosition` returning `data:null`** is treated as UNREADABLE (P1 `positions_unreadable`,
  paged once per `NAKED_MAX_MS`; the pass changes nothing for open rows) only while an open row is
  EXPECTED in today's day position book — any MIS / NRML row, or a CNC row opened or with an exit
  executed today — and today's readable trade book has a trade in one of those symbols. Otherwise
  null is an empty day book (an overnight CNC is then judged from holdings, as in v1).
  **Canary note:** confirm what Angel's `getPosition` returns when there are no day positions
  (expected: `data:null`).
- **Never two stops (R1 final H):** a stop / target of ours that is working at the broker but is
  not its position's current leg — e.g. one judged absent because Angel's book lagged, which then
  turns up — is resurrected (its intent back to `placed`, P1 `order_resurrected`, so the guard
  counts it) and, if its slot would then exceed what the position holds, CANCELLED (P1
  `surplus_exit_cancelled`, or `stray_shape_cancelled` when matched by shape without a tag) —
  even when it would reduce a held position. The current leg is always the one kept. Only legs
  VISIBLE as working in the pass snapshot count against the slot (an attempt that never reached
  Angel cannot push out the only real stop); a late leg that fits, on an open row with no visibly
  working leg of its kind, is ADOPTED as that leg (P1 `late_leg_adopted`). Nothing is cancelled for
  a pending row whose entry order is missing from the snapshot. Stop / target intents judged absent
  stay on the shape watch list for the rest of the IST day, and an unknown, non-current stop /
  target of an open row is settled on each pass.
- **A failed flatten never closes a held row:** if the flatten of a pending (unprotected) row
  fails or its outcome is unknown, and the broker holds the quantity (or the position book cannot
  be read), the row stays `pending` with P1 `flatten_failed_hold`; the supervisor re-protects it
  or flattens it again at the naked deadline.
- **Unknown excess flattens (role X)** are settled on every supervisor pass (by tag, trade book and
  net position), so one stuck `unknown` does not block the excess forever.
- **Naked deadline and hidden stops:** an unknown stop is marked absent at the deadline only if a
  fresh read on every step of the protective schedule shows no order of its shape; otherwise it
  stays unknown, the guard refuses the flatten, and the hold re-pages.
- **Known no-echo limitation (A3):** without a verified ordertag echo, if the trader has placed a
  stop IDENTICAL to ours (same symbol, side, qty, trigger), our unknown stop cannot be told apart
  from theirs: the row stays `pending` (held, re-paged) and nothing is cancelled. The live gate
  (`ORDERTAG_ECHO_VERIFIED`) keeps the live lane closed in this mode, so this only matters if the
  gate is overridden.
- **Mixed account:** the hold applies only while the trader's own trades in the symbol net to
  non-zero.

### R1 re-verify addendum — excess flattens, re-pages, the boot gate, holidays

- **Role X (excess flatten) never re-sells.** Quantity an earlier X sells or sold (working /
  unknown at full qty, done by what executed, failed not at all) is excluded when a later entry
  fill grows the position: the legs grow to `entry filled − ΣX`, and a new X may sell at most
  `entry filled − position qty − ΣX` (its own guard; a refusal is P1 `exit_capacity_refused`).
- **Naked holds re-page.** A held position with no working stop pages P1 `naked_hold_escalation`
  once per `NAKED_MAX_MS` it lasts. Inside the trading window the first escalation also flattens
  (`naked_deadline_flatten`); outside it (or on a holiday) the supervisor only pages.
- **Live readiness is checked at login.** `POST /api/session` success runs the tag-sequence read at
  once (`live_entries_not_ready: …` is audited if the book is unreadable; the supervisor retries on
  every pass), so the first live alert does not pay two rate-limited REST reads.
- **(Superseded by R2, below.)** Before R2 a live alert refused by the readiness gate (503) was
  lost. Since R2 it is accepted into the inbox and **held** until live entries are ready, or until
  it goes stale. A missing / yesterday's session still raises P1 `live_refused_session_stale`
  (once a day) — log in (`POST /api/session`) before 09:15 IST.
- **NSE holidays:** since R3b the 2026 list is BUILT IN (verified against NSE's primary sources;
  see `docs/runbooks/square-off.md`). `NSE_HOLIDAYS` (comma-separated IST dates, e.g.
  `NSE_HOLIDAYS=2027-03-22`; invalid entries are ignored) merges on top — use it for 2027 until the
  built-in list is updated (P1 `calendar_coverage_low` fires daily from 30 days before the list
  runs out, i.e. from 1 Dec 2026). On a holiday the supervisor is read-only and alerts SKIP
  `outside_hours`.

## End-of-day square-off (Wave 2 R3b)

See `docs/runbooks/square-off.md`. In short: our own watchdog squares off every open MIS position
(live and paper) at `squareOffTime` (default **15:00**, futures `futSquareOffTime` **15:10**) —
before Angel's 15:10 equity auto square-off (₹20/order) — and no new entry is accepted after
`lastEntryTime` (default **14:55**). **These times are the trader's decision.** It runs on every
supervisor-loop tick and once at boot (the catch-up), and is idempotent across restarts
(`eod_run`). Pages: `squareoff_missed`, `squareoff_failed`, `squareoff_gave_up`,
`squareoff_cancel_unproven`, `squareoff_unresolved`, `squareoff_stuck`, `squareoff_no_session`,
`expiry_contract_open`, `calendar_coverage_low` (P1) and `eod_late` (P2).

## Durable alert intake (Wave 2 R2)

### What the webhook's 200 means now

`POST /webhook` answers **200 = "accepted and durable"**, not "placed". The handler only:

1. caps the body at `WEBHOOK_MAX_BODY_BYTES` (16 KB) → **413** `payload_too_large` (the socket
   itself refuses anything over 4× that, 64 KB minimum, before buffering it);
2. parses it → **400** `invalid_json` / `invalid_strategy_id`;
3. checks the shared secret in constant time, **before anything is stored** → **401**
   `unauthorized` (a forged alert can no longer burn a real idempotency key or fill the inbox);
4. commits ONE transaction — the `webhook` audit row, the `alert_inbox` row and the idempotency
   key (one fsync under WAL + FULL) → **200** `{ok, accepted: true, id, traceId}`; a repeat of the
   same `symbol:action:barTime` is **200** `{duplicate: true, decision: "SKIP", reason: "duplicate"}`;
5. if the DB (or the settings row) is unavailable, nothing is stored → **503** `unavailable`.
   This is the ONLY 5xx, and the only case where we WANT TradingView's resend.

Bodies are generic codes; broker / internal error text is never returned (it stays in
`audit_log`). **Nothing is written to the DB before the secret is verified** (review M1): a reject
(400 / 401 / 413) is a log line, a metrics counter (`webhooks_by_reason`) and an in-memory tally;
once a minute (and on the drain) ONE coalesced audit row per reason is written with
`{"coalesced": n, from, to}` — reports count it as n. A flood of 1500 junk requests delays a real
alert's 200 by ~70–160 ms (it was ~5.5 s, past TradingView's 3 s cancel). A business outcome — any SKIP, a broker rejection — is decided later by the worker
and is visible in `GET /api/inbox`, the audit log and the alert's trace, never as an HTTP error.

Measured on this VM (file DB, WAL + FULL, 150 alerts, `tests/integration/inbox.latency.test.ts`):
request → 200 median **≈ 3.3 ms** (p95 ≈ 6 ms), one commit per webhook. Before R2 the 200 waited
for the whole decide + `placeEntry` path: ≈ 20 ms median against an instant mock broker, plus the
real Angel round trip (100–500 ms, unbounded on a slow call). Receipt → entry POST ack ≈ 8.5 ms
median (was ≈ 13 ms): two commits before the POST (the intake + the decide/reserve commit).

### The inbox and its states (`alert_inbox`, `GET /api/inbox?limit=`)

| state | meaning | what happens next |
|---|---|---|
| `received` | committed by the webhook, not decided yet — or **held** (`held_reason`) | the worker decides it, in arrival order |
| `processing` | decided PLACE: the pending position + entry intent are committed, the broker call is in flight (or the process died during it) | settled from its position: never re-decided, never re-placed |
| `done` | finished: `decision` SKIP + `reason`, or PLACE acknowledged (`entry_order_id`) | — |
| `failed` | PLACE, but the entry definitely never reached the broker (`place_failed`, `entry_failed`, `settings_missing`) | — |
| `stale` | older than `MAX_ALERT_AGE_S` when the worker reached it | **no order**; audited SKIP `stale` + `alert:P2:alert_stale` |

`GET /api/inbox?limit=N` (session-gated, newest first, N ≤ 500, default 50) returns
`{counts, worker: {started, inFlight}, rows}`. A row whose `reason` is `entry_unresolved` is a
`processing` row whose entry outcome R1 has not settled yet (the supervisor resolves it by
ordertag; see the R1 sections above).

### The worker: serial decide + reserve

One worker drains the inbox in arrival order. For each row it assembles the engine inputs, calls
the pure `decide()`, and on PLACE commits — in ONE transaction — the pending position (with its
**capital charge** = qty × the LTP the gauntlet used), the entry's write-ahead intent and the
inbox row's `processing` mark. Only then does it send the entry; the broker call runs outside the
serial step, so a slow Angel round trip does not hold up other symbols. Consequences:

- **Concurrent alerts cannot breach the caps** (audit R12): a later alert sees the earlier entry as
  a pending position (one-per-symbol, max-open) and its capital charge (capital).
- **Deployed capital is derived**, not the `day_state` counter: Σ capital charge over the lane's
  pending + open positions (paper and live separately). The old counter restarted at 0 each day, so
  a CNC position carried overnight dropped out of the capital check (and its exit drove the figure
  negative). The counter is still kept as the per-day booking record; `/api/status`'s
  `deployedCapital` / `paperDeployedCapital` now show the derived figures.
- **What a position charges** (review F1/F2): equity reserves qty × LTP at the decision and, on
  the fill, max(reservation, REQUESTED qty × fill average) — a partial entry fill does NOT release
  the unfilled remainder (it can still fill). A future reserves the engine's margin figure (lots ×
  margin/lot × (1 + buffer)) and keeps it through partial and full fills (never the notional). The
  engine sees each active row's charge as `OpenPosition.capitalCharge` (its futures margin gate).
- **Capital is released only at close** (the row leaving pending/open: an exit, a failed entry).
  A partial EXIT releases nothing; an entry whose remainder is cancelled keeps the full reservation
  until the position closes. Both err on the safe side (under-using capital, never over-using it).
- **Decide + reserve is one IMMEDIATE transaction** (review N1): the write lock is taken before the
  gauntlet reads, so another connection or process cannot commit an entry in between.
- **Live readiness holds, it does not refuse.** A live alert that arrives before live entries are
  ready (no session today / tag sequence unverified) stays `received` with `held_reason` and is
  retried every second; it trades once ready, or goes `stale`. The first hold is audited (`HOLD`).
  The readiness await blocks the serial queue while it runs (rows are decided one at a time); a
  "not ready" answer is reused for the rest of the pass. Staleness is checked AGAIN after the await,
  right before the reservation (review F3).
- **A broken send never fails a row that may be at the broker** (review F5): an exception in the
  entry send is classified from the position — failed at the broker → `failed`; acknowledged → `done`;
  otherwise the row stays `processing` / `entry_unresolved` for R1's supervisor. Such rows are
  re-checked every second and after every supervisor pass, so they settle as soon as the entry does.
- **A cold LTP right after a restart is held** (`ltp_cold`) for `LTP_WARMUP_MS` (15 s) after the
  worker starts, instead of being skipped `outside_price_band` while the feed is still connecting.
- The `no_session` session gate (no session row at all) and the echo gate
  (`live_blocked_echo_unverified`) still SKIP, as before.

### Staleness: `MAX_ALERT_AGE_S` — **the trader's decision (default 60 s)**

An inbox row older than `MAX_ALERT_AGE_S` when the worker reaches it — measured from our receipt,
and also from TradingView's `firedAt` when the alert carries a plausible one — is marked `stale`
and NOT traded. In normal running the worker reaches a row within milliseconds; the bound matters
for rows **held** (readiness) or **replayed after a restart**. It answers: "how late may an alert
still open a position?" The default 60 s is the audit's proposal and needs the trader's sign-off;
set `MAX_ALERT_AGE_S` in `.env` (minimum 1). If 3 alerts in a row are fresh by our receipt but
stale by `firedAt` alone, the core raises P1 `fired_at_skew` (once a day): our clock, or
TradingView's delivery queue, is off — check `timedatectl` / chrony before trusting the bound. The price-band guard still protects against a moved
price; the age bound protects against acting on a stale intent.

### Boot order (listen-first)

1. **Listen at once.** The app is built with a deferred instrument resolver and the worker NOT
   started; `Bun.serve` binds immediately (`boot_listening_first`). From here alerts are durably
   accepted — a slow boot no longer loses them (audit R08). `POST /api/session` answers 503
   `booting` until the scrip master is loaded.
2. **Recover** (`runRecovery`):
   - the scrip master: the download is bounded (30 s); if it fails or times out the **stale on-disk
     cache** is used with P1 `scrip_master_stale`; only with no usable cache at all is the boot
     fatal (drain + exit 1, systemd restarts; accepted alerts stay in the inbox);
   - optional steps, each guarded (a failure is logged, never skips what follows): recorders,
     maintenance, then — after the boot pass — the LTP feed and the order-update push client;
   - the boot supervisor pass (R1: reconcile, tag-sequence bump, re-arm, readiness), run through the
     supervisor loop so a drain waits for it; a broker failure inside it is logged and retried by the
     loop;
   - the safety steps — the OrderPoller (when `ANGEL_USE_ORDER_POLLER=1`) and the periodic supervisor
     loop: a throw here, or any unexpected throw out of recovery, is **fatal**: the worker never
     starts unsupervised;
   - a drain that begins during recovery stops it before the feeds / poller / loop, and the worker
     is not started.
3. **Start the worker** (`boot_worker_started`): settle `processing` rows from their positions
   (an entry R1 found by tag → `done`; proven absent → `failed`; still unknown → left for the
   supervisor), then replay `received` rows oldest first, subject to `MAX_ALERT_AGE_S`.

**Readiness is visible.** `GET /health` returns `{ok, service, instance, ready, ts}`; `ready` is
true once the worker has started. The status stays **200** while booting on purpose: listen-first
exists so alerts are ACCEPTED during boot, and a 503 would make a health-checking proxy stop routing
`/webhook` exactly then. Monitors (R4's watchdog) must read `ready`. If the worker has not started
`BOOT_NOT_READY_MS` (60 s) after the listener came up, the core logs and audits P1 `boot_not_ready`
(alerts are being accepted but nothing decides them; they will go stale).

### Graceful SIGTERM drain (`SHUTDOWN_DRAIN_MS`, default 20 s)

`systemctl stop/restart bastrade` now drains instead of exiting at once (audit R16):

1. the worker picks no new rows; the current row and every in-flight entry send finish — the
   listener keeps **accepting into the inbox** meanwhile (those rows replay on the next boot);
2. the supervisor loop / poller / maintenance stop; a supervisor pass already running and every
   fill / exit handler in flight finish (`orderManager.idle`);
3. the order-update client and the LTP feeds close;
4. the HTTP listener stops accepting NEW connections (`server.stop(false)`). It does not wait for
   requests on already-open keep-alive connections (Bun keeps serving those for ~10 s); one cut off
   mid-way before its commit is a Caddy 502, which TradingView resends — never a lost accepted alert;
5. the recorders and the tracer flush; `PRAGMA wal_checkpoint(TRUNCATE)`; the DB closes; exit 0.

If the deadline passes, the remaining steps still run (flush, checkpoint, close) and the process
exits **1** (`drain_worker_timeout` / `drain_background_timeout` in the log). Keep systemd's
`TimeoutStopSec` above `SHUTDOWN_DRAIN_MS` (the default 90 s is fine). Restart drills K1, K2, K19
and K24 (`tests/e2e/inboxDrills.test.ts`) cover a kill after the commit, a kill mid-processing,
an alert burst during boot and a SIGTERM mid-processing.

### New settings (all optional)

| env | default | meaning |
|---|---|---|
| `MAX_ALERT_AGE_S` | 60 | staleness bound — **trader's decision** |
| `WEBHOOK_MAX_BODY_BYTES` | 16384 | POST /webhook body cap (413 above it) |
| `SHUTDOWN_DRAIN_MS` | 20000 | SIGTERM drain bound |
| `LTP_WARMUP_MS` | 15000 | after a start, hold cold-LTP alerts this long |
| `BOOT_NOT_READY_MS` | 60000 | P1 `boot_not_ready` if the worker has not started by then |

### Rollback note

R2 keeps writing the old `idempotency` table in the same commit, so rolling back to pre-R2 code
keeps the dedup history. Pre-R2 code ignores `alert_inbox`: rows still `received` at the rollback
are not replayed by it.

## Session, feeds and the scrip master (Wave 2 R3a)

"Trading day" here is the NSE calendar (`src/util/calendar.ts`: the built-in holiday list, plus
`NSE_HOLIDAYS` added on top) — the same predicate the alert worker uses (`wired.isTradingDay`). The
R3b square-off's live lane uses the same session picture: it waits briefly while a re-mint is coming,
and treats a dead or missing session as not ready (P1 `squareoff_no_session`).

Code: `src/broker/sessionManager.ts`, `src/broker/feedManager.ts`, `src/broker/feed.ts`,
`src/broker/orderUpdates.ts`, `src/broker/scripMasterRefresh.ts`, `src/broker/authErrors.ts`.
Drills: `tests/e2e/r3a.drills.test.ts` (K16, K17, K18, the scrip-master failure, a full simulated day).

### The session (SessionManager)

- **A session counts only if it was minted on today's IST date.** An earlier day's row is not used:
  the REST client sends no JWT with it, and neither socket dials Angel with it.
- **Generate Session** (`POST /api/session`) goes through the SessionManager. A second press in the
  day hot-swaps the new tokens into the SAME LTP feed and order-update socket (it used to open a
  second feed and leave the old one reconnecting with dead tokens).
- **Re-mint on a session error.** When an authed call fails with a session error code, ONE login
  runs (concurrent failures share it), the feeds swap tokens, and a retry-safe call (a read or a
  cancel) is re-sent once. The REST layer never re-sends `placeOrder` / `modifyOrder`; instead:
  - **an entry** rejected at the gateway for its token (HTTP 401, AG8001/AG8002/AG8003 — it never
    reached the exchange) is **re-queued once** (`AUTH_REQUEUE_ENTRY`, default on). In one
    transaction the position stays `failed`, the same inbox row returns to `received` (held
    `session_reminting`, `auth_requeued=1`), with an audit row and P2 `entry_auth_requeued`. The
    worker re-decides it from scratch (fresh price, caps, lockout, band; a new position and
    ordertag), still bounded by `MAX_ALERT_AGE_S` from the ORIGINAL receipt. A second rejection, or
    AB1010/AB1011, or an ambiguous outcome, is not re-queued;
  - **a stop / target / flatten** rejected at the gateway for its token (the same 401 /
    AG8001–AG8003 set; AB1010/AB1011 keep R1's existing path) is re-placed ONCE (attempt bumped)
    after waiting up to 10 s for the re-mint — a token blip at fill time no longer flattens the
    trade. Only if that fails does the old path (flatten) run;
  - alerts arriving while the re-mint runs or is owed are HELD (`session_reminting`), not sent. When
    no re-mint will happen (re-mint disabled, a daily cap reached, credentials rejected) they are held
    `session_dead` (and go stale) until a manual Generate Session.
- **The mint never waits on the sockets.** The persisted session is the mint; the socket hot-swap
  runs detached. Both sockets have a 10 s handshake timeout. P1 `session_mint_stuck` if one login
  stays in flight more than 30 s.
- **Automatic logins are bounded.** At most `SESSION_MINT_MAX_ATTEMPTS_PER_DAY` (default 5)
  automatic login ATTEMPTS per IST day, auto-mint and re-mint together (P1
  `session_mint_attempts_exhausted`). A **credential rejection** (AB1000–AB1002, or an invalid
  TOTP / MPIN / password message) stops them at once: manual only for the day, P1
  `session_credentials_rejected` (both "Invalid totp" and Angel's "Login Id or password is invalid"
  word orders are recognised). A successful manual Generate Session clears it. (A changed MPIN
  or TOTP secret would otherwise hammer Angel's login from our registered IP and risk a block.)
  Guards against a loop: a token rejected within `SESSION_REMINT_COOLDOWN_MS` of its mint is not
  re-minted at once (P1 `session_rejected_after_mint`, retried after backoff); at most
  `SESSION_REMINT_MAX_PER_DAY` re-mints (P1 `session_remint_exhausted`); a failed login backs off
  (P1 `session_mint_failed`). A re-mint needs a session minted today: with auto-mint off it never
  creates the day's first session. If Angel ever invalidates our token because someone logged in
  elsewhere with the same API key, the daily cap stops a ping-pong.
- **Session error codes** (`src/broker/authErrors.ts`): `AG8001` "Invalid Token", `AG8002` "Token
  Expired", `AG8003` "Token missing", `AB1010` "AMX Session Expired" and `AB1011` "Client not
  login" are all DOC-VERIFIED (listed exactly in Angel's official exceptions table); LIVE CAPTURE
  PENDING — pin the live envelopes from the first capture. HTTP 401 counts; HTTP 403 does NOT
  (Angel uses 403 for its rate limit).
- **A rejected socket handshake** (Bun's client reports only "Expected 101 status code", with no
  HTTP status) twice in a row → one authed REST read checks the session. A session error there
  re-mints. If the read succeeds, the cause is something else: P1 `feed_handshake_rejected`.
- **Auto-mint: `AUTO_MINT_SESSION`, default OFF. This is Prince's decision.** When on, the
  SessionManager logs in at `AUTO_MINT_AT` (08:45 IST) on trading days. It catches up after a late
  boot and retries with backoff until the close. **It becomes mandatory once any symbol carries a
  position overnight**, because the 09:15 re-arm needs a session before the open.
- P1 `no_session` fires once at `NO_SESSION_ALERT_AT` (09:10) on a trading day with no session,
  whatever the auto-mint flag says.
- **The capital confirmation is never automatic.** It stays the trader's morning click.

### The sockets (FeedManager)

- One owner of the trading LTP feed and the order-update socket. The tick recorder keeps its own
  socket.
- Reconnects use jittered exponential backoff, from 0.5 s up to a 30 s cap.
- A keepalive runs every 10 s on both sockets: the text `ping` plus a protocol ping. **Half-open
  detection:** if nothing comes back for 30 s, the socket is reconnected.
- **The no-tick watchdog** runs in market hours only. Every staleness clock (no ticks, a stale
  symbol, the order socket down) starts no earlier than today's session open from the NSE calendar
  (09:15, or a special session's own open), so the pre-open lull (ticks stop at 09:08) does not
  alarm at 09:15:00:
  - no tick on any subscribed token for `FEED_NO_TICK_RECONNECT_MS` → reconnect + P1 `ltp_no_ticks`.
    Each forced reconnect that brings no tick doubles the gap before the next (cap 5 min), so a
    small book in a lull does not reconnect, and kick the supervisor, every window;
  - an enabled symbol with no tick for `FEED_STALE_ALERT_MS` → P1 `ltp_symbol_stale` (once per
    episode);
  - the order-update socket down for `ORDER_UPDATES_DOWN_ALERT_MS` → P1 `order_updates_down`.
- The enabled symbols — plus every symbol still holding an open or pending position, by its stored
  contract — are re-read every 5 s, and the feed subscribes or unsubscribes the difference live. A
  symbol enabled mid-day is priced without a restart; disabling one never drops a held position's
  price.
- The price cache is keyed by `exchangeType:token`, so NSE and NFO tokens cannot collide.
- Every socket RE-connect kicks the supervisor, which catches up fills missed while it was down
  (K18).
- `GET /api/metrics` → `health.session`, `health.feeds`. These show:
  - per-symbol tick age;
  - reconnect counts;
  - socket states;
  - the live-readiness inputs.

### Live-entry readiness (`LIVE_REQUIRES_FEEDS`, default on)

A LIVE entry needs all of the following:
- a session valid today that is not being re-minted;
- the order-update socket open (or `ANGEL_USE_ORDER_POLLER=1`);
- a tick for the symbol within `LIVE_FRESH_TICK_MS`.

Otherwise the alert is **held** (`order_stream_down`, `ltp_unhealthy`, `session_reminting`,
`session_dead`) and
retried. It is still bounded by `MAX_ALERT_AGE_S`: an alert that waits too long ends `stale` and is
never traded. With `HOLD_LIVE_ON_MISSING_LTP` (default on), a live alert with no fresh LTP is also
held rather than skipped `outside_price_band`. Paper is unchanged.

### The scrip master (daily refresh)

- It refreshes once per IST trading day at `SCRIP_REFRESH_AT` (08:30), and at boot when the cache
  file is from an earlier IST day. A cache already downloaded today after 08:30 (a mid-morning
  restart) counts as today's run.
- The daily run and its retries happen only before 09:15 (parsing the real master blocks the event
  loop for about 190 ms); the boot catch-up may run at any time.
- The download is bounded, then validated before anything changes:
  - it must be a JSON array;
  - it must contain equity rows, at least 90% of the previous master's equity rows;
  - it must be at least half the previous row count;
  - every enabled or held (equity) symbol the master in use resolves must still resolve.
- If it passes, the file is written atomically (temp file + rename) and the resolver is swapped by
  one reference. A lookup already in flight finishes on the old resolver.
- **A failure keeps the old master**, in memory and on disk, with P1 `scrip_master_refresh_failed`
  (once a day). It is retried every 5 minutes. The resolver is never emptied.
- Open positions keep their stored contract snapshots (F1), so a refresh never changes an open
  position's contract.

## Release-folder deploys, backups and host checks (Wave 2 R5)

After the one-time [first migration](../runbooks/first-migration.md) (run by the lead with Prince):
- production runs from `/home/prince/bastrade/current`, an immutable, self-contained release with its
  own `node_modules` and pinned bun / node;
- state lives in `/home/prince/bastrade/shared`;
- §4–6 above (`npm run build` + restart in the worktree) are **superseded**.

| Task | Runbook |
|---|---|
| Deploy, emergency deploy (the quiet-window guard: 08:40–15:40 IST NSE default, configurable for MCX), rollback, Caddy allowlist | [`docs/runbooks/deploy.md`](../runbooks/deploy.md) |
| The one-time move off the dev checkout + worktree (step-by-step, a rollback per step) | [`docs/runbooks/first-migration.md`](../runbooks/first-migration.md) |
| Encrypted backups to Azure Blob, the restore drill, a real restore | [`docs/runbooks/backups.md`](../runbooks/backups.md) |

The templates are in `deploy/`; the tools are in `scripts/ops/`. A full dry run, all under /tmp:
`bun scripts/ops/dry-run-deploy.ts`.
