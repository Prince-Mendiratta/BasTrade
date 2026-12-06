// Settings (Simple-UX): one page, three parts.
//   • Trading — paper or live, taking new trades (the kill switch), the webhook secret, and the
//     TradingView alert helpers (the one strategy alert first; indicator alerts folded).
//   • Money & risk — the standing capital, futures margin budget, loss limits, position cap.
//   • Advanced (folded) — trading hours, day-end times, share order types, every futures value
//     (the old Futures page), MCX, and the alert-timing (latency) page.
// The dangerous directions ask first: going live, pausing trading, switching order types, MCX on.

import { useEffect, useState } from "react";
import { createFileRoute, Link, useRouterState } from "@tanstack/react-router";
import { Timer } from "lucide-react";
import { toast } from "sonner";
import { ConfirmModal } from "@/components/confirm-modal";
import { Disclosure } from "@/components/disclosure";
import { ScreenError, ScreenSkeleton } from "@/components/screen-state";
import { Button } from "@/components/ui/button";
import { useFuturesSettings, useMcxOverview, useOrderSettings, useSettings, useStatus, useSymbols } from "@/lib/queries";
import { OrderTypesCard } from "@/components/settings/order-types-card";
import { friendlyOrderError, ORDER_POLICY_LABELS, switchMessage } from "@/lib/order-types";
import type { EquityOrderPolicy } from "@/server/core-data";
import { DayEndCard, friendlyEodError } from "@/components/settings/day-end-card";
import { McxSettingsCard } from "@/components/settings/mcx-settings-card";
import { TradingSection } from "@/components/settings/trading-section";
import { MoneyRiskForm } from "@/components/settings/money-risk-form";
import { TradingWindowCard } from "@/components/settings/trading-window-card";
import { StrategyAlertPanel } from "@/components/settings/strategy-alert-panel";
import { WebhookPanel } from "@/components/setup/webhook-panel";
import { FuturesSettingsView, friendlyFuturesError } from "@/components/futures/futures-settings-view";
import { shortsLiveLine } from "@/components/symbols/mode-change-modal";
import { useSaveFuturesSettings, useSaveOrderSettings, useSaveSettings, useToggleKillSwitch } from "@/lib/mutations";
import { friendlyMcxError, isMcxKey } from "@/lib/mcx";
import type { FuturesSettingsPatch, OrderSettingsPatch, SettingsPatchInput } from "@/server/core-mutations";

export const Route = createFileRoute("/_authed/settings")({
  component: SettingsPage,
});

function msg(err: unknown, fallback: string): string {
  return err instanceof Error && err.message ? err.message : fallback;
}

/** The public webhook URL — same origin as the app (Caddy routes /webhook to the core). */
function webhookUrl(): string {
  if (typeof window !== "undefined") return `${window.location.origin}/webhook`;
  return "/webhook";
}

