// Today (Simple-UX): is the bridge ready, the one thing to do if not, and "Start the day".

import { useState } from "react";
import { createFileRoute } from "@tanstack/react-router";
import { toast } from "sonner";
import { TodayView } from "@/components/today/today-view";
import { HealthPanel } from "@/components/home/health-panel";
import { McxSegmentCard } from "@/components/home/mcx-segment-card";
import { ScreenError, ScreenSkeleton } from "@/components/screen-state";
import { useFuturesSettings, useInbox, useOrderSettings, usePositions, useSettings, useStatus, useSymbols, useSystemHealth } from "@/lib/queries";
import { orderTypesLine } from "@/lib/order-types";
import { useConfirmCapital, useGenerateSession, useToggleKillSwitch } from "@/lib/mutations";
import { readiness, startDayPlan, type TodayInput } from "@/lib/today";
import { formatInr } from "@/lib/format";

export const Route = createFileRoute("/_authed/")({
  component: TodayPage,
});

function msg(err: unknown, fallback: string): string {
  return err instanceof Error && err.message ? err.message : fallback;
}

function TodayPage() {
  const status = useStatus();
  const settings = useSettings();
  const symbols = useSymbols();
  const futures = useFuturesSettings();
  const health = useSystemHealth();
  const positions = usePositions();
  const inbox = useInbox(20);
  // The share order types in force: Today warns only when the MARKET fallback is on.
  const orders = useOrderSettings();

  const session = useGenerateSession();
  const capital = useConfirmCapital();
  const kill = useToggleKillSwitch();
  const [error, setError] = useState<string | null>(null);
  const [message, setMessage] = useState<string | null>(null);
  const [starting, setStarting] = useState(false);

  if (status.isError) return <ScreenError error={status.error} onRetry={() => status.refetch()} />;
  if (settings.isError) return <ScreenError error={settings.error} onRetry={() => settings.refetch()} />;
  if (!status.data || !settings.data || !symbols.data) return <ScreenSkeleton rows={4} />;

  const input: TodayInput = { status: status.data, settings: settings.data, symbols: symbols.data, futures: futures.data ?? null };
  const ready = readiness(input);
  const plan = startDayPlan(input);

  async function handleStart() {
    setError(null);
    setMessage(null);
    if (plan.blocked && !plan.session) {
      setError(plan.blocked);
      return;
    }
    setStarting(true);
    try {
      const done: string[] = [];
      if (plan.session) {
        await session.mutateAsync();
        done.push("Logged in to Angel One");
      }
      if (plan.capital) {
        await capital.mutateAsync(plan.capital);
        done.push(`today's live capital ${formatInr(plan.capital.amount)} confirmed`);
      }
      const text = done.length > 0 ? `${done.join(", and ")}.` : "Nothing left to do today.";
      setMessage(plan.blocked ? `${text} ${plan.blocked}` : text);
      toast.success("Day started.");
    } catch (e) {
      // The core returns Angel's exact error message for a failed login.
      setError(msg(e, "Could not start the day. Try again."));
    } finally {
      setStarting(false);
    }
  }

  function handleArm() {
    kill.mutate(
      { armed: true },
      {
        onSuccess: () => toast.success("Trading is on."),
        onError: (e) => toast.error(msg(e, "Could not turn trading on.")),
      },
    );
  }

  const mcxSymbols = symbols.data.some((s) => s.enabled && s.symbol.startsWith("MCX:"));
  return (
    <TodayView
      readiness={ready}
      plan={plan}
      status={status.data}
      globalPaperMode={settings.data.globalPaperMode}
      startDay={{ pending: starting, error, message, onStart: () => void handleStart() }}
      arm={{ pending: kill.isPending, onArm: handleArm }}
      health={health.data}
      positions={positions.data?.active}
      alerts={inbox.data ?? (inbox.isError ? [] : undefined)}
      orderTypes={orders.data ? { line: orderTypesLine(orders.data) ?? "", fallback: orders.data.effective.orderPolicy === "market_slm" } : null}
    >
      {status.data.mcx && (status.data.mcx.enabled || mcxSymbols) ? <McxSegmentCard status={status.data} /> : null}
      <details className="group rounded-2xl border border-border/60 bg-card">
        <summary className="cursor-pointer list-none rounded-2xl px-5 py-4 text-sm font-semibold select-none focus-visible:ring-2 focus-visible:ring-ring focus-visible:outline-none">
          <span className="inline-flex items-center gap-2">
            <span aria-hidden="true" className="inline-block transition-transform group-open:rotate-90">
              ›
            </span>
            Health details
            <span className="font-normal text-muted-foreground">· Angel login, prices per symbol, margin figures</span>
          </span>
        </summary>
        <div className="px-1 pb-1">
          <HealthPanel health={health.data} error={health.isError} />
        </div>
      </details>
    </TodayView>
  );
}
