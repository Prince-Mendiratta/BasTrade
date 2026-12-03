#!/usr/bin/env bun
// Wave 2 R4 — systemd's OnFailure handler: `bastrade-alert@%n.service` runs
//   bun scripts/notify-unit-failed.ts <unit>
// when a BasTrade unit enters the failed state (StartLimitBurst hit: a crash loop, or a hard failure).
// The core is down, so this sends ONE Telegram message directly (no queue). It always exits 0: an
// OnFailure handler that fails only adds noise. Template: deploy/systemd/bastrade-alert@.service.in.

import { alertingConfigFromEnv, instanceFromEnv } from "../src/config.ts";
import { TelegramSender } from "../src/notify/telegram.ts";
import { unitFailedMessage } from "../src/notify/oneShot.ts";

const unit = process.argv[2] ?? "bastrade.service";
const cfg = alertingConfigFromEnv(process.env);
if (!cfg.telegram) {
  console.error(`notify-unit-failed: ${unit} failed, but Telegram is not configured (${cfg.problems.join("; ") || "no TELEGRAM_* in the environment"})`);
  process.exit(0);
}
const out = await new TelegramSender(cfg.telegram).send({ text: unitFailedMessage(unit, instanceFromEnv(process.env.BASTRADE_INSTANCE)), html: true, silent: false });
console.log(`notify-unit-failed: ${unit}: ${out.ok ? "sent" : `not sent (${out.why})`}`);
process.exit(0);
