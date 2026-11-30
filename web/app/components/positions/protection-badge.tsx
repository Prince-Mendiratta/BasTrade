// The protection badge of an open position (Wave 2 F6): is the stop working, is the watchdog
// re-pricing a jumped stop, is an exit in flight, or must the trader act by hand. The core decides
// the state (src/server/futuresView.ts protectionOf); this only words and colours it. The word
// always carries the meaning — colour only reinforces it.

import { ShieldAlert, ShieldCheck, Hourglass, Loader, Hand } from "lucide-react";
import type { CoreProtection } from "@/server/core-data";
import { Badge } from "@/components/ui/badge";
import { PROTECTION_LABELS, PROTECTION_REASONS, protectionIsUrgent } from "@/lib/futures";
import { cn } from "@/lib/utils";

const ICONS = {
  stop_working: ShieldCheck,
  entry_working: Hourglass,
  gap_repricing: Loader,
  exit_in_flight: Loader,
  unprotected: ShieldAlert,
  act_by_hand: Hand,
} as const;

export function ProtectionBadge({
  protection,
  id,
  nowMs = Date.now(),
  openedAt = null,
}: {
  protection: CoreProtection | null;
  id?: string;
  nowMs?: number;
  /** The `since` backstop (a paper row never has naked_since). */
  openedAt?: string | null;
}) {
  if (!protection) return <span className="text-muted-foreground">—</span>;
  const base = PROTECTION_LABELS[protection.state];
  // A stop being put back is normal for a moment: amber until it lasts past ~30 s.
  const info =
    protection.state === "unprotected" && !protectionIsUrgent(protection, nowMs, openedAt)
      ? { ...base, label: "Putting the stop back", tone: "warn" as const }
      : base;
  const Icon = ICONS[protection.state];
  const why = PROTECTION_REASONS[protection.reason];
  const detail =
    protection.state === "gap_repricing" && protection.stopReprices > 0
      ? `${info.help} Moved ${protection.stopReprices} time${protection.stopReprices === 1 ? "" : "s"} so far.`
      : protection.state === "act_by_hand"
        ? // The page banner carries what to do; the row says why.
          (why ?? info.help)
        : why && protection.state === "exit_in_flight"
          ? why
          : info.help;
  return (
    <div className="flex max-w-52 flex-col gap-1">
      <Badge
        variant="outline"
        aria-describedby={id ? `${id}-why` : undefined}
        className={cn(
          "w-fit gap-1 font-medium",
          info.tone === "ok" && "border-profit/40 text-profit",
          info.tone === "info" && "text-muted-foreground",
          info.tone === "warn" && "border-transparent bg-warning text-warning-foreground",
          info.tone === "urgent" && "border-transparent bg-loss text-white",
        )}
      >
        <Icon className="size-3" aria-hidden="true" />
        {info.label}
      </Badge>
      {protection.state !== "stop_working" ? (
        <span id={id ? `${id}-why` : undefined} className="text-xs leading-snug whitespace-normal text-muted-foreground">
          {detail}
        </span>
      ) : null}
    </div>
  );
}
