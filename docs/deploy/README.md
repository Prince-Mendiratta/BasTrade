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
- **No order placement outside 09:15–15:30 IST** (Mon–Fri, minus `NSE_HOLIDAYS`; a custom calendar can be
  injected via `inTradingWindow`). A failed flatten never closes a row the broker still holds.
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
- **A refused live alert is LOST.** A live alert refused by the readiness gate (503
  `no_session` / `session_stale` / `tag_sequence_unverified`) or the session gate has already
  consumed its idempotency key, and TradingView does not retry it: the trade for that bar will not
  happen. A missing / yesterday's session raises P1 `live_refused_session_stale` (once a day) —
  log in (`POST /api/session`) before 09:15 IST. R2's inbox will make refused alerts replayable.
- **NSE holidays:** set `NSE_HOLIDAYS` to comma-separated IST dates (e.g.
  `NSE_HOLIDAYS=2026-12-25,2027-01-26`; invalid entries are ignored). On those dates the supervisor
  is read-only, exactly as outside 09:15–15:30 Mon–Fri. The full exchange calendar arrives with R3.
