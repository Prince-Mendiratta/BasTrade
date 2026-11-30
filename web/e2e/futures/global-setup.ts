// Seed the operator into the futures stack's own e2e auth db (mirrors e2e/global-setup.ts).

import Database from "better-sqlite3";
import { createAuth, applyAuthSchema, seedOperator } from "../../app/lib/auth/server";
import { F_AUTH_DB, F_APP_ENV, F_OPERATOR_EMAIL, F_OPERATOR_PASSWORD } from "./env";

export default async function globalSetup() {
  const auth = createAuth({
    database: new Database(F_AUTH_DB),
    secret: F_APP_ENV.BETTER_AUTH_SECRET!,
    baseURL: F_APP_ENV.BETTER_AUTH_URL!,
  });
  await applyAuthSchema(auth);
  await seedOperator(auth, { email: F_OPERATOR_EMAIL, password: F_OPERATOR_PASSWORD });
}
