// Opens a bun:sqlite Database and applies the BasTrade schema (schema.sql).
// Pass ":memory:" for an in-memory DB (tests); pass a file path for production.

import { Database } from "bun:sqlite";
import { readFileSync } from "fs";
import { join } from "path";

const SCHEMA_PATH = join(import.meta.dir, "schema.sql");

export function openDb(path: string): Database {
  const db = new Database(path);
  const sql = readFileSync(SCHEMA_PATH, "utf-8");
  db.exec(sql);
  return db;
}
