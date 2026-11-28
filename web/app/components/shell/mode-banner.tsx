import { Badge } from "@/components/ui/badge";
import { cn } from "@/lib/utils";
import { useSettings } from "@/lib/queries";

/**
 * Global PAPER / LIVE mode banner (top bar). Presentational: takes the resolved
 * `mode`. Driven live by `LiveModeBanner` below (settings.globalPaperMode).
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

/**
 * Live top-bar mode banner: resolves the global mode from settings
 * (globalPaperMode). Defaults to the fail-safe "paper" state until settings load
 * so the shell never flashes a misleading "LIVE" badge.
 */
export function LiveModeBanner({ className }: { className?: string }) {
  const { data } = useSettings();
  const mode = data && data.globalPaperMode === false ? "live" : "paper";
  return <ModeBanner mode={mode} className={className} />;
}
