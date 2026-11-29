// Per-stage p50 / p95 / p99 / max over the chosen window (GET /api/metrics). The
// alert's own path is listed first, in the order it happens.

import { Info, Timer } from "lucide-react";
import type { CoreLatencyMetrics } from "@/server/core-data";
import { Empty, EmptyDescription, EmptyHeader, EmptyMedia, EmptyTitle } from "@/components/ui/empty";
import {
  Table,
  TableBody,
  TableCell,
  TableHead,
  TableHeader,
  TableRow,
} from "@/components/ui/table";
import { formatNumber } from "@/lib/format";
import { formatUs, orderStages, stageLabel } from "@/lib/latency";
import { useIsMobile } from "@/lib/use-is-mobile";

export function StagePercentiles({ metrics }: { metrics: CoreLatencyMetrics }) {
  const isMobile = useIsMobile();
  const names = orderStages(Object.keys(metrics.stages));
  if (!metrics.tracing || names.length === 0) {
    return (
      <Empty className="border-0 py-8">
        <EmptyHeader>
          <EmptyMedia variant="icon">
            <Timer className="size-5" />
          </EmptyMedia>
          <EmptyTitle>
            {metrics.tracing ? "No timings in this window" : "This core is not recording traces"}
          </EmptyTitle>
          <EmptyDescription>
            {metrics.tracing
              ? "Timings appear once alerts arrive. Try a longer window."
              : "Stage timings need the core's trace recorder, which is off on this instance."}
          </EmptyDescription>
        </EmptyHeader>
      </Empty>
    );
  }
  return (
    <div className="flex flex-col gap-3">
      {isMobile ? (
        // L3 — at phone width: one card per stage instead of a sideways-scrolling table.
        <ul aria-label="Stage percentiles" className="flex flex-col gap-2">
          {names.map((name) => {
            const s = metrics.stages[name]!;
            const cells: Array<[string, string]> = [
              ["p50", formatUs(s.p50)],
              ["p95", formatUs(s.p95)],
              ["p99", formatUs(s.p99)],
              ["Max", formatUs(s.max)],
            ];
            return (
              <li key={name} className="flex flex-col gap-2 rounded-xl border p-3">
                <div className="flex items-baseline justify-between gap-2">
                  <span className="font-medium">{stageLabel(name)}</span>
                  <span className="text-xs text-muted-foreground tabular-nums">
                    {formatNumber(s.count)} samples
                  </span>
                </div>
                <dl className="grid grid-cols-4 gap-2">
                  {cells.map(([k, v]) => (
                    <div key={k} className="flex flex-col">
                      <dt className="text-[11px] text-muted-foreground">{k}</dt>
                      <dd className="text-sm tabular-nums">{v}</dd>
                    </div>
                  ))}
                </dl>
              </li>
            );
          })}
        </ul>
      ) : (
        <div className="overflow-x-auto">
          <Table aria-label="Stage percentiles">
            <TableHeader>
              <TableRow>
                <TableHead>Stage</TableHead>
                <TableHead className="text-right">Count</TableHead>
                <TableHead className="text-right">p50</TableHead>
                <TableHead className="text-right">p95</TableHead>
                <TableHead className="text-right">p99</TableHead>
                <TableHead className="text-right">Max</TableHead>
              </TableRow>
            </TableHeader>
            <TableBody>
              {names.map((name) => {
                const s = metrics.stages[name]!;
                return (
                  <TableRow key={name}>
                    <TableCell>
                      <div className="flex flex-col">
                        <span className="font-medium">{stageLabel(name)}</span>
                        <span className="font-mono text-[11px] text-muted-foreground">{name}</span>
                      </div>
                    </TableCell>
                    <TableCell className="text-right tabular-nums">{formatNumber(s.count)}</TableCell>
                    <TableCell className="text-right tabular-nums">{formatUs(s.p50)}</TableCell>
                    <TableCell className="text-right tabular-nums">{formatUs(s.p95)}</TableCell>
                    <TableCell className="text-right tabular-nums">{formatUs(s.p99)}</TableCell>
                    <TableCell className="text-right tabular-nums">{formatUs(s.max)}</TableCell>
                  </TableRow>
                );
              })}
            </TableBody>
          </Table>
        </div>
      )}
      {metrics.truncated ? (
        <p className="flex items-start gap-1.5 text-xs text-muted-foreground">
          <Info className="mt-0.5 size-3.5 shrink-0" aria-hidden="true" />
          <span>
            Based on the most recent {formatNumber(metrics.rows)} events in this window (older ones were
            left out to keep this fast).
          </span>
        </p>
      ) : null}
      {metrics.recorder && metrics.recorder.dropped > 0 ? (
        <p className="flex items-start gap-1.5 text-xs text-muted-foreground">
          <Info className="mt-0.5 size-3.5 shrink-0" aria-hidden="true" />
          <span>
            The recorder dropped {formatNumber(metrics.recorder.dropped)} events since the core started,
            so some timings are missing.
          </span>
        </p>
      ) : null}
    </div>
  );
}
