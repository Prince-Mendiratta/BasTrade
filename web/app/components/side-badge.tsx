// Long / Short chip for positions and report rows. Deliberately NEUTRAL colours:
// red/green are reserved for P&L, and a short is not a loss. The arrow icon plus
// the word carry the meaning (never colour alone).

import { ArrowDownRight, ArrowUpRight } from "lucide-react";
import type { PositionSide } from "@/server/core-data";
import { Badge } from "@/components/ui/badge";

export function sideLabel(side: PositionSide): "Long" | "Short" {
  return side === "SHORT" ? "Short" : "Long";
}

export function SideBadge({ side }: { side: PositionSide }) {
  const isShort = side === "SHORT";
  const Icon = isShort ? ArrowDownRight : ArrowUpRight;
  return (
    <Badge variant={isShort ? "outline" : "secondary"} className="gap-1 font-medium">
      <Icon aria-hidden="true" />
      {sideLabel(side)}
    </Badge>
  );
}
