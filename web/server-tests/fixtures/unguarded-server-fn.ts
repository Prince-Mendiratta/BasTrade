// TEST FIXTURE — a deliberately UNGUARDED server function (no requireOperatorSession
// in its handler). Lives under server-tests/, never in app/, so it is not shipped.
// session-middleware.test.ts runs it through the real Start middleware chain to
// prove the global default-deny middleware rejects it without a session.

export const FIXTURE_SECRET = "FIXTURE-SECRET-DATA";

/** What the handler would leak if nothing stopped it. */
export async function unguardedHandler(): Promise<{ secret: string }> {
  return { secret: FIXTURE_SECRET };
}

/** The compiler-provided metadata for this fixture function. */
export const unguardedMeta = {
  id: "fixture-unguarded",
  name: "unguardedFixture",
  filename: "server-tests/fixtures/unguarded-server-fn.ts",
};
