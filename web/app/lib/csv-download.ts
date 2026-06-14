// Trigger a browser download of CSV text (client-only). Wraps the Blob → object
// URL → anchor click dance so the route handler stays declarative. The CSV body
// itself comes from the core (streamed via the getReportCsv server fn).

/** Save `text` as a downloadable CSV file named `filename`. No-op outside a browser. */
export function downloadCsv(text: string, filename: string): void {
  if (typeof document === "undefined" || typeof URL.createObjectURL !== "function") return;
  const blob = new Blob([text], { type: "text/csv;charset=utf-8;" });
  const url = URL.createObjectURL(blob);
  const a = document.createElement("a");
  a.href = url;
  a.download = filename;
  a.style.display = "none";
  document.body.appendChild(a);
  a.click();
  document.body.removeChild(a);
  URL.revokeObjectURL(url);
}

/** Compose a stable, descriptive CSV filename for a report download. */
export function reportCsvName(
  kind: "system" | "strategy",
  range: { from?: string; to?: string },
): string {
  const from = range.from ?? "start";
  const to = range.to ?? "today";
  return `bastrade-${kind}-${from}_${to}.csv`;
}
