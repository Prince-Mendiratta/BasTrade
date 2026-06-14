// Auth server unit tests — run under Vitest's Node project (the app's server +
// better-sqlite3 run on Node, both in `vite dev` SSR and in production). They
// build an isolated in-memory Better Auth instance, migrate its schema, seed the
// single operator, and assert that a correct password logs in while a wrong one
// is rejected.

import { test, expect, describe } from "vitest";
import Database from "better-sqlite3";
import { createAuth, applyAuthSchema, seedOperator } from "@/lib/auth/server";

const SECRET = "test-secret-test-secret-test-secret-1234";
const OPERATOR = { email: "operator@bastrade.local", password: "correct-horse-battery", name: "Operator" };

/** A fresh, migrated, seeded in-memory auth instance for one test. */
async function freshAuth() {
  const auth = createAuth({
    database: new Database(":memory:"),
    secret: SECRET,
    baseURL: "http://localhost:3000",
  });
  await applyAuthSchema(auth);
  return auth;
}

describe("auth server", () => {
  test("seeds the operator and logs in with the correct password", async () => {
    const auth = await freshAuth();

    const seeded = await seedOperator(auth, OPERATOR);
    expect(seeded.created).toBe(true);

    const res = await auth.api.signInEmail({
      body: { email: OPERATOR.email, password: OPERATOR.password },
      asResponse: true,
    });
    expect(res.status).toBe(200);
    // A successful login mints a session cookie.
    expect(res.headers.get("set-cookie") ?? "").toContain("better-auth");
  });

  test("rejects a wrong password with 401", async () => {
    const auth = await freshAuth();
    await seedOperator(auth, OPERATOR);

    let status = 0;
    try {
      const res = await auth.api.signInEmail({
        body: { email: OPERATOR.email, password: "wrong-password" },
        asResponse: true,
      });
      status = res.status;
    } catch (err) {
      status = (err as { statusCode?: number; status?: number }).statusCode
        ?? (err as { status?: number }).status
        ?? 0;
    }
    expect(status).toBe(401);
  });

  test("seeding is idempotent — a second run does not recreate the operator", async () => {
    const auth = await freshAuth();

    const first = await seedOperator(auth, OPERATOR);
    expect(first.created).toBe(true);

    const second = await seedOperator(auth, OPERATOR);
    expect(second.created).toBe(false);

    // The original password still works after the no-op second seed.
    const res = await auth.api.signInEmail({
      body: { email: OPERATOR.email, password: OPERATOR.password },
      asResponse: true,
    });
    expect(res.status).toBe(200);
  });
});
