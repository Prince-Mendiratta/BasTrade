// Playwright global setup: ensure the operator account exists in the e2e auth db
// so the auth spec can sign in. Runs under Node using better-sqlite3 directly,
// mirroring the app's auth store.
//
// We deliberately do NOT delete the db file here: Playwright starts the dev
// server (which opens the same file) before global setup runs, so deleting it
// out from under the server's open handle yields SQLITE_READONLY_DBMOVED. seed
// is idempotent, so opening the existing file and ensuring the operator is
// present is both safe and deterministic.

import Database from "better-sqlite3";
import { createAuth, applyAuthSchema, seedOperator } from "../app/lib/auth/server";
import { E2E_AUTH_DB, E2E_ENV, OPERATOR_EMAIL, OPERATOR_PASSWORD } from "./test-env";

export default async function globalSetup() {
  const auth = createAuth({
    database: new Database(E2E_AUTH_DB),
    secret: E2E_ENV.BETTER_AUTH_SECRET!,
    baseURL: E2E_ENV.BETTER_AUTH_URL!,
  });
  await applyAuthSchema(auth);
  await seedOperator(auth, { email: OPERATOR_EMAIL, password: OPERATOR_PASSWORD });
}
