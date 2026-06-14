import { Link } from "@tanstack/react-router";
import { cn } from "@/lib/utils";
import { NAV_ITEMS } from "./nav-items";

/**
 * Primary navigation list. Each item is a router Link; TanStack Router applies
 * `data-status="active"` and `aria-current="page"` to the active link, which we
 * style for the highlight. Used inside both the desktop floating sidebar and
 * the mobile overlay.
 */
export function SidebarNav({
  onNavigate,
  className,
}: {
  onNavigate?: () => void;
  className?: string;
}) {
  return (
    <nav aria-label="Primary" className={cn("flex flex-col gap-1", className)}>
      {NAV_ITEMS.map(({ label, to, icon: Icon, exact }) => (
        <Link
          key={to}
          to={to}
          activeOptions={{ exact: exact ?? false }}
          onClick={onNavigate}
          className={cn(
            "group flex items-center gap-3 rounded-lg px-3 py-2 text-sm font-medium",
            "text-sidebar-foreground/75 transition-colors duration-150",
            "hover:bg-sidebar-accent hover:text-sidebar-accent-foreground",
            "focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-sidebar-ring",
            "data-[status=active]:bg-sidebar-primary data-[status=active]:text-sidebar-primary-foreground",
            "data-[status=active]:shadow-sm data-[status=active]:font-semibold",
          )}
        >
          <Icon
            aria-hidden="true"
            className="size-4.5 shrink-0 opacity-90 transition-transform duration-150 group-hover:scale-110"
          />
          <span>{label}</span>
        </Link>
      ))}
    </nav>
  );
}
