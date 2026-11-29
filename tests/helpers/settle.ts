// Wave 2 R2 — test helper for the asynchronous webhook.
//
// Since R2 the webhook answers 200 "accepted" as soon as the alert is durably in alert_inbox; the
// decision and the entry happen in the alert worker afterwards. Tests that assert on the DECISION
// use `settledFetch(app, db)`: it forwards the request to the real handler (the production path),
// then — for an accepted POST /webhook — waits for the worker to go idle and folds the inbox row's
// outcome into the JSON in the pre-R2 shape ({ decision, reason, entryOrderId }), plus `inbox`
// (the row's state) and `held` (why a row is still waiting). The HTTP status is the real one.

import type { Database } from "bun:sqlite";
import type { App } from "../../src/server/webhook.ts";
import { inboxRepo } from "../../src/store/repositories.ts";

/** Wait until the app's alert worker has nothing scheduled, running or in flight. */
export async function settle(app: Pick<App, "worker">): Promise<void> {
  await app.worker.idle();
}

export function settledFetch(app: Pick<App, "fetch" | "worker">, db: Database): (req: Request) => Promise<Response> {
  return async (req: Request): Promise<Response> => {
    const isWebhook = req.method === "POST" && new URL(req.url).pathname === "/webhook";
    const res = await app.fetch(req);
    if (!isWebhook || res.status !== 200) return res;
    const json = (await res.clone().json()) as Record<string, unknown>;
    if (json.accepted !== true || typeof json.id !== "number") return res;
    await app.worker.idle();
    const row = inboxRepo.get(db, json.id);
    const merged: Record<string, unknown> = {
      ...json,
      decision: row?.decision ?? null,
      reason: row?.reason ?? null,
      inbox: row?.state ?? null,
      ...(row?.entryOrderId ? { entryOrderId: row.entryOrderId } : {}),
      ...(row?.heldReason && row.state === "received" ? { held: row.heldReason } : {}),
    };
    const headers = new Headers(res.headers);
    headers.delete("content-length");
    return new Response(JSON.stringify(merged), { status: res.status, headers });
  };
}
