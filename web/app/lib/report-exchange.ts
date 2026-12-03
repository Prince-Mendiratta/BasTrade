// MCX M8 — the Reports "Market" (the core's ReportExchange: NSE shares, NFO index futures, MCX commodities).

import type { ReportExchange } from "@/server/core-data";

export const REPORT_EXCHANGE_OPTIONS: ReadonlyArray<{ value: ReportExchange; label: string }> = [
  { value: "NSE", label: "NSE shares" },
  { value: "NFO", label: "NSE index futures" },
  { value: "MCX", label: "MCX commodities" },
];

/** The market in words (BSE shares too, though BasTrade does not route there today). */
export function exchangeLabel(e: ReportExchange | undefined): string {
  if (e === "MCX") return "MCX";
  if (e === "NFO") return "NSE F&O";
  if (e === "BSE") return "BSE";
  return "NSE";
}
