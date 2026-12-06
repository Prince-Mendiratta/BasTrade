import { useState } from "react";
import { useRouterState } from "@tanstack/react-router";
import { Menu } from "lucide-react";
import {
  Sheet,
  SheetContent,
  SheetDescription,
  SheetHeader,
  SheetTitle,
  SheetTrigger,
} from "@/components/ui/sheet";
import { Button } from "@/components/ui/button";
import { Brand } from "./brand";
import { SidebarNav } from "./sidebar-nav";
import { LiveModeBanner } from "./mode-banner";
import { ThemeToggle } from "./theme-toggle";
import { AccountMenu } from "./account-menu";
import { EXTRA_TITLES, NAV_ITEMS } from "./nav-items";

/** Resolve the page title from the longest matching nav route. */
function usePageTitle(): string {
  const pathname = useRouterState({ select: (s) => s.location.pathname });
  const extra = EXTRA_TITLES[pathname];
  if (extra) return extra;
  let title = "Today";
  let bestLen = -1;
  for (const item of NAV_ITEMS) {
    const matches = item.exact
      ? pathname === item.to
      : pathname === item.to || pathname.startsWith(`${item.to}/`);
    if (matches && item.to.length > bestLen) {
      title = item.label;
      bestLen = item.to.length;
    }
  }
  return title;
}

/**
 * Floating-sidebar application shell.
 * - Desktop (>=lg): a detached, rounded, elevated sidebar card pinned to the
 *   left, with a top bar and a scrollable main content area.
 * - Mobile: the sidebar collapses into a Sheet overlay opened from the top bar.
 */
export function AppShell({
  children,
  operatorEmail,
}: {
  children: React.ReactNode;
  operatorEmail?: string;
}) {
  const [mobileOpen, setMobileOpen] = useState(false);
  const pageTitle = usePageTitle();

  return (
    <div className="flex min-h-dvh bg-background text-foreground">
      {/* Desktop floating sidebar */}
      <aside className="fixed inset-y-0 left-0 z-30 hidden w-64 p-3 lg:block">
        <div className="flex h-full flex-col gap-4 rounded-2xl border border-sidebar-border bg-sidebar p-4 shadow-lg shadow-black/5 ring-1 ring-black/[0.02]">
          <Brand className="px-1 py-1" />
          <SidebarNav className="mt-1 flex-1" />
          <div className="rounded-lg bg-sidebar-accent/60 px-3 py-2 text-[11px] leading-relaxed text-muted-foreground">
            TradingView alerts → Angel One orders.
          </div>
        </div>
      </aside>

      {/* Main column */}
      <div className="flex min-w-0 flex-1 flex-col lg:pl-64">
        <header className="sticky top-0 z-20 flex h-16 items-center gap-3 border-b border-border/60 bg-background/80 px-4 backdrop-blur-md lg:px-8">
          {/* Mobile nav trigger */}
          <Sheet open={mobileOpen} onOpenChange={setMobileOpen}>
            <SheetTrigger asChild>
              <Button
                variant="outline"
                size="icon"
                className="lg:hidden"
                aria-label="Open navigation menu"
              >
                <Menu />
              </Button>
            </SheetTrigger>
            <SheetContent
              side="left"
              className="w-72 gap-0 bg-sidebar p-0"
            >
              <SheetHeader className="border-b border-sidebar-border p-4">
                <SheetTitle className="text-left">
                  <Brand />
                </SheetTitle>
                <SheetDescription className="sr-only">
                  Primary navigation for the BasTrade control plane.
                </SheetDescription>
              </SheetHeader>
              <div className="p-4">
                <SidebarNav onNavigate={() => setMobileOpen(false)} />
              </div>
            </SheetContent>
          </Sheet>

          <h1 className="truncate text-lg font-semibold tracking-tight">
            {pageTitle}
          </h1>

          <div className="ml-auto flex items-center gap-2">
            <LiveModeBanner />
            <ThemeToggle />
            <AccountMenu operatorEmail={operatorEmail} />
          </div>
        </header>

        <main className="flex-1 px-4 py-6 lg:px-8 lg:py-8">{children}</main>
      </div>
    </div>
  );
}
