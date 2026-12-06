import { describe, it, expect, vi } from "vitest";
import type { ReactNode } from "react";
import { screen, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { ThemeProvider } from "@/components/theme-provider";
import { AppShell } from "@/components/shell/app-shell";
import { NAV_ITEMS } from "@/components/shell/nav-items";
import { renderWithRouter } from "@/test/router-utils";

// The shell's LiveModeBanner reads settings via TanStack Query; mock the server
// fn so it resolves without a network, and provide a QueryClient.
vi.mock("@/server/core-fns", () => ({
  getStatus: vi.fn().mockResolvedValue({}),
  getSymbols: vi.fn().mockResolvedValue([]),
  getPositions: vi.fn().mockResolvedValue({ active: [], closed: [] }),
  getLog: vi.fn().mockResolvedValue([]),
  getSettings: vi.fn().mockResolvedValue({ globalPaperMode: true }),
}));

function withProviders(ui: ReactNode) {
  const queryClient = new QueryClient({ defaultOptions: { queries: { retry: false } } });
  return (
    <QueryClientProvider client={queryClient}>
      <ThemeProvider>{ui}</ThemeProvider>
    </QueryClientProvider>
  );
}

function renderShell(initialLocation = "/") {
  return renderWithRouter(
    withProviders(
      <AppShell>
        <div data-testid="content">Page content</div>
      </AppShell>,
    ),
    { initialLocation },
  );
}

/** The active nav Link for a given label (TanStack Router sets data-status). */
function activeNavLink() {
  return screen
    .getByRole("navigation", { name: /primary/i })
    .querySelector('[data-status="active"]');
}

describe("app shell", () => {
  it("renders all primary nav items", async () => {
    await renderShell("/");
    const nav = screen.getByRole("navigation", { name: /primary/i });
    for (const item of NAV_ITEMS) {
      expect(within(nav).getByRole("link", { name: item.label })).toBeInTheDocument();
    }
    expect(within(nav).getAllByRole("link")).toHaveLength(NAV_ITEMS.length);
  });

  it("renders the main content area and top-bar controls", async () => {
    await renderShell("/");
    expect(screen.getByTestId("content")).toHaveTextContent("Page content");
    expect(
      screen.getByRole("button", { name: /theme/i }),
    ).toBeInTheDocument();
    expect(screen.getByRole("button", { name: /account menu/i })).toBeInTheDocument();
    expect(screen.getByRole("status", { name: /trading mode/i })).toBeInTheDocument();
  });

  it("has four places: Today, Trades, Symbols, Settings", () => {
    expect(NAV_ITEMS.map((n) => n.label)).toEqual(["Today", "Trades", "Symbols", "Settings"]);
  });

  it("highlights the active route (Today at /)", async () => {
    await renderShell("/");
    const active = activeNavLink();
    expect(active).toHaveTextContent("Today");
    expect(active).toHaveAttribute("aria-current", "page");
  });

  it("highlights the active route (Trades at /trades)", async () => {
    await renderShell("/trades");
    const active = activeNavLink();
    expect(active).toHaveTextContent("Trades");
    // Non-active items must not carry the active marker.
    const home = screen.getByRole("link", { name: "Today" });
    expect(home).not.toHaveAttribute("data-status", "active");
  });

  it("shows the page title for the active route", async () => {
    await renderShell("/settings");
    expect(
      screen.getByRole("heading", { level: 1, name: "Settings" }),
    ).toBeInTheDocument();
  });

  it("exposes a mobile navigation trigger", async () => {
    await renderShell("/");
    expect(
      screen.getByRole("button", { name: /open navigation menu/i }),
    ).toBeInTheDocument();
  });

  it("navigates and updates the active highlight on click", async () => {
    const user = userEvent.setup();
    const { router } = await renderShell("/");

    await user.click(screen.getByRole("link", { name: "Trades" }));

    expect(router.state.location.pathname).toBe("/trades");
    expect(activeNavLink()).toHaveTextContent("Trades");
  });
});
