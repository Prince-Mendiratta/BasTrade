// Where does a URL really go? Shared by scripts/tv-emulate.ts (the production guard) and
// tests/setup/networkGuard.ts (the suite-wide network safety net).
//
// On the production VM, "production" is reachable far beyond `localhost:8080`: historically the core
// listened on *:8080 (it now binds 127.0.0.1), Caddy fronts it on 80/443, and every loopback
// address, interface address (eth0, docker bridges, tailscale) and the machine's own hostname are
// "this machine". So hosts are NORMALISED (case, [brackets], trailing dots, %zone, IPv4-mapped
// IPv6 — including the hex form WHATWG URL produces: [::ffff:127.0.0.1] → [::ffff:7f00:1]) and
// compared by ADDRESS, not by spelling.

import { hostname as osHostname, networkInterfaces } from "node:os";
import { isIP } from "node:net";

export const PROD_HOST = "bastrade.princem.si";
export const PROD_IP = "20.219.30.202";
/** Ports that reach production when the address is local: the core (:8080) and Caddy (80/443). */
export const LOCAL_PROD_PORTS: ReadonlySet<string> = new Set(["8080", "80", "443"]);
/** Never contacted from tests on ANY host: the dashboard (:3000) and an unrelated VM service (:8787). */
export const TEST_BLOCKED_PORTS: ReadonlySet<string> = new Set(["3000", "8787"]);
const ANGEL_DOMAINS = ["angelone.in", "angelbroking.com"];
/**
 * R4 — the alerting integrations (Telegram Bot API, Healthchecks.io). Tests talk to local mock
 * servers only: a real message or ping from a test would page Prince's phone.
 */
const ALERTING_DOMAINS = ["telegram.org", "hc-ping.com", "healthchecks.io"];

/** Lower-case, drop [brackets], trailing dots and %zone, and unwrap IPv4-mapped IPv6. */
export function normaliseHost(raw: string): string {
  let h = raw.trim().toLowerCase();
  if (h.startsWith("[") && h.endsWith("]")) h = h.slice(1, -1);
  h = h.replace(/\.+$/, "");
  h = h.replace(/%.*$/, "");
  const mapped = /^(?:(?:0{1,4}:){5}|::)ffff:(.+)$/.exec(h);
  if (mapped) {
    const tail = mapped[1]!;
    if (isIP(tail) === 4) return tail;
    const hex = /^([0-9a-f]{1,4}):([0-9a-f]{1,4})$/.exec(tail);
    if (hex) {
      const hi = parseInt(hex[1]!, 16);
      const lo = parseInt(hex[2]!, 16);
      return `${hi >> 8}.${hi & 255}.${lo >> 8}.${lo & 255}`;
    }
  }
  return h;
}

const isUnder = (host: string, domain: string): boolean => host === domain || host.endsWith(`.${domain}`);

export const isProdHost = (host: string): boolean => isUnder(normaliseHost(host), PROD_HOST);
export const isAngelHost = (host: string): boolean => ANGEL_DOMAINS.some((d) => isUnder(normaliseHost(host), d));
export const isAlertingHost = (host: string): boolean => ALERTING_DOMAINS.some((d) => isUnder(normaliseHost(host), d));

/** Every address of this machine's network interfaces (normalised). Re-read each call: cheap. */
export function localInterfaceAddresses(): Set<string> {
  const out = new Set<string>();
  for (const list of Object.values(networkInterfaces())) {
    for (const a of list ?? []) out.add(normaliseHost(a.address));
  }
  return out;
}

/** Loopback (127/8, ::1), unspecified (0.0.0.0, ::), link-local (fe80::/10) or an interface address. */
export function isLocalAddress(addr: string, locals: Set<string> = localInterfaceAddresses()): boolean {
  const a = normaliseHost(addr);
  if (isIP(a) === 4) return a.startsWith("127.") || a === "0.0.0.0" || locals.has(a);
  if (isIP(a) === 6) return a === "::1" || a === "::" || /^fe[89ab]/.test(a) || locals.has(a);
  return false;
}

/** Names that are this machine without asking DNS: localhost (+ *.localhost) and the hostname. */
export function isLocalName(host: string): boolean {
  const h = normaliseHost(host);
  return h === "localhost" || h.endsWith(".localhost") || h === normaliseHost(osHostname());
}

/** The effective port of a URL (scheme default when omitted). */
export function effectivePort(u: URL): string {
  if (u.port) return u.port;
  return u.protocol === "https:" || u.protocol === "wss:" ? "443" : "80";
}

/**
 * Suite-wide network guard decision. Returns a reason if a test must NOT connect to `raw`, else
 * null. Synchronous: `resolved` lets an async caller (the fetch wrapper) pass DNS results for a
 * hostname that is neither an IP literal nor a known local name.
 */
export function blockedInTests(raw: string, resolved: readonly string[] = []): string | null {
  let u: URL;
  try {
    u = new URL(raw);
  } catch {
    return null; // not a URL: the real API will reject it
  }
  const host = normaliseHost(u.hostname);
  const port = effectivePort(u);
  if (isProdHost(host)) return "production host";
  if (isAngelHost(host)) return "Angel One host";
  if (isAlertingHost(host)) return "alerting service (Telegram / Healthchecks.io)";
  if (TEST_BLOCKED_PORTS.has(port)) return `port ${port}`;
  const addrs = isIP(host) ? [host, ...resolved] : [...resolved];
  if (addrs.some((a) => normaliseHost(a) === PROD_IP)) return "production IP";
  if (LOCAL_PROD_PORTS.has(port)) {
    const locals = localInterfaceAddresses();
    if (isLocalName(host) || addrs.some((a) => isLocalAddress(a, locals))) return `local port ${port}`;
  }
  return null;
}

/** True if `host` must be resolved before {@link blockedInTests} can decide (a plain DNS name). */
export function needsResolution(raw: string): boolean {
  try {
    const host = normaliseHost(new URL(raw).hostname);
    return host.length > 0 && !isIP(host) && !isLocalName(host) && !isProdHost(host) && !isAngelHost(host) && !isAlertingHost(host);
  } catch {
    return false;
  }
}
