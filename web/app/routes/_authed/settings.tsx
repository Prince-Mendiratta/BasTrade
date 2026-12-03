import { useState } from "react";
import { createFileRoute } from "@tanstack/react-router";
import { toast } from "sonner";
import { SettingsView } from "@/components/settings/settings-view";
import { ConfirmModal } from "@/components/confirm-modal";
import { ScreenError, ScreenSkeleton } from "@/components/screen-state";
import { useFuturesSettings, useMcxOverview, useOrderSettings, useSettings, useSymbols } from "@/lib/queries";
import { OrderTypesCard } from "@/components/settings/order-types-card";
import { friendlyOrderError, ORDER_POLICY_LABELS, switchMessage } from "@/lib/order-types";
import type { EquityOrderPolicy } from "@/server/core-data";
import { DayEndCard, friendlyEodError } from "@/components/settings/day-end-card";
import { McxSettingsCard } from "@/components/settings/mcx-settings-card";
import { shortsLiveLine } from "@/components/symbols/mode-change-modal";
import { useSaveFuturesSettings, useSaveOrderSettings, useSaveSettings, useToggleKillSwitch } from "@/lib/mutations";
import { friendlyMcxError, isMcxKey } from "@/lib/mcx";
import type { FuturesSettingsPatch, OrderSettingsPatch, SettingsPatchInput } from "@/server/core-mutations";

export const Route = createFileRoute("/_authed/settings")({
  component: SettingsPage,
});

function msg(err: unknown, fallback: string): string {
  return err instanceof Error ? err.message : fallback;
}

