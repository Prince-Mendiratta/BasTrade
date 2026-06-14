import { Badge } from "@/components/ui/badge";
import { cn } from "@/lib/utils";

/**
 * Placeholder for the global PAPER / LIVE mode banner. Real wiring lands in a
 * later batch (driven by GET /api/status -> settings.globalPaperMode). For now
 * it renders the neutral "paper" state so the shell composition is complete.
 */
export function ModeBanner({
  mode = "paper",
  className,
}: {
  mode?: "paper" | "live";
  className?: string;
}) {
  const isLive = mode === "live";
  return (
    <Badge
      role="status"
      aria-label={`Trading mode: ${isLive ? "live" : "paper"}`}
      className={cn(
        "gap-1.5 rounded-full px-3 py-1 text-xs font-semibold tabular-nums",
        isLive
          ? "bg-loss/15 text-loss border-loss/30"
          : "bg-profit/15 text-profit border-profit/30",
        className,
      )}
    >
      <span
        aria-hidden="true"
        className={cn(
          "size-2 rounded-full",
          isLive ? "bg-loss" : "bg-profit",
        )}
      />
      {isLive ? "LIVE" : "PAPER"}
    </Badge>
  );
}
