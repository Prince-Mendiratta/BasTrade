// Server-only test for requireOperatorSession — the auth gate every mutation
// server function runs FIRST. With no Better Auth session it throws (401-shaped);
// with a session it resolves the operator. This is what prevents a mutation from
// being reachable unauthenticated even though the server fn is an RPC endpoint.
//
// We mock the Better Auth server + the Start request-headers accessor so no real
// auth DB (better-sqlite3) or HTTP request is needed.

import { describe, test, expect, vi, beforeEach } from "vitest";

const getSession = vi.fn();

// The guard imports the auth server lazily ("./server") and reads request headers
// from the Start server runtime — both mocked here.
vi.mock("@/lib/auth/server", () => ({
  getAuth: () => ({ api: { getSession } }),
}));
vi.mock("@tanstack/react-start/server", () => ({
  getRequestHeaders: () => new Headers(),
}));

import { requireOperatorSession } from "@/lib/auth/require-session.server";

beforeEach(() => {
  getSession.mockReset();
});

describe("requireOperatorSession", () => {
  test("returns the operator session when authenticated", async () => {
    getSession.mockResolvedValue({
      user: { id: "op1", email: "operator@bastrade.local", name: "Op" },
    });
    const session = await requireOperatorSession();
    expect(session.user).toMatchObject({ id: "op1", email: "operator@bastrade.local" });
  });

  test("throws (unauthorized) when there is no session", async () => {
    getSession.mockResolvedValue(null);
    await expect(requireOperatorSession()).rejects.toThrowError(/unauthor/i);
  });

  test("throws when the session has no user", async () => {
    getSession.mockResolvedValue({ user: null });
    await expect(requireOperatorSession()).rejects.toThrowError(/unauthor/i);
  });
});
