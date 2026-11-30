import { useState } from "react";
import { createFileRoute } from "@tanstack/react-router";
import { toast } from "sonner";
import { FuturesSettingsView, friendlyFuturesError } from "@/components/futures/futures-settings-view";
import { ScreenError, ScreenSkeleton } from "@/components/screen-state";
import { useFuturesSettings, useSettings, useStatus } from "@/lib/queries";
import { useSaveFuturesSettings } from "@/lib/mutations";
import type { FuturesSettingsPatch } from "@/server/core-mutations";

export const Route = createFileRoute("/_authed/futures")({
  component: FuturesPage,
});

function FuturesPage() {
  const futures = useFuturesSettings();
  const status = useStatus();
  const settings = useSettings();
  const save = useSaveFuturesSettings();
  const [error, setError] = useState<string | null>(null);

  if (futures.isError) return <ScreenError error={futures.error} onRetry={() => futures.refetch()} />;
  if (!futures.data) return <ScreenSkeleton rows={4} />;

  function handleSave(patch: FuturesSettingsPatch) {
    setError(null);
    save.mutate(patch, {
      onSuccess: () => toast.success("Futures settings saved."),
      onError: (e) => setError(friendlyFuturesError(e instanceof Error ? e.message : "Could not save the futures settings.")),
    });
  }

  return (
    <div className="mx-auto flex max-w-6xl flex-col gap-6">
      <div className="flex flex-col gap-1">
        <h1 className="text-2xl font-semibold tracking-tight">Futures</h1>
        <p className="text-sm text-muted-foreground">
          Limits and timings for index futures. Each value is your decision; nothing has a hidden default for risk.
        </p>
      </div>
      <FuturesSettingsView
        settings={futures.data}
        futMarginBudget={status.data?.futMarginBudget ?? null}
        maxDailyLoss={settings.data?.maxDailyLoss ?? null}
        saving={save.isPending}
        error={error}
        onSave={handleSave}
      />
    </div>
  );
}
