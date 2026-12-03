// Audit rows written after id N (type/decision/reason only) + whether a log file contains the
// ORIGINAL prod session tokens (boolean only; the tokens are compared in memory, never printed).
//   bun audit-new.ts <copy.db> <afterId> <orig.db> <core.log>
import { Database } from "bun:sqlite";
import { readFileSync } from "node:fs";
const [dbPath, afterId, origDb, logFile] = process.argv.slice(2) as [string, string, string, string];
const db = new Database(dbPath, { readonly: true });
const rows = db.query<{ id: number; ts: string; type: string; decision: string | null; reason: string | null }, []>(`SELECT id, ts, type, decision, reason FROM audit_log WHERE id > ${Number(afterId)} ORDER BY id`).all();
for (const r of rows) console.log(`${r.id} ${r.ts} ${r.type} ${r.decision ?? "-"} ${r.reason ?? "-"}`);
console.log(`P1/P2 rows: ${JSON.stringify(rows.filter((r) => r.decision === "P1" || r.decision === "P2").map((r) => r.reason))}`);
const sess = db.query<{ generated_at: string }, []>("SELECT generated_at FROM angel_session").all();
console.log(`angel_session now: ${JSON.stringify(sess)}`);
const orig = new Database(origDb, { readonly: true });
const t = orig.query<{ jwt_token: string | null; feed_token: string | null }, []>("SELECT jwt_token, feed_token FROM angel_session").get();
orig.close();
const log = readFileSync(logFile, "utf8");
const leaked = [t?.jwt_token, t?.feed_token].filter((x): x is string => !!x && x.length > 8).some((x) => log.includes(x));
console.log(`prod session token present in ${logFile}: ${leaked}`);
db.close();
