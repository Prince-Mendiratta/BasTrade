// A core reason code in the trader's words (Wave 2 F6): the label, what to do, and the raw code in
// small type so it can still be quoted to Prince. One source: lib/trader-labels.ts.

import { describeReason } from "@/lib/trader-labels";
import { cn } from "@/lib/utils";

export function ReasonText({ reason, showAction = true }: { reason: string | null | undefined; showAction?: boolean }) {
  if (!reason) return <span className="text-muted-foreground">—</span>;
  const info = describeReason(reason);
  if (!info) return <span className="font-mono text-xs text-muted-foreground">{reason}</span>;
  return (
    <div className="flex min-w-0 flex-col gap-0.5">
      <span
        className={cn(
          "text-sm font-medium",
          info.tone === "urgent" && "text-loss",
          info.tone === "warn" && "text-foreground",
        )}
      >
        {info.label}
      </span>
      {showAction && info.action ? (
        <span className="text-xs whitespace-normal text-muted-foreground">{info.action}</span>
      ) : null}
      <span className="font-mono text-[11px] text-muted-foreground/80">{reason}</span>
    </div>
  );
}
