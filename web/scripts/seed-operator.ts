// One-time operator seed. Run with: `bun run seed` (from web/).
//
// Reads OPERATOR_EMAIL / OPERATOR_PASSWORD (and the auth secret + db path) from
// the environment, ensures the Better Auth schema exists, and creates the single
// operator account if it isn't there yet. Idempotent — safe to run more than once;
// it never overwrites an existing operator's password.
//
// Secrets are read from env only and are never printed.

import { getAuth, applyAuthSchema, seedOperator } from "@/lib/auth/server";
import { operatorCredentials } from "@/lib/auth/env";

async function main() {
  const creds = operatorCredentials();
  const auth = getAuth();

  await applyAuthSchema(auth);
  const result = await seedOperator(auth, creds);

  if (result.created) {
    console.log(`Operator account created for ${result.email}.`);
  } else {
    console.log(`Operator account already exists for ${result.email}; nothing to do.`);
  }
}

main().catch((err) => {
  console.error("Operator seed failed:", err instanceof Error ? err.message : err);
  process.exitCode = 1;
});
