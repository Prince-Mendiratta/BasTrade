// Security: server functions are directly callable RPC endpoints. Replaying the
// exact RPC requests a signed-in page makes (same URL, same framework headers)
// WITHOUT the session cookie must be rejected and return none of the data.
// Note: TanStack Start returns HTTP 200 for a thrown server-fn error (the error
// is serialised in the body), so the assertions are on the body, not the status.
// Runs against the MOCK core only (e2e/mock-core.mjs on the e2e ports).

import { test, expect, request as playwrightRequest, type Page } from "@playwright/test";
import { APP_URL } from "./test-env";

/** Must match NO_SESSION_ERROR in app/lib/auth/session-middleware.ts. */
const NO_SESSION_ERROR = "unauthorized: no operator session";

/** Strings that only appear in the mock core's data (positions, symbols, traces, settings). */
const SECRET_DATA = ["SBIN", "E2EMIS", "entryPrice", "maxDailyLoss", "01JE2ETRACE", "e2e-mock"];

interface Captured {
  url: string;
  name: string;
  headers: Record<string, string>;
}

/** The export name encoded in a /_serverFn/<base64url json> id, e.g. "getPositions". */
function serverFnName(url: string): string {
  const id = new URL(url).pathname.split("/_serverFn/")[1] ?? "";
  try {
    const meta = JSON.parse(Buffer.from(id, "base64url").toString("utf8")) as { export?: string };
    return (meta.export ?? "").replace(/_createServerFn_handler$/, "");
  } catch {
    return "";
  }
}

async function capture(page: Page, path: string, ready: () => Promise<void>): Promise<Captured[]> {
  const pending: Array<Promise<Captured>> = [];
  const onRequest = (r: import("@playwright/test").Request) => {
    if (r.method() !== "GET" || !r.url().includes("/_serverFn/")) return;
    pending.push(
      r.allHeaders().then((h) => {
        const headers = Object.fromEntries(
          Object.entries(h).filter(([k]) => k.toLowerCase() !== "cookie" && !k.startsWith(":")),
        );
        return { url: r.url(), name: serverFnName(r.url()), headers };
      }),
    );
  };
  page.on("request", onRequest);
  await page.goto(path);
  await ready();
  await page.waitForLoadState("networkidle");
  page.off("request", onRequest);
  return Promise.all(pending);
}

test.describe("server functions without a session", () => {
  test("replayed read RPCs are rejected and leak no data", async ({ page }) => {
    const captured = [
      ...(await capture(page, "/positions", () =>
        expect(page.getByRole("table", { name: "Open positions" })).toBeVisible(),
      )),
      ...(await capture(page, "/symbols", () =>
        expect(page.getByRole("table", { name: "Symbol universe" })).toBeVisible(),
      )),
      ...(await capture(page, "/settings", () =>
        expect(page.getByLabel(/max open positions/i)).toBeVisible(),
      )),
      ...(await capture(page, "/latency", () =>
        expect(page.getByRole("table", { name: "Recent alerts" })).toBeVisible(),
      )),
    ];
    const byUrl = new Map(captured.map((c) => [c.url, c]));
    const reads = [...byUrl.values()].filter((c) => c.name !== "fetchSession");
    const names = new Set(reads.map((c) => c.name));
    for (const expected of ["getPositions", "getSymbols", "getSettings", "getLog", "getRecentTraces"]) {
      expect(names, `did not capture ${expected}`).toContain(expected);
    }

    // Control: WITH the operator's cookie the replay returns the data, so the
    // anonymous replay below is a real test and not a malformed request.
    const positions = reads.find((c) => c.name === "getPositions")!;
    const authed = await page.request.get(positions.url, { headers: positions.headers });
    expect(authed.status()).toBe(200);
    expect(await authed.text()).toContain("SBIN");

    // Replay every read with NO cookies at all.
    // An explicitly EMPTY storage state: inside the test runner, newContext()
    // otherwise inherits the project's storageState (the operator's cookie).
    const anon = await playwrightRequest.newContext({
      baseURL: APP_URL,
      storageState: { cookies: [], origins: [] },
    });
    try {
      expect((await anon.storageState()).cookies, "the anonymous context must carry no cookies").toEqual([]);
      for (const c of reads) {
        const res = await anon.get(c.url, { headers: c.headers });
        const body = await res.text();
        // TanStack Start answers a thrown server-fn error as HTTP 200 with a
        // serialised { result: undefined, error } body, so assert on the body:
        // the error must be "unauthorized" and none of the data may be present.
        // The message is the GLOBAL session middleware's (app/start.ts), not the
        // per-handler check's — proof the default-deny runs before any handler,
        // so even a server fn that forgot its own check would be stopped.
        expect(body, `${c.name} was not rejected by the session middleware (status ${res.status()})`).toContain(
          `"s":"${NO_SESSION_ERROR}"`,
        );
        for (const marker of SECRET_DATA) {
          expect(body, `${c.name} leaked "${marker}" without a session`).not.toContain(marker);
        }
      }
    } finally {
      await anon.dispose();
    }
  });
});