function SettingsPage() {
  const settings = useSettings();
  // M2 — going live globally must name the symbols that would short with real money.
  const symbols = useSymbols();
  const liveShorts = (symbols.data ?? [])
    .filter((s) => !s.paperMode && s.allowShort && s.product === "MIS")
    .map((s) => s.symbol);

  const saveSettings = useSaveSettings();
  const toggleKill = useToggleKillSwitch();

  const [rulesError, setRulesError] = useState<string | null>(null);
  const [eodError, setEodError] = useState<string | null>(null);
  // F6 — the futures square-off must not be before the stored last futures entry.
  const futures = useFuturesSettings();
  // MCX M8 — the MCX card (its settings live with the futures settings).
  const mcxOverview = useMcxOverview();
  const saveMcx = useSaveFuturesSettings();
  const [mcxError, setMcxError] = useState<string | null>(null);
  const [confirmMcxOn, setConfirmMcxOn] = useState(false);
  const mcxLive = (symbols.data ?? []).filter((s) => isMcxKey(s.symbol) && s.enabled && !s.paperMode).map((s) => s.symbol);
  // The equity order types (docs/runbooks/order-types.md): the switch and the LIMIT buffers / TTL.
  const orderSettings = useOrderSettings();
  const saveOrders = useSaveOrderSettings();
  const [ordersError, setOrdersError] = useState<string | null>(null);
  const [confirmPolicy, setConfirmPolicy] = useState<EquityOrderPolicy | null>(null);

  // A pending dangerous toggle awaiting confirmation. `kind` selects the copy +
  // which mutation to fire on confirm. Only the dangerous DIRECTION is confirmed
  // (global-paper OFF = go live; kill-switch OFF = disarm/halt).
  const [confirm, setConfirm] = useState<
    | { kind: "globalPaper"; next: boolean }
    | { kind: "killSwitch"; next: boolean }
    | null
  >(null);

  if (settings.isError) {
    return <ScreenError error={settings.error} onRetry={() => settings.refetch()} />;
  }

  function handleSaveRules(patch: SettingsPatchInput) {
    setRulesError(null);
    saveSettings.mutate(patch, {
      onSuccess: () => toast.success("Settings saved."),
      onError: (e) => setRulesError(msg(e, "Could not save settings.")),
    });
  }

  function handleSaveOrders(patch: OrderSettingsPatch, done?: string) {
    setOrdersError(null);
    saveOrders.mutate(patch, {
      onSuccess: () => {
        toast.success(done ?? "Order prices saved.");
        setConfirmPolicy(null);
      },
      onError: (e) => {
        setOrdersError(friendlyOrderError(msg(e, "Could not save the order settings.")));
        setConfirmPolicy(null);
      },
    });
  }

  function handleSaveMcx(patch: FuturesSettingsPatch, done?: string) {
    setMcxError(null);
    saveMcx.mutate(patch, {
      onSuccess: () => {
        toast.success(done ?? "MCX settings saved.");
        setConfirmMcxOn(false);
      },
      onError: (e) => setMcxError(friendlyMcxError(msg(e, "Could not save the MCX settings."))),
    });
  }

  // Turning MCX ON lets MCX alerts trade → confirm; turning it off (safe) applies at once.
  function handleToggleMcx(next: boolean) {
    if (next) setConfirmMcxOn(true);
    else handleSaveMcx({ mcxEnabled: false }, "MCX trading switched off.");
  }

  function handleSaveEod(patch: SettingsPatchInput) {
    setEodError(null);
    saveSettings.mutate(patch, {
      onSuccess: () => toast.success("Day-end times saved."),
      onError: (e) => setEodError(friendlyEodError(msg(e, "Could not save the day-end times."))),
    });
  }

  // Global-paper: turning OFF goes LIVE everywhere → confirm. Turning ON (safe)
  // applies immediately.
  function handleToggleGlobalPaper(next: boolean) {
    if (next === false) {
      setConfirm({ kind: "globalPaper", next });
      return;
    }
    applyGlobalPaper(next);
  }

  function applyGlobalPaper(next: boolean) {
    saveSettings.mutate(
      { globalPaperMode: next },
      {
        onSuccess: () => {
          toast.success(
            next
              ? "Global paper mode ON — all orders simulated."
              : "Global paper mode OFF — LIVE armed.",
          );
          setConfirm(null);
        },
        onError: (e) => toast.error(msg(e, "Could not change global paper mode.")),
      },
    );
  }

  // Kill switch: ARMED (true) = trading allowed. Disarming (OFF) halts new
  // entries → confirm. Arming (safe re-enable) applies immediately.
  function handleToggleKillSwitch(next: boolean) {
    if (next === false) {
      setConfirm({ kind: "killSwitch", next });
      return;
    }
    applyKillSwitch(next);
  }

  function applyKillSwitch(armed: boolean) {
    toggleKill.mutate(
      { armed },
      {
        onSuccess: () => {
          toast.success(armed ? "Kill switch armed." : "Kill switch disarmed.");
          setConfirm(null);
        },
        onError: (e) => toast.error(msg(e, "Could not toggle the kill switch.")),
      },
    );
  }

  function onConfirm() {
    if (!confirm) return;
    if (confirm.kind === "globalPaper") applyGlobalPaper(confirm.next);
    else applyKillSwitch(confirm.next);
  }

  const confirmPending =
    confirm?.kind === "globalPaper" ? saveSettings.isPending : toggleKill.isPending;

  return (
    <div className="mx-auto max-w-6xl">
      {settings.data ? (
        <SettingsView
          settings={settings.data}
          savingRules={saveSettings.isPending}
          rulesError={rulesError}
          togglingPaper={saveSettings.isPending}
          togglingKill={toggleKill.isPending}
          onSaveRules={handleSaveRules}
          onToggleGlobalPaper={handleToggleGlobalPaper}
          onToggleKillSwitch={handleToggleKillSwitch}
        />
      ) : (
        <ScreenSkeleton rows={4} />
      )}

      {settings.data ? (
        <div className="mt-6 grid gap-6 lg:grid-cols-2">
          <DayEndCard
            times={{
              ...(settings.data.lastEntryTime ? { lastEntryTime: settings.data.lastEntryTime } : {}),
              ...(settings.data.squareOffTime ? { squareOffTime: settings.data.squareOffTime } : {}),
              ...(settings.data.futSquareOffTime ? { futSquareOffTime: settings.data.futSquareOffTime } : {}),
            }}
            {...(futures.data?.futLastEntry ? { futLastEntry: futures.data.futLastEntry } : {})}
            saving={saveSettings.isPending}
            error={eodError}
            onSave={handleSaveEod}
          />
          <OrderTypesCard
            data={orderSettings.data ?? null}
            saving={saveOrders.isPending}
            switching={saveOrders.isPending}
            error={ordersError}
            onSave={(p) => handleSaveOrders(p)}
            onSwitch={(to) => setConfirmPolicy(to)}
          />
          {futures.data ? (
            <McxSettingsCard
              settings={futures.data}
              overview={mcxOverview.data ?? null}
              maxDailyLoss={settings.data.maxDailyLoss}
              saving={saveMcx.isPending}
              toggling={saveMcx.isPending}
              error={mcxError}
              onSave={(p) => handleSaveMcx(p)}
              onToggleEnabled={handleToggleMcx}
            />
          ) : null}
        </div>
      ) : null}

      <ConfirmModal
        open={confirmPolicy !== null}
        title={confirmPolicy ? `Switch to ${ORDER_POLICY_LABELS[confirmPolicy].short}?` : "Switch order types?"}
        message={confirmPolicy ? switchMessage(confirmPolicy) : ""}
        confirmLabel="Switch"
        pending={saveOrders.isPending}
        onConfirm={() => {
          if (confirmPolicy) handleSaveOrders({ orderPolicy: confirmPolicy }, `Order types: ${ORDER_POLICY_LABELS[confirmPolicy].short}.`);
        }}
        onOpenChange={(open) => {
          if (!open) setConfirmPolicy(null);
        }}
      />

      <ConfirmModal
        open={confirmMcxOn}
        title="Turn MCX trading on?"
        message={
          <>
            MCX alerts will open trades, in the evening too (until the MCX square-off). Each MCX symbol trades on paper or live as set on Symbols.
            {mcxLive.length > 0 ? (
              <span className="mt-2 block font-medium text-foreground">{`Live with real money: ${mcxLive.join(", ")}.`}</span>
            ) : null}
          </>
        }
        confirmLabel="Turn MCX on"
        destructive
        pending={saveMcx.isPending}
        onConfirm={() => handleSaveMcx({ mcxEnabled: true }, "MCX trading switched on.")}
        onOpenChange={(open) => {
          if (!open) setConfirmMcxOn(false);
        }}
      />

      <ConfirmModal
        open={confirm !== null}
        title={
          confirm?.kind === "globalPaper"
            ? "Go LIVE globally?"
            : "Disarm the kill switch?"
        }
        message={
          confirm?.kind === "globalPaper"
            ? (
                <>
                  Turning global paper mode OFF arms LIVE trading. Any symbol not flagged paper will
                  route the next entry signal to your REAL broker account.
                  {liveShorts.length > 0 ? (
                    <span className="mt-2 block font-medium text-foreground">
                      {shortsLiveLine(liveShorts)}
                    </span>
                  ) : null}
                </>
              )
            : "Disarming the kill switch blocks all new entries until it is re-armed. Open positions are unaffected."
        }
        confirmLabel={confirm?.kind === "globalPaper" ? "Go live" : "Disarm"}
        destructive
        pending={confirmPending}
        onConfirm={onConfirm}
        onOpenChange={(open) => {
          if (!open) setConfirm(null);
        }}
      />
    </div>
  );
}
