// Clock health: trace timings are only as good as the server clock. Shows NTP
// sync, the offset from NTP, and the trace-clock drift (warned above 5 ms, the
// same threshold the core logs at), plus which core instance answered.

import { AlertTriangle, CheckCircle2, Clock } from "lucide-react";
import type { CoreClockHealth } from "@/server/core-data";
import { Alert, AlertDescription, AlertTitle } from "@/components/ui/alert";
import { Badge } from "@/components/ui/badge";
import { Card, CardContent, CardDescription, CardHeader, CardTitle } from "@/components/ui/card";
import { cn } from "@/lib/utils";
import { formatTs } from "@/lib/format";
import { clockStatus, formatUs } from "@/lib/latency";

function signed(us: number | null | undefined): string {
  if (us === null || us === undefined) return "—";
  return `${us > 0 ? "+" : ""}${formatUs(us)}`;
}

export function ClockHealthCard({
  clock,
  instance,
}: {
  clock: CoreClockHealth | null;
  instance: string | null;
}) {
  const status = clockStatus(clock);
  const ntp =
    clock?.ntpSynchronized === true
      ? "NTP synchronised"
      : clock?.ntpSynchronized === false
        ? "NTP not synchronised"
        : "NTP status unknown";
  return (
    <Card
      data-testid="clock-card"
      data-tone={status.level === "warn" ? "warn" : "ok"}
      className={cn("min-w-0", status.level === "warn" && "border-warning ring-1 ring-warning/60")}
    >
      <CardHeader>
        <CardTitle className="flex flex-wrap items-center gap-2 text-base">
          Clock health
          {status.level === "warn" ? (
            <span className="inline-flex items-center gap-1 rounded-full bg-warning px-2 py-0.5 text-xs font-semibold text-warning-foreground">
              <AlertTriangle className="size-3.5" aria-hidden="true" />
              Needs attention
            </span>
          ) : null}
        </CardTitle>
        <CardDescription>Timings are only as accurate as the server clock.</CardDescription>
      </CardHeader>
      <CardContent className="flex flex-col gap-4">
        {!clock ? (
          <p className="flex items-start gap-2 text-sm text-muted-foreground">
            <Clock className="mt-0.5 size-4 shrink-0" aria-hidden="true" />
            No clock reading yet. The core checks at start-up and then hourly.
          </p>
        ) : (
          <>
            <p
              className={cn(
                "flex items-center gap-2 text-sm font-medium",
                status.level === "ok" && "text-profit",
              )}
            >
              {status.level === "ok" ? (
                <CheckCircle2 className="size-4" aria-hidden="true" />
              ) : (
                <Clock className="size-4 text-muted-foreground" aria-hidden="true" />
              )}
              {ntp}
            </p>
            <dl className="grid grid-cols-2 gap-x-4 gap-y-3 text-sm">
              <div className="flex flex-col gap-0.5">
                <dt className="text-xs text-muted-foreground">Offset from NTP</dt>
                <dd className="tabular-nums">{signed(clock.offsetUs)}</dd>
              </div>
              <div className="flex flex-col gap-0.5">
                <dt className="text-xs text-muted-foreground">Trace clock drift</dt>
                <dd className="tabular-nums">{signed(clock.driftUs)}</dd>
              </div>
              <div className="flex flex-col gap-0.5">
                <dt className="text-xs text-muted-foreground">Source</dt>
                <dd>{clock.source}</dd>
              </div>
              <div className="flex flex-col gap-0.5">
                <dt className="text-xs text-muted-foreground">Checked</dt>
                <dd className="tabular-nums">{formatTs(clock.checkedAt)}</dd>
              </div>
              {instance ? (
                <div className="flex flex-col gap-0.5">
                  <dt className="text-xs text-muted-foreground">Core instance</dt>
                  <dd>
                    <Badge variant="outline" className="font-mono">
                      {instance}
                    </Badge>
                  </dd>
                </div>
              ) : null}
            </dl>
            {status.level === "warn" ? (
              <Alert>
                <AlertTriangle />
                <AlertTitle>Clock needs attention</AlertTitle>
                <AlertDescription>
                  <ul className="list-disc pl-4">
                    {status.warnings.map((w) => (
                      <li key={w}>{w}</li>
                    ))}
                  </ul>
                </AlertDescription>
              </Alert>
            ) : null}
            {clock.error ? <p className="text-xs text-muted-foreground">{clock.error}</p> : null}
          </>
        )}
      </CardContent>
    </Card>
  );
}
