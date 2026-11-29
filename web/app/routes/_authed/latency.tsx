import { useState } from "react";
import { createFileRoute } from "@tanstack/react-router";
import { LATENCY_WINDOWS, type LatencyWindowKey } from "@/lib/latency-windows";
import { useCoreHealth, useLatencyMetrics, useRecentTraces, useTrace } from "@/lib/queries";
import { RecentAlertsTable, DurationLegend } from "@/components/latency/recent-alerts-table";
import { TraceTimeline } from "@/components/latency/trace-timeline";
import { StagePercentiles } from "@/components/latency/stage-percentiles";
import { ClockHealthCard } from "@/components/latency/clock-health-card";
import { CoreUnavailable } from "@/components/latency/core-unavailable";
import { TableSkeleton } from "@/components/screen-state";
import {
  Card,
  CardAction,
  CardContent,
  CardDescription,
  CardHeader,
  CardTitle,
} from "@/components/ui/card";
import {
  Sheet,
  SheetContent,
  SheetDescription,
  SheetHeader,
  SheetTitle,
} from "@/components/ui/sheet";
import { ToggleGroup, ToggleGroupItem } from "@/components/ui/toggle-group";
import { Skeleton } from "@/components/ui/skeleton";

export const Route = createFileRoute("/_authed/latency")({
  component: LatencyPage,
});

const RECENT_LIMIT = 50;

function LatencyPage() {
  const [windowKey, setWindowKey] = useState<LatencyWindowKey>("24h");
  const [openTrace, setOpenTrace] = useState<string | null>(null);
  const windowSec = LATENCY_WINDOWS.find((w) => w.key === windowKey)!.sec;

  const recent = useRecentTraces(RECENT_LIMIT);
  const metrics = useLatencyMetrics(windowSec);
  const health = useCoreHealth();
  const trace = useTrace(openTrace);

  const opened = recent.data?.find((t) => t.traceId === openTrace) ?? null;

  return (
    <div className="mx-auto flex max-w-6xl min-w-0 flex-col gap-6">
      {/* min-w-0 on grid items lets the wide tables scroll inside their card on a phone. */}
      <div className="grid min-w-0 grid-cols-1 gap-6 lg:grid-cols-3">
        <Card className="min-w-0 lg:col-span-2">
          <CardHeader>
            <CardTitle className="text-base">Where the time goes</CardTitle>
            <CardDescription>Typical (p50) and worst-case timings for each step.</CardDescription>
            <CardAction>
              <ToggleGroup
                type="single"
                variant="outline"
                size="sm"
                value={windowKey}
                onValueChange={(v) => {
                  if (v) setWindowKey(v as LatencyWindowKey);
                }}
                aria-label="Time window"
              >
                {LATENCY_WINDOWS.map((w) => (
                  <ToggleGroupItem key={w.key} value={w.key} aria-label={w.label}>
                    {w.label}
                  </ToggleGroupItem>
                ))}
              </ToggleGroup>
            </CardAction>
          </CardHeader>
          <CardContent>
            {metrics.isError ? (
              <CoreUnavailable error={metrics.error} onRetry={() => metrics.refetch()} />
            ) : metrics.data ? (
              <StagePercentiles metrics={metrics.data} />
            ) : (
              <TableSkeleton rows={5} />
            )}
          </CardContent>
        </Card>

        {metrics.isError ? (
          <Card className="min-w-0">
            <CardHeader>
              <CardTitle className="text-base">Clock health</CardTitle>
            </CardHeader>
            <CardContent>
              <CoreUnavailable error={metrics.error} />
            </CardContent>
          </Card>
        ) : metrics.data ? (
          <ClockHealthCard clock={metrics.data.clock} instance={health.data?.instance ?? null} />
        ) : (
          <Skeleton className="h-64 w-full rounded-2xl" />
        )}
      </div>

      <Card className="min-w-0">
        <CardHeader>
          <CardTitle className="text-base">Recent alerts</CardTitle>
          <CardDescription>
            The last {RECENT_LIMIT} TradingView alerts. Open one to see every step it went through.
          </CardDescription>
        </CardHeader>
        <CardContent className="flex flex-col gap-4">
          {recent.isError ? (
            <CoreUnavailable error={recent.error} onRetry={() => recent.refetch()} />
          ) : recent.data ? (
            <>
              <RecentAlertsTable traces={recent.data} onOpen={setOpenTrace} />
              {recent.data.length > 0 ? <DurationLegend /> : null}
            </>
          ) : (
            <TableSkeleton rows={5} />
          )}
        </CardContent>
      </Card>

      <Sheet
        open={openTrace !== null}
        onOpenChange={(open) => {
          if (!open) setOpenTrace(null);
        }}
      >
        <SheetContent side="right" className="w-full overflow-y-auto sm:max-w-xl">
          <SheetHeader>
            <SheetTitle>
              Alert timeline{opened?.symbol ? ` · ${opened.symbol}` : ""}
            </SheetTitle>
            <SheetDescription className="font-mono text-xs break-all">{openTrace}</SheetDescription>
          </SheetHeader>
          <div className="px-4 pb-6">
            {trace.isError ? (
              <CoreUnavailable error={trace.error} onRetry={() => trace.refetch()} />
            ) : trace.data ? (
              <TraceTimeline trace={trace.data} />
            ) : (
              <TableSkeleton rows={6} />
            )}
          </div>
        </SheetContent>
      </Sheet>
    </div>
  );
}
