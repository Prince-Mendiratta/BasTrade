// The alert's result as a chip. Placed = green (the order went out); a skip is
// neutral (the rules did their job); a refused request is amber; an error red.
// The word always carries the meaning — colour only reinforces it.

import type { OutcomeView } from "@/lib/latency";
import { Badge } from "@/components/ui/badge";
import { cn } from "@/lib/utils";

export function OutcomeBadge({ outcome }: { outcome: OutcomeView }) {
  return (
    <Badge
      variant="outline"
      className={cn(
        "font-medium",
        outcome.tone === "placed" && "border-profit/40 text-profit",
        outcome.tone === "skipped" && "border-border bg-secondary text-secondary-foreground",
        outcome.tone === "rejected" && "border-transparent bg-warning text-warning-foreground",
        outcome.tone === "error" && "border-loss/40 text-loss",
        outcome.tone === "pending" && "text-muted-foreground",
      )}
    >
      {outcome.label}
    </Badge>
  );
}
