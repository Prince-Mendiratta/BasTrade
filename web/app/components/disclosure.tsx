// A folded section (native <details>): a visible title + one-line hint, the body on demand.
// Simple-UX: the advanced knobs live behind one of these.

import type { ReactNode } from "react";
import { ChevronRight } from "lucide-react";
import { cn } from "@/lib/utils";

export function Disclosure({
  id,
  title,
  hint,
  defaultOpen = false,
  children,
  className,
}: {
  id?: string;
  title: string;
  hint?: string;
  defaultOpen?: boolean;
  children: ReactNode;
  className?: string;
}) {
  return (
    <details id={id} open={defaultOpen} className={cn("group rounded-2xl border border-border/60 bg-card", className)}>
      <summary className="flex cursor-pointer list-none items-center gap-2 rounded-2xl px-5 py-4 select-none focus-visible:ring-2 focus-visible:ring-ring focus-visible:outline-none [&::-webkit-details-marker]:hidden">
        <ChevronRight aria-hidden="true" className="size-4 shrink-0 text-muted-foreground transition-transform duration-150 group-open:rotate-90" />
        <span className="text-sm font-semibold">{title}</span>
        {hint ? <span className="truncate text-sm text-muted-foreground">· {hint}</span> : null}
      </summary>
      <div className="flex flex-col gap-6 px-5 pt-1 pb-5">{children}</div>
    </details>
  );
}
