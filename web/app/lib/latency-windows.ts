// The time windows the Latency screen offers for stage percentiles. Client-safe
// (no server imports) so both the UI toggle and the server-fn validator share it.

export const LATENCY_WINDOWS = [
  { key: "1h", label: "1 h", sec: 3_600 },
  { key: "24h", label: "24 h", sec: 86_400 },
  { key: "7d", label: "7 d", sec: 604_800 },
] as const;

export type LatencyWindowKey = (typeof LATENCY_WINDOWS)[number]["key"];
