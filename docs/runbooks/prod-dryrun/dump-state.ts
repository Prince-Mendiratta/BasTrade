// Dump a BasTrade core DB's state as JSON for diffing — READ-ONLY, secrets redacted.
//   bun dump-state.ts <db>   → JSON on stdout
// Redacted: settings.webhook_secret (set/empty + length class only), angel_session tokens (never read),
// alert/audit payload bodies (only their type/decision/reason).
import { Database } from "bun:sqlite";

const db = new Database(process.argv[2]!, { readonly: true });
const q = <T>(sql: string): T[] => db.query<T, []>(sql).all();
const tables = q<{ name: string }>("SELECT name FROM sqlite_master WHERE type='table' AND name NOT LIKE 'sqlite_%' ORDER BY name").map((r) => r.name);
const schema: Record<string, { cols: string[]; rows: number }> = {};
for (const t of tables) {
  schema[t] = {
    cols: q<{ name: string; type: string; notnull: number; dflt_value: string | null }>(`PRAGMA table_info("${t}")`).map((c) => `${c.name} ${c.type}${c.notnull ? " NOT NULL" : ""}${c.dflt_value !== null ? ` DEFAULT ${c.dflt_value}` : ""}`),
    rows: q<{ n: number }>(`SELECT count(*) n FROM "${t}"`)[0]!.n,
  };
}
const indexes = q<{ name: string; tbl_name: string }>("SELECT name, tbl_name FROM sqlite_master WHERE type='index' AND name NOT LIKE 'sqlite_%' ORDER BY name").map((r) => `${r.tbl_name}.${r.name}`);

const settings = q<Record<string, unknown>>("SELECT * FROM settings").map((r) => {
  const s = { ...r };
  if ("webhook_secret" in s) s.webhook_secret = typeof s.webhook_secret === "string" && s.webhook_secret.length > 0 ? `<redacted: set, ${s.webhook_secret.length >= 32 ? ">=32" : "<32"} chars>` : "<EMPTY>";
  return s;
});
const has = (t: string) => tables.includes(t);
const out = {
  schema,
  indexes,
  settings,
  symbols: has("symbols") ? q("SELECT * FROM symbols ORDER BY symbol") : [],
  day_state: has("day_state") ? q("SELECT * FROM day_state ORDER BY date") : [],
  eod_run: has("eod_run") ? q("SELECT * FROM eod_run ORDER BY date, lane, segment") : [],
  day_lockout: has("day_lockout") ? q("SELECT * FROM day_lockout ORDER BY date, symbol") : [],
  positions_by_status: has("positions") ? q("SELECT status, mode, product, side, count(*) n FROM positions GROUP BY 1,2,3,4") : [],
  positions_policy: has("positions") && schema.positions!.cols.some((c) => c.startsWith("order_policy ")) ? q("SELECT order_policy, inst_exchange, count(*) n FROM positions GROUP BY 1,2") : "n/a (no column)",
  orders_by_state: has("orders") ? q("SELECT state, mode, count(*) n FROM orders GROUP BY 1,2") : [],
  inbox_by_state: has("alert_inbox") ? q("SELECT state, count(*) n FROM alert_inbox GROUP BY 1") : [],
  audit_log: has("audit_log") ? q("SELECT id, ts, type, decision, reason FROM audit_log ORDER BY id") : [],
  angel_session: has("angel_session") ? q("SELECT id, generated_at, jwt_token IS NOT NULL AND jwt_token <> '' AS has_jwt FROM angel_session") : [],
  idempotency_rows: has("idempotency") ? q<{ n: number }>("SELECT count(*) n FROM idempotency")[0]!.n : 0,
  trace_events_rows: has("trace_events") ? q<{ n: number }>("SELECT count(*) n FROM trace_events")[0]!.n : 0,
};
db.close();
console.log(JSON.stringify(out, null, 2));
