import {
  LayoutDashboard,
  ListChecks,
  Briefcase,
  BarChart3,
  Settings,
  Wrench,
  Timer,
  CandlestickChart,
  type LucideIcon,
} from "lucide-react";

export interface NavItem {
  label: string;
  to: string;
  icon: LucideIcon;
  /** Match this route exactly (only the index route needs this). */
  exact?: boolean;
}

/** Primary navigation for the control-plane. Order is intentional. */
export const NAV_ITEMS: readonly NavItem[] = [
  { label: "Home", to: "/", icon: LayoutDashboard, exact: true },
  { label: "Symbols", to: "/symbols", icon: ListChecks },
  { label: "Positions", to: "/positions", icon: Briefcase },
  { label: "Reports", to: "/reports", icon: BarChart3 },
  { label: "Latency", to: "/latency", icon: Timer },
  { label: "Futures", to: "/futures", icon: CandlestickChart },
  { label: "Settings", to: "/settings", icon: Settings },
  { label: "Setup", to: "/setup", icon: Wrench },
] as const;
