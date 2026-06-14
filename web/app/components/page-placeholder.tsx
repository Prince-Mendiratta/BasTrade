import type { LucideIcon } from "lucide-react";
import { cn } from "@/lib/utils";

/**
 * Lightweight placeholder card for Batch 1 routes. Real screens (data tables,
 * charts, forms) replace these in later batches. Kept on-style and theme-aware
 * so the shell looks complete in both modes.
 */
export function PagePlaceholder({
  title,
  description,
  icon: Icon,
  className,
}: {
  title: string;
  description: string;
  icon: LucideIcon;
  className?: string;
}) {
  return (
    <div className={cn("mx-auto max-w-3xl", className)}>
      <div className="flex flex-col items-start gap-4 rounded-2xl border border-border bg-card p-8 text-card-foreground shadow-sm">
        <span className="flex size-12 items-center justify-center rounded-xl bg-primary/10 text-primary">
          <Icon className="size-6" aria-hidden="true" />
        </span>
        <div className="flex flex-col gap-1.5">
          <h2 className="text-xl font-semibold tracking-tight">{title}</h2>
          <p className="text-sm leading-relaxed text-muted-foreground">
            {description}
          </p>
        </div>
        <span className="rounded-full border border-border bg-muted px-2.5 py-0.5 text-xs font-medium text-muted-foreground">
          Wiring lands in a later batch
        </span>
      </div>
    </div>
  );
}
