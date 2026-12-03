// Wave 2 R4 — the Telegram Bot API sender: one `sendMessage` per call, a plain `fetch` (no new
// dependency), a hard timeout, and a classified outcome the Notifier acts on:
//   ok                      — delivered
//   retry (afterMs?)        — network error, timeout, 5xx, 429 (Telegram's retry_after honoured)
//   parseError              — HTML Telegram could not parse: resend the message as plain text
//   config                  — 401 bad token, 403 bot blocked / not started, 400/404 chat not found:
//                             retried slowly (Prince can fix it without a restart), never in a loop
// The bot token is part of the URL path, so the URL is never logged and every error text is scrubbed.
//
// Never called on a request path: only the Notifier's own queue (off the hot path) calls send().

import type { SendOutcome, Sender } from "./notifier.ts";

/** Telegram's message limit is 4096 characters; keep a margin for the cut marker. */
const MAX_TEXT = 4096;
const CUT = "\n(message cut)";

export interface TelegramSenderOptions {
  botToken: string;
  chatId: string;
  /** https://api.telegram.org in production; a loopback mock in tests. */
  apiBase?: string;
  timeoutMs?: number;
  fetch?: typeof fetch;
}

/** Cut at a line boundary (every line of our HTML is self-contained, so no tag is split). */
export function clipText(text: string): string {
  if (text.length <= MAX_TEXT) return text;
  const room = MAX_TEXT - CUT.length;
  let cut = text.lastIndexOf("\n", room);
  if (cut <= 0) cut = room;
  return text.slice(0, cut) + CUT;
}

export class TelegramSender implements Sender {
  private readonly url: string;
  private readonly timeoutMs: number;
  private readonly doFetch: typeof fetch;

  constructor(private readonly opts: TelegramSenderOptions) {
    this.url = `${(opts.apiBase ?? "https://api.telegram.org").replace(/\/+$/, "")}/bot${opts.botToken}/sendMessage`;
    this.timeoutMs = opts.timeoutMs ?? 10_000;
    this.doFetch = opts.fetch ?? fetch;
  }

  private scrub(s: string): string {
    const t = this.opts.botToken;
    let out = t ? s.split(t).join("***") : s;
    out = out.replace(/bot\d{5,}:[A-Za-z0-9_-]+/g, "bot***");
    return out.length > 300 ? `${out.slice(0, 300)}…` : out;
  }

  async send(msg: { text: string; html: boolean; silent: boolean }): Promise<SendOutcome> {
    const body: Record<string, unknown> = {
      chat_id: this.opts.chatId,
      text: clipText(msg.text),
      disable_notification: msg.silent,
      link_preview_options: { is_disabled: true },
    };
    if (msg.html) body.parse_mode = "HTML";
    let res: Response;
    try {
      res = await this.doFetch(this.url, {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify(body),
        signal: AbortSignal.timeout(this.timeoutMs),
      });
    } catch (e) {
      const name = e instanceof Error ? e.name : "";
      const why = name === "TimeoutError" || name === "AbortError" ? `timeout after ${this.timeoutMs} ms` : `network: ${e instanceof Error ? e.message : String(e)}`;
      return { ok: false, retry: true, why: this.scrub(why) };
    }
    let env: { ok?: boolean; description?: string; parameters?: { retry_after?: number } } = {};
    try {
      env = (await res.json()) as typeof env;
    } catch {
      env = {};
    }
    if (res.ok && env.ok !== false) return { ok: true };
    const desc = this.scrub(`${res.status} ${env.description ?? ""}`.trim());
    if (res.status === 429) {
      const after = Number(env.parameters?.retry_after);
      return { ok: false, retry: true, why: desc, ...(Number.isFinite(after) && after > 0 ? { afterMs: after * 1000 } : {}) };
    }
    if (res.status >= 500) return { ok: false, retry: true, why: desc };
    if (res.status === 400 && /parse entities|can't find end|unsupported start tag|unclosed/i.test(env.description ?? "")) {
      return { ok: false, retry: false, parseError: true, why: desc };
    }
    if (res.status === 401 || res.status === 403 || res.status === 404 || /chat not found|bot was blocked|user is deactivated|not enough rights/i.test(env.description ?? "")) {
      return { ok: false, retry: false, config: true, why: desc };
    }
    return { ok: false, retry: false, why: desc };
  }
}
