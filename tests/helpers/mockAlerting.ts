// Wave 2 R4 — local stand-ins for the Telegram Bot API and Healthchecks.io, on OS-picked loopback
// ports. Tests NEVER talk to the real services (the network guard blocks api.telegram.org,
// hc-ping.com and healthchecks.io); a real message from a test would page Prince's phone.

export interface TelegramRequest {
  path: string;
  /** The parsed JSON body (chat_id, text, parse_mode, disable_notification, …). */
  body: Record<string, unknown>;
  at: number;
}

export interface MockTelegram {
  /** Base URL to pass as TELEGRAM_API_BASE / apiBase. */
  url: string;
  requests: TelegramRequest[];
  /** sendMessage requests only, in arrival order. */
  messages(): TelegramRequest[];
  /** The next `n` requests answer `status` with `body` (default: a Bot API error envelope). */
  failNext(status: number, n?: number, body?: Record<string, unknown>): void;
  /** Delay every response by `ms` (a slow API). */
  setDelay(ms: number): void;
  /** Resolves once `n` sendMessage requests have arrived (or rejects after `timeoutMs`). */
  waitFor(n: number, timeoutMs?: number): Promise<void>;
  stop(): void;
}

export function startMockTelegram(): MockTelegram {
  const requests: TelegramRequest[] = [];
  const failures: { status: number; body: Record<string, unknown> }[] = [];
  let delayMs = 0;
  let messageId = 0;
  const server = Bun.serve({
    port: 0,
    hostname: "127.0.0.1",
    async fetch(req) {
      const path = new URL(req.url).pathname;
      let body: Record<string, unknown> = {};
      try {
        body = (await req.json()) as Record<string, unknown>;
      } catch {
        body = {};
      }
      requests.push({ path, body, at: Date.now() });
      if (delayMs > 0) await Bun.sleep(delayMs);
      const f = failures.shift();
      if (f) return Response.json(f.body, { status: f.status });
      messageId += 1;
      return Response.json({ ok: true, result: { message_id: messageId, chat: { id: body.chat_id }, text: body.text } });
    },
  });
  const messages = () => requests.filter((r) => r.path.endsWith("/sendMessage"));
  return {
    url: `http://127.0.0.1:${server.port}`,
    requests,
    messages,
    failNext(status, n = 1, body) {
      for (let i = 0; i < n; i += 1) failures.push({ status, body: body ?? { ok: false, error_code: status, description: `mock ${status}` } });
    },
    setDelay(ms) {
      delayMs = ms;
    },
    async waitFor(n, timeoutMs = 5_000) {
      const t0 = Date.now();
      while (messages().length < n) {
        if (Date.now() - t0 > timeoutMs) throw new Error(`mock Telegram: ${messages().length}/${n} messages after ${timeoutMs} ms`);
        await Bun.sleep(10);
      }
    },
    stop() {
      server.stop(true);
    },
  };
}

export interface HealthchecksPing {
  path: string;
  method: string;
  body: string;
  at: number;
}

export interface MockHealthchecks {
  /** The ping URL to configure (HEALTHCHECKS_PING_URL). */
  pingUrl: string;
  pings: HealthchecksPing[];
  /** The suffix of each ping: "" (success), "start" or "fail". */
  kinds(): string[];
  failNext(status: number, n?: number): void;
  waitFor(n: number, timeoutMs?: number): Promise<void>;
  stop(): void;
}

export function startMockHealthchecks(uuid = "0b6a9c3e-0000-4000-8000-00000000test"): MockHealthchecks {
  const pings: HealthchecksPing[] = [];
  const failures: number[] = [];
  const server = Bun.serve({
    port: 0,
    hostname: "127.0.0.1",
    async fetch(req) {
      pings.push({ path: new URL(req.url).pathname, method: req.method, body: await req.text(), at: Date.now() });
      const f = failures.shift();
      if (f !== undefined) return new Response("error", { status: f });
      return new Response("OK");
    },
  });
  const base = `/ping/${uuid}`;
  return {
    pingUrl: `http://127.0.0.1:${server.port}${base}`,
    pings,
    kinds: () => pings.map((p) => (p.path === base ? "" : p.path.slice(base.length + 1))),
    failNext(status, n = 1) {
      for (let i = 0; i < n; i += 1) failures.push(status);
    },
    async waitFor(n, timeoutMs = 5_000) {
      const t0 = Date.now();
      while (pings.length < n) {
        if (Date.now() - t0 > timeoutMs) throw new Error(`mock Healthchecks: ${pings.length}/${n} pings after ${timeoutMs} ms`);
        await Bun.sleep(10);
      }
    },
    stop() {
      server.stop(true);
    },
  };
}
