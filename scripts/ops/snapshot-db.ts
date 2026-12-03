#!/usr/bin/env bun
// R5 — a consistent copy of a SQLite DB (VACUUM INTO: one read transaction, never a write lock; safe
// while the core runs in WAL mode) into a NEW file, then PRAGMA integrity_check and row counts.
// Used by docs/runbooks/first-migration.md and for any manual "copy the DB first" step.
//
//   bun scripts/ops/snapshot-db.ts <source.db> <new-file.db>
// Exit: 0 ok · 1 failed (or integrity_check not ok) · 2 usage.

import { chmodSync } from "node:fs";
import { integrityCheck, snapshotSqlite, tableCounts } from "./lib/snapshot.ts";

const [src, dest] = process.argv.slice(2);
if (!src || !dest) {
  console.error("usage: bun scripts/ops/snapshot-db.ts <source.db> <new-file.db>");
  process.exit(2);
}
try {
  const r = snapshotSqlite(src, dest);
  chmodSync(dest, 0o600);
  const ic = integrityCheck(dest);
  const counts = Object.entries(tableCounts(dest)).map(([t, n]) => `${t}=${n}`).join(" ");
  console.log(`${dest}: ${r.bytes} bytes in ${r.ms} ms, integrity_check ${ic}\n${counts}`);
  process.exit(ic === "ok" ? 0 : 1);
} catch (e) {
  console.error(`snapshot-db: ${e instanceof Error ? e.message : String(e)}`);
  process.exit(1);
}
