// Wave 2 R4 — the Telegram Bot API sender against a LOCAL mock (never api.telegram.org). It sends
// one sendMessage per call and classifies every failure: retry (network, timeout, 5xx, 429 with its
// retry_after), a parse error (resend as plain text), or a configuration error (bad token, unknown
// chat, bot blocked). The token never appears in an outcome or a log line.

import { describe, it, expect, beforeAll, afterAll, beforeEach } from "bun:test";
import { TelegramSender } from "../../src/notify/telegram.ts";
import { startMockTelegram, type MockTelegram } from "../helpers/mockAlerting.ts";

const TOKEN = "123456789:AAFakeFakeFakeFakeFakeFakeFakeFake00"; // invented

let tg: MockTelegram;
beforeAll(() => {
  tg = startMockTelegram();
});
afterAll(() => tg.stop());
beforeEach(() => {
  tg.requests.length = 0;
  tg.setDelay(0);
});

const sender = (over: Partial<ConstructorParameters<typeof TelegramSender>[0]> = {}) =>
  new TelegramSender({ botToken: TOKEN, chatId: "42", apiBase: tg.url, timeoutMs: 1_000, ...over });

describe("TelegramSender", () => {
  it("POSTs one sendMessage: chat id, HTML parse mode, loud by default, no link previews", async () => {
    const out = await sender().send({ text: "<b>hi</b>", html: true, silent: false });
    expect(out).toEqual({ ok: true });
    expect(tg.requests).toHaveLength(1);
    const r = tg.requests[0]!;
    expect(r.path).toBe(`/bot${TOKEN}/sendMessage`);
    expect(r.body).toMatchObject({ chat_id: "42", text: "<b>hi</b>", parse_mode: "HTML", disable_notification: false, link_preview_options: { is_disabled: true } });
  });

  it("silent → disable_notification; plain text → no parse_mode", async () => {
    await sender().send({ text: "quiet", html: false, silent: true });
    expect(tg.requests[0]!.body.disable_notification).toBe(true);
    expect(tg.requests[0]!.body.parse_mode).toBeUndefined();
  });

  it("clips a message to Telegram's 4096-character limit at a line boundary", async () => {
    const long = Array.from({ length: 400 }, (_, i) => `<b>line ${i}</b> ${"x".repeat(20)}`).join("\n");
    await sender().send({ text: long, html: true, silent: false });
    const text = String(tg.requests[0]!.body.text);
    expect(text.length).toBeLessThanOrEqual(4096);
    expect(text.endsWith("(message cut)")).toBe(true);
    // Every kept line is whole (no tag cut in half).
    for (const line of text.split("\n").slice(0, -1)) expect(line).toMatch(/^<b>line \d+<\/b> x+$/);
  });

  it("a 5xx is retryable", async () => {
    tg.failNext(500);
    const out = await sender().send({ text: "x", html: true, silent: false });
    expect(out).toMatchObject({ ok: false, retry: true });
  });

  it("a 429 is retryable after Telegram's retry_after", async () => {
    tg.failNext(429, 1, { ok: false, error_code: 429, description: "Too Many Requests: retry after 3", parameters: { retry_after: 3 } });
    const out = await sender().send({ text: "x", html: true, silent: false });
    expect(out).toMatchObject({ ok: false, retry: true, afterMs: 3_000 });
  });

  it("a 400 'can't parse entities' is a parse error (resend as plain text)", async () => {
    tg.failNext(400, 1, { ok: false, error_code: 400, description: "Bad Request: can't parse entities: Unsupported start tag" });
    const out = await sender().send({ text: "<x>", html: true, silent: false });
    expect(out).toMatchObject({ ok: false, retry: false, parseError: true });
  });

  it("401 / 403 / 400 chat not found are configuration errors (not retried in a loop)", async () => {
    tg.failNext(401, 1, { ok: false, error_code: 401, description: "Unauthorized" });
    expect(await sender().send({ text: "x", html: true, silent: false })).toMatchObject({ ok: false, retry: false, config: true });
    tg.failNext(403, 1, { ok: false, error_code: 403, description: "Forbidden: bot was blocked by the user" });
    expect(await sender().send({ text: "x", html: true, silent: false })).toMatchObject({ ok: false, retry: false, config: true });
    tg.failNext(400, 1, { ok: false, error_code: 400, description: "Bad Request: chat not found" });
    expect(await sender().send({ text: "x", html: true, silent: false })).toMatchObject({ ok: false, retry: false, config: true });
  });

  it("a refused connection and a timeout are retryable, and never leak the token", async () => {
    const dead = new TelegramSender({ botToken: TOKEN, chatId: "42", apiBase: "http://127.0.0.1:1", timeoutMs: 500 });
    const refused = await dead.send({ text: "x", html: true, silent: false });
    expect(refused).toMatchObject({ ok: false, retry: true });
    expect(JSON.stringify(refused)).not.toContain(TOKEN);
    expect(JSON.stringify(refused)).not.toContain("AAFake");
    tg.setDelay(400);
    const slow = await sender({ timeoutMs: 100 }).send({ text: "x", html: true, silent: false });
    expect(slow).toMatchObject({ ok: false, retry: true });
    expect(JSON.stringify(slow)).not.toContain(TOKEN);
  });
});
