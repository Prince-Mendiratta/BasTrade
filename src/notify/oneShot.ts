// Wave 2 R4 — messages sent WITHOUT the core (no queue, no dedupe): the operator's test message
// (scripts/notify-test.ts) and systemd's OnFailure page (scripts/notify-unit-failed.ts).
//
// sendTestMessage refuses the production instance unless the caller passed --i-mean-it
// (BASTRADE_INSTANCE unset = prod, fail-safe): a test from the wrong shell must not page the phone.

import type { AlertingConfig, Instance } from "../config.ts";
import { TelegramSender } from "./telegram.ts";
import type { SendOutcome } from "./notifier.ts";
import { escapeHtml } from "./format.ts";

const IST_OFFSET_MS = 5.5 * 60 * 60 * 1000;
const istHHMM = (at: Date): string => new Date(at.getTime() + IST_OFFSET_MS).toISOString().slice(11, 16);

export interface TestMessageOptions {
  cfg: AlertingConfig;
  instance: Instance;
  /** --i-mean-it: required on the production instance. */
  iMeanIt: boolean;
  /** --healthchecks: also send one success ping to HEALTHCHECKS_PING_URL. */
  healthchecks?: boolean;
  fetch?: typeof fetch;
  now?: Date;
}

export interface TestMessageResult {
  ok: boolean;
  refused?: string;
  telegram?: SendOutcome;
  healthchecks?: "ok" | "error" | "not_configured" | null;
}

export async function sendTestMessage(o: TestMessageOptions): Promise<TestMessageResult> {
  if (o.instance === "prod" && !o.iMeanIt) {
    return { ok: false, refused: "this is the PRODUCTION instance (BASTRADE_INSTANCE unset = prod): add --i-mean-it to really send a message to the phone" };
  }
  if (!o.cfg.telegram) {
    return { ok: false, refused: `Telegram is not configured: ${o.cfg.problems.join("; ") || "set TELEGRAM_BOT_TOKEN and TELEGRAM_CHAT_ID in .env"}` };
  }
  const sender = new TelegramSender({ ...o.cfg.telegram, ...(o.fetch ? { fetch: o.fetch } : {}) });
  const at = o.now ?? new Date();
  const telegram = await sender.send({
    text: `${o.instance === "prod" ? "" : `[${escapeHtml(o.instance)}] `}<b>BasTrade test message</b>\nIf you can read this on your phone, Telegram alerts work.\n<code>notify-test · ${istHHMM(at)} IST</code>`,
    html: true,
    silent: false,
  });
  let healthchecks: TestMessageResult["healthchecks"] = null;
  if (o.healthchecks) {
    if (!o.cfg.healthchecks) healthchecks = "not_configured";
    else {
      try {
        const res = await (o.fetch ?? fetch)(o.cfg.healthchecks.pingUrl, { method: "POST", body: "notify-test", signal: AbortSignal.timeout(10_000) });
        healthchecks = res.ok ? "ok" : "error";
      } catch {
        healthchecks = "error";
      }
    }
  }
  return { ok: telegram.ok && (healthchecks === null || healthchecks === "ok"), telegram, healthchecks };
}

/** systemd's OnFailure page: the unit stopped restarting (StartLimitBurst hit) or failed hard. */
export function unitFailedMessage(unit: string, instance: Instance, at: Date = new Date()): string {
  const u = escapeHtml(unit);
  const base = escapeHtml(unit.replace(/\.service$/, ""));
  return [
    `${instance === "prod" ? "" : `[${escapeHtml(instance)}] `}<b>URGENT</b> · BasTrade P1`,
    `<b>Service stopped: ${u}</b>`,
    "systemd stopped restarting it (it kept crashing, or failed hard). Alerts from TradingView are NOT being taken.",
    "<b>Do this:</b> Check open positions in the Angel app, then tell Prince.",
    `For Prince: journalctl -u ${base} -n 200 --no-pager; systemctl status ${u}`,
    `<code>unit_failed · ${istHHMM(at)} IST</code>`,
  ].join("\n");
}