function SettingsPage() {
  const settings = useSettings();
  const status = useStatus();
  const hash = useRouterState({ select: (s) => s.location.hash });
  // M2 — going live globally must name the symbols that would short with real money.
  const symbols = useSymbols();
  const liveShorts = (symbols.data ?? []).filter((s) => !s.paperMode && s.allowShort && s.product === "MIS").map((s) => s.symbol);
  const tradesFutures = (symbols.data ?? []).some((s) => s.enabled && s.kind === "FUT" && !isMcxKey(s.symbol));

  const saveSettings = useSaveSettings();
  const toggleKill = useToggleKillSwitch();
  const futures = useFuturesSettings();
  const saveFutures = useSaveFuturesSettings();
  const mcxOverview = useMcxOverview();
  const orderSettings = useOrderSettings();
  const saveOrders = useSaveOrderSettings();

  const [secretError, setSecretError] = useState<string | null>(null);
  const [moneyError, setMoneyError] = useState<string | null>(null);
  const [moneySaving, setMoneySaving] = useState(false);
  const [eodError, setEodError] = useState<string | null>(null);
  const [futError, setFutError] = useState<string | null>(null);
  const [mcxError, setMcxError] = useState<string | null>(null);
  const [ordersError, setOrdersError] = useState<string | null>(null);
  const [confirmMcxOn, setConfirmMcxOn] = useState(false);
  const [confirmPolicy, setConfirmPolicy] = useState<EquityOrderPolicy | null>(null);
  // Only the dangerous DIRECTION is confirmed (live; trading paused).
  const [confirm, setConfirm] = useState<{ kind: "live" } | { kind: "pause" } | null>(null);

  const mcxLive = (symbols.data ?? []).filter((s) => isMcxKey(s.symbol) && s.enabled && !s.paperMode).map((s) => s.symbol);

  // A link to a part of the page (/settings#money, #advanced): scroll to it once the page has rendered.
  const loaded = settings.data !== undefined;
  useEffect(() => {
    if (!loaded || !hash) return;
    // After the router's own scroll handling on navigation (it would scroll back to the top).
    const t = setTimeout(() => document.getElementById(hash)?.scrollIntoView({ block: "start" }), 100);
    return () => clearTimeout(t);
  }, [loaded, hash]);

  if (settings.isError) return <ScreenError error={settings.error} onRetry={() => settings.refetch()} />;
  if (!settings.data) return <ScreenSkeleton rows={4} />;
  const current = settings.data;

  function saveSettingsPatch(patch: SettingsPatchInput, done: string, onError: (m: string) => void) {
    saveSettings.mutate(patch, {
      onSuccess: () => toast.success(done),
      onError: (e) => onError(msg(e, "Could not save.")),
    });
  }

  function applyPaper(paper: boolean) {
    saveSettings.mutate(
      { globalPaperMode: paper },
      {
        onSuccess: () => {
          toast.success(paper ? "Paper: every order is simulated." : "Live: real orders are on.");
          setConfirm(null);
        },
        onError: (e) => {
          const m = msg(e, "Could not change paper / live.");
          toast.error(m === "live_exposure" ? "A live position or order is still open. Close it first." : m);
          setConfirm(null);
        },
      },
    );
  }

  function applyTradingOn(on: boolean) {
    toggleKill.mutate(
      { armed: on },
      {
        onSuccess: () => {
          toast.success(on ? "Trading is on." : "Trading is paused.");
          setConfirm(null);
        },
        onError: (e) => toast.error(msg(e, "Could not change it.")),
      },
    );
  }

  async function handleSaveMoney(patch: { settings: SettingsPatchInput; futures: FuturesSettingsPatch }) {
    setMoneyError(null);
    setMoneySaving(true);
    try {
      if (Object.keys(patch.settings).length > 0) await saveSettings.mutateAsync(patch.settings);
      if (Object.keys(patch.futures).length > 0) await saveFutures.mutateAsync(patch.futures);
      toast.success("Money & risk saved.");
    } catch (e) {
      setMoneyError(friendlyFuturesError(msg(e, "Could not save.")));
    } finally {
      setMoneySaving(false);
    }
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

  function handleSaveFutures(patch: FuturesSettingsPatch, done: string, onError: (m: string) => void) {
    saveFutures.mutate(patch, {
      onSuccess: () => {
        toast.success(done);
        setConfirmMcxOn(false);
      },
      onError: (e) => onError(msg(e, "Could not save.")),
    });
  }

  const confirmPending = confirm?.kind === "live" ? saveSettings.isPending : toggleKill.isPending;

  return (
    <div className="mx-auto flex max-w-5xl flex-col gap-6">
      <section id="trading" aria-label="Trading" className="scroll-mt-20">
        <TradingSection
          settings={current}
          webhookUrl={webhookUrl()}
          switchingMode={saveSettings.isPending}
          togglingKill={toggleKill.isPending}
          savingSecret={saveSettings.isPending}
          secretError={secretError}
          onSetPaper={(paper) => (paper ? applyPaper(true) : setConfirm({ kind: "live" }))}
          onSetTradingOn={(on) => (on ? applyTradingOn(true) : setConfirm({ kind: "pause" }))}
          onSaveSecret={(secret) => {
            setSecretError(null);
            saveSettingsPatch({ webhookSecret: secret }, "Webhook secret saved. Update it in your TradingView alerts.", setSecretError);
          }}
        />
      </section>

      <section id="money" aria-label="Money and risk" className="scroll-mt-20">
        {futures.data ? (
          <MoneyRiskForm
            settings={current}
            futures={futures.data}
            futMarginBudgetInForce={status.data?.futMarginBudget ?? futures.data.futMarginBudgetStanding ?? null}
            tradesFutures={tradesFutures}
            saving={moneySaving}
            error={moneyError}
            onSave={(p) => void handleSaveMoney(p)}
          />
        ) : (
          <ScreenSkeleton rows={2} />
        )}
      </section>

      <section id="alerts" aria-label="TradingView alerts" className="flex scroll-mt-20 flex-col gap-3">
        <Disclosure title="One strategy alert (recommended for NIFTY)" hint="copy the webhook URL, the message and the four commands">
          <StrategyAlertPanel webhookUrl={webhookUrl()} bare />
        </Disclosure>
        <Disclosure title="Indicator alerts" hint="one alert per signal (KK v9, Anjana Reversal, others)">
          <WebhookPanel webhookUrl={webhookUrl()} webhookSecretSet={current.webhookSecretSet} />
        </Disclosure>
      </section>

      <section id="advanced" aria-label="Advanced" className="scroll-mt-20">
        <Disclosure title="Advanced" hint="hours, day-end, order prices, futures details, MCX, alert timing" defaultOpen={hash === "advanced"}>
          <div className="grid gap-6 lg:grid-cols-2">
            <TradingWindowCard
              start={current.tradingStart}
              end={current.tradingEnd}
              saving={saveSettings.isPending}
              onSave={(p) => saveSettingsPatch(p, "Trading hours saved.", (m) => toast.error(m))}
            />
            <DayEndCard
              times={{
                ...(current.lastEntryTime ? { lastEntryTime: current.lastEntryTime } : {}),
                ...(current.squareOffTime ? { squareOffTime: current.squareOffTime } : {}),
                ...(current.futSquareOffTime ? { futSquareOffTime: current.futSquareOffTime } : {}),
              }}
              {...(futures.data?.futLastEntry ? { futLastEntry: futures.data.futLastEntry } : {})}
              saving={saveSettings.isPending}
              error={eodError}
              onSave={(p) => {
                setEodError(null);
                saveSettings.mutate(p, {
                  onSuccess: () => toast.success("Day-end times saved."),
                  onError: (e) => setEodError(friendlyEodError(msg(e, "Could not save the day-end times."))),
                });
              }}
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
                maxDailyLoss={current.maxDailyLoss}
                saving={saveFutures.isPending}
                toggling={saveFutures.isPending}
                error={mcxError}
                onSave={(p) => {
                  setMcxError(null);
                  handleSaveFutures(p, "MCX settings saved.", (m) => setMcxError(friendlyMcxError(m)));
                }}
                onToggleEnabled={(next) => {
                  if (next) setConfirmMcxOn(true);
                  else handleSaveFutures({ mcxEnabled: false }, "MCX trading switched off.", (m) => setMcxError(friendlyMcxError(m)));
                }}
              />
            ) : null}
          </div>

          {futures.data ? (
            <section aria-labelledby="futures-h" className="flex flex-col gap-3">
              <h3 id="futures-h" className="text-base font-semibold">
                Futures details
              </h3>
              <FuturesSettingsView
                settings={futures.data}
                futMarginBudget={status.data?.futMarginBudget ?? null}
                maxDailyLoss={current.maxDailyLoss}
                saving={saveFutures.isPending}
                error={futError}
                onSave={(p) => {
                  setFutError(null);
                  handleSaveFutures(p, "Futures settings saved.", (m) => setFutError(friendlyFuturesError(m)));
                }}
              />
            </section>
          ) : null}

          <div className="flex flex-wrap items-center justify-between gap-3 rounded-xl border border-border/60 px-4 py-3">
            <span className="text-sm">
              <span className="font-medium">Alert timing</span>
              <span className="text-muted-foreground"> · how long each alert took, step by step</span>
            </span>
            <Button variant="outline" size="sm" asChild>
              <Link to="/latency">
                <Timer data-icon="inline-start" />
                Open alert timing
              </Link>
            </Button>
          </div>
        </Disclosure>
      </section>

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
            {mcxLive.length > 0 ? <span className="mt-2 block font-medium text-foreground">{`Live with real money: ${mcxLive.join(", ")}.`}</span> : null}
          </>
        }
        confirmLabel="Turn MCX on"
        destructive
        pending={saveFutures.isPending}
        onConfirm={() => handleSaveFutures({ mcxEnabled: true }, "MCX trading switched on.", (m) => setMcxError(friendlyMcxError(m)))}
        onOpenChange={(open) => {
          if (!open) setConfirmMcxOn(false);
        }}
      />

      <ConfirmModal
        open={confirm !== null}
        title={confirm?.kind === "live" ? "Trade with real money?" : "Pause new trades?"}
        message={
          confirm?.kind === "live" ? (
            <>
              Every symbol not set to paper will send its next alert to your REAL Angel One account.
              {liveShorts.length > 0 ? <span className="mt-2 block font-medium text-foreground">{shortsLiveLine(liveShorts)}</span> : null}
            </>
          ) : (
            "Every new trade is blocked until you turn trading back on. Open positions keep their stop-loss and exits."
          )
        }
        confirmLabel={confirm?.kind === "live" ? "Go live" : "Pause trading"}
        destructive
        pending={confirmPending}
        onConfirm={() => {
          if (confirm?.kind === "live") applyPaper(false);
          else applyTradingOn(false);
        }}
        onOpenChange={(open) => {
          if (!open) setConfirm(null);
        }}
      />
    </div>
  );
}
