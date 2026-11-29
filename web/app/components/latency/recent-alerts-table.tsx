// Recent TradingView alerts with their outcome and the key timings (ms). Each
// alert's name is a button that opens its full timeline. Presentational: the
// route owns the query and the selected trace.

import { Activity, ChevronRight } from "lucide-react";
import type { CoreRecentTrace } from "@/server/core-data";
import { Empty, EmptyDescription, EmptyHeader, EmptyMedia, EmptyTitle } from "@/components/ui/empty";
import {
  Table,
  TableBody,
  TableCell,
  TableHead,
  TableHeader,
  TableRow,
} from "@/components/ui/table";
import { SideBadge } from "@/components/side-badge";
import { OutcomeBadge } from "./outcome-badge";
import { alertSide, describeOutcome, formatUs } from "@/lib/latency";
import { formatTs } from "@/lib/format";

const DURATION_COLUMNS = [
  { key: "handler", label: "Handler", hint: "Alert in → reply out" },
  { key: "decide", label: "Decide", hint: "Risk rules" },
  { key: "broker", label: "Broker", hint: "Order sent → accepted" },
  { key: "toFill", label: "To fill", hint: "Accepted → entry filled" },
  { key: "fillToProtected", label: "Fill → stop", hint: "Entry filled → stop-loss placed" },
  { key: "tvDelivery", label: "TradingView", hint: "Alert fired → reached server" },
] as const;

export function RecentAlertsTable({
  traces,
  onOpen,
}: {
  traces: CoreRecentTrace[];
  onOpen: (traceId: string) => void;
}) {
  if (traces.length === 0) {
    return (
      <Empty className="border-0 py-10">
        <EmptyHeader>
          <EmptyMedia variant="icon">
            <Activity className="size-5" />
          </EmptyMedia>
          <EmptyTitle>No alerts yet</EmptyTitle>
          <EmptyDescription>
            Each TradingView alert shows up here with how long every step took.
          </EmptyDescription>
        </EmptyHeader>
      </Empty>
    );
  }
  return (
    <div className="flex flex-col gap-2">
      {/* L3 — a visible scroll affordance at phone width (the timings sit to the right). */}
      <p className="text-xs text-muted-foreground sm:hidden">Swipe the table sideways for the timings →</p>
      <div className="overflow-x-auto">
      <Table aria-label="Recent alerts">
        <TableHeader>
          <TableRow>
            <TableHead>Alert</TableHead>
            <TableHead>Side</TableHead>
            <TableHead>Outcome</TableHead>
            {DURATION_COLUMNS.map((c) => (
              <TableHead key={c.key} className="text-right" title={c.hint}>
                {c.label}
              </TableHead>
            ))}
          </TableRow>
        </TableHeader>
        <TableBody>
          {traces.map((t) => {
            const side = alertSide(t.action);
            const outcome = describeOutcome(t.outcome);
            const when = formatTs(t.receivedAt);
            return (
              <TableRow key={t.traceId}>
                <TableCell>
                  <button
                    type="button"
                    onClick={() => onOpen(t.traceId)}
                    aria-label={`Open timeline for ${t.symbol ?? "unknown symbol"} alert at ${when}`}
                    className="group -mx-2 flex min-h-11 items-center gap-2 rounded-lg px-2 py-1 text-left outline-none hover:bg-accent focus-visible:ring-[3px] focus-visible:ring-ring/50"
                  >
                    <span className="flex flex-col">
                      <span className="font-medium">{t.symbol ?? "—"}</span>
                      <span className="text-xs text-muted-foreground tabular-nums">{when}</span>
                    </span>
                    <ChevronRight
                      className="size-4 text-muted-foreground transition-transform group-hover:translate-x-0.5"
                      aria-hidden="true"
                    />
                  </button>
                </TableCell>
                <TableCell>
                  {side ? <SideBadge side={side} /> : <span className="text-muted-foreground">—</span>}
                </TableCell>
                <TableCell>
                  <div className="flex flex-col items-start gap-1">
                    <OutcomeBadge outcome={outcome} />
                    {outcome.detail ? (
                      <span className="text-xs text-muted-foreground">{outcome.detail}</span>
                    ) : null}
                  </div>
                </TableCell>
                {DURATION_COLUMNS.map((c) => (
                  <TableCell key={c.key} className="text-right tabular-nums">
                    {t.durationsUs[c.key] === null ? (
                      <span className="text-muted-foreground">—</span>
                    ) : (
                      formatUs(t.durationsUs[c.key])
                    )}
                  </TableCell>
                ))}
              </TableRow>
            );
          })}
        </TableBody>
      </Table>
      </div>
    </div>
  );
}

/** One-line legend for the duration columns (shown under the table). */
export function DurationLegend() {
  return (
    <dl className="grid gap-x-6 gap-y-1 text-xs text-muted-foreground sm:grid-cols-2 lg:grid-cols-3">
      {DURATION_COLUMNS.map((c) => (
        <div key={c.key} className="flex gap-1.5">
          <dt className="font-medium text-foreground">{c.label}</dt>
          <dd>{c.hint}</dd>
        </div>
      ))}
    </dl>
  );
}
