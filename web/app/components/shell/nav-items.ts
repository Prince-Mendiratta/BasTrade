import { ArrowLeftRight, ListChecks, Settings, Sun, type LucideIcon } from "lucide-react";

export interface NavItem {
  label: string;
  to: string;
  icon: LucideIcon;
  /** Match this route exactly (only the index route needs this). */
  exact?: boolean;
}

/**
 * Primary navigation (Simple-UX): four places. Order is intentional. The old pages redirect
 * (/setup → Today, /positions and /reports → Trades, /futures → Settings); the latency page is
 * reached from Settings → Advanced.
 */
export const NAV_ITEMS: readonly NavItem[] = [
  { label: "Today", to: "/", icon: Sun, exact: true },
  { label: "Trades", to: "/trades", icon: ArrowLeftRight },
  { label: "Symbols", to: "/symbols", icon: ListChecks },
  { label: "Settings", to: "/settings", icon: Settings },
] as const;

/** Pages outside the navigation, with their own title. */
export const EXTRA_TITLES: Readonly<Record<string, string>> = {
  "/latency": "Alert timing",
};
