// Activity log table for the Positions screen. Renders the core's audit rows
// (auditRepo.getRecent → AuditRow): timestamp, type, decision, and reason. The
// `decision` is SKIP / PLACE / P1 / etc. and `reason` carries the SkipReason or the
// raised alert (`alert:P1:<kind>`). F6: the reason shows in the trader's words with
// what to do (lib/trader-labels.ts), above the raw code.

import { ReasonText } from "@/components/reason-text";
import { ScrollText } from "lucide-react";
import type { CoreLogEntry } from "@/server/core-data";
import { Card, CardContent, CardDescription, CardHeader, CardTitle } from "@/components/ui/card";
import { Badge } from "@/components/ui/badge";
import { Empty, EmptyDescription, EmptyHeader, EmptyMedia, EmptyTitle } from "@/components/ui/empty";
import {
  Table,
  TableBody,
  TableCell,
  TableHead,
  TableHeader,
  TableRow,
} from "@/components/ui/table";
import { cn } from "@/lib/utils";
import { formatNumber, formatTs } from "@/lib/format";

/** Map a decision verb to a badge tone. SKIP/REJECT lean warning; PLACE leans ok. */
function DecisionBadge({ decision }: { decision: string | null }) {
  if (!decision) return <span className="text-muted-foreground">—</span>;
  const d = decision.toUpperCase();
  const isSkip = d.includes("SKIP") || d.includes("REJECT") || d === "HOLD";
  const isAlert = d === "P1";
  const isPlace = d.includes("PLACE");
  return (
    <Badge
      variant="outline"
      className={cn(
        "font-medium uppercase",
        isPlace && "border-profit/40 text-profit",
        isSkip && "border-warning/50 text-warning",
        isAlert && "border-transparent bg-loss text-white",
      )}
    >
      {decision}
    </Badge>
  );
}

export function ActivityLog({ entries }: { entries: CoreLogEntry[] }) {
  return (
    <Card>
      <CardHeader>
        <CardTitle className="text-base">Activity log</CardTitle>
        <CardDescription>
          Recent decisions, orders, and skipped signals ({formatNumber(entries.length)})
        </CardDescription>
      </CardHeader>
      <CardContent>
        {entries.length === 0 ? (
          <Empty className="border-0 py-10">
            <EmptyHeader>
              <EmptyMedia variant="icon">
                <ScrollText className="size-5" />
              </EmptyMedia>
              <EmptyTitle>No activity yet</EmptyTitle>
              <EmptyDescription>
                Webhook decisions, placed orders, and skipped signals appear here.
              </EmptyDescription>
            </EmptyHeader>
          </Empty>
        ) : (
          <div className="overflow-x-auto">
            <Table aria-label="Activity log">
              <TableHeader>
                <TableRow>
                  <TableHead className="w-44">Time</TableHead>
                  <TableHead>Type</TableHead>
                  <TableHead>Decision</TableHead>
                  <TableHead>Reason</TableHead>
                </TableRow>
              </TableHeader>
              <TableBody>
                {entries.map((e) => (
                  <TableRow key={e.id}>
                    <TableCell className="text-muted-foreground tabular-nums">
                      {formatTs(e.ts)}
                    </TableCell>
                    <TableCell>
                      <Badge variant="secondary" className="font-normal">
                        {e.type}
                      </Badge>
                    </TableCell>
                    <TableCell>
                      <DecisionBadge decision={e.decision} />
                    </TableCell>
                    <TableCell className="max-w-md">
                      <ReasonText reason={e.reason} />
                    </TableCell>
                  </TableRow>
                ))}
              </TableBody>
            </Table>
          </div>
        )}
      </CardContent>
    </Card>
  );
}
