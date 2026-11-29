// Wave 2 R2 — count the COMMITS (≈ fsyncs under WAL + synchronous=FULL) a piece of code makes on a
// bun:sqlite connection: one per outermost db.transaction() call, plus one per write statement
// run in autocommit mode (outside any transaction). Reads cost no commit.

import type { Database } from "bun:sqlite";

const WRITE_RE = /^\s*(INSERT|UPDATE|DELETE|REPLACE)\b/i;

export interface CommitCounter {
  count(): number;
  reset(): void;
  restore(): void;
}

export function countCommits(db: Database): CommitCounter {
  let n = 0;
  const origTransaction = db.transaction.bind(db);
  const origQuery = db.query.bind(db);
  const origRun = db.run.bind(db);
  const origExec = db.exec.bind(db);
  (db as { transaction: unknown }).transaction = ((fn: (...a: unknown[]) => unknown) => {
    const t = origTransaction(fn);
    const wrapped = (...a: unknown[]) => {
      if (!db.inTransaction) n += 1;
      return (t as (...x: unknown[]) => unknown)(...a);
    };
    // .deferred / .immediate / .exclusive are transactions too.
    const variant = (k: "deferred" | "immediate" | "exclusive") => (...a: unknown[]) => {
      if (!db.inTransaction) n += 1;
      return (t[k] as (...x: unknown[]) => unknown)(...a);
    };
    return Object.assign(wrapped, t, { deferred: variant("deferred"), immediate: variant("immediate"), exclusive: variant("exclusive") });
  }) as Database["transaction"];
  (db as { query: unknown }).query = ((sql: string) => {
    const stmt = origQuery(sql);
    if (!WRITE_RE.test(sql)) return stmt;
    return new Proxy(stmt, {
      get(target, prop, recv) {
        const v = Reflect.get(target, prop, recv);
        if (prop === "run" && typeof v === "function") {
          return (...a: unknown[]) => {
            if (!db.inTransaction) n += 1;
            return (v as (...x: unknown[]) => unknown).apply(target, a);
          };
        }
        return typeof v === "function" ? (v as (...x: unknown[]) => unknown).bind(target) : v;
      },
    });
  }) as Database["query"];
  const countSql = (sql: string): void => {
    if (WRITE_RE.test(sql) && !db.inTransaction) n += 1;
  };
  (db as { run: unknown }).run = ((sql: string, ...a: unknown[]) => {
    countSql(sql);
    return (origRun as (...x: unknown[]) => unknown)(sql, ...a);
  }) as Database["run"];
  (db as { exec: unknown }).exec = ((sql: string, ...a: unknown[]) => {
    countSql(sql);
    return (origExec as (...x: unknown[]) => unknown)(sql, ...a);
  }) as Database["exec"];
  return {
    count: () => n,
    reset: () => {
      n = 0;
    },
    restore: () => {
      (db as { transaction: unknown }).transaction = origTransaction;
      (db as { query: unknown }).query = origQuery;
      (db as { run: unknown }).run = origRun;
      (db as { exec: unknown }).exec = origExec;
    },
  };
}
