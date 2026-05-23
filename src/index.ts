import { config } from "./config.ts";
import { openDb } from "./store/db.ts";
import { MockBroker } from "./broker/mock.ts";
import { createApp } from "./server/webhook.ts";

// Thin entrypoint: build the app via createApp() and serve it. All routing logic
// (POST /webhook, /health, …) lives in src/server/webhook.ts so it stays testable.
//
// Broker note: the live Angel One (SmartAPI) adapter is a later build phase. Until it
// exists, the skeleton server runs on MockBroker so the pipeline is runnable end-to-end.

const db = openDb(config.dbPath);
const broker = new MockBroker();
const app = createApp({ broker, db });

const server = Bun.serve({
  port: config.port,
  fetch: app.fetch,
});

console.log(`BasTrade listening on http://localhost:${server.port}`);
