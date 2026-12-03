// PARKED (Prince, 3 Dec 2026: no hardening for now) — used only by the parked Caddy template
// (deploy/parked/caddy/bastrade.caddy). Kept for later; not referenced by the runbooks or the deployer.
// TradingView's webhook facts the Caddy template depends on (deploy/caddy/bastrade.caddy).
//
// Source: TradingView, "About webhooks", https://www.tradingview.com/support/solutions/43000529348-about-webhooks/
// (fetched 2026-12-03): "Here's a list of IP addresses that TradingView uses to send POST requests,
// in case they need to be allowlisted" — the four below; only ports 80 and 443; a request that takes
// longer than three seconds is cancelled; IPv6 is not supported.
// Client certificate: "Webhook authentication",
// https://www.tradingview.com/support/solutions/43000680459-webhook-authentication/ — subject
// CN=webhook-server@tradingview.com, O=TradingView, Inc., L=Westerville, ST=Ohio, C=US.

export const TRADINGVIEW_WEBHOOK_IPS = ["52.89.214.238", "34.212.75.30", "54.218.53.128", "52.32.178.7"] as const;
export const TRADINGVIEW_WEBHOOK_TIMEOUT_MS = 3000;
export const TRADINGVIEW_CLIENT_CERT_CN = "webhook-server@tradingview.com";
