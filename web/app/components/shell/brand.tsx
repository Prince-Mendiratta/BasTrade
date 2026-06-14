import { CandlestickChart } from "lucide-react";
import { cn } from "@/lib/utils";

/** BasTrade wordmark with an icon glyph. Theme-aware via semantic tokens. */
export function Brand({ className }: { className?: string }) {
  return (
    <div className={cn("flex items-center gap-2.5", className)}>
      <span
        aria-hidden="true"
        className="flex size-9 items-center justify-center rounded-lg bg-primary text-primary-foreground shadow-sm"
      >
        <CandlestickChart className="size-5" />
      </span>
      <span className="flex flex-col leading-none">
        <span className="text-base font-bold tracking-tight">BasTrade</span>
        <span className="text-[11px] font-medium text-muted-foreground">
          Control&nbsp;Plane
        </span>
      </span>
    </div>
  );
}
