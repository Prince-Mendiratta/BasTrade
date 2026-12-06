import { useState } from "react";
import { createFileRoute } from "@tanstack/react-router";
import { toast } from "sonner";
import { SymbolsTable } from "@/components/symbols/symbols-table";
import { SymbolEditDialog } from "@/components/symbols/symbol-edit-dialog";
import { ModeChangeModal } from "@/components/symbols/mode-change-modal";
import { ConfirmModal } from "@/components/confirm-modal";
import { ScreenError, TableSkeleton } from "@/components/screen-state";
import { useSymbols } from "@/lib/queries";
import { symbolDisplay } from "@/lib/mcx";
import {
  useToggleSymbolEnabled,
  useSaveSymbol,
  useChangeSymbolMode,
  useChangeSymbolSides,
} from "@/lib/mutations";
import type { CoreSymbol } from "@/server/core-data";
import type { SymbolConfigInput } from "@/server/core-mutations";
import { Plus } from "lucide-react";
import { Button } from "@/components/ui/button";
import { Spinner } from "@/components/ui/spinner";
import { NIFTY_FUTURES_PRESET, NIFTY_PRESET_SYMBOL } from "@/lib/symbol-presets";

export const Route = createFileRoute("/_authed/symbols")({
  component: SymbolsPage,
});

/** The core's 400 when short is on and the product is (or would become) CNC. */
const SHORT_NEEDS_MIS_RE = /allowShort requires product MIS/i;

/** Short is on AND possible (MIS) — the symbol can open real shorts once live. */
function shortsEffective(s: CoreSymbol | undefined): boolean {
  return s !== undefined && s.allowShort && s.product === "MIS";
}

/**
 * Turn any thrown mutation error into the message the operator should see. Mapped on the MESSAGE:
 * a CoreClientError's class does not survive the server-function boundary, its message does (the
 * core client puts the core's `error`, else its `reason`, in it).
 */
export function errorMessage(
  err: unknown,
  fallback: string,
  context: "edit" | "sides" | "other" = "other",
  symbol?: string,
): string {
  const raw = err instanceof Error ? err.message : typeof err === "string" ? err : "";
  if (!raw) return fallback;
  if (SHORT_NEEDS_MIS_RE.test(raw)) {
    return context === "edit"
      ? "Turn Short off first — shorts are intraday (MIS) only."
      : "Shorts are intraday (MIS) only — change this symbol's product to MIS first.";
  }
  // The core's open-position mode-flip block (409 { reason: "open_position" }).
  if (raw === "open_position") return "Open position exists — close it first.";
  if (raw === "unresolved_order") return "An order for this symbol is still being checked with Angel. Try again in a minute.";
  if (raw === "symbol_exists") return `${symbol ?? "This symbol"} already exists. Use Edit.`;
  return friendlySymbolError(raw);
}

/** The core's futures validation messages, in the trader's words (the raw text otherwise). */
export function friendlySymbolError(raw: string): string {
  // MCX M8 — the core's MCX symbol rules.
  const taken = /^mcx_underlying_taken: (\S+) already trades (\S+)/.exec(raw);
  if (taken) return `${symbolDisplay(taken[1]!).label} already trades ${taken[2]}. Only one MCX symbol per commodity can be on: switch ${symbolDisplay(taken[1]!).label} off first.`;
  if (/is not an MCX TradingView ticker we trade/.test(raw)) return "That is not an MCX ticker we trade. Use the ticker from your TradingView chart, e.g. CRUDEOIL1! or GOLDM1!.";
  if (/is an MCX commodity: key the symbol MCX:/.test(raw)) return "That is an MCX commodity: add it as a Commodity future (MCX).";
  if (/bandRef spot is not available on MCX/.test(raw)) return "A commodity has no spot price: choose the chart's contract or the traded contract.";
  if (/is an MCX commodity future: it needs kind FUT/.test(raw)) return "An MCX symbol must be a commodity future.";
  if (/bandRef is required/i.test(raw)) return "Choose which price your TradingView chart shows (band reference). It is required for futures.";
  if (/carry-forward|NRML/i.test(raw)) return "Carry-forward (NRML) futures are not available yet. Use intraday (MIS).";
  if (/lots must be/i.test(raw)) return "Lots must be a whole number from 1 to 100.";
  if (/underlying required/i.test(raw)) return "Choose the index this future is on.";
  if (/(slPoints|targetPoints) must be/i.test(raw)) return "Enter the stop-loss and target in index points (more than 0).";
  if (/rollDaysBeforeExpiry/i.test(raw)) return "The roll days must be a whole number from 0 to 20.";
  return raw;
}

