// Migrate a COPY of the core DB with the NEW code's openDb (feat/v2), twice (idempotence), and print
// what the new code reads from it (secrets redacted).   bun migrate-new.ts <repo> <copy.db>
import { Database } from "bun:sqlite";
import { statSync } from "node:fs";

const [repo, path] = process.argv.slice(2) as [string, string];
const { openDb, closeDb } = await import(`${repo}/src/store/db.ts`);
const R = await import(`${repo}/src/store/repositories.ts`);
const OS = await import(`${repo}/src/server/orderSettings.ts`);

for (const run of [1, 2]) {
  const t0 = performance.now();
  const db: Database = openDb(path);
  const ms = Math.round(performance.now() - t0);
  if (run === 1) {
    const s = R.settingsRepo.get(db);
    const { webhookSecret, ...rest } = s;
    const stored = R.orderSettingsRepo.get(db);
    console.log(JSON.stringify({
      migrate_ms: ms,
      settings_new_code: { ...rest, webhookSecret: webhookSecret ? "<redacted: set>" : "<EMPTY>" },
      futures_settings_stored: R.futuresSettingsRepo.get(db),
      order_settings_stored: stored,
      order_settings_effective: OS.effectiveOrderSettings(stored),
      symbols_new_code: R.symbolsRepo.list(db),
      journal_mode: db.query("PRAGMA journal_mode").get(),
    }, null, 2));
  } else console.log(JSON.stringify({ second_open_ms: ms }));
  closeDb(db);
}
const c = new Database(path, { readonly: true });
console.log(JSON.stringify({
  integrity_check: c.query<{ integrity_check: string }, []>("PRAGMA integrity_check").all().map((r) => r.integrity_check).join("; "),
  foreign_key_check: c.query("PRAGMA foreign_key_check").all(),
  mode: (statSync(path).mode & 0o777).toString(8),
}));
c.close();
