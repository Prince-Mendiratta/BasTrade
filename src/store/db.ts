// Opens a bun:sqlite Database and applies the BasTrade schema (schema.sql).
// Pass ":memory:" for an in-memory DB (tests); pass a file path for production.

import { Database } from "bun:sqlite";
import { readFileSync } from "fs";
import { join } from "path";

// Read the schema once at module load rather than on every openDb call.
const SCHEMA_SQL = readFileSync(join(import.meta.dir, "schema.sql"), "utf-8");

export function openDb(path: string): Database {
  const db = new Database(path);
  // Safe on an existing DB: schema.sql uses CREATE TABLE IF NOT EXISTS (idempotent).
  db.exec(SCHEMA_SQL);
  return db;
}
