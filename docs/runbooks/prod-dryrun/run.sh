#!/usr/bin/env bash
# Production DB dry run on the new code (docs/runbooks/prod-dryrun-report.md), in one command:
#
#   docs/runbooks/prod-dryrun/run.sh <core.db> <auth.db> [<old ref, default prod-v2-20261203>]
#   env: NEW_REPO (the checkout whose code is "new"; default the checkout holding this kit, e.g. a
#        `git worktree add` of $TAG with `bun install` done) · BUN (default bun) · NODE (default node; the web server's node) ·
#        WEB_NODE_MODULES (a web/node_modules with better-auth + better-sqlite3; default $WEB/node_modules)
#
# 1. Copies both DBs READ-ONLY (bun:sqlite { readonly: true } + VACUUM INTO; no read-write fallback)
#    into a private mktemp dir (mode 700, files 600).
# 2. Migrates the core copy with THIS checkout's openDb (twice), diffs state and schema (vs a fresh DB).
# 3. Boots THIS checkout's core on the copy with the angel-sim on loopback: Monday 09:12–09:20:30 and
#    Saturday 11:00–11:10 (sim time, 10x): health, dashboard API, wrong / empty-secret webhooks.
# 4. Reopens the migrated copy with the OLD ref (a temp git worktree): openDb + reads, then a full old
#    core boot. 5. Runs the web's better-auth migrations on the auth copy.
# Every copy, the temp worktree and the private dir are removed on exit (trap). Prints no secret.
# Never contacts Angel or production: the sim guard refuses any non-loopback / production endpoint.
set -euo pipefail
umask 077
[ $# -ge 2 ] || { echo "usage: $0 <core.db> <auth.db> [<old ref>]" >&2; exit 2; }
CORE_SRC=$(realpath "$1"); AUTH_SRC=$(realpath "$2"); OLD_REF=${3:-prod-v2-20261203}
KIT=$(cd "$(dirname "$0")" && pwd)
REPO=$(cd "${NEW_REPO:-$KIT/../../..}" && pwd)
BUN=${BUN:-bun}; NODE=${NODE:-node}
WEB_NM=${WEB_NODE_MODULES:-${WEB:+$WEB/node_modules}}
D=$(mktemp -d /tmp/prod-dryrun-XXXXXX); chmod 700 "$D"
cleanup() {
  git -C "$REPO" worktree remove --force "$D/old" >/dev/null 2>&1 || true
  git -C "$REPO" worktree prune >/dev/null 2>&1 || true
  rm -rf "$D"
  echo "[dryrun] removed $D (copies, temp worktree)"
}
trap cleanup EXIT
mkdir -m 700 "$D/data" "$D/run-mon" "$D/run-sat" "$D/run-old" "$D/auth"
cd "$D" # bun loads .env from the cwd: this dir has none
X="$D/data"
maxid() { "$BUN" -e "import{Database}from'bun:sqlite';const d=new Database('$1',{readonly:true});console.log(d.query('SELECT coalesce(max(id),0) m FROM audit_log').get().m)"; }

echo "== 1. read-only copies (new code $(git -C "$REPO" rev-parse --short HEAD), old $OLD_REF)"
"$BUN" "$KIT/copy-ro.ts" "$CORE_SRC" "$X/core-orig.db"
"$BUN" "$KIT/copy-ro.ts" "$AUTH_SRC" "$X/auth-orig.db"

echo "== 2. migrate with the new openDb"
"$BUN" "$KIT/dump-state.ts" "$X/core-orig.db" > "$X/before.json"
cp "$X/core-orig.db" "$X/core-mig.db"
"$BUN" "$KIT/migrate-new.ts" "$REPO" "$X/core-mig.db"
"$BUN" "$KIT/dump-state.ts" "$X/core-mig.db" > "$X/after.json"
"$BUN" "$KIT/fresh.ts" "$REPO" "$X/fresh.db" && "$BUN" "$KIT/dump-state.ts" "$X/fresh.db" > "$X/fresh.json"
echo "-- state diff before -> after (expect: only new columns, all NULL)"
diff <(jq -S 'del(.schema)' "$X/before.json") <(jq -S 'del(.schema)' "$X/after.json") || true
echo "-- schema diff before -> after (the added columns / tables)"
diff <(jq -S '.schema | map_values(.cols)' "$X/before.json") <(jq -S '.schema | map_values(.cols)' "$X/after.json") || true
if diff <(jq -S '.schema | map_values(.cols|sort)' "$X/fresh.json") <(jq -S '.schema | map_values(.cols|sort)' "$X/after.json") >/dev/null \
  && diff <(jq -S .indexes "$X/fresh.json") <(jq -S .indexes "$X/after.json") >/dev/null; then
  echo "-- migrated schema == a fresh new-code schema (columns, types, defaults, indexes): YES"
else
  echo "-- migrated schema == a fresh new-code schema: NO (diff below)"
  diff <(jq -S '.schema | map_values(.cols|sort)' "$X/fresh.json") <(jq -S '.schema | map_values(.cols|sort)' "$X/after.json") || true
fi
cp "$X/core-mig.db" "$X/core-sat.db"

summary='{boot_wall_ms, health: .health.ready, live_pre: .health_live_preopen.status, ready_pre: (.health_ready_preopen | {status, reasons: .body.reasons, warnings: .body.warnings}),
  api: {status: .api_status.status, order_settings: .api_order_settings.body.effective.orderPolicy, symbols: (.api_symbols.body.symbols | length), settings: .api_settings.status, positions: .api_positions.status},
  webhook_wrong_secret: .webhook_wrong_secret.status, webhook_empty_secret: .webhook_empty_secret.status,
  live_end: .health_live_open.status, ready_end: (.health_ready_open | {status, marketHours: .body.marketHours, session: .body.checks.session.state, reasons: .body.reasons, warnings: .body.warnings}),
  core_exit_code, error}'
