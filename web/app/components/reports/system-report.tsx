// The System report sub-view: operator-health snapshot from buildSystemReport.
// Presentational — takes the fetched CoreSystemReport and a CSV download callback.
//
// Where a metric is CROSS-LANE (the core can only partially honour the mode
// filter because audit_log has no mode column yet), the core attaches a caveat in
// report.notes[]. We render those verbatim as small grey notes so the operator is
// never misled into thinking a filtered number is lane-pure.

import { ReasonText } from "@/components/reason-text";
import { Download, Info, Inbox } from "lucide-react";
import type { CoreSystemReport } from "@/server/core-data";
import {
  Card,
  CardAction,
  CardContent,
  CardDescription,
  CardHeader,
  CardTitle,
} from "@/components/ui/card";
import { Button } from "@/components/ui/button";
import {
  Empty,
  EmptyHeader,
  EmptyMedia,
  EmptyTitle,
} from "@/components/ui/empty";
import {
  Table,
  TableBody,
  TableCell,
  TableHead,
  TableHeader,
  TableRow,
} from "@/components/ui/table";
import { formatLatency, formatNumber } from "@/lib/format";

/** A single headline metric tile. */
function Stat({
  label,
  value,
  sub,
}: {
  label: string;
  value: string;
  sub?: string;
}) {
  return (
    <div className="rounded-xl border bg-card p-4">
      <div className="text-sm text-muted-foreground">{label}</div>
      <div className="mt-1 text-2xl font-semibold tabular-nums">{value}</div>
      {sub ? <div className="mt-0.5 text-xs text-muted-foreground">{sub}</div> : null}
    </div>
  );
}

/** A small grey caveat note (used for the core's cross-lane notes[]). */
function CaveatNote({ text }: { text: string }) {
  return (
    <p className="flex items-start gap-1.5 text-xs text-muted-foreground">
      <Info className="mt-0.5 size-3.5 shrink-0" aria-hidden="true" />
      <span>{text}</span>
    </p>
  );
}

export function SystemReport({
  report,
  onDownloadCsv,
}: {
  report: CoreSystemReport;
  onDownloadCsv: () => void;
}) {
  const reasons = Object.entries(report.webhooks.byReason).sort((a, b) => b[1] - a[1]);
  return (
    <div className="flex flex-col gap-6">
      <Card>
        <CardHeader>
          <CardTitle className="text-base">System report</CardTitle>
          <CardDescription>
            Operator health for {report.range.from} → {report.range.to}
            {report.filters.mode ? ` · ${report.filters.mode} lane` : ""}
          </CardDescription>
          <CardAction>
            <Button variant="outline" size="sm" onClick={onDownloadCsv}>
              <Download data-icon="inline-start" />
              Download CSV
            </Button>
          </CardAction>
        </CardHeader>
        <CardContent className="flex flex-col gap-4">
          <div className="grid gap-3 sm:grid-cols-2 lg:grid-cols-4">
            <Stat label="Webhooks received" value={formatNumber(report.webhooks.total)} />
            <Stat
              label="Orders placed"
              value={formatNumber(report.orders.placed.paper + report.orders.placed.live)}
              sub={`${formatNumber(report.orders.placed.paper)} paper · ${formatNumber(report.orders.placed.live)} live`}
            />
            <Stat label="Latency p50" value={formatLatency(report.latency.p50)} sub={`${formatNumber(report.latency.samples)} samples`} />
            <Stat label="Latency p95" value={formatLatency(report.latency.p95)} />
            <Stat label="Errors" value={formatNumber(report.orders.errors)} />
            <div data-testid="open-snapshot">
              <Stat
                label="Open now"
                value={formatNumber(
                  report.openPositionsSnapshot.paper + report.openPositionsSnapshot.live,
                )}
                sub={`${formatNumber(report.openPositionsSnapshot.paper)} paper · ${formatNumber(report.openPositionsSnapshot.live)} live`}
              />
            </div>
            <Stat
              label="Reconnects"
              value={formatNumber(report.reconnects.ltpFeed + report.reconnects.orderUpdates)}
            />
            <Stat
              label="Session downtime"
              value={`${formatNumber(report.sessionDowntimeMinutes)} min`}
            />
          </div>

          {/* Cross-lane caveats from the core, verbatim. */}
          {report.notes.length > 0 ? (
            <div className="flex flex-col gap-1.5 rounded-lg border border-dashed bg-muted/30 p-3">
              {report.notes.map((note, i) => (
                <CaveatNote key={i} text={note} />
              ))}
            </div>
          ) : null}
        </CardContent>
      </Card>

      <Card>
        <CardHeader>
          <CardTitle className="text-base">Skip-reason histogram</CardTitle>
          <CardDescription>
            Why signals were dropped ({formatNumber(reasons.length)} reasons)
          </CardDescription>
        </CardHeader>
        <CardContent>
          {reasons.length === 0 ? (
            <Empty className="border-0 py-10">
              <EmptyHeader>
                <EmptyMedia variant="icon">
                  <Inbox className="size-5" />
                </EmptyMedia>
                <EmptyTitle>No skipped signals</EmptyTitle>
              </EmptyHeader>
            </Empty>
          ) : (
            <div className="overflow-x-auto">
              <Table aria-label="Skip reason histogram">
                <TableHeader>
                  <TableRow>
                    <TableHead>Reason</TableHead>
                    <TableHead className="text-right">Count</TableHead>
                  </TableRow>
                </TableHeader>
                <TableBody>
                  {reasons.map(([reason, n]) => (
                    <TableRow key={reason}>
                      <TableCell>
                        <ReasonText reason={reason} showAction={false} />
                      </TableCell>
                      <TableCell className="text-right tabular-nums">
                        {formatNumber(n)}
                      </TableCell>
                    </TableRow>
                  ))}
                </TableBody>
              </Table>
            </div>
          )}
        </CardContent>
      </Card>
    </div>
  );
}
