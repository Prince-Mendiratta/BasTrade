// Small, pure display formatters shared by the read-path screens. All amounts in
// the core are plain rupee numbers (no paise scaling), so these just present them.

const INR = new Intl.NumberFormat("en-IN", {
  style: "currency",
  currency: "INR",
  maximumFractionDigits: 2,
});

/** Format a rupee amount, e.g. 250000 -> "₹2,50,000.00". null/undefined -> "—". */
export function formatInr(amount: number | null | undefined): string {
  if (amount === null || amount === undefined || !Number.isFinite(amount)) return "—";
  return INR.format(amount);
}

/** A signed rupee amount for P&L, e.g. -1500 -> "-₹1,500.00", 0 -> "₹0.00". */
export function formatPnl(amount: number | null | undefined): string {
  if (amount === null || amount === undefined || !Number.isFinite(amount)) return "—";
  return formatInr(amount);
}

/** Classify a P&L value for colour treatment. */
export function pnlTone(amount: number | null | undefined): "profit" | "loss" | "flat" {
  if (amount === null || amount === undefined || !Number.isFinite(amount) || amount === 0) {
    return "flat";
  }
  return amount > 0 ? "profit" : "loss";
}

/**
 * A compact rupee tick for crowded chart axes: 1200 -> "₹1.2k", 250000 ->
 * "₹2.5L", -1200 -> "-₹1.2k". The single source of truth for the abbreviated
 * rupee labels (previously duplicated inline in the chart component).
 */
export function compactInr(n: number): string {
  const abs = Math.abs(n);
  const sign = n < 0 ? "-" : "";
  if (abs >= 1_00_000) return `${sign}₹${(abs / 1_00_000).toFixed(1)}L`;
  if (abs >= 1_000) return `${sign}₹${(abs / 1_000).toFixed(1)}k`;
  return `${sign}₹${abs}`;
}

/** A plain integer/number, e.g. 1234 -> "1,234". null/undefined -> "—". */
export function formatNumber(n: number | null | undefined): string {
  if (n === null || n === undefined || !Number.isFinite(n)) return "—";
  return new Intl.NumberFormat("en-IN").format(n);
}

/** Latency in ms, e.g. 42 -> "42 ms"; null (< 5 samples) -> "—". */
export function formatLatency(ms: number | null | undefined): string {
  if (ms === null || ms === undefined || !Number.isFinite(ms)) return "—";
  return `${formatNumber(ms)} ms`;
}

/** Format an ISO timestamp as a compact IST time/date; passthrough on parse failure. */
export function formatTs(iso: string | null | undefined): string {
  if (!iso) return "—";
  const d = new Date(iso);
  if (Number.isNaN(d.getTime())) return iso;
  return new Intl.DateTimeFormat("en-IN", {
    timeZone: "Asia/Kolkata",
    day: "2-digit",
    month: "short",
    hour: "2-digit",
    minute: "2-digit",
    second: "2-digit",
    hour12: false,
  }).format(d);
}
