#!/usr/bin/env bun
// Wave 2 R4 — send ONE test message to Prince's Telegram (and optionally one Healthchecks.io success
// ping) using the alerting settings in .env. See docs/runbooks/alerts.md.
//
//   bun scripts/notify-test.ts                         # refused on production (BASTRADE_INSTANCE unset = prod)
//   bun scripts/notify-test.ts --i-mean-it             # production: really sends one message
//   bun scripts/notify-test.ts --i-mean-it --healthchecks
//
// It sends exactly one sendMessage (no retries, no queue). Run it from the directory whose .env holds
// TELEGRAM_BOT_TOKEN / TELEGRAM_CHAT_ID (Bun loads .env from the current directory).

import { alertingConfigFromEnv, instanceFromEnv } from "../src/config.ts";
import { sendTestMessage } from "../src/notify/oneShot.ts";

const args = new Set(process.argv.slice(2));
const unknown = [...args].filter((a) => a !== "--i-mean-it" && a !== "--healthchecks");
if (unknown.length > 0 || args.has("--help")) {
  console.error("usage: bun scripts/notify-test.ts [--i-mean-it] [--healthchecks]");
  process.exit(2);
}
const instance = instanceFromEnv(process.env.BASTRADE_INSTANCE);
const r = await sendTestMessage({
  cfg: alertingConfigFromEnv(process.env),
  instance,
  iMeanIt: args.has("--i-mean-it"),
  healthchecks: args.has("--healthchecks"),
});
if (r.refused) {
  console.error(`notify-test: refused — ${r.refused}`);
  process.exit(1);
}
console.log(`notify-test (${instance}): telegram ${r.telegram?.ok ? "sent" : `FAILED (${r.telegram && !r.telegram.ok ? r.telegram.why : "?"})`}${r.healthchecks ? `, healthchecks ${r.healthchecks}` : ""}`);
process.exit(r.ok ? 0 : 1);
