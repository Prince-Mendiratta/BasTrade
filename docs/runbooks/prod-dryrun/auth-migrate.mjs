// The web auth DB under the web code's own migration path (better-auth getMigrations, as
// web/app/lib/auth/server.ts applyAuthSchema does), on a COPY. Prints table/field names and counts only.
//   node auth-migrate.mjs <auth-copy.db>   (run from a dir whose node_modules has better-auth + better-sqlite3)
import Database from "better-sqlite3";
import { betterAuth } from "better-auth";
import { getMigrations } from "better-auth/db/migration";
const path = process.argv[2];
const db = new Database(path);
const opts = { appName: "BasTrade Control Plane", database: db, secret: "dry-run-not-a-real-secret-0123456789abcdef", baseURL: "http://127.0.0.1:1", emailAndPassword: { enabled: true, requireEmailVerification: false, minPasswordLength: 8 }, session: { expiresIn: 43200, updateAge: 3600 } };
const auth = betterAuth(opts);
const counts = () => Object.fromEntries(db.prepare("SELECT name FROM sqlite_master WHERE type='table' AND name NOT LIKE 'sqlite_%' ORDER BY name").all().map(({ name }) => [name, db.prepare(`SELECT count(*) n FROM "${name}"`).get().n]));
const cols = () => Object.fromEntries(db.prepare("SELECT name FROM sqlite_master WHERE type='table' AND name NOT LIKE 'sqlite_%' ORDER BY name").all().map(({ name }) => [name, db.prepare(`PRAGMA table_info("${name}")`).all().map((c) => c.name).join(",")]));
const before = { counts: counts(), cols: cols() };
const { toBeCreated, toBeAdded, runMigrations } = await getMigrations(auth.options);
const pending = { toBeCreated: toBeCreated.map((t) => t.table), toBeAdded: toBeAdded.map((t) => ({ table: t.table, fields: Object.keys(t.fields) })) };
await runMigrations();
const after = { counts: counts(), cols: cols() };
const ic = db.prepare("PRAGMA integrity_check").all().map((r) => r.integrity_check).join("; ");
db.close();
console.log(JSON.stringify({ before, pending, unchanged: JSON.stringify(before) === JSON.stringify(after), integrity_check: ic }, null, 2));