function SymbolsPage() {
  const symbols = useSymbols();

  const toggle = useToggleSymbolEnabled();
  const save = useSaveSymbol();
  const changeMode = useChangeSymbolMode();
  const changeSides = useChangeSymbolSides();

  // Turning shorts ON for a LIVE symbol asks first (real money, new behaviour).
  const [confirmShort, setConfirmShort] = useState<string | null>(null);

  // Edit-dialog state: a symbol = edit it; "new" = add one (F6); null = closed.
  const [editing, setEditing] = useState<CoreSymbol | "new" | null>(null);
  const [editError, setEditError] = useState<string | null>(null);

  // Mode-confirm modal state.
  const [pendingMode, setPendingMode] = useState<{
    symbol: string;
    mode: "paper" | "live";
  } | null>(null);
  const [modeError, setModeError] = useState<string | null>(null);

  if (symbols.isError) {
    return <ScreenError error={symbols.error} onRetry={() => symbols.refetch()} />;
  }

  function handleToggle(symbol: string, enabled: boolean) {
    toggle.mutate(
      { symbol, enabled },
      {
        onSuccess: () =>
          toast.success(`${symbol} ${enabled ? "enabled" : "disabled"}.`),
        onError: (e) => toast.error(errorMessage(e, "Could not update the symbol.")),
      },
    );
  }

  function saveSides(symbol: string, sides: { allowLong?: boolean; allowShort?: boolean }) {
    const [which, on] =
      sides.allowShort !== undefined
        ? (["short", sides.allowShort] as const)
        : (["long", sides.allowLong === true] as const);
    changeSides.mutate(
      { symbol, ...sides },
      {
        onSuccess: () => {
          toast.success(`${symbol}: ${which} entries ${on ? "on" : "off"}.`);
          setConfirmShort(null);
        },
        onError: (e) => {
          toast.error(errorMessage(e, "Could not change the sides.", "sides"));
          setConfirmShort(null);
        },
      },
    );
  }

  function handleChangeSides(
    symbol: CoreSymbol,
    sides: { allowLong?: boolean; allowShort?: boolean },
  ) {
    if (sides.allowShort === true && !symbol.paperMode) {
      setConfirmShort(symbol.symbol);
      return;
    }
    saveSides(symbol.symbol, sides);
  }

  function handleEdit(symbol: CoreSymbol) {
    setEditError(null);
    setEditing(symbol);
  }

  function handleSaveEdit(cfg: SymbolConfigInput, sides?: { allowLong?: boolean; allowShort?: boolean }) {
    setEditError(null);
    const creating = editing === "new";
    const edited = editing === "new" ? undefined : editing;
    // F6 review — Add never overwrites: the core 409s (symbol_exists) when the symbol exists.
    save.mutate(creating ? { ...cfg, create: true } : cfg, {
      onSuccess: (res) => {
        // Worded from what the core says it did (created / updated, and the lane it kept).
        const verb = res?.created === undefined ? (creating ? "added" : "updated") : res.created ? "added" : "updated";
        const lane = res?.mode ? ` (${res.mode === "live" ? "LIVE" : "paper"})` : "";
        toast.success(`${res?.symbol ?? cfg.symbol} ${verb}${lane}.`);
        setEditing(null);
        // Simple-UX — an edit's changed side switches go through the audited sides route (a live short asks first).
        if (edited && sides) handleChangeSides(edited, sides);
      },
      onError: (e) => setEditError(errorMessage(e, "Could not save the symbol.", "edit", cfg.symbol)),
    });
  }

  // Simple-UX — one click: NIFTY1! as the one-strategy-alert setup (paper; long + short; 100-point stop).
  function handleAddNiftyPreset() {
    save.mutate(NIFTY_FUTURES_PRESET, {
      onSuccess: () => toast.success("NIFTY futures added (paper): one strategy alert, long and short, 100-point safety stop."),
      onError: (e) => toast.error(errorMessage(e, "Could not add NIFTY futures.", "edit", NIFTY_PRESET_SYMBOL)),
    });
  }

  function handleRequestMode(symbol: string, targetMode: "paper" | "live") {
    setModeError(null);
    setPendingMode({ symbol, mode: targetMode });
  }

  function handleConfirmMode() {
    if (!pendingMode) return;
    setModeError(null);
    changeMode.mutate(pendingMode, {
      onSuccess: () => {
        toast.success(
          `${pendingMode.symbol} is now ${pendingMode.mode.toUpperCase()}.`,
        );
        setPendingMode(null);
      },
      // Keep the modal open and show the core's reason (e.g. open-position block).
      onError: (e) => setModeError(errorMessage(e, "Could not change the mode.")),
    });
  }

  const hasNifty = (symbols.data ?? []).some((x) => x.symbol.toUpperCase() === NIFTY_PRESET_SYMBOL);
  return (
    <div className="mx-auto flex max-w-6xl flex-col gap-6">
      {symbols.data && !hasNifty ? (
        <section aria-label="Quick add" className="flex flex-col gap-3 rounded-2xl border border-primary/30 bg-primary/5 p-5 sm:flex-row sm:items-center sm:justify-between">
          <div className="flex flex-col gap-1">
            <p className="font-semibold">Trading NIFTY futures?</p>
            <p className="text-sm text-muted-foreground">
              Adds NIFTY1! ready for the one strategy alert: paper, 1 lot, long and short, a 100-point safety stop at the broker, no target.
            </p>
          </div>
          <Button onClick={handleAddNiftyPreset} disabled={save.isPending} className="shrink-0">
            {save.isPending ? <Spinner data-icon="inline-start" /> : <Plus data-icon="inline-start" />}
            Add NIFTY futures
          </Button>
        </section>
      ) : null}
      {symbols.data ? (
        <SymbolsTable
          symbols={symbols.data}
          onToggleEnabled={handleToggle}
          onEdit={handleEdit}
          onAdd={() => {
            setEditError(null);
            setEditing("new");
          }}
          onChangeMode={handleRequestMode}
          onChangeSides={handleChangeSides}
          busySymbol={
            toggle.isPending
              ? toggle.variables?.symbol
              : changeSides.isPending
                ? changeSides.variables?.symbol
                : null
          }
        />
      ) : (
        <TableSkeleton rows={5} />
      )}

      {editing ? (
        <SymbolEditDialog
          open={editing !== null}
          symbol={editing === "new" ? null : editing}
          existingSymbols={(symbols.data ?? []).map((x) => x.symbol)}
          pending={save.isPending}
          error={editError}
          onSubmit={handleSaveEdit}
          onOpenChange={(open) => {
            if (!open) {
              setEditing(null);
              setEditError(null);
            }
          }}
        />
      ) : null}

      {confirmShort ? (
        <ConfirmModal
          open
          title={`Allow shorts on ${confirmShort}?`}
          message={
            <>
              {confirmShort} trades real money. From the next alert, a SELL signal will open a
              short (intraday only — bought back by the square-off). Its stop-loss sits above the
              entry and its target below.
            </>
          }
          confirmLabel="Allow shorts"
          pending={changeSides.isPending}
          onConfirm={() => saveSides(confirmShort, { allowShort: true })}
          onOpenChange={(open) => {
            if (!open) setConfirmShort(null);
          }}
        />
      ) : null}

      {pendingMode ? (
        <ModeChangeModal
          open={pendingMode !== null}
          symbol={pendingMode.symbol}
          targetMode={pendingMode.mode}
          shortsOn={shortsEffective(symbols.data?.find((x) => x.symbol === pendingMode.symbol))}
          pending={changeMode.isPending}
          error={modeError}
          onConfirm={handleConfirmMode}
          onOpenChange={(open) => {
            if (!open) {
              setPendingMode(null);
              setModeError(null);
            }
          }}
        />
      ) : null}
    </div>
  );
}