for day in mon sat; do
  db=$X/core-mig.db; [ $day = sat ] && db=$X/core-sat.db
  id=$(maxid "$db")
  if [ $day = mon ]; then echo "== 3a. boot the new core: Monday 2026-12-07 09:12 -> 09:20:30 (sim, 10x)"; env_=(DRY_DATE=2026-12-07 DRY_START=09:12:00 DRY_END=09:20:30)
  else echo "== 3b. boot the new core: Saturday 2026-12-05 11:00 -> 11:10 (sim, 10x)"; env_=(DRY_DATE=2026-12-05 DRY_START=11:00:00 DRY_END=11:10:00); fi
  env "${env_[@]}" "$BUN" "$KIT/boot-new.ts" "$REPO" "$db" "$D/run-$day" observe > "$X/$day.json" 2> "$X/$day.err" || { cat "$X/$day.err"; exit 1; }
  jq "$summary" "$X/$day.json"
  "$BUN" "$KIT/audit-new.ts" "$db" "$id" "$X/core-orig.db" "$D/run-$day/core.log"
  echo "-- core.log errors/P1/P2:"; grep -E '"level":"(error|P1|P2)"' "$D/run-$day/core.log" | cut -c1-220 || echo "   none"
done

echo "== 4. code-only rollback: the OLD code ($OLD_REF) on the migrated, booted copy"
git -C "$REPO" worktree add --detach "$D/old" "$OLD_REF" >/dev/null 2>&1
ln -s "$REPO/node_modules" "$D/old/node_modules"
"$BUN" "$KIT/roundtrip-old.ts" "$D/old" "$X/core-mig.db" | jq '{open_ms, settings_old_code, symbols: (.symbols_old_code|length), active_positions_old_code, integrity_check}'
cp "$X/core-mig.db" "$X/core-mig-old.db"
DRY_BAR=03:50:00 DRY_DATE=2026-12-08 DRY_START=09:14:00 DRY_SPEED=10 DRY_ALERT_AT=09:16:00 DRY_CHECK_AT=09:18:00 \
  "$BUN" "$KIT/boot-old.ts" "$D/old" "$X/core-mig-old.db" "$D/run-old" > "$X/old.json" 2> "$X/old.err" || { cat "$X/old.err"; exit 1; }
jq '{health: .health.ready, api_status: .api_status.status, api_positions: .api_positions.status, webhook: .webhook_buy_SIMEQ.status, decision: (.inbox.entries[0] | {type, decision, reason}), api_status_later: .api_status_later.status, core_exit_code, error}' "$X/old.json"
echo "-- old core.log errors:"; grep -E '"level":"error"' "$D/run-old/core.log" | cut -c1-220 || echo "   none"

echo "== 5. web auth DB: better-auth migrations on the copy"
if [ -n "$WEB_NM" ] && [ -d "$WEB_NM/better-auth" ]; then
  ln -s "$WEB_NM" "$D/auth/node_modules"; cp "$KIT/auth-migrate.mjs" "$D/auth/"
  cp "$X/auth-orig.db" "$X/auth-mig.db"
  (cd "$D/auth" && "$NODE" auth-migrate.mjs "$X/auth-mig.db") | jq '{tables: .before.counts, pending, unchanged, integrity_check}'
else
  echo "SKIPPED: set WEB_NODE_MODULES (or WEB) to a web/node_modules with better-auth"
fi
echo "== done"
